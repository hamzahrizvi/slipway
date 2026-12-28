import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { FieldMap, MappingDoc, StripeCustomer, StripeCustomerChange } from '../../src/core/types.ts';
import { applyMapping, defaultMappings } from '../../src/mapping/mapping.ts';
import { reconcile } from '../../src/mapping/reconcile.ts';
import type { Owner, Policy, Remembered } from '../../src/mapping/reconcile.ts';

const customer: StripeCustomer = {
  id: 'cus_1',
  object: 'customer',
  email: 'mira@example.test',
  name: 'Mira Van Oost',
  phone: '+10000000001',
  address: { line1: 'Kaj 1', line2: null, city: 'Tarnby', state: null, postal_code: null, country: 'DK' },
  metadata: {},
  created: 1700000000,
};
const OWNERS = ['stripe', 'hubspot', 'both'] as const;
const POLICIES = ['stripe_wins', 'hubspot_wins', 'ask'] as const;
const mapping = defaultMappings().customer_to_contact;
const contactDoc = (fields: FieldMap[], constants?: Record<string, string>): MappingDoc => ({ flow: 'customer_to_contact', version: 1, fields, constants });
type Contact = Record<string, string | null>;

/** Every mapped field as the mapping gives it, '' for an empty one: what the contact holds after a sync. */
const mapped = (c: StripeCustomer, doc = mapping): Record<string, string> => {
  const out = applyMapping(doc, c);
  return Object.fromEntries(doc.fields.map(({ to }) => [to, out[to] ?? '']));
};
/** Every field of the default mapping but our own id. */
const every = (owner: Owner) => Object.fromEntries(mapping.fields.filter((f) => f.from !== 'id').map((f) => [f.to, owner]));

/** The customer after a change, as Stripe stores it: an empty value becomes null, the rest of the address stays. */
const changed = (c: StripeCustomer, { address, ...rest }: StripeCustomerChange): StripeCustomer => {
  const stored = (o: object) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, v || null]));
  const none = { line1: null, line2: null, city: null, state: null, postal_code: null, country: null };
  return { ...c, ...stored(rest), ...(address && { address: { ...(c.address ?? none), ...stored(address) } }) };
};

/** Two accounts that do what the function says, look after look. */
const accounts = (owner: Owner, policy: Policy, c: StripeCustomer, contact: Contact, remembered: Remembered | null = null) => {
  const at = { customer: c, contact, remembered };
  const look = () => {
    const r = reconcile(mapping, every(owner), policy, at.remembered, at.customer, at.contact);
    at.customer = changed(at.customer, r.toStripe);
    at.contact = { ...at.contact, ...r.toHubspot };
    at.remembered = r.remember;
    return { toStripe: r.toStripe, toHubspot: r.toHubspot, ask: r.ask };
  };
  return { at, look };
};
const QUIET = { toStripe: {}, toHubspot: {}, ask: [] };

/** Plain fields by themselves, both sides remembered alike: the table in SPEC.md, by the name of the HubSpot field. */
const PATHS = ['phone', 'address.city', 'name'] as const;
const sides = (settings: Record<string, Owner>, base: Record<string, string>, stripe: Record<string, string>, hubspot: Contact, policy: Policy) => {
  const names = Object.keys(settings);
  const from = (name: string) => (name === 'email' ? 'email' : PATHS[names.indexOf(name)]!);
  const inStripe: Record<string, unknown> = { id: 'cus_1', address: {} };
  for (const [name, value] of Object.entries(stripe)) {
    if (from(name) === 'address.city') inStripe.address = { city: value };
    else inStripe[from(name)] = value;
  }
  const r = reconcile(contactDoc(names.map((to) => ({ from: from(to), to }))), settings, policy, { stripe: base, hubspot: base },
    inStripe as unknown as StripeCustomer, hubspot);
  const toStripe: Record<string, string> = {};
  for (const name of names) {
    const path = from(name);
    const value = path === 'address.city' ? r.toStripe.address?.city : r.toStripe[path];
    if (value != null) toStripe[name] = value;
  }
  return { inStripe: r.remember.stripe, r: { toStripe, toHubspot: r.toHubspot, remember: r.remember.hubspot, ask: r.ask } };
};
const plain = (...args: Parameters<typeof sides>) => sides(...args).r;
/** One field called "f". '' is an empty value; base undefined means nothing is remembered yet. */
const one = (owner: Owner, base: string | undefined, stripe: string, hubspot: string, policy: Policy = 'stripe_wins') => {
  const { inStripe, r } = sides({ f: owner }, base === undefined ? {} : { f: base }, { f: stripe }, { f: hubspot }, policy);
  expect(inStripe).toEqual(r.remember);
  return r;
};

describe('reconcile: a field both sides may change', () => {
  it('a change in Stripe goes to HubSpot and is remembered', () => {
    const r = one('both', 'a', 'b', 'a');
    expect(r).toEqual({ toStripe: {}, toHubspot: { f: 'b' }, remember: { f: 'b' }, ask: [] });
  });

  it('a change in HubSpot goes to Stripe', () => {
    const r = one('both', 'a', 'a', 'b');
    expect(r).toEqual({ toStripe: { f: 'b' }, toHubspot: {}, remember: { f: 'b' }, ask: [] });
  });

  it('emptying goes across, from either side', () => {
    expect(one('both', 'a', '', 'a').toHubspot).toEqual({ f: '' });
    expect(one('both', 'a', 'a', '').toStripe).toEqual({ f: '' });
  });

  it('a side that still has the remembered value counts as unchanged, so nothing changed writes nothing', () => {
    const r = one('both', 'a', 'a', 'a');
    expect(r).toEqual({ toStripe: {}, toHubspot: {}, remember: { f: 'a' }, ask: [] });
  });

  it('the same change on both sides writes nothing and is remembered', () => {
    const r = one('both', 'a', 'b', 'b');
    expect(r).toEqual({ toStripe: {}, toHubspot: {}, remember: { f: 'b' }, ask: [] });
  });

  it('two different changes: Stripe wins', () => {
    const r = one('both', 'a', 'b', 'c', 'stripe_wins');
    expect(r).toEqual({ toStripe: {}, toHubspot: { f: 'b' }, remember: { f: 'b' }, ask: [] });
  });

  it('two different changes: HubSpot wins', () => {
    const r = one('both', 'a', 'b', 'c', 'hubspot_wins');
    expect(r).toEqual({ toStripe: { f: 'c' }, toHubspot: {}, remember: { f: 'c' }, ask: [] });
  });

  it('two different changes, one of them an emptying, still clash', () => {
    expect(one('both', 'a', '', 'c', 'hubspot_wins').toStripe).toEqual({ f: 'c' });
  });

  it('ask: neither side is written, the field is named with both values, the other fields go through', () => {
    const r = plain(
      { name: 'both', phone: 'both', city: 'both' },
      { name: 'a', phone: 'p', city: 'c' },
      { name: 'b', phone: 'p2', city: 'c' },
      { name: 'x', phone: 'p', city: 'c2' },
      'ask',
    );
    expect(r.ask).toEqual([{ field: 'name', stripe: 'b', hubspot: 'x' }]);
    // phone changed only in Stripe, city only in HubSpot: both go through
    expect(r.toHubspot).toEqual({ phone: 'p2' });
    expect(r.toStripe).toEqual({ city: 'c2' });
    // the clashing field keeps its old remembered value so it clashes again until a person decides
    expect(r.remember).toEqual({ name: 'a', phone: 'p2', city: 'c2' });
  });
});

