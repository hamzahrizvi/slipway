// Lab code: two faults on one customer at the same time. Plays seeded pairs and checks whether both causes were named.
import type { FaultId } from '../core/types.ts';
import { FAULT_TRUTH } from '../core/types.ts';
import { withSystem, withTenant } from '../db/pool.ts';
import type { Sql } from '../db/pool.ts';
import { createManualClock } from '../lab/clock.ts';
import { checkWorld } from '../lab/oracle.ts';
import { createWorld as realWorld, stopAnywhere } from '../lab/world.ts';
import { CIRCUIT_AT } from '../sync/engine.ts';
import { dice, inLanes, liveFor, same, saidSince, SWEEP_EVERY_MS, workload } from './run.ts';
import type { CreateWorld, Named } from './run.ts';

const FAULTS = Object.keys(FAULT_TRUTH) as FaultId[];
/** These end by themselves as soon as they have hit something, so the other one has to be on by then. */
const ONCE: FaultId[] = ['worker_crash', 'out_of_order'];

/** How each fault can keep another one from leaving any trace. One that is not here hides nothing. */
const HIDES: Partial<Record<FaultId, string>> = {
  auth_expired: 'HubSpot refused every call and the jobs were held, so nothing got as far as it',
  rate_limit: 'HubSpot turned every call away and the jobs were held, so nothing got as far as it',
  provider_down: 'no call got through to HubSpot and the jobs were held, so nothing got as far as it',
  dropped_webhook: 'no webhook came in while both were on, and the jobs for those events came only once the sweep had found them',
  bad_signature: 'every webhook was rejected for its signature, whatever else was wrong with it, and the jobs for those events came only once the sweep had found them',
  timeout_after_success: 'the answer that would have shown it was lost, or three lost answers in a row had paused the calls to HubSpot',
};

export interface Pair {
  seed: number;
  /** In the order in which they were switched on, and in which they were put right. */
  faults: [FaultId, FaultId];
  cured: FaultId[];
  /** The faults whose cause, side and provider were not named. */
  missed: FaultId[];
  /** Of the missed ones, why nothing that the product stored could have told them. One without a reason should have been named. */
  why: Partial<Record<FaultId, string>>;
  /** Incidents of a cause that was not there. */
  extra: Named[];
  /** Records lost, duplicated or mismatched, incidents left open, an error. Empty: none. */
  wrong: string[];
}

/**
 * Why the calls, webhooks and jobs that the product stored since then cannot show a fault. Undefined when they can.
 * `stopped`: a worker did stop.
 */
async function reasons(sql: Sql, tenantId: string, from: Date, stopped: boolean): Promise<(fault: FaultId, other: FaultId) => string | undefined> {
  const { calls, inbox } = await withTenant(sql, tenantId, async (tx) => ({
    calls: await tx<{ error: string | null; code: string | null }[]>`
      select error_class as error, code from attempts where provider = 'hubspot' and at >= ${from} order by at, id`,
    inbox: await tx<{ dupes: number; late: boolean; disposition: string; reason: string | null }[]>`
      select duplicate_count as dupes, out_of_order as late, disposition, reason from inbox_events
      where received_at >= ${from} or last_duplicate_at >= ${from}`,
  }));
  const down = (c: { error: string | null }) => c.error === 'server' || c.error === 'connection';
  const left: Record<FaultId, boolean> = {
    duplicate_webhook: inbox.some((e) => e.dupes > 0),
    out_of_order: inbox.some((e) => e.late),
    dropped_webhook: inbox.some((e) => e.disposition === 'recovered' && !e.reason),
    bad_signature: inbox.some((e) => e.reason === 'was_rejected'),
    auth_expired: calls.some((c) => c.error === 'auth'),
    rate_limit: calls.some((c) => c.error === 'rate_limit'),
    provider_down: calls.some(down),
    timeout_after_success: calls.some((c) => c.error === 'timeout'),
    schema_drift: calls.some((c) => c.code === 'PROPERTY_DOESNT_EXIST'),
    worker_crash: stopped,
  };
  /** The calls without an answer, in the rows in which they came. */
  const rows: { error: string | null }[][] = [[]];
  for (const c of calls) {
    if (down(c) || c.error === 'timeout') rows.at(-1)!.push(c);
    else rows.push([]);
  }
  return (fault, other) => {
    if (!left[fault]) return HIDES[other];
    if (fault === 'provider_down' && calls.filter(down).length < CIRCUIT_AT) {
      return `fewer than ${CIRCUIT_AT} calls failed before it was over, and that few are no outage yet`;
    }
    if (fault === 'timeout_after_success' && rows.every((r) => r.some(down) || !r.length)) {
      return 'HubSpot answered nothing between the lost answers and its errors, and an outage that begins with timeouts looks the same';
    }
  };
}

