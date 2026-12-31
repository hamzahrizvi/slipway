// Lab code: the history import at full size. An invented company with old customers and payments goes through its go-live
// checklist and imports them. Meanwhile the import is interrupted 20 times, and after each time a worker that knows
// nothing goes on with the database alone. In the end every record must be in HubSpot once and no job be left.
import type { GateId, Transport, World } from '../core/types.ts';
import { withTenant } from '../db/pool.ts';
import type { Sql, Tx } from '../db/pool.ts';
import { seeded } from '../faults/layer.ts';
import { createHistoryImport } from '../history/import.ts';
import { createManualClock } from '../lab/clock.ts';
import type { ManualClock } from '../lab/clock.ts';
import { checkWorld } from '../lab/oracle.ts';
import { createWorld as realWorld, stopAnywhere } from '../lab/world.ts';
import { createSyncEngine } from '../sync/engine.ts';
import type { EngineDeps } from '../sync/engine.ts';
import { dice, SWEEP_EVERY_MS } from './run.ts';
import type { CreateWorld } from './run.ts';

const STOPS = 20;
const KINDS = ['asked to stop', 'the import broke off', 'the worker stopped in a job'] as const;
const AT_LEAST = 3; // of each kind
const GATES: GateId[] = ['credentials', 'permissions', 'required_fields', 'mapping', 'dry_run', 'test_run', 'sign_off', 'live'];
const DAY_MS = 86_400_000;
const HANGS_AFTER = 3_600; // seconds on the simulated clock without a page: an hour
const DELETED = 7; // which customer is deleted in Stripe, counted from 0
/** The fewest records whose company has that customer: half of them are customers, and there is one more. */
export const SMALLEST = 2 * DELETED - 1;

export interface Interruption { kind: (typeof KINDS)[number]; phase: string; done: number }
/**
 * Milliseconds for each record: all of it, and of that what the simulators took, and the sweep and the tick without them.
 * Those look at all that is stored about a customer every few seconds, whether it imports or not.
 */
export interface Pace { all: number; simulators: number; rounds: number }

export interface ImportRun {
  seed: number;
  records: number;
  interruptions: Interruption[];
  /** Everything that was not as it should be at the end. Empty: the run passed. */
  wrong: string[];
  /** Incidents that were raised and are closed: only those of a stopped worker may be. */
  closed: number;
  /** From the start of the import to its end, on this PC and on the simulated clock. */
  tookMs: number;
  simulatedMs: number;
  firstTenth: Pace;
  lastTenth: Pace;
}

/**
 * A company that has gone live, with this many customers and payments from the 60 days before. One more customer was
 * deleted in Stripe, and has a payment.
 */
export async function oldCompany(
  sql: Sql, seed: number, customers: number, payments: number, createWorld: CreateWorld = realWorld,
): Promise<{ w: World; clock: ManualClock }> {
  const { int } = dice(seed);
  const clock = createManualClock();
  const w = await createWorld({ sql, clock, seed, live: false, stopHere: stopAnywhere(seed) });
  const { stripe: { admin: s }, hubspot: { admin: h } } = w;
  const apart = Math.floor((60 * DAY_MS) / (customers + 1 + payments));
  clock.advance(-60 * DAY_MS);
  const ids: string[] = [];
  for (let i = 0; i <= customers; i++) {
    // Every 9th has the email of an earlier one, the one just before it or any, and every 20th has none. Half are in capitals.
    const of = i % 9 !== 8 ? i : i % 2 ? i - 1 : int(0, i - 1);
    const email = i % 20 === 19 ? null : `person${of}@example.test`;
    if (i % 7 === 0) h.createContact({ email: `person${i}@example.test`, firstname: 'Typed by hand' });
    ids.push(s.createCustomer({ name: `Person Number${i}`, email: i % 2 ? email : email && email.toUpperCase(), phone: `555-${i}` }).id);
    clock.advance(apart);
  }
  for (let i = 0; i < payments; i++) {
    // Every 25th was made without a customer. Every 6th was paid back, in part or whole.
    const p = s.createSucceededPayment({ customer: i % 25 === 24 ? null : ids[(i * 7) % ids.length]!, amount: 1_000 + i, currency: 'eur', description: `Order ${i}` });
    if (i % 6 === 0) s.refund(p.id, i % 12 ? undefined : 300);
    clock.advance(apart);
  }
  s.deleteCustomer(ids[DELETED]!);
  clock.advance(60 * DAY_MS - ids.length * apart - payments * apart);
  for (const d of s.dueDeliveries()) s.reportDelivery(d.deliveryId, 200); // that was before Stripe knew our address
  for (const gate of GATES) {
    const found = (await w.golive.check(w.tenantId, gate, 'A Tester')).find((x) => x.id === gate);
    if (found?.status !== 'passed') throw new Error(`the go-live check ${gate} did not pass`);
  }
  return { w, clock };
}