describe('reconcile: a field one side owns', () => {
  it('a change on the other side is put back', () => {
    expect(one('stripe', 'a', 'a', 'x')).toEqual({ toStripe: {}, toHubspot: { f: 'a' }, remember: { f: 'a' }, ask: [] });
    expect(one('hubspot', 'a', 'x', 'a')).toEqual({ toStripe: { f: 'a' }, toHubspot: {}, remember: { f: 'a' }, ask: [] });
  });

  it("the owner's own change goes across, emptying included, and wins over a change on the other side", () => {
    expect(one('stripe', 'a', 'b', 'a').toHubspot).toEqual({ f: 'b' });
    expect(one('stripe', 'a', '', 'a').toHubspot).toEqual({ f: '' });
    expect(one('stripe', 'a', 'b', 'c', 'hubspot_wins').toHubspot).toEqual({ f: 'b' });
    expect(one('hubspot', 'a', 'c', 'b', 'stripe_wins').toStripe).toEqual({ f: 'b' });
  });
});

describe('reconcile: nothing remembered yet', () => {
  const nothing = { toStripe: {}, toHubspot: {}, remember: {}, ask: [] };

  it("the owner's value goes to the other side, whatever the policy", () => {
    for (const policy of ['stripe_wins', 'hubspot_wins', 'ask'] as const) {
      expect(one('stripe', undefined, 's', 'h', policy)).toEqual({ ...nothing, toHubspot: { f: 's' }, remember: { f: 's' } });
      expect(one('hubspot', undefined, 's', 'h', policy)).toEqual({ ...nothing, toStripe: { f: 'h' }, remember: { f: 'h' } });
      expect(one('stripe', undefined, 's', '', policy)).toEqual({ ...nothing, toHubspot: { f: 's' }, remember: { f: 's' } });
      expect(one('hubspot', undefined, '', 'h', policy)).toEqual({ ...nothing, toStripe: { f: 'h' }, remember: { f: 'h' } });
    }
  });

  it("an owner's empty value wipes nothing, and nothing is remembered, so it wipes nothing the next time either", () => {
    expect(one('stripe', undefined, '', 'h')).toEqual(nothing);
    expect(one('hubspot', undefined, 's', '')).toEqual(nothing);
  });

  it('in a field both may change, the filled side fills the empty one, whatever the policy', () => {
    for (const policy of ['stripe_wins', 'hubspot_wins', 'ask'] as const) {
      expect(one('both', undefined, 's', '', policy)).toEqual({ ...nothing, toHubspot: { f: 's' }, remember: { f: 's' } });
      expect(one('both', undefined, '', 'h', policy)).toEqual({ ...nothing, toStripe: { f: 'h' }, remember: { f: 'h' } });
    }
  });

  it('in a field both may change, two different values follow the policy, and one value on both sides is only remembered', () => {
    expect(one('both', undefined, 's', 'h', 'stripe_wins')).toEqual({ ...nothing, toHubspot: { f: 's' }, remember: { f: 's' } });
    expect(one('both', undefined, 's', 'h', 'hubspot_wins')).toEqual({ ...nothing, toStripe: { f: 'h' }, remember: { f: 'h' } });
    expect(one('both', undefined, 's', 'h', 'ask')).toEqual({ ...nothing, ask: [{ field: 'f', stripe: 's', hubspot: 'h' }] });
    expect(one('both', undefined, 'v', 'v', 'ask')).toEqual({ ...nothing, remember: { f: 'v' } });
  });

  it('empty on both sides is remembered as empty, so what is filled in later counts as a change', () => {
    for (const owner of ['stripe', 'hubspot', 'both'] as const) {
      const first = one(owner, undefined, '', '', 'ask');
      expect(first).toEqual({ toStripe: {}, toHubspot: {}, remember: { f: '' }, ask: [] });
    }
    // the second sync, with what the first one remembered
    const base = one('both', undefined, '', '', 'ask').remember.f;
    expect(one('both', base, '', '111', 'ask').toStripe).toEqual({ f: '111' });
    expect(one('hubspot', base, '', '111').toStripe).toEqual({ f: '111' });
    expect(one('both', base, '222', '111', 'ask')).toEqual({
      toStripe: {},
      toHubspot: {},
      remember: { f: '' },
      ask: [{ field: 'f', stripe: '222', hubspot: '111' }],
    });
  });

  it('an empty value never wipes a filled one', async () => {
    await fc.assert(
      fc.property(fc.constantFrom<Owner>('stripe', 'hubspot', 'both'), fc.constantFrom<Policy>('stripe_wins', 'hubspot_wins', 'ask'),
        fc.constantFrom('', 'a', 'b'), fc.constantFrom('', 'a', 'b'), (owner, policy, s, h) => {
          const r = one(owner, undefined, s, h, policy);
          expect([...Object.values(r.toStripe), ...Object.values(r.toHubspot)]).not.toContain('');
        }),
    );
  });
});

