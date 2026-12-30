// What every browser test file has to itself: the real server on a database of its own, and a real browser. The files run
// at the same time (vitest.config.ts) and hold what makes each of them take about as long as the others. The pages they
// show are built once, before the first of them (pages.ts). Part of `npm test`; alone it is `npm run test:browser`.
// ponytail: it uses the browser the machine already has (Edge on Windows, Chrome elsewhere, GitHub's runners
// included), so nothing is downloaded. Pin one with `playwright-core install` if a browser update ever breaks this.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { type Browser, type BrowserContext, chromium, type Locator, type Page } from 'playwright-core';
import { afterAll, afterEach, beforeAll, beforeEach, expect, inject } from 'vitest';
import { GATE_TITLES } from '../../src/core/types.ts';
import { startDb } from '../../src/db/embedded.ts';
import { createTestDb, type TestDb } from '../helpers/db.ts';
import { noteSteps } from './steps.ts';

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
/** How far the page, or anything in it that scrolls by itself, goes sideways. Not what is typed in a field, which may be longer
 *  than the field: a field that sticks out itself makes the page go sideways. */
export const SIDEWAYS = `Math.max(...[...document.querySelectorAll(':not(input)')].filter((e) => e === document.documentElement || getComputedStyle(e).overflowX !== 'visible').map((e) => e.scrollWidth - e.clientWidth))`;

/** The code of each row of the records, and how far down it is. */
const PLACES = `[...document.querySelectorAll('.sync tr:has(td)')].map((tr) => tr.querySelector('code').textContent + ' ' + tr.offsetTop)`;
/** Looks at the rows after every change of the page and twenty times a second, from inside it: held records can arrive all at
 *  once, and a row that moves for a moment is back before anyone asks from outside. The function this gives back ends the
 *  watch and returns what was seen, without what was the same as the time before. `pending`: how many records wait. */
export async function watchRows(page: Page): Promise<() => Promise<{ places: string[]; pending: number }[]>> {
  await page.evaluate(`{
    const seen = [];
    const look = () => {
      const now = { places: ${PLACES}, pending: [...document.querySelectorAll('.sync .mark')].filter((m) => m.textContent === 'Pending').length };
      if (JSON.stringify(now) !== JSON.stringify(seen.at(-1))) seen.push(now);
    };
    const changes = new MutationObserver(look);
    changes.observe(document.body, { childList: true, subtree: true, characterData: true, attributes: true });
    const timer = setInterval(look, 50);
    look();
    window.endWatch = () => { look(); changes.disconnect(); clearInterval(timer); return seen; };
  }`);
  return () => page.evaluate('endWatch()');
}

// WIDE_LETTERS=1 shows every page in Verdana, whose letters are about as wide as those of GitHub's Linux machine. What is
// too long there, but not in the narrower letters of Windows, is then found on a Windows PC too.
const newContext = async (b: Browser) => {
  const context = await b.newContext();
  if (process.env.WIDE_LETTERS === '1') await context.addInitScript(`{
    const sheet = new CSSStyleSheet();
    sheet.replaceSync('* { font-family: Verdana !important; }');
    document.adoptedStyleSheets.push(sheet);
  }`);
  return context;
};

// ARRIVE_AT_ONCE=1 forces the case that otherwise happens now and then: HubSpot answers the first call after an outage at
// once, and everything that was held arrives within half a second and not over some fourteen.
/** Called once at the top of a test file. Files share a worker's process, so nothing of a demo is kept outside it.
 *  `tabs`: for each visitor of the file's tests, in their order, how many tabs it opens. */
