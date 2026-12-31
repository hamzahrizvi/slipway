// Lab code: the score. Plays seeded worlds full of random work, injects faults one at a time, and checks two
// things after each: did every record survive, and did the product name the cause without seeing the answer key.
import type { Cause, CustomerInput, FaultId, Provider, Side, World } from '../core/types.ts';
import { FAULT_TRUTH } from '../core/types.ts';
import { withSystem, withTenant } from '../db/pool.ts';
import type { Sql } from '../db/pool.ts';
import { seeded } from '../faults/layer.ts';
import { createManualClock } from '../lab/clock.ts';
import type { ManualClock } from '../lab/clock.ts';
import { checkWorld } from '../lab/oracle.ts';
import { createWorld as realWorld, stopAnywhere } from '../lab/world.ts';

export const FAULTS_PER_WORLD = 5;
const FAULTS = Object.keys(FAULT_TRUTH) as FaultId[];
// The demo server's rhythm (src/demo/loop.ts): a sweep and a tick every five seconds, fault or no fault.
export const SWEEP_EVERY_MS = 5_000;

export type Named = { cause: Cause; side: Side; provider: Provider | null };

export interface Episode {
  worldSeed: number;
  fault: FaultId;
  /** The incidents and notes the product raised between the injection and the recovery. */
  incidents: Named[];
  notes: Named[];
  correct: boolean;
  lost: string[];
  duplicated: string[];
  mismatched: string[];
  /** Incidents still open after everything had recovered. */
  unresolved: number;
  /** Simulated time from injection to the incident, and from the end of the fault to its resolution. */
  detectMs: number | null;
  recoverMs: number | null;
  /** Something threw, or the world never came to rest. */
  error: string | null;
}

/** What one run leaves behind. The first ten fields are what the Score page shows (docs/api-contract.md). */
export interface ScoreRun {
  id: string;
  startedAt: string;
  seed: number;
  status: 'passed' | 'failed';
  faultsInjected: number;
  recordsLost: number;
  recordsDuplicated: number;
  causesCorrect: number;
  causesTotal: number;
  note: string | null;
  recordsMismatched: number;
  byFault: Record<string, { injected: number; correct: number; medianDetectMs: number | null; medianRecoverMs: number | null }>;
  /** Every episode that was not clean. `node src/score/cli.ts --world <worldSeed>` plays it again. */
  failures: Episode[];
}

export const same = (a: Named, b: Named) => a.cause === b.cause && a.side === b.side && a.provider === b.provider;

/** Right means: the true cause, side and provider were named, and no incident of any other cause was raised. */
export function isCorrect(fault: FaultId, incidents: Named[], notes: Named[]): boolean {
  const truth = FAULT_TRUTH[fault];
  return [...incidents, ...notes].some((n) => same(n, truth)) && incidents.every((n) => same(n, truth));
}

export type CreateWorld = typeof realWorld;

/** Everything random in one world, from its seed. */
export function dice(seed: number) {
  const rand = seeded(seed);
  const int = (min: number, max: number) => min + Math.floor(rand() * (max - min + 1));
  return { int, pick: <T>(xs: readonly T[]): T => xs[int(0, xs.length - 1)]! };
}

/** Plays one world. Everything in it follows from the seed, so a failing world can be played again. */
export async function playWorld(sql: Sql, worldSeed: number, createWorld: CreateWorld = realWorld): Promise<Episode[]> {
  const { int, pick } = dice(worldSeed);
  const clock = createManualClock();
  const w = await createWorld({ sql, clock, seed: worldSeed, stopHere: stopAnywhere(worldSeed) });
  try {
    const act = workload(w, int, pick);
    const live = liveFor([w], clock);
    const deck = [...FAULTS];
    const episodes: Episode[] = [];
    for (let i = 0; i < FAULTS_PER_WORLD; i++) {
      const [fault] = deck.splice(int(0, deck.length - 1), 1);
      const episode = await playFault(sql, w, clock, worldSeed, fault!, act, live, int);
      episodes.push(episode);
      if (episode.error) break; // the world is in an unknown state: what follows would prove nothing
    }
    return episodes;
  } finally {
    // Nothing looks at a world once it has been judged, and a long run would fill the database with them.
    await withSystem(sql, (tx) => tx`delete from tenants where id = ${w.tenantId}`);
  }
}