/** The import's own process dying: when `at` says so, before a call to Stripe or a transaction, and in all it does after that. */
function doomed(deps: EngineDeps, at: () => boolean): { deps: EngineDeps; died: () => boolean } {
  let dead = false;
  const point = () => { if ((dead ||= at())) throw new Error('the import broke off'); };
  return {
    died: () => dead,
    deps: {
      ...deps,
      sql: { begin: (fn: (tx: Tx) => Promise<unknown>) => { point(); return deps.sql.begin(fn); } } as unknown as Sql,
      transportFor: (t, p) => async (req, o) => { point(); return deps.transportFor(t, p)(req, o); },
    },
  };
}

/** Plays one import. Everything in it but the time it takes follows from the seed and the number of records. */
export async function playImport(sql: Sql, seed: number, records: number, opts: {
  createWorld?: CreateWorld; beforeStop?: (kind: Interruption['kind'], w: World) => Promise<void>; onStop?: (at: Interruption) => void; onProgress?: (done: number) => void;
} = {}): Promise<ImportRun> {
  const customers = Math.ceil(records / 2);
  const run: ImportRun = {
    seed, records, interruptions: [], wrong: [], closed: 0, tookMs: 0, simulatedMs: 0,
    firstTenth: { all: 0, simulators: 0, rounds: 0 }, lastTenth: { all: 0, simulators: 0, rounds: 0 },
  };
  const { wrong } = run;
  const { w, clock } = await oldCompany(sql, seed, customers, records - customers, opts.createWorld);
  const { tenantId } = w;

  // One moment in each twentieth of the records, so they are spread over customers and payments.
  const { int, pick } = dice(~seed);
  const moments = Array.from({ length: STOPS }, (_, i) => Math.floor(((i + int(0, 999) / 1000) * records) / STOPS));
  const deck = [...KINDS.flatMap((kind) => Array(AT_LEAST).fill(kind)), ...Array.from({ length: STOPS - AT_LEAST * KINDS.length }, () => pick(KINDS))] as Interruption['kind'][];

  let inSimulators = 0;
  let inRounds = 0;
  const timed = (handle: Transport): Transport => async (req, o) => {
    const from = performance.now();
    try { return await handle(req, o); } finally { inSimulators += performance.now() - from; }
  };
  const further = new Set<string>(); // the lists that the import has read past their first page
  const stripe = timed(w.stripe.handle);
  w.hubspot.handle = timed(w.hubspot.handle);
  w.stripe.handle = (req, o) => {
    const { pathname, searchParams } = new URL(req.url);
    if (/\/(customers|payment_intents)$/.test(pathname) && !searchParams.has('email')) {
      if (searchParams.has('starting_after')) further.add(pathname);
      else if (further.has(pathname)) wrong.push(`it began again at the top of ${pathname}`);
    }
    return stripe(req, o);
  };

  const deps: EngineDeps = {
    sql, clock, rand: seeded(seed), secretsKey: Buffer.alloc(32, seed & 0xff), // the key of createWorld
    transportFor: (_, provider) => w.faults.outbound(provider, (req, o) => w[provider].handle(req, o)),
  };
  /** A worker as a new process has it: nothing in memory. */
  const fresh = () => ({ engine: createSyncEngine(deps, [tenantId]), history: createHistoryImport(deps) });
  let worker = fresh();
  /** Where the import is. `queued` are the records of its page, `ready` the jobs that wait for a worker. */
  const place = async () => (await withTenant(sql, tenantId, (tx) => tx<{ state: string; phase: string; done: number; queued: number; ready: number }[]>`
    select state, phase, customers_done + payments_done as done, cardinality(page) as queued,
      (select count(*)::int from jobs where tenant_id = ${tenantId} and state = 'ready') as ready from imports`))[0]!;
  const jobs = async () => { while (await worker.engine.runOnce('import')); };
  let waited = 0; // seconds since the last page
  const page = async () => {
    const queued = await worker.history.step(tenantId);
    if (queued) waited = 0;
    return queued;
  };
  /** Nothing to do now: a second goes by, with a sweep and a tick every five, as in the demo server. */
  const wait = async () => {
    clock.advance(1_000);
    waited++;
    if (clock.now().getTime() % SWEEP_EVERY_MS >= 1_000) return;
    const from = performance.now() - inSimulators;
    await worker.engine.sweep(tenantId);
    await worker.engine.tick();
    inRounds += performance.now() - inSimulators - from;
  };

  /** Plays one. It is given up, and has not ended, when the import hangs in it. */
  const interrupt = async (kind: Interruption['kind']) => {
    if (kind === 'asked to stop') {
      await worker.history.stop(tenantId);
      worker = fresh();
      for (let second = 0; second < 20; second++) { // what waits still goes in, and nothing is added
        await jobs();
        if (await page()) wrong.push('it went on although it was asked to stop');
        await wait();
      }
      await worker.history.start(tenantId);
    } else if (kind === 'the import broke off') {
      const point = int(0, 4); // a page is two calls to the database, one to Stripe and two more to the database
      let points = 0;
      const { deps: dying, died } = doomed(deps, () => points++ === point);
      worker.history = createHistoryImport(dying);
      while (!died() && waited < HANGS_AFTER) {
        points = 0;
        await jobs();
        await page().catch((e) => { if (!died()) throw e; });
        if (!died()) await wait();
      }
    } else {
      w.faults.inject('worker_crash');
      const stopped = () => w.faults.truth().at(-1)!.endedAt !== null;
      while (!stopped() && waited < HANGS_AFTER) if (!(await w.step()) && !(await page())) await wait();
    }
    worker = fresh();
  };

  const startedAt = performance.now();
  const startedOn = clock.now().getTime();
  const marks = [{ done: 0, at: startedAt, simulators: inSimulators, rounds: 0 }]; // how far it was, and when
  try {
    if (!(await worker.history.start(tenantId))) throw new Error('the import did not start');
    let jobsLeft: number | undefined; // of this page, before it is interrupted, so that it happens anywhere in a page
    while (waited < HANGS_AFTER) {
      if (jobsLeft !== undefined && jobsLeft-- === 0) {
        jobsLeft = undefined;
        const { phase, done } = await place();
        const [kind] = deck.splice(int(0, deck.length - 1), 1);
        await opts.beforeStop?.(kind!, w);
        await interrupt(kind!);
        if (waited >= HANGS_AFTER) break;
        run.interruptions.push({ kind: kind!, phase, done });
        opts.onStop?.(run.interruptions.at(-1)!);
      }
      if (await worker.engine.runOnce('import')) continue;
      if (!(await page())) { await wait(); continue; }
      const { state, done, queued, ready } = await place();
      marks.push({ done, at: performance.now(), simulators: inSimulators, rounds: inRounds });
      opts.onProgress?.(done);
      if (state === 'finished') break;
      if (ready && done + queued >= (moments[run.interruptions.length] ?? Infinity)) jobsLeft = int(0, ready - 1);
    }
    run.tookMs = performance.now() - startedAt;
    run.simulatedMs = clock.now().getTime() - startedOn;
    await w.settle();
  } catch (e) {
    wrong.push(e instanceof Error ? e.message : String(e));
  }

  /** From one part of the records to another. */
  const pace = (from: number, to: number): Pace => {
    const mark = (part: number) => marks.find((m) => m.done >= part * records) ?? marks.at(-1)!;
    const [a, b] = [mark(from), mark(to)];
    const n = Math.max(1, b.done - a.done);
    return { all: (b.at - a.at) / n, simulators: (b.simulators - a.simulators) / n, rounds: (b.rounds - a.rounds) / n };
  };
  run.firstTenth = pace(0, 0.1);
  run.lastTenth = pace(0.9, 1);

  const { state, done } = await place();
  if (state !== 'finished' || done !== records) wrong.push(`the import is ${state} and counts ${done} of ${records} records`);
  if (run.interruptions.length < STOPS) wrong.push(`only ${run.interruptions.length} of ${STOPS} interruptions were played`);
  for (const [what, found] of Object.entries(checkWorld(w))) for (const r of found as string[]) wrong.push(`${what}: ${r}`);
  await withTenant(sql, tenantId, async (tx) => {
    for (const i of await tx<{ cause: string; state: string }[]>`select cause, state from incidents order by detected_at, cause`) {
      if (i.state !== 'resolved') wrong.push(`incident left open: ${i.cause}`);
      else if (i.cause !== 'WORKER_CRASH') wrong.push(`incident: ${i.cause}`);
      else run.closed++;
    }
    for (const j of await tx<{ kind: string; object_key: string; state: string }[]>`select kind, object_key, state from jobs where state <> 'done' order by seq`) {
      wrong.push(`job left: ${j.kind} ${j.object_key} is ${j.state}`);
    }
  });
  return run;
}

