import { useState, useEffect, useCallback, useRef, useMemo } from 'react';
import type { RoomState, Difficulty } from '../types/game.types.js';
import {
  socketService,
  type RoomJoinedEvent,
  type MoveMadeEvent,
  type PuzzleRestartedEvent,
  type PlayerRosterEvent,
} from '../services/socketService.js';
import { getConflicts, getCandidates } from '../utils/sudokuValidator.js';
import type { GameSave } from '../utils/gameSaves.js';
import { gridsMatch } from '../utils/gameSaves.js';
import {
  clearActiveSession,
  readActiveSession,
  readActiveSessions,
  writeActiveSession,
  type ActiveSessionSnapshot,
} from '../utils/activeSession.js';

const STORAGE_KEYS = {
  lastRoomCode: 'sudoku-last-room-code',
  lastPlayerName: 'sudoku-last-player-name',
  lastDifficulty: 'sudoku-last-difficulty',
} as const;

function persistRoom(roomCode: string, playerName: string, difficulty: Difficulty) {
  try {
    localStorage.setItem(STORAGE_KEYS.lastRoomCode, roomCode);
    localStorage.setItem(STORAGE_KEYS.lastPlayerName, playerName);
    localStorage.setItem(STORAGE_KEYS.lastDifficulty, difficulty);
  } catch {
    // ignore
  }
}

function clearPersistedRoom() {
  try {
    localStorage.removeItem(STORAGE_KEYS.lastRoomCode);
    localStorage.removeItem(STORAGE_KEYS.lastPlayerName);
    localStorage.removeItem(STORAGE_KEYS.lastDifficulty);
  } catch {
    // ignore
  }
}

export type EntryMode = 'value' | 'notes';

interface MoveHistoryEntry {
  cellIndex: number;
  previousValue: number | null;
  previousNotes: number[];
}

type RoomLocalState = {
  notes: Map<number, Set<number>>;
  moveHistory: MoveHistoryEntry[];
};

function emptyLocalState(): RoomLocalState {
  return { notes: new Map(), moveHistory: [] };
}

function movesMapFromPlayerState(playerState: RoomState['playerState']): Map<number, number> {
  if (!playerState) return new Map();
  return playerState.moves instanceof Map
    ? new Map(playerState.moves)
    : new Map(Object.entries(playerState.moves || {}).map(([k, v]) => [Number(k), v as number]));
}

function movesRecord(moves: Map<number, number>): Record<string, number> {
  const record: Record<string, number> = {};
  for (const [index, value] of moves) record[String(index)] = value;
  return record;
}

function mapFromRecord(record: Record<string, number> | undefined): Map<number, number> {
  const map = new Map<number, number>();
  if (!record) return map;
  for (const [key, value] of Object.entries(record)) {
    const index = Number(key);
    if (!Number.isInteger(index) || typeof value !== 'number') continue;
    map.set(index, value);
  }
  return map;
}

function notesRecord(notes: Map<number, Set<number>>): Record<string, number[]> {
  const record: Record<string, number[]> = {};
  for (const [index, digits] of notes) {
    if (digits.size > 0) record[String(index)] = Array.from(digits).sort((a, b) => a - b);
  }
  return record;
}

function notesMapFromRecord(record: Record<string, number[]> | undefined): Map<number, Set<number>> {
  const map = new Map<number, Set<number>>();
  if (!record) return map;
  for (const [key, digits] of Object.entries(record)) {
    if (!Array.isArray(digits) || digits.length === 0) continue;
    const cleaned = digits.filter((digit) => Number.isInteger(digit) && digit >= 1 && digit <= 9);
    if (cleaned.length > 0) map.set(Number(key), new Set(cleaned));
  }
  return map;
}

function moveDiffs(
  local: Map<number, number>,
  server: Map<number, number>,
  mode: 'local-wins' | 'fill-gaps',
  grid: (number | null)[],
): Array<{ cellIndex: number; value: number | null }> {
  const diffs: Array<{ cellIndex: number; value: number | null }> = [];
  if (mode === 'fill-gaps') {
    for (const [index, value] of local) {
      if (grid[index] != null) continue;
      if (!server.has(index)) diffs.push({ cellIndex: index, value });
    }
    return diffs;
  }
  const indexes = new Set<number>([...local.keys(), ...server.keys()]);
  for (const index of indexes) {
    if (grid[index] != null) continue;
    const localValue = local.has(index) ? local.get(index)! : null;
    const serverValue = server.has(index) ? server.get(index)! : null;
    if (localValue !== serverValue) diffs.push({ cellIndex: index, value: localValue });
  }
  return diffs;
}

function applyMoveDiffs(
  base: Map<number, number>,
  diffs: Array<{ cellIndex: number; value: number | null }>,
): Map<number, number> {
  const merged = new Map(base);
  for (const diff of diffs) {
    if (diff.value === null) merged.delete(diff.cellIndex);
    else merged.set(diff.cellIndex, diff.value);
  }
  return merged;
}

