// The whole demo, as a visitor walks it: the real server, the built pages, a real browser. Part of `npm test`;
// alone it is `npm run test:browser`. Every step presses what a person would press and waits for what they would
// read, so a missing button or result stops the walk there, and the error names it.
// ponytail: it uses the browser the machine already has (Edge on Windows, Chrome elsewhere, GitHub's runners
// included), so nothing is downloaded. Pin one with `playwright-core install` if a browser update ever breaks this.
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import path from 'node:path';
import { type Browser, chromium, type Locator } from 'playwright-core';
import { afterAll, beforeAll, expect, onTestFailed, onTestFinished, test } from 'vitest';
import { GATE_TITLES } from '../../src/core/types.ts';
import { startDb } from '../../src/db/embedded.ts';
import { createTestDb, type TestDb } from '../helpers/db.ts';

const ROOT = path.resolve(import.meta.dirname, '../..');

let address: string;
let browser: Browser;
let said = '';
let admin: TestDb['admin'];
// HOLD_FIRST_JOB=1 forces the case that otherwise happens now and then, just after go-live: a job for the first customer
// is still waiting when the login is broken, so the incident lists two records and not one. The job is put back for an
// hour before the login is broken and made due once it is, so nothing is skipped or slowed: it is a trial, not a pause.
const holdFirstJob = process.env.HOLD_FIRST_JOB === '1';
const cleanups: (() => unknown)[] = [];

/** Builds the pages, makes a database, runs src/main.ts on it and opens the browser: all before the walk's limit counts. */
beforeAll(async () => {
  // Built every time: pages left over from last week would pass with last week's buttons.
  execFileSync(process.execPath, ['node_modules/vite/bin/vite.js', 'build', '--logLevel', 'warn'],
    { cwd: ROOT, env: { ...process.env, NODE_ENV: 'production', VITE_API: '' }, stdio: 'pipe' });

  // Making the local database for the first time takes half a minute, once per copy of the code.
  const db = await createTestDb();
  admin = db.admin;
  cleanups.push(() => db.drop());
  const url = new URL(await startDb());
  url.pathname = `/${db.admin.options.database}`;

  const app = spawn(process.execPath, ['src/main.ts'],
    { cwd: ROOT, env: { PORT: '0', ...process.env, HOST: '127.0.0.1', DATABASE_URL_ADMIN: url.href, DATABASE_URL: undefined } });
  const gone = once(app, 'exit');
  cleanups.push(async () => { app.kill(); await gone; });
  address = await new Promise<string>((ready, fail) => {
    const hear = (chunk: Buffer) => {
      said += chunk;
      const found = /^listening on (\S+)/m.exec(said)?.[1];
      if (found) ready(found);
    };
    app.stdout.on('data', hear);
    app.stderr.on('data', hear);
    void gone.then(() => fail(new Error(`the server stopped before it was listening:\n${said}`)));
  });

  browser = await chromium.launch({ channel: process.platform === 'win32' ? 'msedge' : 'chrome' });
  cleanups.push(() => browser.close());
}, 240_000);

// Last in, first out, and every one runs even if an earlier one throws. As long as the start may take: on a full
// processor Edge is still there up to 50 seconds after it is told to close, also without a page of ours.
afterAll(async () => { for (const undo of cleanups.reverse()) await Promise.resolve(undo()).catch(() => {}); }, 240_000);

// The time limit is part of what is promised: the walk itself stays under a minute.
test('a visitor takes the customer live, breaks the connection, puts it right and replays the incident', { timeout: 60_000 }, async () => {
  onTestFailed(() => console.error('errors in the server log:', said.split('\n').filter((line) => line.includes('"level":50'))));
  const page = await browser.newPage();
  // A step waits at most 30 seconds, and never past 57 of the walk's 60: so a step that never comes fails with its own
  // name (the button, the line) and not with the limit of the whole test. Playwright fixes a wait's limit when it
  // starts, so the limit is renewed twice a second.
  const started = Date.now();
  const left = () => Math.max(1_000, Math.min(30_000, 57_000 - (Date.now() - started)));
  page.setDefaultTimeout(left());
  const renew = setInterval(() => page.setDefaultTimeout(left()), 500);
  onTestFinished(() => clearInterval(renew));
  // What the visitor was looking at when it stopped, next to the step the error names.
  onTestFailed(async () => console.error('the page when it stopped:', page.url(), await page.locator('main').innerText().catch(String)));
  const broken: string[] = [];
  page.on('pageerror', (e) => broken.push(e.message));

  const open = async (name: string) => {
    await page.getByRole('navigation').getByRole('link', { name, exact: true }).click();
    await page.locator('nav [aria-current=page]', { hasText: name }).waitFor();
  };
  const press = (name: string) => page.getByRole('button', { name, exact: true }).click();
  const see = (text: string | RegExp) => page.getByText(text, { exact: true }).first().waitFor();
  const customer = (name: string) => page.getByRole('row').filter({ hasText: name });
  const add = async (name: string, email: string) => {
    await page.getByRole('textbox', { name: 'Name', exact: true }).fill(name);
    await page.getByRole('textbox', { name: 'Email', exact: true }).fill(email);
    await press('Add customer');
    await customer(name).waitFor();
  };

  // Not live yet: a change is stored and waits.
  await page.goto(address);
  await see(/This customer is not live yet/);
  await add('Early Example', 'early@example.test');
  await customer('Early Example').getByText('Pending').waitFor();

  // Go live.
  await open('Go-live');
  await press('Run the remaining checks');
  await page.getByLabel('Name of the person signing off').fill('Ada Example');
  await press('Record sign-off');
  await press('Go live');
  const gates = page.getByRole('listitem').filter({ has: page.getByRole('heading') });
  await gates.filter({ has: page.getByText('Passed', { exact: true }) }).nth(Object.keys(GATE_TITLES).length - 1).waitFor();
  await see(/Ada Example/);

  // Everything that waited arrives.
  await open('Break it');
  await customer('Early Example').getByText('In sync').waitFor();
  await page.getByText('Pending', { exact: true }).first().waitFor({ state: 'detached' });

  // Break the connection: the next change cannot get through.
  if (holdFirstJob) {
    const [first] = await admin<{ tenant_id: string; object_key: string }[]>`select tenant_id, object_key from jobs where kind = 'customer' order by seq limit 1`;
    await admin`
      insert into jobs (tenant_id, kind, object_key, run_at, created_at) values (${first!.tenant_id}, 'customer', ${first!.object_key}, now() + interval '1 hour', now())
      on conflict (tenant_id, kind, object_key) where state = 'ready' do update set run_at = excluded.run_at`;
  }
  await press('Expired login: off');
  await see('Expired login: on');
  if (holdFirstJob) await admin`update jobs set run_at = now() where state = 'ready' and run_at > now()`;
  await add('Late Example', 'late@example.test');
  await open('Connections');
  const hubspot = page.getByRole('article').filter({ has: page.getByRole('heading', { name: 'HubSpot' }) });
  await hubspot.getByText('Paused: login refused').waitFor();
  await open('Break it');
  await customer('Late Example').getByText('Pending').waitFor();
  // The incident is read while the connection is still paused, because only then does it take in every record that waits.
  // Once the connection is back the change goes through within a moment, and an incident that was written just before it
  // was added would never list it. How many records it lists is not fixed (a job left from go-live may be waiting too):
  // that the customer added while the login was broken is on the list is.
  const lateId = ((await (await page.request.get(new URL('/api/lab', address).href)).json()) as { stripe: { customers: { id: string; name: string }[] } })
    .stripe.customers.find((c) => c.name === 'Late Example')!.id;
  await open('Incidents');
  await page.getByRole('link', { name: /^Login expired/ }).click();
  const incident = page.getByRole('article');
  await incident.locator('li code', { hasText: lateId }).waitFor();

  // Put it right: the change that was held goes through.
  await open('Connections');
  await press('Reconnect HubSpot');
  await hubspot.getByText('Connected', { exact: true }).waitFor();
  await open('Break it');
  await see('Expired login: off');
  await customer('Late Example').getByText('In sync').waitFor();

  // The incident says what happened, and can be replayed.
  await open('Incidents');
  await page.getByRole('link', { name: /^Login expired/ }).click();
  // The state mark, not the word: an open incident has a row labelled "Resolved" too, with the value "Not yet".
  await incident.locator('.mark', { hasText: /^Resolved$/ }).waitFor();
  await incident.getByText("The customer's setup (HubSpot)").waitFor();
  await incident.locator('li code', { hasText: lateId }).waitFor();
  const listed = Number(/\((\d+)\)/.exec(await incident.locator('h3', { hasText: /^Affected records \(\d+\)$/ }).innerText())![1]);
  const records = (n: number) => `${n} record${n === 1 ? '' : 's'}`;
  // What a replay does cannot be read on the page (the record is in sync already), but HubSpot hears from it:
  // the Connections card's "last event" is that call, and it moves only if the replay queued something.
  const lastHubspotCall = async () => {
    const cards = await (await page.request.get(new URL('/api/connections', address).href)).json() as { provider: string; lastEventAt: string | null }[];
    return cards.find((c) => c.provider === 'hubspot')?.lastEventAt;
  };
  const before = await lastHubspotCall();
  await press('Replay affected records');
  await incident.getByText(`Replayed: ${records(listed)} queued again.`).waitFor();
  await expect.poll(lastHubspotCall, { timeout: left(), message: 'the replay queued nothing: HubSpot was not called again' }).not.toBe(before);
  await open('Break it');
  await see(new RegExp(`Incident replayed: ${records(listed)} queued again`));
  await customer('Late Example').getByText('In sync').waitFor();

  expect(broken).toEqual([]);
});

