// The demo has ended, is waking up, or is away, or nobody looks at it.
import { createServer, request } from 'node:http';
import { expect, onTestFinished, test } from 'vitest';
import { listen } from '../contract/world.ts';
import { startServer } from '../helpers/server.ts';
import { inView, soon, startDemo } from './start-demo.ts';

const demo = startDemo([1, 1, 5, 1, 5, 1, 6]);
const AWAY = 'Problem: The demo cannot be reached just now. It may be being updated. Try again in a few minutes.';
const ENDED = /^This demo has ended and its customers were deleted\. A new one has started/;
const PAGE_NAMES = ['Connections', 'Go-live', 'Break it', 'Incidents', 'Score'];

test('a change pressed without a connection says that no answer came, and no page says "Failed to fetch"', { timeout: 60_000 }, async () => {
  const { context, tab } = await demo.visitor();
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

test('a press is not lost when the message about the connection comes or goes while the button is held down', { timeout: 60_000 }, async () => {
  const { context, tab } = await demo.visitor();
  const { page, button, alerts } = await tab('break-it');
  const add = button('Add customer');
  await add.waitFor();
  const hold = async () => {
    const box = (await add.boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    return box.y;
  };
  // The message comes above the button and moves it down, away from the mouse.
  let y = await hold();
  await context.setOffline(true);
  await alerts.getByText(AWAY).waitFor();
  expect((await add.boundingBox())!.y).toBeGreaterThan(y + 20);
  await page.mouse.up();
  await alerts.getByText(/^No answer came/).waitFor();
  // It goes, and the button moves up.
  y = await hold();
  await context.setOffline(false);
  await alerts.getByText(AWAY).waitFor({ state: 'detached' });
  expect((await add.boundingBox())!.y).toBeLessThan(y - 20);
  await page.mouse.up();
  await expect.poll(() => alerts.count(), soon).toBe(0);
  const feed = page.locator('.feed li');
  await expect.poll(() => feed.first().innerText(), soon).toMatch(/added/);
  // Let go beside the button, it is still no press.
  const before = await feed.count();
  y = await hold();
  await page.mouse.move(2, y);
  await page.mouse.up();
  await page.waitForTimeout(1_500);
  expect(await feed.count()).toBe(before);
});

test('a demo that has ended: the page says so until the line is closed, and shows the new one', { timeout: 90_000 }, async () => {
  const { context, tab } = await demo.visitor({ width: 390, height: 844 });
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

test('an update: a page left open says without a reload that its demo has ended, and so does a document asked for from it', { timeout: 120_000 }, async () => {
  // As at Render: one address, whose visits go to the first server and then, while that one still runs, to the second.
  const { server, listening } = await startServer(demo, {});
  await listening;
  let now = demo.address;
  const gate = createServer((req, res) => {
    req.pipe(request(now + req.url, { method: req.method, headers: req.headers }, (answer) => {
      res.writeHead(answer.statusCode!, answer.headers);
      answer.pipe(res);
    }).on('error', () => res.destroy()));
  });
  const address = `http://127.0.0.1:${await listen(gate)}/`;
  onTestFinished(() => { gate.close(); gate.closeAllConnections(); });

  const { context, empty } = await demo.visitor();
  const page = await empty();
  page.setDefaultTimeout(15_000);
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  const passed = page.locator('main').getByText('Passed', { exact: true });
  const goLive = async () => {
    await button('Run the remaining checks').click();
    await page.getByLabel('Name of the person signing off').fill('Ada Example');
    await button('Record sign-off').click();
    await button('Go live').click();
    await passed.nth(7).waitFor();
  };
  /** Presses the link of a document, and gives the tab it opens when that says that the demo has ended. */
  const refusedDocument = async (name: string) => {
    const opened = context.waitForEvent('page');
    await page.getByRole('link', { name, exact: true }).click();
    const tab = await opened;
    await tab.getByRole('heading', { name: 'This demo has ended', exact: true }).waitFor(soon);
    expect(await tab.locator('body').innerText()).not.toMatch(/error|[{}]/);
    return tab;
  };
  await page.goto(`${address}#/go-live`);
  await goLive();
  await page.evaluate('window.sameLoad = true');

  now = server.address;
  await refusedDocument('runbook'); // before the page itself has noticed
  const line = page.getByRole('alert').getByText(ENDED);
  await line.waitFor();
  expect(await page.getByRole('alert').count()).toBe(1);
  await goLive();
  expect(await page.evaluate('window.sameLoad')).toBe(true);

  // The hour is over, and the browser has dropped the cookie with it. The way back leads to a new demo.
  await context.clearCookies();
  const tab = await refusedDocument('test report');
  await tab.getByRole('link', { name: 'Back to the demo' }).click();
  await tab.getByRole('heading', { level: 1, name: 'Go-live' }).waitFor(soon);
  await tab.getByRole('button', { name: 'Run the remaining checks' }).waitFor(soon);
});

test('while the server is away every page says so under its heading, in plain words, until it is back', { timeout: 120_000 }, async () => {
  const { context, tab } = await demo.visitor();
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
  const { page, button, alerts } = await (await demo.visitor()).tab('break-it');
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
  await page.goto(`${demo.address}#/go-live`);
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
  const { context, tab } = await demo.visitor();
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
  await context.request.post(new URL('/api/lab/customers', demo.address).href, { data: { name: 'Meanwhile Example', email: 'meanwhile@example.test' } });
  await context.request.post(new URL('/api/golive/credentials/check', demo.address).href, { data: {} });
  await context.request.post(new URL('/api/connections/stripe/reconnect', demo.address).href);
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
