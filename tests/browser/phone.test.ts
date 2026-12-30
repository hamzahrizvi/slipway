// Incidents and documents on a phone.
import { expect, test } from 'vitest';
import { inView, LONG, SIDEWAYS, startDemo } from './start-demo.ts';

const demo = startDemo([1, 1, 1]);

test('on a phone: a wrong signature is waited for, then its incident leads to the button that ends it, and the card names it meanwhile', { timeout: 150_000 }, async () => {
  const { page, button, goTo } = await demo.live({ width: 390, height: 844 }, 11, 8);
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

test('what the dry run says of each record can be read on a phone, on Go-live and after the sign-off in the test report', { timeout: 60_000 }, async () => {
  const { page, button, goTo } = await (await demo.visitor({ width: 390, height: 844 })).tab('break-it');
  await page.getByText('Your company is not live yet').waitFor();
  await page.getByRole('textbox', { name: 'Name', exact: true }).fill(LONG);
  await button('Add customer').click();
  await page.getByRole('row').filter({ hasText: LONG }).waitFor();
  await page.locator('form').filter({ hasText: 'Take a payment' }).getByLabel('Customer').selectOption({ label: LONG });
  await button('Take payment').click();
  await page.getByRole('row').filter({ hasText: '49.00 EUR' }).first().waitFor();
  await goTo('Go-live');
  await button('Run the remaining checks').click();
  await page.getByLabel('Name of the person signing off').fill('Ada Example');
  await button('Record sign-off').click();
  await button('Go live').waitFor();
  await page.getByText('21 lines of detail').click();
  const over = /^cus_\w+: Ilse Brandvold, take over existing contact 101 \(stripe_customer_id: empty -> "cus_\w+", lastname: empty -> "Brandvold", phone: empty -> "555-0100"/;
  const paid = /^pi_\w+: 49\.00 EUR from N{180} \(cus_\w+\): create a deal$/;
  const look = async (where: string) => {
    for (const line of [over, paid]) {
      const it = page.getByRole('listitem').filter({ hasText: line }).last();
      await it.scrollIntoViewIfNeeded();
      expect(await it.isVisible(), where).toBe(true);
    }
    expect(await page.evaluate(SIDEWAYS), where).toBe(0);
  };
  await look('Go-live');
  await page.goto(new URL('/api/golive/documents/test-report', demo.address).href);
  await look('test report');
});
