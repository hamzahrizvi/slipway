import { describe, expect, it } from 'vitest';
import type { HubSpotProperty, MappingDoc } from '../../src/core/types.ts';
import { applyMapping, defaultMappings, validateMapping } from '../../src/mapping/mapping.ts';

const customer = {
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
});