function snapshotFromState(
  room: RoomState,
  notes: Map<number, Set<number>>,
): ActiveSessionSnapshot | null {
  if (!room.playerState) return null;
  return {
    roomCode: room.roomCode,
    playerId: room.playerState.playerId,
    playerName: room.playerState.playerName || 'Player',
    difficulty: room.difficulty,
    puzzle: room.puzzle,
    moves: movesRecord(movesMapFromPlayerState(room.playerState)),
    notes: notesRecord(notes),
    timerStartTime: room.playerState.timerStartTime,
    completionTime: room.playerState.completionTime,
    savedAt: Date.now(),
  };
}

function notesArrayFromMap(notes: Map<number, Set<number>>, cellIndex: number): number[] {
  const set = notes.get(cellIndex);
  if (!set || set.size === 0) return [];
  return Array.from(set).sort((a, b) => a - b);
}

function convertPlayerState(playerState: any) {
  if (!playerState) return null;
  return {
    ...playerState,
    moves: playerState.moves instanceof Map
      ? playerState.moves
      : new Map(Object.entries(playerState.moves || {}).map(([k, v]) => [Number(k), v as number])),
    completionTime: playerState.completionTime || null,
  };
}

export function useGameState() {
  const [roomsByCode, setRoomsByCode] = useState<Record<string, RoomState>>({});
  const [activeRoomCode, setActiveRoomCode] = useState<string | null>(null);
  const [isConnected, setIsConnected] = useState(false);
  const [selectedNumber, setSelectedNumber] = useState<number | null>(null);
  const [clearModeActive, setClearModeActive] = useState(false);
  const [entryMode, setEntryModeState] = useState<EntryMode>('value');
  const [cellNotes, setCellNotes] = useState<Map<number, Set<number>>>(() => new Map());
  const [showCandidates, setShowCandidates] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [isRestoringSession, setIsRestoringSession] = useState(false);
  /** Bumps when undo stack changes so the Undo button enables/disables correctly. */
  const [historyVersion, setHistoryVersion] = useState(0);

  const roomsByCodeRef = useRef<Record<string, RoomState>>({});
  const activeRoomCodeRef = useRef<string | null>(null);
  const roomLocalsRef = useRef<Map<string, RoomLocalState>>(new Map());
  const cellNotesRef = useRef<Map<number, Set<number>>>(new Map());
  const moveHistoryRef = useRef<MoveHistoryEntry[]>([]);
  const pendingLoadRef = useRef<GameSave | null>(null);
  const attemptedRoomRef = useRef<string | null>(null);
  const restoreAttemptedRef = useRef<Set<string>>(new Set());

  const roomState = useMemo(() => {
    if (!activeRoomCode) return null;
    return roomsByCode[activeRoomCode] ?? null;
  }, [roomsByCode, activeRoomCode]);

  const joinedRooms = useMemo(
    () => Object.values(roomsByCode).sort((a, b) => a.roomCode.localeCompare(b.roomCode)),
    [roomsByCode],
  );

  useEffect(() => {
    roomsByCodeRef.current = roomsByCode;
  }, [roomsByCode]);

  useEffect(() => {
    activeRoomCodeRef.current = activeRoomCode;
  }, [activeRoomCode]);

  useEffect(() => {
    cellNotesRef.current = cellNotes;
  }, [cellNotes]);

  const persistLocalForRoom = useCallback((roomCode: string | null) => {
    if (!roomCode) return;
    roomLocalsRef.current.set(roomCode, {
      notes: new Map(cellNotesRef.current),
      moveHistory: [...moveHistoryRef.current],
    });
  }, []);

  const loadLocalForRoom = useCallback((roomCode: string | null) => {
    if (!roomCode) {
      cellNotesRef.current = new Map();
      moveHistoryRef.current = [];
      setCellNotes(new Map());
      setHistoryVersion((v) => v + 1);
      return;
    }
    const local = roomLocalsRef.current.get(roomCode) ?? emptyLocalState();
    if (!roomLocalsRef.current.has(roomCode)) {
      roomLocalsRef.current.set(roomCode, local);
    }
    cellNotesRef.current = new Map(local.notes);
    moveHistoryRef.current = [...local.moveHistory];
    setCellNotes(new Map(local.notes));
    setHistoryVersion((v) => v + 1);
  }, []);

  const upsertRoom = useCallback((next: RoomState, makeActive = true) => {
    const code = next.roomCode.trim().toUpperCase();
    const normalized = { ...next, roomCode: code };
    roomsByCodeRef.current = { ...roomsByCodeRef.current, [code]: normalized };
    setRoomsByCode(roomsByCodeRef.current);
    if (makeActive) {
      const prevActive = activeRoomCodeRef.current;
      if (prevActive && prevActive !== code) {
        persistLocalForRoom(prevActive);
      }
      activeRoomCodeRef.current = code;
      setActiveRoomCode(code);
      if (prevActive !== code) {
        loadLocalForRoom(code);
      }
    }
  }, [persistLocalForRoom, loadLocalForRoom]);

  const patchRoom = useCallback((roomCode: string, updater: (prev: RoomState) => RoomState | null) => {
    const prev = roomsByCodeRef.current[roomCode];
    if (!prev) return;
    const next = updater(prev);
    if (!next) {
      const { [roomCode]: _, ...rest } = roomsByCodeRef.current;
      roomsByCodeRef.current = rest;
      setRoomsByCode(rest);
      return;
    }
    roomsByCodeRef.current = { ...roomsByCodeRef.current, [roomCode]: next };
    setRoomsByCode(roomsByCodeRef.current);
  }, []);

  useEffect(() => {
    if (!roomState?.playerState) return;
    const snapshot = snapshotFromState(roomState, cellNotes);
    if (snapshot) writeActiveSession(snapshot);
  }, [roomState, cellNotes]);

  const clearMoveHistory = useCallback(() => {
    if (moveHistoryRef.current.length === 0) return;
    moveHistoryRef.current = [];
    const code = activeRoomCodeRef.current;
    if (code) {
      const local = roomLocalsRef.current.get(code) ?? emptyLocalState();
      local.moveHistory = [];
      roomLocalsRef.current.set(code, local);
    }
    setHistoryVersion((v) => v + 1);
  }, []);

  const pushMoveHistory = useCallback((entry: MoveHistoryEntry) => {
    moveHistoryRef.current.push(entry);
    const code = activeRoomCodeRef.current;
    if (code) {
      const local = roomLocalsRef.current.get(code) ?? emptyLocalState();
      local.moveHistory = [...moveHistoryRef.current];
      roomLocalsRef.current.set(code, local);
    }
    setHistoryVersion((v) => v + 1);
  }, []);

  const snapshotCellForHistory = useCallback((cellIndex: number): MoveHistoryEntry | null => {
    const code = activeRoomCodeRef.current;
    const playerState = code ? roomsByCodeRef.current[code]?.playerState : null;
    if (!playerState) return null;
    const moves = movesMapFromPlayerState(playerState);
    return {
      cellIndex,
      previousValue: moves.get(cellIndex) ?? null,
      previousNotes: notesArrayFromMap(cellNotesRef.current, cellIndex),
    };
  }, []);

  useEffect(() => {
    const socket = socketService.getSocket();
    if (!socket) return;

    const onConnect = () => setIsConnected(true);
    const onDisconnect = () => setIsConnected(false);
    setIsConnected(socket.connected);
    socket.on('connect', onConnect);
    socket.on('disconnect', onDisconnect);

    // Rejoin every open room after reconnect
    const handleReconnect = () => {
      const rooms = Object.values(roomsByCodeRef.current);
      for (const room of rooms) {
        if (!room.playerState) continue;
        const playerName = room.playerState.playerName || 'Player';
        socketService.joinRoom(room.roomCode, playerName);
      }
    };

    socket.on('connect', handleReconnect);
    if (socket.connected) {
      handleReconnect();
    }

    const applyJoinedRoom = (data: RoomJoinedEvent, isCreate: boolean) => {
      setIsRestoringSession(false);
      restoreAttemptedRef.current.delete(data.roomCode.toUpperCase());
      const playerName = data.playerState?.playerName || 'Player';
      persistRoom(data.roomCode, playerName, data.difficulty);

      const prev = roomsByCodeRef.current[data.roomCode];
      const serverPlayer = convertPlayerState(data.playerState);
      const serverMoves = movesMapFromPlayerState(serverPlayer);
      const sameSession =
        !!prev &&
        gridsMatch(prev.puzzle.grid, data.puzzle.grid) &&
        prev.roomCode === data.roomCode &&
        prev.playerState?.playerId === data.playerState?.playerId;

      const snapshot =
        readActiveSessions().find((s) => s.roomCode.toUpperCase() === data.roomCode.toUpperCase()) ??
        null;
      const snapshotMatches =
        !!snapshot &&
        snapshot.roomCode === data.roomCode &&
        gridsMatch(snapshot.puzzle.grid, data.puzzle.grid);

      let diffs: Array<{ cellIndex: number; value: number | null }> = [];
      let mergedMoves = serverMoves;
      if (sameSession && prev?.playerState) {
        diffs = moveDiffs(
          movesMapFromPlayerState(prev.playerState),
          serverMoves,
          'local-wins',
          data.puzzle.grid,
        );
        mergedMoves = applyMoveDiffs(serverMoves, diffs);
      } else if (snapshot && snapshotMatches && snapshot.playerId === data.playerState?.playerId) {
        diffs = moveDiffs(mapFromRecord(snapshot.moves), serverMoves, 'fill-gaps', data.puzzle.grid);
        mergedMoves = applyMoveDiffs(serverMoves, diffs);
      }

      // Fresh join/create focuses the room; soft reconnect of an already-open room does not steal focus
      const makingActive =
        isCreate ||
        activeRoomCodeRef.current === null ||
        activeRoomCodeRef.current === data.roomCode ||
        !sameSession;

      if (!sameSession) {
        const notes = snapshot && snapshotMatches ? notesMapFromRecord(snapshot.notes) : new Map();
        roomLocalsRef.current.set(data.roomCode, {
          notes,
          moveHistory: [],
        });
        if (makingActive) {
          cellNotesRef.current = new Map(notes);
          moveHistoryRef.current = [];
          setCellNotes(new Map(notes));
          setHistoryVersion((v) => v + 1);
        }
      }

      const next: RoomState = {
        roomCode: data.roomCode,
        puzzle: data.puzzle,
        difficulty: data.difficulty,
        playerState: serverPlayer ? { ...serverPlayer, moves: mergedMoves } : null,
        allPlayers: data.allPlayers,
      };
      upsertRoom(next, makingActive);
      setError(null);

      for (const diff of diffs) {
        socketService.makeMove(diff.cellIndex, diff.value, data.roomCode);
      }
    };

    const handleRoomCreated = (data: RoomJoinedEvent) => {
      applyJoinedRoom(data, true);
    };

    const handleRoomJoined = (data: RoomJoinedEvent) => {
      applyJoinedRoom(data, false);
    };

    const handleRoomError = (error: { message: string }) => {
      if (error.message === 'Room not found') {
        const attempted = attemptedRoomRef.current?.trim().toUpperCase() ?? '';
        const liveRoom = attempted ? roomsByCodeRef.current[attempted] : null;
        const live = liveRoom
          ? snapshotFromState(
              liveRoom,
              roomLocalsRef.current.get(attempted)?.notes ?? cellNotesRef.current,
            )
          : null;
        const stored =
          readActiveSessions().find((s) => s.roomCode.toUpperCase() === attempted) ??
          readActiveSession();
        const source =
          live && live.roomCode.toUpperCase() === attempted
            ? live
            : stored && stored.roomCode.toUpperCase() === attempted
              ? stored
              : null;
        if (source && !restoreAttemptedRef.current.has(attempted)) {
          restoreAttemptedRef.current.add(attempted);
          setIsRestoringSession(true);
          socketService.restoreRoom(source);
          return;
        }
        restoreAttemptedRef.current.delete(attempted);
        setIsRestoringSession(false);
        if (attempted) {
          clearActiveSession(attempted);
          roomLocalsRef.current.delete(attempted);
          const { [attempted]: _, ...rest } = roomsByCodeRef.current;
          roomsByCodeRef.current = rest;
          setRoomsByCode(rest);
          if (activeRoomCodeRef.current === attempted) {
            const nextCode = Object.keys(rest)[0] ?? null;
            activeRoomCodeRef.current = nextCode;
            setActiveRoomCode(nextCode);
            loadLocalForRoom(nextCode);
          }
          if (Object.keys(rest).length === 0) {
            clearPersistedRoom();
          }
        }
        setError('Room no longer available. It may have expired or the server restarted. Create a new room or enter another code.');
      } else {
        setError(error.message);
      }
    };

    const resolveEventRoom = (roomCode: string | undefined, playerId: string): string | null => {
      if (roomCode && roomsByCodeRef.current[roomCode]) return roomCode;
      // Legacy events without roomCode: match by membership in a single room only
      const matches = Object.values(roomsByCodeRef.current).filter((room) =>
        room.allPlayers.some((p) => p.playerId === playerId) ||
        room.playerState?.playerId === playerId,
      );
      if (matches.length === 1) return matches[0]!.roomCode;
      if (activeRoomCodeRef.current && roomsByCodeRef.current[activeRoomCodeRef.current]) {
        return activeRoomCodeRef.current;
      }
      return null;
    };

    const handleMoveMade = (data: MoveMadeEvent) => {
      const roomCode = resolveEventRoom(data.roomCode, data.playerId);
      if (!roomCode) return;

      const room = roomsByCodeRef.current[roomCode];
      const ourId = room?.playerState?.playerId;
      if (
        ourId &&
        data.playerId === ourId &&
        data.value !== null &&
        data.value !== 0
      ) {
        if (activeRoomCodeRef.current === roomCode) {
          setCellNotes((prev) => {
            const next = new Map(prev);
            next.delete(data.cellIndex);
            cellNotesRef.current = next;
            const local = roomLocalsRef.current.get(roomCode) ?? emptyLocalState();
            local.notes = next;
            roomLocalsRef.current.set(roomCode, local);
            return next;
          });
        } else {
          const local = roomLocalsRef.current.get(roomCode) ?? emptyLocalState();
          const notes = new Map(local.notes);
          notes.delete(data.cellIndex);
          local.notes = notes;
          roomLocalsRef.current.set(roomCode, local);
        }
      }

      patchRoom(roomCode, (prev) => {
        const updatedPlayers = prev.allPlayers.map((p) => {
          const updatedPlayer = data.allPlayers.find((ap) => ap.playerId === p.playerId);
          return updatedPlayer || p;
        });

        let updatedPlayerState = prev.playerState;
        if (prev.playerState && prev.playerState.playerId === data.playerId) {
          const moves = prev.playerState.moves instanceof Map
            ? new Map(prev.playerState.moves)
            : new Map(Object.entries(prev.playerState.moves || {}).map(([k, v]) => [Number(k), v as number]));

          if (data.value === null || data.value === 0) {
            moves.delete(data.cellIndex);
          } else {
            moves.set(data.cellIndex, data.value);
          }

          const playerProgress = data.allPlayers.find((p) => p.playerId === data.playerId);
          updatedPlayerState = {
            ...prev.playerState,
            moves,
            progress: playerProgress?.progress || prev.playerState.progress,
            timerStartTime: playerProgress?.timerStartTime || prev.playerState.timerStartTime,
            completionTime: playerProgress?.completionTime || prev.playerState.completionTime,
          };
        }

        return {
          ...prev,
          playerState: updatedPlayerState,
          allPlayers: updatedPlayers,
        };
      });
    };

    const handleMoveError = (error: { message: string }) => {
      setError(error.message);
    };

    const handlePuzzleRestarted = (data: PuzzleRestartedEvent) => {
      const roomCode = resolveEventRoom(data.roomCode, data.playerId);
      if (!roomCode) return;

      const room = roomsByCodeRef.current[roomCode];
      const isOurRestart = room?.playerState?.playerId === data.playerId;
      const pendingLoad = isOurRestart && activeRoomCodeRef.current === roomCode
        ? pendingLoadRef.current
        : null;
      if (isOurRestart && activeRoomCodeRef.current === roomCode) {
        pendingLoadRef.current = null;
        moveHistoryRef.current = [];
        setHistoryVersion((v) => v + 1);

        if (pendingLoad) {
          const notesMap = new Map<number, Set<number>>();
          for (const [key, digits] of Object.entries(pendingLoad.notes)) {
            if (digits.length > 0) {
              notesMap.set(Number(key), new Set(digits));
            }
          }
          cellNotesRef.current = notesMap;
          setCellNotes(notesMap);
          roomLocalsRef.current.set(roomCode, { notes: notesMap, moveHistory: [] });
        } else {
          setCellNotes(new Map());
          cellNotesRef.current = new Map();
          roomLocalsRef.current.set(roomCode, emptyLocalState());
        }
      } else if (isOurRestart) {
        roomLocalsRef.current.set(roomCode, emptyLocalState());
      }

      patchRoom(roomCode, (prev) => {
        const updatedPlayerState =
          prev.playerState?.playerId === data.playerId
            ? convertPlayerState(data.playerState)
            : prev.playerState;
        return {
          ...prev,
          playerState: updatedPlayerState,
          allPlayers: data.allPlayers,
        };
      });

      if (pendingLoad) {
        const moves = new Map<number, number>();
        for (const [key, value] of Object.entries(pendingLoad.moves)) {
          const cellIndex = Number(key);
          if (!Number.isFinite(cellIndex) || value < 1 || value > 9) continue;
          moves.set(cellIndex, value);
          socketService.makeMove(cellIndex, value, roomCode);
        }
        patchRoom(roomCode, (prev) => {
          if (!prev?.playerState) return prev;
          return {
            ...prev,
            playerState: {
              ...prev.playerState,
              moves,
              progress: pendingLoad.progress,
              timerStartTime: pendingLoad.timerStartTime,
              completionTime: pendingLoad.completionTime,
            },
          };
        });
      }
    };

    const handlePlayerJoined = (data: PlayerRosterEvent) => {
      const roomCode = resolveEventRoom(data.roomCode, data.playerId);
      if (!roomCode) return;
      patchRoom(roomCode, (prev) => ({
        ...prev,
        allPlayers: data.allPlayers,
      }));
    };

    const handlePlayerLeft = (data: PlayerRosterEvent) => {
      const roomCode = resolveEventRoom(data.roomCode, data.playerId);
      if (!roomCode) return;
      patchRoom(roomCode, (prev) => ({
        ...prev,
        allPlayers: data.allPlayers,
      }));
    };

    const handlePlayerNameUpdated = (data: PlayerRosterEvent) => {
      const roomCode = resolveEventRoom(data.roomCode, data.playerId);
      if (!roomCode) return;
      const newName = data.newName ?? data.playerName ?? '';
      patchRoom(roomCode, (prev) => {
        let updatedPlayerState = prev.playerState;
        if (prev.playerState && prev.playerState.playerId === data.playerId) {
          updatedPlayerState = {
            ...prev.playerState,
            playerName: newName,
          };
        }
        return {
          ...prev,
          playerState: updatedPlayerState,
          allPlayers: data.allPlayers,
        };
      });
    };

    socketService.onRoomCreated(handleRoomCreated);
    socketService.onRoomJoined(handleRoomJoined);
    socketService.onRoomError(handleRoomError);
    socketService.onMoveMade(handleMoveMade);
    socketService.onMoveError(handleMoveError);
    socketService.onPuzzleRestarted(handlePuzzleRestarted);
    socketService.onPlayerJoined(handlePlayerJoined);
    socketService.onPlayerLeft(handlePlayerLeft);
    socketService.onPlayerNameUpdated(handlePlayerNameUpdated);

    return () => {
      socket.off('connect', onConnect);
      socket.off('disconnect', onDisconnect);
      socket.off('connect', handleReconnect);
      socketService.off('room-created', handleRoomCreated);
      socketService.off('room-joined', handleRoomJoined);
      socketService.off('room-error', handleRoomError);
      socketService.off('move-made', handleMoveMade);
      socketService.off('move-error', handleMoveError);
      socketService.off('puzzle-restarted', handlePuzzleRestarted);
      socketService.off('player-joined', handlePlayerJoined);
      socketService.off('player-left', handlePlayerLeft);
      socketService.off('player-name-updated', handlePlayerNameUpdated);
    };
  }, [upsertRoom, patchRoom, loadLocalForRoom]);

  const createRoom = useCallback((difficulty: Difficulty, playerName: string) => {
    socketService.createRoom(difficulty, playerName);
  }, []);

  const joinRoom = useCallback((roomCode: string, playerName: string) => {
    const normalized = roomCode.trim().toUpperCase();
    attemptedRoomRef.current = normalized;
    restoreAttemptedRef.current.delete(normalized);
    socketService.joinRoom(normalized, playerName);
  }, []);

  const switchRoom = useCallback((roomCode: string) => {
    const normalized = roomCode.trim().toUpperCase();
    if (!roomsByCodeRef.current[normalized]) return;
    if (activeRoomCodeRef.current === normalized) return;
    persistLocalForRoom(activeRoomCodeRef.current);
    activeRoomCodeRef.current = normalized;
    setActiveRoomCode(normalized);
    loadLocalForRoom(normalized);
    setSelectedNumber(null);
    setClearModeActive(false);
    setEntryModeState('value');
    const room = roomsByCodeRef.current[normalized];
    if (room?.playerState) {
      persistRoom(normalized, room.playerState.playerName || 'Player', room.difficulty);
    }
  }, [persistLocalForRoom, loadLocalForRoom]);

  const leaveRoom = useCallback((roomCode?: string) => {
    const target = (roomCode ?? activeRoomCodeRef.current)?.trim().toUpperCase() ?? null;
    if (!target) return;

    persistLocalForRoom(activeRoomCodeRef.current);
    socketService.leaveRoom(target);
    clearActiveSession(target);
    roomLocalsRef.current.delete(target);

    const { [target]: _, ...rest } = roomsByCodeRef.current;
    roomsByCodeRef.current = rest;
    setRoomsByCode(rest);

    if (activeRoomCodeRef.current === target) {
      const nextCode = Object.keys(rest).sort()[0] ?? null;
      activeRoomCodeRef.current = nextCode;
      setActiveRoomCode(nextCode);
      loadLocalForRoom(nextCode);
      setSelectedNumber(null);
      setClearModeActive(false);
      setEntryModeState('value');
      if (nextCode) {
        const nextRoom = rest[nextCode];
        if (nextRoom?.playerState) {
          persistRoom(nextCode, nextRoom.playerState.playerName || 'Player', nextRoom.difficulty);
        }
      } else {
        clearPersistedRoom();
      }
    }
  }, [persistLocalForRoom, loadLocalForRoom]);

  const updatePlayerName = useCallback((newName: string) => {
    socketService.updatePlayerName(newName);
  }, []);

  const makeMove = useCallback((cellIndex: number, value: number | null) => {
    const code = activeRoomCodeRef.current;
    if (!code) return;
    const prev = roomsByCodeRef.current[code];
    if (!prev?.playerState) return;

    const moves = movesMapFromPlayerState(prev.playerState);
    if (value === null || value === 0) {
      moves.delete(cellIndex);
    } else {
      moves.set(cellIndex, value);
    }
    const next = {
      ...prev,
      playerState: {
        ...prev.playerState,
        moves,
      },
    };
    roomsByCodeRef.current = { ...roomsByCodeRef.current, [code]: next };
    setRoomsByCode(roomsByCodeRef.current);

    socketService.makeMove(cellIndex, value, code);
  }, []);

  const selectNumber = useCallback((number: number | null) => {
    setSelectedNumber(number);
    if (number !== null) {
      setClearModeActive(false);
    }
  }, []);

  const activateClearMode = useCallback(() => {
    setSelectedNumber(null);
    setClearModeActive(true);
  }, []);

  const setEntryMode = useCallback((mode: EntryMode) => {
    setEntryModeState(mode);
    setClearModeActive(false);
  }, []);

  const getCellNotes = useCallback(
    (cellIndex: number): number[] => {
      return notesArrayFromMap(cellNotes, cellIndex);
    },
    [cellNotes],
  );

  const restoreCellNotes = useCallback((cellIndex: number, notes: number[]) => {
    setCellNotes((prev) => {
      const next = new Map(prev);
      if (notes.length === 0) {
        if (!next.has(cellIndex)) return prev;
        next.delete(cellIndex);
      } else {
        next.set(cellIndex, new Set(notes));
      }
      cellNotesRef.current = next;
      const code = activeRoomCodeRef.current;
      if (code) {
        const local = roomLocalsRef.current.get(code) ?? emptyLocalState();
        local.notes = next;
        roomLocalsRef.current.set(code, local);
      }
      return next;
    });
  }, []);

  const clearCellNotes = useCallback((cellIndex: number) => {
    const snapshot = snapshotCellForHistory(cellIndex);
    if (!snapshot || snapshot.previousNotes.length === 0) return;

    pushMoveHistory(snapshot);
    setCellNotes((prev) => {
      if (!prev.has(cellIndex)) return prev;
      const next = new Map(prev);
      next.delete(cellIndex);
      cellNotesRef.current = next;
      const code = activeRoomCodeRef.current;
      if (code) {
        const local = roomLocalsRef.current.get(code) ?? emptyLocalState();
        local.notes = next;
        roomLocalsRef.current.set(code, local);
      }
      return next;
    });
  }, [snapshotCellForHistory, pushMoveHistory]);

  const toggleCellNote = useCallback(
    (cellIndex: number, digit: number) => {
      if (!roomState?.playerState) return;
      if (roomState.puzzle.grid[cellIndex] !== null) return;
      const moves = movesMapFromPlayerState(roomState.playerState);
      if (moves.get(cellIndex)) return;

      const snapshot = snapshotCellForHistory(cellIndex);
      if (snapshot) {
        pushMoveHistory(snapshot);
      }

      setCellNotes((prev) => {
        const next = new Map(prev);
        const existing = next.get(cellIndex);
        const updated = existing ? new Set(existing) : new Set<number>();
        if (updated.has(digit)) {
          updated.delete(digit);
        } else {
          updated.add(digit);
        }
        if (updated.size === 0) {
          next.delete(cellIndex);
        } else {
          next.set(cellIndex, updated);
        }
        cellNotesRef.current = next;
        const code = activeRoomCodeRef.current;
        if (code) {
          const local = roomLocalsRef.current.get(code) ?? emptyLocalState();
          local.notes = next;
          roomLocalsRef.current.set(code, local);
        }
        return next;
      });
    },
    [roomState, snapshotCellForHistory, pushMoveHistory],
  );

  const fillCell = useCallback((cellIndex: number, value: number) => {
    if (!roomState?.playerState) return;

    const snapshot = snapshotCellForHistory(cellIndex);
    if (
      snapshot &&
      (snapshot.previousValue !== value || snapshot.previousNotes.length > 0)
    ) {
      pushMoveHistory(snapshot);
    }

    setCellNotes((prev) => {
      if (!prev.has(cellIndex)) return prev;
      const next = new Map(prev);
      next.delete(cellIndex);
      cellNotesRef.current = next;
      const code = activeRoomCodeRef.current;
      if (code) {
        const local = roomLocalsRef.current.get(code) ?? emptyLocalState();
        local.notes = next;
        roomLocalsRef.current.set(code, local);
      }
      return next;
    });
    makeMove(cellIndex, value);
  }, [roomState, makeMove, snapshotCellForHistory, pushMoveHistory]);

  const clearCell = useCallback((cellIndex: number) => {
    if (!roomState?.playerState) return;

    const snapshot = snapshotCellForHistory(cellIndex);
    if (
      snapshot &&
      (snapshot.previousValue !== null || snapshot.previousNotes.length > 0)
    ) {
      pushMoveHistory(snapshot);
    }

    makeMove(cellIndex, null);
  }, [roomState, makeMove, snapshotCellForHistory, pushMoveHistory]);

  const undo = useCallback(() => {
    const code = activeRoomCodeRef.current;
    if (!code || !roomsByCodeRef.current[code]?.playerState || moveHistoryRef.current.length === 0) {
      return;
    }

    const lastMove = moveHistoryRef.current.pop();
    if (!lastMove) return;
    const local = roomLocalsRef.current.get(code) ?? emptyLocalState();
    local.moveHistory = [...moveHistoryRef.current];
    roomLocalsRef.current.set(code, local);
    setHistoryVersion((v) => v + 1);

    restoreCellNotes(lastMove.cellIndex, lastMove.previousNotes);

    const moves = movesMapFromPlayerState(roomsByCodeRef.current[code]!.playerState);
    const currentValue = moves.get(lastMove.cellIndex) ?? null;
    if (currentValue !== lastMove.previousValue) {
      makeMove(lastMove.cellIndex, lastMove.previousValue);
    }
  }, [makeMove, restoreCellNotes]);

  const canUndo = useCallback((): boolean => {
    return historyVersion >= 0 && moveHistoryRef.current.length > 0;
  }, [historyVersion]);

  const restartPuzzle = useCallback(() => {
    const code = activeRoomCodeRef.current;
    if (!code || !roomsByCodeRef.current[code]?.playerState) return;
    clearMoveHistory();
    socketService.restartPuzzle(code);
  }, [clearMoveHistory]);

  const canRestartPuzzle = useCallback((): boolean => {
    return !!roomState?.playerState;
  }, [roomState]);

  const getNotesSnapshot = useCallback((): Record<string, number[]> => {
    const notes: Record<string, number[]> = {};
    for (const [cellIndex, digits] of cellNotesRef.current.entries()) {
      if (digits.size > 0) {
        notes[String(cellIndex)] = Array.from(digits).sort((a, b) => a - b);
      }
    }
    return notes;
  }, []);

  const loadSavedGame = useCallback((save: GameSave): { ok: true } | { ok: false; error: string } => {
    const code = activeRoomCodeRef.current;
    const current = code ? roomsByCodeRef.current[code] : null;
    if (!current?.playerState) {
      return { ok: false, error: 'Join or create a room before loading a save.' };
    }
    if (!gridsMatch(current.puzzle.grid, save.puzzleGrid)) {
      return { ok: false, error: 'That save is for a different puzzle. Load it in a matching room.' };
    }

    pendingLoadRef.current = save;
    clearMoveHistory();
    socketService.restartPuzzle(code!);
    return { ok: true };
  }, [clearMoveHistory]);

  const getCellValue = useCallback((cellIndex: number): number | null => {
    if (!roomState) return null;
    if (roomState.puzzle.grid[cellIndex] !== null) {
      return roomState.puzzle.grid[cellIndex];
    }
    if (!roomState.playerState) return null;
    const moves = roomState.playerState.moves instanceof Map
      ? roomState.playerState.moves
      : new Map(Object.entries(roomState.playerState.moves || {}).map(([k, v]) => [Number(k), v as number]));
    return moves.get(cellIndex) || null;
  }, [roomState]);

  const getCellCandidates = useCallback((cellIndex: number): number[] => {
    if (!roomState?.playerState) return [];
    const moves = roomState.playerState.moves instanceof Map
      ? roomState.playerState.moves
      : new Map(Object.entries(roomState.playerState.moves || {}).map(([k, v]) => [Number(k), v as number]));
    return getCandidates(roomState.puzzle.grid, cellIndex, moves);
  }, [roomState]);

  const getCellConflicts = useCallback((cellIndex: number, value: number | null): number[] => {
    if (!roomState?.playerState || !value) return [];
    const moves = roomState.playerState.moves instanceof Map
      ? roomState.playerState.moves
      : new Map(Object.entries(roomState.playerState.moves || {}).map(([k, v]) => [Number(k), v as number]));
    return getConflicts(roomState.puzzle.grid, cellIndex, value, moves);
  }, [roomState]);

  const getHighlightedCells = useCallback((): number[] => {
    if (!roomState || selectedNumber === null) return [];
    const highlighted: number[] = [];
    for (let i = 0; i < 81; i++) {
      if (getCellValue(i) === selectedNumber) {
        highlighted.push(i);
      }
    }
    return highlighted;
  }, [selectedNumber, roomState, getCellValue]);

  const getCompletedDigits = useCallback((): number[] => {
    if (!roomState) return [];
    const completed: number[] = [];
    for (let digit = 1; digit <= 9; digit++) {
      const indices: number[] = [];
      for (let i = 0; i < 81; i++) {
        if (getCellValue(i) === digit) indices.push(i);
      }
      if (indices.length !== 9) continue;
      const hasConflict = indices.some((i) => getCellConflicts(i, digit).length > 0);
      if (!hasConflict) completed.push(digit);
    }
    return completed;
  }, [roomState, getCellValue, getCellConflicts]);

  return {
    roomState,
    joinedRooms,
    activeRoomCode,
    isConnected,
    isRestoringSession,
    selectedNumber,
    clearModeActive,
    entryMode,
    setEntryMode,
    showCandidates,
    error,
    setShowCandidates,
    createRoom,
    joinRoom,
    switchRoom,
    leaveRoom,
    updatePlayerName,
    selectNumber,
    activateClearMode,
    fillCell,
    clearCell,
    clearCellNotes,
    toggleCellNote,
    undo,
    canUndo,
    restartPuzzle,
    canRestartPuzzle,
    getNotesSnapshot,
    loadSavedGame,
    getCellValue,
    getCellCandidates,
    getCellConflicts,
    getHighlightedCells,
    getCompletedDigits,
    getCellNotes,
  };
}