// A refused change says why, and the message stays until the next change works or it is closed. The refusals on the
// pages other than Break it are made by the browser's own routing, because a fresh sandbox cannot be made to refuse them.
test('a refused change keeps its message, and a page that cannot load shows its message only until it can', { timeout: 60_000 }, async () => {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  page.setDefaultTimeout(15_000);
  page.on('console', (m) => m.type() === 'error' && console.error('console:', m.text()));
  page.on('pageerror', (e) => console.error('pageerror:', e.message));
  onTestFailed(async () => console.error('the page when it stopped:', page.url(), await page.locator('body').innerText().catch(String)));
  const alerts = page.getByRole('alert');
  const refuse = (url: string, status = 409) => page.route(url, (r) => r.request().method() === 'GET' ? r.fallback() : r.fulfill({ status, json: { error: 'Refused for the test.' } }));
  const open = (name: string) => page.getByRole('navigation').getByRole('link', { name, exact: true }).click();
  const incident = { id: 'inc_0001', cause: 'AUTH_EXPIRED', side: 'customer_config', provider: 'hubspot', state: 'open', detectedAt: new Date().toISOString(), resolvedAt: null, summary: 'Test incident.', fix: 'None.', affected: ['cus_1'], about: {}, actions: [] };
  const gate = (id: string, status: string) => ({ id, status, evidence: 'Test.', details: [], checkedAt: null });
  const ids = ['credentials', 'permissions', 'required_fields', 'mapping', 'dry_run', 'test_run', 'sign_off', 'live'];
  // Both refused changes and fetches that fail are made to wait longer than the slowest page reloads (2 seconds).
  const quiet = () => page.waitForTimeout(4_500);

  // 1. Break it: the message names the largest amount, and it and the typed amount are still there ten seconds later.
  await page.goto(`${address}#/break-it`);
  const amount = page.getByLabel('Amount in EUR');
  await amount.fill('1234567890');
  // A screen reader is told when the message is added to the page: that must happen once, not at every reload.
  await page.evaluate(`
    window.told = 0;
    new MutationObserver((list) => list.forEach((m) => m.addedNodes.forEach((n) => {
      if (n instanceof Element && (n.matches('[role=alert]') || n.querySelector('[role=alert]'))) window.told++;
    }))).observe(document.body, { childList: true, subtree: true });
  `);
  // The button at the top edge of the screen, so the message above the forms is out of sight until it is brought in.
  const take = page.getByRole('button', { name: 'Take payment', exact: true });
  await take.evaluate((b) => b.scrollIntoView({ block: 'start' }));
  await take.click();
  await alerts.getByText('1000000.00 EUR').waitFor();
  // 4. On the screen without scrolling by hand.
  const box = (await alerts.first().boundingBox())!;
  expect(box.y).toBeGreaterThanOrEqual(0);
  expect(box.y + box.height).toBeLessThanOrEqual(844);
  await page.waitForTimeout(10_000);
  await alerts.getByText('1000000.00 EUR').waitFor();
  expect(await amount.inputValue()).toBe('1234567890');
  expect(await page.evaluate('window.told')).toBe(1);
  // 2. It goes when the next change works...
  await amount.fill('49');
  await page.getByRole('button', { name: 'Take payment', exact: true }).click();
  await alerts.first().waitFor({ state: 'detached' });
  // ... and when it is closed.
  await amount.fill('1234567890');
  await page.getByRole('button', { name: 'Take payment', exact: true }).click();
  await alerts.getByText('1000000.00 EUR').waitFor();
  await page.getByRole('button', { name: 'Close the message' }).click();
  await alerts.first().waitFor({ state: 'detached' });

  // 2. The same on the other pages.
  await page.route('**/api/incidents', (r) => r.fulfill({ json: [incident] }));
  await page.route('**/api/golive', (r) => r.fulfill({ json: ids.map((id, i) => gate(id, i < 6 ? 'passed' : 'waiting')) }));
  await refuse('**/api/connections/*/reconnect');
  await refuse('**/api/golive/*/check');
  await refuse('**/api/incidents/*/replay');
  for (const [name, button] of [['Connections', 'Reconnect HubSpot'], ['Incidents', 'Replay affected records']] as const) {
    await open(name);
    await page.getByRole('button', { name: button, exact: true }).click();
    await alerts.getByText('Refused for the test.').waitFor();
    await quiet();
    await alerts.getByText('Refused for the test.').waitFor();
    await page.getByRole('button', { name: 'Close the message' }).click();
    await alerts.first().waitFor({ state: 'detached' });
  }
  await open('Go-live');
  await page.getByLabel('Name of the person signing off').fill('Ada Example');
  await page.getByRole('button', { name: 'Record sign-off', exact: true }).click();
  await alerts.getByText('Refused for the test.').waitFor();
  await quiet();
  await alerts.getByText('Refused for the test.').waitFor();
  await page.unroute('**/api/golive');
  await page.route('**/api/golive', (r) => r.fulfill({ json: ids.map((id, i) => gate(id, i < 3 ? 'passed' : 'waiting')) }));
  await open('Connections');
  await open('Go-live');
  await page.getByRole('button', { name: 'Run this check', exact: true }).first().click();
  await alerts.getByText('Refused for the test.').waitFor();
  await quiet();
  await alerts.getByText('Refused for the test.').waitFor();

  // 3. A page that cannot fetch its data says so, and the message goes by itself when the data comes again.
  await page.unroute('**/api/connections/*/reconnect');
  await page.route('**/api/connections', (r) => r.fulfill({ status: 500, json: { error: 'The server is not answering.' } }));
  await open('Connections');
  await alerts.getByText('The server is not answering.').waitFor();
  await page.unroute('**/api/connections');
  await alerts.getByText('The server is not answering.').waitFor({ state: 'detached', timeout: 5_000 });
});

