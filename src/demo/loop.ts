// The demo's heartbeat: steps every live world on the real clock, and sweeps and ticks on a slower beat. Every visitor
// costs database transactions, so a world is only asked for work when there can be some, and seldom once its visitor left.
import type { Clock, World } from '../core/types.ts';
import { SWEEP_GRACE_MS } from '../sync/engine.ts';

const MAX_STEPS_PER_BEAT = 20; // one busy visitor cannot starve the others
/** A visitor whose last request is older than this has left. The page asks at least every two seconds where it matters. */
const HERE_MS = 60_000;
/** The queue is asked on every step beat for this long after a change or a job. Everything that waits for a time of its own
 *  (a retry, a rate limit, an outage's test call) waits less than this; what waits longer is found after the next tick. */
const BUSY_MS = 20_000;
/** With no change and no job for this long there is nothing left to notice: a lease, a removed field's jobs and timeouts
 *  without an answer all have their say within a minute. */
const REST_AFTER_MS = 120_000;
/** How often a world is looked after when it is at rest or its visitor left. With the sweep beat on top, well within a minute. */
const REST_EVERY_MS = 30_000;

/**
 * When the visitor last asked for anything, and last asked for a change, in ms. The loop sets `news` when it did something
 * that may show on the page.
 */
export interface Visit { seenAt: number; changedAt: number; news?: boolean }

interface LoopOptions {
  /** Absent: every world is stepped, swept and ticked on every beat. */
  visits?: { clock: Clock; of: (w: World) => Visit };
  onError?: (err: unknown) => void;
}

/** The two beats of the loop, each to be run again and again. One that is still running when it is due again is skipped. */
export function createBeats(worlds: () => World[], opts: LoopOptions = {}) {
  const { visits } = opts;
  const onError = opts.onError ?? ((err) => console.error('demo loop:', err));
  const now = () => visits!.clock.now().getTime();

  /** `look`: the queue may hold something new. Times are when the last job ran, tick began and sweep that got through began. */
  interface Pace { look: boolean; away: boolean; workedAt: number; tickedAt: number; sweptAt: number }
  const paces = new WeakMap<World, Pace>();
  const paceOf = (w: World): Pace => {
    const pace = paces.get(w) ?? { look: true, away: false, workedAt: 0, tickedAt: 0, sweptAt: 0 };
    paces.set(w, pace);
    return pace;
  };
  const isHere = (w: World) => now() - visits!.of(w).seenAt < HERE_MS;
  const quietFor = (w: World) => now() - Math.max(visits!.of(w).changedAt, paceOf(w).workedAt);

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

  const step = beat(async (w) => {
    const pace = paceOf(w);
    let most = MAX_STEPS_PER_BEAT;
    let next = () => w.step();
    if (visits) {
      const here = isHere(w);
      if (here && pace.away) pace.workedAt = now(); // back again: what came due meanwhile goes now
      pace.away = !here;
      const busy = here && quietFor(w) < BUSY_MS;
      if (!pace.look && !busy) return;
      pace.look = false;
      // Only the visitor ends a fault. Until then the same jobs fail again: with nobody there, one try a round is enough.
      // ponytail: so with a fault left on, several jobs that would succeed go out one per round. Tell them apart if it matters.
      const on = here ? [] : w.faults.truth().filter((t) => t.endedAt === null);
      if (on.length) most = 1;
      // Every webhook is refused until the visitor reconnects, and the sweep has found their events: only the queue is asked.
      if (on.some((t) => t.faultId === 'bad_signature')) next = () => w.engine.runOnce('demo');
    }
    let steps = 0;
    while (steps < most && (await next())) {
      steps++;
      if (!visits) continue;
      pace.workedAt = now();
      visits.of(w).news = true;
    }
    if (steps === MAX_STEPS_PER_BEAT) pace.look = true; // there may be more
  });

  const sweep = beat(async (w) => {
    const pace = paceOf(w);
    if (!visits) {
      await w.engine.sweep(w.tenantId);
    } else {
      const at = now();
      if ((!isHere(w) || quietFor(w) >= REST_AFTER_MS) && at - pace.tickedAt < REST_EVERY_MS) return;
      pace.tickedAt = at;
      // The simulated Stripe can be looked at for nothing. Once a sweep has seen its newest event, the next finds nothing.
      const newest = w.stripe.admin.snapshot().events.at(-1);
      if (newest && newest.created * 1000 + SWEEP_GRACE_MS > pace.sweptAt) {
        await w.engine.sweep(w.tenantId);
        pace.sweptAt = at;
      }
    }
    await w.engine.tick();
    pace.look = true;
    if (visits) visits.of(w).news = true;
  });

  return { step, sweep };
}

export function startLoop(worlds: () => World[], opts: LoopOptions & { stepMs?: number; sweepMs?: number } = {}): () => void {
  const beats = createBeats(worlds, opts);
  const step = setInterval(beats.step, opts.stepMs ?? 250);
  const sweep = setInterval(beats.sweep, opts.sweepMs ?? 5_000);
  return () => { clearInterval(step); clearInterval(sweep); };
}
