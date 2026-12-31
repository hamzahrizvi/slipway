import { createHash, createHmac } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import { createHubSpotSim } from '../../src/sim/hubspot.ts';
import type { Clock, HttpRequest, HubSpotSim } from '../../src/core/types.ts';

const URL_ = 'https://slipway.test/webhooks/hubspot';
const DAY_MS = 86_400_000;

let nowMs: number;
const clock: Clock = { now: () => new Date(nowMs), sleep: async (ms) => void (nowMs += ms) };
let sim: HubSpotSim;
let token: string;

beforeEach(() => {
  nowMs = Date.UTC(2030, 0, 1);
  sim = createHubSpotSim({ clock, seed: 7 });
  token = sim.admin.issueToken();
});

async function call(method: HttpRequest['method'], path: string, body: unknown) {
  const res = await sim.handle({
    method, url: `https://api.hubapi.com${path}`, headers: { authorization: `Bearer ${token}` }, body: JSON.stringify(body),
  });
  return { status: res.status, json: JSON.parse(res.body) };
}
const upsert = (email: string, properties: Record<string, string> = {}) =>
  call('POST', '/crm/v3/objects/contacts/batch/upsert', { inputs: [{ idProperty: 'email', id: email, properties }] });
const patch = (id: string, properties: Record<string, string | null>) => call('PATCH', `/crm/v3/objects/contacts/${id}`, { properties });

const eventsIn = (request: HttpRequest): Record<string, unknown>[] => JSON.parse(request.body!);
/** Everything due now, answered with a 200. */
function received() {
  return sim.admin.dueDeliveries().flatMap((d) => {
    sim.admin.reportDelivery(d.deliveryId, 200);
    return eventsIn(d.request);
  });
}
/** Only what a test is about: the kind, the contact, and the field with its value. */
const brief = (events: Record<string, unknown>[]) =>
  events.map((e) => [e.subscriptionType, e.objectId, ...('propertyName' in e ? [e.propertyName, e.propertyValue] : [])]);

describe('what is reported', () => {
  it('a person adding, editing, merging and deleting contacts', () => {
    sim.admin.registerWebhook(URL_);
    const a = sim.admin.createContact({ email: 'Ada@quillfern.test', firstname: 'Ada' });
    const b = sim.admin.createContact({ email: 'bo@quillfern.test' });
    expect(brief(received())).toEqual([
      ['contact.creation', Number(a.id)],
      ['contact.propertyChange', Number(a.id), 'email', 'ada@quillfern.test'],
      ['contact.propertyChange', Number(a.id), 'firstname', 'Ada'],
      ['contact.creation', Number(b.id)],
      ['contact.propertyChange', Number(b.id), 'email', 'bo@quillfern.test'],
    ]);

    expect(sim.admin.updateContact(a.id, { firstname: 'Adele', city: 'Leeds' }).properties).toMatchObject({ firstname: 'Adele', city: 'Leeds' });
    const edits = received();
    expect(brief(edits)).toEqual([
      ['contact.propertyChange', Number(a.id), 'firstname', 'Adele'],
      ['contact.propertyChange', Number(a.id), 'city', 'Leeds'],
    ]);
    expect(edits[0]).toMatchObject({ changeSource: 'CRM_UI' });

    sim.admin.mergeContacts(a.id, b.id);
    const merged = received();
    expect(brief(merged)).toEqual([['contact.merge', Number(a.id)]]);
    expect(merged[0]).toMatchObject({ primaryObjectId: Number(a.id), mergedObjectIds: [Number(b.id)], numberOfPropertiesMoved: 0 });

    sim.admin.deleteContact(a.id);
    expect(brief(received())).toEqual([['contact.deletion', Number(a.id)]]);
    expect(sim.admin.snapshot().contacts).toEqual([]);
  });

  it('our own writes through the API, creating and changing', async () => {
    sim.admin.registerWebhook(URL_);
    const id = (await upsert('ada@quillfern.test', { firstname: 'Ada' })).json.results[0].id;
    await upsert('ada@quillfern.test', { firstname: 'Adele' });
    await patch(id, { firstname: null });
    const events = received();
    expect(brief(events)).toEqual([
      ['contact.creation', Number(id)],
      ['contact.propertyChange', Number(id), 'firstname', 'Ada'],
      ['contact.propertyChange', Number(id), 'email', 'ada@quillfern.test'],
      ['contact.propertyChange', Number(id), 'firstname', 'Adele'],
      ['contact.propertyChange', Number(id), 'firstname', ''],
    ]);
    expect(new Set(events.map((e) => e.changeSource))).toEqual(new Set(['INTEGRATION']));
  });

  it('nothing for a value that was already there, a refused write, or a deal', async () => {
    const a = sim.admin.createContact({ email: 'ada@quillfern.test', firstname: 'Ada' });
    const b = sim.admin.createContact({ email: 'bo@quillfern.test' });
    sim.admin.registerWebhook(URL_);
    await patch(a.id, { firstname: 'Ada', city: '' });
    expect((await patch(b.id, { email: 'ada@quillfern.test', city: 'Leeds' })).status).toBe(409);
    expect((await patch(b.id, { no_such_field: 'x', city: 'Leeds' })).status).toBe(400);
    expect(() => sim.admin.updateContact(b.id, { email: 'ada@quillfern.test' })).toThrow(/Existing ID/);
    await call('POST', '/crm/v3/properties/deals', { name: 'ref', hasUniqueValue: true });
    await call('POST', '/crm/v3/objects/deals/batch/upsert', { inputs: [{ idProperty: 'ref', id: 'r1', properties: { dealname: 'Order' } }] });
    expect(received()).toEqual([]);
  });

  it('a deleted contact takes its links to deals with it, and an unknown contact is refused', async () => {
    const a = sim.admin.createContact({ email: 'ada@quillfern.test' });
    await call('POST', '/crm/v3/properties/deals', { name: 'ref', hasUniqueValue: true });
    const deal = await call('POST', '/crm/v3/objects/deals/batch/upsert', { inputs: [{ idProperty: 'ref', id: 'r1', properties: {} }] });
    await call('PUT', `/crm/v4/objects/deals/${deal.json.results[0].id}/associations/default/contacts/${a.id}`, {});
    expect(sim.admin.snapshot().associations).toHaveLength(1);
    sim.admin.deleteContact(a.id);
    expect(sim.admin.snapshot().associations).toEqual([]);

    sim.admin.registerWebhook(URL_);
    const b = sim.admin.createContact({ email: 'bo@quillfern.test' });
    received();
    expect(() => sim.admin.deleteContact(a.id)).toThrow(/No such contact/);
    expect(() => sim.admin.updateContact(a.id, { city: 'Leeds' })).toThrow(/No such contact/);
    expect(() => sim.admin.mergeContacts(b.id, a.id)).toThrow(/No such contact/);
    expect(() => sim.admin.mergeContacts(b.id, b.id)).toThrow(/itself/);
    expect(received()).toEqual([]);
  });
});