// The answers to a press, on a slow or lost connection, with the keyboard, and in two tabs. Each part has a visitor of its own.
const visitor = async (viewport = { width: 1280, height: 800 }) => {
  const context = await browser.newContext({ viewport });
  onTestFinished(() => context.close());
  const tab = async (hash: string) => {
    const page = await context.newPage();
    page.setDefaultTimeout(15_000);
    onTestFailed(async () => console.error('the page when it stopped:', page.url(), await page.locator('main').innerText().catch(String)));
    await page.goto(`${address}#/${hash}`);
    await page.getByRole('heading', { level: 1 }).waitFor();
    const button = (name: string) => page.getByRole('button', { name, exact: true });
    return {
      page, button, alerts: page.getByRole('alert'),
      goTo: (name: string) => page.getByRole('navigation').getByRole('link', { name, exact: true }).click(),
      closeByKeyboard: async () => {
        await button('Close the message').focus();
        await page.keyboard.press('Enter');
        await button('Close the message').waitFor({ state: 'detached' });
      },
      focused: () => page.evaluate('document.activeElement.tagName + " " + document.activeElement.textContent') as Promise<string>,
    };
  };
  return { context, tab };
};

test('a late answer to an earlier press leaves the refusal of a later one, and a change pressed after it clears it', { timeout: 60_000 }, async () => {
  const { page, button, alerts } = await (await visitor()).tab('break-it');
  const amount = page.getByLabel('Amount in EUR');
  const hold = async (url: string, answer: object | null) => page.route(url, async (r) => {
    await new Promise((done) => setTimeout(done, 1_500));
    await (answer ? r.fulfill({ status: 409, json: answer }) : r.continue());
  });
  await hold('**/api/lab/faults/duplicate_webhook', null);
  await button('Duplicate webhook: off').click();
  await amount.fill('1234567890');
  await button('Take payment').click();
  await alerts.getByText('1000000.00 EUR').waitFor();
  await button('Duplicate webhook: on').waitFor(); // the held answer has come
  await page.waitForTimeout(1_000);
  expect(await alerts.count()).toBe(1);
  // A late refusal is an answer too: it joins the later one and does not take its place.
  await hold('**/api/lab/faults/rate_limit', { error: 'Refused late.' });
  await button('Rate limit: off').click();
  await button('Take payment').click();
  await alerts.getByText('Refused late.').waitFor();
  expect(await alerts.allInnerTexts()).toEqual([expect.stringContaining('1000000.00 EUR'), expect.stringContaining('Refused late.')]);
  await amount.fill('49');
  await button('Take payment').click();
  await alerts.first().waitFor({ state: 'detached' });
  expect(await alerts.count()).toBe(0);
});

const AWAY = 'Problem: The demo cannot be reached just now. It may be being updated. Try again in a few minutes.';

test('a change pressed without a connection says that no answer came, and no page says "Failed to fetch"', { timeout: 60_000 }, async () => {
  const { context, tab } = await visitor();
  const { page, button, alerts, goTo } = await tab('break-it');
  for (const [name, press] of [['Break it', 'Add customer'], ['Connections', 'Reconnect HubSpot'], ['Go-live', 'Run this check'], ['Incidents', null], ['Score', null]] as const) {
    await goTo(name);
    if (press) await button(press).waitFor();
    await context.setOffline(true);
    if (press) {
      await button(press).click();
      await alerts.getByText(/^No answer came .* may not have been made.* before you try again\.$/).waitFor();
    } else {
      await goTo('Break it');
      await goTo(name);
    }
    await alerts.getByText(AWAY).waitFor();
    expect(await page.locator('body').innerText()).not.toContain('Failed to fetch');
    // Back again: the page shows how things are by itself, on the pages that load only once too.
    await context.setOffline(false);
    await alerts.getByText(/^Problem:/).waitFor({ state: 'detached' });
    expect(await alerts.count()).toBe(press ? 1 : 0);
  }
});

test('closing a refusal with the keyboard goes back to the button, or to the heading when that is gone', { timeout: 60_000 }, async () => {
  const { page, button, alerts, goTo, closeByKeyboard, focused } = await (await visitor()).tab('break-it');
  const incident = (id: string) => ({ id, cause: 'AUTH_EXPIRED', side: 'customer_config', provider: 'hubspot', state: 'open', detectedAt: new Date().toISOString(), resolvedAt: null, summary: 'Test incident.', fix: 'None.', affected: ['cus_1'], about: {}, actions: [] });
  let incidents = [incident('inc_1')];
  await page.route('**/api/incidents', (r) => r.fulfill({ json: incidents }));
  await page.route(/\/(reconnect|check|replay|rate_limit)$/, (r) => r.fulfill({ status: 409, json: { error: 'Refused for the test.' } }));
  const refused = async (name: string) => {
    await button(name).focus();
    await page.keyboard.press('Enter');
    await alerts.getByText('Refused for the test.').waitFor();
  };
  for (const [name, press] of [['Break it', 'Rate limit: off'], ['Connections', 'Reconnect HubSpot'], ['Go-live', 'Run this check'], ['Incidents', 'Replay affected records']] as const) {
    await goTo(name);
    await refused(press);
    await closeByKeyboard();
    expect(await focused(), name).toBe(`BUTTON ${press}`);
  }
  // A form sent from one of its fields: the button is the one that sends it.
  await goTo('Break it');
  await page.getByLabel('Amount in EUR').fill('1234567890');
  await page.getByLabel('Amount in EUR').press('Enter');
  await alerts.getByText('1000000.00 EUR').waitFor();
  await closeByKeyboard();
  expect(await focused()).toBe('BUTTON Take payment');

  // A new incident leaves the details that are open, so their button is still there.
  await goTo('Incidents');
  await refused('Replay affected records');
  incidents = [incident('inc_2'), ...incidents];
  await page.getByText(/^inc_2/).waitFor();
  await closeByKeyboard();
  expect(await focused()).toBe('BUTTON Replay affected records');
  // The button is gone: with another incident open the same place holds the button of that one, which is not the one that was pressed.
  await refused('Replay affected records');
  await page.getByRole('link', { name: /inc_2/ }).click();
  await page.locator('#replay-inc_2').waitFor();
  await closeByKeyboard();
  expect(await focused()).toBe('H1 Incidents');
  await goTo('Connections');
  await refused('Reconnect HubSpot');
  await page.route('**/api/connections', (r) => r.fulfill({ json: [] }));
  await button('Reconnect HubSpot').waitFor({ state: 'detached' });
  await closeByKeyboard();
  expect(await focused()).toBe('H1 Connections');
});

