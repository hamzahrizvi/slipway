import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest';
import type { Gate, GateId, Transport, World } from '../../src/core/types.ts';
import { createGoLive } from '../../src/golive/gates.ts';
import { createHubSpotSim } from '../../src/sim/hubspot.ts';
import { createSyncEngine, provisionTenant } from '../../src/sync/engine.ts';
import type { EngineDeps } from '../../src/sync/engine.ts';
import { createManualClock } from '../../src/lab/clock.ts';
import type { ManualClock } from '../../src/lab/clock.ts';
import { checkWorld } from '../../src/lab/oracle.ts';
import { createWorld } from '../../src/lab/world.ts';
import { createTestDb } from '../helpers/db.ts';
import type { TestDb } from '../helpers/db.ts';

const CHECKS: GateId[] = ['credentials', 'permissions', 'required_fields', 'mapping', 'dry_run', 'test_run'];

let db: TestDb;
let clock: ManualClock;
let w: World;
beforeAll(async () => { db = await createTestDb(); }, 60_000);
beforeEach(async () => {
  clock = createManualClock();
  w = await createWorld({ sql: db.sql, clock, seed: 11, live: false, company: true });
}, 60_000);
afterEach(() => db.clear());
afterAll(() => db?.drop());

const check = (id: GateId, name?: string) => w.golive.check(w.tenantId, id, name);
const gate = (gates: Gate[], id: GateId) => gates.find((g) => g.id === id)!;
/** Runs the checks up to and including this one, and resolves its result. */
async function upTo(last: GateId): Promise<Gate> {
  let gates: Gate[] = [];
  for (const id of CHECKS.slice(0, CHECKS.indexOf(last) + 1)) gates = await check(id);
  return gate(gates, last);
}
const statuses = async () => (await w.golive.gates(w.tenantId)).map((g) => g.status);

it('credentials: a refused token fails, raises no incident, and passes after a reconnect', async () => {
  w.faults.inject('auth_expired');
  expect(gate(await check('credentials'), 'credentials')).toMatchObject({ status: 'failed', evidence: expect.stringContaining('HubSpot refused our access (401)') });
  await w.engine.tick();
  expect(await db.admin`select 1 from incidents`).toHaveLength(0);
  await w.cure('auth_expired');
  expect(gate(await check('credentials'), 'credentials').status).toBe('passed');
});

it('permissions: names the missing HubSpot permission', async () => {
  await w.engine.reconnect(w.tenantId, 'hubspot', { token: w.hubspot.admin.issueToken(['crm.objects.contacts.read']) });
  const g = await upTo('permissions');
  expect(g.status).toBe('failed');
  expect(g.details).toContain('HubSpot: crm.objects.deals.write');
  expect(g.details).toContain('HubSpot: crm.schemas.contacts.write');
  expect(g.details).toContain('HubSpot: crm.schemas.deals.write');
  expect(g.details).not.toContain('HubSpot: crm.objects.contacts.read');
});

it('the permissions requested suffice from setup through live sync, with at most 90 calls through go-live', async () => {
  await w.engine.reconnect(w.tenantId, 'hubspot', { token: w.hubspot.admin.issueToken([]) });
  const missing = (await upTo('permissions')).details;
  const hub = createHubSpotSim({ clock, seed: 12 });
  const token = hub.admin.issueToken(missing.map((line) => line.replace(/^HubSpot: /, '')));
  for (const contact of w.hubspot.admin.snapshot().contacts) {
    hub.admin.createContact({ email: contact.properties.email!, firstname: contact.properties.firstname! });
  }
  const statuses: number[] = [];
  const count: Transport = async (req, opts) => {
    const answer = await hub.handle(req, opts);
    statuses.push(answer.status);
    return answer;
  };
  const deps: EngineDeps = {
    sql: db.sql, clock, secretsKey: Buffer.alloc(32),
    transportFor: (_, provider) => provider === 'hubspot' ? count : w.stripe.handle,
  };
  const id = await provisionTenant(deps, {
    name: 'Second demo', hubspot: { token }, stripe: { apiKey: w.stripe.admin.apiKey(), webhookSecret: '' },
  });
  const go = createGoLive(deps);
  const start = clock.now();
  for (const step of [...CHECKS, 'sign_off', 'live'] as const) {
    expect(gate(await go.check(id, step, 'Demo operator'), step).status).toBe('passed');
  }
  expect(statuses.length).toBeLessThanOrEqual(90);
  expect(statuses).not.toContain(429);
  expect(clock.now()).toEqual(start);
  expect(hub.admin.snapshot().deals).toHaveLength(8);
  const engine = createSyncEngine(deps, [id]);
  const payment = w.stripe.admin.createSucceededPayment({ customer: null, amount: 1200, currency: 'eur' });
  clock.advance(35_000);
  expect(await engine.sweep(id)).toBe(1);
  expect(await engine.runOnce('worker')).toBe(true);
  expect(hub.admin.snapshot().deals.at(-1)?.properties.stripe_payment_intent_id).toBe(payment.id);
});

it('required fields: a missing id field fails', async () => {
  w.hubspot.admin.archiveProperty('deals', 'stripe_payment_intent_id');
  expect(await upTo('required_fields')).toMatchObject({ status: 'failed', details: ['deals: "stripe_payment_intent_id" does not exist'] });
});

it('mapping: a field removed in HubSpot fails', async () => {
  w.faults.inject('schema_drift');
  expect(await upTo('mapping')).toMatchObject({ status: 'failed', details: ['deals: HubSpot has no property "dealname"'] });
});
