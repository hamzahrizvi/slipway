// The whole demo, as a visitor walks it, and all its pages: on a phone, without a connection, and in a tab that nobody
// looks at. Every step presses what a person would press and waits for what they would read, so a missing button or
// result stops the walk there, and the error names it.
import { expect, onTestFailed, onTestFinished, test } from 'vitest';
import { GATE_TITLES } from '../../src/core/types.ts';
import { AWAY, PAGE_NAMES, startDemo } from './start-demo.ts';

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