test('Go live refused because a check was run again in another tab: the refusal stays and the checklist shows what is undone', { timeout: 60_000 }, async () => {
  const { tab } = await visitor();
  const { page, button, alerts, closeByKeyboard, focused } = await tab('go-live');
  await button('Run the remaining checks').click();
  await page.getByLabel('Name of the person signing off').fill('Ada Example');
  await button('Record sign-off').click();
  await button('Go live').waitFor();
  const passed = page.locator('main').getByText('Passed', { exact: true });
  expect(await passed.count()).toBe(7);
  const b = await tab('go-live');
  expect((await b.page.request.post(new URL('/api/golive/mapping/check', address).href, { data: {} })).status()).toBe(200);

  await button('Go live').click();
  await alerts.getByText('An earlier check has not passed yet.').waitFor();
  await button('Run the remaining checks').waitFor();
  expect(await passed.count()).toBe(4);
  await page.waitForTimeout(1_000);
  await alerts.getByText('An earlier check has not passed yet.').waitFor();
  await closeByKeyboard();
  expect(await focused()).toBe('H1 Go-live checklist'); // the button "Go live" is gone
});

test('Reconnect says which account and when, and it stays, before go-live and while HubSpot is down too', { timeout: 60_000 }, async () => {
  const { page, button, goTo } = await (await visitor()).tab('connections');
  const said = (name: string) => page.getByRole('article').filter({ has: page.getByRole('heading', { name }) }).getByRole('status');
  for (const name of ['Stripe', 'HubSpot']) {
    await button(`Reconnect ${name}`).click();
    await said(name).getByText(new RegExp(`^${name} was reconnected at .*\\d+:\\d\\d:\\d\\d.*\\.$`)).waitFor();
  }
  const before = [await said('Stripe').innerText(), await said('HubSpot').innerText()];
  await page.waitForTimeout(10_000);
  expect([await said('Stripe').innerText(), await said('HubSpot').innerText()]).toEqual(before);

  await goTo('Break it');
  await button('HubSpot down: off').click();
  await button('HubSpot down: on').waitFor();
  await goTo('Connections');
  await button('Reconnect HubSpot').click();
  await said('HubSpot').getByText(/still not answering/).waitFor();
  expect(await said('HubSpot').innerText()).not.toBe(before[1]);
  expect(await said('Stripe').innerText()).toBe(before[0]);
});

test('names what waits as it was typed, and the documents and the score fit a phone', { timeout: 60_000 }, async () => {
  const { page, button, goTo } = await (await visitor()).tab('go-live');
  await button('Run the remaining checks').click();
  await page.getByLabel('Name of the person signing off').fill('Ada Example');
  await button('Record sign-off').click();
  await button('Go live').click();
  await page.locator('main').getByText('Passed', { exact: true }).nth(7).waitFor();
  await goTo('Break it');
  await button('HubSpot down: off').click();
  await button('HubSpot down: on').waitFor();
  await page.getByRole('textbox', { name: 'Name', exact: true }).fill('<b>x</b>');
  await button('Add customer').click();
  await page.getByRole('row').filter({ hasText: '<b>x</b>' }).waitFor();
  const long = 'N'.repeat(180);
  await page.getByRole('textbox', { name: 'Name', exact: true }).fill(long);
  await button('Add customer').click();
  await page.getByRole('row').filter({ hasText: long }).waitFor();
  const picker = page.locator('form').filter({ hasText: 'Take a payment' }).getByLabel('Customer');
  for (const [name, amount] of [['Ilse Brandvold', '49'], ['<b>x</b>', '50'], [long, '51']] as const) {
    await picker.selectOption({ label: name });
    await page.getByLabel('Amount in EUR').fill(amount);
    await button('Take payment').click();
    await page.getByRole('row').filter({ hasText: `${amount}.00 EUR` }).filter({ hasText: name }).first().waitFor();
  }
  await goTo('Incidents');
  await page.getByRole('link', { name: /^Provider outage/ }).click({ timeout: 30_000 });
  const lines = page.getByRole('article').locator('li');
  for (const line of [/^cus_\w+ <b>x<\/b>$/, /^pi_\w+ 49\.00 EUR from Ilse Brandvold$/, /^pi_\w+ 50\.00 EUR from <b>x<\/b>$/, /^pi_\w+ 51\.00 EUR from N{180}$/]) await lines.filter({ hasText: line }).waitFor({ timeout: 30_000 });

  const run = { id: 'run_1', startedAt: '2026-12-26T23:01:32.000Z', seed: 882279200, status: 'failed', faultsInjected: 500, recordsLost: 1, recordsDuplicated: 2, causesCorrect: 499, causesTotal: 500, note: `World 882279200: ${'W'.repeat(120)}` };
  await page.route('**/api/score/runs', (r) => r.fulfill({ json: [run, { ...run, id: 'run_2', status: 'passed', note: null }] }));
  /** How far the page, or anything in it that scrolls by itself, goes sideways. */
  const sideways = () => page.evaluate(`Math.max(...[...document.querySelectorAll('*')].filter((e) => e === document.documentElement || getComputedStyle(e).overflowX !== 'visible').map((e) => e.scrollWidth - e.clientWidth))`);
  for (const width of [390, 1280]) {
    await page.setViewportSize({ width, height: 844 });
    expect(await sideways(), `incident at ${width}`).toBe(0);
    for (const name of ['mapping', 'test-report', 'runbook']) {
      await page.goto(new URL(`/api/golive/documents/${name}`, address).href);
      if (name === 'runbook') await page.getByText(/^Open incident since .*Provider outage/).waitFor();
      expect(await sideways(), `${name} at ${width}`).toBe(0);
      // Every column keeps its name: over the table, or in each cell where the table is taken apart.
      expect(await page.locator('thead').first().isVisible()).toBe(width === 1280);
      expect(await page.evaluate(`getComputedStyle(document.querySelector('td:last-child'), '::before').content`)).toBe(
        width === 1280 ? 'none' : { mapping: '"What happens to the value"', 'test-report': '"When"', runbook: '"What to do"' }[name]);
    }
    await page.goto(`${address}#/score`);
    await page.locator('.runs tbody tr').nth(1).waitFor();
    expect(await sideways(), `score at ${width}`).toBe(0);
    expect(await page.locator('.runs thead').isVisible()).toBe(width === 1280);
    const labels = await page.locator('.runs tbody tr').first().locator('td').evaluateAll((all) => (all as unknown[]).map((td) => (globalThis as any).getComputedStyle(td, '::before').content.replaceAll('"', '')));
    if (width === 390) expect(labels.map((l: string) => l.replace(/ ?:? *$/, ''))).toEqual(['Result', 'Faults injected', 'Records lost', 'Records duplicated', 'Causes identified', 'Note']);
    await page.goto(`${address}#/incidents`);
    await page.getByRole('article').waitFor();
  }

  // A name that turns the direction of writing (U+202E) turns nothing but itself, also when it first closes the space it
  // is kept in (U+2069). Put into the page here, because the database of a Windows PC cannot store these characters.
  const runbook = await (await page.request.get(new URL('/api/golive/documents/runbook', address).href)).text();
  for (const name of ['\u202eevil rtl', '\u2069\u202eevil rtl']) {
    await page.setContent(runbook.replaceAll('&#60;b&#62;x&#60;/b&#62;', name));
    const backwards = await page.locator('li').filter({ hasText: /^Open incident since .*Provider outage/ }).evaluate((li: any) => {
      const { document, NodeFilter } = globalThis as any;
      const walk = document.createTreeWalker(li, NodeFilter.SHOW_TEXT);
      const found: string[] = [];
      let codes = 0;
      for (let node; (node = walk.nextNode());) for (const m of node.data.matchAll(/(pi|cus)_\w+|EUR/g)) {
        const left = (i: number) => { const r = document.createRange(); r.setStart(node, i); r.setEnd(node, i + 1); return r.getBoundingClientRect().left; };
        codes++;
        if (left(m.index) >= left(m.index + 1)) found.push(m[0]);
      }
      return codes < 6 ? ['too few records to tell'] : found;
    });
    expect(backwards, JSON.stringify(name)).toEqual([]);
  }
});

