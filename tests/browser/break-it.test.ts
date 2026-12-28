// On Break it the records stay where they are, whatever arrives by itself, and the newest line of Activity is on the screen.
import { expect, test } from 'vitest';
import { inView, LONG, SIDEWAYS, soon, startDemo } from './start-demo.ts';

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

test('on a phone the newest line of Activity is on the screen after a payment and after a fault is switched on', { timeout: 120_000 }, async () => {
  const { page, button, settled, newest, picker, focused } = await demo.live({ width: 390, height: 844 }, 12, 9);
  const feed = page.locator('.feed');
  await page.getByRole('textbox', { name: 'Name', exact: true }).fill(LONG);
  await button('Add customer').click();
  await newest.getByText(LONG).waitFor();
  expect(await inView(feed, 'li')).toBe(true);
  // Also when the visitor was reading older lines.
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
    expect(await inView(feed, 'li')).toBe(true);
    await faults.nth(n).click();
    await newest.getByText(/Fault switched off: /).waitFor();
  }
  expect(await page.evaluate(SIDEWAYS)).toBe(0);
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