describe('reconcile: a field that was not read', () => {
  it('is written to neither side and keeps what was remembered, for every setting', () => {
    for (const owner of ['stripe', 'hubspot', 'both'] as const) {
      for (const [stripe, hubspot] of [[{}, { f: 'b' }], [{ f: 'b' }, {}], [{}, { f: '' }], [{ f: '' }, {}], [{}, {}]] as Record<string, string>[][]) {
        const nothing = { toStripe: {}, toHubspot: {}, ask: [] };
        expect(plain({ f: owner }, { f: 'a' }, stripe!, hubspot!, 'ask')).toEqual({ ...nothing, remember: { f: 'a' } });
        expect(plain({ f: owner }, {}, stripe!, hubspot!, 'ask')).toEqual({ ...nothing, remember: {} });
      }
    }
  });

  it('does not hold back the others, and an empty value that is there still empties the other side', () => {
    const r = plain({ f: 'both', g: 'both' }, { f: 'a', g: 'a' }, { f: 'a', g: 'a' }, { g: '' }, 'ask');
    expect(r).toEqual({ toStripe: { g: '' }, toHubspot: {}, remember: { f: 'a', g: '' }, ask: [] });
  });

  it.each(['constructor', 'toString', 'valueOf'])('a field named %s is treated like any other', (f) => {
    const nothing = { toStripe: {}, toHubspot: {}, remember: {}, ask: [] };
    expect(plain({ [f]: 'both' }, {}, {}, { [f]: 'h' }, 'ask')).toEqual(nothing); // not read
    expect(plain({ [f]: 'both' }, {}, { [f]: 's' }, {}, 'ask')).toEqual(nothing);
    expect(plain({ [f]: 'both' }, {}, { [f]: '' }, { [f]: 'h' }, 'ask')).toEqual({ ...nothing, toStripe: { [f]: 'h' }, remember: { [f]: 'h' } });
    expect(plain({ [f]: 'both' }, { [f]: 'a' }, { [f]: 'b' }, { [f]: 'a' }, 'ask')).toEqual({ ...nothing, toHubspot: { [f]: 'b' }, remember: { [f]: 'b' } });
  });
});

describe('reconcile: one value in two forms', () => {
  const same = (field: string, stripe: string, hubspot: string) => {
    for (const owner of ['stripe', 'hubspot', 'both'] as const) {
      for (const base of [{}, { [field]: stripe }, { [field]: hubspot }] as Record<string, string>[]) {
        const r = plain({ [field]: owner }, base, { [field]: stripe }, { [field]: hubspot }, 'ask');
        expect([r.toStripe, r.toHubspot, r.ask]).toEqual([{}, {}, []]);
      }
    }
  };

  it('an email in capitals and in small letters is one email, and another email is still a change', () => {
    same('email', 'Pat@Example.test', 'pat@example.test');
    const r = plain({ email: 'both' }, { email: 'Pat@Example.test' }, { email: 'Pat@Example.test' }, { email: 'sam@example.test' }, 'ask');
    expect(r.toStripe).toEqual({ email: 'sam@example.test' });
    expect(one('both', 'a', 'a', 'A').toStripe).toEqual({ f: 'A' }); // in any other field capitals count
  });

  it('half an emoji and the sign it is sent to Stripe as are one value, so it is not written again and again', () => {
    same('firstname', 'Half\ufffd', 'Half\ud83d');
  });
});

