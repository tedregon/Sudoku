import { io, Socket } from 'socket.io-client';
import type { Difficulty, Puzzle, PlayerState, PlayerProgress } from '../types/game.types.js';
import type { ActiveSessionSnapshot } from '../utils/activeSession.js';
import { getClientId } from '../utils/clientId.js';

// Get socket URL from environment variable
// In Railway, set VITE_SOCKET_URL to your backend service URL
// Example: https://sudoku-backend-production-xxxx.up.railway.app
const SOCKET_URL = import.meta.env.VITE_SOCKET_URL || 
  (import.meta.env.PROD 
    ? window.location.origin.replace('sudoku-frontend', 'sudoku-backend')
    : 'http://localhost:3001');

export interface RoomJoinedEvent {
  roomCode: string;
  puzzle: Puzzle;
  difficulty: Difficulty;
  playerState: PlayerState | null;
  allPlayers: PlayerProgress[];
}

export interface RoomCreatedEvent extends RoomJoinedEvent {}

export interface MoveMadeEvent {
  roomCode?: string;
  playerId: string;
  cellIndex: number;
  value: number | null;
  allPlayers: PlayerProgress[];
}

export interface PuzzleRestartedEvent {
  roomCode?: string;
  playerId: string;
  playerState: PlayerState | null;
  allPlayers: PlayerProgress[];
}

export interface PlayerRosterEvent {
  roomCode?: string;
  playerId: string;
  playerName?: string;
  newName?: string;
  allPlayers: PlayerProgress[];
}

export class SocketService {
  private socket: Socket | null = null;
  /** Pending joins keyed by room so reconnect can rejoin multiple rooms. */
  private pendingJoinHandlers = new Map<string, () => void>();

  connect(): Socket {
    // If socket exists and is connected, return it
    if (this.socket?.connected) {
      return this.socket;
    }

    // If socket exists but not connected yet, return it (don't create a new one)
    // This prevents multiple socket instances from being created
    if (this.socket) {
      return this.socket;
    }

    // Only create a new socket if one doesn't exist
    this.socket = io(SOCKET_URL, {
      transports: ['websocket'],
      reconnection: true,
      reconnectionDelay: 1000,
      reconnectionDelayMax: 5000,
      // A Railway deploy can take longer than a short retry budget.
      reconnectionAttempts: Infinity,
    });

    return this.socket;
  }

  disconnect(): void {
    this.clearPendingJoins();
    if (this.socket) {
      this.socket.disconnect();
      this.socket = null;
    }
  }

  getSocket(): Socket | null {
    return this.socket;
  }

  private clearPendingJoins(): void {
    if (this.socket) {
      for (const handler of this.pendingJoinHandlers.values()) {
        this.socket.off('connect', handler);
      }
    }
    this.pendingJoinHandlers.clear();
  }

  private clearPendingJoin(roomKey?: string): void {
    if (roomKey) {
      const handler = this.pendingJoinHandlers.get(roomKey);
      if (handler && this.socket) {
        this.socket.off('connect', handler);
      }
      this.pendingJoinHandlers.delete(roomKey);
      return;
    }
    this.clearPendingJoins();
  }

  // Room events
  createRoom(difficulty: Difficulty, playerName: string): void {
    this.socket?.emit('create-room', {
      difficulty,
      playerName,
      clientId: getClientId(),
    });
  }

  joinRoom(roomCode: string, playerName: string): void {
    // Ensure socket exists
    if (!this.socket) {
      this.connect();
    }

    const normalized = roomCode.trim().toUpperCase();
    const payload = {
      roomCode: normalized,
      playerName,
      clientId: getClientId(),
    };

    // Replace any prior pending join for this room (avoids duplicate join-room on reconnect races)
    this.clearPendingJoin(normalized);

    // If socket is connected, emit immediately
    if (this.socket && this.socket.connected) {
      this.socket.emit('join-room', payload);
    } else if (this.socket) {
      const handler = () => {
        this.pendingJoinHandlers.delete(normalized);
        this.socket?.emit('join-room', payload);
      };
      this.pendingJoinHandlers.set(normalized, handler);
      this.socket.once('connect', handler);
    }
  }

  leaveRoom(roomCode?: string): void {
    this.socket?.emit('leave-room', roomCode ? { roomCode } : {});
  }

  /** Recreate a room from the browser's copy when a deploy wiped the in-memory one. */
  restoreRoom(snapshot: ActiveSessionSnapshot): void {
    if (!this.socket) this.connect();
    const normalized = snapshot.roomCode.trim().toUpperCase();
    const payload = {
      roomCode: snapshot.roomCode,
      difficulty: snapshot.difficulty,
      puzzle: snapshot.puzzle,
      playerName: snapshot.playerName,
      clientId: getClientId(),
      moves: snapshot.moves,
      timerStartTime: snapshot.timerStartTime,
      completionTime: snapshot.completionTime,
    };
    this.clearPendingJoin(normalized);
    if (this.socket?.connected) {
      this.socket.emit('restore-room', payload);
      return;
    }
    if (this.socket) {
      const handler = () => {
        this.pendingJoinHandlers.delete(normalized);
        this.socket?.emit('restore-room', payload);
      };
      this.pendingJoinHandlers.set(normalized, handler);
      this.socket.once('connect', handler);
    }
  }

  updatePlayerName(newName: string, roomCode?: string): void {
    this.socket?.emit('update-player-name', {
      newName,
      ...(roomCode ? { roomCode } : {}),
    });
  }

  // Game events
  makeMove(cellIndex: number, value: number | null, roomCode?: string): void {
    this.socket?.emit('make-move', {
      cellIndex,
      value,
      ...(roomCode ? { roomCode } : {}),
    });
  }

  restartPuzzle(roomCode?: string): void {
    this.socket?.emit('restart-puzzle', roomCode ? { roomCode } : {});
  }

  // Event listeners
  onRoomCreated(callback: (data: RoomCreatedEvent) => void): void {
    this.socket?.on('room-created', callback);
  }

  onRoomJoined(callback: (data: RoomJoinedEvent) => void): void {
    this.socket?.on('room-joined', callback);
  }

  onRoomError(callback: (error: { message: string }) => void): void {
    this.socket?.on('room-error', callback);
  }

  onMoveMade(callback: (data: MoveMadeEvent) => void): void {
    this.socket?.on('move-made', callback);
  }

  onPuzzleRestarted(callback: (data: PuzzleRestartedEvent) => void): void {
    this.socket?.on('puzzle-restarted', callback);
  }

  onMoveError(callback: (error: { message: string }) => void): void {
    this.socket?.on('move-error', callback);
  }

  onPlayerJoined(callback: (data: PlayerRosterEvent) => void): void {
    this.socket?.on('player-joined', callback);
  }

  onPlayerLeft(callback: (data: PlayerRosterEvent) => void): void {
    this.socket?.on('player-left', callback);
  }

  onPlayerNameUpdated(callback: (data: PlayerRosterEvent) => void): void {
    this.socket?.on('player-name-updated', callback);
  }

  // Remove listeners
  off(event: string, callback?: (...args: any[]) => void): void {
    this.socket?.off(event, callback);
  }
}

export const socketService = new SocketService();
