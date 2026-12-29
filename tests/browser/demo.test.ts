// The whole demo, as a visitor walks it; a change that is refused, and one that is made. Every step presses what a person
// would press and waits for what they would read, so a missing button or result stops the walk there, and the error names it.
import type { Locator } from 'playwright-core';
import { expect, onTestFailed, onTestFinished, test } from 'vitest';
import { GATE_TITLES } from '../../src/core/types.ts';
import { inView, LONG, SIDEWAYS, soon, startDemo } from './start-demo.ts';

const demo = startDemo();
// HOLD_FIRST_JOB=1 forces the case that otherwise happens now and then, just after go-live: a job for the first customer
// is still waiting when the login is broken, so the incident lists two records and not one. The job is put back for an
// hour before the login is broken and made due once it is, so nothing is skipped or slowed: it is a trial, not a pause.
const holdFirstJob = process.env.HOLD_FIRST_JOB === '1';

// The time limit is part of what is promised: the walk itself stays under a minute.
test('a visitor takes the customer live, breaks the connection, puts it right and replays the incident', { timeout: 60_000 }, async () => {
  const page = await demo.browser.newPage();
  // A step waits at most 30 seconds, and never past 57 of the walk's 60: so a step that never comes fails with its own
  // name (the button, the line) and not with the limit of the whole test. Playwright fixes a wait's limit when it
  // starts, so the limit is renewed twice a second.
  const started = Date.now();
  const left = () => Math.max(1_000, Math.min(30_000, 57_000 - (Date.now() - started)));
  page.setDefaultTimeout(left());
  const renew = setInterval(() => page.setDefaultTimeout(left()), 500);
  onTestFinished(() => clearInterval(renew));
  // What the visitor was looking at when it stopped, next to the step the error names.
  onTestFailed(async () => console.error('the page when it stopped:', page.url(), await page.locator('main').innerText().catch(String)));
  const broken: string[] = [];
  page.on('pageerror', (e) => broken.push(e.message));

  const open = async (name: string) => {
    await page.getByRole('navigation').getByRole('link', { name, exact: true }).click();
    await page.locator('nav [aria-current=page]', { hasText: name }).waitFor();
  };
  const press = (name: string) => page.getByRole('button', { name, exact: true }).click();
  const see = (text: string | RegExp) => page.getByText(text, { exact: true }).first().waitFor();
  const customer = (name: string) => page.getByRole('row').filter({ hasText: name });
  const add = async (name: string, email: string) => {
    await page.getByRole('textbox', { name: 'Name', exact: true }).fill(name);
    await page.getByRole('textbox', { name: 'Email', exact: true }).fill(email);
    await press('Add customer');
    await customer(name).waitFor();
  };

  // Not live yet: a change is stored and waits.
  await page.goto(`${demo.address}#/break-it`);
  await see(/This customer is not live yet/);
  await add('Early Example', 'early@example.test');
  await customer('Early Example').getByText('Pending').waitFor();

  // Go live.
  await open('Go-live');
  await press('Run the remaining checks');
  await page.getByLabel('Name of the person signing off').fill('Ada Example');
  await press('Record sign-off');
  await press('Go live');
  const gates = page.getByRole('listitem').filter({ has: page.getByRole('heading') });
  await gates.filter({ has: page.getByText('Passed', { exact: true }) }).nth(Object.keys(GATE_TITLES).length - 1).waitFor();
  await see(/Ada Example/);

  // Everything that waited arrives.
  await open('Break it');
  await customer('Early Example').getByText('In sync').waitFor();
  await page.getByText('Pending', { exact: true }).first().waitFor({ state: 'detached' });

  // Break the connection: the next change cannot get through.
  if (holdFirstJob) {
    const [first] = await demo.admin<{ tenant_id: string; object_key: string }[]>`select tenant_id, object_key from jobs where kind = 'customer' order by seq limit 1`;
    await demo.admin`
      insert into jobs (tenant_id, kind, object_key, run_at, created_at) values (${first!.tenant_id}, 'customer', ${first!.object_key}, now() + interval '1 hour', now())
      on conflict (tenant_id, kind, object_key) where state = 'ready' do update set run_at = excluded.run_at`;
  }
  await press('Expired login: off');
  await see('Expired login: on');
  if (holdFirstJob) await demo.admin`update jobs set run_at = now() where state = 'ready' and run_at > now()`;
  await add('Late Example', 'late@example.test');
  await open('Connections');
  const hubspot = page.getByRole('article').filter({ has: page.getByRole('heading', { name: 'HubSpot' }) });
  await hubspot.getByText('Paused: login refused').waitFor();
  await open('Break it');
  await customer('Late Example').getByText('Pending').waitFor();
  // The incident is read while the connection is still paused, because only then does it take in every record that waits.
  // Once the connection is back the change goes through within a moment, and an incident that was written just before it
  // was added would never list it. How many records it lists is not fixed (a job left from go-live may be waiting too):
  // that the customer added while the login was broken is on the list is.
  const lateId = ((await (await page.request.get(new URL('/api/lab', demo.address).href)).json()) as { stripe: { customers: { id: string; name: string }[] } })
    .stripe.customers.find((c) => c.name === 'Late Example')!.id;
  await open('Incidents');
  await page.getByRole('link', { name: /^Login expired/ }).click();
  const incident = page.getByRole('article');
  await incident.locator('li code', { hasText: lateId }).waitFor();

  // Put it right: the change that was held goes through.
  await open('Connections');
  await press('Reconnect HubSpot');
  await hubspot.getByText('Connected', { exact: true }).waitFor();
  await open('Break it');
  await see('Expired login: off');
  await customer('Late Example').getByText('In sync').waitFor();

  // The incident says what happened, and can be replayed.
  await open('Incidents');
  await page.getByRole('link', { name: /^Login expired/ }).click();
  // The state mark, not the word: an open incident has a row labelled "Resolved" too, with the value "Not yet".
  await incident.locator('.mark', { hasText: /^Resolved$/ }).waitFor();
  await incident.getByText("The customer's setup (HubSpot)").waitFor();
  await incident.locator('li code', { hasText: lateId }).waitFor();
  const listed = Number(/\((\d+)\)/.exec(await incident.locator('h3', { hasText: /^Affected records \(\d+\)$/ }).innerText())![1]);
  const records = (n: number) => `${n} record${n === 1 ? '' : 's'}`;
  // What a replay does cannot be read on the page (the record is in sync already), but HubSpot hears from it:
  // the Connections card's "last event" is that call, and it moves only if the replay queued something.
  const lastHubspotCall = async () => {
    const cards = await (await page.request.get(new URL('/api/connections', demo.address).href)).json() as { provider: string; lastEventAt: string | null }[];
    return cards.find((c) => c.provider === 'hubspot')?.lastEventAt;
  };
  const before = await lastHubspotCall();
  await press('Replay affected records');
  await incident.getByText(`Replayed: ${records(listed)} queued again.`).waitFor();
  await expect.poll(lastHubspotCall, { timeout: left(), message: 'the replay queued nothing: HubSpot was not called again' }).not.toBe(before);
  await open('Break it');
  await see(new RegExp(`Incident replayed: ${records(listed)} queued again`));
  await customer('Late Example').getByText('In sync').waitFor();

  expect(broken).toEqual([]);
});

