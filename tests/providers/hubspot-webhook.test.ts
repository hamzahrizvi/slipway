import { createHash, createHmac } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import { readHubSpotChanges, verifyHubSpotSignature } from '../../src/providers/webhook.ts';
import { createHubSpotSim } from '../../src/sim/hubspot.ts';
import type { Clock, HttpRequest, HubSpotSim } from '../../src/core/types.ts';

const PLAIN = 'https://slipway.test/webhooks/hubspot';
const MINUTE = 60_000;

let nowMs: number;
const clock: Clock = { now: () => new Date(nowMs), sleep: async (ms) => void (nowMs += ms) };
let sim: HubSpotSim;
let secret: string;

beforeEach(() => {
  nowMs = Date.UTC(2030, 0, 1);
  sim = createHubSpotSim({ clock, seed: 7 });
});

/** What the simulated HubSpot sends to `url` for one new contact. */
function sent(url = PLAIN): HttpRequest {
  secret = sim.admin.registerWebhook(url).clientSecret;
  sim.admin.createContact({ firstname: 'Zoë' });
  return sim.admin.dueDeliveries()[0]!.request;
}
const check = (req: HttpRequest, key = secret, now = new Date(nowMs)) => verifyHubSpotSignature(req, key, now);
/** The same request with other headers. `undefined` takes one away. */
const having = (req: HttpRequest, headers: Record<string, string | undefined>): HttpRequest => ({
  ...req, headers: Object.fromEntries(Object.entries({ ...req.headers, ...headers }).filter(([, v]) => v !== undefined)) as Record<string, string>,
});
const no = (reason: string) => ({ ok: false, reason });
const V3 = 'x-hubspot-signature-v3';
const V1 = 'x-hubspot-signature';
const TIME = 'x-hubspot-request-timestamp';

describe('verifyHubSpotSignature, v3', () => {
  it.each([PLAIN, 'https://slipway.test/hooks%2Fhubspot?to=a%40b%2cc&q=%20x%25'])('accepts what the simulated HubSpot sends to %s', (url) => {
    expect(check(sent(url))).toEqual({ ok: true, timeChecked: true });
  });

  it('accepts a signature worked out with openssl, over an address with encoded characters', () => {
    const req: HttpRequest = {
      method: 'POST',
      url: 'https://slipway.test/webhooks/hubspot?to=a%40b%2Cc&q=%20x',
      headers: { [TIME]: '1893456000000', [V3]: 'BbA+AGonHIg7lbCK9F/5lncvKu0VQKNavsiVy3mAXOY=' },
      body: '[{"eventId":1,"objectId":101,"subscriptionType":"contact.propertyChange","propertyName":"firstname","propertyValue":"Zoë","occurredAt":1893455999000,"changeSource":"CRM_UI"}]',
    };
    expect(check(req, 'client-secret-fixed', new Date(1893456000000))).toEqual({ ok: true, timeChecked: true });
  });

  it('refuses a changed body, method, address or time, and another secret', () => {
    const req = sent();
    expect(check({ ...req, body: req.body!.replace('Zoë', 'Zoe') })).toEqual(no('bad_signature'));
    expect(check({ ...req, body: undefined })).toEqual(no('bad_signature'));
    expect(check({ ...req, method: 'PUT' })).toEqual(no('bad_signature'));
    expect(check({ ...req, url: `${PLAIN}?a=1` })).toEqual(no('bad_signature'));
    expect(check(having(req, { [TIME]: String(nowMs + 1) }))).toEqual(no('bad_signature'));
    expect(check(req, 'another-secret')).toEqual(no('bad_signature'));
  });

  it('refuses an empty secret even when the signatures match it', () => {
    const req = sent();
    const v3 = createHmac('sha256', '').update(`POST${PLAIN}${req.body}${nowMs}`).digest('base64');
    const v1 = createHash('sha256').update(req.body!).digest('hex');
    expect(check(having(req, { [V3]: v3 }), '')).toEqual(no('bad_signature'));
    expect(check(having(req, { [V3]: undefined, [V1]: v1 }), '')).toEqual(no('bad_signature'));
  });

  it.each([
    ['no signature at all', { [V3]: undefined, [V1]: undefined }],
    ['an empty v3', { [V3]: '' }],
    ['a v3 that is no base64 of 32 bytes', { [V3]: 'garbage' }],
    ['no time', { [TIME]: undefined }],
    ['a time that is no number', { [TIME]: 'soon' }],
  ])('calls it malformed: %s', (_name, headers) => {
    expect(check(having(sent(), headers))).toEqual(no('malformed'));
  });

  it('refuses a time more than five minutes off, before or after', () => {
    const req = sent();
    for (const off of [5 * MINUTE, -5 * MINUTE]) expect(check(req, secret, new Date(nowMs + off))).toEqual({ ok: true, timeChecked: true });
    for (const off of [5 * MINUTE + 1, -5 * MINUTE - 1]) expect(check(req, secret, new Date(nowMs + off))).toEqual(no('stale_timestamp'));
    expect(check(req, 'another-secret', new Date(nowMs + 9 * MINUTE))).toEqual(no('bad_signature')); // the signature comes first
  });
});

