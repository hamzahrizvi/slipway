// What the pages do by themselves: no row moves or goes, and a page that nobody looks at asks for nothing.
import { expect, test } from 'vitest';
import { inView, LONG, PAGE_NAMES, soon, startDemo } from './start-demo.ts';

const demo = startDemo();

test('no row moves when its copy in HubSpot gets longer or shorter by itself', { timeout: 180_000 }, async () => {
  for (const viewport of [{ width: 1280, height: 800 }, { width: 390, height: 844 }]) {
    const { page, button, rows, send, settled, arrive } = await demo.live(viewport, 12, 9);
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
    expect((await page.request.patch(new URL(`/api/lab/customers/${id}`, demo.address).href, { data: { name: 'Anna Short' } })).ok()).toBe(true);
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

test('a slow answer from before a change does not take the changed record off the page again', { timeout: 60_000 }, async () => {
  const { page, button } = await (await demo.visitor()).tab('break-it');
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
