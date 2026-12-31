// "Which contacts changed since then?": the real HubSpot client against the simulated HubSpot, without the network.
import { describe, expect, it } from 'vitest';
import { createHubSpotClient } from '../../src/providers/hubspot.ts';
import { createHubSpotSim } from '../../src/sim/hubspot.ts';
import type { Attempt, HubSpotObject, Transport } from '../../src/core/types.ts';
import { makeClock, providerError } from './world.ts';

const LAG = 10_000; // how far the simulated search is behind
const ROUTE = 'POST /crm/v3/objects/contacts/search';

function setup() {
  const clock = makeClock();
  const sim = createHubSpotSim({ clock, seed: 7 });
  const token = sim.admin.issueToken();
  const attempts: Attempt[] = [];
  /** What happens in HubSpot right after the nth answer (from 1). */
  const afterAnswer: Record<number, () => void> = {};
  /** Contacts changed from `first` to `last` all have the time `first`. The simulator itself never gives two the same. */
  let tie: { first: number; last: number } | null = null;
  const transport: Transport = async (req) => {
    let body = req.body!;
    if (tie) {
      const { first, last } = tie;
      body = body.replace(/"value":"(\d+)"/, (all, ms) => (Number(ms) > first && Number(ms) <= last ? `"value":"${last + 1}"` : all));
    }
    const res = await sim.handle({ ...req, body });
    afterAnswer[attempts.length + 1]?.();
    if (!tie) return res;
    const { first, last } = tie;
    return {
      ...res,
      body: res.body.replace(/"(updatedAt|lastmodifieddate)":"([^"]+)"/g, (all, name, at) =>
        (Date.parse(at) >= first && Date.parse(at) <= last ? `"${name}":"${new Date(first).toISOString()}"` : all)),
    };
  };
  const client = createHubSpotClient({ transport, token, clock, onAttempt: (a) => void attempts.push(a) });
  const make = (n: number) => Array.from({ length: n }, (_, i) => sim.admin.createContact({ firstname: `C${i}` }));
  /** Makes n contacts that share one time. */
  function makeTied(n: number) {
    const made = make(n);
    tie = { first: Date.parse(made[0]!.updatedAt), last: Date.parse(made.at(-1)!.updatedAt) };
    return made;
  }
  /** Asks to the end. Only the last page may say from when to ask the next time. */
  async function changed(since: Date, properties: string[] = []) {
    const contacts: HubSpotObject[] = [];
    let next: Date | null = null;
    for await (const page of client.changedContacts(since, properties)) {
      expect(next).toBeNull();
      contacts.push(...page.contacts);
      next = page.next;
    }
    return { contacts, ids: contacts.map((c) => c.id), next: next! };
  }
  return { clock, sim, token, client, attempts, afterAnswer, make, makeTied, changed };
}
const ids = (contacts: { id: string }[]) => contacts.map((c) => c.id);

