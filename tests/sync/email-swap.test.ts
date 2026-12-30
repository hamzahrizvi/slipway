// Customers that already have a contact change to one another's emails. HubSpot allows one contact per email, so none
// of them can go first: a person has to settle it, and until then they must not keep waking each other.
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
import type { World } from '../../src/core/types.ts';
import { createManualClock } from '../../src/lab/clock.ts';
import { createWorld, stopAnywhere } from '../../src/lab/world.ts';
import { dice, inLanes, liveFor } from '../../src/score/run.ts';
import { createTestDb } from '../helpers/db.ts';
import type { TestDb } from '../helpers/db.ts';

let db: TestDb;
beforeAll(async () => { db = await createTestDb(); }, 60_000);
afterEach(() => db.clear());
afterAll(() => db?.drop());

const MAILS = ['ada@example.test', 'bo@example.test', 'cy@example.test', 'di@example.test'];
const contacts = (w: World) => w.hubspot.admin.snapshot().contacts;
const contactOf = (w: World, cus: string) => contacts(w).find((c) => c.properties.stripe_customer_id === cus)!;
const pay = (w: World, customer: string) => w.stripe.admin.createSucceededPayment({ customer, amount: 4_900, currency: 'eur' }).id;
const dealOn = (w: World, payment: string) => {
  const h = w.hubspot.admin.snapshot();
  const deal = h.deals.find((d) => d.properties.stripe_payment_intent_id === payment);
  return h.associations.filter((a) => a.dealId === deal?.id).map((a) => a.contactId);
};
const open = async () => [...await db.admin<{ cause: string; affected: string[] }[]>`select cause, affected from incidents where state <> 'resolved'`];
const runs = async (): Promise<Record<string, number>> => Object.fromEntries((await db.admin`
  select object_key, sum(attempts)::int as n from jobs where kind = 'customer' group by object_key`).map((r) => [r.object_key, r.n]));

/** `size` customers with a contact each, the last one's maybe not noted, that then pass their emails round. */
async function clash(size: number, lost: boolean) {
  const clock = createManualClock();
  const w = await createWorld({ sql: db.sql, clock, seed: 41 });
  const s = w.stripe.admin;
  const add = (i: number) => s.createCustomer({ name: `Person Number${i}`, email: MAILS[i] }).id;
  const ids = MAILS.slice(0, size - 1).map((_, i) => add(i));
  await w.settle();
  if (lost) w.faults.inject('timeout_after_success');
  ids.push(add(size - 1));
  if (lost) {
    while (contacts(w).length < size) if (!(await w.step())) clock.advance(1_000);
    w.faults.clear('timeout_after_success');
    expect(await db.admin`select 1 from links`).toHaveLength(size - 1);
  } else await w.settle();
  const before = await runs();
  ids.forEach((id, i) => s.updateCustomer(id, { email: MAILS[(i + 1) % size], name: `Renamed Number${i}` }));
  return { w, s, ids, worked: () => Promise.all(ids.map(async (id) => (await runs())[id]! - (before[id] ?? 0))) };
}

for (const size of [2, 3]) {
  for (const lost of [false, true]) {
    it(`${size} customers pass their emails round${lost ? ', and the answer for one contact was lost' : ''}: it comes to rest with one incident that names them all`, async () => {
      const { w, ids, worked } = await clash(size, lost);
      const during = ids.map((id) => pay(w, id));
      await w.settle();
      expect(Math.max(...await worked())).toBeLessThanOrEqual(5);
      expect(await open()).toEqual([{ cause: 'EMAIL_CONFLICT', affected: ids.toSorted() }]);
      expect(await db.admin`select 1 from jobs where state <> 'done'`).toHaveLength(0);
      expect(ids.map((id) => contactOf(w, id).properties)).toMatchObject(ids.map((_, i) => ({ email: MAILS[i], lastname: `Number${i}`, firstname: 'Renamed' })));

      const later = ids.map((id) => pay(w, id));
      await w.settle();
      ids.forEach((id, i) => {
        expect(dealOn(w, during[i]!)).toEqual([contactOf(w, id).id]);
        expect(dealOn(w, later[i]!)).toEqual([contactOf(w, id).id]);
      });

      // One of them changes to a free email, and everyone else gets the email they were waiting for, one after the other.
      w.stripe.admin.updateCustomer(ids[0]!, { email: MAILS[3] });
      await w.settle();
      expect(ids.map((id) => contactOf(w, id).properties.email)).toEqual([MAILS[3], ...ids.slice(1).map((_, i) => MAILS[(i + 2) % size])]);
      expect(await open()).toEqual([]);
      expect((await db.admin`select actions from incidents where cause = 'EMAIL_CONFLICT'`).map((r) => r.actions))
        .toEqual([['Resolved: the cause was no longer seen and no job was waiting.']]); // no replay
    }, 60_000);
  }
}