describe('verifyHubSpotSignature, the older v1', () => {
  it('is accepted when there is no v3, and says that the time was not checked', () => {
    const req = having(sent(), { [V3]: undefined });
    expect(check(req)).toEqual({ ok: true, timeChecked: false });
    expect(check(req, secret, new Date(nowMs + 86_400_000))).toEqual({ ok: true, timeChecked: false });
    expect(check(having(req, { [TIME]: undefined }))).toEqual({ ok: true, timeChecked: false });
  });

  it("accepts the example on HubSpot's own page", () => {
    const req: HttpRequest = {
      method: 'POST',
      url: PLAIN,
      headers: { 'x-hubspot-signature-version': 'v1', [V1]: '232db2615f3d666fe21a8ec971ac7b5402d33b9a925784df3ca654d05f4817de' },
      body: '[{"eventId":1,"subscriptionId":12345,"portalId":62515,"occurredAt":1564113600000,"subscriptionType":"contact.creation","attemptNumber":0,"objectId":123,"changeSource":"CRM","changeFlag":"NEW","appId":54321}]',
    };
    expect(check(req, 'yyyyyyyy-yyyy-yyyy-yyyy-yyyyyyyyyyyy')).toEqual({ ok: true, timeChecked: false });
  });

  it('refuses a changed body, another secret and an unreadable one', () => {
    const req = having(sent(), { [V3]: undefined });
    expect(check({ ...req, body: req.body!.replace('Zoë', 'Zoe') })).toEqual(no('bad_signature'));
    expect(check(req, 'another-secret')).toEqual(no('bad_signature'));
    for (const v1 of ['', 'garbage']) expect(check(having(req, { [V1]: v1 }))).toEqual(no('malformed'));
  });

  it('does not count when v3 is there: a wrong, unreadable or old v3 beside a right v1 is refused', () => {
    const req = sent();
    const wrong = createHmac('sha256', 'another-secret').update('x').digest('base64');
    expect(check(having(req, { [V3]: wrong }))).toEqual(no('bad_signature'));
    expect(check(having(req, { [V3]: '' }))).toEqual(no('malformed'));
    expect(check(req, secret, new Date(nowMs + 6 * MINUTE))).toEqual(no('stale_timestamp'));
  });
});