describe('reconcile: a name is one value', () => {
  const withName = (name: string | null) => ({ ...customer, name });
  const named = (firstname: string | null, lastname: string | null): Contact => ({ ...mapped(customer), firstname, lastname });

  it("'Mary Smith' and an empty last name against 'mary smith' in Stripe ends as 'Mary Smith' in Stripe", () => {
    for (const empty of ['', null]) {
      const { at, look } = accounts('both', 'hubspot_wins', withName('mary smith'), named('Mary Smith', empty));
      expect(look()).toEqual({ ...QUIET, toStripe: { name: 'Mary Smith' } });
      expect(look()).toEqual(QUIET);
      expect(at.contact).toEqual(named('Mary Smith', empty));
    }
  });

  it("with HubSpot as owner, 'Mary Smyth' and then 'Mary Smythe' beside an empty last name give Stripe exactly those names", () => {
    const { at, look } = accounts('hubspot', 'stripe_wins', withName('Mary Smith'), named('Mary Smith', null));
    expect(look()).toEqual(QUIET);
    for (const name of ['Mary Smyth', 'Mary Smythe']) {
      at.contact = { ...at.contact, firstname: name };
      expect(look()).toEqual({ ...QUIET, toStripe: { name } });
      expect(look()).toEqual(QUIET);
      expect(at.customer.name).toBe(name);
    }
  });

  it('when one half was not read, the name is written to neither side and what was remembered stays', () => {
    const remembered = { stripe: { firstname: 'Mira', lastname: 'Van Oost' }, hubspot: { firstname: 'Mira', lastname: 'Van Oost' } };
    for (const owner of OWNERS) {
      for (const contact of [{ firstname: 'Ada' }, { lastname: null }] as Contact[]) {
        for (const base of [null, remembered]) {
          const r = reconcile(mapping, every(owner), 'hubspot_wins', base, withName('Mary Smith'), contact);
          expect(r).toEqual({ ...QUIET, remember: base ?? { stripe: {}, hubspot: {} } });
        }
      }
    }
  });

  it("'Mary Ann' and 'Smith' keep their split, and a last name changed to 'Jones' gives 'Mary Ann Jones'", () => {
    for (const owner of ['hubspot', 'both'] as const) {
      const { at, look } = accounts(owner, 'stripe_wins', customer, mapped(customer));
      look();
      at.contact = named('Mary Ann', 'Smith');
      expect(look()).toEqual({ ...QUIET, toStripe: { name: 'Mary Ann Smith' } });
      expect(at.remembered).toMatchObject({
        stripe: { firstname: 'Mary', lastname: 'Ann Smith' },
        hubspot: { firstname: 'Mary Ann', lastname: 'Smith' },
      });
      expect(look()).toEqual(QUIET);
      at.contact = { ...at.contact, lastname: 'Jones' };
      expect(look()).toEqual({ ...QUIET, toStripe: { name: 'Mary Ann Jones' } });
      expect(look()).toEqual(QUIET);
      expect(at.contact).toEqual(named('Mary Ann', 'Jones'));
    }
  });

  it("'Mira' cleared beside 'Van Oost' gives Stripe 'Van Oost', and HubSpot keeps the empty first name", () => {
    for (const empty of ['', null]) {
      const { at, look } = accounts('both', 'stripe_wins', customer, mapped(customer));
      look();
      at.contact = named(empty, 'Van Oost');
      expect(look()).toEqual({ ...QUIET, toStripe: { name: 'Van Oost' } });
      for (let i = 0; i < 3; i++) expect(look()).toEqual(QUIET);
      expect(at.contact).toEqual(named(empty, 'Van Oost'));
    }
  });

  it("a last name typed beside 'Mira', which is Stripe's whole name, is not wiped, also when the name is Stripe's", () => {
    for (const owner of OWNERS) {
      for (const policy of POLICIES) {
        const { at, look } = accounts(owner, policy, withName('Mira'), named('Mira', ''));
        look();
        at.contact = named('Mira', 'Van Oost');
        expect(look()).toEqual(owner === 'stripe' ? QUIET : { ...QUIET, toStripe: { name: 'Mira Van Oost' } });
        for (let i = 0; i < 3; i++) expect(look()).toEqual(QUIET);
        expect(at.contact).toEqual(named('Mira', 'Van Oost'));
      }
    }
  });

  it("a last name that HubSpot already had beside Stripe's 'Mira' at the last sync is not wiped when nobody changed anything", () => {
    const all = mapped(customer);
    const base = { stripe: { ...all, lastname: '' }, hubspot: all };
    for (const owner of OWNERS) {
      for (const policy of POLICIES) {
        const { at, look } = accounts(owner, policy, withName('Mira'), named('Mira', 'Van Oost'), base);
        // As a phone in the same position: HubSpot fills what is empty in Stripe, if it may.
        expect(look()).toEqual(owner === 'stripe' ? QUIET : { ...QUIET, toStripe: { name: 'Mira Van Oost' } });
        expect(look()).toEqual(QUIET);
        expect(at.contact).toEqual(named('Mira', 'Van Oost'));
      }
    }
  });

  it("a last name that was removed in Stripe is emptied in HubSpot", () => {
    for (const owner of ['stripe', 'both'] as const) {
      for (const policy of POLICIES) {
        const { at, look } = accounts(owner, policy, customer, mapped(customer));
        look();
        at.customer = withName('Mira');
        expect(look()).toEqual({ ...QUIET, toHubspot: { lastname: '' } });
        expect(look()).toEqual(QUIET);
      }
    }
  });

  it("with nothing remembered, 'Van Oost' beside 'Mira' in HubSpot stays when Stripe has only 'Mira', and nobody is asked", () => {
    for (const owner of OWNERS) {
      for (const policy of POLICIES) {
        const { at, look } = accounts(owner, policy, withName('Mira'), named('Mira', 'Van Oost'));
        expect(look()).toEqual(owner === 'stripe' ? QUIET : { ...QUIET, toStripe: { name: 'Mira Van Oost' } });
        expect(look()).toEqual(QUIET);
        expect(at.contact).toEqual(named('Mira', 'Van Oost'));
      }
    }
  });

  it("'Mira' changed to 'Ada' in Stripe leaves 'Van Oost', which Stripe never had, in HubSpot", () => {
    const base = { stripe: { ...mapped(customer), lastname: '' }, hubspot: mapped(customer) };
    for (const policy of POLICIES) {
      const after = (owner: Owner) => {
        const { at, look } = accounts(owner, policy, withName('Ada'), named('Mira', 'Van Oost'), base);
        const wrote = look();
        expect(look()).toEqual(QUIET);
        return { ...wrote, name: at.customer.name, first: at.contact.firstname, last: at.contact.lastname };
      };
      expect(after('stripe')).toEqual({ ...QUIET, toHubspot: { firstname: 'Ada' }, name: 'Ada', first: 'Ada', last: 'Van Oost' });
      expect(after('both')).toEqual({
        toStripe: { name: 'Ada Van Oost' }, toHubspot: { firstname: 'Ada' }, ask: [], name: 'Ada Van Oost', first: 'Ada', last: 'Van Oost',
      });
      expect(after('hubspot')).toEqual({ ...QUIET, toStripe: { name: 'Mira Van Oost' }, name: 'Mira Van Oost', first: 'Mira', last: 'Van Oost' });
    }
  });

  it("two different first names beside a last name that Stripe never had follow the policy, and the last name stays", () => {
    const base = { stripe: { ...mapped(customer), lastname: '' }, hubspot: mapped(customer) };
    for (const before of [null, base]) {
      const r = (policy: Policy) => {
        const { remember: _remember, ...rest } = reconcile(mapping, every('both'), policy, before, withName('Ada'), named('Eva', 'Van Oost'));
        return rest;
      };
      expect(r('stripe_wins')).toEqual({ ...QUIET, toStripe: { name: 'Ada Van Oost' }, toHubspot: { firstname: 'Ada' } });
      expect(r('hubspot_wins')).toEqual({ ...QUIET, toStripe: { name: 'Eva Van Oost' } });
      expect(r('ask')).toEqual({ ...QUIET, ask: [{ field: 'name', stripe: 'Ada', hubspot: 'Eva Van Oost' }] });
    }
  });

  it("with nothing remembered, 'Mira' in Stripe fills an empty first name beside 'Van Oost', without doubling a word", () => {
    for (const policy of POLICIES) {
      const r = (first: string | null, last: string) => reconcile(mapping, every('both'), policy, null, withName('Mira'), named(first, last));
      expect(r(null, 'Van Oost')).toMatchObject({ toStripe: { name: 'Mira Van Oost' }, toHubspot: { firstname: 'Mira' }, ask: [] });
      expect(r('', 'Mira Van Oost')).toMatchObject({ toStripe: { name: 'Mira Van Oost' }, toHubspot: {}, ask: [] });
    }
    // Stripe's one word is HubSpot's last name already: nothing is left to send there.
    const r = reconcile(mapping, every('both'), 'stripe_wins', null, withName('Quill'), named('Eva', 'Quill'));
    expect([r.toStripe, r.toHubspot]).toEqual([{}, { firstname: '' }]);
  });

  it("a name of one word that HubSpot keeps as the last name is Stripe's too, so a new name in Stripe replaces it", () => {
    for (const owner of ['stripe', 'both'] as const) {
      const { at, look } = accounts(owner, 'ask', withName('Quill'), named('', 'Quill'));
      expect(look()).toEqual(QUIET);
      at.customer = withName('Quills');
      expect(look()).toEqual({ ...QUIET, toHubspot: { firstname: 'Quills', lastname: '' } });
      expect(look()).toEqual(QUIET);
    }
  });

  it.each([
    ['Ada', 'Van Oost', { firstname: 'Mira' }],
    ['', 'Van Oost', { firstname: 'Mira' }],
    ['Ada', 'Mira', { firstname: '' }], // the last name has the word: it is not doubled
    [null, 'Mira Van Oost', {}],
    ['Mira', 'Mira', {}],
  ])("beside Stripe's own 'Mira', '%s' and '%s' in HubSpot lose no last name and double no word", (firstname, lastname, toHubspot) => {
    const { at, look } = accounts('stripe', 'ask', withName('Mira'), named('Mira', ''));
    look();
    at.contact = named(firstname, lastname);
    expect(look()).toEqual({ ...QUIET, toHubspot });
    expect(look()).toEqual(QUIET);
  });

  it('a new name in Stripe is split at the first space, and only the half that differs is written', () => {
    const { at, look } = accounts('both', 'ask', customer, mapped(customer));
    look();
    at.customer = withName('Mira Quill');
    expect(look()).toEqual({ ...QUIET, toHubspot: { lastname: 'Quill' } });
    at.customer = withName(null);
    expect(look()).toEqual({ ...QUIET, toHubspot: { firstname: '', lastname: '' } });
    expect(look()).toEqual(QUIET);
  });

  it('one space or two is one name, and stays as each side has it', () => {
    const r = reconcile(mapping, every('both'), 'ask', null, withName(' Mira  Van  Oost'), named('Mira ', 'Van Oost'));
    expect([r.toStripe, r.toHubspot, r.ask]).toEqual([{}, {}, []]);
  });

  it('two different names wait for a person as one, with both whole names', () => {
    const r = reconcile(mapping, every('both'), 'ask', null, withName('Mira Quill'), { ...named('Ada', 'Van Oost'), city: null });
    expect(r.ask).toEqual([{ field: 'name', stripe: 'Mira Quill', hubspot: 'Ada Van Oost' }]);
    expect([r.toStripe, r.toHubspot]).toEqual([{}, { city: 'Tarnby' }]);
    expect(Object.keys(r.remember.hubspot)).not.toContain('firstname');
  });

  it('gives the same name there and back, for 1,000 random names with single spaces', async () => {
    const word = fc.string({ unit: 'grapheme', minLength: 1, maxLength: 8 }).filter((w) => !/\s/.test(w));
    await fc.assert(
      fc.property(fc.array(word, { minLength: 1, maxLength: 5 }), (words) => {
        const name = words.join(' ');
        const { firstname, lastname } = mapped(withName(name));
        const r = reconcile(mapping, every('hubspot'), 'ask', null, withName(null), { firstname: firstname!, lastname: lastname! });
        expect(r.toStripe).toEqual({ name });
      }),
      { numRuns: 1_000 },
    );
  });
});

