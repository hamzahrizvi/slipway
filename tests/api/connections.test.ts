// An incident leads to the place where it is put right: what the Connections cards, the incidents, the go-live checks and
// the runbook say about an account that has a problem. The real server and the demo's own loop; only the clock is moved by hand.
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
import { buildServer } from '../../src/api/server.ts';
import type { FaultId, Provider, World } from '../../src/core/types.ts';
import { CAUSE_TITLES, GATE_TITLES } from '../../src/core/types.ts';
import { createBeats } from '../../src/demo/loop.ts';
import { createManualClock } from '../../src/lab/clock.ts';
import { createWorld } from '../../src/lab/world.ts';
import { createTestDb } from '../helpers/db.ts';
import type { TestDb } from '../helpers/db.ts';

let db: TestDb;
beforeAll(async () => { db = await createTestDb(); }, 60_000);
afterEach(() => db.clear()); // left there, the customers of the tests before make every question slower
afterAll(() => db?.drop());

interface Card { provider: Provider; status: string; label: string; tone: string; note: string | null; incidents: { id: string; cause: keyof typeof CAUSE_TITLES }[]; reconnectedAt: string | null; stillDown: boolean }
interface Incident { id: string; cause: string; provider: string | null; state: string; fix: string; demoFault: FaultId | null }

