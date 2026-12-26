// The demo's heartbeat: steps every live world on the real clock, and sweeps and ticks on a slower beat.
import type { World } from '../core/types.ts';

const MAX_STEPS_PER_BEAT = 20; // one busy visitor cannot starve the others

export function startLoop(worlds: () => World[], opts: { stepMs?: number; sweepMs?: number; onError?: (err: unknown) => void } = {}): () => void {
  const onError = opts.onError ?? ((err) => console.error('demo loop:', err));
  // A beat that is still running when the next one is due is skipped, never run twice at once.
  const beat = (fn: (w: World) => Promise<void>) => {
    let busy = false;
    return async () => {
      if (busy) return;
      busy = true;
      // A world that expired while it was being stepped has lost its customer: its failure is not news.
      for (const w of worlds()) await fn(w).catch((err) => { if (worlds().includes(w)) onError(err); });
      busy = false;
    };
  };
  const step = setInterval(beat(async (w) => {
    for (let i = 0; i < MAX_STEPS_PER_BEAT && (await w.step()); i++);
  }), opts.stepMs ?? 250);
  const sweep = setInterval(beat(async (w) => {
    await w.engine.sweep(w.tenantId);
    await w.engine.tick();
  }), opts.sweepMs ?? 5_000);
  return () => { clearInterval(step); clearInterval(sweep); };
}