async function playFault(
  sql: Sql, w: World, clock: ManualClock, worldSeed: number, fault: FaultId,
  act: ReturnType<typeof workload>, live: (ms: number) => Promise<void>, int: (min: number, max: number) => number,
): Promise<Episode> {
  const some = async (n: number) => {
    for (let i = 0; i < n; i++) { act.random(); await live(int(0, 3) * 1_000); }
  };
  let error: string | null = null;
  let from = clock.now();
  try {
    await some(int(1, 4));
    await w.settle();
    await live(2 * SWEEP_EVERY_MS); // the last tick of the calm part is behind us before the fault starts
    from = clock.now();
    w.faults.inject(fault);
    // Every fault gets something to hit: a new customer, a later event for the same record, and a payment.
    const c = act.customer();
    await live(int(0, 2) * 1_000);
    act.edit(c);
    act.pay(c);
    await some(int(0, 5));
    await live(int(5, 40) * 1_000);
    await w.cure(fault);
    await w.settle();
    await live(2 * SWEEP_EVERY_MS); // a tick with no new evidence is what resolves an incident
  } catch (e) {
    error = e instanceof Error ? e.message : String(e);
  }

  const { incidents, notes } = await saidSince(sql, w.tenantId, from);
  const truth = w.faults.truth().findLast((t) => t.faultId === fault);
  const hit = incidents.find((n) => same(n, FAULT_TRUTH[fault]));
  const named = ({ cause, side, provider }: Named): Named => ({ cause, side, provider });
  return {
    worldSeed, fault, error,
    incidents: incidents.map(named),
    notes: notes.map(named),
    correct: isCorrect(fault, incidents, notes),
    ...checkWorld(w),
    unresolved: incidents.filter((n) => !n.resolved_at).length,
    detectMs: hit && truth ? hit.detected_at.getTime() - truth.startedAt.getTime() : null,
    recoverMs: hit?.resolved_at && truth?.endedAt ? Math.max(0, hit.resolved_at.getTime() - truth.endedAt.getTime()) : null,
  };
}

/** What the product said was wrong since then: its incidents, and the notes that raise none. */
export const saidSince = (sql: Sql, tenantId: string, from: Date) => withTenant(sql, tenantId, async (tx) => ({
  incidents: await tx<(Named & { detected_at: Date; resolved_at: Date | null })[]>`
    select cause, side, provider, detected_at, resolved_at from incidents where detected_at >= ${from} order by detected_at`,
  notes: await tx<Named[]>`
    select distinct detail->>'cause' as cause, detail->>'side' as side, detail->>'provider' as provider
    from audit_log where action = 'diagnosis.note' and at >= ${from}`,
}));

/** Runs these worlds side by side the way the demo server does (src/demo/loop.ts), for this much simulated time. */
export function liveFor(worlds: World[], clock: ManualClock) {
  let sinceSweep = 0;
  return async (ms: number) => {
    for (let t = 0; t < ms; t += 1_000) {
      for (const w of worlds) for (let i = 0; i < 20 && (await w.step()); i++);
      clock.advance(1_000);
      if ((sinceSweep += 1_000) < SWEEP_EVERY_MS) continue;
      sinceSweep = 0;
      for (const w of worlds) {
        await w.engine.sweep(w.tenantId);
        await w.engine.tick();
      }
    }
  };
}

const FIRST = ['Ilse', 'Joren', 'Marit', 'Teun', 'Noor', 'Stig', 'Aske', 'Dara', 'Mary Ann', 'Øyvind'];
const LAST = ['Brandvold', 'Akintola', 'van der Solheim', 'Okonjo', "O'Velloran", 'Ibekwe', 'Ravensholt-Lund'];