const SHOWN = 20;
const time = (ms: number) => {
  const minutes = Math.floor(ms / 60_000);
  return `${Math.floor(minutes / 60)} h ${minutes % 60} min ${Math.floor(ms / 1_000) % 60} s`;
};
const each = ({ all, simulators, rounds }: Pace) =>
  `${all.toFixed(1)} ms a record: ${simulators.toFixed(1)} in the simulators, ${rounds.toFixed(1)} in Slipway's sweep and tick, ${(all - simulators - rounds).toFixed(1)} in its import and jobs`;

/** A run as it is printed. */
export const toldImport = (run: ImportRun): string => [
  ...run.wrong.slice(0, SHOWN).map((x) => `wrong: ${x}`),
  ...(run.wrong.length > SHOWN ? [`and ${run.wrong.length - SHOWN} more`] : []),
  `first tenth: ${each(run.firstTenth)}`,
  `last tenth: ${each(run.lastTenth)}`,
  `interruptions: ${KINDS.map((kind) => `${kind} ${run.interruptions.filter((x) => x.kind === kind).length}`).join(', ')};`
    + ` ${run.interruptions.filter((x) => x.phase === 'customers').length} among the customers, ${run.interruptions.filter((x) => x.phase === 'payments').length} among the payments`,
  `the import took ${time(run.tookMs)} on this PC and ${time(run.simulatedMs)} in simulated time; ${run.closed} incidents of a stopped worker, closed`,
  `seed ${run.seed}: ${run.wrong.length ? 'failed' : 'passed'}. ${run.records} records, ${run.interruptions.length} interruptions, ${run.wrong.length} wrong.`,
].join('\n');
