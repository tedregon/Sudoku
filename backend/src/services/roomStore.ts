import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import pg from 'pg';
import type { Difficulty, PlayerState, Puzzle, RoomState } from '../types/game.types.js';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS game_rooms (
  room_code TEXT PRIMARY KEY,
  difficulty TEXT NOT NULL,
  puzzle_grid TEXT NOT NULL,
  puzzle_solution TEXT NOT NULL,
  created_at BIGINT NOT NULL
);
CREATE TABLE IF NOT EXISTS game_room_players (
  room_code TEXT NOT NULL REFERENCES game_rooms(room_code) ON DELETE CASCADE,
  player_id TEXT NOT NULL,
  player_name TEXT NOT NULL,
  moves TEXT NOT NULL,
  progress INTEGER NOT NULL,
  timer_start_time BIGINT,
  completion_time BIGINT,
  PRIMARY KEY (room_code, player_id)
);
`;

const UPSERT_ROOM = `
INSERT INTO game_rooms (room_code, difficulty, puzzle_grid, puzzle_solution, created_at)
VALUES (?, ?, ?, ?, ?)
ON CONFLICT (room_code) DO UPDATE SET
  difficulty = excluded.difficulty,
  puzzle_grid = excluded.puzzle_grid,
  puzzle_solution = excluded.puzzle_solution
`;

const INSERT_ROOM_IF_ABSENT = `
INSERT INTO game_rooms (room_code, difficulty, puzzle_grid, puzzle_solution, created_at)
VALUES (?, ?, ?, ?, ?)
ON CONFLICT (room_code) DO NOTHING
`;

const UPSERT_PLAYER = `
INSERT INTO game_room_players (
  room_code, player_id, player_name, moves, progress, timer_start_time, completion_time
) VALUES (?, ?, ?, ?, ?, ?, ?)
ON CONFLICT (room_code, player_id) DO UPDATE SET
  player_name = excluded.player_name,
  moves = excluded.moves,
  progress = excluded.progress,
  timer_start_time = excluded.timer_start_time,
  completion_time = excluded.completion_time