describe('reconcile: the country', () => {
  const inCountry = (country: string | null) => ({ ...customer, address: { ...customer.address!, country } });
  const at = (country: string | null, phone = customer.phone): Contact => ({ ...mapped(customer), country, phone });
  const before = (country: string): Remembered => ({ stripe: { ...mapped(customer), country }, hubspot: { ...mapped(customer), country } });

  it("'Belgium' is written to neither side and waits for a person, while the other changes of the contact go", () => {
    for (const [owner, policy] of [['hubspot', 'ask'], ['both', 'ask'], ['both', 'hubspot_wins'], ['both', 'stripe_wins']] as const) {
      const { at: now, look } = accounts(owner, policy, inCountry('DK'), at('Belgium', '+10000000002'), before('DK'));
      const ask = [{ field: 'country', stripe: 'DK', hubspot: 'Belgium' }];
      expect(look()).toEqual({ toStripe: { phone: '+10000000002' }, toHubspot: {}, ask });
      expect(look()).toEqual({ ...QUIET, ask }); // it goes on waiting
      now.contact = { ...now.contact, country: 'be' };
      expect(look()).toEqual({ ...QUIET, toStripe: { address: { country: 'BE' } } });
      expect(look()).toEqual(QUIET);
    }
  });

  it('waits too when nothing is remembered and Stripe has no country', () => {
    const r = reconcile(mapping, every('both'), 'ask', null, inCountry(null), at('Belgium'));
    expect([r.toStripe, r.toHubspot, r.ask]).toEqual([{}, {}, [{ field: 'country', stripe: '', hubspot: 'Belgium' }]]);
  });

  it.each(['XX', 'UK', 'ZZ', 'B', 'BEL', 'B E', '12', '\u00df', '\ufb01'])('%s is no country code in use', (country) => {
    const r = reconcile(mapping, every('hubspot'), 'ask', before('DK'), inCountry('DK'), at(country));
    expect([r.toStripe, r.toHubspot, r.ask]).toEqual([{}, {}, [{ field: 'country', stripe: 'DK', hubspot: country }]]);
  });

  it("'be' and 'BE' are one value, and an emptied country empties it in Stripe", () => {
    for (const owner of OWNERS) {
      for (const [s, h] of [['BE', 'be'], ['be', 'BE']] as const) {
        for (const base of [null, before('BE'), before('be')]) {
          const r = reconcile(mapping, every(owner), 'ask', base, inCountry(s), at(h));
          expect([r.toStripe, r.toHubspot, r.ask]).toEqual([{}, {}, []]);
        }
      }
    }
    expect(reconcile(mapping, every('both'), 'ask', before('DK'), inCountry('DK'), at(null)).toStripe).toEqual({ address: { country: '' } });
  });

  it('is known by its Stripe field, whatever the HubSpot field is called', () => {
    const doc = contactDoc([{ from: 'address.country', to: 'land' }]);
    expect(reconcile(doc, { land: 'hubspot' }, 'ask', null, customer, { land: 'be' }).toStripe).toEqual({ address: { country: 'BE' } });
    expect(reconcile(doc, { land: 'hubspot' }, 'ask', null, customer, { land: 'Belgium' }).ask).toEqual([{ field: 'land', stripe: 'DK', hubspot: 'Belgium' }]);
  });
});

describe('reconcile: a value too long for Stripe', () => {
  // Stripe's limits: a name 256 characters, an email 512, a phone 20.
  const email = (length: number) => 'a'.repeat(length - '@example.test'.length) + '@example.test';
  const CASES: [field: string, limit: number, inHubspot: (length: number) => Contact, written: (length: number) => StripeCustomerChange][] = [
    ['name', 256, (n) => ({ firstname: 'Ada', lastname: 'x'.repeat(n - 4) }), (n) => ({ name: `Ada ${'x'.repeat(n - 4)}` })],
    ['email', 512, (n) => ({ email: email(n) }), (n) => ({ email: email(n) })],
    ['phone', 20, (n) => ({ phone: '1'.repeat(n) }), (n) => ({ phone: '1'.repeat(n) })],
  ];
  const before = { stripe: mapped(customer), hubspot: mapped(customer) };
  const MAY = [['hubspot', 'ask'], ['both', 'ask'], ['both', 'hubspot_wins'], ['both', 'stripe_wins']] as const;

  it.each(CASES)('a %s over %i characters is written to neither side and waits for a person, while the other changes go', (field, limit, inHubspot, written) => {
    for (const [owner, policy] of MAY) {
      const { at, look } = accounts(owner, policy, customer, { ...mapped(customer), ...inHubspot(limit + 1), city: 'Skagen' }, before);
      const hubspot = Object.values(written(limit + 1))[0] as string;
      expect(hubspot).toHaveLength(limit + 1);
      const ask = [{ field, stripe: customer[field as 'name'], hubspot }];
      expect(look()).toEqual({ toStripe: { address: { city: 'Skagen' } }, toHubspot: {}, ask });
      expect(look()).toEqual({ ...QUIET, ask }); // it goes on waiting
      at.contact = { ...at.contact, ...inHubspot(limit) };
      expect(look()).toEqual({ ...QUIET, toStripe: written(limit) });
      expect(look()).toEqual(QUIET);
    }
  });

  it.each(CASES)('a %s of exactly %i characters goes through', (_field, limit, inHubspot, written) => {
    for (const [owner, policy] of MAY) {
      const r = reconcile(mapping, every(owner), policy, before, customer, { ...mapped(customer), ...inHubspot(limit) });
      expect([r.toStripe, r.toHubspot, r.ask]).toEqual([written(limit), {}, []]);
    }
  });

  it("Stripe's new first name and HubSpot's last name are measured as one too, and neither side is written", () => {
    const at = (last: string) => {
      const all = { ...mapped(customer), lastname: last };
      const r = reconcile(mapping, every('both'), 'stripe_wins', { stripe: { ...all, lastname: '' }, hubspot: all }, { ...customer, name: 'Beatrice' }, all);
      return [r.toStripe, r.toHubspot, r.ask];
    };
    const fits = 'x'.repeat(256 - 'Beatrice '.length);
    expect(at(fits)).toEqual([{ name: `Beatrice ${fits}` }, { firstname: 'Beatrice' }, []]);
    expect(at(`${fits}x`)).toEqual([{}, {}, [{ field: 'name', stripe: 'Beatrice', hubspot: `Mira ${fits}x` }]]);
  });

  it('holds nothing back that does not go to Stripe', () => {
    const long = { firstname: 'Ada', lastname: 'x'.repeat(300), email: email(600), phone: '1'.repeat(30) };
    const r = reconcile(mapping, every('stripe'), 'ask', before, customer, { ...mapped(customer), ...long });
    expect([r.toStripe, r.ask]).toEqual([{}, []]);
    expect(r.toHubspot).toEqual({ firstname: 'Mira', lastname: 'Van Oost', email: customer.email, phone: customer.phone });
  });

  it('an emoji is one character', () => {
    const r = reconcile(mapping, every('hubspot'), 'ask', before, customer, { ...mapped(customer), firstname: '\u{1f600}'.repeat(256), lastname: '' });
    expect([r.toStripe, r.ask]).toEqual([{ name: '\u{1f600}'.repeat(256) }, []]);
  });
});