// Left out on purpose: changing an email to one that another contact has (a person has to settle that, so it raises an
// incident of its own). `say` hears in words what was done.
export function workload(
  w: World, int: (min: number, max: number) => number, pick: <T>(xs: readonly T[]) => T, say: (did: string) => void = () => {},
) {
  const s = w.stripe.admin;
  let n = 0;
  let edits = 0;
  const name = () => `${pick(FIRST)} ${pick(LAST)}`;
  const customers = () => s.snapshot().customers.filter((c) => !c.deleted).map((c) => c.id);

  const customer = (): string => {
    const email = `person${++n}@example.test`;
    // One in four was already in the CRM, so it must be adopted and not created again.
    const known = int(1, 4) === 1;
    if (known) w.hubspot.admin.createContact({ email, firstname: 'Already here' });
    const { id } = s.createCustomer({ email, name: name(), phone: int(0, 1) ? `555-01${String(n).padStart(2, '0')}` : null,
      address: n % 2 ? { line1: null, line2: null, city: 'Oldtown', state: null, postal_code: null, country: 'NL' } : null });
    say(`add customer ${id} (${email}${known ? ', already in HubSpot' : ''})`);
    return id;
  };
  const edit = (id: string) => {
    const patch: CustomerInput = int(0, 3) ? { name: name() } : { email: `person${++n}.new@example.test` };
    const what = [];
    // Some edits empty values too. Counted and not diced, so a seed plays the steps it always did. Not for a customer that
    // has or had its email in common with another: on that one's contact stands what the other had.
    edits++;
    const all = s.snapshot().customers;
    const c = all.find((x) => x.id === id)!;
    if (all.every((x) => x.id === id || x.email !== c.email)) {
      if (patch.name && edits % 3 === 0) patch.name = patch.name.split(' ')[0]!; // no last name
      if (edits % 2 === 0) {
        patch.phone = c.phone ? null : `555-02${String(edits).padStart(2, '0')}`;
        what.push(patch.phone ? `, with the phone ${patch.phone}` : ', without a phone');
      }
      if (edits % 2 && c.address) {
        patch.address = null;
        what.push(', without an address');
      }
    }
    s.updateCustomer(id, patch);
    say((patch.name ? `rename ${id} to ${patch.name}` : `change the email of ${id} to ${patch.email}`) + what.join(''));
  };
  const pay = (id: string | null) => {
    const p = s.createSucceededPayment({ customer: id, amount: int(50, 250_000), currency: pick(['eur', 'usd', 'gbp', 'jpy', 'kwd']), description: `Order ${++n}` });
    say(`${id ?? 'a guest'} pays ${p.amount} ${p.currency} (${p.id})`);
  };
  const refund = () => {
    const open = s.snapshot().charges.filter((c) => c.payment_intent && c.amount_refunded < c.amount);
    if (!open.length) return;
    const c = pick(open);
    const amount = int(0, 1) ? undefined : int(1, c.amount - c.amount_refunded);
    s.refund(c.payment_intent!, amount);
    say(`refund ${amount ?? 'the rest'} of ${c.payment_intent}`);
  };
  /** A second Stripe customer with an email that is already in use, as a repeat checkout makes. */
  const again = () => {
    const id = pick(customers());
    const { email } = s.snapshot().customers.find((c) => c.id === id)!;
    const added = s.createCustomer({ email, name: name() });
    say(`add customer ${added.id} with the email of ${id} (${email})`);
  };
  const random = () => {
    const known = customers();
    const roll = int(1, 20);
    if (!known.length || roll <= 4) customer();
    else if (roll <= 6) again();
    else if (roll <= 11) edit(pick(known));
    else if (roll <= 15) pay(pick(known));
    else if (roll === 16) pay(null); // a guest checkout: a deal with no contact
    else if (roll <= 19) refund();
    else {
      const id = pick(known);
      s.deleteCustomer(id);
      say(`delete ${id}`);
    }
  };
  return { customer, edit, pay, random };
}

