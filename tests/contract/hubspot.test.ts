// The real HubSpot client against the simulated HubSpot, over the network of this PC: do the two halves of the wire format fit?
import { describe, expect, it } from 'vitest';
import { fetchTransport } from '../../src/providers/fetch.ts';
import { createHubSpotClient } from '../../src/providers/hubspot.ts';
import { createHubSpotSim } from '../../src/sim/hubspot.ts';
import type { Attempt } from '../../src/core/types.ts';
import { makeClock, providerError, simServer } from './world.ts';

const serve = simServer();

function setup(scopes?: string[]) {
  const clock = makeClock();
  const sim = createHubSpotSim({ clock, seed: 7 });
  const token = sim.admin.issueToken(scopes);
  const attempts: Attempt[] = [];
  const client = createHubSpotClient({ transport: fetchTransport, baseUrl: serve(sim.handle), token, clock, onAttempt: (a) => void attempts.push(a) });
  return { clock, sim, token, client, attempts };
}

const PI_PROP = { name: 'stripe_payment_intent_id', label: 'Stripe payment', type: 'string', fieldType: 'text', groupName: 'dealinformation' } as const;

describe('hubspot client against the simulated HubSpot: every method', () => {
  it('getTokenInfo', async () => {
    const { client, attempts } = setup(['crm.objects.contacts.write', 'crm.objects.deals.write']);
    const info = await client.getTokenInfo();
    expect(typeof info.hubId).toBe('number');
    expect(info.scopes).toEqual(['crm.objects.contacts.write', 'crm.objects.deals.write']);
    expect(attempts).toMatchObject([
      { provider: 'hubspot', route: 'POST /oauth/v2/private-apps/get/access-token-info', status: 200, errorClass: null, code: null },
    ]);
  });

  it('listProperties', async () => {
    const { client } = setup();
    const contacts = await client.listProperties('contacts');
    expect(contacts.find((p) => p.name === 'email')).toMatchObject({ name: 'email', type: 'string', hasUniqueValue: true });
    const deals = await client.listProperties('deals');
    expect(deals.map((p) => p.name)).toContain('dealname');
    expect(deals.map((p) => p.name)).not.toContain('email');
  });

  it('createProperty (the simulator answers 201), then it is listed; a second create is a conflict', async () => {
    const { client, attempts } = setup();
    const made = await client.createProperty('deals', { ...PI_PROP, hasUniqueValue: true });
    expect(made).toMatchObject({ ...PI_PROP, hasUniqueValue: true });
    expect(attempts.at(-1)).toMatchObject({ route: 'POST /crm/v3/properties/deals', status: 201, errorClass: null });
    expect((await client.listProperties('deals')).find((p) => p.name === PI_PROP.name)).toMatchObject({ hasUniqueValue: true });

    const plain = await client.createProperty('contacts', { name: 'plan_tier', label: 'Plan', type: 'string', fieldType: 'text', groupName: 'contactinformation' });
    expect(plain.hasUniqueValue).toBe(false);

    const e = await providerError(client.createProperty('deals', PI_PROP));
    expect(e).toMatchObject({ status: 409, errorClass: 'conflict' });
  });

  it('get returns one object with only the properties asked for, and an unknown id is not_found', async () => {
    const { client } = setup();
    const { id } = await client.upsert('contacts', 'email', 'one@quillfern.test', { firstname: 'One', city: 'Leeds' });
    const got = await client.get('contacts', id, ['firstname', 'email']);
    expect(got).toMatchObject({ id, properties: { firstname: 'One', email: 'one@quillfern.test' } });
    expect(got.properties).not.toHaveProperty('city');
    expect((await providerError(client.get('contacts', '999999', ['email']))).errorClass).toBe('not_found');
  });

  it('getMany returns the objects that exist with only the properties asked for', async () => {
    const { client, attempts } = setup();
    const { id } = await client.upsert('contacts', 'email', 'one@quillfern.test', { firstname: 'One', city: 'Leeds' });
    const got = await client.getMany('contacts', [id, '999999'], ['firstname']);
    expect(got).toMatchObject([{ id, properties: { firstname: 'One' } }]);
    expect(got[0]!.properties).not.toHaveProperty('city');
    expect(attempts.at(-1)).toMatchObject({ route: 'POST /crm/v3/objects/contacts/batch/read', status: 207, errorClass: null });
  });

  it('getHistory returns the objects that exist with what the properties asked for have held, and an empty list for an empty one', async () => {
    const { client, attempts } = setup();
    const { id } = await client.upsert('contacts', 'email', 'one@quillfern.test', { firstname: 'One', city: 'Leeds' });
    const { updatedAt } = await client.upsert('contacts', 'email', 'one@quillfern.test', { firstname: 'Two', city: 'Leeds' });
    const got = await client.getHistory('contacts', [id, '999999'], ['firstname', 'phone']);
    expect(got).toMatchObject([{ id }]);
    expect(got[0]!.propertiesWithHistory).toMatchObject({ firstname: [{ value: 'Two', timestamp: updatedAt }, { value: 'One' }], phone: [] });
    expect(got[0]!.propertiesWithHistory).not.toHaveProperty('city');
    expect(attempts.at(-1)).toMatchObject({ route: 'POST /crm/v3/objects/contacts/batch/read', status: 207, errorClass: null });
  });

  it('get finds an object by a unique property of ours, and refuses one that is not unique', async () => {
    const { client } = setup();
    await client.createProperty('contacts', { name: 'shop_id', label: 'Shop', type: 'string', fieldType: 'text', groupName: 'contactinformation', hasUniqueValue: true });
    const { id } = await client.upsert('contacts', 'shop_id', 'shop/1 a', { firstname: 'One' });
    expect(await client.get('contacts', 'shop/1 a', ['firstname'], 'shop_id')).toMatchObject({ id, properties: { firstname: 'One' } });
    expect((await providerError(client.get('contacts', id, ['firstname'], 'shop_id'))).errorClass).toBe('not_found');
    expect((await providerError(client.get('contacts', 'One', ['firstname'], 'firstname'))).errorClass).toBe('validation');
  });

  it('upsert twice leaves one object', async () => {
    const { sim, client, attempts } = setup();
    const first = await client.upsert('contacts', 'email', 'ada@quillfern.test', { email: 'ada@quillfern.test', firstname: 'Ada' });
    expect(first.created).toBe(true);
    const second = await client.upsert('contacts', 'email', 'ada@quillfern.test', { email: 'ada@quillfern.test', firstname: 'Ada' });
    expect(second).toEqual({ id: first.id, created: false, updatedAt: expect.any(String), properties: { email: 'ada@quillfern.test', firstname: 'Ada' } });
    const { contacts } = sim.admin.snapshot();
    expect(contacts).toHaveLength(1);
    expect(contacts[0]).toMatchObject({ id: first.id, properties: { email: 'ada@quillfern.test', firstname: 'Ada' } });
    expect(attempts.map((a) => [a.route, a.status])).toEqual([
      ['POST /crm/v3/objects/contacts/batch/upsert', 200],
      ['POST /crm/v3/objects/contacts/batch/upsert', 200],
    ]);
  });

  it('upsert adopts a contact that was in the CRM before we connected', async () => {
    const { sim, client } = setup();
    const old = sim.admin.createContact({ email: 'old@quillfern.test', firstname: 'Old' });
    expect(await client.upsert('contacts', 'email', 'old@quillfern.test', { firstname: 'New' })).toEqual({ id: old.id, created: false, updatedAt: expect.any(String), properties: { email: 'old@quillfern.test', firstname: 'New' } });
    expect(sim.admin.snapshot().contacts).toHaveLength(1);
  });

  it('update changes the object; an unknown id is not_found', async () => {
    const { sim, client, attempts } = setup();
    const { id } = await client.upsert('contacts', 'email', 'up@quillfern.test', { email: 'up@quillfern.test', firstname: 'Before' });
    const updated = await client.update('contacts', id, { firstname: 'After' });
    expect(updated).toMatchObject({ id, properties: { email: 'up@quillfern.test', firstname: 'After' }, archived: false });
    expect(sim.admin.snapshot().contacts[0]!.properties.firstname).toBe('After');
    expect(attempts.at(-1)).toMatchObject({ route: 'PATCH /crm/v3/objects/contacts/:id', status: 200 });

    expect(await providerError(client.update('contacts', '999999', { firstname: 'x' }))).toMatchObject({ status: 404, errorClass: 'not_found' });
  });

  it('search finds by exact value', async () => {
    const { client, clock } = setup();
    const { id } = await client.upsert('contacts', 'email', 'find@quillfern.test', { email: 'find@quillfern.test' });
    await client.upsert('contacts', 'email', 'other@quillfern.test', { email: 'other@quillfern.test' });
    expect(await client.search('contacts', 'email', 'find@quillfern.test')).toEqual([]);
    clock.advance(10_000);
    const hits = await client.search('contacts', 'email', 'find@quillfern.test');
    expect(hits.map((h) => h.id)).toEqual([id]);
    expect(hits[0]!.properties.email).toBe('find@quillfern.test');
    expect(await client.search('contacts', 'email', 'nobody@quillfern.test')).toEqual([]);
  });

  it('associateDealToContact links a deal to a contact, twice without harm; a missing one is not_found', async () => {
    const { sim, client, attempts } = setup();
    await client.createProperty('deals', { ...PI_PROP, hasUniqueValue: true });
    const contact = await client.upsert('contacts', 'email', 'deal@quillfern.test', { email: 'deal@quillfern.test' });
    const deal = await client.upsert('deals', PI_PROP.name, 'pi_17', { [PI_PROP.name]: 'pi_17', dealname: 'Order 17' });
    expect(deal.created).toBe(true);
    expect(await client.upsert('deals', PI_PROP.name, 'pi_17', { [PI_PROP.name]: 'pi_17', dealname: 'Order 17' }))
      .toEqual({ id: deal.id, created: false, updatedAt: expect.any(String), properties: { [PI_PROP.name]: 'pi_17', dealname: 'Order 17' } });
    expect(sim.admin.snapshot().deals).toHaveLength(1);

    await client.associateDealToContact(deal.id, contact.id);
    await client.associateDealToContact(deal.id, contact.id);
    expect(sim.admin.snapshot().associations).toEqual([{ dealId: deal.id, contactId: contact.id }]);
    expect(attempts.at(-1)).toMatchObject({
      route: 'PUT /crm/v4/objects/deals/:dealId/associations/default/contacts/:contactId', status: 200, errorClass: null,
    });

    expect(await providerError(client.associateDealToContact(deal.id, '999999'))).toMatchObject({ status: 404, errorClass: 'not_found' });
  });
});

