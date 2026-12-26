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
  it("Stripe's value goes to HubSpot, whoever owns the field", () => {
    for (const owner of ['stripe', 'hubspot', 'both'] as const) {
      const r = one(owner, undefined, 's', 'h');
      expect(r).toEqual({ toStripe: {}, toHubspot: { f: 's' }, remember: { f: 's' }, ask: [] });
    }
  });

  it('an empty value in Stripe wipes nothing HubSpot has, and nothing is remembered', () => {
    expect(one('both', undefined, '', 'h')).toEqual({ toStripe: {}, toHubspot: {}, remember: {}, ask: [] });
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

  it('nothing is ever written to Stripe', () => {
    fc.assert(
      fc.property(fc.constantFrom('stripe', 'hubspot', 'both'), fc.string(), fc.string(), (owner, s, h) => {
        expect(one(owner, undefined, s, h).toStripe).toEqual({});
      }),
    );
  });
});

describe('reconcile: doing what it says and asking again', () => {
  const val = fc.constantFrom('', 'a', 'b', 'c');
  const owner = fc.constantFrom<Owner>('stripe', 'hubspot', 'both');
  const policy = fc.constantFrom<Policy>('stripe_wins', 'hubspot_wins', 'ask');

  it('gives nothing to write over 10,000 random cases, except fields that wait for a person', () => {
    fc.assert(
      fc.property(owner, fc.option(val, { nil: undefined }), val, val, policy, (o, base, stripe, hubspot, p) => {
        const first = one(o, base, stripe, hubspot, p);
        const s = { f: first.toStripe.f ?? stripe };
        const h = { f: first.toHubspot.f ?? hubspot };
        const again = reconcile({ f: o }, first.remember, s, h, p);
        expect(again.toStripe).toEqual({});
        expect(again.toHubspot).toEqual({});
        expect(again.ask.length).toBe(first.ask.length);
      }),
      { numRuns: 10_000 },
    );
  });
});
