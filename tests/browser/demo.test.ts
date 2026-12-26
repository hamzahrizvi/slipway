// The whole demo, as a visitor walks it: the real server, the built pages, a real browser. Part of `npm test`;
// alone it is `npm run test:browser`. Every step presses what a person would press and waits for what they would
// read, so a missing button or result stops the walk there, and the error names it.
// ponytail: it uses the browser the machine already has (Edge on Windows, Chrome elsewhere, GitHub's runners
// included), so nothing is downloaded. Pin one with `playwright-core install` if a browser update ever breaks this.
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import path from 'node:path';
import { type Browser, chromium } from 'playwright-core';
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

// Last in, first out, and every one runs even if an earlier one throws.
afterAll(async () => { for (const undo of cleanups.reverse()) await Promise.resolve(undo()).catch(() => {}); });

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