describe('reconcile: the two sides did not hold the same at the last sync', () => {
  const email = (stripe: string | null, hubspot: string | null, base: [string, string], owner: Owner, policy: Policy) => {
    const all = mapped(customer);
    return reconcile(mapping, every(owner), policy, { stripe: { ...all, email: base[0] }, hubspot: { ...all, email: base[1] } },
      { ...customer, email: stripe }, { ...all, email: hubspot });
  };

  it('while a new email from Stripe waits for another contact, the old one is never written back to Stripe', () => {
    for (const owner of OWNERS) {
      for (const policy of POLICIES) {
        for (const inStripe of ['New@example.test', 'newer@example.test', null]) {
          let r = email(inStripe, 'old@example.test', ['New@example.test', 'old@example.test'], owner, policy);
          expect([r.toStripe, r.ask]).toEqual([{}, []]);
          // Stripe's email is offered to HubSpot again, unless only HubSpot may change it.
          expect(r.toHubspot).toEqual(owner === 'hubspot' ? {} : { email: inStripe ?? '' });
          if (owner !== 'hubspot') continue;
          r = reconcile(mapping, every(owner), policy, r.remember, { ...customer, email: inStripe }, { ...mapped(customer), email: 'old@example.test' });
          expect([r.toStripe, r.toHubspot, r.ask]).toEqual([{}, {}, []]);
        }
      }
    }
  });

  it('an email that a person changed in HubSpot since does go to Stripe', () => {
    for (const owner of ['hubspot', 'both'] as const) {
      const r = email('new@example.test', 'third@example.test', ['new@example.test', 'old@example.test'], owner, 'stripe_wins');
      expect([r.toStripe, r.toHubspot]).toEqual([{ email: 'third@example.test' }, {}]);
    }
  });

  it("a value typed in HubSpot into a field that is and was empty in Stripe is not wiped, also when the field is Stripe's", () => {
    const c = { ...customer, phone: null };
    for (const owner of OWNERS) {
      for (const policy of POLICIES) {
        const { at, look } = accounts(owner, policy, c, { ...mapped(c), phone: null });
        look();
        at.contact = { ...at.contact, phone: '+10000000009' };
        expect(look()).toEqual(owner === 'stripe' ? QUIET : { ...QUIET, toStripe: { phone: '+10000000009' } });
        expect(look()).toEqual(QUIET);
        expect(at.contact.phone).toBe('+10000000009');
      }
    }
  });

  it("a value typed in Stripe into a field that is and was empty in HubSpot is not wiped either, also when the field is HubSpot's", () => {
    expect(one('hubspot', '', '222', '')).toEqual({ toStripe: {}, toHubspot: {}, remember: { f: '' }, ask: [] });
  });

  it('a field that was removed and put back in HubSpot is empty there, which empties nothing in Stripe', () => {
    const all = mapped(customer);
    const forgotten = { stripe: all, hubspot: { ...all, lastname: '', phone: '' } }; // as the sync remembers it then
    const put = { ...all, lastname: null, phone: null };
    const r = (owner: Owner) => reconcile(mapping, every(owner), 'hubspot_wins', forgotten, customer, put);
    for (const owner of ['stripe', 'both'] as const) {
      const { remember: _remember, ...writes } = r(owner);
      expect(writes).toEqual({ ...QUIET, toHubspot: { lastname: 'Van Oost', phone: customer.phone } });
    }
    expect(r('hubspot')).toEqual({ ...QUIET, remember: forgotten });
  });
});