describe('how it is sent', () => {
  it('has the documented fields and nothing else', () => {
    sim.admin.registerWebhook(URL_);
    const { id } = sim.admin.createContact({ email: 'ada@quillfern.test' });
    const [creation, change] = received();
    const common = { objectId: Number(id), changeSource: 'CRM_UI', portalId: 10_007, appId: 1, occurredAt: nowMs, attemptNumber: 0 };
    expect(creation).toEqual({ ...common, eventId: expect.any(Number), subscriptionId: expect.any(Number), subscriptionType: 'contact.creation' });
    expect(change).toEqual({
      ...common, eventId: expect.any(Number), subscriptionId: expect.any(Number),
      subscriptionType: 'contact.propertyChange', propertyName: 'email', propertyValue: 'ada@quillfern.test',
    });
    expect(change!.subscriptionId).not.toBe(creation!.subscriptionId);
  });

  it('is signed with the app secret, in the v3 way and the older v1 way, at the moment it is sent', () => {
    // The address is signed decoded, as the documentation says.
    const { clientSecret } = sim.admin.registerWebhook('https://slipway.test/hooks%2Fhubspot?to=a%40b');
    sim.admin.createContact({ email: 'zoë@quillfern.test' });
    nowMs += 1_234;
    const { request } = sim.admin.dueDeliveries()[0]!;
    expect(request).toMatchObject({ method: 'POST', url: 'https://slipway.test/hooks%2Fhubspot?to=a%40b' });
    expect(request.headers).toEqual({
      'content-type': 'application/json',
      'x-hubspot-request-timestamp': String(nowMs),
      'x-hubspot-signature-v3': createHmac('sha256', clientSecret)
        .update(`POSThttps://slipway.test/hooks/hubspot?to=a@b${request.body}${nowMs}`).digest('base64'),
      'x-hubspot-signature-version': 'v1',
      'x-hubspot-signature': createHash('sha256').update(clientSecret + request.body).digest('hex'),
    });
  });

  it('several changes share a delivery, a hundred at most', () => {
    sim.admin.registerWebhook(URL_);
    for (let i = 0; i < 60; i++) sim.admin.createContact({ email: `c${i}@quillfern.test` }); // two events each
    const due = sim.admin.dueDeliveries();
    expect(due.map((d) => eventsIn(d.request).length)).toEqual([100, 20]);
    expect(new Set(due.flatMap((d) => eventsIn(d.request).map((e) => e.eventId))).size).toBe(120);
  });

  it('a delivery not answered with a 2xx comes again later with the same events, until it is', () => {
    sim.admin.registerWebhook(URL_);
    sim.admin.createContact({ email: 'ada@quillfern.test' });
    const first = sim.admin.dueDeliveries()[0]!;
    expect(sim.admin.dueDeliveries()).toEqual([]); // on its way, not sent twice
    for (const [i, answer] of ([500, 302, 'failed', 404] as const).entries()) {
      sim.admin.reportDelivery(first.deliveryId, answer);
      expect(sim.admin.dueDeliveries()).toEqual([]);
      nowMs += DAY_MS;
      const again = sim.admin.dueDeliveries();
      expect(again.map((d) => d.deliveryId)).toEqual([first.deliveryId]);
      expect(eventsIn(again[0]!.request)).toEqual(eventsIn(first.request).map((e) => ({ ...e, attemptNumber: i + 1 })));
    }
    sim.admin.reportDelivery(first.deliveryId, 204);
    nowMs += DAY_MS;
    expect(sim.admin.dueDeliveries()).toEqual([]);
  });

  it('gives a delivery up after ten retries spread over a day', () => {
    sim.admin.registerWebhook(URL_);
    sim.admin.createContact({ email: 'ada@quillfern.test' });
    const start = nowMs;
    let last = 0;
    let sent = 0;
    for (; nowMs < start + 2 * DAY_MS; nowMs += 10_000) {
      for (const d of sim.admin.dueDeliveries()) {
        sent++;
        last = nowMs;
        sim.admin.reportDelivery(d.deliveryId, 503);
      }
    }
    expect(sent).toBe(11);
    expect(last - start).toBeGreaterThan(DAY_MS / 2);
    expect(last - start).toBeLessThanOrEqual(DAY_MS);
  });

  it('nothing is sent without a listener, and nothing from before it was registered', async () => {
    const a = sim.admin.createContact({ email: 'ada@quillfern.test' });
    await patch(a.id, { city: 'Leeds' });
    expect(sim.admin.dueDeliveries()).toEqual([]);
    sim.admin.registerWebhook(URL_);
    expect(sim.admin.dueDeliveries()).toEqual([]);
    await patch(a.id, { city: 'York' });
    expect(brief(received())).toEqual([['contact.propertyChange', Number(a.id), 'city', 'York']]);
  });
});