`;

const DIFFICULTIES = new Set<Difficulty>(['very-easy', 'easy', 'medium', 'hard', 'very-hard']);

interface SqliteStatement {
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
  run(...params: unknown[]): { changes?: number | bigint };
}

interface SqliteDatabase {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatement;
}

type RoomRow = {
  difficulty: string;
  puzzle_grid: string;
  puzzle_solution: string;
  created_at: number | string;
};

type PlayerRow = {
  player_id: string;
  player_name: string;
  moves: string;
  progress: number | string;
  timer_start_time: number | string | null;
  completion_time: number | string | null;
};

export interface RoomStore {
  migrate(): Promise<void>;
  loadRoom(roomCode: string): Promise<RoomState | null>;
  saveRoom(room: RoomState): Promise<void>;
  /** Insert a room only when its code is free. Returns false if another room already has the code. */
  insertRoomIfAbsent(room: RoomState): Promise<boolean>;
  savePlayer(roomCode: string, player: PlayerState): Promise<void>;
  deletePlayer(roomCode: string, playerId: string): Promise<void>;
  deleteRoom(roomCode: string): Promise<void>;
  deleteExpired(createdBefore: number): Promise<void>;
}

function toPostgres(sql: string): string {
  let index = 0;
  return sql.replace(/\?/g, () => `$${++index}`);
}

function asDifficulty(value: string): Difficulty | null {
  return DIFFICULTIES.has(value as Difficulty) ? (value as Difficulty) : null;
}

function parseMoves(raw: string): Map<number, number> {
  const moves = new Map<number, number>();
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return moves;
  }
  if (!parsed || typeof parsed !== 'object') return moves;
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    const cellIndex = Number(key);
    if (!Number.isInteger(cellIndex) || cellIndex < 0 || cellIndex >= 81) continue;
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 9) continue;
    moves.set(cellIndex, value);
  }
  return moves;
}

function serializeMoves(moves: Map<number, number>): string {
  return JSON.stringify(Object.fromEntries(moves));
}

function optionalTime(value: number | string | null | undefined): number | null {
  if (value == null) return null;
  const time = Number(value);
  return Number.isFinite(time) ? time : null;
}

function hydrateRoom(row: RoomRow, players: PlayerRow[]): RoomState | null {
  const difficulty = asDifficulty(row.difficulty);
  if (!difficulty) return null;
  let grid: unknown;
  let solution: unknown;
  try {
    grid = JSON.parse(row.puzzle_grid);
    solution = JSON.parse(row.puzzle_solution);
  } catch {
    return null;
  }
  if (!Array.isArray(grid) || !Array.isArray(solution) || grid.length !== 81 || solution.length !== 81) {
    return null;
  }
  const puzzle: Puzzle = {
    grid: grid as (number | null)[],
    solution: solution as number[],
  };
  const playerMap = new Map<string, PlayerState>();
  for (const player of players) {
    playerMap.set(player.player_id, {
      playerId: player.player_id,
      playerName: player.player_name,
      moves: parseMoves(player.moves),
      progress: Number(player.progress) || 0,
      timerStartTime: optionalTime(player.timer_start_time),
      completionTime: optionalTime(player.completion_time),
    });
  }
  return {
    roomCode: '',
    puzzle,
    difficulty,
    players: playerMap,
    createdAt: Number(row.created_at),
  };
}

function roomParams(room: RoomState): unknown[] {
  return [
    room.roomCode,
    room.difficulty,
    JSON.stringify(room.puzzle.grid),
    JSON.stringify(room.puzzle.solution),
    room.createdAt,
  ];
}

function playerParams(roomCode: string, player: PlayerState): unknown[] {
  return [
    roomCode,
    player.playerId,
    player.playerName,
    serializeMoves(player.moves),
    player.progress,
    player.timerStartTime,
    player.completionTime,
  ];
}

class SqliteRoomStore implements RoomStore {
  constructor(private db: SqliteDatabase) {}

  async migrate(): Promise<void> {
    this.db.exec('PRAGMA foreign_keys = ON');
    this.db.exec('PRAGMA journal_mode = WAL');
    this.db.exec(SCHEMA);
  }

  private transaction(run: () => void): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      run();
      this.db.exec('COMMIT');
    } catch (error) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // The original error is the one that matters.
      }
      throw error;
    }
  }

  async loadRoom(roomCode: string): Promise<RoomState | null> {
    const row = this.db.prepare(
      'SELECT difficulty, puzzle_grid, puzzle_solution, created_at FROM game_rooms WHERE room_code = ?',
    ).get(roomCode) as RoomRow | undefined;
    if (!row) return null;
    const players = this.db.prepare(
      `SELECT player_id, player_name, moves, progress, timer_start_time, completion_time
       FROM game_room_players WHERE room_code = ?`,
    ).all(roomCode) as PlayerRow[];
    const room = hydrateRoom(row, players);
    if (!room) return null;
    room.roomCode = roomCode;
    return room;
  }

  async saveRoom(room: RoomState): Promise<void> {
    this.transaction(() => {
      this.db.prepare(UPSERT_ROOM).run(...roomParams(room));
      const upsert = this.db.prepare(UPSERT_PLAYER);
      for (const player of room.players.values()) {
        upsert.run(...playerParams(room.roomCode, player));
      }
    });
  }

  async insertRoomIfAbsent(room: RoomState): Promise<boolean> {
    let inserted = false;
    this.transaction(() => {
      const result = this.db.prepare(INSERT_ROOM_IF_ABSENT).run(...roomParams(room));
      inserted = Number(result.changes ?? 0) > 0;
      if (!inserted) return;
      const upsert = this.db.prepare(UPSERT_PLAYER);
      for (const player of room.players.values()) {
        upsert.run(...playerParams(room.roomCode, player));
      }
    });
    return inserted;
  }

  async savePlayer(roomCode: string, player: PlayerState): Promise<void> {
    this.db.prepare(UPSERT_PLAYER).run(...playerParams(roomCode, player));
  }

  async deletePlayer(roomCode: string, playerId: string): Promise<void> {
    this.db.prepare('DELETE FROM game_room_players WHERE room_code = ? AND player_id = ?').run(roomCode, playerId);
  }

  async deleteRoom(roomCode: string): Promise<void> {
    this.db.prepare('DELETE FROM game_rooms WHERE room_code = ?').run(roomCode);
  }

  async deleteExpired(createdBefore: number): Promise<void> {
    this.db.prepare('DELETE FROM game_rooms WHERE created_at < ?').run(createdBefore);
  }
}

class PostgresRoomStore implements RoomStore {
  constructor(private pool: pg.Pool) {}

  async migrate(): Promise<void> {
    await this.pool.query(SCHEMA);
  }

  private async transaction<T>(run: (query: (sql: string, params?: unknown[]) => Promise<pg.QueryResult>) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    const query = (sql: string, params: unknown[] = []) => client.query(toPostgres(sql), params);
    try {
      await client.query('BEGIN');
      const result = await run(query);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async loadRoom(roomCode: string): Promise<RoomState | null> {
    const roomResult = await this.pool.query<RoomRow>(
      toPostgres('SELECT difficulty, puzzle_grid, puzzle_solution, created_at FROM game_rooms WHERE room_code = ?'),
      [roomCode],
    );
    const row = roomResult.rows[0];
    if (!row) return null;
    const playerResult = await this.pool.query<PlayerRow>(
      toPostgres(
        `SELECT player_id, player_name, moves, progress, timer_start_time, completion_time
         FROM game_room_players WHERE room_code = ?`,
      ),
      [roomCode],
    );
    const room = hydrateRoom(row, playerResult.rows);
    if (!room) return null;
    room.roomCode = roomCode;
    return room;
  }

  async saveRoom(room: RoomState): Promise<void> {
    await this.transaction(async (query) => {
      await query(UPSERT_ROOM, roomParams(room));
      for (const player of room.players.values()) {
        await query(UPSERT_PLAYER, playerParams(room.roomCode, player));
      }
    });
  }

  async insertRoomIfAbsent(room: RoomState): Promise<boolean> {
    return this.transaction(async (query) => {
      const result = await query(INSERT_ROOM_IF_ABSENT, roomParams(room));
      const inserted = (result.rowCount ?? 0) > 0;
      if (!inserted) return false;
      for (const player of room.players.values()) {
        await query(UPSERT_PLAYER, playerParams(room.roomCode, player));
      }
      return true;
    });
  }

  async savePlayer(roomCode: string, player: PlayerState): Promise<void> {
    await this.pool.query(toPostgres(UPSERT_PLAYER), playerParams(roomCode, player));
  }

  async deletePlayer(roomCode: string, playerId: string): Promise<void> {
    await this.pool.query(
      toPostgres('DELETE FROM game_room_players WHERE room_code = ? AND player_id = ?'),
      [roomCode, playerId],
    );
  }

  async deleteRoom(roomCode: string): Promise<void> {
    await this.pool.query(toPostgres('DELETE FROM game_rooms WHERE room_code = ?'), [roomCode]);
  }

  async deleteExpired(createdBefore: number): Promise<void> {
    await this.pool.query(toPostgres('DELETE FROM game_rooms WHERE created_at < ?'), [createdBefore]);
  }
}

function roomsSqlitePath(): string {
  if (process.env.ROOMS_SQLITE_PATH) return process.env.ROOMS_SQLITE_PATH;
  const accountsPath = process.env.SQLITE_PATH || join(process.cwd(), 'data', 'accounts.sqlite');
  return join(dirname(accountsPath), 'rooms.sqlite');
}

export async function openRoomStore(): Promise<RoomStore> {
  const databaseUrl = process.env.DATABASE_URL;
  if (databaseUrl) {
    const pool = new pg.Pool({
      connectionString: databaseUrl,
      ssl: /localhost|127\.0\.0\.1/.test(databaseUrl) ? undefined : { rejectUnauthorized: false },
    });
    const store = new PostgresRoomStore(pool);
    await store.migrate();
    console.log('Room store: postgres');
    return store;
  }

  const path = roomsSqlitePath();
  mkdirSync(dirname(path), { recursive: true });
  let db: SqliteDatabase;
  try {
    const sqlite = await import('node:sqlite');
    db = new sqlite.DatabaseSync(path, { timeout: 5000 });
  } catch {
    throw new Error('Set DATABASE_URL to a Postgres database, or run the API on Node.js 22.5 or newer for the local room file.');
  }
  const store = new SqliteRoomStore(db);
  await store.migrate();
  console.log(`Room store: sqlite (${path})`);
  return store;
}
