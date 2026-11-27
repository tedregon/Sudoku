import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { createServer } from 'http';
import { Server } from 'socket.io';
import cors from 'cors';

function loadLocalEnv() {
  const envPath = resolve(dirname(fileURLToPath(import.meta.url)), '../.env');
  if (!existsSync(envPath)) return;
  for (const line of readFileSync(envPath, 'utf8').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    const value = trimmed.slice(eq + 1).trim();
    if (process.env[key] === undefined) process.env[key] = value;
  }
}

loadLocalEnv();
import { RoomManager } from './services/roomManager.js';
import { openRoomStore } from './services/roomStore.js';
import { gridsMatch, parseRestorePayload } from './services/restorePayload.js';
import { GameStateManager } from './services/gameStateManager.js';
import type { MakeMovePayload, JoinRoomPayload, CreateRoomPayload, PlayerState } from './types/game.types.js';
import { clientIpFromSocket, logSocketEvent, shortUserAgent } from './socketLog.js';
import { openAuthStore } from './auth/store.js';
import { AuthService } from './auth/service.js';
import { createAuthRouter } from './routes/auth.js';

function isAllowedOrigin(origin: string | undefined): boolean {
  if (!origin) return true;
  if (origin === 'http://localhost:5173' || origin === 'http://127.0.0.1:5173') return true;
  if (process.env.FRONTEND_URL && origin === process.env.FRONTEND_URL) return true;
  try {
    const url = new URL(origin);
    return url.protocol === 'https:'
      && url.hostname.endsWith('.up.railway.app')
      && url.hostname.includes('sudoku');
  } catch {
    return false;
  }
}

function serializePlayerState(playerState: PlayerState | undefined) {
  if (!playerState) return null;
  return {
    playerId: playerState.playerId,
    playerName: playerState.playerName,
    moves: Object.fromEntries(playerState.moves),
    progress: playerState.progress,
    timerStartTime: playerState.timerStartTime,
    completionTime: playerState.completionTime,
  };
}

/** Prefer a stable client UUID; fall back to socket.id for older clients. */
function resolvePlayerId(clientId: string | undefined, socketId: string): string {
  const trimmed = clientId?.trim();
  if (trimmed && trimmed.length >= 8 && trimmed.length <= 128) {
    return trimmed;
  }
  return socketId;
}

type SocketPlayerBinding = {
  playerId: string;
  /** Socket.IO rooms this connection is actively listening to. */
  rooms: Set<string>;
};

function isPlayerIdConnected(playerId: string, socketToPlayer: Map<string, SocketPlayerBinding>): boolean {
  for (const info of socketToPlayer.values()) {
    if (info.playerId === playerId && info.rooms.size > 0) return true;
  }
  return false;
}

/** Add a room to this socket's membership, taking over any prior socket for that player. */
function bindSocketToRoom(
  socketToPlayer: Map<string, SocketPlayerBinding>,
  socketId: string,
  roomCode: string,
  playerId: string,
): void {
  const rooms = new Set<string>();
  for (const [sid, info] of socketToPlayer.entries()) {
    if (info.playerId === playerId && sid !== socketId) {
      for (const code of info.rooms) rooms.add(code);
      socketToPlayer.delete(sid);
    }
  }
  const existing = socketToPlayer.get(socketId);
  if (existing) {
    for (const code of existing.rooms) rooms.add(code);
  }
  rooms.add(roomCode);
  socketToPlayer.set(socketId, { playerId, rooms });
}

function unbindSocketFromRoom(
  socketToPlayer: Map<string, SocketPlayerBinding>,
  socketId: string,
  roomCode: string,
): void {
  const info = socketToPlayer.get(socketId);
  if (!info) return;
  info.rooms.delete(roomCode);
  if (info.rooms.size === 0) {
    socketToPlayer.delete(socketId);
  }
}

/** Resolve which room an action targets when the socket may be in several. */
function resolveTargetRoom(
  binding: SocketPlayerBinding | undefined,
  roomCode: string | undefined,
): string | null {
  if (!binding || binding.rooms.size === 0) return null;
  const requested = typeof roomCode === 'string' ? roomCode.trim().toUpperCase() : '';
  if (requested && binding.rooms.has(requested)) return requested;
  // Single-room sockets: accept even if the client omitted/mismatched roomCode
  if (binding.rooms.size === 1) {
    return binding.rooms.values().next().value ?? null;
  }
  return null;
}