describe('contacts changed since a moment', () => {
  it('oldest change first, from that moment on, with the fields asked for', async () => {
    const { clock, sim, make, changed, attempts } = setup();
    const [a, b, c] = make(3) as [HubSpotObject, HubSpotObject, HubSpotObject];
    clock.advance(1_000);
    const since = clock.now();
    sim.admin.updateContact(c.id, { city: 'Leeds' });
    clock.advance(1_000);
    sim.admin.updateContact(a.id, { city: 'York' });
    clock.advance(LAG);
    const found = await changed(since, ['city', 'phone']);
    expect(found.ids).toEqual([c.id, a.id]);
    expect(found.ids).not.toContain(b.id);
    expect(found.contacts[0]!.properties).toMatchObject({ city: 'Leeds', phone: null });
    expect(attempts).toMatchObject([{ provider: 'hubspot', route: ROUTE, status: 200, errorClass: null }]);
  });

  it('all 10,250 of them, although one search ends at 10,000, page by page with an attempt for each call', async () => {
    const { clock, client, make, attempts } = setup();
    const since = clock.now();
    const made = make(10_250);
    clock.advance(60_000);
    const seen: string[] = [];
    let pages = 0;
    for await (const page of client.changedContacts(since, ['firstname'])) {
      expect(page.contacts.length).toBeLessThanOrEqual(200);
      expect(attempts).toHaveLength(++pages); // each page is asked for when it is wanted, not before
      seen.push(...ids(page.contacts));
    }
    expect(seen).toEqual(ids(made));
    expect(pages).toBeGreaterThan(51);
    expect(new Set(attempts.map((a) => `${a.route} ${a.status}`))).toEqual(new Set([`${ROUTE} 200`]));
  });

  it('250 that share one time across the edge of a page', async () => {
    const { clock, make, makeTied, changed } = setup();
    const since = clock.now();
    const made = [...make(150), ...makeTied(250), ...make(300)];
    clock.advance(60_000);
    const found = await changed(since);
    expect(found.ids).toEqual(ids(made));
    expect(new Set(found.contacts.slice(150, 400).map((c) => c.updatedAt)).size).toBe(1);
  });

  it('a contact that changes again while the pages are read comes again at the end, and no other is missed', async () => {
    const { clock, sim, make, changed, afterAnswer } = setup();
    const since = clock.now();
    const made = make(450);
    clock.advance(60_000);
    // One from the first page and one that was still to come.
    afterAnswer[1] = () => {
      for (const i of [3, 420]) sim.admin.updateContact(made[i]!.id, { city: 'Leeds' });
      clock.advance(LAG + 1_000);
    };
    const { contacts } = await changed(since, ['city']);
    expect(ids(contacts)).toEqual([...ids(made).filter((id) => id !== made[420]!.id), made[3]!.id, made[420]!.id]);
    expect(contacts.slice(-2).map((c) => c.properties.city)).toEqual(['Leeds', 'Leeds']);
  });

  it('when it is still out of the search at the last page, the next question has it', async () => {
    const { clock, sim, make, changed, afterAnswer } = setup();
    const since = clock.now();
    const made = make(450);
    clock.advance(60_000);
    afterAnswer[1] = () => void sim.admin.updateContact(made[420]!.id, { city: 'Leeds' });
    const first = await changed(since);
    expect(first.ids).toEqual(ids(made).filter((id) => id !== made[420]!.id));
    clock.advance(30_000);
    expect((await changed(first.next)).ids).toContain(made[420]!.id);
  });

  it.each(['changed', 'deleted'])('some of the 250 of one time are %s between their pages: the others move up and none is missed', async (what) => {
    const { clock, sim, makeTied, changed, afterAnswer } = setup();
    const since = clock.now();
    const made = makeTied(250);
    clock.advance(60_000);
    const gone = ids(made.slice(0, 60));
    afterAnswer[1] = () => {
      for (const id of gone) what === 'changed' ? sim.admin.updateContact(id, { city: 'Leeds' }) : sim.admin.deleteContact(id);
      clock.advance(LAG + 1_000);
    };
    expect((await changed(since)).ids).toEqual([...ids(made), ...(what === 'changed' ? gone : [])]);
  });

  it('when they move up again and again, this question ends and the next one begins at their time', async () => {
    const { clock, sim, makeTied, changed, afterAnswer, attempts } = setup();
    const since = clock.now();
    const made = makeTied(250);
    clock.advance(3_600_000);
    for (let i = 1; i <= 50; i++) afterAnswer[i] = () => void sim.admin.deleteContact(made[i]!.id);
    const first = await changed(since);
    expect(attempts.length).toBeLessThan(10);
    expect(first.next).toEqual(new Date(made[0]!.updatedAt));
    for (const i of Object.keys(afterAnswer)) delete afterAnswer[Number(i)];
    const second = await changed(first.next);
    const left = ids(sim.admin.snapshot().contacts);
    expect(second.ids).toEqual(left);
    expect(second.next).toEqual(new Date(clock.now().getTime() - 60_000));
  });

  it('a refusal is the usual error, on the first page and on a later one', async () => {
    const { clock, sim, token, make, changed, attempts } = setup();
    const since = clock.now();
    make(450);
    clock.advance(60_000);
    sim.admin.setRateLimit(2);
    expect(await providerError(changed(since))).toMatchObject({ status: 429, errorClass: 'rate_limit', retryAfterMs: 10_000 });
    expect(attempts.map((a) => [a.route, a.status, a.errorClass])).toEqual([[ROUTE, 200, null], [ROUTE, 200, null], [ROUTE, 429, 'rate_limit']]);
    sim.admin.revokeToken(token);
    expect(await providerError(changed(since))).toMatchObject({ provider: 'hubspot', status: 401, errorClass: 'auth' });
    expect(attempts.at(-1)).toMatchObject({ route: ROUTE, status: 401, errorClass: 'auth' });
  });
});

describe('from when to ask the next time', () => {
  it('is a minute before this question was asked, however long the pages took', async () => {
    const { clock, make, changed, afterAnswer } = setup();
    const since = clock.now();
    make(450);
    clock.advance(600_000);
    const asked = clock.now().getTime();
    afterAnswer[1] = () => clock.advance(120_000);
    expect((await changed(since)).next).toEqual(new Date(asked - 60_000));
    clock.advance(600_000);
    const quiet = await changed(clock.now());
    expect(quiet).toMatchObject({ ids: [], next: new Date(clock.now().getTime() - 60_000) });
  });

  it('a contact changed 3 seconds before a question is in the next one at the latest', async () => {
    const { clock, sim, make, changed } = setup();
    const [a] = make(1) as [HubSpotObject];
    clock.advance(60_000);
    const since = clock.now();
    sim.admin.updateContact(a.id, { city: 'Leeds' });
    clock.advance(3_000);
    const first = await changed(since, ['city']);
    expect(first.ids).toEqual([]); // the search is behind, which is what this is about
    clock.advance(30_000);
    const second = await changed(first.next, ['city']);
    expect(second.contacts).toMatchObject([{ id: a.id, properties: { city: 'Leeds' } }]);
    // Asked again soon after, it comes once more. A minute later it is over.
    expect((await changed(second.next)).ids).toEqual([a.id]);
    clock.advance(120_000);
    expect((await changed((await changed(second.next)).next)).ids).toEqual([]);
  });
});
