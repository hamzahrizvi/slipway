// The whole demo, as a visitor walks it: the real server, the built pages, a real browser. Part of `npm test`;
// alone it is `npm run test:browser`. Every step presses what a person would press and waits for what they would
// read, so a missing button or result stops the walk there, and the error names it.
// ponytail: it uses the browser the machine already has (Edge on Windows, Chrome elsewhere, GitHub's runners
// included), so nothing is downloaded. Pin one with `playwright-core install` if a browser update ever breaks this.
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { beforeAll, expect, onTestFailed, onTestFinished, test } from 'vitest';
import { GATE_TITLES } from '../../src/core/types.ts';
import { startDb } from '../../src/db/embedded.ts';
import { createTestDb } from '../helpers/db.ts';

const ROOT = path.resolve(import.meta.dirname, '../..');

/** Runs src/main.ts on a database of its own and a free port, and returns its address. */
async function startApp(): Promise<string> {
  // Built every time: pages left over from last week would pass with last week's buttons.
  execFileSync(process.execPath, ['node_modules/vite/bin/vite.js', 'build', '--logLevel', 'warn'],
    { cwd: ROOT, env: { ...process.env, NODE_ENV: 'production', VITE_API: '' }, stdio: 'pipe' });

  const db = await createTestDb();
  onTestFinished(() => db.drop());
  const url = new URL(await startDb());
  url.pathname = `/${db.admin.options.database}`;

  const app = spawn(process.execPath, ['src/main.ts'],
    { cwd: ROOT, env: { PORT: '0', ...process.env, HOST: '127.0.0.1', DATABASE_URL_ADMIN: url.href, DATABASE_URL: undefined } });
  const gone = once(app, 'exit');
  onTestFinished(async () => { app.kill(); await gone; });
  let said = '';
  onTestFailed(() => console.error('errors in the server log:', said.split('\n').filter((line) => line.includes('"level":50'))));
  return new Promise((ready, fail) => {
    const hear = (chunk: Buffer) => {
      said += chunk;
      const address = /^listening on (\S+)/m.exec(said)?.[1];
      if (address) ready(address);
    };
    app.stdout.on('data', hear);
    app.stderr.on('data', hear);
    void gone.then(() => fail(new Error(`the server stopped before it was listening:\n${said}`)));
  });
}

// Making the local database for the first time takes half a minute, once per copy of the code. Not part of the walk.
beforeAll(async () => { await startDb(); });

// The time limit is part of what is promised: the walk, with everything it starts, stays under a minute.
test('a visitor takes the customer live, breaks the connection, puts it right and replays the incident', { timeout: 60_000 }, async () => {
  const address = await startApp();
  const browser = await chromium.launch({ channel: process.platform === 'win32' ? 'msedge' : 'chrome' });
  onTestFinished(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(30_000);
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
  await press('Expired login: off');
  await see('Expired login: on');
  await add('Late Example', 'late@example.test');
  await open('Connections');
  const hubspot = page.getByRole('article').filter({ has: page.getByRole('heading', { name: 'HubSpot' }) });
  await hubspot.getByText('Paused: login refused').waitFor();
  await open('Break it');
  await customer('Late Example').getByText('Pending').waitFor();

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
  const incident = page.getByRole('article');
  // The state mark, not the word: an open incident has a row labelled "Resolved" too, with the value "Not yet".
  await incident.locator('.mark', { hasText: /^Resolved$/ }).waitFor();
  await incident.getByText("The customer's setup (HubSpot)").waitFor();
  await incident.getByText('Affected records (1)').waitFor();
  await press('Replay affected records');
  await incident.getByText('Replayed: 1 record queued again.').waitFor();
  await open('Break it');
  await see(/Incident replayed: 1 record queued again/);
  await customer('Late Example').getByText('In sync').waitFor();

  expect(broken).toEqual([]);
});