describe('reconcile: what goes to Stripe', () => {
  /** A contact edited after a sync at which both sides held the same. */
  const edited = (edit: Contact, whole = true, doc = mapping, settings = every('both')) => {
    const all = mapped(customer, doc);
    return reconcile(doc, settings, 'ask', { stripe: all, hubspot: all }, customer, whole ? { ...all, ...edit } : edit);
  };

  it.each<[Contact, StripeCustomerChange]>([
    [{ firstname: 'Ada' }, { name: 'Ada Van Oost' }],
    [{ lastname: 'Quill' }, { name: 'Mira Quill' }],
    [{ firstname: 'Ada', lastname: 'Quill' }, { name: 'Ada Quill' }],
    [{ firstname: '' }, { name: 'Van Oost' }],
    [{ lastname: '' }, { name: 'Mira' }],
    [{ firstname: '', lastname: '' }, { name: '' }],
    [{ firstname: null, lastname: null }, { name: '' }],
    [{ email: 'ada@example.test' }, { email: 'ada@example.test' }],
    [{ phone: '+10000000002' }, { phone: '+10000000002' }],
    [{ phone: '' }, { phone: '' }],
    [{ phone: null }, { phone: '' }],
    [{ city: 'Skagen' }, { address: { city: 'Skagen' } }],
    [{ country: '' }, { address: { country: '' } }],
    [{ city: 'Ghent', country: 'BE' }, { address: { city: 'Ghent', country: 'BE' } }],
  ])('%o on the contact changes %o in Stripe and nothing else', (edit, want) => {
    const r = edited(edit);
    expect([r.toStripe, r.toHubspot, r.ask]).toEqual([want, {}, []]);
    // also when only the changed fields were read, except for half a name
    const half = 'firstname' in edit !== 'lastname' in edit;
    expect(edited(edit, false).toStripe).toEqual(half ? {} : want);
  });

  it('gives half an emoji as text that can be sent, and then has nothing left to change', () => {
    const { at, look } = accounts('both', 'ask', customer, mapped(customer));
    look();
    at.contact = { ...at.contact, lastname: 'Half\ud83d', phone: '\ude00', city: 'Whole \u{1f600}' };
    const { toStripe } = look();
    expect(toStripe).toEqual({ name: 'Mira Half\ufffd', phone: '\ufffd', address: { city: 'Whole \u{1f600}' } });
    expect(() => encodeURIComponent(toStripe.name! + toStripe.phone)).not.toThrow();
    expect(look()).toEqual(QUIET);
  });

  it.each<[string, Partial<StripeCustomer>]>([
    ['a plain customer', {}],
    ['an email in capitals', { email: 'Mira@Example.TEST' }],
    ['double spaces in the name', { name: ' Mira  Van  Oost ' }],
    ['one word as a name', { name: 'Mira' }],
    ['nothing filled in', { name: null, email: null, phone: null, address: null }],
    ['half an emoji', { name: 'Half\ud83d Oost', phone: '\ude00' }],
  ])('a contact as the mapping writes it gives nothing to write to either side: %s', (_name, part) => {
    const c = { ...customer, ...part };
    const stripe = mapped(c);
    const hubspot = { ...stripe, email: stripe.email!.toLowerCase() }; // HubSpot keeps emails in small letters
    for (const owner of OWNERS) {
      for (const base of [null, { stripe, hubspot }, { stripe: hubspot, hubspot: stripe }]) {
        const r = reconcile(mapping, every(owner), 'ask', base, c, hubspot);
        expect(r).toEqual({ ...QUIET, remember: { stripe, hubspot } });
      }
    }
  });

  it('never gives our own id, a fixed value, half a name, a changed value or anything of a payment', () => {
    const wrong = (doc: MappingDoc, edit: Contact) => {
      const settings = Object.fromEntries(Object.keys(edit).map((k) => [k, 'hubspot' as const]));
      return edited(edit, true, doc, settings);
    };
    expect(wrong(mapping, { stripe_customer_id: 'cus_2' }).toStripe).toEqual({});
    expect(wrong({ ...mapping, constants: { lifecyclestage: 'customer' } }, { lifecyclestage: 'lead' }).toStripe).toEqual({});
    expect(wrong(contactDoc([{ from: 'name', to: 'firstname', transform: 'first_name' }]), { firstname: 'Ada' }).toStripe).toEqual({});
    expect(wrong(contactDoc([{ from: 'address.country', to: 'country', transform: 'lower' }]), { country: 'be' }).toStripe).toEqual({});
    expect(wrong(defaultMappings().payment_to_deal, { amount: '1.00', dealname: 'Other' }).toStripe).toEqual({});
  });

  it("our own id and the fixed values are put back in HubSpot, and a field without a setting is Stripe's", () => {
    const r = edited({ stripe_customer_id: 'x', phone: '1', lifecyclestage: 'lead' }, true, { ...mapping, constants: { lifecyclestage: 'customer' } }, {});
    expect([r.toStripe, r.toHubspot]).toEqual([{}, { stripe_customer_id: 'cus_1', phone: customer.phone, lifecyclestage: 'customer' }]);
    expect(Object.keys(r.remember.hubspot)).not.toContain('lifecyclestage');
  });

  it('a field of the customer that is missing was not read, and one that is null is empty', () => {
    const { phone: _phone, ...without } = customer;
    const all = mapped(customer);
    const r = (c: object) => reconcile(mapping, every('stripe'), 'ask', { stripe: all, hubspot: all }, c as StripeCustomer, all).toHubspot;
    expect(r(without)).toEqual({});
    expect(r({ ...customer, phone: null })).toEqual({ phone: '' });
    expect(r({ ...customer, address: null })).toEqual({ city: '', country: '' });
    expect(r({ ...customer, address: { city: 'Tarnby' } })).toEqual({});
    const odd = contactDoc([{ from: 'metadata.constructor', to: 'note' }]); // every object seems to have one
    expect(reconcile(odd, {}, 'ask', null, customer, { note: 'kept' }).toHubspot).toEqual({});
  });
});