it('an email that came free while its answers were lost still reaches the customer that waits for it', async () => {
  const { w, s, ids: [a, b, c] } = await clash(3, false) as { w: World; s: World['stripe']['admin']; ids: string[] };
  await w.settle();
  // Ada's contact gets a free email, that answer is lost, and before the next try she changes to one that is taken.
  w.faults.inject('timeout_after_success');
  s.updateCustomer(a!, { email: MAILS[3] });
  while (contactOf(w, a!).properties.email !== MAILS[3]) await w.step();
  w.faults.clear('timeout_after_success');
  s.updateCustomer(a!, { email: MAILS[1] });
  await w.settle();
  // Cy waited for Ada's old email, Bo for Cy's, Ada for Bo's.
  expect([a, b, c].map((id) => contactOf(w, id!).properties.email)).toEqual([MAILS[1], MAILS[2], MAILS[0]]);
  expect(await open()).toEqual([]);
}, 60_000);

it('a new customer that waits for the contact of one that cannot get the email ends on the contact that has it, the search behind or not', async () => {
  for (const behind of [false, true]) {
    const clock = createManualClock();
    const w = await createWorld({ sql: db.sql, clock, seed: 43 });
    const s = w.stripe.admin;
    const ids: string[] = [];
    for (const i of [0, 1]) {
      ids.push(s.createCustomer({ name: `Person Number${i}`, email: MAILS[i] }).id);
      await w.settle(); // one after the other: the customer synced first is asked first
    }
    const [first, holder] = ids;
    const real = w.hubspot.handle;
    if (behind) {
      w.hubspot.handle = (req, o) => real(req.url.endsWith('/contacts/search') ? { ...req, body: req.body!.replace(MAILS[1]!, 'not-indexed-yet') } : req, o);
    }
    const p = pay(w, s.createCustomer({ name: 'Person New', email: MAILS[1] }).id); // its job goes first
    s.updateCustomer(first!, { email: MAILS[1] });
    await w.settle();
    expect(dealOn(w, p), `search behind: ${behind}`).toEqual([contactOf(w, holder!).id]);
    expect(contacts(w)).toHaveLength(2);
    expect(await open()).toEqual([{ cause: 'EMAIL_CONFLICT', affected: [first] }]);
    await db.clear();
  }
}, 60_000);

