// The whole demo, as a visitor walks it, and what the pages answer when something that was pressed is refused. Every step
// presses what a person would press and waits for what they would read, so a missing button or result stops the walk
// there, and the error names it.
import { expect, onTestFailed, onTestFinished, test } from 'vitest';
import { GATE_TITLES } from '../../src/core/types.ts';
import { startDemo } from './start-demo.ts';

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
  await page.goto(demo.address);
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
