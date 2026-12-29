// What every browser test file has to itself: the real server on a database of its own, and a real browser. The files run
// at the same time (vitest.config.ts) and hold what makes each of them take about as long as the others. The pages they
// show are built once, before the first of them (pages.ts). Part of `npm test`; alone it is `npm run test:browser`.
// ponytail: it uses the browser the machine already has (Edge on Windows, Chrome elsewhere, GitHub's runners
// included), so nothing is downloaded. Pin one with `playwright-core install` if a browser update ever breaks this.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import path from 'node:path';
import { type Browser, chromium, type Locator } from 'playwright-core';
import { afterAll, beforeAll, beforeEach, expect, inject, onTestFailed, onTestFinished } from 'vitest';
import { GATE_TITLES } from '../../src/core/types.ts';
import { startDb } from '../../src/db/embedded.ts';
import { createTestDb, type TestDb } from '../helpers/db.ts';

const ROOT = path.resolve(import.meta.dirname, '../..');

/** Whether the top and the bottom of an element can be seen: inside the window, and not under or outside anything that scrolls.
 *  With `first` it is the first such element inside it, found and looked at in one step: a list's first line, found and then
 *  looked at, may by then have a new one above it. */
export const inView = (it: Locator, first?: string): Promise<boolean> => it.evaluate((outer: any, first) => {
  const e = first ? outer.querySelector(first) : outer;
  const box = e.getBoundingClientRect();
  return [box.top + 3, box.bottom - 3].every((y) => e.contains((globalThis as any).document.elementFromPoint(box.left + box.width / 2, y)));
}, first);
/** What is expected may take a moment on a busy PC. */
export const soon = { timeout: 10_000 };
export const LONG = 'N'.repeat(180);
/** How far the page, or anything in it that scrolls by itself, goes sideways. */
export const SIDEWAYS = `Math.max(...[...document.querySelectorAll('*')].filter((e) => e === document.documentElement || getComputedStyle(e).overflowX !== 'visible').map((e) => e.scrollWidth - e.clientWidth))`;

/** Called once at the top of a test file. Files share a worker's process, so nothing of a demo is kept outside it. */
export function startDemo() {
  let address = '';
  let browser: Browser;
  let admin: TestDb['admin'];
  let said = '';
  let over = false;
  const cleanups: (() => unknown)[] = [];
  /** A start that ran out of time goes on by itself: what it still makes after the clean-up goes at once. */
  const cleanup = (undo: () => unknown) => void (over ? Promise.resolve(undo()).catch(() => {}) : cleanups.push(undo));

  /** Makes a database, runs src/main.ts on it and opens the browser: all before any test's limit counts. */
  beforeAll(async () => {
    const notBuilt = inject('pagesNotBuilt');
    if (notBuilt) throw new Error(notBuilt);
    const db = await createTestDb();
    admin = db.admin;
    cleanup(() => db.drop());
    const url = new URL(await startDb());
    url.pathname = `/${db.admin.options.database}`;

    const app = spawn(process.execPath, ['src/main.ts'],
      { cwd: ROOT, env: { ...process.env, PORT: '0', HOST: '127.0.0.1', DATABASE_URL_ADMIN: url.href, DATABASE_URL: undefined } });
    const gone = once(app, 'exit');
    cleanup(async () => { app.kill(); await gone; });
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
    cleanup(() => browser.close());

    // The first page of a new browser took up to ten seconds longer than the next ones on a busy PC, more than one press may
    // take. So that is waited for here, with a page that asks the server for nothing: it makes no visitor.
    const first = await browser.newPage();
    first.setDefaultTimeout(120_000);
    await first.route('**/api/**', (r) => r.abort());
    await first.goto(address);
    await first.getByRole('link', { name: 'Score' }).click();
    await first.close();
  }, 240_000);

  // All at once, so none waits for another or is skipped when one throws. As long as the start may take: a browser that is
  // told to close is gone in 2 seconds, but in 20 to 60 on a full processor.
  afterAll(async () => {
    over = true;
    await Promise.allSettled(cleanups.map(async (undo) => undo()));
  }, 240_000);

  beforeEach(() => onTestFailed(() => console.error('errors in the server log:', said.split('\n').filter((line) => line.includes('"level":50')))));

  // The answers to a press, on a slow or lost connection, with the keyboard, and in two tabs. Each part has a visitor of its own.
  const visitor = async (viewport = { width: 1280, height: 800 }) => {
    const context = await browser.newContext({ viewport });
    // Here and not in onTestFailed, which comes after this: the pages would be closed.
    onTestFinished(async ({ task }) => {
      if (task.result?.state === 'fail') for (const page of context.pages()) console.error('the page when it stopped:', page.url(), await page.locator('main').innerText().catch(String));
      await context.close();
    });
    const tab = async (hash: string) => {
      const page = await context.newPage();
      page.setDefaultTimeout(15_000);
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

  /** A visitor who is live, on Break it, with this many customers and payments in all, everything in sync. */
  const live = async (viewport: { width: number; height: number }, customers: number, payments: number) => {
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
  };

  return { get address() { return address; }, get browser() { return browser; }, get admin() { return admin; }, visitor, live };
}