// A refused change says why, and the message stays until the next change works or it is closed. The refusals on the
// pages other than Break it are made by the browser's own routing, because a fresh sandbox cannot be made to refuse them.
test('a refused change keeps its message, and a page that cannot load shows its message only until it can', { timeout: 60_000 }, async () => {
  const page = await demo.browser.newPage({ viewport: { width: 390, height: 844 } });
  page.setDefaultTimeout(15_000);
  page.on('console', (m) => m.type() === 'error' && console.error('console:', m.text()));
  page.on('pageerror', (e) => console.error('pageerror:', e.message));
  onTestFailed(async () => console.error('the page when it stopped:', page.url(), await page.locator('body').innerText().catch(String)));
  const alerts = page.getByRole('alert');
  const refuse = (url: string, status = 409) => page.route(url, (r) => r.request().method() === 'GET' ? r.fallback() : r.fulfill({ status, json: { error: 'Refused for the test.' } }));
  const open = (name: string) => page.getByRole('navigation').getByRole('link', { name, exact: true }).click();
  const incident = { id: 'inc_0001', cause: 'AUTH_EXPIRED', side: 'customer_config', provider: 'hubspot', state: 'open', detectedAt: new Date().toISOString(), resolvedAt: null, summary: 'Test incident.', fix: 'None.', affected: ['cus_1'], about: {}, actions: [] };
  const gate = (id: string, status: string) => ({ id, status, evidence: 'Test.', details: [], checkedAt: null });
  const ids = ['credentials', 'permissions', 'required_fields', 'mapping', 'dry_run', 'test_run', 'sign_off', 'live'];
  // Both refused changes and fetches that fail are made to wait longer than the slowest page reloads (2 seconds).
  const quiet = () => page.waitForTimeout(4_500);

  // 1. Break it: the message names the largest amount, and it and the typed amount are still there ten seconds later.
  await page.goto(`${demo.address}#/break-it`);
  const amount = page.getByLabel('Amount in EUR');
  await amount.fill('1234567890');
  // A screen reader is told when the message is added to the page: that must happen once, not at every reload.
  await page.evaluate(`
    window.told = 0;
    new MutationObserver((list) => list.forEach((m) => m.addedNodes.forEach((n) => {
      if (n instanceof Element && (n.matches('[role=alert]') || n.querySelector('[role=alert]'))) window.told++;
    }))).observe(document.body, { childList: true, subtree: true });
  `);
  // The button at the top edge of the screen, so the message above the forms is out of sight until it is brought in.
  const take = page.getByRole('button', { name: 'Take payment', exact: true });
  await take.evaluate((b) => b.scrollIntoView({ block: 'start' }));
  await take.click();
  await alerts.getByText('1000000.00 EUR').waitFor();
  // 4. On the screen without scrolling by hand.
  const box = (await alerts.first().boundingBox())!;
  expect(box.y).toBeGreaterThanOrEqual(0);
  expect(box.y + box.height).toBeLessThanOrEqual(844);
  await page.waitForTimeout(10_000);
  await alerts.getByText('1000000.00 EUR').waitFor();
  expect(await amount.inputValue()).toBe('1234567890');
  expect(await page.evaluate('window.told')).toBe(1);
  // 2. It goes when the next change works...
  await amount.fill('49');
  await page.getByRole('button', { name: 'Take payment', exact: true }).click();
  await alerts.first().waitFor({ state: 'detached' });
  // ... and when it is closed.
  await amount.fill('1234567890');
  await page.getByRole('button', { name: 'Take payment', exact: true }).click();
  await alerts.getByText('1000000.00 EUR').waitFor();
  await page.getByRole('button', { name: 'Close the message' }).click();
  await alerts.first().waitFor({ state: 'detached' });

  // 2. The same on the other pages.
  await page.route('**/api/incidents', (r) => r.fulfill({ json: [incident] }));
  await page.route('**/api/golive', (r) => r.fulfill({ json: ids.map((id, i) => gate(id, i < 6 ? 'passed' : 'waiting')) }));
  await refuse('**/api/connections/*/reconnect');
  await refuse('**/api/golive/*/check');
  await refuse('**/api/incidents/*/replay');
  for (const [name, button] of [['Connections', 'Reconnect HubSpot'], ['Incidents', 'Replay affected records']] as const) {
    await open(name);
    await page.getByRole('button', { name: button, exact: true }).click();
    await alerts.getByText('Refused for the test.').waitFor();
    await quiet();
    await alerts.getByText('Refused for the test.').waitFor();
    await page.getByRole('button', { name: 'Close the message' }).click();
    await alerts.first().waitFor({ state: 'detached' });
  }
  await open('Go-live');
  await page.getByLabel('Name of the person signing off').fill('Ada Example');
  await page.getByRole('button', { name: 'Record sign-off', exact: true }).click();
  await alerts.getByText('Refused for the test.').waitFor();
  await quiet();
  await alerts.getByText('Refused for the test.').waitFor();
  await page.unroute('**/api/golive');
  await page.route('**/api/golive', (r) => r.fulfill({ json: ids.map((id, i) => gate(id, i < 3 ? 'passed' : 'waiting')) }));
  await open('Connections');
  await open('Go-live');
  await page.getByRole('button', { name: 'Run this check', exact: true }).first().click();
  await alerts.getByText('Refused for the test.').waitFor();
  await quiet();
  await alerts.getByText('Refused for the test.').waitFor();

  // 3. A page that cannot fetch its data says so, and the message goes by itself when the data comes again.
  await page.unroute('**/api/connections/*/reconnect');
  await page.route('**/api/connections', (r) => r.fulfill({ status: 500, json: { error: 'The server is not answering.' } }));
  await open('Connections');
  await alerts.getByText('The server is not answering.').waitFor();
  await page.unroute('**/api/connections');
  await alerts.getByText('The server is not answering.').waitFor({ state: 'detached', timeout: 5_000 });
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