describe('readHubSpotChanges', () => {
  /** The next delivery of the simulated HubSpot, checked and read. */
  function delivered() {
    const due = sim.admin.dueDeliveries();
    expect(due).toHaveLength(1);
    expect(check(due[0]!.request)).toMatchObject({ ok: true });
    sim.admin.reportDelivery(due[0]!.deliveryId, 200);
    return readHubSpotChanges(due[0]!.request.body!);
  }
  const event = (more: object = {}) => ({ objectId: 5, subscriptionType: 'contact.creation', occurredAt: 1_000, changeSource: 'CRM_UI', ...more });

  it('an add, an edit, a merge and a deletion', async () => {
    secret = sim.admin.registerWebhook(PLAIN).clientSecret;
    const a = sim.admin.createContact({ firstname: 'Ada' }).id;
    const by = 'person';
    expect(delivered()).toEqual({ ok: true, changes: [
      { contactId: a, kind: 'created', at: new Date(nowMs), by },
      { contactId: a, kind: 'edited', field: 'firstname', at: new Date(nowMs), by },
    ] });
    const b = sim.admin.createContact({}).id;
    delivered();

    // An app's edit and a merge share a delivery.
    const token = sim.admin.issueToken();
    await sim.handle({
      method: 'PATCH', url: `https://api.hubapi.com/crm/v3/objects/contacts/${a}`,
      headers: { authorization: `Bearer ${token}` }, body: '{"properties":{"city":"Leeds"}}',
    });
    const edited = new Date(nowMs);
    nowMs += 1_000;
    sim.admin.mergeContacts(a, b);
    expect(delivered()).toEqual({ ok: true, changes: [
      { contactId: a, kind: 'edited', field: 'city', at: edited, by: 'app' },
      { contactId: a, kind: 'merged', goneIds: [b], at: new Date(nowMs), by },
    ] });

    sim.admin.deleteContact(a);
    expect(delivered()).toEqual({ ok: true, changes: [{ contactId: a, kind: 'deleted', at: new Date(nowMs), by }] });
  });

  it('leaves out a kind it does not know, and only that', () => {
    const body = JSON.stringify([
      event(), { subscriptionType: 'contact.associationChange', fromObjectId: 1 }, event({ subscriptionType: 'deal.creation' }),
      event({ subscriptionType: 'toString' }), event({ objectId: 6, subscriptionType: 'contact.deletion' }),
    ]);
    expect(readHubSpotChanges(body)).toMatchObject({ ok: true, changes: [{ contactId: '5', kind: 'created' }, { contactId: '6', kind: 'deleted' }] });
    expect(readHubSpotChanges('[]')).toEqual({ ok: true, changes: [] });
  });

  it("reads the kind under eventType too, as in the guide's example, and a source it does not know as neither", () => {
    const { subscriptionType, ...rest } = event({ changeSource: 'IMPORT' });
    expect(readHubSpotChanges(JSON.stringify([{ ...rest, eventType: subscriptionType }]))).toEqual({
      ok: true, changes: [{ contactId: '5', kind: 'created', at: new Date(1_000), by: 'unknown' }],
    });
  });

  it('a merge that made a new contact: both of the old ones went away', () => {
    const merge = { subscriptionType: 'contact.merge', primaryObjectId: 5, mergedObjectIds: [6, 7] };
    expect(readHubSpotChanges(JSON.stringify([event({ ...merge, newObjectId: 9 })]))).toMatchObject({ changes: [{ contactId: '9', goneIds: ['5', '6', '7'] }] });
    expect(readHubSpotChanges(JSON.stringify([event({ ...merge, newObjectId: 5 })]))).toMatchObject({ changes: [{ contactId: '5', goneIds: ['6', '7'] }] });
  });

  it.each([
    ['not JSON', 'hello'], ['empty', ''], ['no list', '{}'], ['null', 'null'], ['a list of something else', '[1]'], ['a null in it', '[null]'],
    ['an event without a kind', JSON.stringify([event({ subscriptionType: undefined })])],
    ['no contact', JSON.stringify([event({ objectId: undefined })])],
    ['a contact that is no id', JSON.stringify([event({ objectId: '../7' })])],
    ['no time', JSON.stringify([event({ occurredAt: undefined })])],
    ['a time in words', JSON.stringify([event({ occurredAt: '2030-01-01' })])],
    ['a time that is no date', JSON.stringify([event({ occurredAt: 1e300 })])],
    ['an edit without a field', JSON.stringify([event({ subscriptionType: 'contact.propertyChange' })])],
    ['a merge without the ids', JSON.stringify([event({ subscriptionType: 'contact.merge', primaryObjectId: 5 })])],
  ])('refuses a body as malformed: %s', (_name, body) => {
    expect(readHubSpotChanges(body)).toEqual(no('malformed'));
  });
});