export function startDemo(tabs: number[]) {
  let address = '';
  let browser: Browser | undefined;
  let steps: ReturnType<typeof noteSteps>;
  let started = false;
  let ready: { context: BrowserContext; blank: Page[] }[] = [];
  const used: BrowserContext[] = [];
  let admin: TestDb['admin'];
  let said = '';
  let over = false;
  const cleanups: (() => unknown)[] = [];
  /** A start that ran out of time goes on by itself: what it still makes after the clean-up goes at once. */
  const cleanup = (undo: () => unknown) => void (over ? Promise.resolve(undo()).catch(() => {}) : cleanups.push(undo));

  const report = async (contexts: BrowserContext[]) => console.error(`${await steps.report(contexts.flatMap((c) => c.pages()))}\nerrors in the server log:`, said.split('\n').filter((line) => line.includes('"level":50')));

  /** Makes a database, runs src/main.ts on it and opens the browser: all before any test's limit counts. */
  beforeAll(async () => {
    steps = noteSteps();
    const notBuilt = inject('pagesNotBuilt');
    if (notBuilt) throw new Error(notBuilt);
    steps.begin('making the database');
    const db = await createTestDb();
    admin = db.admin;
    cleanup(() => db.drop());
    const url = new URL(await startDb());
    url.pathname = `/${db.admin.options.database}`;
    steps.end('making the database');

    steps.begin('starting the server');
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
    steps.end('starting the server');

    // Everything that starts a process is waited for here, before any test's limit counts. On Windows each process of a browser,
    // and so each tab, begins with threads of low priority that its others wait for. On a full processor those get no time until
    // lift.ps1 sees them, and before there was that a browser or a tab stood still for up to two and a half minutes. When it is
    // the process for the network, the browser replaces it after half a minute, and never loads the page it was asked for before.
    // So when a browser is not ready after a minute another one is started, and the first that is ready is used.
    const open = async () => {
      const b = await chromium.launch({ channel: process.platform === 'win32' ? 'msedge' : 'chrome' });
      // One that is told to close waits for such threads too, at times longer than the clean-up may take. What is not gone
      // after a minute goes when this process ends.
      cleanup(() => Promise.race([b.close(), sleep(60_000, undefined, { ref: false })]));
      browser ??= b;
      // The first page of a new browser took up to ten seconds longer than the next ones on a busy PC, more than one press may
      // take. This one asks the server for nothing: it makes no visitor.
      const first = await b.newPage();
      first.setDefaultTimeout(120_000);
      await first.route('**/api/**', (r) => r.abort());
      await first.goto(address);
      await first.getByRole('link', { name: 'Score' }).click();
      await first.close();
      // The visitors' tabs, still empty. Each shows two pictures: before a press Playwright waits for as many, and the first ones
      // of a new tab took over 15 seconds, more than one press may take.
      const empty = async (context: BrowserContext) => {
        const page = await context.newPage();
        await page.evaluate('new Promise((shown) => requestAnimationFrame(() => requestAnimationFrame(shown)))');
        return page;
      };
      const visitors = await Promise.all(tabs.map(async (n) => {
        const context = await newContext(b);
        return { context, blank: await Promise.all(Array.from({ length: n }, () => empty(context))) };
      }));
      return { b, visitors };
    };
    let two = false;
    const second = sleep(60_000, undefined, { ref: false }).then(async () => {
      if (started || over) return new Promise<never>(() => {});
      two = true;
      console.error('the browser is not ready after a minute, another one is started');
      await report(browser?.contexts() ?? []);
      return open();
    });
    // The first one can still give up while the second one starts: that is then no reason to fail.
    ({ b: browser, visitors: ready } = await Promise.race([open().catch((e) => { if (two) return second; throw e; }), second]));
    started = true;
  }, 240_000);

  // All at once, so none waits for another or is skipped when one throws. As long as the start may take: a browser that is
  // told to close is gone in 2 seconds, but in 20 to 90 on a full processor.
  afterAll(async () => {
    if (!started) await report(browser?.contexts() ?? []);
    steps.stop();
    over = true;
    await Promise.allSettled(cleanups.map(async (undo) => undo()));
  }, 240_000);

  beforeEach(() => steps.forget());
  // Before the pages are closed, and here for all of them: a test may stop before it has any. While
  // they close, the browser may stand still: waited for here, that is not taken from the next test's time. But not for longer
  // than this may take: on a full processor it took over a minute, and a test that had passed failed on it.
  afterEach(async ({ task }) => {
    if (task.result?.state === 'fail') await report(used);
    await Promise.race([Promise.all(used.splice(0).map((c) => c.close())), sleep(45_000, undefined, { ref: false })]);
  });

  // The answers to a press, on a slow or lost connection, with the keyboard, and in two tabs. Each part has a visitor of its own.
  const visitor = async (viewport = { width: 1280, height: 800 }) => {
    const { context, blank } = ready.shift() ?? { context: await newContext(browser!), blank: [] };
    used.push(context);
    const empty = async () => {
      const page = blank.shift() ?? await context.newPage();
      await page.setViewportSize(viewport);
      return page;
    };
    const tab = async (hash: string) => {
      const page = await empty();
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
    return { context, tab, empty };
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
    const places = () => page.evaluate(PLACES) as Promise<string[]>;
    /** Switches "HubSpot down" off: what was held arrives, and every row stays where it is. */
    const arrive = async () => {
      const before = await places();
      const seen = await watchRows(page);
      await tab.button('HubSpot down: on').click();
      await tab.button('HubSpot down: off').waitFor();
      if (process.env.ARRIVE_AT_ONCE === '1') await admin`update jobs set run_at = now() where state = 'ready' and run_at > now()`;
      await settled();
      const looks = await seen();
      // It saw them wait and it saw them arrive, however fast that went.
      expect(looks[0]!.pending).toBeGreaterThan(0);
      expect(looks.map((l) => l.pending)).toContain(0);
      for (const { places } of looks) expect(places).toEqual(before);
      return before;
    };
    return { ...tab, send, places, arrive, rows, settled, newest: page.locator('.feed li').first(), picker: (form: string) => page.locator('form').filter({ hasText: form }).getByLabel('Customer') };
  };

  return { get address() { return address; }, get admin() { return admin; }, visitor, live };
}
