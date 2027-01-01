// The server over a real simulated customer: the hand-over documents and incident replay, as the web app calls them.
import { afterAll, beforeAll, expect, it } from 'vitest';
import { buildServer } from '../../src/api/server.ts';
import type { World } from '../../src/core/types.ts';
import { CAUSE_TITLES, GATE_TITLES } from '../../src/core/types.ts';
import { createManualClock } from '../../src/lab/clock.ts';
import { createWorld } from '../../src/lab/world.ts';
import { createTestDb } from '../helpers/db.ts';
import type { TestDb } from '../helpers/db.ts';

let db: TestDb;
let w: World;
let get: (url: string) => Promise<{ statusCode: number; body: string; headers: Record<string, unknown>; json(): any }>;
let post: typeof get;
beforeAll(async () => {
  db = await createTestDb();
  const clock = createManualClock();
  const app = buildServer({
    sql: db.sql, clock, sessionSecret: 's', webDir: 'no-such-folder',
    createWorld: async (o) => (w = await createWorld({ ...o, live: false, company: true })),
  });
  const cookie = String((await app.inject({ method: 'POST', url: '/api/sandbox' })).headers['set-cookie']).split(';')[0]!;
  get = (url) => app.inject({ url, headers: { cookie } });
  post = (url) => app.inject({ method: 'POST', url, headers: { cookie }, payload: { signedOffBy: 'Ada <b>Example</b>' } });
}, 60_000);
afterAll(() => db?.drop());

const text = (html: string) => html.replace(/<style>.*?<\/style>/s, '').replace(/<[^>]+>/g, ' ').replace(/&#(\d+);/g, (_, n) => String.fromCharCode(n));
const doc = async (name: string) => (await get(`/api/golive/documents/${name}`)).body;

it('documents are drafts until go-live, then say what really happened, and never run what a customer typed', async () => {
  w.stripe.admin.createCustomer({ name: '<script>alert(1)</script> Smith', email: 'script@example.test' });
  expect(await doc('mapping')).toContain('Draft: your company has not gone live yet.');
  expect(await doc('test-report')).toContain('No check has been run yet.');
  w.faults.inject('auth_expired');
  await post('/api/golive/credentials/check');
  await w.cure('auth_expired');
  for (const g of Object.keys(GATE_TITLES)) expect((await post(`/api/golive/${g}/check`)).statusCode).toBe(200);

  const mapping = text(await doc('mapping'));
  expect(mapping).not.toContain('Draft');
  for (const field of ['stripe_customer_id', 'address.city', 'deal_currency_code', 'Always "closedwon"']) expect(mapping).toContain(field);

  const report = await doc('test-report');
  expect(report).not.toMatch(/<script|<b>/);
  expect(text(report)).toContain('<script>alert(1)</script>');
  expect(text(report)).toContain('Signed off by Ada <b>Example</b>');
  expect(text(report)).toContain('HubSpot refused our access (401)'); // the failed first try is on record
  for (const title of Object.values(GATE_TITLES)) expect(report).toContain(title);

  const res = await get('/api/golive/documents/runbook');
  expect(res.headers['content-type']).toContain('text/html');
  expect(res.headers['content-security-policy']).toContain("default-src 'none'");
  for (const title of Object.values(CAUSE_TITLES)) expect(res.body).toContain(title);
  expect(text(res.body)).toContain('Live since');
  expect((await get('/api/golive/documents/passwords')).statusCode).toBe(404);
  await w.settle();
}, 60_000);

it('an incident lists its records, is in the runbook while open, and can be replayed', async () => {
  const customers = w.stripe.admin.snapshot().customers;
  const [a, , , b] = customers;
  w.stripe.admin.updateCustomer(b!.id, { email: a!.email });
  await w.settle();
  const [incident] = (await get('/api/incidents')).json();
  expect(incident).toMatchObject({ cause: 'EMAIL_CONFLICT', state: 'open', affected: [b!.id] });
  expect(text(await doc('runbook'))).toMatch(new RegExp(`Open incident since .*${CAUSE_TITLES.EMAIL_CONFLICT}\\. Records: ${b!.id}`));

  const replayed = await post(`/api/incidents/${incident.id}/replay`);
  expect(replayed.json()).toMatchObject({ state: 'recovering', actions: [{ text: 'Replayed: 1 record queued again.' }] });
  await w.settle();
  expect((await get('/api/incidents')).json()[0].state).toBe('open'); // nothing was put right, so it is still a problem
  expect((await post('/api/incidents/nope/replay')).statusCode).toBe(404);
}, 60_000);

it('a job that was given up on is listed in the runbook until the record goes through', async () => {
  const id = w.stripe.admin.snapshot().customers[1]!.id;
  const real = w.hubspot.handle;
  w.hubspot.handle = async (req, o) => (req.body?.includes(id) ? { status: 400, headers: {}, body: '{"category":"VALIDATION_ERROR"}' } : real(req, o));
  w.stripe.admin.updateCustomer(id, { name: 'Never Arrives' });
  await w.settle();
  const given = text(await doc('runbook'));
  expect(given).toContain(`Given up after 5 attempts: ${id}`);
  expect(given).toMatch(new RegExp(`Open incident since .*${CAUSE_TITLES.GAVE_UP}\\. Records: ${id}`));
  expect(given).not.toContain('No incident is raised for that alone');
  expect(given).toContain('an incident is raised that names the record and the last error');
  w.hubspot.handle = real;
  w.stripe.admin.updateCustomer(id, { name: 'Does Arrive' });
  await w.settle();
  expect(text(await doc('runbook'))).not.toContain(id);
}, 60_000);
