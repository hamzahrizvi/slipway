// The real server as it is started online, with the lasting customer on two simulators, each behind a web server. Every key
// is invented. One long test, because what it looks at is one server's life: a payment, a visitor, a stop, a flood, silence.
import { spawn } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import path from 'node:path';
import { afterAll, beforeAll, expect, onTestFinished, test } from 'vitest';
import type { Transport } from '../../src/core/types.ts';
import { GATE_TITLES } from '../../src/core/types.ts';
import { createHubSpotSim } from '../../src/sim/hubspot.ts';
import { createStripeSim } from '../../src/sim/stripe.ts';
import { listen, simServer } from '../contract/world.ts';
import { createTestDb } from '../helpers/db.ts';
import type { TestDb } from '../helpers/db.ts';

const ROOT = path.resolve(import.meta.dirname, '../..');
const PUBLIC = 'https://slipway.example.test';
const clock = { now: () => new Date(), sleep: (ms: number) => new Promise<void>((done) => setTimeout(done, ms)) };
const stripeServer = simServer();
const hubspotServer = simServer();

let db: TestDb;
beforeAll(async () => { db = await createTestDb(); }, 60_000);
afterAll(() => db?.drop());

/** Starts src/main.ts with these settings and nothing of this PC's own but what Windows needs. */
async function run(settings: Record<string, string>) {
  const place = createServer();
  const at = await listen(place);
  await new Promise((done) => place.close(done));
  const { user, pass, host, port, database } = db.admin.options as unknown as { user: string; pass: string; host: string[]; port: number[]; database: string };
  const env = { SystemRoot: process.env.SystemRoot, HOST: '127.0.0.1', PORT: String(at), DATABASE_URL_ADMIN: `postgres://${user}:${pass}@${host[0]}:${port[0]}/${database}`, ...settings };
  const app = spawn(process.execPath, ['src/main.ts'], { cwd: ROOT, env });
  const gone = once(app, 'exit');
  const stop = async () => { app.kill(); await gone; };
  onTestFinished(stop);
  const server = { said: '', address: '', gone, stop };
  const listening = new Promise<void>((ready) => {
    const hear = (chunk: Buffer) => {
      server.said += chunk;
      server.address ||= /^listening on (\S+)/m.exec(server.said)?.[1] ?? '';
      if (server.address) ready();
    };
    app.stdout.on('data', hear);
    app.stderr.on('data', hear);
  });
  const up = Promise.race([listening, gone.then(() => { throw new Error(`stopped before it was listening:\n${server.said}`); })]);
  up.catch(() => {}); // a test that wants it to stop does not wait for this
  return { server, listening: up };
}

/** Looks again and again until it is so. */
async function until(what: string, so: () => unknown, ms = 30_000): Promise<number> {
  const from = Date.now();
  while (!(await so())) {
    if (Date.now() - from > ms) throw new Error(`not within ${ms} ms: ${what}`);
    await clock.sleep(20);
  }
  return Date.now() - from;
}

// A start takes 2 seconds, and took 40 on a full PC whose packages had just been installed: the limit of hosted.test.ts.
test('a live key stops the start, with a message that says why and does not show it', async () => {
  const { server } = await run({ STRIPE_SECRET_KEY: 'sk_live_madeup1' });
  expect(await server.gone).toEqual([1, null]);
  expect(server.said).toContain('live key');
  expect(server.said).not.toContain('madeup1');
}, 120_000);

test('without the settings there is no lasting customer and no webhook address', async () => {
  const { server, listening } = await run({});
  await listening;
  expect(server.said).not.toContain('lasting');
  expect((await fetch(`${server.address}/webhooks/stripe`, { method: 'POST', body: '{}' })).status).toBe(404);
  expect(await db.admin`select 1 from tenants`).toHaveLength(0);
}, 120_000);

