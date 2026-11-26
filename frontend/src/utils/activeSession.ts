import type { Difficulty, Puzzle } from '../types/game.types';

const STORAGE_KEY = 'sudoku-active-sessions';
const LEGACY_STORAGE_KEY = 'sudoku-active-session';
const MAX_AGE_MS = 24 * 60 * 60 * 1000;

/** Board kept in the browser so a deploy can put an open game back. */
export interface ActiveSessionSnapshot {
  roomCode: string;
  playerId: string;
  playerName: string;
  difficulty: Difficulty;
  puzzle: Puzzle;
  moves: Record<string, number>;
  notes: Record<string, number[]>;
  timerStartTime: number | null;
  completionTime: number | null;
  savedAt: number;
}

function isValidSnapshot(parsed: unknown): parsed is ActiveSessionSnapshot {
  if (!parsed || typeof parsed !== 'object') return false;
  const s = parsed as ActiveSessionSnapshot;
  return (
    typeof s.roomCode === 'string' &&
    Boolean(s.puzzle?.grid) &&
    Boolean(s.puzzle?.solution) &&
    Number.isFinite(s.savedAt)
  );
}

function isFresh(snapshot: ActiveSessionSnapshot): boolean {
  return Date.now() - snapshot.savedAt <= MAX_AGE_MS;
}

function readLegacySession(): ActiveSessionSnapshot | null {
  try {
    const raw = localStorage.getItem(LEGACY_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as unknown;
    if (!isValidSnapshot(parsed) || !isFresh(parsed)) {
      localStorage.removeItem(LEGACY_STORAGE_KEY);
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

/** All fresh room snapshots currently stored for this browser. */
export function readActiveSessions(): ActiveSessionSnapshot[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as unknown;
      if (Array.isArray(parsed)) {
        const fresh = parsed.filter(
          (item): item is ActiveSessionSnapshot => isValidSnapshot(item) && isFresh(item),
        );
        if (fresh.length !== parsed.length) {
          writeActiveSessions(fresh);
        }
        return fresh;
      }
    }
  } catch {
    // fall through to legacy
  }

  const legacy = readLegacySession();
  if (!legacy) return [];
  writeActiveSessions([legacy]);
  try {
    localStorage.removeItem(LEGACY_STORAGE_KEY);
  } catch {
    // ignore
  }
  return [legacy];
}

/** @deprecated Prefer readActiveSessions — kept for single-room restore paths. */
export function readActiveSession(): ActiveSessionSnapshot | null {
  const sessions = readActiveSessions();
  return sessions.length > 0 ? sessions[sessions.length - 1]! : null;
}

export function writeActiveSessions(snapshots: ActiveSessionSnapshot[]): void {
  try {
    const stamped = snapshots.map((s) => ({ ...s, savedAt: Date.now() }));
    localStorage.setItem(STORAGE_KEY, JSON.stringify(stamped));
  } catch {
    // ignore quota / private mode
  }
}

export function writeActiveSession(snapshot: ActiveSessionSnapshot): void {
  const sessions = readActiveSessions().filter(
    (s) => s.roomCode.toUpperCase() !== snapshot.roomCode.toUpperCase(),
  );
  sessions.push({ ...snapshot, savedAt: Date.now() });
  writeActiveSessions(sessions);
}

export function clearActiveSession(roomCode?: string): void {
  try {
    if (!roomCode) {
      localStorage.removeItem(STORAGE_KEY);
      localStorage.removeItem(LEGACY_STORAGE_KEY);
      return;
    }
    const code = roomCode.toUpperCase();
    const remaining = readActiveSessions().filter((s) => s.roomCode.toUpperCase() !== code);
    if (remaining.length === 0) {
      localStorage.removeItem(STORAGE_KEY);
      localStorage.removeItem(LEGACY_STORAGE_KEY);
    } else {
      writeActiveSessions(remaining);
    }
  } catch {
    // ignore
  }
}