// ---------- what was just changed stays in view ----------

/** Whether the top and the bottom of an element can be seen: inside the window, and not under or outside anything that scrolls. */
const inView = (it: Locator): Promise<boolean> => it.evaluate((e: any) => {
  const box = e.getBoundingClientRect();
  return [box.top + 3, box.bottom - 3].every((y) => e.contains((globalThis as any).document.elementFromPoint(box.left + box.width / 2, y)));
});
/** What is expected may take a moment on a busy PC. */
const soon = { timeout: 10_000 };
const LONG = 'N'.repeat(180);
/** How far the page, or anything in it that scrolls by itself, goes sideways. */
const SIDEWAYS = `Math.max(...[...document.querySelectorAll('*')].filter((e) => e === document.documentElement || getComputedStyle(e).overflowX !== 'visible').map((e) => e.scrollWidth - e.clientWidth))`;

/** A visitor who is live, on Break it, with this many customers and payments in all, everything in sync. */
async function live(viewport: { width: number; height: number }, customers: number, payments: number) {
  const tab = await (await visitor(viewport)).tab('break-it');
  const { page } = tab;
  await tab.button('Add customer').waitFor(); // the heading is there before the demo is
  const send = async (url: string, data: object = {}) => {
    for (;;) {
      const res = await page.request.post(new URL(url, address).href, { data });
      if (res.ok()) return res.json();
      expect(res.status(), url).toBe(429); // too many changes in ten seconds
      await page.waitForTimeout(1_000);
    }
  };
  for (const gate of Object.keys(GATE_TITLES)) await send(`/api/golive/${gate}/check`, { signedOffBy: 'Ada Example' });
  const { stripe } = await (await page.request.get(new URL('/api/lab', address).href)).json();
  for (let n = stripe.customers.length; n < customers; n++) await send('/api/lab/customers', { name: `Extra Number${n}`, email: `extra.${n}@example.test` });
  for (let n = stripe.payments.length; n < payments; n++) await send('/api/lab/payments', { customerId: stripe.customers[0].id, amount: 1_000 + n });
  await page.waitForTimeout(10_000); // so the presses below are not among too many changes
  const rows = page.locator('.sync tr:has(td)');
  await expect.poll(() => rows.count(), { timeout: 10_000 }).toBe(customers + payments);
  const settled = () => page.locator('.sync').getByText('Pending', { exact: true }).first().waitFor({ state: 'detached', timeout: 30_000 });
  await settled();
  /** Each row's code and how far down it is. */
  const places = () => rows.evaluateAll((all) => (all as any[]).map((tr) => `${tr.querySelector('code').textContent} ${tr.offsetTop}`));
  /** Switches "HubSpot down" off: what was held arrives, and every row stays where it is. */
  const arrive = async () => {
    const before = await places();
    await tab.button('HubSpot down: on').click();
    await tab.button('HubSpot down: off').waitFor();
    const seen: string[][] = [];
    const watching = setInterval(() => void places().then((p) => seen.push(p), () => {}), 100);
    onTestFinished(() => clearInterval(watching));
    await settled();
    clearInterval(watching);
    expect(seen.length).toBeGreaterThan(5);
    for (const now of [...seen, await places()]) expect(now).toEqual(before);
    return before;
  };
  return { ...tab, send, places, arrive, rows, settled, newest: page.locator('.feed li').first(), picker: (form: string) => page.locator('form').filter({ hasText: form }).getByLabel('Customer') };
}

test('with 20 customers and 20 payments, the record just changed is on the screen with the button, and no row moves by itself', { timeout: 120_000 }, async () => {
  const { page, button, rows, places, arrive, newest, picker, focused } = await live({ width: 1280, height: 800 }, 20, 20);
  const top = rows.first();
  const together = async (name: string, what: string) => {
    await top.getByText(what, { exact: true }).first().waitFor();
    await expect.poll(async () => [await inView(top), await inView(button(name)), await focused()], { ...soon, message: name }).toEqual([true, true, `BUTTON ${name}`]);
  };

  await button('HubSpot down: off').click();
  await button('HubSpot down: on').waitFor();
  await picker('Take a payment').selectOption({ index: 14 });
  await page.getByLabel('Amount in EUR').fill('51');
  await button('Take payment').click();
  await together('Take payment', '51.00 EUR');
  await top.getByText('No deal yet').waitFor();
  const payment = await top.locator('code').first().innerText();

  // The button at the lower edge of the screen: the row is brought in, and the button stays.
  await picker('Edit a customer').selectOption({ index: 16 });
  await button('Save edit').evaluate((b: any) => { b.ownerDocument.documentElement.style.paddingTop = '600px'; b.scrollIntoView({ block: 'end' }); });
  await button('Save edit').click();
  await together('Save edit', 'Renamed Customer');
  await page.evaluate(`document.documentElement.style.paddingTop = ''; scrollTo(0, 0)`);
  await page.getByRole('textbox', { name: 'Name', exact: true }).fill(LONG);
  await button('Add customer').click();
  await together('Add customer', LONG);
  expect(await rows.count()).toBe(42);

  // Slipway writes the outage's lines on a slower beat of its own. The last one is waited for before the next payment, or it
  // now and then comes after that payment's line and takes its place at the top.
  const outage = (line: string) => page.locator('.feed li').getByText(`${line}: Provider outage.`).waitFor({ timeout: 30_000 });
  await outage('Slipway noticed'); // while it lasts: over sooner, it may never be noticed
  const before = await arrive();
  expect(before[2]).toContain(payment);
  await rows.nth(2).locator('code', { hasText: /^deal / }).waitFor();
  expect(await focused()).toMatch(/^BUTTON HubSpot down/);

  // It is still there after a look at another page.
  await page.goto(`${address}#/score`);
  await page.goto(`${address}#/break-it`);
  await rows.first().waitFor();
  expect(await places()).toEqual(before);

  // Without a fault too, and with the longest name.
  await outage('Resolved');
  await picker('Take a payment').selectOption({ label: LONG });
  await page.getByLabel('Amount in EUR').fill('52');
  await button('Take payment').click();
  await together('Take payment', `from ${LONG}`);
  await top.locator('code', { hasText: /^deal / }).waitFor();
  await together('Take payment', `from ${LONG}`);
  const code = await top.locator('code').first().innerText();
  await newest.getByText(new RegExp(`HubSpot: deal Order \\d+ \\(\\d+\\) is up to date with Stripe payment of 52\\.00 EUR \\(${code}\\) from ${LONG} \\(cus_\\w+\\)\\.$`)).waitFor();
  for (const width of [390, 1280]) {
    await page.setViewportSize({ width, height: 844 });
    expect(await page.evaluate(SIDEWAYS), `Break it at ${width}`).toBe(0);
  }
  // Side by side: the records, the faults, Activity.
  const left = async (it: Locator) => (await it.boundingBox())!.x;
  const columns = [await left(page.locator('.sync')), await left(page.getByRole('heading', { name: 'Faults' })), await left(page.getByRole('heading', { name: 'Activity' }))];
  expect(columns).toEqual([...new Set(columns)].sort((a, b) => a - b));
});

