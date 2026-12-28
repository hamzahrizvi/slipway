// What was just changed or opened is on the screen.
import type { Locator } from 'playwright-core';
import { expect, test } from 'vitest';
import { inView, LONG, SIDEWAYS, soon, startDemo } from './start-demo.ts';

const demo = startDemo();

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
