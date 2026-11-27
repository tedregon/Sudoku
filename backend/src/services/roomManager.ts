import type { Difficulty, PlayerState, RoomState } from '../types/game.types.js';
import { generateRoomCode } from '../utils/roomCodeGenerator.js';
import { PuzzleGenerator } from './puzzleGenerator.js';
import type { RoomStore } from './roomStore.js';
import type { RestoreRoomInput } from './restorePayload.js';

export class RoomManager {
  private puzzleGenerator: PuzzleGenerator;
  private readonly ROOM_EXPIRY_MS = 24 * 60 * 60 * 1000; // 24 hours
  /** Live room objects — shared across concurrent socket handlers. */
  private readonly rooms = new Map<string, RoomState>();
  /** Serialize mutations per room so rapid moves cannot overwrite each other in the DB. */
  private readonly roomQueues = new Map<string, Promise<unknown>>();

  constructor(private store: RoomStore) {
    this.puzzleGenerator = new PuzzleGenerator();
    void this.store.deleteExpired(Date.now() - this.ROOM_EXPIRY_MS).catch((error) => {
      console.error('Failed to clean up expired rooms', error);
    });
    const cleanupTimer = setInterval(() => {
      void this.store.deleteExpired(Date.now() - this.ROOM_EXPIRY_MS).catch((error) => {
        console.error('Failed to clean up expired rooms', error);
      });
      this.evictExpiredFromCache();
    }, 60 * 60 * 1000);
    cleanupTimer.unref();
  }

  /**
   * Run an async task exclusively for one room code so load/mutate/save
   * cannot interleave with another handler for the same room.
   */
  runExclusive<T>(roomCode: string, task: () => Promise<T>): Promise<T> {
    const code = roomCode.trim().toUpperCase();
    const previous = this.roomQueues.get(code) ?? Promise.resolve();
    const run = previous.catch(() => undefined).then(task);
    this.roomQueues.set(
      code,
      run.then(
        () => undefined,
        () => undefined,
      ),
    );
    return run;
  }

  async createRoom(difficulty: Difficulty, playerId: string, playerName: string): Promise<RoomState> {
    let roomCode: string;
    do {
      roomCode = generateRoomCode();
    } while (await this.getRoom(roomCode));

    const puzzle = this.puzzleGenerator.generate(difficulty, roomCode);
    const playerState: PlayerState = {
      playerId,
      playerName,
      moves: new Map(),
      progress: 0,
      timerStartTime: null,
      completionTime: null,
    };
    const room: RoomState = {
      roomCode,
      puzzle,
      difficulty,
      players: new Map([[playerId, playerState]]),
      createdAt: Date.now(),
    };
    await this.store.saveRoom(room);
    this.rooms.set(room.roomCode, room);
    return room;
  }

  async getRoom(roomCode: string): Promise<RoomState | undefined> {
    const code = roomCode.trim().toUpperCase();
    if (!code) return undefined;

    const cached = this.rooms.get(code);
    if (cached) {
      if (this.isRoomExpired(cached)) {
        this.rooms.delete(code);
        await this.store.deleteRoom(code);
        return undefined;
      }
      return cached;
    }

    const room = await this.store.loadRoom(code);
    if (!room) return undefined;
    if (this.isRoomExpired(room)) {
      await this.store.deleteRoom(code);
      return undefined;
    }

    // Another handler may have cached this room while we were loading.
    const raced = this.rooms.get(code);
    if (raced) return raced;

    this.rooms.set(code, room);
    return room;
  }

  async joinRoom(roomCode: string, playerId: string, playerName: string): Promise<RoomState | null> {
    return this.runExclusive(roomCode, async () => {
      const room = await this.getRoom(roomCode);
      if (!room) return null;
      if (room.players.has(playerId)) return room;

      const playerState: PlayerState = {
        playerId,
        playerName,
        moves: new Map(),
        progress: 0,
        timerStartTime: null,
        completionTime: null,
      };
      room.players.set(playerId, playerState);
      await this.store.savePlayer(room.roomCode, playerState);
      return room;
    });
  }

  async leaveRoom(roomCode: string, playerId: string): Promise<void> {
    await this.runExclusive(roomCode, async () => {
      const room = await this.getRoom(roomCode);
      if (!room) return;
      if (!room.players.delete(playerId)) return;
      if (room.players.size === 0) {
        this.rooms.delete(room.roomCode);
        await this.store.deleteRoom(room.roomCode);
        return;
      }
      await this.store.deletePlayer(room.roomCode, playerId);
    });
  }

  async updatePlayerName(roomCode: string, playerId: string, newName: string): Promise<boolean> {
    return this.runExclusive(roomCode, async () => {
      const room = await this.getRoom(roomCode);
      if (!room) return false;
      const player = room.players.get(playerId);
      if (!player) return false;
      player.playerName = newName;
      await this.store.savePlayer(room.roomCode, player);
      return true;
    });
  }

  async savePlayer(room: RoomState, playerId: string): Promise<void> {
    const player = room.players.get(playerId);
    if (!player) return;
    this.rooms.set(room.roomCode, room);
    await this.store.savePlayer(room.roomCode, player);
  }

  async deleteStoredPlayer(roomCode: string, playerId: string): Promise<void> {
    const code = roomCode.trim().toUpperCase();
    const cached = this.rooms.get(code);
    cached?.players.delete(playerId);
    await this.store.deletePlayer(code, playerId);
  }

  buildRestoredRoom(input: RestoreRoomInput): RoomState {
    const player: PlayerState = {
      playerId: input.playerId,
      playerName: input.playerName,
      moves: new Map(input.moves),
      progress: 0,
      timerStartTime: input.timerStartTime,
      completionTime: null,
    };
    return {
      roomCode: input.roomCode.trim().toUpperCase(),
      puzzle: input.puzzle,
      difficulty: input.difficulty,
      players: new Map([[player.playerId, player]]),
      createdAt: Date.now(),
    };
  }

  /** Keep an existing room when two players recreate it at the same time. */
  async insertRoomIfAbsent(room: RoomState): Promise<RoomState> {
    const code = room.roomCode.trim().toUpperCase();
    room.roomCode = code;
    return this.runExclusive(code, async () => {
      const cached = this.rooms.get(code);
      if (cached) return cached;

      const inserted = await this.store.insertRoomIfAbsent(room);
      if (inserted) {
        this.rooms.set(code, room);
        return room;
      }
      const existing = await this.store.loadRoom(code);
      if (existing) {
        this.rooms.set(code, existing);
        return existing;
      }
      await this.store.saveRoom(room);
      this.rooms.set(code, room);
      return room;
    });
  }

  private isRoomExpired(room: RoomState): boolean {
    return Date.now() - room.createdAt > this.ROOM_EXPIRY_MS;
  }

  private evictExpiredFromCache(): void {
    const now = Date.now();
    for (const [code, room] of this.rooms.entries()) {
      if (now - room.createdAt > this.ROOM_EXPIRY_MS) {
        this.rooms.delete(code);
      }
    }
  }
}