describe('hubspot client against the simulated HubSpot: how failures surface', () => {
  it('a revoked token is auth', async () => {
    const { sim, token, client, attempts } = setup();
    await client.listProperties('contacts');
    sim.admin.revokeToken(token);
    const e = await providerError(client.upsert('contacts', 'email', 'a@quillfern.test', { email: 'a@quillfern.test' }));
    expect(e).toMatchObject({ provider: 'hubspot', status: 401, errorClass: 'auth' });
    expect(JSON.stringify(e.detail ?? null)).not.toContain(token);
    expect(attempts.at(-1)).toMatchObject({ route: 'POST /crm/v3/objects/contacts/batch/upsert', status: 401, errorClass: 'auth' });
    expect(sim.admin.snapshot().contacts).toEqual([]);
    expect(await providerError(client.getTokenInfo())).toMatchObject({ status: 401, errorClass: 'auth' });
  });

  it('the rate limit is rate_limit with a wait, and calls work again after the wait', async () => {
    const { clock, sim, client, attempts } = setup();
    sim.admin.setRateLimit(2);
    await client.listProperties('contacts');
    await client.listProperties('contacts');
    const e = await providerError(client.listProperties('contacts'));
    expect(e).toMatchObject({ status: 429, errorClass: 'rate_limit' });
    expect(e.retryAfterMs).toBeGreaterThan(0);
    expect(e.retryAfterMs).toBeLessThanOrEqual(10_000);
    expect(attempts.at(-1)).toMatchObject({ status: 429, errorClass: 'rate_limit' });

    await clock.sleep(e.retryAfterMs!);
    expect(await client.listProperties('contacts')).not.toHaveLength(0);
    sim.admin.setRateLimit(null);
  });

  it('an archived property is validation, code PROPERTY_DOESNT_EXIST, naming the property', async () => {
    const { sim, client, attempts } = setup();
    const { id } = await client.upsert('contacts', 'email', 'drift@quillfern.test', { email: 'drift@quillfern.test', firstname: 'Dee' });
    sim.admin.archiveProperty('contacts', 'firstname');

    const onUpsert = await providerError(client.upsert('contacts', 'email', 'drift@quillfern.test', { email: 'drift@quillfern.test', firstname: 'Dee' }));
    expect(onUpsert).toMatchObject({ status: 400, errorClass: 'validation', code: 'PROPERTY_DOESNT_EXIST', detail: { properties: ['firstname'] } });
    expect(attempts.at(-1)).toMatchObject({
      route: 'POST /crm/v3/objects/contacts/batch/upsert', status: 400, errorClass: 'validation', code: 'PROPERTY_DOESNT_EXIST',
    });

    const onUpdate = await providerError(client.update('contacts', id, { firstname: 'Dee' }));
    expect(onUpdate).toMatchObject({ status: 400, errorClass: 'validation', code: 'PROPERTY_DOESNT_EXIST', detail: { properties: ['firstname'] } });
  });

  it('an archived idProperty is the same PROPERTY_DOESNT_EXIST', async () => {
    const { sim, client } = setup();
    await client.createProperty('deals', { ...PI_PROP, hasUniqueValue: true });
    sim.admin.archiveProperty('deals', PI_PROP.name);
    const e = await providerError(client.upsert('deals', PI_PROP.name, 'pi_1', { dealname: 'Order 1' }));
    expect(e).toMatchObject({ status: 400, errorClass: 'validation', code: 'PROPERTY_DOESNT_EXIST', detail: { properties: [PI_PROP.name] } });
    const onGet = await providerError(client.get('deals', 'pi_1', ['dealname'], PI_PROP.name));
    expect(onGet).toMatchObject({ status: 400, errorClass: 'validation', code: 'PROPERTY_DOESNT_EXIST', detail: { properties: [PI_PROP.name] } });
  });

  it('an email conflict is conflict with the existing id', async () => {
    const { sim, client, attempts } = setup();
    const existing = sim.admin.createContact({ email: 'taken@quillfern.test' });
    const mine = await client.upsert('contacts', 'email', 'mine@quillfern.test', { email: 'mine@quillfern.test' });

    const onUpdate = await providerError(client.update('contacts', mine.id, { email: 'taken@quillfern.test' }));
    expect(onUpdate).toMatchObject({ status: 409, errorClass: 'conflict', detail: { existingId: existing.id } });
    expect(attempts.at(-1)).toMatchObject({ route: 'PATCH /crm/v3/objects/contacts/:id', status: 409, errorClass: 'conflict' });

    // The product's own case: a contact keyed on the Stripe customer id whose email is already someone else's.
    await client.createProperty('contacts', {
      name: 'stripe_customer_id', label: 'Stripe customer', type: 'string', fieldType: 'text', groupName: 'contactinformation', hasUniqueValue: true,
    });
    const onUpsert = await providerError(
      client.upsert('contacts', 'stripe_customer_id', 'cus_9', { stripe_customer_id: 'cus_9', email: 'taken@quillfern.test' }),
    );
    expect(onUpsert).toMatchObject({ status: 409, errorClass: 'conflict', detail: { existingId: existing.id } });
    expect(attempts.at(-1)).toMatchObject({ route: 'POST /crm/v3/objects/contacts/batch/upsert', status: 409, errorClass: 'conflict' });
    // Neither refused write changed anything.
    expect(sim.admin.snapshot().contacts.map((c) => c.properties.email).sort()).toEqual(['mine@quillfern.test', 'taken@quillfern.test']);
  });
});