/** A visitor who has the Connections page open, live or with the whole checklist ahead. */
async function visitor({ live = true } = {}) {
  const clock = createManualClock();
  let w!: World;
  const app = buildServer({
    sql: db.sql, clock, sessionSecret: 's', webDir: 'no-such-folder',
    createWorld: async (o) => (w = await createWorld({ ...o, live: false, company: true })),
  });
  const errors: unknown[] = [];
  const beats = createBeats(app.worlds, { visits: { clock, of: app.visit }, onError: (e) => errors.push(e) });
  const cookie = String((await app.inject({ method: 'POST', url: '/api/sandbox' })).headers['set-cookie']).split(';')[0]!;
  const send = (method: 'GET' | 'POST' | 'DELETE', url: string, payload?: object) => app.inject({ method, url, headers: { cookie }, payload });
  const call = async (method: 'GET' | 'POST' | 'DELETE', url: string, payload?: object) => {
    const res = await send(method, url, payload);
    expect(res.statusCode, `${method} ${url}: ${res.body}`).toBe(200);
    return res.json();
  };
  const card = async (provider: Provider) => ((await call('GET', '/api/connections')) as Card[]).find((c) => c.provider === provider)!;
  let beat = 0;
  const wait = async (ms: number) => {
    for (let t = 0; t < ms; t += 250) {
      clock.advance(250);
      if (++beat % 20 === 0) await beats.sweep();
      await beats.step();
      if (beat % 8 === 0) await card('stripe'); // the page asks every two seconds
    }
    expect(errors).toEqual([]);
  };
  const check = (gate: string) => call('POST', `/api/golive/${gate}/check`, { signedOffBy: 'Ada Example' });
  if (live) {
    for (const g of Object.keys(GATE_TITLES)) await check(g);
    await wait(30_000);
  }
  const customer = w.stripe.admin.snapshot().customers[0]!.id;
  const pay = () => call('POST', '/api/lab/payments', { customerId: customer, amount: 4_900 });
  const on = (fault: FaultId) => call('POST', `/api/lab/faults/${fault}`);
  const off = (fault: FaultId) => call('DELETE', `/api/lab/faults/${fault}`);
  const open = async () => ((await call('GET', '/api/incidents')) as Incident[]).filter((i) => i.state !== 'resolved');
  const runbook = async () => (await send('GET', '/api/golive/documents/runbook')).body.replace(/&#(\d+);/g, (_, n) => String.fromCharCode(n));
  /** The runbook's line about one connection. */
  const line = async (name: string) => new RegExp(`<li>(${name} connection: .*?)</li>`).exec(await runbook())![1]!;
  const press = (provider: Provider) => send('POST', `/api/connections/${provider}/reconnect`);
  const feed = async () => ((await call('GET', '/api/lab')).feed as { text: string }[]).map((l) => l.text);
  return { w, wait, card, check, pay, on, off, open, runbook, line, press, feed };
}

const HEALTHY = { label: 'Connected', tone: 'ok', note: null, incidents: [] };
const NAMES = { stripe: 'Stripe', hubspot: 'HubSpot' };

// ---------- 1. the button that is really there ----------

it.each([['bad_signature', 'stripe', 'Reconnect Stripe'], ['auth_expired', 'hubspot', 'Reconnect HubSpot']] as const)('%s: the incident and the runbook name the button and its page, and pressing it closes the incident', async (fault, provider, button) => {
  const v = await visitor();
  await v.on(fault);
  await v.pay();
  await v.wait(45_000);
  const [incident, ...others] = await v.open();
  expect(others).toEqual([]);
  expect(incident!.fix).toContain(`${button} on the Connections page`);
  expect(await v.runbook()).toContain(incident!.fix);
  expect((await v.runbook()).split('<h2>How to</h2>')[1]).toContain(button);
  expect((await v.press(provider)).statusCode).toBe(200);
  await v.wait(60_000);
  expect(await v.open()).toEqual([]);
}, 60_000);

it.each([true, false])('a refused Stripe key (live: %s): incident, card and check ask for a new key and not for the button, and pressing the button says why it does not help', async (live) => {
  const v = await visitor({ live });
  await v.press('stripe'); // once, while it still worked
  v.w.faults.breakStripe('key_refused');
  if (!live) {
    const [credentials] = await v.check('credentials');
    expect(credentials).toMatchObject({ status: 'failed', evidence: expect.stringMatching(/new Stripe key/) });
    expect(credentials.evidence).not.toMatch(/reconnect/i);
    expect(await v.card('stripe')).toMatchObject({ label: 'Key refused', note: expect.stringMatching(/new key from Stripe/) });
  }
  // Also before the sweep has found out: the press itself asks.
  for (const paused of [false, true]) {
    const pressed = await v.press('stripe');
    expect(pressed.statusCode).toBe(409);
    expect(pressed.json().error).toMatch(/^Stripe refuses our key, so .* new key from Stripe/);
    expect(await v.card('stripe')).toMatchObject({ label: paused ? 'Paused: key refused' : 'Key refused', tone: 'bad', reconnectedAt: null });
    expect((await v.feed()).filter((l) => l.startsWith('Stripe reconnected'))).toHaveLength(1); // the first press
    if (!paused) await v.wait(70_000);
  }
  const [incident, ...others] = await v.open();
  expect(others).toEqual([]);
  expect(incident).toMatchObject({ cause: 'AUTH_EXPIRED', provider: 'stripe', fix: expect.stringMatching(/new Stripe key/) });
  expect(incident!.fix).not.toMatch(/reconnect/i);
  const card = await v.card('stripe');
  expect(card.note).toMatch(/new key from Stripe/);
  expect(card.note).not.toMatch(/press/i);
  expect((await v.runbook()).split('<h2>How to</h2>')[1]).toMatch(/new key from Stripe/);

  // Stripe fails in another way meanwhile: the key is still the refused one.
  v.w.faults.breakStripe('server_errors');
  expect((await v.press('stripe')).json().error).toMatch(/^Stripe refuses our key/);
  v.w.faults.breakStripe(null);

  await v.w.engine.reconnect(v.w.tenantId, 'stripe', { token: v.w.stripe.admin.apiKey() });
  await v.wait(70_000);
  expect(await v.card('stripe')).toMatchObject(HEALTHY);
  expect((await v.press('stripe')).statusCode).toBe(200);
}, 60_000);

it('the check of the permissions tells a refused Stripe key from a missing permission', async () => {
  const v = await visitor({ live: false });
  await v.check('credentials');
  const real = v.w.stripe.handle;
  v.w.stripe.handle = async (req, o) => (req.url.includes('/v1/charges') ? { status: 403, headers: {}, body: '{}' } : real(req, o));
  expect((await v.check('permissions'))[1]).toMatchObject({ status: 'failed', details: ['Stripe: read charges'] });
  v.w.stripe.handle = real;
  v.w.faults.breakStripe('key_refused');
  expect((await v.check('permissions'))[1]).toMatchObject({ status: 'failed', evidence: expect.stringMatching(/new Stripe key/), details: [] });
}, 60_000);

it('a refused HubSpot login: the check names the button', async () => {
  const v = await visitor({ live: false });
  await v.on('auth_expired');
  expect((await v.check('credentials'))[0].evidence).toContain('Press Reconnect HubSpot on the Connections page');
  expect(await v.card('hubspot')).toMatchObject({ label: 'Login refused', note: expect.stringContaining('Press Reconnect HubSpot') });
  await v.off('auth_expired'); // that renews the login too, and the card does not go on asking for it
  expect(await v.card('hubspot')).toMatchObject(HEALTHY);
}, 60_000);

// ---------- 2. the demo's own switches ----------

it.each(['schema_drift', 'provider_down', 'rate_limit'] as const)('%s: the open incident names the fault that is on, until it is switched off, and the runbook knows no switches', async (fault) => {
  const v = await visitor();
  await v.on(fault);
  await v.pay();
  await v.wait(10_000);
  expect(await v.open()).toMatchObject([{ demoFault: fault }]);
  expect(await v.runbook()).not.toMatch(/Break it|switch|fault/i);
  await v.off(fault);
  expect((await v.open()).map((i) => i.demoFault)).not.toContain(fault); // it can stay open for a moment
  await v.wait(90_000);
  expect(await v.open()).toEqual([]);
}, 60_000);

it('an incident that something else ends names no fault', async () => {
  const v = await visitor();
  await v.on('auth_expired');
  await v.pay();
  await v.wait(10_000);
  expect(await v.open()).toMatchObject([{ cause: 'AUTH_EXPIRED', demoFault: null }]);
}, 60_000);

// ---------- 3. the card and the runbook say the same ----------

it.each([
  ['bad_signature', 'stripe', 'Connected, with a problem'], ['dropped_webhook', 'stripe', null],
  ['auth_expired', 'hubspot', 'Paused: login refused'], ['provider_down', 'hubspot', 'Paused: provider not answering'],
  ['rate_limit', 'hubspot', 'Connected, with a problem'], ['schema_drift', 'hubspot', 'Connected, with a problem'],
] as const)('%s: while its incident is open the card and the runbook read the same and name it, and after it both read as connected', async (fault, provider, label) => {
  const v = await visitor();
  const other = provider === 'stripe' ? 'hubspot' : 'stripe';
  const name = NAMES[provider];
  expect(await v.line(name)).toBe(`${name} connection: Connected.`);
  await v.on(fault);
  await v.pay();
  let seen = 0;
  for (let t = 0; t < 60_000; t += 5_000) {
    await v.wait(5_000);
    const [incident] = await v.open();
    if (!incident) continue;
    seen++;
    const card = await v.card(provider);
    expect(card.label).toBe(label ?? 'Connected, with a problem');
    expect(card.incidents).toEqual([{ id: incident.id, cause: incident.cause }]);
    expect(await v.line(name)).toBe(`${name} connection: ${card.label}.${card.note ? ` ${card.note}` : ''} Open incident: ${CAUSE_TITLES[card.incidents[0]!.cause]}.`);
    expect(await v.card(other)).toMatchObject(HEALTHY);
  }
  expect(seen).toBeGreaterThan(0);
  await v.off(fault);
  await v.wait(90_000);
  expect(await v.open()).toEqual([]);
  expect(await v.card(provider)).toMatchObject(HEALTHY);
  expect(await v.line(name)).toBe(`${name} connection: Connected.`);
}, 60_000);

const TROUBLE = [['auth_expired', 'Login refused'], ['rate_limit', 'Too many calls'], ['provider_down', 'Provider not answering']] as const;
it.each(TROUBLE)('before go-live, %s found by a check: the card says so until a later call is answered', async (fault, label) => {
  const v = await visitor({ live: false });
  await v.on(fault);
  expect((await v.check('credentials'))[0].status).toBe('failed');
  for (let i = 0; i < 3; i++) {
    expect(await v.card('hubspot')).toMatchObject({ label, note: expect.stringMatching(/^HubSpot /) });
    expect(await v.line('HubSpot')).toContain(`HubSpot connection: ${label}. HubSpot `);
    expect(await v.card('stripe')).toMatchObject(HEALTHY);
    await v.wait(20_000);
  }
  await v.w.cure(fault);
  expect((await v.check('credentials'))[0].status).toBe('passed');
  expect(await v.card('hubspot')).toMatchObject(HEALTHY);
  expect(await v.open()).toEqual([]);
}, 60_000);

it.each([
  ['hubspot', 'rate_limit', true], ['hubspot', 'provider_down', true], ['hubspot', 'rate_limit', false], ['hubspot', 'provider_down', false],
  ['stripe', 'rate_limit', true], ['stripe', 'server_errors', true], ['stripe', 'timeouts', false],
] as const)('%s, %s found by a press of Reconnect with nothing to sync (live: %s): the card says so, and stops by itself once a call is answered', async (provider, how, live) => {
  const v = await visitor({ live });
  if (provider === 'stripe') v.w.faults.breakStripe(how as 'rate_limit');
  else await v.on(how as FaultId);
  const label = how === 'rate_limit' ? 'Too many calls' : 'Provider not answering';
  const pressed = await v.press(provider);
  expect(pressed.json()).toMatchObject({ label, stillDown: how !== 'rate_limit' });
  expect(await v.card(provider)).toMatchObject({ label });
  await v.wait(40_000);
  // The sweep asks Stripe too, and raises an incident. Nothing asks HubSpot for a customer without changes but the look at its fields.
  const later = await v.card(provider);
  expect(later).toMatchObject({ label: provider === 'stripe' && later.incidents.length ? 'Connected, with a problem' : label, note: pressed.json().note });
  if (provider === 'stripe') v.w.faults.breakStripe(null);
  else await v.off(how as FaultId);
  if (live || provider === 'stripe') await v.wait(70_000); // the look at HubSpot's fields, or the sweep
  else await v.press(provider); // before the test run nothing else asks HubSpot
  expect(await v.card(provider)).toMatchObject(HEALTHY);
  expect(await v.open()).toEqual([]);
}, 60_000);

// Another place between two test calls each time, and once with Reconnect pressed during the outage.
it.each([[60_000, false], [67_000, false], [73_000, false], [60_000, true]])('the HubSpot login expires during an outage that then ends: within 30 seconds the card asks to reconnect HubSpot and no longer to wait, and only the expired login stays open (down for %i ms, pressed: %s)', async (down, pressed) => {
  const v = await visitor();
  await v.on('provider_down');
  await v.pay();
  await v.wait(20_000);
  if (pressed) expect((await v.press('hubspot')).json()).toMatchObject({ stillDown: true });
  await v.wait(down - 20_000);
  expect(await v.card('hubspot')).toMatchObject({ label: 'Paused: provider not answering', note: expect.stringMatching(/wait/i) });
  await v.on('auth_expired');
  await v.wait(3_000);
  await v.off('provider_down');
  await v.wait(30_000);
  const card = await v.card('hubspot');
  expect(card).toMatchObject({ label: 'Paused: login refused', note: expect.stringContaining('Press Reconnect HubSpot'), incidents: [{ cause: 'AUTH_EXPIRED' }] });
  expect(card.note).not.toMatch(/wait/i);
  expect((await v.open()).map((i) => i.cause)).toEqual(['AUTH_EXPIRED']);
}, 60_000);