test('no row moves when its copy in HubSpot gets longer or shorter by itself', { timeout: 180_000 }, async () => {
  for (const viewport of [{ width: 1280, height: 800 }, { width: 390, height: 844 }]) {
    const { page, button, rows, send, settled, arrive } = await live(viewport, 12, 9);
    const row = (name: string) => rows.filter({ has: page.locator('td:first-child strong').getByText(name, { exact: true }) });
    const { changed: [id] } = await send('/api/lab/customers', { name: `Anna ${LONG}`, email: 'anna@example.test' });
    await row(`Anna ${LONG}`).getByText('In sync').waitFor(soon);
    await settled();
    await button('HubSpot down: off').click();
    await button('HubSpot down: on').waitFor();
    // Longer: whoever of these two comes second shares the contact of the first, and its row says so.
    await send('/api/lab/customers', { name: 'Bert Twin', email: 'twin@example.test' });
    await send('/api/lab/customers', { name: 'Maximiliana Featherstonehaugh-Cholmondeley', email: 'twin@example.test' });
    // Shorter: the old name goes. Until then it can be read, and the row says that it waits.
    expect((await page.request.patch(new URL(`/api/lab/customers/${id}`, address).href, { data: { name: 'Anna Short' } })).ok()).toBe(true);
    const old = row('Anna Short').getByText(LONG);
    await old.waitFor();
    await row('Anna Short').scrollIntoViewIfNeeded();
    expect(await inView(row('Anna Short').getByText('Pending', { exact: true }))).toBe(true);
    await arrive();
    expect(await old.count()).toBe(0);
    await rows.getByText(/ was not copied\.$/).waitFor();
    // Nothing that arrived is cut off.
    expect(await rows.locator('td:last-child, td:last-child > *').evaluateAll((all) => (all as any[]).filter((e) => e.scrollHeight > e.clientHeight).map((e) => e.innerText))).toEqual([]);
  }
});

test('on a phone the newest line of Activity is on the screen after a payment and after a fault is switched on', { timeout: 120_000 }, async () => {
  const { page, button, settled, newest, picker, focused } = await live({ width: 390, height: 844 }, 12, 9);
  await page.getByRole('textbox', { name: 'Name', exact: true }).fill(LONG);
  await button('Add customer').click();
  await newest.getByText(LONG).waitFor();
  expect(await inView(newest)).toBe(true);
  // Also when the visitor was reading older lines.
  const feed = page.locator('.feed');
  await feed.evaluate((e: any) => { e.scrollTop = 200; });
  await button('Take payment').click();
  await newest.getByText(/49\.00 EUR .* from Ilse Brandvold/).waitFor();
  await expect.poll(() => inView(newest), soon).toBe(true);
  expect(await focused()).toBe('BUTTON Take payment');
  await picker('Take a payment').selectOption({ label: LONG });
  await button('Take payment').click();
  await newest.getByText(new RegExp(`49\\.00 EUR .* from ${LONG}`)).waitFor();
  await expect.poll(() => inView(newest), soon).toBe(true);
  await settled(); // the lines about what arrives have come
  // Every fault, the last one too, with nothing over its button when the keyboard gets there.
  const faults = page.locator('.faults button');
  for (const n of [0, await faults.count() - 1]) {
    await faults.nth(n).focus();
    expect(await inView(faults.nth(n))).toBe(true);
    await page.keyboard.press('Enter');
    await newest.getByText(/Fault switched on: /).waitFor();
    expect(await inView(newest)).toBe(true);
    await faults.nth(n).click();
    await newest.getByText(/Fault switched off: /).waitFor();
  }
  expect(await page.evaluate(SIDEWAYS)).toBe(0);
});

test('an incident opens where it can be seen, leads back to the list, and stays when a new one arrives', { timeout: 60_000 }, async () => {
  const { page, button, focused, goTo } = await (await visitor({ width: 390, height: 844 })).tab('break-it');
  const incident = (n: number) => ({
    id: `inc_${n}`, cause: 'AUTH_EXPIRED', side: 'customer_config', provider: 'hubspot', state: 'open', detectedAt: new Date().toISOString(), resolvedAt: null,
    summary: `Summary ${n} ${LONG}`, fix: 'None.', affected: [`cus_${n}`], about: { [`cus_${n}`]: LONG }, actions: [LONG],
  });
  let incidents = [8, 7, 6, 5, 4, 3, 2, 1].map(incident);
  await page.route('**/api/incidents', (r) => r.fulfill({ json: incidents }));
  const link = (n: number) => page.getByRole('link', { name: new RegExp(`inc_${n}`) });
  const heading = page.getByRole('article').getByRole('heading', { level: 2 });
  const state = page.getByRole('article').locator('.mark');
  const opened = async (n: number) => {
    await heading.getByText(`Summary ${n} `).waitFor();
    await expect.poll(async () => [await inView(heading), await inView(state)], soon).toEqual([true, true]);
    expect(await focused()).toMatch(new RegExp(`^H2 Summary ${n} `));
  };

  await goTo('Incidents');
  await link(6).click();
  await opened(6);
  expect(await page.evaluate(SIDEWAYS)).toBe(0);
  await button('Back to the list').click();
  await expect.poll(() => inView(link(6)), soon).toBe(true);
  expect(await focused()).toMatch(/^A .*inc_6/);
  // The same one again, and another with the keyboard alone.
  await page.keyboard.press('Enter');
  await opened(6);
  await button('Back to the list').click();
  await page.keyboard.press('Tab');
  await page.keyboard.press('Enter');
  await opened(5);

  // A new one arrives: the details stay, on the screen too.
  incidents = [incident(9), ...incidents];
  await link(9).waitFor();
  await opened(5);
  // The same when none was opened, and next to the list on a wide screen.
  await page.setViewportSize({ width: 1280, height: 800 });
  await goTo('Break it');
  await goTo('Incidents');
  await heading.getByText('Summary 9 ').waitFor();
  incidents = [incident(10), ...incidents];
  await link(10).waitFor();
  await heading.getByText('Summary 9 ').waitFor();
  await page.locator('#replay-inc_9').waitFor();
  expect(await page.locator('.list li').count()).toBe(10);
  await link(7).click();
  await opened(7);
  expect((await page.getByRole('article').boundingBox())!.x).toBeGreaterThan((await link(7).boundingBox())!.x + (await link(7).boundingBox())!.width);
  expect(await button('Back to the list').isVisible()).toBe(false);
  expect(await page.evaluate(SIDEWAYS)).toBe(0);
});

