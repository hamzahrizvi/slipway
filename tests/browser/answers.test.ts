// What the pages answer to something that was pressed: a refusal, a reconnect, a fault, an incident.
import { expect, test } from 'vitest';
import { inView, LONG, SIDEWAYS, soon, startDemo } from './start-demo.ts';

const demo = startDemo([1, 1, 2, 1, 1, 1, 1]);

test('a late answer to an earlier press leaves the refusal of a later one, and a change pressed after it clears it', { timeout: 60_000 }, async () => {
  const { page, button, alerts } = await (await demo.visitor()).tab('break-it');
  const amount = page.getByLabel('Amount in EUR');
  const hold = async (url: string, answer: object | null) => page.route(url, async (r) => {
    await new Promise((done) => setTimeout(done, 1_500));
    await (answer ? r.fulfill({ status: 409, json: answer }) : r.continue());
  });
  await hold('**/api/lab/faults/duplicate_webhook', null);
  await button('Duplicate webhook: off').click();
  await amount.fill('1234567890');
  await button('Take payment').click();
  await alerts.getByText('1000000.00 EUR').waitFor();
  await button('Duplicate webhook: on').waitFor(); // the held answer has come
  await page.waitForTimeout(1_000);
  expect(await alerts.count()).toBe(1);
  // A late refusal is an answer too: it joins the later one and does not take its place.
  await hold('**/api/lab/faults/rate_limit', { error: 'Refused late.' });
  await button('Rate limit: off').click();
  await button('Take payment').click();
  await alerts.getByText('Refused late.').waitFor();
  expect(await alerts.allInnerTexts()).toEqual([expect.stringContaining('1000000.00 EUR'), expect.stringContaining('Refused late.')]);
  await amount.fill('49');
  await button('Take payment').click();
  await alerts.first().waitFor({ state: 'detached' });
  expect(await alerts.count()).toBe(0);
});

test('closing a refusal with the keyboard goes back to the button, or to the heading when that is gone', { timeout: 60_000 }, async () => {
  const { page, button, alerts, goTo, closeByKeyboard, focused } = await (await demo.visitor()).tab('break-it');
  const incident = (id: string) => ({ id, cause: 'AUTH_EXPIRED', side: 'customer_config', provider: 'hubspot', state: 'open', detectedAt: new Date().toISOString(), resolvedAt: null, summary: 'Test incident.', fix: 'None.', affected: ['cus_1'], about: {}, actions: [] });
  let incidents = [incident('inc_1')];
  await page.route('**/api/incidents', (r) => r.fulfill({ json: incidents }));
  await page.route(/\/(reconnect|check|replay|rate_limit)$/, (r) => r.fulfill({ status: 409, json: { error: 'Refused for the test.' } }));
  const refused = async (name: string) => {
    await button(name).focus();
    await page.keyboard.press('Enter');
    await alerts.getByText('Refused for the test.').waitFor();
  };
  for (const [name, press] of [['Break it', 'Rate limit: off'], ['Connections', 'Reconnect HubSpot'], ['Go-live', 'Run this check'], ['Incidents', 'Replay affected records']] as const) {
    await goTo(name);
    await refused(press);
    await closeByKeyboard();
    expect(await focused(), name).toBe(`BUTTON ${press}`);
  }
  // A form sent from one of its fields: the button is the one that sends it.
  await goTo('Break it');
  await page.getByLabel('Amount in EUR').fill('1234567890');
  await page.getByLabel('Amount in EUR').press('Enter');
  await alerts.getByText('1000000.00 EUR').waitFor();
  await closeByKeyboard();
  expect(await focused()).toBe('BUTTON Take payment');

  // A new incident leaves the details that are open, so their button is still there.
  await goTo('Incidents');
  await refused('Replay affected records');
  incidents = [incident('inc_2'), ...incidents];
  await page.getByText(/^inc_2/).waitFor();
  await closeByKeyboard();
  expect(await focused()).toBe('BUTTON Replay affected records');
  // The button is gone: with another incident open the same place holds the button of that one, which is not the one that was pressed.
  await refused('Replay affected records');
  await page.getByRole('link', { name: /inc_2/ }).click();
  await page.locator('#replay-inc_2').waitFor();
  await closeByKeyboard();
  expect(await focused()).toBe('H1 Incidents');
  await goTo('Connections');
  await refused('Reconnect HubSpot');
  await page.route('**/api/connections', (r) => r.fulfill({ json: [] }));
  await button('Reconnect HubSpot').waitFor({ state: 'detached' });
  await closeByKeyboard();
  expect(await focused()).toBe('H1 Connections');
});

