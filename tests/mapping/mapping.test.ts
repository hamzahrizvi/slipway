import { describe, expect, it } from 'vitest';
import type { HubSpotProperty, MappingDoc, StripeCustomer } from '../../src/core/types.ts';
import { applyMapping, defaultMappings, validateMapping } from '../../src/mapping/mapping.ts';
import type { Owner } from '../../src/mapping/reconcile.ts';

const customer: StripeCustomer = {
  id: 'cus_1',
  object: 'customer',
  email: 'mira@example.test',
  name: 'Mira Van Oost',
  phone: '+10000000001',
  address: { line1: null, line2: null, city: 'Tarnby', state: null, postal_code: null, country: 'DK' },
  metadata: {},
  created: 1700000000,
};

const payment = {
  id: 'pi_1',
  object: 'payment_intent',
  amount: 1250,
  currency: 'eur',
  description: 'Starter plan',
  created: 1700000000,
};

const prop = (name: string, type: HubSpotProperty['type'] = 'string', readOnly = false): HubSpotProperty => ({
  name,
  label: name,
  type,
  fieldType: 'text',
  groupName: 'info',
  hasUniqueValue: false,
  modificationMetadata: { readOnlyValue: readOnly },
});

const contactProps = ['stripe_customer_id', 'email', 'firstname', 'lastname', 'phone', 'city', 'country'].map((n) => prop(n));
const dealProps = [
  prop('stripe_payment_intent_id'),
  prop('amount', 'number'),
  prop('deal_currency_code', 'enumeration'),
  prop('dealname'),
  prop('closedate', 'datetime'),
  prop('dealstage', 'enumeration'),
  prop('pipeline', 'enumeration'),
];

const doc = (fields: MappingDoc['fields'], constants?: Record<string, string>): MappingDoc => ({
  flow: 'customer_to_contact',
  version: 1,
  fields,
  constants,
});

describe('applyMapping', () => {
  it('maps a customer with the default mapping', () => {
    expect(applyMapping(defaultMappings().customer_to_contact, customer)).toEqual({
      stripe_customer_id: 'cus_1',
      email: 'mira@example.test',
      firstname: 'Mira',
      lastname: 'Van Oost',
      phone: '+10000000001',
      city: 'Tarnby',
      country: 'DK',
    });
  });

  it('maps a payment with the default mapping and adds the constants', () => {
    expect(applyMapping(defaultMappings().payment_to_deal, payment)).toEqual({
      stripe_payment_intent_id: 'pi_1',
      amount: '12.50',
      deal_currency_code: 'EUR',
      dealname: 'Starter plan',
      closedate: '1700000000000',
      dealstage: 'closedwon',
      pipeline: 'default',
    });
  });

  it('skips null, missing and empty source values', () => {
    const sparse = { id: 'cus_2', email: null, name: '', phone: undefined, address: null };
    expect(applyMapping(defaultMappings().customer_to_contact, sparse)).toEqual({ stripe_customer_id: 'cus_2' });
  });

  it('does not take what every JavaScript object has for a value of the customer', () => {
    expect(applyMapping(doc([{ from: 'metadata.constructor', to: 'note' }]), customer)).toEqual({});
  });

  it('gives a single-word name as first name and no last name', () => {
    const out = applyMapping(defaultMappings().customer_to_contact, { name: 'Mira' });
    expect(out).toEqual({ firstname: 'Mira' });
  });

  it.each([
    [1250, '12.50'],
    [100000, '1000.00'],
    [5, '0.05'],
    [0, '0.00'],
  ])('cents_to_units turns %s into %s', (amount, expected) => {
    expect(applyMapping(doc([{ from: 'amount', to: 'amount', transform: 'cents_to_units' }]), { amount })).toEqual({ amount: expected });
  });

  it.each([
    [5000, 'jpy', '5000'],
    [1234, 'kwd', '1.234'],
    [1234, 'BHD', '1.234'],
    [1250, 'eur', '12.50'],
  ])('cents_to_units turns %s %s into %s (M3)', (amount, currency, expected) => {
    expect(applyMapping(doc([{ from: 'amount', to: 'amount', transform: 'cents_to_units' }]), { amount, currency })).toEqual({ amount: expected });
  });

  it('lower-cases, and never writes a number transform of something that is not a number', () => {
    const d = doc([
      { from: 'code', to: 'code', transform: 'lower' },
      { from: 'code', to: 'amount', transform: 'cents_to_units' },
    ]);
    expect(applyMapping(d, { code: 'ABC' })).toEqual({ code: 'abc' });
  });
});

