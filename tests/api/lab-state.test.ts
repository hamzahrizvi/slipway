import { expect, test } from 'vitest';
import type { Sql } from 'postgres';
import { buildServer } from '../../src/api/server.ts';
import type { World } from '../../src/core/types.ts';

test('a Stripe record is in sync only when the HubSpot copy matches it', async () => {
  const hub = (id: string, properties: Record<string, string>) => ({ id, properties, createdAt: '', updatedAt: '', archived: false });
  const world = {
    tenantId: 't1',
    stripe: { admin: { snapshot: () => ({
      customers: [
        { id: 'cus_1', name: 'Ilse  Brandvold', email: 'ilse@example.test' }, // two spaces: still the same name
        { id: 'cus_2', name: 'Joren Akintola', email: 'joren.new@example.test' }, // edited in Stripe, not yet in HubSpot
        { id: 'cus_3', name: 'Pim Castellane', email: 'pim@example.test' }, // never arrived
        { id: 'cus_4', name: 'Gone', email: 'gone@example.test', deleted: true },
      ],
      paymentIntents: [
        { id: 'pi_1', customer: 'cus_1', amount: 4900, currency: 'eur' },
        { id: 'pi_2', customer: 'cus_2', amount: 12900, currency: 'eur' },
      ],
      charges: [], events: [],
    }) } },
    hubspot: { admin: { snapshot: () => ({
      contacts: [
        hub('501', { stripe_customer_id: 'cus_1', firstname: 'Ilse', lastname: 'Brandvold', email: 'ilse@example.test' }),
        hub('502', { stripe_customer_id: 'cus_2', firstname: 'Joren', lastname: 'Akintola', email: 'joren@example.test' }),
      ],
      deals: [hub('601', { stripe_payment_intent_id: 'pi_1', amount: '49.00' })],
      associations: [{ dealId: '601', contactId: '501' }],
      properties: { contacts: [], deals: [] },
    }) } },
    faults: { truth: () => [] },
  } as unknown as World;
  const app = buildServer({ sql: null as unknown as Sql, clock: { now: () => new Date(), sleep: async () => {} }, sessionSecret: 's', webDir: 'no-such-folder', createWorld: async () => world });
  const cookie = String((await app.inject({ method: 'POST', url: '/api/sandbox' })).headers['set-cookie']).split(';')[0]!;
  const lab = (await app.inject({ url: '/api/lab', headers: { cookie } })).json();
  expect(lab.stripe.customers.map((c: { id: string; sync: string }) => [c.id, c.sync])).toEqual([['cus_1', 'in_sync'], ['cus_2', 'pending'], ['cus_3', 'pending']]);
  expect(lab.stripe.payments.map((p: { id: string; sync: string }) => [p.id, p.sync])).toEqual([['pi_1', 'in_sync'], ['pi_2', 'pending']]);
  expect(lab.hubspot.deals).toEqual([{ id: '601', stripePaymentId: 'pi_1', amount: 4900, contactId: '501' }]);
  expect(lab.hubspot.contacts[0]).toEqual({ id: '501', stripeCustomerId: 'cus_1', name: 'Ilse Brandvold', email: 'ilse@example.test' });
  expect(lab.activeFaults).toEqual([]);
});