test('Go live refused because a check was run again in another tab: the refusal stays and the checklist shows what is undone', { timeout: 60_000 }, async () => {
  const { tab } = await demo.visitor();
  const { page, button, alerts, closeByKeyboard, focused } = await tab('go-live');
  await button('Run the remaining checks').click();
  await page.getByLabel('Name of the person signing off').fill('Ada Example');
  await button('Record sign-off').click();
  await button('Go live').waitFor();
  const passed = page.locator('main').getByText('Passed', { exact: true });
  expect(await passed.count()).toBe(7);
  const b = await tab('go-live');
  expect((await b.page.request.post(new URL('/api/golive/mapping/check', demo.address).href, { data: {} })).status()).toBe(200);

  await button('Go live').click();
  await alerts.getByText('An earlier check has not passed yet.').waitFor();
  await button('Run the remaining checks').waitFor();
  expect(await passed.count()).toBe(4);
  await page.waitForTimeout(1_000);
  await alerts.getByText('An earlier check has not passed yet.').waitFor();
  await closeByKeyboard();
  expect(await focused()).toBe('H1 Go-live checklist'); // the button "Go live" is gone
});

test('Reconnect says which account and when, and it stays, before go-live and while HubSpot is down too', { timeout: 60_000 }, async () => {
  const { page, button, goTo } = await (await demo.visitor()).tab('connections');
  const said = (name: string) => page.getByRole('article').filter({ has: page.getByRole('heading', { name }) }).getByRole('status');
  for (const name of ['Stripe', 'HubSpot']) {
    await button(`Reconnect ${name}`).click();
    await said(name).getByText(new RegExp(`^${name} was reconnected at .*\\d+:\\d\\d:\\d\\d.*\\.$`)).waitFor();
  }
  const before = [await said('Stripe').innerText(), await said('HubSpot').innerText()];
  await page.waitForTimeout(10_000);
  expect([await said('Stripe').innerText(), await said('HubSpot').innerText()]).toEqual(before);

  await goTo('Break it');
  await button('HubSpot down: off').click();
  await button('HubSpot down: on').waitFor();
  await goTo('Connections');
  await button('Reconnect HubSpot').click();
  await said('HubSpot').getByText(/still not answering/).waitFor();
  expect(await said('HubSpot').innerText()).not.toBe(before[1]);
  expect(await said('Stripe').innerText()).toBe(before[0]);
});

test('an incident opens where it can be seen, leads back to the list, and stays when a new one arrives', { timeout: 60_000 }, async () => {
  const { page, button, focused, goTo } = await (await demo.visitor({ width: 390, height: 844 })).tab('break-it');
  const incident = (n: number) => ({
    id: `inc_${n}`, cause: 'AUTH_EXPIRED', side: 'customer_config', provider: 'hubspot', state: 'open', detectedAt: new Date().toISOString(), resolvedAt: null,
    summary: `Summary ${n} ${LONG}`, fix: 'None.', affected: [`cus_${n}`], about: { [`cus_${n}`]: LONG }, actions: [{ text: LONG, at: null }],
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

test('a fault in the simulated HubSpot: the card says what a check found, and the incident says which fault stays on and where to switch it off', { timeout: 120_000 }, async () => {
  const early = await (await demo.visitor()).tab('break-it');
  await early.button('Rate limit: off').click();
  await early.button('Rate limit: on').waitFor();
  await early.goTo('Go-live');
  await early.button('Run this check').click();
  await early.page.getByText(/HubSpot is turning calls away/).waitFor({ timeout: 30_000 });
  await early.goTo('Connections');
  await early.page.getByRole('article').getByText('Too many calls', { exact: true }).waitFor();

  const { page, button, goTo } = await demo.live({ width: 390, height: 844 }, 11, 8);
  const incident = page.getByRole('article');
  for (const [fault, title] of [['Field removed', 'A mapped field was removed or changed'], ['HubSpot down', 'Provider outage'], ['Rate limit', 'Rate limit reached']] as const) {
    await button(`${fault}: off`).click();
    await button(`${fault}: on`).waitFor();
    await button('Take payment').click();
    await goTo('Incidents');
    await page.getByRole('link', { name: title }).click({ timeout: 30_000 });
    await incident.locator('dd', { hasText: title }).waitFor();
    const says = incident.locator('.note');
    expect(await says.innerText()).toMatch(new RegExp(`^Part of the demo: .* until you switch off "${fault}" on Break it\\.$`));
    expect(await page.evaluate(SIDEWAYS)).toBe(0);
    await says.getByRole('link', { name: 'Break it' }).click();
    await button(`${fault}: on`).click();
    await button(`${fault}: off`).waitFor();
    await goTo('Incidents');
    await incident.waitFor();
    await expect.poll(() => says.count(), soon).toBe(0);
    await goTo('Break it');
    await button('Take payment').waitFor();
  }
});