describe('contacts changed since a moment', () => {
  const since = (ms: number, more: Record<string, unknown> = {}) =>
    call('POST', '/crm/v3/objects/contacts/search', {
      filterGroups: [{ filters: [{ propertyName: 'lastmodifieddate', operator: 'GTE', value: String(ms) }] }],
      sorts: [{ propertyName: 'lastmodifieddate', direction: 'ASCENDING' }],
      ...more,
    });
  const ids = (res: { json: { results: { id: string }[] } }) => res.json.results.map((r) => r.id);

  it('every change moves the time, and it can be read back', async () => {
    const start = nowMs;
    const [a, b, c, d] = ['a', 'b', 'c', 'd'].map((n) => sim.admin.createContact({ email: `${n}@quillfern.test` }).id) as [string, string, string, string];
    nowMs = start + 1_000;
    sim.admin.mergeContacts(c, d);
    nowMs = start + 2_000;
    await patch(a, { city: 'Leeds' });
    nowMs = start + 3_000;
    sim.admin.updateContact(b, { city: 'York' });
    nowMs += 10_000;

    expect(ids(await since(start))).toEqual([c, a, b]);
    expect(ids(await since(start + 2_000))).toEqual([a, b]); // the moment itself is included
    expect(ids(await since(start + 2_001))).toEqual([b]);
    expect((await since(start + 3_001)).json).toEqual({ total: 0, results: [] });

    const when = new Date(start + 2_000).toISOString();
    const found = (await since(start + 2_000, { properties: ['lastmodifieddate', 'city'] })).json.results[0];
    expect(found).toMatchObject({ id: a, updatedAt: when, properties: { lastmodifieddate: when, city: 'Leeds' } });
    const got = await sim.handle({
      method: 'GET', url: `https://api.hubapi.com/crm/v3/objects/contacts/${a}?properties=lastmodifieddate`, headers: { authorization: `Bearer ${token}` },
    });
    expect(JSON.parse(got.body).properties).toEqual({ lastmodifieddate: when });
  });

  it('comes in pages: ten unless asked otherwise, following paging.next.after', async () => {
    const start = nowMs;
    const made: string[] = [];
    for (let i = 0; i < 25; i++) made.push(sim.admin.createContact({ email: `c${i}@quillfern.test` }).id);
    // Changed in the opposite order, so the order of creation would be wrong.
    for (const id of [...made].reverse()) {
      nowMs += 1_000;
      await patch(id, { city: 'Leeds' });
    }
    nowMs += 10_000;
    const first = await since(start);
    expect(first.json.total).toBe(25);
    expect(first.json.results).toHaveLength(10);

    const seen: string[] = [];
    let after: string | undefined;
    do {
      const page = await since(start, { limit: 7, after });
      seen.push(...ids(page));
      after = page.json.paging?.next.after;
    } while (after);
    expect(seen).toEqual([...made].reverse());
  });

  it('refuses what it cannot do rather than answer wrongly', async () => {
    const filter = (operator: string, value: string) => ({ filterGroups: [{ filters: [{ propertyName: 'lastmodifieddate', operator, value }] }] });
    for (const wrong of [
      filter('GTE', 'yesterday'), filter('EQ', '1'), { limit: 201 }, { limit: 0 }, { after: 'x' }, { after: '9999' },
      { sorts: [{ propertyName: 'email', direction: 'ASCENDING' }] },
      { sorts: [{ propertyName: 'lastmodifieddate', direction: 'DESCENDING' }] },
    ]) {
      expect([wrong, (await since(0, wrong)).status]).toEqual([wrong, 400]);
    }
  });
});