test('the lasting customer on the real server', { timeout: 240_000 }, async () => {
  const stripe = createStripeSim({ clock, seed: 9 });
  const hubspot = createHubSpotSim({ clock, seed: 9 });
  const silent = { stripe: false, hubspot: false };
  const secrets = [stripe.admin.apiKey(), hubspot.admin.issueToken()];
  /** The signing secret that Stripe tells the server once. */
  let signing: string | undefined;
  /** Both quote the key they were called with when they refuse something, as providers do. */
  const behind = (name: 'stripe' | 'hubspot', handle: Transport): Transport => async (req) => {
    if (silent[name]) await new Promise(() => {});
    const answer = await handle(req);
    signing ??= JSON.parse(answer.body || '{}').secret;
    return answer.status < 400 ? answer : { ...answer, body: answer.body.replace('"message":"', `"message":"${req.headers.authorization} `) };
  };
  const settings = {
    // As pasted: with a space or a line break around them.
    STRIPE_SECRET_KEY: ` ${secrets[0]}\r\n`, HUBSPOT_TOKEN: `${secrets[1]}\n`, PUBLIC_URL: `${PUBLIC}/`,
    STRIPE_API_URL: stripeServer(behind('stripe', stripe.handle)), HUBSPOT_API_URL: hubspotServer(behind('hubspot', hubspot.handle)),
  };
  let { server, listening } = await run(settings);
  await listening;
  const logs = () => said + server.said;
  let said = '';

  // What brings Stripe's webhooks to the server, as the internet would.
  const post = async (body: string, headers: Record<string, string>) => (await fetch(`${server.address}/webhooks/stripe`, { method: 'POST', headers, body })).status;
  const mail = setInterval(() => {
    for (const { deliveryId, request } of stripe.admin.dueDeliveries()) {
      expect(request.url).toBe(`${PUBLIC}/webhooks/stripe`);
      secrets.push(request.headers['stripe-signature']!);
      post(request.body!, request.headers).then((status) => stripe.admin.reportDelivery(deliveryId, status), () => stripe.admin.reportDelivery(deliveryId, 'failed'));
    }
  }, 50);
  onTestFinished(() => clearInterval(mail));
  const endpoints = async () => JSON.parse((await stripe.handle({ method: 'GET', url: 'https://api.stripe.com/v1/webhook_endpoints', headers: { authorization: `Bearer ${secrets[0]}` } })).body).data;
  const { id: customer } = stripe.admin.createCustomer({ name: 'Lasting Person', email: 'lasting@example.test' });
  const pay = () => stripe.admin.createSucceededPayment({ customer, amount: 4_900, currency: 'eur', description: 'Order 1' }).id;
  const arrived = (payment: string) => () => hubspot.admin.snapshot().deals.filter((d) => d.properties.stripe_payment_intent_id === payment).length === 1;

  await until('set up', () => server.said.includes('lasting customer: set up'));
  await until('the first payment', arrived(pay()));

  // The signature is over the body as it came: odd spacing, an escape that JSON would undo, a line break at the end, and a
  // content type that is not JSON's.
  secrets.push(signing!);
  const odd = `{ "id":"evt_odd1",  "type":"customer.updated", "created": 1, "data":{"object":{"id":"${customer}","name":"\\u0041da \u00e9"}} }\n`;
  const signed = (body: string) => {
    const t = Math.floor(Date.now() / 1000);
    return { 'content-type': 'text/plain', 'stripe-signature': `t=${t},v1=${createHmac('sha256', signing!).update(`${t}.${body}`).digest('hex')}` };
  };
  expect(await post(odd, signed(odd))).toBe(200);
  expect(await post(odd, signed(JSON.stringify(JSON.parse(odd))))).toBe(400);
  expect(await post(odd, {})).toBe(400);

  // A visitor goes live beside it, and sees nothing of it.
  const cookie = String((await fetch(`${server.address}/api/sandbox`, { method: 'POST' })).headers.get('set-cookie')).split(';')[0]!;
  const call = async (method: string, url: string, body?: object) => {
    const res = await fetch(server.address + url, { method, headers: { cookie, ...(body && { 'content-type': 'application/json' }) }, body: body && JSON.stringify(body) });
    const text = await res.text();
    seen.push(text);
    expect(res.status, `${method} ${url}`).toBe(200);
    return text;
  };
  const seen: string[] = [];
  for (const gate of Object.keys(GATE_TITLES)) await call('POST', `/api/golive/${gate}/check`, { signedOffBy: 'Ada Example' });
  const look = async () => {
    for (const url of ['/', '/api/connections', '/api/golive', '/api/lab', '/api/incidents', '/api/score/runs', ...['mapping', 'test-report', 'runbook'].map((d) => `/api/golive/documents/${d}`)]) await call('GET', url);
  };
  await look();
  expect(seen.join()).not.toMatch(/lasting/i);

  // Stopped, and a payment meanwhile. It is there after the 30 seconds that a webhook gets, and once.
  said += server.said;
  await server.stop();
  const meanwhile = pay();
  ({ server, listening } = await run(settings));
  await listening;
  // Another visitor goes live in those 30 seconds, for what comes after them.
  const other = String((await fetch(`${server.address}/api/sandbox`, { method: 'POST' })).headers.get('set-cookie')).split(';')[0]!;
  const ask = async (method: string, url: string, body?: object) => (await fetch(server.address + url, {
    method, headers: { cookie: other, ...(body && { 'content-type': 'application/json' }) }, body: body && JSON.stringify(body),
  })).json() as Promise<any>;
  for (const gate of Object.keys(GATE_TITLES)) await ask('POST', `/api/golive/${gate}/check`, { signedOffBy: 'Ada Example' });
  await until('the payment made meanwhile', arrived(meanwhile), 60_000);
  await until('set up again', () => server.said.includes('lasting customer: set up'));
  expect(await endpoints()).toHaveLength(1);
  expect(await db.admin`select id from tenants where expires_at is null`).toHaveLength(1);

  // HubSpot stops answering, with changes waiting, and after the visitor's first change Stripe too. Every change of the
  // visitor is at HubSpot as fast as ever, until both have had a call that ran into its time limit.
  await clock.sleep(3_000);
  for (let i = 0; i < 5; i++) pay();
  const waitedInVain = async (provider: string) => (await db.admin`select 1 from attempts where error_class = 'timeout' and provider = ${provider}`).length > 0;
  silent.hubspot = true;
  for (let n = 1; !(await waitedInVain('hubspot') && await waitedInVain('stripe')); n++) {
    expect(n, 'changes, and still no call that ran into its time limit').toBeLessThan(60);
    const name = `Visitor ${n}`;
    const lab = await ask('POST', '/api/lab/customers', { name, email: `visitor${n}@example.test` });
    const { id } = lab.stripe.customers.find((c: { name: string }) => c.name === name);
    expect(await until(name, async () => (await ask('GET', '/api/lab')).stripe.customers.find((c: { id: string }) => c.id === id).sync === 'in_sync')).toBeLessThan(2_000);
    await clock.sleep(2_000);
    silent.stripe = true;
  }
  expect(await ask('GET', '/api/incidents')).toEqual([]);
  silent.stripe = silent.hubspot = false;

  // The keys and the signing secrets are in no answer, no log line and no table.
  expect((await endpoints())[0].secret).toBeUndefined();
  const tables = await db.admin`select tablename from pg_tables where schemaname in ('public', 'lab')`;
  let stored = '';
  for (const { tablename } of tables) if (tablename !== 'fault_log') stored += JSON.stringify(await db.admin`select x::text from ${db.admin(tablename)} x`);
  expect(stored).toContain('Lasting');
  for (const secret of secrets) for (const place of [seen.join(), logs(), stored]) expect(place).not.toContain(secret);
  expect(stored + logs()).not.toMatch(/whsec_|sk_test_/);
});