const median = (xs: (number | null)[]): number | null => {
  const s = xs.filter((x) => x !== null).sort((a, b) => a - b);
  return s.length ? s[Math.floor(s.length / 2)]! : null;
};

const clean = (e: Episode) =>
  e.correct && !e.error && !e.unresolved && !e.lost.length && !e.duplicated.length && !e.mismatched.length;

export function summarise(seed: number, startedAt: Date, episodes: Episode[]): ScoreRun {
  const failures = episodes.filter((e) => !clean(e));
  // A record that stays lost shows up in every later episode of its world: count it once.
  const records = (key: 'lost' | 'duplicated' | 'mismatched') =>
    new Set(episodes.flatMap((e) => e[key].map((id) => `${e.worldSeed} ${id}`))).size;
  const causesCorrect = episodes.filter((e) => e.correct).length;
  const count = {
    lost: records('lost'), duplicated: records('duplicated'), mismatched: records('mismatched'),
    'wrongly diagnosed': episodes.length - causesCorrect,
    'left with an open incident': episodes.filter((e) => e.unresolved).length,
    'stopped by an error': episodes.filter((e) => e.error).length,
  };
  const wrong = Object.entries(count).filter(([, n]) => n > 0).map(([what, n]) => `${n} ${what}`);
  const byFault: ScoreRun['byFault'] = {};
  for (const fault of FAULTS) {
    const mine = episodes.filter((e) => e.fault === fault);
    byFault[fault] = {
      injected: mine.length,
      correct: mine.filter((e) => e.correct).length,
      medianDetectMs: median(mine.map((e) => e.detectMs)),
      medianRecoverMs: median(mine.map((e) => e.recoverMs)),
    };
  }
  return {
    id: `${startedAt.toISOString().replace(/[:.]/g, '-')}-${seed}`,
    startedAt: startedAt.toISOString(),
    seed,
    status: failures.length || !episodes.length ? 'failed' : 'passed',
    faultsInjected: episodes.length,
    recordsLost: count.lost,
    recordsDuplicated: count.duplicated,
    causesCorrect,
    causesTotal: episodes.length,
    note: wrong.length ? `${wrong.join(', ')}.` : null,
    recordsMismatched: count.mismatched,
    byFault,
    failures,
  };
}

/**
 * Plays `count` worlds, one lane per database.
 * The result depends only on the seed, not on how many lanes there are or which finishes first.
 */
export async function inLanes<T>(
  lanes: Sql[], seed: number, count: number, play: (sql: Sql, worldSeed: number) => Promise<T>, onPlayed?: (played: T[]) => void,
): Promise<T[]> {
  const rand = seeded(seed);
  const seeds = Array.from({ length: count }, () => Math.floor(rand() * 2 ** 31));
  const played: T[] = [];
  let next = 0;
  await Promise.all(lanes.map(async (sql) => {
    while (next < seeds.length) {
      const i = next++;
      played[i] = await play(sql, seeds[i]!);
      onPlayed?.(played.filter(() => true)); // without the gaps of the worlds still being played
    }
  }));
  return played;
}

/** Plays enough worlds for `faults` faults. */
export async function runScore(opts: {
  lanes: Sql[]; seed: number; faults: number; startedAt: Date; createWorld?: CreateWorld; onWorld?: (done: Episode[]) => void;
}): Promise<ScoreRun> {
  const worlds = await inLanes(opts.lanes, opts.seed, Math.ceil(opts.faults / FAULTS_PER_WORLD),
    (sql, worldSeed) => playWorld(sql, worldSeed, opts.createWorld), (played) => opts.onWorld?.(played.flat()));
  return summarise(opts.seed, opts.startedAt, worlds.flat());
}
