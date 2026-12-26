// Several live customers in one database, each with its own worker, played side by side at the demo server's rhythm.
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
import { FAULT_TRUTH } from '../../src/core/types.ts';
import type { FaultId, World } from '../../src/core/types.ts';
import { createManualClock } from '../../src/lab/clock.ts';
import { checkWorld } from '../../src/lab/oracle.ts';
import { createWorld } from '../../src/lab/world.ts';
import { liveFor } from '../../src/score/run.ts';
import { createTestDb } from '../helpers/db.ts';
import type { TestDb } from '../helpers/db.ts';

let db: TestDb;
beforeAll(async () => { db = await createTestDb(); }, 60_000);
afterEach(() => db.clear());
afterAll(() => db?.drop());

const FAULTS = Object.keys(FAULT_TRUTH) as FaultId[];
const CLEAN = { lost: [], duplicated: [], mismatched: [] };
const IDLE = null;
interface Visitor { seed: number; fault: FaultId | typeof IDLE }

/** What one visitor does, one action at a time. The fault is switched on before action FAULT_AT. */
const FAULT_AT = 6;
function script(w: World): (() => void)[] {
  const s = w.stripe.admin;
  const ids: string[] = [];
  const customer = () => { ids.push(s.createCustomer({ email: `person${ids.length}@example.test`, name: `Person Number${ids.length}` }).id); };
  const pay = (i: number) => () => { s.createSucceededPayment({ customer: ids[i]!, amount: 1000 + i, currency: 'usd', description: `Order ${i}` }); };
  const edit = (i: number) => () => { s.updateCustomer(ids[i]!, { name: `Renamed Person${i}` }); };
  return [
    customer, customer, pay(0), edit(1), () => { s.refund(s.snapshot().paymentIntents[0]!.id); }, pay(1),
    customer, edit(2), pay(2), pay(0), edit(0), customer, // edit(2) is the newer event for one record that out_of_order needs
  ];
}

/** Plays the visitors together and resolves, for each: what is wrong with its records, and what the product said. */
async function play(visitors: Visitor[]) {
  const clock = createManualClock();
  const worlds: World[] = [];
  for (const v of visitors) worlds.push(await createWorld({ sql: db.sql, clock, seed: v.seed }));
  const live = liveFor(worlds, clock);
  const scripts = worlds.map((w, i) => (visitors[i]!.fault === IDLE ? [] : script(w)));
  for (let turn = 0; turn < 12; turn++) {
    if (turn === FAULT_AT) {
      await live(10_000);
      worlds.forEach((w, i) => { if (visitors[i]!.fault) w.faults.inject(visitors[i]!.fault!); });
    }
    for (const s of scripts) s[turn]?.();
    await live(2_000);
  }
  await live(40_000);
  for (const [i, w] of worlds.entries()) if (visitors[i]!.fault) await w.cure(visitors[i]!.fault!);
  await live(100_000); // longer than a lease (60 s) and a paused field's retry (60 s)
  return Promise.all(worlds.map(async (w) => ({
    check: checkWorld(w),
    unfinished: (await db.admin`select 1 from jobs where tenant_id = ${w.tenantId} and state <> 'done'`).length,
    said: (await db.admin<{ said: string }[]>`
      select concat_ws(' ', cause, side, provider, state) as said from incidents where tenant_id = ${w.tenantId}
      union select concat_ws(' ', detail->>'cause', detail->>'side', detail->>'provider', 'note') from audit_log
      where tenant_id = ${w.tenantId} and action = 'diagnosis.note' order by 1`).map((r) => r.said),
  })));
}

const alone = new Map<FaultId, string[]>();
/** What the product says about this fault when its customer is the only one. */
async function saidAlone(v: { seed: number; fault: FaultId }): Promise<string[]> {
  if (!alone.has(v.fault)) {
    const [r] = await play([v]);
    await db.clear();
    const { cause, side, provider } = FAULT_TRUTH[v.fault];
    expect(r!.said.map((s) => s.replace(/ (resolved|note)$/, ''))).toEqual([[cause, side, provider].filter(Boolean).join(' ')]);
    alone.set(v.fault, r!.said);
  }
  return alone.get(v.fault)!;
}

for (const [i, fault] of FAULTS.entries()) {
  it(`${fault} on one customer while another is idle: nothing lost or duplicated, and the same cause as alone`, async () => {
    const busy = { seed: 100 + i, fault };
    const said = await saidAlone(busy);
    // The idle one takes its turn first, then last: whoever comes first gets the first look at the queue.
    for (const idleFirst of [true, false]) {
      const idle = { seed: 200 + i, fault: IDLE };
      const both = await play(idleFirst ? [idle, busy] : [busy, idle]);
      if (idleFirst) both.reverse();
      expect(both).toEqual([{ check: CLEAN, unfinished: 0, said }, { check: CLEAN, unfinished: 0, said: [] }]);
      await db.clear();
    }
  }, 120_000);

  const other = FAULTS[(i + 1) % FAULTS.length]!;
  it(`${fault} on one customer and ${other} on another, both with work: each as if it were alone`, async () => {
    const pair = [{ seed: 100 + i, fault }, { seed: 100 + ((i + 1) % FAULTS.length), fault: other }];
    const said = [await saidAlone(pair[0]!), await saidAlone(pair[1]!)];
    expect(await play(pair)).toEqual(said.map((s) => ({ check: CLEAN, unfinished: 0, said: s })));
  }, 120_000);
}
