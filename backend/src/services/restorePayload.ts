import type { Difficulty, Puzzle } from '../types/game.types.js';

const DIFFICULTIES = new Set<Difficulty>(['very-easy', 'easy', 'medium', 'hard', 'very-hard']);
const MAX_SESSION_AGE_MS = 24 * 60 * 60 * 1000;

export interface RestoreRoomInput {
  roomCode: string;
  difficulty: Difficulty;
  puzzle: Puzzle;
  playerName: string;
  playerId: string;
  moves: Map<number, number>;
  timerStartTime: number | null;
  completionTime: number | null;
}

export function gridsMatch(a: (number | null)[], b: (number | null)[]): boolean {
  if (a.length !== b.length) return false;
  return a.every((value, index) => value === b[index]);
}

function validTimestamp(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  const now = Date.now();
  if (value < now - MAX_SESSION_AGE_MS || value > now + 60_000) return null;
  return value;
}

export function parseRestorePayload(payload: unknown, playerId: string): RestoreRoomInput | null {
  if (!payload || typeof payload !== 'object') return null;
  const body = payload as Record<string, unknown>;
  const roomCode = typeof body.roomCode === 'string' ? body.roomCode.trim().toUpperCase() : '';
  if (!/^[A-Z0-9]{6}$/.test(roomCode)) return null;
  if (typeof body.difficulty !== 'string' || !DIFFICULTIES.has(body.difficulty as Difficulty)) return null;

  const puzzle = body.puzzle;
  if (!puzzle || typeof puzzle !== 'object') return null;
  const gridRaw = (puzzle as { grid?: unknown }).grid;
  const solutionRaw = (puzzle as { solution?: unknown }).solution;
  if (!Array.isArray(gridRaw) || !Array.isArray(solutionRaw)) return null;
  if (gridRaw.length !== 81 || solutionRaw.length !== 81) return null;

  const solution: number[] = [];
  for (const value of solutionRaw) {
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 9) return null;
    solution.push(value);
  }

  const grid: (number | null)[] = [];
  for (let index = 0; index < 81; index++) {
    const cell = gridRaw[index];
    if (cell === null) {
      grid.push(null);
      continue;
    }
    if (typeof cell !== 'number' || cell !== solution[index]) return null;
    grid.push(cell);
  }

  const moves = new Map<number, number>();
  if (body.moves && typeof body.moves === 'object') {
    for (const [key, value] of Object.entries(body.moves as Record<string, unknown>)) {
      const cellIndex = Number(key);
      if (!Number.isInteger(cellIndex) || cellIndex < 0 || cellIndex >= 81) continue;
      if (grid[cellIndex] !== null) continue;
      if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 9) continue;
      moves.set(cellIndex, value);
    }
  }

  const playerName = typeof body.playerName === 'string' && body.playerName.trim()
    ? body.playerName.trim().slice(0, 40)
    : 'Player';
  const timerStartTime = validTimestamp(body.timerStartTime);
  let completionTime = validTimestamp(body.completionTime);
  if (completionTime !== null && timerStartTime !== null && completionTime < timerStartTime) {
    completionTime = null;
  }

  return {
    roomCode,
    difficulty: body.difficulty as Difficulty,
    puzzle: { grid, solution },
    playerName,
    playerId,
    moves,
    timerStartTime,
    completionTime,
  };
}