describe('validateMapping', () => {
  it('accepts the default mappings, with or without samples', () => {
    const { customer_to_contact, payment_to_deal } = defaultMappings();
    expect(validateMapping(customer_to_contact, contactProps, [customer])).toEqual([]);
    expect(validateMapping(customer_to_contact, contactProps, [])).toEqual([]);
    expect(validateMapping(payment_to_deal, dealProps, [payment])).toEqual([]);
  });

  it('does not call a path missing when its parent is merely empty in the samples', () => {
    const noAddress = { ...customer, address: null };
    expect(validateMapping(defaultMappings().customer_to_contact, contactProps, [noAddress])).toEqual([]);
  });

  const props = [prop('email'), prop('amount', 'number'), prop('createdate', 'datetime', true), prop('note')];
  const sample = { email: 'mira@example.test', amount: 1250, name: 'Mira Van Oost', created: 1700000000 };

  const cases: [string, MappingDoc, unknown[], string, RegExp][] = [
    ['a target that does not exist', doc([{ from: 'email', to: 'emial' }]), [sample], 'emial', /no property/],
    ['a read-only target', doc([{ from: 'created', to: 'createdate', transform: 'unix_to_ms' }]), [sample], 'createdate', /read-only/],
    ['two fields writing one target', doc([{ from: 'email', to: 'note' }, { from: 'name', to: 'note' }]), [sample], 'note', /more than one/],
    ['a numeric transform into a text property', doc([{ from: 'amount', to: 'note', transform: 'cents_to_units' }]), [sample], 'note', /string property/],
    ['a timestamp into a text property', doc([{ from: 'created', to: 'note', transform: 'unix_to_ms' }]), [sample], 'note', /string property/],
    ['a text transform into a number property', doc([{ from: 'name', to: 'amount', transform: 'upper' }]), [sample], 'amount', /number property/],
    ['plain text into a number property', doc([{ from: 'name', to: 'amount' }]), [sample], 'amount', /number property/],
    ['a source path in none of the samples', doc([{ from: 'emial', to: 'email' }]), [sample, sample], 'emial', /no sample/],
    ['a constant naming a missing property', doc([], { dealstage: 'closedwon' }), [sample], 'dealstage', /no property/],
  ];

  it.each(cases)('reports %s', (_name, mapping, samples, field, problem) => {
    const problems = validateMapping(mapping, props, samples);
    expect(problems).toHaveLength(1);
    expect(problems[0]?.field).toBe(field);
    expect(problems[0]?.problem).toMatch(problem);
  });

  it('does not judge source paths when there are no samples', () => {
    expect(validateMapping(doc([{ from: 'emial', to: 'email' }]), props, [])).toEqual([]);
  });

  it('lets a number through to a number property untouched', () => {
    expect(validateMapping(doc([{ from: 'amount', to: 'amount' }]), props, [sample])).toEqual([]);
  });

  describe('fields that may flow back to Stripe', () => {
    const { customer_to_contact: contact, payment_to_deal: deal } = defaultMappings();
    const named = (d: MappingDoc, settings: Record<string, Owner>, p = contactProps) =>
      validateMapping(d, p, [], settings).map((x) => x.field);
    const without = (name: string) => ({ ...contact, fields: contact.fields.filter((f) => f.to !== name) });

    it('accepts every field of the default contact mapping but our own id', () => {
      for (const o of ['hubspot', 'both'] as const) {
        expect(named(contact, { stripe_customer_id: 'stripe', email: o, firstname: o, lastname: o, phone: o, city: o, country: o })).toEqual([]);
      }
    });

    it('reports half a name, and the two halves with different settings', () => {
      expect(named(without('lastname'), { firstname: 'both' })).toEqual(['firstname']);
      expect(named(without('firstname'), { lastname: 'hubspot' })).toEqual(['lastname']);
      expect(named(contact, { firstname: 'both' })).toEqual(['firstname']);
      expect(named(contact, { firstname: 'both', lastname: 'hubspot' })).toEqual(['firstname', 'lastname']);
      expect(validateMapping(without('lastname'), contactProps, [], { firstname: 'both' })[0]?.problem).toMatch(/"firstname" cannot be turned back/);
    });

    it('reports an amount, our own ids, fixed values and a field the mapping does not have', () => {
      expect(named(deal, { amount: 'both' }, dealProps)).toEqual(['amount']);
      expect(named(deal, { stripe_payment_intent_id: 'hubspot', dealstage: 'both', dealname: 'stripe' }, dealProps)).toEqual(['stripe_payment_intent_id', 'dealstage']);
      expect(named(contact, { stripe_customer_id: 'both', jobtitle: 'hubspot' })).toEqual(['stripe_customer_id', 'jobtitle']);
    });

    it('reports a changed value, a source Slipway does not change in Stripe, and two fields that flow into one', () => {
      expect(named(doc([{ from: 'address.country', to: 'country', transform: 'upper' }]), { country: 'both' })).toEqual(['country']);
      expect(named(doc([{ from: 'metadata.plan', to: 'note' }]), { note: 'both' }, props)).toEqual(['note']);
      const two = doc([{ from: 'phone', to: 'phone' }, { from: 'phone', to: 'city' }]);
      expect(named(two, { phone: 'both', city: 'hubspot' })).toEqual(['phone', 'city']);
      expect(named(two, { phone: 'both' })).toEqual([]);
    });
  });
});