/**
 * Remove disconnected same-name slots left behind by pre-clientId reconnects
 * (socket.id-based identity). Keeps the reclaimed/current player intact.
 */
function removeDisconnectedNameOrphans(
  room: { players: Map<string, PlayerState> },
  keepPlayerId: string,
  playerName: string,
  socketToPlayer: Map<string, SocketPlayerBinding>,
): string[] {
  const removed: string[] = [];
  for (const [pid, player] of room.players.entries()) {
    if (pid === keepPlayerId) continue;
    if (player.playerName !== playerName) continue;
    if (isPlayerIdConnected(pid, socketToPlayer)) continue;
    room.players.delete(pid);
    removed.push(pid);
  }
  return removed;
}

const app = express();
const httpServer = createServer(app);
const io = new Server(httpServer, {
  cors: {
    origin: process.env.FRONTEND_URL || '*',
    methods: ['GET', 'POST'],
    credentials: true,
  },
});

app.set('trust proxy', 1);
app.use(cors({
  origin(origin, callback) {
    if (isAllowedOrigin(origin)) {
      callback(null, origin ?? true);
      return;
    }
    callback(null, false);
  },
  credentials: true,
}));
app.use(express.json());

let roomManager!: RoomManager;
const gameStateManager = new GameStateManager();

type PlayerSeed = {
  moves: Map<number, number>;
  timerStartTime: number | null;
  completionTime: number | null;
};

// Socket → logical player + all rooms this connection is in
const socketToPlayer = new Map<string, SocketPlayerBinding>();

