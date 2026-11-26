import React from 'react';
import { formatElapsedSeconds, useElapsedTimer } from './Timer.js';

interface ProgressBarProps {
  progress: number;
  label?: string;
  timerStartTime?: number | null;
  completionTime?: number | null;
  showTimer?: boolean;
}

export const ProgressBar: React.FC<ProgressBarProps> = ({
  progress,
  label,
  timerStartTime,
  completionTime,
  showTimer = true,
}) => {
  const clamped = Math.min(100, Math.max(0, progress));
  const timerVisible = showTimer && (timerStartTime !== undefined || completionTime !== undefined);
  const elapsed = useElapsedTimer(
    showTimer ? (timerStartTime ?? null) : null,
    showTimer ? (completionTime ?? null) : null,
  );
  const timeText = formatElapsedSeconds(elapsed);

  const isComplete = completionTime != null;

  return (
    <div className="progress-bar">
      {label && <div className="progress-bar__label">{label}</div>}
      <div className="progress-bar__container">
        <div
          className={`progress-bar__fill${isComplete ? ' progress-bar__fill--complete' : ''}`}
          style={{ height: `${clamped}%` }}
        />
        {isComplete && (
          <span className="progress-bar__trophy" title="Finished" aria-label="Finished">
            <svg viewBox="0 0 48 48" aria-hidden="true" focusable="false">
              <path
                fill="currentColor"
                d="M7 9h34v13.5c0 3.2-4.2 6-9.2 6.6V33h6.4v5.2H9.8V33h6.4v-3.9C11.2 28.5 7 25.7 7 22.5V9zm-1.2 3.2H4.2c-2.2 0-3.4 2.4-2.2 4.6 1 1.8 2.6 2.4 4 2.2v-3.2c-.8.2-1.4-.3-1.4-1.2s.7-1.4 1.6-1.4h.6V12.2zm36.4 0v3h.6c.9 0 1.6.5 1.6 1.4s-.6 1.4-1.4 1.2v3.2c1.4.2 3-.4 4-2.2 1.2-2.2 0-4.6-2.2-4.6h-2.6z"
              />
            </svg>
          </span>
        )}
        {timerVisible && (
          <div className="progress-bar__row">
            <span className="progress-bar__time">{timeText}</span>
          </div>
        )}
      </div>
    </div>
  );
};
