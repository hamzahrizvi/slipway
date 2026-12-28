// What was just changed is on the screen, and what is on it fits.
import type { Locator } from 'playwright-core';
import { expect, test } from 'vitest';
import { inView, LONG, SIDEWAYS, soon, startDemo } from './start-demo.ts';

const demo = startDemo();

test('names what waits as it was typed, and the documents and the score fit a phone', { timeout: 60_000 }, async () => {
  const { page, button, goTo } = await (await demo.visitor()).tab('go-live');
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
      await page.goto(new URL(`/api/golive/documents/${name}`, demo.address).href);
      if (name === 'runbook') await page.getByText(/^Open incident since .*Provider outage/).waitFor();
      expect(await sideways(), `${name} at ${width}`).toBe(0);
      // Every column keeps its name: over the table, or in each cell where the table is taken apart.
      expect(await page.locator('thead').first().isVisible()).toBe(width === 1280);
      expect(await page.evaluate(`getComputedStyle(document.querySelector('td:last-child'), '::before').content`)).toBe(
        width === 1280 ? 'none' : { mapping: '"What happens to the value"', 'test-report': '"When"', runbook: '"What to do"' }[name]);
    }
    await page.goto(`${demo.address}#/score`);
    await page.locator('.runs tbody tr').nth(1).waitFor();
    expect(await sideways(), `score at ${width}`).toBe(0);
    expect(await page.locator('.runs thead').isVisible()).toBe(width === 1280);
    const labels = await page.locator('.runs tbody tr').first().locator('td').evaluateAll((all) => (all as unknown[]).map((td) => (globalThis as any).getComputedStyle(td, '::before').content.replaceAll('"', '')));
    if (width === 390) expect(labels.map((l: string) => l.replace(/ ?:? *$/, ''))).toEqual(['Result', 'Faults injected', 'Records lost', 'Records duplicated', 'Causes identified', 'Note']);
    await page.goto(`${demo.address}#/incidents`);
    await page.getByRole('article').waitFor();
  }

  // A name that turns the direction of writing (U+202E) turns nothing but itself, also when it first closes the space it
  // is kept in (U+2069). Put into the page here, because the database of a Windows PC cannot store these characters.
  const runbook = await (await page.request.get(new URL('/api/golive/documents/runbook', demo.address).href)).text();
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

test('with 20 customers and 20 payments, the record just changed is on the screen with the button, and no row moves by itself', { timeout: 120_000 }, async () => {
  const { page, button, rows, places, arrive, newest, picker, focused } = await demo.live({ width: 1280, height: 800 }, 20, 20);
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
  await page.goto(`${demo.address}#/score`);
  await page.goto(`${demo.address}#/break-it`);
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

test('on a phone the newest line of Activity is on the screen after a payment and after a fault is switched on', { timeout: 120_000 }, async () => {
  const { page, button, settled, newest, picker, focused } = await demo.live({ width: 390, height: 844 }, 12, 9);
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
  const { page, button, focused, goTo } = await (await demo.visitor({ width: 390, height: 844 })).tab('break-it');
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
