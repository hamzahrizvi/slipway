// Shared by the contract tests: a hand-moved clock and a helper that catches a ProviderError.
import { ProviderError } from '../../src/core/types.ts';
import type { Clock } from '../../src/core/types.ts';

export function makeClock(startMs = Date.UTC(2026, 0, 5, 9, 0, 0)): Clock & { advance(ms: number): void } {
  let ms = startMs;
  return {
    now: () => new Date(ms),
    sleep: async (n) => void (ms += n),
    advance: (n) => void (ms += n),
  };
}

/** The ProviderError a call fails with. Fails the test if the call works or throws anything else. */
export async function providerError(p: Promise<unknown>): Promise<ProviderError> {
  try {
    await p;
  } catch (e) {
    if (e instanceof ProviderError) return e;
    throw e;
  }
  throw new Error('expected a ProviderError, but the call succeeded');
}