io.on('connection', (socket) => {
  logSocketEvent('socket_connect', {
    socketId: socket.id,
    transport: socket.conn.transport.name,
    clientIp: clientIpFromSocket(socket),
    userAgent: shortUserAgent(socket) ?? '',
  });

  async function handleJoin(payload: JoinRoomPayload, seed?: PlayerSeed): Promise<void> {
    const roomCode = typeof payload.roomCode === 'string' ? payload.roomCode.trim().toUpperCase() : '';
    const { playerName } = payload;
    const playerId = resolvePlayerId(payload.clientId, socket.id);
    const hasStableClientId = playerId !== socket.id;

    let room = await roomManager.getRoom(roomCode);

    if (!room) {
      logSocketEvent('room_join_error', {
        socketId: socket.id,
        roomCode,
        playerName,
        detail: 'room_not_found',
      });
      socket.emit('room-error', { message: 'Room not found' });
      return;
    }

    let isNewPlayer = false;
    let actualPlayerId = playerId;
    let migratedFromId: string | null = null;

    if (room.players.has(playerId)) {
      // Same browser/client reconnecting — restore progress and take over the socket mapping
      const existing = room.players.get(playerId)!;
      existing.playerName = playerName;
      actualPlayerId = playerId;
    } else {
      // Adopt the newest disconnected same-name slot (legacy socket.id orphans or mid-deploy migrate)
      const disconnectedSameName = Array.from(room.players.values())
        .filter(
          (p) =>
            p.playerName === playerName &&
            !isPlayerIdConnected(p.playerId, socketToPlayer),
        )
        .sort((a, b) => {
          const aTime = a.timerStartTime ?? 0;
          const bTime = b.timerStartTime ?? 0;
          return bTime - aTime;
        });
      const orphanToAdopt = disconnectedSameName[0];

      if (orphanToAdopt) {
        if (hasStableClientId) {
          // Move progress onto the stable clientId, then drop the old key
          migratedFromId = orphanToAdopt.playerId;
          room.players.delete(orphanToAdopt.playerId);
          room.players.set(playerId, {
            ...orphanToAdopt,
            playerId,
            playerName,
          });
          actualPlayerId = playerId;
        } else {
          actualPlayerId = orphanToAdopt.playerId;
          orphanToAdopt.playerName = playerName;
        }
      } else {
        const joinedRoom = await roomManager.joinRoom(roomCode, playerId, playerName);
        if (!joinedRoom) {
          logSocketEvent('room_join_error', {
            socketId: socket.id,
            roomCode,
            playerName,
            detail: 'join_room_failed',
          });
          socket.emit('room-error', { message: 'Failed to join room' });
          return;
        }
        room = joinedRoom;
        isNewPlayer = true;
      }
    }

    // Drop zombie duplicates from older reconnects (same name, no live socket)
    const removedOrphans = removeDisconnectedNameOrphans(
      room,
      actualPlayerId,
      playerName,
      socketToPlayer,
    );

    // Stay subscribed to any other rooms this socket already joined
    socket.join(roomCode);
    bindSocketToRoom(socketToPlayer, socket.id, roomCode, actualPlayerId);

    const currentPlayer = room.players.get(actualPlayerId);
    if (seed && currentPlayer && currentPlayer.moves.size === 0 && seed.moves.size > 0) {
      gameStateManager.restorePlayerBoard(
        room,
        actualPlayerId,
        seed.moves,
        seed.timerStartTime,
        seed.completionTime,
      );
    }
    await roomManager.savePlayer(room, actualPlayerId);
    if (migratedFromId) {
      await roomManager.deleteStoredPlayer(room.roomCode, migratedFromId);
    }
    for (const removedId of removedOrphans) {
      await roomManager.deleteStoredPlayer(room.roomCode, removedId);
    }

    const roomAfterJoin = (await roomManager.getRoom(roomCode)) ?? room;
    const playerCount = roomAfterJoin.players.size;
    logSocketEvent('room_joined', {
      socketId: socket.id,
      roomCode,
      playerId: actualPlayerId,
      playerName,
      reusedLogicalPlayerId: !isNewPlayer,
      hasStableClientId,
      migratedFromId: migratedFromId ?? '',
      removedOrphanCount: removedOrphans.length,
      playerCount,
      difficulty: roomAfterJoin.difficulty,
    });

    const playerState = gameStateManager.getPlayerState(roomAfterJoin, actualPlayerId);
    const allPlayers = gameStateManager.getAllPlayersProgress(roomAfterJoin);

    socket.emit('room-joined', {
      roomCode: roomAfterJoin.roomCode,
      puzzle: roomAfterJoin.puzzle,
      difficulty: roomAfterJoin.difficulty,
      playerState: serializePlayerState(playerState),
      allPlayers,
    });

    if (isNewPlayer) {
      socket.to(roomCode).emit('player-joined', {
        roomCode,
        playerId: actualPlayerId,
        playerName,
        allPlayers,
      });
    } else if (migratedFromId || removedOrphans.length > 0) {
      // Sidebar sync after identity migrate / zombie prune (clients replace from allPlayers)
      socket.to(roomCode).emit('player-left', {
        roomCode,
        playerId: migratedFromId ?? removedOrphans[0],
        allPlayers,
      });
    }
  }

  socket.on('join-room', (payload: JoinRoomPayload) => {
    void handleJoin(payload).catch((error) => {
      console.error('join-room failed', error);
      socket.emit('room-error', { message: 'Failed to join room' });
    });
  });

  socket.on('restore-room', (payload: { clientId?: string }) => {
    void (async () => {
      const playerId = resolvePlayerId(payload?.clientId, socket.id);
      const parsed = parseRestorePayload(payload, playerId);
      if (!parsed) {
        socket.emit('room-error', { message: 'Room not found' });
        return;
      }

      let room = await roomManager.getRoom(parsed.roomCode);
      const alreadyExisted = Boolean(room);
      if (!room) {
        const built = roomManager.buildRestoredRoom(parsed);
        gameStateManager.restorePlayerBoard(
          built,
          parsed.playerId,
          parsed.moves,
          parsed.timerStartTime,
          parsed.completionTime,
        );
        room = await roomManager.insertRoomIfAbsent(built);
      }

      logSocketEvent('room_restored', {
        socketId: socket.id,
        roomCode: parsed.roomCode,
        playerId: parsed.playerId,
        playerName: parsed.playerName,
        moveCount: parsed.moves.size,
        alreadyExisted,
      });

      const seed = gridsMatch(room.puzzle.grid, parsed.puzzle.grid)
        ? {
            moves: parsed.moves,
            timerStartTime: parsed.timerStartTime,
            completionTime: parsed.completionTime,
          }
        : undefined;
      await handleJoin(
        {
          roomCode: parsed.roomCode,
          playerName: parsed.playerName,
          clientId: parsed.playerId,
        },
        seed,
      );
    })().catch((error) => {
      console.error('restore-room failed', error);
      socket.emit('room-error', { message: 'Room not found' });
    });
  });

  socket.on('create-room', (payload: CreateRoomPayload) => {
    void (async () => {
      const { difficulty, playerName } = payload;
      const playerId = resolvePlayerId(payload.clientId, socket.id);

      const room = await roomManager.createRoom(difficulty, playerId, playerName);
      socket.join(room.roomCode);
      bindSocketToRoom(socketToPlayer, socket.id, room.roomCode, playerId);

      logSocketEvent('room_created', {
        socketId: socket.id,
        roomCode: room.roomCode,
        playerId,
        playerName,
        difficulty,
        playerCount: room.players.size,
      });

      const playerState = gameStateManager.getPlayerState(room, playerId);
      const allPlayers = gameStateManager.getAllPlayersProgress(room);

      socket.emit('room-created', {
        roomCode: room.roomCode,
        puzzle: room.puzzle,
        difficulty: room.difficulty,
        playerState: serializePlayerState(playerState),
        allPlayers,
      });
    })().catch((error) => {
      console.error('create-room failed', error);
      socket.emit('room-error', { message: 'Failed to create room' });
    });
  });

  socket.on('make-move', (payload: MakeMovePayload) => {
    void (async () => {
      const binding = socketToPlayer.get(socket.id);
      const roomCode = resolveTargetRoom(binding, payload.roomCode);
      if (!binding || !roomCode) {
        socket.emit('move-error', { message: 'Not in a room' });
        return;
      }

      await roomManager.runExclusive(roomCode, async () => {
        const room = await roomManager.getRoom(roomCode);
        if (!room) {
          socket.emit('move-error', { message: 'Room not found' });
          return;
        }

        const success = gameStateManager.makeMove(room, binding.playerId, payload);
        if (!success) {
          socket.emit('move-error', { message: 'Invalid move' });
          return;
        }

        await roomManager.savePlayer(room, binding.playerId);
        const allPlayers = gameStateManager.getAllPlayersProgress(room);
        io.to(roomCode).emit('move-made', {
          roomCode,
          playerId: binding.playerId,
          cellIndex: payload.cellIndex,
          value: payload.value,
          allPlayers,
        });
      });
    })().catch((error) => {
      console.error('make-move failed', error);
      socket.emit('move-error', { message: 'Could not save move' });
    });
  });

  socket.on('restart-puzzle', (payload?: { roomCode?: string }) => {
    void (async () => {
      const binding = socketToPlayer.get(socket.id);
      const roomCode = resolveTargetRoom(binding, payload?.roomCode);
      if (!binding || !roomCode) {
        socket.emit('room-error', { message: 'Not in a room' });
        return;
      }

      await roomManager.runExclusive(roomCode, async () => {
        const room = await roomManager.getRoom(roomCode);
        if (!room) {
          socket.emit('room-error', { message: 'Room not found' });
          return;
        }

        const success = gameStateManager.restartPlayerPuzzle(room, binding.playerId);
        if (!success) {
          socket.emit('room-error', { message: 'Failed to restart puzzle' });
          return;
        }

        await roomManager.savePlayer(room, binding.playerId);
        const playerState = gameStateManager.getPlayerState(room, binding.playerId);
        const allPlayers = gameStateManager.getAllPlayersProgress(room);
        io.to(roomCode).emit('puzzle-restarted', {
          roomCode,
          playerId: binding.playerId,
          playerState: serializePlayerState(playerState),
          allPlayers,
        });
      });
    })().catch((error) => {
      console.error('restart-puzzle failed', error);
      socket.emit('room-error', { message: 'Failed to restart puzzle' });
    });
  });

  socket.on('update-player-name', (payload: { newName: string; roomCode?: string }) => {
    void (async () => {
      const binding = socketToPlayer.get(socket.id);
      if (!binding || binding.rooms.size === 0) {
        socket.emit('room-error', { message: 'Not in a room' });
        return;
      }

      // Name is per player identity — update every room this socket is in
      const roomsToUpdate = payload.roomCode
        ? [resolveTargetRoom(binding, payload.roomCode)].filter((code): code is string => Boolean(code))
        : Array.from(binding.rooms);

      for (const roomCode of roomsToUpdate) {
        const success = await roomManager.updatePlayerName(roomCode, binding.playerId, payload.newName);
        if (!success) continue;

        const room = await roomManager.getRoom(roomCode);
        if (!room) continue;

        const allPlayers = gameStateManager.getAllPlayersProgress(room);
        io.to(roomCode).emit('player-name-updated', {
          roomCode,
          playerId: binding.playerId,
          newName: payload.newName,
          allPlayers,
        });
      }
    })().catch((error) => {
      console.error('update-player-name failed', error);
      socket.emit('room-error', { message: 'Failed to update player name' });
    });
  });

  socket.on('leave-room', (payload?: { roomCode?: string }) => {
    void (async () => {
      const binding = socketToPlayer.get(socket.id);
      const roomCode = resolveTargetRoom(binding, payload?.roomCode);
      if (!binding || !roomCode) return;

      const roomBeforeLeave = await roomManager.getRoom(roomCode);
      const playerName = roomBeforeLeave?.players.get(binding.playerId)?.playerName ?? '';
      logSocketEvent('room_leave_explicit', {
        socketId: socket.id,
        roomCode,
        playerId: binding.playerId,
        playerName,
        playerCountBefore: roomBeforeLeave?.players.size ?? 0,
      });
      await roomManager.leaveRoom(roomCode, binding.playerId);
      socket.leave(roomCode);
      unbindSocketFromRoom(socketToPlayer, socket.id, roomCode);

      const room = await roomManager.getRoom(roomCode);
      if (room) {
        socket.to(roomCode).emit('player-left', {
          roomCode,
          playerId: binding.playerId,
          allPlayers: gameStateManager.getAllPlayersProgress(room),
        });
      }
    })().catch((error) => {
      console.error('leave-room failed', error);
    });
  });

  socket.on('disconnect', (reason) => {
    void (async () => {
      const binding = socketToPlayer.get(socket.id);
      const roomCodes = binding ? Array.from(binding.rooms) : [];
      let playerName = '';
      let roomPlayerCount = 0;
      let difficulty: string | undefined;
      if (binding) {
        try {
          const firstRoomCode = roomCodes[0];
          if (firstRoomCode) {
            const room = await roomManager.getRoom(firstRoomCode);
            playerName = room?.players.get(binding.playerId)?.playerName ?? '';
            roomPlayerCount = room?.players.size ?? 0;
            difficulty = room?.difficulty;
          }
        } catch (error) {
          console.error('disconnect room lookup failed', error);
        }
        // Keep saved boards so this player can reconnect after a drop or deploy.
        for (const roomCode of roomCodes) {
          socket.leave(roomCode);
        }
        socketToPlayer.delete(socket.id);
      }

      logSocketEvent('socket_disconnect', {
        socketId: socket.id,
        disconnectReason: reason,
        hadActiveRoomMapping: Boolean(binding),
        roomCode: roomCodes.join(',') || '',
        playerId: binding?.playerId ?? '',
        playerName,
        roomPlayerCount,
        difficulty: difficulty ?? '',
        transportAtDisconnect: socket.conn.transport.name,
      });
    })();
  });
});

const PORT = process.env.PORT || 3001;

let shuttingDown = false;
function shutdown(signal: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`Received ${signal}, closing server`);
  io.close();
  httpServer.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

openAuthStore()
  .then(async (store) => {
    roomManager = new RoomManager(await openRoomStore());
    app.use('/api/auth', createAuthRouter(new AuthService(store)));
    httpServer.listen(PORT, () => {
      console.log(`Server running on port ${PORT}`);
    });
  })
  .catch((error) => {
    console.error('Failed to open auth store', error);
    process.exit(1);
  });
