import type { Difficulty, PlayerState, RoomState } from '../types/game.types.js';
import { generateRoomCode } from '../utils/roomCodeGenerator.js';
import { PuzzleGenerator } from './puzzleGenerator.js';
import type { RoomStore } from './roomStore.js';
import type { RestoreRoomInput } from './restorePayload.js';

export class RoomManager {
  private puzzleGenerator: PuzzleGenerator;
  private readonly ROOM_EXPIRY_MS = 24 * 60 * 60 * 1000; // 24 hours

  constructor(private store: RoomStore) {
    this.puzzleGenerator = new PuzzleGenerator();
    void this.store.deleteExpired(Date.now() - this.ROOM_EXPIRY_MS).catch((error) => {
      console.error('Failed to clean up expired rooms', error);
    });
    const cleanupTimer = setInterval(() => {
      void this.store.deleteExpired(Date.now() - this.ROOM_EXPIRY_MS).catch((error) => {
        console.error('Failed to clean up expired rooms', error);
      });
    }, 60 * 60 * 1000);
    cleanupTimer.unref();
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
    return room;
  }

  async getRoom(roomCode: string): Promise<RoomState | undefined> {
    const code = roomCode.trim().toUpperCase();
    if (!code) return undefined;
    const room = await this.store.loadRoom(code);
    if (!room) return undefined;
    if (this.isRoomExpired(room)) {
      await this.store.deleteRoom(code);
      return undefined;
    }
    return room;
  }

  async joinRoom(roomCode: string, playerId: string, playerName: string): Promise<RoomState | null> {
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
  }

  async leaveRoom(roomCode: string, playerId: string): Promise<void> {
    const room = await this.getRoom(roomCode);
    if (!room) return;
    if (!room.players.delete(playerId)) return;
    if (room.players.size === 0) {
      await this.store.deleteRoom(room.roomCode);
      return;
    }
    await this.store.deletePlayer(room.roomCode, playerId);
  }

  async updatePlayerName(roomCode: string, playerId: string, newName: string): Promise<boolean> {
    const room = await this.getRoom(roomCode);
    if (!room) return false;
    const player = room.players.get(playerId);
    if (!player) return false;
    player.playerName = newName;
    await this.store.savePlayer(room.roomCode, player);
    return true;
  }

  async savePlayer(room: RoomState, playerId: string): Promise<void> {
    const player = room.players.get(playerId);
    if (!player) return;
    await this.store.savePlayer(room.roomCode, player);
  }

  async deleteStoredPlayer(roomCode: string, playerId: string): Promise<void> {
    await this.store.deletePlayer(roomCode, playerId);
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
      roomCode: input.roomCode,
      puzzle: input.puzzle,
      difficulty: input.difficulty,
      players: new Map([[player.playerId, player]]),
      createdAt: Date.now(),
    };
  }

  /** Keep an existing room when two players recreate it at the same time. */
  async insertRoomIfAbsent(room: RoomState): Promise<RoomState> {
    const inserted = await this.store.insertRoomIfAbsent(room);
    if (inserted) return room;
    const existing = await this.getRoom(room.roomCode);
    if (existing) return existing;
    await this.store.saveRoom(room);
    return room;
  }

  private isRoomExpired(room: RoomState): boolean {
    return Date.now() - room.createdAt > this.ROOM_EXPIRY_MS;
  }
}
