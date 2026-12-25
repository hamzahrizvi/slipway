// Lab code: a clock that only moves when told to, so a seeded run repeats exactly.
import type { Clock } from '../core/types.ts';

export interface ManualClock extends Clock {
  advance(ms: number): void;
}

export function createManualClock(startMs = Date.UTC(2026, 0, 1)): ManualClock {
  let t = startMs;
  return {
    now: () => new Date(t),
    advance(ms) { t += ms; },
    async sleep(ms) { t += ms; },
  };
}