test('a slow answer from before a change does not take the changed record off the page again', { timeout: 60_000 }, async () => {
  const { page, button } = await (await visitor()).tab('break-it');
  const first = page.locator('.sync tr:has(td)').first();
  let old = 0;
  await page.route('**/api/lab', async (r) => {
    if (old++) return r.fallback();
    const response = await r.fetch();
    await new Promise((done) => setTimeout(done, 3_000));
    await r.fulfill({ response });
    old = 100;
  });
  await expect.poll(() => old, soon).toBeGreaterThan(1); // the slow one has its answer on the way
  await page.waitForTimeout(500);
  await page.getByLabel('Amount in EUR').fill('51');
  await button('Take payment').click();
  await first.getByText('51.00 EUR', { exact: true }).waitFor();
  while (old < 100) {
    expect(await first.innerText()).toContain('51.00 EUR');
    await page.waitForTimeout(20);
  }
  for (let n = 0; n < 20; n++) {
    expect(await first.innerText()).toContain('51.00 EUR');
    await page.waitForTimeout(20);
  }
});

// ---------- an incident leads to the place where it is put right ----------

test('on a phone: a wrong signature is waited for, then its incident leads to the button that ends it, and the card names it meanwhile', { timeout: 150_000 }, async () => {
  const { page, button, goTo } = await live({ width: 390, height: 844 }, 11, 8);
  const fits = async () => expect(await page.evaluate(SIDEWAYS)).toBe(0);
  await button('Bad signature: off').click();
  await page.locator('.feed').getByText(/Fault switched on: Bad signature\. Slipway notices after about half a minute\./).waitFor();
  await button('Take payment').click();
  await goTo('Incidents');
  const none = page.getByText('No incidents so far. Some causes take up to a minute to be noticed.');
  await none.waitFor({ timeout: 5_000 });
  expect(await inView(none)).toBe(true);
  await fits();
  const incident = page.getByRole('article');
  await incident.getByRole('heading', { name: /signature did not match/ }).waitFor({ timeout: 60_000 });
  expect(await none.count()).toBe(0);
  expect(await incident.getByText('Part of the demo').count()).toBe(0);
  await fits();
  await incident.getByRole('link', { name: 'Connections page' }).click();
  const card = page.getByRole('article').filter({ has: page.getByRole('heading', { name: 'Stripe' }) });
  await card.getByText('Connected, with a problem', { exact: true }).waitFor();
  await fits();
  await card.getByRole('link', { name: 'Webhook signature does not match' }).click();
  await incident.getByRole('link', { name: 'Connections page' }).click();
  await button('Reconnect Stripe').click();
  await card.getByText('Connected', { exact: true }).waitFor({ timeout: 60_000 });
  expect(await card.getByRole('link').count()).toBe(0);
});

test('a fault in the simulated HubSpot: the card says what a check found, and the incident says which fault stays on and where to switch it off', { timeout: 120_000 }, async () => {
  const early = await (await visitor()).tab('break-it');
  await early.button('Rate limit: off').click();
  await early.button('Rate limit: on').waitFor();
  await early.goTo('Go-live');
  await early.button('Run this check').click();
  await early.page.getByText(/HubSpot is turning calls away/).waitFor({ timeout: 30_000 });
  await early.goTo('Connections');
  await early.page.getByRole('article').getByText('Too many calls', { exact: true }).waitFor();

  const { page, button, goTo } = await live({ width: 390, height: 844 }, 11, 8);
  const incident = page.getByRole('article');
  for (const [fault, title] of [['Field removed', 'A mapped field was removed or changed'], ['HubSpot down', 'Provider outage'], ['Rate limit', 'Rate limit reached']] as const) {
    await button(`${fault}: off`).click();
    await button(`${fault}: on`).waitFor();
    await button('Take payment').click();
    await goTo('Incidents');
    await page.getByRole('link', { name: title }).click({ timeout: 30_000 });
    await incident.locator('dd', { hasText: title }).waitFor();
    const says = incident.locator('.note');
    expect(await says.innerText()).toMatch(new RegExp(`^Part of the demo: .* until you switch off "${fault}" on Break it\\.$`));
    expect(await page.evaluate(SIDEWAYS)).toBe(0);
    await says.getByRole('link', { name: 'Break it' }).click();
    await button(`${fault}: on`).click();
    await button(`${fault}: off`).waitFor();
    await goTo('Incidents');
    await incident.waitFor();
    await expect.poll(() => says.count(), soon).toBe(0);
    await goTo('Break it');
    await button('Take payment').waitFor();
  }
});

// ---------- the demo has ended, is waking up, or is away ----------

const ENDED = /^This demo has ended and its customers were deleted\. A new one has started/;
const PAGE_NAMES = ['Connections', 'Go-live', 'Break it', 'Incidents', 'Score'];

test('a demo that has ended: the page says so until the line is closed, and shows the new one', { timeout: 90_000 }, async () => {
  const { context, tab } = await visitor({ width: 390, height: 844 });
  const { page, button, alerts, goTo, closeByKeyboard, focused } = await tab('go-live');
  const passed = page.locator('main').getByText('Passed', { exact: true });
  const line = alerts.getByText(ENDED);
  await button('Run the remaining checks').click();
  await page.getByLabel('Name of the person signing off').fill('Ada Example');
  expect(await passed.count()).toBe(6);
  await page.reload();
  await passed.nth(5).waitFor();
  expect(await alerts.count()).toBe(0); // neither on the first visit nor on a reload

  // The browser has dropped the cookie, and the sign-off is pressed on the old checklist.
  await page.getByLabel('Name of the person signing off').fill('Ada Example');
  await context.clearCookies();
  await button('Record sign-off').click();
  await line.waitFor();
  await button('Run the remaining checks').waitFor();
  expect(await inView(line)).toBe(true);
  expect(await passed.count()).toBe(0);
  expect(await alerts.count()).toBe(1);
  await page.waitForTimeout(3_000);
  await goTo('Score');
  await page.getByRole('heading', { name: 'Score' }).waitFor();
  await line.waitFor();
  await closeByKeyboard();
  expect(await focused()).toBe('H1 Score');

  // The server does not know the cookie any more, as after a restart. Every page finds out by itself, in every tab.
  await goTo('Break it');
  await page.getByRole('textbox', { name: 'Name', exact: true }).fill('Gone Example');
  await button('Add customer').click();
  await page.getByRole('row').filter({ hasText: 'Gone Example' }).waitFor();
  const others = [];
  for (const hash of ['go-live', 'connections', 'incidents', 'score']) others.push(await tab(hash));
  await others[0]!.button('Run this check').waitFor();
  await page.waitForTimeout(1_000);
  const [cookie] = await context.cookies();
  await context.addCookies([{ ...cookie!, value: 'unknown.unknown' }]);
  for (const t of [{ alerts }, ...others]) {
    await t.alerts.getByText(ENDED).waitFor();
    expect(await t.alerts.count()).toBe(1);
  }
  await page.getByRole('row').filter({ hasText: 'Ilse Brandvold' }).first().waitFor();
  expect(await page.getByRole('row').filter({ hasText: 'Gone Example' }).count()).toBe(0);
  await page.reload();
  await page.getByRole('row').filter({ hasText: 'Ilse Brandvold' }).first().waitFor();
  await page.waitForTimeout(1_500);
  expect(await alerts.count()).toBe(0);
});