describe('hubspot client against the simulated HubSpot: other drift', () => {
  it('a renamed property is PROPERTY_DOESNT_EXIST under its old name and writable under the new one', async () => {
    const { sim, client } = setup();
    sim.admin.renameProperty('contacts', 'firstname', 'given_name');
    const e = await providerError(client.upsert('contacts', 'email', 'rn@quillfern.test', { email: 'rn@quillfern.test', firstname: 'Ren' }));
    expect(e).toMatchObject({ status: 400, errorClass: 'validation', code: 'PROPERTY_DOESNT_EXIST', detail: { properties: ['firstname'] } });
    expect(sim.admin.snapshot().contacts).toEqual([]);
    expect(await client.upsert('contacts', 'email', 'rn@quillfern.test', { email: 'rn@quillfern.test', given_name: 'Ren' })).toMatchObject({ created: true });
  });

  it('two missing properties in one write: the error names both', async () => {
    const { sim, client } = setup();
    sim.admin.archiveProperty('contacts', 'firstname');
    const e = await providerError(client.upsert('contacts', 'email', 'two@quillfern.test', { firstname: 'A', no_such_field: 'B' }));
    expect(e).toMatchObject({ code: 'PROPERTY_DOESNT_EXIST', detail: { properties: ['firstname', 'no_such_field'] } });
  });

  it('a token read through a function is picked up after a reconnect', async () => {
    const { clock, sim } = setup();
    let current = sim.admin.issueToken();
    const client = createHubSpotClient({ transport: fetchTransport, baseUrl: serve(sim.handle), token: () => current, clock, onAttempt: () => {} });
    sim.admin.revokeToken(current);
    expect(await providerError(client.listProperties('contacts'))).toMatchObject({ errorClass: 'auth' });
    current = sim.admin.issueToken();
    expect(await client.listProperties('contacts')).not.toHaveLength(0);
  });
});
