// On Break it the records stay where they are, whatever arrives by itself, and the newest line of Activity is on the screen.
import { expect, test } from 'vitest';
import { inView, LONG, SIDEWAYS, soon, startDemo, watchRows } from './start-demo.ts';
import { noteSteps } from './steps.ts';

const demo = startDemo([1, 1, 1, 1, 1, 1, 1]);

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

test('the watch on the rows sees one that moves for a moment, and records that all arrive at once', async () => {
  const page = await (await demo.visitor()).empty();
  const row = (id: string) => `<tr><td><code>${id}</code><span class="mark">Pending</span></td></tr>`;
  await page.setContent(`<table class="sync">${row('a')}${row('b')}</table>`);
  const seen = await watchRows(page);
  await page.evaluate(`new Promise((done) => {
    const [first] = document.querySelectorAll('tr');
    first.style.height = '200px';
    setTimeout(() => { first.style.height = ''; document.querySelectorAll('.mark').forEach((m) => m.textContent = 'In sync'); done(); });
  })`);
  const looks = await seen();
  expect(looks.map((l) => l.pending)).toEqual([2, 2, 0]);
  expect(looks[1]!.places).not.toEqual(looks[0]!.places);
  expect(looks[2]!.places).toEqual(looks[0]!.places);
});

test('the measure of what goes sideways leaves text that is longer than its own field, and finds a page, a table, a list and a field that do', async () => {
  const page = await (await demo.visitor({ width: 390, height: 844 })).empty();
  const field = (width: string) => `<input value="${LONG}" style="box-sizing: border-box; width: ${width}">`;
  const wide = 'style="width: 500px"';
  for (const [what, html, by] of [
    ['long text in its field', '', 0],
    ['the page', `<div ${wide}>x</div>`, 110],
    ['a table', `<div style="overflow-x: auto"><table ${wide}><tr><td>x</td></tr></table></div>`, 110],
    ['a list', `<ul style="overflow-y: auto; padding: 0"><li ${wide}>x</li></ul>`, 110],
    ['a field', field('500px'), 110],
  ] as const) {
    await page.setContent(`<!doctype html><body style="margin: 0">${field('100%')}${html}`);
    expect(await page.evaluate(SIDEWAYS), what).toBe(by);
  }
});

test('what a failed test says: the step it was in, and its page, or that there was none yet', async () => {
  const steps = noteSteps();
  try {
    expect(await steps.report([])).toContain('the browser had not given a page yet');
    const page = await (await demo.visitor()).empty();
    await page.setContent('<p>What it shows</p>');
    void page.getByRole('button', { name: 'Not there' }).click().catch(() => {});
    expect(await steps.report([page])).toMatch(/^it was in this step, for \d+\.\d s: locator\.click .*Not there.* \(break-it\.test\.ts:\d+\)\nthe page when it stopped: about:blank\nWhat it shows$/);
    // A page whose server does not answer.
    let stop = () => {};
    await page.route('**/never', (r) => { stop = () => void r.abort(); });
    const load = page.goto(`${demo.address}/never`).catch(() => {});
    expect(await steps.report([page])).toMatch(/for \d+\.\d s: page\.goto http\S+\/never \(break-it\.test\.ts:\d+\)\nthe page when it stopped: about:blank\n/);
    stop();
    await load;
    steps.forget();
    await page.title();
    expect(await steps.report([page])).toMatch(/^its last step, ended \d+\.\d s before: page\.title /);
  } finally {
    steps.stop();
  }
});