test('while the server is away every page says so under its heading, in plain words, until it is back', { timeout: 120_000 }, async () => {
  const { context, tab } = await visitor();
  const pages: (Awaited<ReturnType<typeof tab>> & { name: string })[] = [];
  for (const name of PAGE_NAMES) pages.push({ name, ...await tab(name.toLowerCase().replace(' ', '-')) });
  await pages[2]!.button('Add customer').waitFor();
  const answers: Record<string, object> = {
    'a gateway\'s 502': { status: 502, contentType: 'text/html', body: '<h1>502 Bad Gateway</h1>' },
    'our server is stopping': { status: 503, json: { error: 'Service Unavailable', message: 'Service Unavailable', statusCode: 503 } },
    'a gateway\'s 504': { status: 504, json: { error: 'Gateway timeout' } },
    'a loading page': { status: 200, contentType: 'text/html', body: '<h1>Loading</h1>' },
  };
  const says = async (t: (typeof pages)[number], how: string) => {
    await t.alerts.getByText(AWAY, { exact: true }).waitFor();
    const words = await t.page.locator('main').innerText();
    expect(words, `${t.name}, ${how}`).toContain(`${await t.page.getByRole('heading', { level: 1 }).innerText()}\n`);
    expect(await t.alerts.allInnerTexts(), `${t.name}, ${how}`).toEqual([AWAY]);
  };
  for (const [how, answer] of Object.entries(answers)) {
    await context.route('**/api/**', (r) => r.fulfill(answer));
    // An open page, and one that is opened while the server is away.
    for (const t of pages) await says(t, how);
    if (how === 'a loading page') for (const t of pages) {
      await t.page.reload();
      await says(t, `${how}, opened`);
    }
    await context.unroute('**/api/**');
    for (const t of pages) await t.alerts.first().waitFor({ state: 'detached' });
  }
  await pages[2]!.button('Add customer').waitFor();
});

test('an answer that takes long: the page says what it waits for, and after two minutes that none came', { timeout: 60_000 }, async () => {
  const { page, button, alerts } = await (await visitor()).tab('break-it');
  const waking = page.getByText('No answer yet. The demo may be waking up, which takes about a minute.');
  const checking = page.getByText('This check is still running.');
  const held: (() => Promise<void>)[] = [];
  let holding = '';
  await page.route('**/api/**', (r) => (`${r.request().method()} ${new URL(r.request().url()).pathname}` === holding ? void held.push(() => r.continue()) : r.fallback()));
  const release = async () => { holding = ''; await Promise.all(held.splice(0).map((go) => go())); };
  await button('Add customer').waitFor();

  await page.clock.install();
  // A page's own data.
  holding = 'GET /api/lab';
  await expect.poll(() => held.length, soon).toBeGreaterThan(0);
  await page.clock.runFor(4_000);
  expect(await waking.count()).toBe(0);
  await page.clock.runFor(2_000);
  await waking.waitFor();
  expect(held.length).toBeLessThan(3); // or the browser would have no connection left for what is pressed
  await release();
  await waking.waitFor({ state: 'detached' });

  // What was pressed. The line is on the screen, however far down the button is.
  holding = 'POST /api/lab/faults/worker_crash';
  await button('Worker crash: off').click();
  await expect.poll(() => held.length, soon).toBe(1);
  await page.clock.runFor(6_000);
  await waking.waitFor();
  expect(await inView(waking)).toBe(true);
  await page.clock.runFor(110_000);
  expect(await alerts.count()).toBe(0);
  await page.clock.runFor(5_000);
  await alerts.getByText(/^No answer came .* may not have been made/).waitFor();
  await waking.waitFor({ state: 'detached' });
  held.length = 0;
  holding = '';
  await button('Worker crash: off').click();
  await button('Worker crash: on').waitFor();
  await alerts.first().waitFor({ state: 'detached' });

  // A check.
  await page.goto(`${address}#/go-live`);
  holding = 'POST /api/golive/credentials/check';
  for (const answered of [false, true]) {
    await button('Run this check').click();
    await expect.poll(() => held.length, soon).toBe(1);
    await page.clock.runFor(6_000);
    await checking.waitFor();
    expect(await waking.count()).toBe(0);
    expect(await button('Run this check').isDisabled()).toBe(true);
    if (answered) await release();
    else await page.clock.runFor(115_000);
    await checking.waitFor({ state: 'detached' });
    if (answered) break;
    await alerts.getByText(/^No answer came .* may not have been made/).waitFor();
    held.length = 0;
  }
  await page.locator('main').getByText('Passed', { exact: true }).waitFor();
});

test('a page whose tab is not looked at asks for nothing, and is up to date soon after it is looked at again', { timeout: 120_000 }, async () => {
  const { context, tab } = await visitor();
  // A browser without a window has no tab that is not looked at, so the page is told that it is hidden.
  await context.addInitScript(`
    window.look = true;
    Object.defineProperty(Document.prototype, 'hidden', { get: () => !window.look });
    window.turn = (look) => { window.look = look; document.dispatchEvent(new Event('visibilitychange')); };
  `);
  const pages: (Awaited<ReturnType<typeof tab>> & { name: string })[] = [];
  for (const name of PAGE_NAMES) pages.push({ name, ...await tab(name.toLowerCase().replace(' ', '-')) });
  const breakIt = pages[2]!;
  await breakIt.button('Add customer').waitFor();
  await Promise.all(pages.map((t) => t.page.evaluate('turn(false)')));
  await breakIt.page.waitForTimeout(1_000); // what was asked before has its answer
  let asked: string[] = [];
  context.on('request', (r) => { if (r.url().includes('/api/')) asked.push(r.url()); });
  await breakIt.page.waitForTimeout(12_000);
  expect(asked).toEqual([]);
  await context.request.post(new URL('/api/lab/customers', address).href, { data: { name: 'Meanwhile Example', email: 'meanwhile@example.test' } });
  await context.request.post(new URL('/api/golive/credentials/check', address).href, { data: {} });
  await context.request.post(new URL('/api/connections/stripe/reconnect', address).href);
  await Promise.all(pages.map((t) => t.page.evaluate('turn(true)')));
  const inTime = { timeout: 2_000 };
  await Promise.all([
    breakIt.page.getByRole('row').filter({ hasText: 'Meanwhile Example' }).waitFor(inTime),
    pages[1]!.page.locator('main').getByText('Passed', { exact: true }).waitFor(inTime),
    pages[0]!.page.getByText(/^Stripe was reconnected at/).waitFor(inTime),
    expect.poll(() => ['incidents', 'score/runs'].every((path) => asked.some((url) => url.endsWith(path))), inTime).toBe(true),
  ]);
  // One that is opened behind the others loads when it is looked at.
  await context.addInitScript('window.look = false');
  await Promise.all(pages.map((t) => t.page.goto('about:blank')));
  asked = [];
  const behind = await tab('go-live');
  await behind.page.waitForTimeout(3_000);
  expect(asked).toEqual([]);
  await behind.page.evaluate('turn(true)');
  await behind.page.locator('main').getByText('Passed', { exact: true }).waitFor(inTime);
});
