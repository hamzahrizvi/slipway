import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { HubSpotProperty, MappingDoc, StripeCustomer } from '../../src/core/types.ts';
import { applyMapping, defaultMappings, turnBack, validateMapping } from '../../src/mapping/mapping.ts';
import { reconcile } from '../../src/mapping/reconcile.ts';
import type { Owner, Policy } from '../../src/mapping/reconcile.ts';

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

describe('turnBack', () => {
  const mapping = defaultMappings().customer_to_contact;
  /** Every mapped field as the mapping gives it, '' for an empty one: what both sides hold after a sync. */
  const all = (c: StripeCustomer) => {
    const out = applyMapping(mapping, c);
    return Object.fromEntries(mapping.fields.map(({ to }) => [to, out[to] ?? '']));
  };

  it.each([
    [{ firstname: 'Ada' }, { name: 'Ada Van Oost' }],
    [{ lastname: 'Quill' }, { name: 'Mira Quill' }],
    [{ firstname: 'Ada', lastname: 'Quill' }, { name: 'Ada Quill' }],
    [{ firstname: '' }, { name: 'Van Oost' }],
    [{ lastname: '' }, { name: 'Mira' }],
    [{ firstname: '', lastname: '' }, { name: '' }],
    [{ email: 'ada@example.test' }, { email: 'ada@example.test' }],
    [{ phone: '+10000000002' }, { phone: '+10000000002' }],
    [{ phone: '' }, { phone: '' }],
    [{ city: 'Skagen' }, { address: { city: 'Skagen' } }],
    [{ country: '' }, { address: { country: '' } }],
    [{ city: 'Ghent', country: 'BE' }, { address: { city: 'Ghent', country: 'BE' } }],
  ])('%o on the contact changes %o in Stripe and nothing else', (edit, want) => {
    expect(turnBack(mapping, { ...all(customer), ...edit }, customer)).toEqual(want);
    expect(turnBack(mapping, edit, customer)).toEqual(want); // also when only the changed fields are given
  });

  it('gives half an emoji as text that can be sent, and then has nothing left to change', () => {
    const edit = { lastname: 'Half\ud83d', phone: '\ude00', city: 'Whole \u{1f600}' };
    const change = turnBack(mapping, edit, customer);
    expect(change).toEqual({ name: 'Mira Half\ufffd', phone: '\ufffd', address: { city: 'Whole \u{1f600}' } });
    expect(() => encodeURIComponent(change.name! + change.phone)).not.toThrow();
    const after = { ...customer, ...change, address: { ...customer.address!, ...change.address } };
    expect(turnBack(mapping, edit, after)).toEqual({});
  });

  it('gives the same name there and back, for 1,000 random names with single spaces', async () => {
    const word = fc.string({ unit: 'grapheme', minLength: 1, maxLength: 8 }).filter((w) => !/\s/.test(w));
    const blank = { ...customer, name: null };
    await fc.assert(
      fc.property(fc.array(word, { minLength: 1, maxLength: 5 }), (words) => {
        const name = words.join(' ');
        expect(turnBack(mapping, applyMapping(mapping, { name }), blank)).toEqual({ name });
      }),
      { numRuns: 1_000 },
    );
  });

  it('a first name of two words is added once, however often the two sides are looked at', () => {
    // HubSpot owns the name and has no last name yet: that empty value wipes nothing, so it is never sent along.
    const c = { ...customer, name: 'Mary Smith' };
    expect(turnBack(mapping, { firstname: 'Mary Ann' }, c)).toEqual({ name: 'Mary Ann Smith' });
    expect(turnBack(mapping, { firstname: 'Mary Ann' }, { ...c, name: 'Mary Ann Smith' })).toEqual({});
  });

  it('names come to rest with the two-way rule, whatever both sides held before', async () => {
    const part = fc.constantFrom('', 'Mary', 'Mary Ann', 'Ann', 'Van  Oost', 'Smith');
    const halves = fc.record({ firstname: part, lastname: part });
    await fc.assert(
      fc.property(fc.constantFrom<Owner>('stripe', 'hubspot', 'both'), fc.constantFrom<Policy>('stripe_wins', 'hubspot_wins', 'ask'),
        fc.option(halves), halves, halves, (owner, policy, before, inStripe, inHubspot) => {
          let c: StripeCustomer = { ...customer, name: `${inStripe.firstname} ${inStripe.lastname}` };
          let hubspot: Record<string, string> = inHubspot;
          let base: Record<string, string> = before ?? {};
          const sync = () => {
            const { firstname, lastname } = all(c);
            const r = reconcile({ firstname: owner, lastname: owner }, base, { firstname: firstname!, lastname: lastname! }, hubspot, policy);
            const change = turnBack(mapping, r.toStripe, c);
            c = { ...c, name: change.name ?? c.name };
            hubspot = { ...hubspot, ...r.toHubspot };
            base = r.remember;
            return { change, toHubspot: r.toHubspot };
          };
          for (let i = 0; i < 3; i++) sync();
          expect(sync()).toEqual({ change: {}, toHubspot: {} });
        }),
      { numRuns: 2_000 },
    );
  });

  it.each<[string, Partial<StripeCustomer>]>([
    ['a plain customer', {}],
    ['an email in capitals', { email: 'Mira@Example.TEST' }],
    ['double spaces in the name', { name: ' Mira  Van  Oost ' }],
    ['one word as a name', { name: 'Mira' }],
    ['nothing filled in', { name: null, email: null, phone: null, address: null }],
    ['half an emoji', { name: 'Half\ud83d Oost', phone: '\ude00' }],
  ])('a contact as the mapping writes it gives no change and nothing to write: %s', (_name, part) => {
    const c = { ...customer, ...part };
    const stripe = all(c);
    const hubspot = { ...stripe, email: stripe.email!.toLowerCase() }; // HubSpot keeps emails in small letters
    expect(turnBack(mapping, hubspot, c)).toEqual({});
    for (const owner of ['stripe', 'hubspot', 'both'] as const) {
      const settings = Object.fromEntries(mapping.fields.map((f) => [f.to, owner]));
      for (const base of [{}, stripe, hubspot]) {
        const r = reconcile(settings, base, stripe, hubspot, 'ask');
        expect([r.toStripe, r.toHubspot, r.ask]).toEqual([{}, {}, []]);
      }
    }
  });

  it('never gives our own id, a fixed value, half a name, a changed value or anything of a payment', () => {
    expect(turnBack({ ...mapping, constants: { lifecyclestage: 'customer' } }, { stripe_customer_id: 'cus_2', lifecyclestage: 'lead' }, customer)).toEqual({});
    expect(turnBack(doc([{ from: 'name', to: 'firstname', transform: 'first_name' }]), { firstname: 'Ada' }, customer)).toEqual({});
    expect(turnBack(doc([{ from: 'address.country', to: 'country', transform: 'lower' }]), { country: 'be' }, customer)).toEqual({});
    expect(turnBack(defaultMappings().payment_to_deal, { amount: '1.00', dealname: 'Other' }, customer)).toEqual({});
  });
});
