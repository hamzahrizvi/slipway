// A first visitor: what the first page says, where its links lead, and what the pages say until the customer is live.
import { expect, test } from 'vitest';
import { inView, SIDEWAYS, soon, startDemo } from './start-demo.ts';

const demo = startDemo([1, 1, 1, 1, 1, 1, 1]);
const PHONE = { width: 390, height: 844 };
const WIDE = { width: 1280, height: 800 };
const STEPS = ['Go live', 'Take a payment', 'Break it', 'Read the incident'];
type Tab = Awaited<ReturnType<Awaited<ReturnType<typeof demo.visitor>>['tab']>>;

const step = ({ page }: Tab, name: string) => page.locator('main li').filter({ has: page.getByRole('link', { name, exact: true }) });
/** Back to the first page by the name at the top, and which of its steps are done. */
const home = async (t: Tab, done: string[]) => {
  await t.page.getByRole('link', { name: 'Slipway', exact: true }).click();
  for (const name of STEPS) await step(t, name).getByText(done.includes(name) ? 'Done' : 'To do', { exact: true }).waitFor();
};
const follow = (t: Tab, name: string) => step(t, name).getByRole('link').click();
const inOrder = (page: Tab['page'], id: string) => page.locator('main').getByRole('listitem').filter({ has: page.getByRole('heading', { name: id }) });