/** Plays one pair on a customer of its own. Everything in it follows from the seed. */
export async function playPair(sql: Sql, seed: number, createWorld: CreateWorld = realWorld): Promise<Pair> {
  const { int, pick } = dice(seed);
  const clock = createManualClock();
  const w = await createWorld({ sql, clock, seed, stopHere: stopAnywhere(seed) });
  try {
    const act = workload(w, int, pick);
    const live = liveFor([w], clock);
    const some = async (n: number) => {
      for (let i = 0; i < n; i++) { act.random(); await live(int(0, 3) * 1_000); }
    };
    /** Something for every fault to hit, as in playWorld. */
    const hit = async () => {
      const c = act.customer();
      await live(int(0, 2) * 1_000);
      act.edit(c);
      act.pay(c);
      await some(int(0, 3));
    };
    const first = pick(FAULTS);
    const second = pick(FAULTS.filter((f) => f !== first));
    const cured = int(0, 1) ? [first, second] : [second, first];
    const wrong: string[] = [];
    let from = clock.now();
    let stopped = false;
    try {
      await some(int(1, 4));
      await w.settle();
      await live(2 * SWEEP_EVERY_MS);
      from = clock.now();
      w.faults.inject(first);
      if (!ONCE.includes(first)) {
        await hit();
        await live(int(0, 20) * 1_000);
      }
      w.faults.inject(second);
      await hit();
      await live(int(5, 40) * 1_000);
      for (const fault of cured) {
        if (fault === 'worker_crash') stopped = w.faults.truth().some((t) => t.faultId === fault && t.endedAt); // by itself, so a worker did stop
        await w.cure(fault);
        if (fault === cured[1]) break;
        await hit();
        await live(int(1, 20) * 1_000); // not at once: a new webhook endpoint loses what Stripe had not sent to the old one yet
      }
      await w.settle();
      await live(2 * SWEEP_EVERY_MS);
    } catch (e) {
      wrong.push(e instanceof Error ? e.message : String(e));
    }
    const { incidents, notes } = await saidSince(sql, w.tenantId, from);
    for (const [what, records] of Object.entries(checkWorld(w))) for (const r of records as string[]) wrong.push(`${what}: ${r}`);
    for (const i of incidents) if (!i.resolved_at) wrong.push(`still open: ${i.cause}`);
    const missed = [first, second].filter((f) => ![...incidents, ...notes].some((n) => same(n, FAULT_TRUTH[f])));
    const reason = await reasons(sql, w.tenantId, from, stopped);
    const why = Object.fromEntries(missed.map((f) => [f, reason(f, f === first ? second : first)]));
    const extra = incidents.filter((n) => ![first, second].some((f) => same(n, FAULT_TRUTH[f])));
    return { seed, faults: [first, second], cured, missed, why, extra: extra.map(({ cause, side, provider }) => ({ cause, side, provider })), wrong };
  } finally {
    await withSystem(sql, (tx) => tx`delete from tenants where id = ${w.tenantId}`); // as playWorld does
  }
}

/** Nothing was wrong, and what is not named could not be. */
export const passed = (p: Pair) => !p.extra.length && !p.wrong.length && p.missed.every((f) => !!p.why[f]);

/** How often each cause was in a pair, was named, and could not be named from what the product stored. */
export const byCause = (pairs: Pair[]): Record<string, { injected: number; named: number; 'cannot be told': number }> =>
  Object.fromEntries(FAULTS.map((f) => {
    const mine = pairs.filter((p) => p.faults.includes(f));
    return [FAULT_TRUTH[f].cause, {
      injected: mine.length, named: mine.filter((p) => !p.missed.includes(f)).length, 'cannot be told': mine.filter((p) => p.why[f]).length,
    }];
  }));

/** The faults that could not be named: a line for each two faults and reason, with the seeds of the pairs. */
export function untold(pairs: Pair[]): string[] {
  const all = pairs.flatMap((p) => p.missed.filter((f) => p.why[f]).map((f) => ({ seed: p.seed, line: [`${f} beside ${p.faults.find((x) => x !== f)}`, p.why[f]!] })));
  return [...Map.groupBy(all, (x) => x.line.join('\n')).values()]
    .map((xs) => `${xs[0]!.line[0]}: ${xs.length} (pair ${xs.map((x) => x.seed).join(', ')}): ${xs[0]!.line[1]}.`).sort();
}

/** Plays `pairs` pairs, one lane per database. Which ones they are depends only on the seed. */
export const runPairs = (opts: { lanes: Sql[]; seed: number; pairs: number; onPair?: (played: Pair[]) => void }): Promise<Pair[]> =>
  inLanes(opts.lanes, opts.seed, opts.pairs, (sql, seed) => playPair(sql, seed), opts.onPair);