/** What is wrong with where each living customer ended up. Empty: right. */
async function misplaced(w: World): Promise<string[]> {
  const live = w.stripe.admin.snapshot().customers.filter((c) => !c.deleted);
  const links = await db.admin`select stripe_id, hubspot_id, shared, email_held_by from links where tenant_id = ${w.tenantId} and stripe_type = 'customer'`;
  const at = (id: unknown) => contacts(w).find((c) => c.id === id)?.properties;
  const out: string[] = [];
  for (const c of live) {
    const l = links.find((x) => x.stripe_id === c.id);
    const on = at(l?.hubspot_id);
    if (!l || !on) out.push(`${c.id} has no contact`);
    else if (l.shared) {
      if (on.email !== c.email || !live.some((x) => x.id === on.stripe_customer_id && x.id !== c.id)) out.push(`${c.id} shares the wrong contact`);
    } else if (on.stripe_customer_id !== c.id) out.push(`${c.id} is on the contact of another`);
    else if (l.email_held_by ? at(l.email_held_by)?.email !== c.email : on.email !== c.email) out.push(`${c.id} waits for nothing or has the wrong email`);
  }
  for (const p of w.stripe.admin.snapshot().paymentIntents) {
    const l = links.find((x) => x.stripe_id === p.customer);
    if (live.some((c) => c.id === p.customer) && dealOn(w, p.id).join() !== l?.hubspot_id) out.push(`${p.id} is not on the contact of ${p.customer}`);
  }
  const jobs = await db.admin`select kind, object_key, state, last_error from jobs where tenant_id = ${w.tenantId} and state <> 'done'`;
  return [...out, ...jobs.map((j) => `${j.state}: ${j.kind} ${j.object_key} (${j.last_error})`)];
}

async function randomRun(seed: number): Promise<string[]> {
  const { int, pick } = dice(seed);
  const clock = createManualClock();
  const w = await createWorld({ sql: db.sql, clock, seed, stopHere: stopAnywhere(seed) });
  const s = w.stripe.admin;
  const live = liveFor([w], clock);
  const did: string[] = [];
  let removed = false;
  const known = () => s.snapshot().customers.filter((c) => !c.deleted).map((c) => c.id);
  for (let i = 0; i < 3; i++) s.createCustomer({ name: `Person Number${i}`, email: MAILS[i] });
  await live(pick([0, 2, 10]) * 1_000);
  for (let left = int(6, 16); left > 0; left--) {
    const id = pick(known());
    const roll = int(1, 20);
    if (roll <= 9) {
      const email = MAILS[int(0, 2)]!;
      s.updateCustomer(id, { email });
      did.push(`${id} changes to ${email}`);
    } else if (roll <= 12) did.push(`${id} pays ${pay(w, id)}`);
    else if (roll <= 14) {
      const on = w.faults.truth().some((t) => t.faultId === 'timeout_after_success' && !t.endedAt);
      if (on) w.faults.clear('timeout_after_success');
      else w.faults.inject('timeout_after_success');
      did.push(`answers are ${on ? 'back' : 'lost'}`);
    } else if (roll <= 16) {
      w.faults.inject('worker_crash');
      did.push('the worker stops');
    } else if (roll <= 18 && contacts(w).length) {
      const contact = pick(contacts(w)).id;
      w.hubspot.admin.deleteContact(contact);
      removed = true;
      did.push(`contact ${contact} is deleted`);
    } else if (known().length > 1) {
      s.deleteCustomer(id);
      did.push(`${id} is deleted`);
    }
    const seconds = pick([0, 0, 1, 2, 5, 10]);
    await live(seconds * 1_000);
    did.push(`${did.pop()}, then ${seconds} s`);
  }
  for (const f of ['timeout_after_success', 'worker_crash'] as const) w.faults.clear(f);
  let wrong: string[] = [];
  try {
    await w.settle();
    if (removed) { // a contact deleted by hand comes back when its customer is next worked on
      for (const id of known()) s.updateCustomer(id, { name: 'Person Again' });
      await w.settle();
    }
    wrong = await misplaced(w);
  } catch (e) {
    wrong.push(String(e));
  }
  // Nothing of it runs beside the others, and none of their questions has to read past what 150 runs would leave.
  await db.admin`delete from tenants where id = ${w.tenantId}`;
  return wrong.length ? [`run ${seed}`, ...did, ...wrong.map((x) => `wrong: ${x}`)] : [];
}

it('150 random runs of three customers between three emails, with lost answers, deletions and stopped workers, come to rest', async () => {
  const played = await inLanes(Array(4).fill(db.sql), 7, 150, (_, seed) => randomRun(seed));
  expect(played.flat()).toEqual([]);
}, 600_000);