describe('reconcile: doing what it says and asking again', () => {
  // The phone and the name also fill a second field, which is Stripe's: it has to follow what HubSpot sends to Stripe.
  const doc = contactDoc([
    { from: 'phone', to: 'mobilephone' },
    { from: 'name', to: 'nickname', transform: 'first_name' },
    ...mapping.fields,
  ], { lifecyclestage: 'customer' });
  // The long word fits in a name for Stripe once, not twice.
  const word = fc.oneof({ weight: 12, arbitrary: fc.constantFrom('Mary', 'mary', 'Ann', 'Smith', 'Van', 'O\ud83d') }, fc.constant('x'.repeat(130)));
  const words = (min: number, max: number) => fc.array(word, { minLength: min, maxLength: max }).map((w) => w.join(' '));
  const none = fc.constantFrom('', null, undefined); // empty, empty, and not read
  const some = (...values: string[]) => fc.oneof({ weight: 3, arbitrary: fc.constantFrom(...values) }, none);
  const halves = fc.oneof(
    { weight: 4, arbitrary: fc.tuple(words(1, 4), fc.nat(4)).map(([name, at]) => {
      const w = name.split(' ');
      return [w.slice(0, at).join(' '), w.slice(at).join(' ')];
    }) },
    fc.tuple(fc.oneof(words(1, 2), none), fc.oneof(words(1, 2), none)),
  );
  const contact = fc.record({
    halves, email: some('a@x.test', 'A@x.test', 'b@x.test', `${'a'.repeat(505)}@x.test`), phone: some('1', '2', '1'.repeat(20), '1'.repeat(21)), mobilephone: some('1', '2'), nickname: some('Mary'),
    city: some('Ghent', 'Oslo'), country: some('BE', 'be', 'NO', 'Belgium'), stripe_customer_id: some('cus_1', 'cus_2'), lifecyclestage: some('lead'),
  }).map(({ halves: [firstname, lastname], ...rest }) => present({ ...rest, firstname, lastname }));
  const stripe = fc.record({
    name: fc.oneof({ weight: 4, arbitrary: words(1, 4) }, none), email: some('a@x.test', 'A@x.test', 'b@x.test'), phone: some('1', '2'),
    address: fc.oneof({ weight: 5, arbitrary: fc.record({ city: some('Ghent', 'Oslo'), country: some('BE', 'be', 'NO') }).map(present) }, none),
  }).map((c) => present({ id: 'cus_1', metadata: {}, ...c }) as unknown as StripeCustomer);
  function present<T extends object>(o: T): Record<string, string | null> {
    return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));
  }
  const text = (o: Contact) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, v ?? '']));
  const remembered = fc.option(fc.record({ stripe: contact.map(text), hubspot: contact.map(text) }));
  const who = fc.constantFrom<Owner>(...OWNERS);
  const settings = fc.record({ name: who, email: who, phone: who, city: who, country: who })
    .map(({ name, ...rest }) => ({ ...rest, firstname: name, lastname: name }));
  const nameOf = (c: Contact) => [c.firstname, c.lastname].filter(Boolean).join(' ').toWellFormed();

  const wordsOf = (name: string) => name.toWellFormed().toLowerCase().split(' ').filter(Boolean);
  const count = (words: string[], word: string) => words.filter((w) => w === word).length;

  it('gives nothing to write over 10,000 random contacts, and no word of a name is doubled or lost', async () => {
    const seen = { wrote: 0, nothingRemembered: 0, renamed: 0, tooLong: 0 };
    const cases = fc.tuple(stripe, contact, remembered, fc.constantFrom('random', 'same name in Stripe', 'same contact', 'same first name'), fc.boolean())
      .map(([c, h, random, kind, oneWord]): [StripeCustomer, Contact, Remembered | null] => {
        if (oneWord && c.name) c = { ...c, name: c.name.split(' ')[0]! };
        if (kind === 'same first name') return [c, 'firstname' in h && c.name ? { ...h, firstname: c.name.split(' ')[0]! } : h, null];
        if (!random || kind === 'random') return [c, h, random];
        if (kind === 'same contact') return [c, h, { stripe: random.stripe, hubspot: { ...random.hubspot, ...text(h) } }];
        const { firstname, lastname } = mapped(c);
        return [c, h, 'name' in c ? { ...random, stripe: { ...random.stripe, firstname: firstname!, lastname: lastname! } } : random];
      });
    await fc.assert(
      fc.property(settings, fc.constantFrom<Policy>(...POLICIES), cases, (set, policy, [c, h, base]) => {
        const first = reconcile(doc, set, policy, base, c, h);
        const c2 = changed(c, first.toStripe);
        const h2 = { ...h, ...first.toHubspot };
        const again = reconcile(doc, set, policy, first.remember, c2, h2);
        expect(again).toEqual({ ...QUIET, remember: first.remember, ask: first.ask });

        const both = (o: Contact | undefined): o is Contact => !!o && 'firstname' in o && 'lastname' in o;
        const known = both(base?.stripe) && both(base?.hubspot);
        const asked = first.ask.some(({ field }) => field === 'name');
        // A last name in HubSpot that Stripe has not now and had not before, not even as its whole name.
        const had = known && (base!.stripe.lastname || nameOf(base!.stripe) === nameOf(h));
        const stays = 'name' in c && !c.name?.includes(' ') && both(h) && h.lastname && !had;
        if (stays) {
          expect(h2.lastname).toBe(h.lastname);
          if (set.firstname !== 'stripe' && !asked) expect(` ${c2.name?.toWellFormed()}`.endsWith(` ${h.lastname!.toWellFormed()}`)).toBe(true);
          if (!known && c.name && c.name === h.firstname) {
            seen.nothingRemembered++;
            expect([first.toHubspot.firstname, asked && nameOf(h).length <= 256]).toEqual([undefined, false]);
          }
          if (known && c.name && base!.stripe.firstname && nameOf(base!.stripe) !== nameOf({ firstname: c.name }) && ['firstname', 'lastname'].every((k) => base!.hubspot[k] === h[k])) {
            seen.renamed++;
            if (set.firstname === 'hubspot') expect(c2.name?.toWellFormed() === nameOf(h) || asked).toBe(true);
            else if (!asked) expect(wordsOf(nameOf(h2))).toContain(wordsOf(c.name)[0]);
            if (asked) expect(nameOf(h).length + c.name.length).toBeGreaterThan(256);
          }
        } else {
          // Any other name that is written is the whole name of the other side, word for word.
          if (first.toStripe.name !== undefined) expect(first.toStripe.name).toBe(nameOf(h));
          if ('firstname' in first.toHubspot || 'lastname' in first.toHubspot) expect(nameOf(h2)).toBe((c.name ?? '').toWellFormed());
        }
        // No side ends with a word more often than one of them had it.
        if (both(h) && 'name' in c) {
          const [inStripe, inHubspot] = [wordsOf(c.name ?? ''), wordsOf(nameOf(h))];
          for (const end of [wordsOf(c2.name ?? ''), wordsOf(nameOf(h2))]) {
            for (const w of end) if (count(end, w) > Math.max(count(inStripe, w), count(inHubspot, w))) expect.fail(`"${w}" is doubled`);
          }
        }

        // Nothing too long is sent, and what waits for that is written to neither side.
        const { name, email, phone } = first.toStripe;
        expect([[name, 256], [email, 512], [phone, 20]].filter(([v, limit]) => v && [...v as string].length > (limit as number))).toEqual([]);
        for (const { field, hubspot } of first.ask) {
          expect(first.toStripe).not.toHaveProperty(field);
          for (const f of field === 'name' ? ['firstname', 'lastname'] : [field]) expect(first.toHubspot).not.toHaveProperty(f);
          if (hubspot.length > (({ name: 256, email: 512, phone: 20 } as Record<string, number>)[field] ?? Infinity)) seen.tooLong++;
        }
        // What was not read is not written.
        if (Object.keys(first.toHubspot).some((field) => !(field in h))) expect.fail('a field that was not read is written');
        if (!('firstname' in h && 'lastname' in h) || !('name' in c)) expect(first.toStripe.name).toBeUndefined();
        if (!['BE', 'NO', ''].includes(first.toStripe.address?.country ?? '')) expect.fail('not a country code');
        if (Object.keys(first.toStripe).length && Object.keys(first.toHubspot).length) seen.wrote++;
      }),
      { numRuns: 10_000 },
    );
    expect(seen.wrote).toBeGreaterThan(1_000); // the cases are not empty ones
    expect(Math.min(seen.nothingRemembered, seen.renamed, seen.tooLong), JSON.stringify(seen)).toBeGreaterThanOrEqual(100);
  }, 60_000);
});
