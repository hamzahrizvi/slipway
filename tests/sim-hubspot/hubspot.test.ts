import { beforeEach, describe, expect, it } from 'vitest';
import { createHubSpotSim } from '../../src/sim/hubspot.ts';
import type { Clock, HttpRequest, HubSpotSim } from '../../src/core/types.ts';

let nowMs: number;
const clock: Clock = {
  now: () => new Date(nowMs),
  sleep: async (ms) => {
    nowMs += ms;
  },
};

let sim: HubSpotSim;
let token: string;

beforeEach(() => {
  nowMs = Date.UTC(2030, 0, 1);
  sim = createHubSpotSim({ clock, seed: 7 });
  token = sim.admin.issueToken();
});

async function call(method: HttpRequest['method'], path: string, body?: unknown, bearer: string | null = token) {
  const res = await sim.handle({
    method,
    url: `https://api.hubapi.com${path}`,
    headers: bearer === null ? {} : { authorization: `Bearer ${bearer}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, headers: res.headers, json: res.body ? JSON.parse(res.body) : null };
}

const uniqueProp = (name: string) => ({
  name,
  label: name,
  type: 'string',
  fieldType: 'text',
  groupName: 'contactinformation',
  hasUniqueValue: true,
});

const upsert = (type: string, idProperty: string, id: string, properties: Record<string, string> = {}) =>
  call('POST', `/crm/v3/objects/${type}/batch/upsert`, { inputs: [{ idProperty, id, properties }] });

describe('auth', () => {
  it.each([
    ['GET', '/crm/v3/properties/contacts', 'crm.schemas.contacts.read'],
    ['POST', '/crm/v3/properties/deals', 'crm.schemas.deals.write'],
    ['GET', '/crm/v3/objects/deals/1', 'crm.objects.deals.read'],
    ['POST', '/crm/v3/objects/contacts/search', 'crm.objects.contacts.read'],
    ['POST', '/crm/v3/objects/deals/batch/read', 'crm.objects.deals.read'],
    ['POST', '/crm/v3/objects/contacts/batch/upsert', 'crm.objects.contacts.write'],
    ['PATCH', '/crm/v3/objects/deals/1', 'crm.objects.deals.write'],
    ['PUT', '/crm/v4/objects/deals/1/associations/default/contacts/2', 'crm.objects.deals.write'],
    ['DELETE', '/crm/v4/objects/deals/1/associations/contacts/2', 'crm.objects.contacts.write'],
  ] as const)('%s %s requires %s before checking input', async (method, path, scope) => {
    const { json } = await call('POST', '/oauth/v2/private-apps/get/access-token-info');
    const restricted = sim.admin.issueToken(json.scopes.filter((s: string) => s !== scope));
    expect(await call(method, path, {}, restricted)).toMatchObject({ status: 403, json: { category: 'MISSING_SCOPES' } });
  });

  it('token info returns the hub and the scopes', async () => {
    const custom = sim.admin.issueToken(['crm.objects.contacts.read']);
    const res = await call('POST', '/oauth/v2/private-apps/get/access-token-info', { tokenKey: custom });
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({ userId: 1, appId: 1, scopes: ['crm.objects.contacts.read'] });
    expect(typeof res.json.hubId).toBe('number');
  });

  it('an unknown or missing token gets 401 INVALID_AUTHENTICATION', async () => {
    for (const bearer of ['nope', null]) {
      const res = await call('GET', '/crm/v3/properties/contacts', undefined, bearer);
      expect(res.status).toBe(401);
      expect(res.json).toMatchObject({ status: 'error', category: 'INVALID_AUTHENTICATION' });
      expect(typeof res.json.correlationId).toBe('string');
      expect(typeof res.json.message).toBe('string');
    }
    const info = await call('POST', '/oauth/v2/private-apps/get/access-token-info', { tokenKey: 'nope' }, 'nope');
    expect(info.json.category).toBe('INVALID_AUTHENTICATION');
  });

  it('a revoked token gets 401 EXPIRED_AUTHENTICATION on every endpoint', async () => {
    expect((await call('GET', '/crm/v3/properties/contacts')).status).toBe(200);
    sim.admin.revokeToken(token);
    const list = await call('GET', '/crm/v3/properties/contacts');
    expect(list.status).toBe(401);
    expect(list.json.category).toBe('EXPIRED_AUTHENTICATION');
    const info = await call('POST', '/oauth/v2/private-apps/get/access-token-info', { tokenKey: token });
    expect(info.status).toBe(401);
    expect(info.json.category).toBe('EXPIRED_AUTHENTICATION');
  });
});

describe('properties', () => {
  it('lists the default properties', async () => {
    const contacts = await call('GET', '/crm/v3/properties/contacts');
    expect(contacts.json.results.map((p: { name: string }) => p.name)).toEqual([
      'email',
      'firstname',
      'lastname',
      'phone',
      'city',
      'country',
    ]);
    expect(contacts.json.results[0].hasUniqueValue).toBe(true);
    const deals = await call('GET', '/crm/v3/properties/deals');
    expect(deals.json.results.map((p: { name: string }) => p.name)).toEqual([
      'dealname',
      'amount',
      'dealstage',
      'pipeline',
      'closedate',
      'deal_currency_code',
    ]);
  });

  it('creates a property once, then refuses the same name with 409', async () => {
    const created = await call('POST', '/crm/v3/properties/contacts', uniqueProp('stripe_customer_id'));
    expect(created.status).toBe(201);
    expect(created.json).toEqual({ ...uniqueProp('stripe_customer_id'), createdAt: '2030-01-01T00:00:00.000Z' });
    const again = await call('POST', '/crm/v3/properties/contacts', uniqueProp('stripe_customer_id'));
    expect(again.status).toBe(409);
    expect(again.json.category).toBe('CONFLICT');
    const list = await call('GET', '/crm/v3/properties/contacts');
    expect(list.json.results.filter((p: { name: string }) => p.name === 'stripe_customer_id')).toHaveLength(1);
    // Contact properties do not leak into deals.
    expect(sim.admin.snapshot().properties.deals.some((p) => p.name === 'stripe_customer_id')).toBe(false);
  });
});

describe('objects', () => {
  it.each([
    ['amount', 'twelve'], ['amount', 'Infinity'], ['closedate', 'never'], ['closedate', '2030-02-30'],
    ['dealstage', 'missing'], ['pipeline', 'other'], ['deal_currency_code', 'CAD'],
  ])('refuses %s = %s on insert and update without changing anything', async (name, value) => {
    await call('POST', '/crm/v3/properties/deals', uniqueProp('ref'));
    const wrong = { dealname: 'changed', [name]: value };
    const refusal = { status: 400, json: { category: 'VALIDATION_ERROR' } };
    expect(await upsert('deals', 'ref', 'pi_bad', wrong)).toMatchObject(refusal);
    expect(sim.admin.snapshot().deals).toEqual([]);
    const made = await upsert('deals', 'ref', 'pi_good', {
      amount: '12.50', closedate: '2030-01-02T12:00:00Z', dealstage: 'closedwon', pipeline: 'default', deal_currency_code: 'EUR',
    });
    const before = sim.admin.snapshot();
    nowMs++;
    expect(await call('PATCH', `/crm/v3/objects/deals/${made.json.results[0].id}`, { properties: wrong })).toMatchObject(refusal);
    expect(sim.admin.snapshot()).toEqual(before);
  });

  it('checks custom fields by type and accepts dates in milliseconds and ISO format', async () => {
    await call('POST', '/crm/v3/properties/contacts', { name: 'due', type: 'date' });
    await call('POST', '/crm/v3/properties/contacts', { name: 'total', type: 'number' });
    await call('POST', '/crm/v3/properties/contacts', { name: 'plan', type: 'enumeration', options: [{ value: 'basic' }] });
    const write = (props: Record<string, string>) => upsert('contacts', 'email', 'a@b.test', props);
    expect((await write({ due: 'not a date' })).status).toBe(400);
    expect((await write({ total: '0xFF' })).status).toBe(400);
    expect((await write({ plan: 'unknown' })).status).toBe(400);
    expect((await write({ due: String(nowMs), total: '-0.5', plan: 'basic' })).status).toBe(200);
    expect((await write({ due: '2030-01-01', total: '' })).status).toBe(200);
  });

  it('checks the whole batch for invalid values before writing any of it', async () => {
    await call('POST', '/crm/v3/properties/deals', uniqueProp('ref'));
    const res = await call('POST', '/crm/v3/objects/deals/batch/upsert', { inputs: [
      { idProperty: 'ref', id: 'pi_1', properties: { amount: '1.00' } },
      { idProperty: 'ref', id: 'pi_2', properties: { amount: 'two' } },
    ] });
    expect(res.status).toBe(400);
    expect(sim.admin.snapshot().deals).toEqual([]);
  });

  it('lists the currency options it accepts, including all five used by the score', async () => {
    const list = await call('GET', '/crm/v3/properties/deals');
    const currency = list.json.results.find((p: { name: string }) => p.name === 'deal_currency_code');
    const choices = currency.options.map((o: { value: string }) => o.value);
    expect(choices).toEqual(expect.arrayContaining(['EUR', 'USD', 'GBP', 'JPY', 'KWD']));
    await call('POST', '/crm/v3/properties/deals', uniqueProp('ref'));
    for (const code of choices) {
      expect((await upsert('deals', 'ref', 'pi_1', { deal_currency_code: code, closedate: String(nowMs) })).status).toBe(200);
    }
  });

  it('reads by unique field immediately, with null for existing empty fields and nothing for unknown ones', async () => {
    await call('POST', '/crm/v3/properties/deals', uniqueProp('ref'));
    const made = await upsert('deals', 'ref', 'pi_1');
    const id = made.json.results[0].id;
    const read = (idProperty: string) => call('POST', '/crm/v3/objects/deals/batch/read', {
      idProperty, inputs: [{ id: 'pi_1' }, { id: 'pi_no' }], properties: ['ref', 'amount', 'unknown'],
    });
    const got = await read('ref');
    expect(got.status).toBe(207);
    expect(got.json.results.map((r: { properties: unknown }) => r.properties)).toEqual([{ ref: 'pi_1', amount: null }]);
    expect(got.json.errors[0].context.ids).toEqual(['pi_no']);
    expect((await read('amount')).status).toBe(400);
    expect((await read('unknown')).json.message).toContain('PROPERTY_DOESNT_EXIST');
    expect((await call('GET', `/crm/v3/objects/deals/${id}?properties=amount,unknown`)).json.properties).toEqual({ amount: null });
    nowMs += 10_000;
    const search = await call('POST', '/crm/v3/objects/deals/search', { properties: ['deal_currency_code', 'unknown'] });
    expect(search.json.results[0].properties.deal_currency_code).toBeNull();
    expect(search.json.results[0].properties).not.toHaveProperty('unknown');
  });

  it('search waits ten seconds after creation and again after an edit, direct reads do not', async () => {
    const { id } = sim.admin.createContact({ city: 'Old' });
    const search = async () => (await call('POST', '/crm/v3/objects/contacts/search', { properties: ['city', 'phone'] })).json.results;
    nowMs += 9_999;
    expect(await search()).toEqual([]);
    nowMs++;
    expect(await search()).toMatchObject([{ id, properties: { city: 'Old', phone: null } }]);
    sim.admin.updateContact(id, { city: 'New' });
    nowMs += 9_999;
    expect(await search()).toEqual([]);
    expect((await call('GET', `/crm/v3/objects/contacts/${id}?properties=city,phone`)).json.properties).toEqual({ city: 'New', phone: null });
    nowMs++;
    expect(await search()).toMatchObject([{ id, properties: { city: 'New', phone: null } }]);
  });

  beforeEach(async () => {
    await call('POST', '/crm/v3/properties/contacts', uniqueProp('stripe_customer_id'));
  });

  it('upsert creates, then the same upsert updates: one object, increasing numeric ids', async () => {
    const first = await upsert('contacts', 'stripe_customer_id', 'cus_1', { email: 'a@b.test', firstname: 'Ada' });
    expect(first.status).toBe(200);
    expect(first.json.status).toBe('COMPLETE');
    expect(first.json.results[0]).toMatchObject({
      new: true,
      archived: false,
      properties: { stripe_customer_id: 'cus_1', email: 'a@b.test', firstname: 'Ada' },
      createdAt: '2030-01-01T00:00:00.001Z', // no two changes share a time, and the property was made first
    });

    nowMs += 5000;
    const second = await upsert('contacts', 'stripe_customer_id', 'cus_1', { email: 'a@b.test', firstname: 'Ada' });
    expect(second.json.results[0].new).toBe(false);
    expect(second.json.results[0].id).toBe(first.json.results[0].id);
    expect(second.json.results[0].createdAt).toBe('2030-01-01T00:00:00.001Z');
    expect(second.json.results[0].updatedAt).toBe('2030-01-01T00:00:05.000Z');
    expect(sim.admin.snapshot().contacts).toHaveLength(1);

    const other = await upsert('contacts', 'stripe_customer_id', 'cus_2', { email: 'c@d.test' });
    expect(other.json.results[0].id).toMatch(/^\d+$/);
    expect(Number(other.json.results[0].id)).toBeGreaterThan(Number(first.json.results[0].id));
  });

  it('upsert refuses an idProperty that is not unique', async () => {
    const res = await upsert('contacts', 'firstname', 'Ada');
    expect(res.status).toBe(400);
    expect(res.json.category).toBe('VALIDATION_ERROR');
    expect(sim.admin.snapshot().contacts).toHaveLength(0);
  });

  it('a unique property refuses a second object with the same value', async () => {
    const a = await upsert('contacts', 'stripe_customer_id', 'cus_1');
    const b = await upsert('contacts', 'stripe_customer_id', 'cus_2');
    const res = await call('PATCH', `/crm/v3/objects/contacts/${b.json.results[0].id}`, {
      properties: { stripe_customer_id: 'cus_1' },
    });
    expect(res.status).toBe(409);
    expect(res.json.message).toContain(`Existing ID: ${a.json.results[0].id}`);
    const kept = sim.admin.snapshot().contacts.find((c) => c.id === b.json.results[0].id);
    expect(kept?.properties.stripe_customer_id).toBe('cus_2');
  });

  it('upsert whose email belongs to another contact returns 409 with that id, and creates nothing', async () => {
    const before = sim.admin.createContact({ email: 'a@b.test', firstname: 'Old' });
    const res = await upsert('contacts', 'stripe_customer_id', 'cus_1', { email: 'a@b.test' });
    expect(res.status).toBe(409);
    expect(res.json).toMatchObject({
      status: 'error',
      category: 'CONFLICT',
      message: `Contact already exists. Existing ID: ${before.id}`,
    });
    expect(sim.admin.snapshot().contacts).toHaveLength(1);
  });

  it('PATCH updates an object, 404s on a missing one, and 400s on an unknown property', async () => {
    const made = await upsert('contacts', 'stripe_customer_id', 'cus_1', { city: 'Oldtown' });
    const id = made.json.results[0].id;

    const ok = await call('PATCH', `/crm/v3/objects/contacts/${id}`, { properties: { city: 'Newtown' } });
    expect(ok.status).toBe(200);
    expect(ok.json).toMatchObject({ id, properties: { city: 'Newtown', stripe_customer_id: 'cus_1' } });

    const missing = await call('PATCH', '/crm/v3/objects/contacts/999999', { properties: { city: 'X' } });
    expect(missing.status).toBe(404);
    expect(missing.json.status).toBe('error');

    const bad = await call('PATCH', `/crm/v3/objects/contacts/${id}`, { properties: { stripe_plan: 'pro', city: 'Z' } });
    expect(bad.status).toBe(400);
    expect(bad.json.category).toBe('VALIDATION_ERROR');
    expect(bad.json.message).toBe(
      'Property values were not valid: [{"isValid":false,"message":"Property \\"stripe_plan\\" does not exist","error":"PROPERTY_DOESNT_EXIST","name":"stripe_plan"}]',
    );
    // The refused write changed nothing.
    expect(sim.admin.snapshot().contacts[0]?.properties.city).toBe('Newtown');
  });

  it('writing an archived property returns PROPERTY_DOESNT_EXIST', async () => {
    expect((await upsert('contacts', 'stripe_customer_id', 'cus_1', { city: 'Oldtown' })).status).toBe(200);
    sim.admin.archiveProperty('contacts', 'city');
    const res = await upsert('contacts', 'stripe_customer_id', 'cus_1', { city: 'Newtown' });
    expect(res.status).toBe(400);
    expect(res.json.message).toContain('"error":"PROPERTY_DOESNT_EXIST","name":"city"');
    const list = await call('GET', '/crm/v3/properties/contacts');
    expect(list.json.results.some((p: { name: string }) => p.name === 'city')).toBe(false);

    // The same for the key property itself.
    sim.admin.archiveProperty('contacts', 'stripe_customer_id');
    const keyGone = await upsert('contacts', 'stripe_customer_id', 'cus_1');
    expect(keyGone.status).toBe(400);
    expect(keyGone.json.message).toContain('"error":"PROPERTY_DOESNT_EXIST","name":"stripe_customer_id"');
  });

  describe('an archived property that is put back', () => {
    const list = async () => (await call('GET', '/crm/v3/properties/contacts')).json.results as { name: string; createdAt?: string }[];
    const city = async (id: string) => (await call('GET', `/crm/v3/objects/contacts/${id}?properties=city,plan`)).json.properties;
    let old: string;
    let bare: string;
    beforeEach(async () => {
      await call('POST', '/crm/v3/properties/contacts', { ...uniqueProp('plan'), hasUniqueValue: false });
      old = (await upsert('contacts', 'email', 'a@b.test', { city: 'Oldtown', plan: 'gold' })).json.results[0].id;
      bare = (await upsert('contacts', 'email', 'c@d.test')).json.results[0].id;
      nowMs += 60_000;
      for (const name of ['city', 'plan']) sim.admin.archiveProperty('contacts', name);
      nowMs += 60_000;
    });

    it('restored: every record has its old value again, and the property its old creation date', async () => {
      expect(await city(old)).toEqual({});
      const gone = sim.admin.createContact({ email: 'e@f.test' });
      for (const name of ['city', 'plan', 'never_there']) sim.admin.restoreProperty('contacts', name);
      expect(await city(old)).toEqual({ city: 'Oldtown', plan: 'gold' });
      expect(await city(bare)).toEqual({ city: null, plan: null });
      expect(await city(gone.id)).toEqual({ city: null, plan: null });
      expect((await list()).find((p) => p.name === 'plan')!.createdAt).toBe('2030-01-01T00:00:00.001Z');
      expect((await list()).find((p) => p.name === 'city')).not.toHaveProperty('createdAt');
      expect((await list()).map((p) => p.name)).not.toContain('never_there');
      expect((await call('PATCH', `/crm/v3/objects/contacts/${old}`, { properties: { city: 'Newtown' } })).status).toBe(200);

      // Restoring what is there already changes nothing.
      sim.admin.restoreProperty('contacts', 'city');
      expect(await city(old)).toEqual({ city: 'Newtown', plan: 'gold' });
      expect((await list()).filter((p) => p.name === 'city')).toHaveLength(1);
    });

    it('made anew under the same name: empty on every record, with a new creation date, and the old one is not to be had back', async () => {
      await call('POST', '/crm/v3/properties/contacts', { ...uniqueProp('plan'), hasUniqueValue: false });
      sim.admin.restoreProperty('contacts', 'plan');
      expect(await city(old)).toEqual({ plan: null });
      expect((await list()).filter((p) => p.name === 'plan')).toMatchObject([{ createdAt: '2030-01-01T00:02:00.000Z' }]);
    });
  });

  it('batch read returns the records it has with the properties asked for, and names the ones it has not', async () => {
    const id = (await upsert('contacts', 'email', 'a@b.test', { city: 'Oldtown', firstname: 'Ada' })).json.results[0].id;
    const read = (ids: string[]) => call('POST', '/crm/v3/objects/contacts/batch/read', { inputs: ids.map((x) => ({ id: x })), properties: ['city'] });
    expect(await read([id])).toMatchObject({ status: 200, json: { status: 'COMPLETE' } });
    expect((await read([id])).json.results).toMatchObject([{ id, properties: { city: 'Oldtown' } }]);
    expect((await read([id])).json.results[0].properties).toEqual({ city: 'Oldtown' });
    const some = await read([id, '999']);
    expect(some.status).toBe(207);
    expect(some.json).toMatchObject({ results: [{ id }], numErrors: 1, errors: [{ category: 'OBJECT_NOT_FOUND', context: { ids: ['999'] } }] });
    expect((await read([])).status).toBe(400);
    expect((await read(Array(101).fill(id))).status).toBe(400);
  });

  it('batch read gives the history of a property, newest first: it comes back with a restored one, and one made anew has none', async () => {
    const made = await upsert('contacts', 'email', 'a@b.test', { city: 'Oldtown' });
    const { id } = made.json.results[0];
    sim.admin.updateContact(id, { city: 'Newtown' }); // at the same moment, and still told apart
    const latest = await upsert('contacts', 'email', 'a@b.test', { city: 'Newtown', firstname: 'Ada' }); // no change of the city
    const history = async () => (await call('POST', '/crm/v3/objects/contacts/batch/read', { inputs: [{ id }], propertiesWithHistory: ['city', 'none'] }))
      .json.results[0].propertiesWithHistory;
    const { city } = await history();
    expect(city).toMatchObject([{ value: 'Newtown', sourceType: 'CRM_UI' }, { value: 'Oldtown', sourceType: 'INTEGRATION' }]);
    const times = [latest.json.results[0].updatedAt, city[0].timestamp, city[1].timestamp];
    expect(times).toEqual([...new Set(times)].sort().reverse());
    sim.admin.archiveProperty('contacts', 'city');
    expect(await history()).toBeUndefined();
    sim.admin.restoreProperty('contacts', 'city');
    expect(await history()).toEqual({ city });
    sim.admin.archiveProperty('contacts', 'city');
    await call('POST', '/crm/v3/properties/contacts', { ...uniqueProp('city'), hasUniqueValue: false });
    expect(await history()).toEqual({ city: [] });
  });

  it('a renamed property keeps its values under the new name and refuses the old one', async () => {
    const made = await upsert('contacts', 'stripe_customer_id', 'cus_1', { city: 'Oldtown' });
    const id = made.json.results[0].id;
    sim.admin.renameProperty('contacts', 'city', 'town');
    expect(sim.admin.snapshot().contacts[0]?.properties).toMatchObject({ town: 'Oldtown' });
    expect(sim.admin.snapshot().contacts[0]?.properties).not.toHaveProperty('city');
    const old = await call('PATCH', `/crm/v3/objects/contacts/${id}`, { properties: { city: 'X' } });
    expect(old.status).toBe(400);
    expect(old.json.message).toContain('PROPERTY_DOESNT_EXIST');
    const renamed = await call('PATCH', `/crm/v3/objects/contacts/${id}`, { properties: { town: 'X' } });
    expect(renamed.status).toBe(200);
  });

  it('search finds objects by an EQ filter, and returns only the default properties and those asked for', async () => {
    await upsert('contacts', 'stripe_customer_id', 'cus_1', { email: 'a@b.test' });
    await upsert('contacts', 'stripe_customer_id', 'cus_2', { email: 'c@d.test' });
    const search = (value: string, properties?: string[]) =>
      call('POST', '/crm/v3/objects/contacts/search', {
        filterGroups: [{ filters: [{ propertyName: 'email', operator: 'EQ', value }] }],
        properties,
        limit: 10,
      });
    nowMs += 10_000;
    const hit = await search('a@b.test');
    expect(hit.status).toBe(200);
    expect(hit.json.total).toBe(1);
    expect(hit.json.results[0].properties).toEqual({ email: 'a@b.test' });
    expect((await search('a@b.test', ['stripe_customer_id'])).json.results[0].properties.stripe_customer_id).toBe('cus_1');
    const miss = await search('nobody@b.test');
    expect(miss.json).toEqual({ total: 0, results: [] });
  });

  it('associating a deal to a contact twice is harmless', async () => {
    await call('POST', '/crm/v3/properties/deals', { ...uniqueProp('stripe_payment_intent_id'), groupName: 'dealinformation' });
    const contact = await upsert('contacts', 'stripe_customer_id', 'cus_1');
    const deal = await upsert('deals', 'stripe_payment_intent_id', 'pi_1', { dealname: 'Order', amount: '12.50' });
    const contactId = contact.json.results[0].id;
    const dealId = deal.json.results[0].id;
    const path = `/crm/v4/objects/deals/${dealId}/associations/default/contacts/${contactId}`;
    for (let i = 0; i < 2; i++) {
      const res = await call('PUT', path);
      expect(res.status).toBe(200);
      expect(res.json).toEqual({});
    }
    expect(sim.admin.snapshot().associations).toEqual([{ dealId, contactId }]);
    const missing = await call('PUT', `/crm/v4/objects/deals/999999/associations/default/contacts/${contactId}`);
    expect(missing.status).toBe(404);
  });
});

describe('rate limit', () => {
  it('trips at the limit and recovers as the clock advances', async () => {
    sim.admin.setRateLimit(3);
    for (let i = 0; i < 3; i++) expect((await call('GET', '/crm/v3/properties/contacts')).status).toBe(200);

    const tripped = await call('GET', '/crm/v3/properties/contacts');
    expect(tripped.status).toBe(429);
    expect(tripped.json).toMatchObject({ status: 'error', category: 'RATE_LIMITS', policyName: 'TEN_SECONDLY_ROLLING' });
    expect(tripped.headers).toMatchObject({
      'x-hubspot-ratelimit-max': '3',
      'x-hubspot-ratelimit-remaining': '0',
      'x-hubspot-ratelimit-interval-milliseconds': '10000',
    });

    // The limit is per token.
    const other = sim.admin.issueToken();
    expect((await call('GET', '/crm/v3/properties/contacts', undefined, other)).status).toBe(200);

    nowMs += 9_999;
    expect((await call('GET', '/crm/v3/properties/contacts')).status).toBe(429);
    nowMs += 1;
    expect((await call('GET', '/crm/v3/properties/contacts')).status).toBe(200);
  });

  it('defaults to 100 per 10 seconds, and null restores the default', async () => {
    sim.admin.setRateLimit(1);
    sim.admin.setRateLimit(null);
    for (let i = 0; i < 100; i++) expect((await call('GET', '/crm/v3/properties/deals')).status).toBe(200);
    expect((await call('GET', '/crm/v3/properties/deals')).status).toBe(429);
  });
});

describe('admin', () => {
  it('snapshot returns deep copies', async () => {
    sim.admin.createContact({ email: 'a@b.test' });
    const snap = sim.admin.snapshot();
    snap.contacts[0]!.properties.email = 'changed@b.test';
    snap.contacts.pop();
    snap.properties.contacts.length = 0;
    const again = sim.admin.snapshot();
    expect(again.contacts[0]?.properties.email).toBe('a@b.test');
    expect(again.properties.contacts).toHaveLength(6);
  });

  it('createContact returns a copy and refuses a duplicate email', () => {
    const made = sim.admin.createContact({ email: 'a@b.test' });
    made.properties.email = 'changed@b.test';
    expect(sim.admin.snapshot().contacts[0]?.properties.email).toBe('a@b.test');
    expect(() => sim.admin.createContact({ email: 'a@b.test' })).toThrow(/Existing ID/);
  });

  it('an unknown route is a 404 error body', async () => {
    const res = await call('GET', '/crm/v3/nothing');
    expect(res.status).toBe(404);
    expect(res.json.status).toBe('error');
  });
});

describe('contact email case (lab M3)', () => {
  it('stores the email lower-cased and matches an existing contact whatever the case', async () => {
    const first = await upsert('contacts', 'email', 'ada@example.test');
    const second = await upsert('contacts', 'email', 'Ada@Example.test', { firstname: 'Ada' });
    expect(second.status).toBe(200);
    expect(second.json.results[0]).toMatchObject({ id: first.json.results[0].id, new: false, properties: { email: 'ada@example.test' } });
    expect(sim.admin.snapshot().contacts.map((c) => c.properties.email)).toEqual(['ada@example.test']);
  });
});
