// The demo's heartbeat: steps every live world on the real clock, and sweeps and ticks on a slower beat. Every visitor
// costs database transactions, so a world is only asked for work when there can be some, and seldom once its visitor left.
import type { Clock, FaultId, World } from '../core/types.ts';
import { CIRCUIT_AT, SWEEP_GRACE_MS } from '../sync/engine.ts';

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
/** How often Stripe is asked for its events although there are none: a quiet customer whose Stripe fails has to hear of it. */
const ASK_EVERY_MS = 60_000;
/** How often the queue of a visitor who left is asked while waiting jobs are getting in. */
const DRAIN_EVERY_MS = 5_000;
/** While one of these is on, a job it hits fails again however often it is tried. Past the others every job gets in the end. */
const BLOCKING: FaultId[] = ['auth_expired', 'rate_limit', 'provider_down', 'schema_drift'];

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

  /** `look`: the queue may hold something new. `lookAt`: or will by then. The other times are when the last job ran, tick
   *  began and sweep that got through began. `missed`: the sweeps since then that got no answer. */
  interface Pace { look: boolean; lookAt: number; away: boolean; workedAt: number; tickedAt: number; sweptAt: number; missed: number }
  const paces = new WeakMap<World, Pace>();
  const paceOf = (w: World): Pace => {
    const pace = paces.get(w) ?? { look: true, lookAt: Infinity, away: false, workedAt: 0, tickedAt: 0, sweptAt: 0, missed: 0 };
    paces.set(w, pace);
    return pace;
  };
  const isHere = (w: World) => now() - visits!.of(w).seenAt < HERE_MS;
  const quietFor = (w: World) => now() - Math.max(visits!.of(w).changedAt, paceOf(w).workedAt);

  // A world that expired while it was being stepped has lost its customer: its failure is not news.
  const report = (w: World) => (err: unknown) => { if (worlds().includes(w)) onError(err); };

  const beat = (fn: (w: World) => Promise<void>) => {
    let busy = false;
    return async () => {
      if (busy) return;
      busy = true;
      for (const w of worlds()) await fn(w).catch(report(w));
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
      if (!pace.look && !busy && now() < pace.lookAt) return;
      pace.look = false;
      pace.lookAt = Infinity;
      const on = here ? [] : w.faults.truth().filter((t) => t.endedAt === null).map((t) => t.faultId);
      // Only the visitor ends a fault, so with nobody there one try a round is enough.
      // ponytail: with a removed field and many payments waiting, a customer's job that came back late (its worker stopped)
      // waits its turn among them. One test call for the whole flow, in the engine, would end that.
      if (on.some((f) => BLOCKING.includes(f))) most = 1;
      // Every webhook is refused until the visitor reconnects, and the sweep has found their events: only the queue is asked.
      if (on.includes('bad_signature')) next = () => w.engine.runOnce('demo');
    }
    let steps = 0;
    while (steps < most && (await next())) {
      steps++;
      if (!visits) continue;
      pace.workedAt = now();
      visits.of(w).news = true;
    }
    if (steps === MAX_STEPS_PER_BEAT) pace.look = true; // there may be more
    // Jobs that will get in were tried a moment ago: what is left waits for a retry or for an outage's test call, not for a round.
    if (visits && pace.away && most > 1 && quietFor(w) < BUSY_MS) pace.lookAt = now() + DRAIN_EVERY_MS;
  });

  const sweep = beat(async (w) => {
    const pace = paceOf(w);
    // A sweep that fails in a way of its own does not keep the tick from its work.
    const look = () => w.engine.sweep(w.tenantId).catch((err) => { report(w)(err); return null; });
    if (!visits) {
      await look();
    } else {
      const at = now();
      // Without an answer from Stripe there is no rest until enough sweeps have failed to call it an outage.
      const unsure = pace.missed > 0 && pace.missed < CIRCUIT_AT;
      if (!unsure && (!isHere(w) || quietFor(w) >= REST_AFTER_MS) && at - pace.tickedAt < REST_EVERY_MS) return;
      pace.tickedAt = at;
      // The simulated Stripe can be looked at for nothing. Once a sweep has seen its newest event, the next finds nothing.
      const newest = w.stripe.admin.snapshot().events.at(-1);
      if (at - pace.sweptAt >= ASK_EVERY_MS || (newest && newest.created * 1000 + SWEEP_GRACE_MS > pace.sweptAt)) {
        if (await look() === null) pace.missed++;
        else {
          pace.missed = 0;
          pace.sweptAt = at;
        }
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
