// What the one-way sync writes, and that it decides the same as the function for two ways where a field is Stripe's.
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { MappingDoc, StripeCustomer } from '../../src/core/types.ts';
import { applyMapping, defaultMappings, oneWay } from '../../src/mapping/mapping.ts';
import { reconcile } from '../../src/mapping/reconcile.ts';
import type { Policy, Remembered } from '../../src/mapping/reconcile.ts';

const mapping = defaultMappings().customer_to_contact;
const customer = (part: object) => ({ id: 'cus_1', object: 'customer', email: null, name: null, phone: null, address: null, metadata: {}, created: 1, ...part }) as StripeCustomer;
const mapped = (c: StripeCustomer, doc = mapping): Record<string, string> => {
  const out = applyMapping(doc, c);
  return Object.fromEntries(doc.fields.map(({ to }) => [to, out[to] ?? '']));
};
/** After a sync at which both sides held what Stripe has. */
const after = (c: StripeCustomer, doc = mapping): Remembered => ({ stripe: mapped(c, doc), hubspot: mapped(c, doc) });

describe('oneWay', () => {
  it('writes what Stripe has, and empties only what it had', () => {
    const now = customer({ name: 'Mira', address: { city: 'Tarnby', country: null } });
    const was = after(customer({ name: 'Mira Van Oost', phone: '1' }));
    const has = { stripe_customer_id: 'cus_1', firstname: 'Mira', city: 'Tarnby' };
    expect(oneWay(mapping, now, null)).toEqual(has);
    expect(oneWay(mapping, now, after(customer({ name: 'Ada' })))).toEqual(has);
    expect(oneWay(mapping, now, was)).toEqual({ ...has, lastname: '', phone: '' });
  });

  it('empties what an earlier try may have sent, also when nothing is remembered', () => {
    const now = customer({ name: 'Mira' });
    expect(oneWay(mapping, now, null, ['firstname', 'lastname', 'country'])).toEqual({ stripe_customer_id: 'cus_1', firstname: 'Mira', lastname: '', country: '' });
  });

  it('leaves a field that was not read, and one named like what every object has', () => {
    const { phone: _phone, ...without } = customer({ name: 'Mira' });
    expect(oneWay(mapping, without, after(customer({ phone: '1' })))).not.toHaveProperty('phone');
    const odd: MappingDoc = { flow: 'customer_to_contact', version: 1, fields: [{ from: 'phone', to: 'constructor' }] };
    expect(oneWay(odd, customer({}), { stripe: {}, hubspot: {} })).toEqual({});
  });

  it('never empties a fixed value', () => {
    const doc: MappingDoc = { ...mapping, constants: { lifecyclestage: 'customer' } };
    expect(oneWay(doc, customer({}), after(customer({ phone: '1' })), ['lifecyclestage'])).toEqual({ stripe_customer_id: 'cus_1', phone: '', lifecyclestage: 'customer' });
  });
});

// Stripe has no key left for metadata that was emptied.
it('a metadata value that is gone from Stripe is emptied, by both functions', () => {
  const doc: MappingDoc = { flow: 'customer_to_contact', version: 1, fields: [{ from: 'metadata.plan', to: 'plan' }] };
  const was = after(customer({ metadata: { plan: 'gold' } }), doc);
  expect(oneWay(doc, customer({}), was)).toEqual({ plan: '' });
  expect(reconcile(doc, {}, 'ask', was, customer({}), { plan: 'gold' }).toHubspot).toEqual({ plan: '' });
  expect(oneWay(doc, customer({}), null)).toEqual({});
  expect(oneWay(doc, customer({ metadata: undefined }), was)).toEqual({});
});

// The one-way sync does not look at the contact first, so two things that need that are left out: a name keeps no other
// split than Stripe's, and no word of Stripe's name is in what someone typed as the last name.
it("for a field that is Stripe's, one-way sync and the function for two ways leave the same in HubSpot, over 10,000 random contacts", async () => {
  const maybe = (...values: string[]) => fc.constantFrom('', null, '  ', ...values);
  const stripe = fc.record({
    name: maybe('Mira', 'Ada', 'Mira Van Oost', 'Ada Van Oost', ' Mira  Vang '), email: maybe('a@x.test', 'A@x.test', 'b@x.test'), phone: fc.option(maybe('1', '2'), { nil: undefined }),
    address: fc.option(fc.record({ city: maybe('Ghent', 'Oslo'), country: maybe('BE', 'NO') })),
  }).map(customer);
  const typed = fc.record({
    firstname: maybe('Eva'), lastname: maybe('Quill', 'Le Quill'), email: maybe('c@x.test'), phone: maybe('9'), city: maybe('Rome'), country: maybe('IT'),
  });
  const seen = { emptied: 0, kept: 0 };
  await fc.assert(fc.property(
    stripe, stripe, typed, fc.array(fc.constantFrom('firstname', 'lastname', 'email', 'phone', 'city', 'country')), fc.boolean(), fc.boolean(),
    fc.constantFrom<Policy>('stripe_wins', 'hubspot_wins', 'ask'),
    (before, now, byHand, edited, known, sinceSync, policy) => {
      // A person typed over some fields, before the last sync or since.
      const contact: Record<string, string | null> = { ...mapped(before), ...Object.fromEntries(edited.map((k) => [k, byHand[k as 'phone']])) };
      const hubspot = sinceSync ? mapped(before) : Object.fromEntries(Object.entries(contact).map(([k, v]) => [k, v ?? '']));
      const was = known ? { stripe: mapped(before), hubspot } : null;
      const one = { ...contact, ...oneWay(mapping, now, was) };
      const two = { ...contact, ...reconcile(mapping, {}, policy, was, now, contact).toHubspot };
      const form = ({ firstname, lastname, email, ...rest }: Record<string, string | null>) => Object.fromEntries(Object.entries({
        ...rest, email: email?.toLowerCase() ?? '', name: `${firstname ?? ''} ${lastname ?? ''}`.replace(/\s+/g, ' '),
      }).map(([k, v]) => [k, (v ?? '').trim()]));
      expect(form(one)).toEqual(form(two));
      for (const k of ['lastname', 'phone', 'city']) if (contact[k]?.trim()) seen[one[k] ? 'kept' : 'emptied']++;
    },
  ), { numRuns: 10_000 });
  expect(Math.min(seen.emptied, seen.kept), JSON.stringify(seen)).toBeGreaterThan(1_000);
});
