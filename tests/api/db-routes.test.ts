// The routes that read Postgres, against a real database with two tenants in it.
import { afterAll, beforeAll, expect, test } from 'vitest';
import { buildServer } from '../../src/api/server.ts';
import type { World } from '../../src/core/types.ts';
import { createTestDb } from '../helpers/db.ts';
import type { TestDb } from '../helpers/db.ts';

let db: TestDb;
let tenants: string[];
const at = new Date('2031-01-01T00:00:00Z');

beforeAll(async () => {
  db = await createTestDb();
  tenants = (await db.admin<{ id: string }[]>`insert into tenants (name) values ('Visitor A'), ('Visitor B') returning id`).map((r) => r.id);
  for (const [i, t] of tenants.entries()) {
    await db.admin`insert into connections (tenant_id, provider, status, api_base_url) values
      (${t}, 'stripe', 'active', 'https://api.stripe.com'), (${t}, 'hubspot', ${i === 0 ? 'paused_auth' : 'active'}, 'https://api.hubapi.com')`;
    await db.admin`insert into incidents (tenant_id, cause, side, provider, detected_at, summary, fix)
      values (${t}, 'AUTH_EXPIRED', 'customer_config', 'hubspot', ${at}, ${`Incident of visitor ${i}`}, 'Reconnect HubSpot.')`;
  }
  await db.admin`insert into inbox_events (tenant_id, provider, event_id, event_type, disposition, body, received_at)
    values (${tenants[0]!}, 'stripe', 'evt_1', 'customer.updated', 'accepted', '{}', ${at})`;
}, 120_000);
afterAll(() => db?.drop());

test('incidents and connections come from the visitor\'s own tenant only', async () => {
  let n = 0;
  const app = buildServer({
    sql: db.sql, clock: { now: () => at, sleep: async () => {} }, sessionSecret: 's', webDir: 'no-such-folder',
    createWorld: async () => ({ tenantId: tenants[n++]! }) as World,
  });
  const enter = async () => String((await app.inject({ method: 'POST', url: '/api/sandbox' })).headers['set-cookie']).split(';')[0]!;
  const a = await enter();
  const b = await enter();

  const incidentsA = (await app.inject({ url: '/api/incidents', headers: { cookie: a } })).json();
  expect(incidentsA).toHaveLength(1);
  expect(incidentsA[0]).toMatchObject({ cause: 'AUTH_EXPIRED', side: 'customer_config', provider: 'hubspot', state: 'open', detectedAt: at.toISOString(), resolvedAt: null, summary: 'Incident of visitor 0', affected: [], actions: [] });
  expect((await app.inject({ url: '/api/incidents', headers: { cookie: b } })).json().map((i: { summary: string }) => i.summary)).toEqual(['Incident of visitor 1']);

  const connsA = (await app.inject({ url: '/api/connections', headers: { cookie: a } })).json();
  expect(connsA.map((c: { provider: string }) => c.provider)).toEqual(['stripe', 'hubspot']);
  expect(connsA[0]).toMatchObject({ status: 'active', lastEvent: 'customer.updated received', lastEventAt: at.toISOString(), note: null });
  expect(connsA[1].status).toBe('paused_auth');
  expect(connsA[1].note).toMatch(/Reconnect/);
  const connsB = (await app.inject({ url: '/api/connections', headers: { cookie: b } })).json();
  expect(connsB.map((c: { status: string; lastEvent: null }) => [c.status, c.lastEvent])).toEqual([['active', null], ['active', null]]);
  await app.close();
});