test('the first page says what Slipway is, for whom, that all is invented and where the code is, without scrolling, and its name leads back to it', { timeout: 120_000 }, async () => {
  for (const viewport of [WIDE, PHONE]) {
    const t = await (await demo.visitor(viewport)).tab('');
    const { page, goTo } = t;
    const main = page.locator('main');
    for (const says of [/Slipway connects a company's Stripe to its HubSpot/, /^It is for /, /Every company, person and payment here is invented/]) {
      expect(await inView(main.getByText(says)), String(says)).toBe(true);
    }
    const code = main.getByRole('link', { name: /code/ });
    expect(await inView(code)).toBe(true);
    expect(await code.getAttribute('href')).toBe('https://github.com/hamzahrizvi/slipway');
    expect(await main.locator('li').getByRole('link').allInnerTexts()).toEqual(STEPS);
    expect(await page.evaluate(SIDEWAYS)).toBe(0);
    for (const name of ['Connections', 'Go-live', 'Break it', 'Incidents', 'Score']) {
      await goTo(name);
      await page.getByRole('heading', { level: 1, name }).waitFor();
      await home(t, []);
    }
  }
});

test('the links of the first page alone lead to a payment that is in sync, and until then the page says that it is stored', { timeout: 180_000 }, async () => {
  const visitor = await demo.visitor(PHONE);
  const t = await visitor.tab('');
  const { page, button, focused } = t;
  const row = (text: string) => page.getByRole('row').filter({ hasText: text });
  const activity = page.locator('.activity');
  const amount = async (value: string) => {
    await page.getByLabel('Amount in EUR').fill(value);
    await button('Take payment').click();
    await row(`${value}.00 EUR`).waitFor();
  };

  // Too early: it is stored, and the row and Activity say so and lead to Go-live.
  await follow(t, 'Take a payment');
  await expect.poll(focused, soon).toBe('H2 Take a payment');
  await expect.poll(() => inView(button('Take payment')), soon).toBe(true);
  await amount('51');
  await page.getByRole('textbox', { name: 'Name', exact: true }).fill('Early Example');
  await button('Add customer').click();
  for (const text of ['51.00 EUR', 'Early Example']) {
    await row(text).getByText(/Stored\. It goes to HubSpot once live/).waitFor();
    expect(await row(text).getByRole('link').getAttribute('href')).toBe('#/go-live');
  }
  // Only what the visitor added: no change of the company's older records waits.
  expect(await page.locator('.sync').getByText(/Stored\./).count()).toBe(2);
  const says = activity.getByText(/stored and goes to HubSpot once live/);
  expect(await inView(says)).toBe(true);
  expect(await inView(page.locator('.feed'), 'li')).toBe(true);
  expect(await page.evaluate(SIDEWAYS)).toBe(0);
  await home(t, ['Take a payment']);

  await follow(t, 'Go live');
  await button('Run the remaining checks').click();
  await button('Record sign-off').waitFor({ timeout: 30_000 });
  // The test run has brought the first two over. This one comes after it, so it is go-live that lets it through.
  await t.goTo('Break it');
  await amount('54');
  await row('54.00 EUR').getByText(/Stored\. It goes to HubSpot once live/).waitFor();
  await t.goTo('Go-live');
  await page.getByLabel('Name of the person signing off').fill('Ada Example');
  await button('Record sign-off').click();
  await button('Go live').click();
  const on = page.locator('main').getByRole('link', { name: 'Break it' });
  await on.waitFor();
  await expect.poll(focused, soon).toBe('A Break it');
  await page.keyboard.press('Enter');
  for (const text of ['54.00 EUR', '51.00 EUR', 'Early Example']) {
    await row(text).getByText('In sync').waitFor({ timeout: 30_000 });
    expect(await row(text).getByText(/Stored\./).count()).toBe(0);
  }
  expect(await says.count()).toBe(0);

  await home(t, ['Go live', 'Take a payment']);
  await follow(t, 'Take a payment');
  await amount('52');
  await row('52.00 EUR').getByText('In sync').waitFor({ timeout: 30_000 });

  await home(t, ['Go live', 'Take a payment']);
  await follow(t, 'Break it');
  await expect.poll(focused, soon).toBe('H2 Faults');
  await button('HubSpot down: off').click();
  await button('HubSpot down: on').waitFor();
  await amount('53');
  // An incident counts as read when one is on the screen, and not because the page was opened.
  await page.route('**/api/incidents', (r) => r.fulfill({ json: [] }));
  await home(t, ['Go live', 'Take a payment', 'Break it']);
  await follow(t, 'Read the incident');
  await page.getByText(/^No incidents so far/).waitFor();
  await home(t, ['Go live', 'Take a payment', 'Break it']);
  await page.unroute('**/api/incidents');
  await follow(t, 'Read the incident');
  await page.getByRole('article').waitFor({ timeout: 30_000 });
  await home(t, STEPS);
  await page.reload();
  await home(t, STEPS);

  // They were done in this demo. The next one starts from the beginning.
  await visitor.context.clearCookies();
  await page.reload();
  await home(t, []);
});

test('on a phone one tap leads from the forms to the faults and one back, with the keyboard too, and held sideways it shows the newest line of Activity', { timeout: 120_000 }, async () => {
  const t = await (await demo.visitor(PHONE)).tab('break-it');
  const { page, button, focused } = t;
  const there = button('Go to the faults');
  const back = button('Back to the forms');
  await there.waitFor();
  const atFaults = async () => {
    await expect.poll(focused, soon).toBe('H2 Faults');
    await expect.poll(async () => [await inView(page.getByRole('heading', { name: 'Faults' })), await inView(back), await inView(button('Duplicate webhook: off'))], soon).toEqual([true, true, true]);
  };
  const atForms = async () => {
    await expect.poll(focused, soon).toBe('BUTTON Go to the faults');
    await expect.poll(async () => [await inView(there), await inView(button('Add customer'))], soon).toEqual([true, true]);
  };
  // From whichever form was used, and from the last of the faults: neither has to be looked for.
  for (const form of ['Add customer', 'Take payment', 'Save edit']) {
    await button(form).scrollIntoViewIfNeeded();
    expect(await inView(there), form).toBe(true);
  }
  await there.click();
  await atFaults();
  await page.locator('.faults button').last().scrollIntoViewIfNeeded();
  expect(await inView(back)).toBe(true);
  await back.click();
  await atForms();
  await page.keyboard.press('Enter');
  await atFaults();
  await page.keyboard.press('Tab');
  await page.keyboard.press('Enter');
  await atForms();
  // What the keyboard gets to is not under the button that stays at the top.
  await button('Save edit').focus();
  while (!/^BUTTON Go to the faults/.test(await focused())) {
    await page.keyboard.press('Shift+Tab');
    expect(await page.evaluate(`{ const b = document.activeElement.getBoundingClientRect(); document.activeElement.contains(document.elementFromPoint(b.left + b.width / 2, b.top + 3)); }`), await focused()).toBe(true);
  }
  expect(await page.evaluate(SIDEWAYS)).toBe(0);

  await page.setViewportSize({ width: 844, height: 390 });
  await button('Take payment').click();
  await page.locator('.feed li').first().getByText(/payment of 49\.00 EUR .* taken/).waitFor();
  await expect.poll(() => inView(page.locator('.feed'), 'li'), soon).toBe(true);
  expect(await inView(button('Take payment'))).toBe(true);
  expect(await page.evaluate(SIDEWAYS)).toBe(0);
});

test('on a phone what is wrong right now can be read in full at the forms and at the faults, beside the button that leads to the other part', { timeout: 120_000 }, async () => {
  const { context, tab } = await demo.visitor(PHONE);
  const { page, button, alerts } = await tab('break-it');
  const there = button('Go to the faults');
  const back = button('Back to the forms');
  const waking = page.getByText('No answer yet. The demo may be waking up, which takes about a minute.');
  const away = alerts.getByText(/^Problem: The demo cannot be reached just now/);
  const seen = async (...all: Parameters<typeof inView>[0][]) => expect.poll(() => Promise.all(all.map((it) => inView(it))), soon).toEqual(all.map(() => true));
  /** Goes to the other part and back by the buttons, and looks at every message there is in each place. */
  const readable = async (...messages: Parameters<typeof inView>[0][]) => {
    for (const form of ['Add customer', 'Take payment', 'Save edit']) {
      await button(form).evaluate((e: any) => e.scrollIntoView({ block: 'nearest' }));
      await seen(...messages, there, button(form));
    }
    await there.click();
    await seen(...messages, page.getByRole('heading', { name: 'Faults' }), back, button('Duplicate webhook: off'));
    await page.locator('.faults button').last().scrollIntoViewIfNeeded();
    await seen(...messages, back);
    await back.click();
    await seen(...messages, there, page.getByRole('heading', { name: 'Add a customer' }));
    // On the way down too, wherever the page is stopped: neither lies over the other.
    for (let y = 0; y < 900; y += 40) {
      await page.evaluate(`scrollTo(0, ${y})`);
      if (await page.evaluate(`document.querySelector('.now').getBoundingClientRect().top < 9`)) await seen(...messages, there);
    }
  };

  // The answer to a press takes long.
  const held: (() => Promise<void>)[] = [];
  await page.route('**/api/lab/payments', (r) => void held.push(() => r.continue()));
  await button('Take payment').click();
  await waking.waitFor();
  await seen(waking, button('Take payment'));
  await readable(waking);
  // Then the connection is lost as well, and then that is all that is wrong.
  await context.setOffline(true);
  await away.waitFor();
  await readable(away, waking);
  await context.setOffline(false);
  await away.waitFor({ state: 'detached' });
  await Promise.all(held.map((go) => go()));
  await waking.waitFor({ state: 'detached' });
  await context.setOffline(true);
  await away.waitFor();
  await readable(away);
  await context.setOffline(false);
  await away.waitFor({ state: 'detached' });
  // With nothing wrong the button is at the very top again.
  await button('Take payment').scrollIntoViewIfNeeded();
  await expect.poll(() => page.evaluate(`document.querySelector('#forms > .jump').getBoundingClientRect().top`), soon).toBe(0);
});

test('each check shows that it is under way and then its result, and afterwards the keyboard is on the next button, or on that of the check that failed', { timeout: 150_000 }, async () => {
  const { tab } = await demo.visitor();
  const { page, button, alerts, focused } = await tab('go-live');
  const titles = ['Credentials valid', 'Permissions checked', 'Required fields exist', 'Mapping valid', 'Dry run', 'Test run'];
  const mark = (title: string) => inOrder(page, title).locator('.mark');
  // Each check is held back until the page has been looked at.
  let answer: (() => void) | undefined;
  await page.route('**/api/golive/*/check', async (r) => {
    const response = await r.fetch();
    await new Promise<void>((done) => { answer = done; });
    await r.fulfill({ response });
  });
  await button('Run the remaining checks').focus();
  await page.keyboard.press('Enter');
  for (const [n, title] of titles.entries()) {
    await mark(title).getByText('Being checked', { exact: true }).waitFor();
    expect(await page.locator('.gates .mark').allInnerTexts()).toEqual(Array(n).fill('Passed').concat('Being checked', Array(7 - n).fill('Waiting')));
    await expect.poll(() => inView(mark(title)), soon).toBe(true);
    await expect.poll(() => answer, { timeout: 30_000 }).toBeDefined(); // the test run makes some 950 calls to the database
    const go = answer!;
    answer = undefined;
    go();
    await mark(title).getByText('Passed', { exact: true }).waitFor({ timeout: 1_000 });
  }
  await page.unroute('**/api/golive/*/check');
  await expect.poll(focused, soon).toBe('BUTTON Record sign-off');
  await page.getByLabel('Name of the person signing off').fill('Ada Example');
  const loaded = page.waitForResponse('**/api/golive'); // asked for after the sign-off: if it came after the check below, the button would go before it is pressed
  await page.keyboard.press('Enter');
  await expect.poll(focused, soon).toBe('BUTTON Go live');
  await (await loaded).finished();

  // Refused: the checklist has changed meanwhile, and the button goes with it.
  expect((await page.request.post(new URL('/api/golive/mapping/check', demo.address).href, { data: {} })).status()).toBe(200);
  await page.keyboard.press('Enter');
  await alerts.getByText('An earlier check has not passed yet.').waitFor();
  await expect.poll(focused, soon).toBe('BUTTON Run this check');
  expect(await inView(alerts)).toBe(true);
  expect(await inOrder(page, 'Dry run').getByRole('button').count()).toBe(1);

  // One that fails: its own button, also when it was not the one that was pressed.
  expect((await page.request.post(new URL('/api/lab/faults/auth_expired', demo.address).href, { data: {} })).status()).toBe(200);
  await page.keyboard.press('Enter');
  await mark('Dry run').getByText('Failed').waitFor();
  await expect.poll(focused, soon).toBe('BUTTON Run this check again');
  await button('Run the remaining checks').focus();
  await page.keyboard.press('Enter');
  await expect.poll(focused, soon).toBe('BUTTON Run this check again');
  // Put right, it passes, and the next one is on.
  expect((await page.request.post(new URL('/api/connections/hubspot/reconnect', demo.address).href, { data: {} })).status()).toBe(200);
  await page.keyboard.press('Enter');
  await mark('Dry run').getByText('Passed').waitFor();
  await expect.poll(focused, soon).toBe('BUTTON Run this check');
  expect(await inOrder(page, 'Test run').getByRole('button').count()).toBe(1);
});

test('a press on Go live while the page still loads after the sign-off does not lose the keyboard when it is refused', { timeout: 120_000 }, async () => {
  const { tab } = await demo.visitor();
  const { page, button, alerts, focused } = await tab('go-live');
  const check = async (gate: string) => expect((await page.request.post(new URL(`/api/golive/${gate}/check`, demo.address).href, { data: {} })).status(), gate).toBe(200);
  await button('Run the remaining checks').waitFor(); // the heading is there before the demo is
  for (const gate of ['credentials', 'permissions', 'required_fields', 'mapping', 'dry_run', 'test_run']) await check(gate);
  await page.reload();
  /** Holds the next answer to this address back until it is let go. The ones after it pass. */
  const hold = async (url: string) => {
    let letGo = () => {};
    const held = new Promise<void>((done) => { letGo = done; });
    let came = () => {};
    const answered = new Promise<void>((done) => { came = done; });
    let first = true;
    await page.route(url, async (r) => {
      if (!first) return r.continue();
      first = false;
      const response = await r.fetch();
      came();
      await held;
      await r.fulfill({ response });
    });
    return { answered, letGo };
  };

  await page.getByLabel('Name of the person signing off').fill('Ada Example');
  const list = await hold('**/api/golive');
  await page.keyboard.press('Enter');
  await expect.poll(focused, soon).toBe('BUTTON Go live');
  await list.answered;
  await check('mapping'); // in another tab, so going live is refused
  const live = await hold('**/api/golive/live/check');
  await page.keyboard.press('Enter');
  await live.answered;
  // The page is done with the sign-off only now, while Go live is under way.
  const loaded = page.waitForResponse('**/api/golive');
  list.letGo();
  await (await loaded).finished();
  await page.waitForTimeout(500);
  live.letGo();
  await alerts.getByText('An earlier check has not passed yet.').waitFor();
  await inOrder(page, 'Dry run').getByRole('button').waitFor();
  await expect.poll(focused, soon).toBe('BUTTON Run this check');
});
