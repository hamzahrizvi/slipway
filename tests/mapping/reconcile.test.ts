import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { reconcile } from '../../src/mapping/reconcile.ts';
import type { Owner, Policy } from '../../src/mapping/reconcile.ts';

/** One field called "f". '' is an empty value; base undefined means nothing is remembered yet. */
const one = (owner: Owner, base: string | undefined, stripe: string, hubspot: string, policy: Policy = 'stripe_wins') =>
  reconcile({ f: owner }, base === undefined ? {} : { f: base }, { f: stripe }, { f: hubspot }, policy);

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
    const r = reconcile(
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
        expect(reconcile({ f: owner }, { f: 'a' }, stripe!, hubspot!, 'ask')).toEqual({ ...nothing, remember: { f: 'a' } });
        expect(reconcile({ f: owner }, {}, stripe!, hubspot!, 'ask')).toEqual({ ...nothing, remember: {} });
      }
    }
  });

  it('does not hold back the others, and an empty value that is there still empties the other side', () => {
    const r = reconcile({ f: 'both', g: 'both' }, { f: 'a', g: 'a' }, { f: 'a', g: 'a' }, { g: '' }, 'ask');
    expect(r).toEqual({ toStripe: { g: '' }, toHubspot: {}, remember: { f: 'a', g: '' }, ask: [] });
  });

  it.each(['constructor', 'toString', 'valueOf'])('a field named %s is treated like any other', (f) => {
    const nothing = { toStripe: {}, toHubspot: {}, remember: {}, ask: [] };
    expect(reconcile({ [f]: 'both' }, {}, {}, { [f]: 'h' }, 'ask')).toEqual(nothing); // not read
    expect(reconcile({ [f]: 'both' }, {}, { [f]: 's' }, {}, 'ask')).toEqual(nothing);
    expect(reconcile({ [f]: 'both' }, {}, { [f]: '' }, { [f]: 'h' }, 'ask')).toEqual({ ...nothing, toStripe: { [f]: 'h' }, remember: { [f]: 'h' } });
    expect(reconcile({ [f]: 'both' }, { [f]: 'a' }, { [f]: 'b' }, { [f]: 'a' }, 'ask')).toEqual({ ...nothing, toHubspot: { [f]: 'b' }, remember: { [f]: 'b' } });
  });
});

describe('reconcile: one value in two forms', () => {
  const same = (field: string, stripe: string, hubspot: string) => {
    for (const owner of ['stripe', 'hubspot', 'both'] as const) {
      for (const base of [{}, { [field]: stripe }, { [field]: hubspot }] as Record<string, string>[]) {
        const r = reconcile({ [field]: owner }, base, { [field]: stripe }, { [field]: hubspot }, 'ask');
        expect([r.toStripe, r.toHubspot, r.ask]).toEqual([{}, {}, []]);
      }
    }
  };

  it('an email in capitals and in small letters is one email, and another email is still a change', () => {
    same('email', 'Pat@Example.test', 'pat@example.test');
    const r = reconcile({ email: 'both' }, { email: 'Pat@Example.test' }, { email: 'Pat@Example.test' }, { email: 'sam@example.test' }, 'ask');
    expect(r.toStripe).toEqual({ email: 'sam@example.test' });
    expect(one('both', 'a', 'a', 'A').toStripe).toEqual({ f: 'A' }); // in any other field capitals count
  });

  it('half an emoji and the sign it is sent to Stripe as are one value, so it is not written again and again', () => {
    same('firstname', 'Half\ufffd', 'Half\ud83d');
  });
});

describe('reconcile: doing what it says and asking again', () => {
  /** What one side holds, or what is remembered. Without the field: not read, or nothing remembered. */
  const held = fc.constantFrom<Record<string, string>[]>({}, { f: '' }, { f: 'a' }, { f: 'b' }, { f: 'c' });
  const owner = fc.constantFrom<Owner>('stripe', 'hubspot', 'both');
  const policy = fc.constantFrom<Policy>('stripe_wins', 'hubspot_wins', 'ask');

  it('gives nothing to write over 10,000 random cases, except fields that wait for a person', async () => {
    await fc.assert(
      fc.property(owner, held, held, held, policy, (o, base, stripe, hubspot, p) => {
        const first = reconcile({ f: o }, base, stripe, hubspot, p);
        const s = { ...stripe, ...first.toStripe };
        const h = { ...hubspot, ...first.toHubspot };
        const again = reconcile({ f: o }, first.remember, s, h, p);
        expect(again.toStripe).toEqual({});
        expect(again.toHubspot).toEqual({});
        expect(again.ask.length).toBe(first.ask.length);
      }),
      { numRuns: 10_000 },
    );
  });
});
