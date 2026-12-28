// What Slipway remembers of the last sync, next to what the two simulators hold.
import type { World } from '../../src/core/types.ts';
import { applyMapping, defaultMappings } from '../../src/mapping/mapping.ts';
import type { TestDb } from './db.ts';

type Values = Record<string, string>;
export interface Remembered { stripe: Values; hubspot: Values }

/** Stripe id to all that is stored with its link: the values, and which fields are to be read when they are back. */
export async function raw(db: TestDb, w: World): Promise<Record<string, (Remembered & { removed?: string[] }) | null>> {
  const rows = await db.admin<{ id: string; remembered: Remembered | null }[]>`
    select stripe_id as id, remembered from links where tenant_id = ${w.tenantId}`;
  return Object.fromEntries(rows.map((r) => [r.id, r.remembered]));
}

/** Stripe id to the values that its link remembers, for every link of the world. */
export async function remembered(db: TestDb, w: World): Promise<Record<string, Remembered | null>> {
  return Object.fromEntries(Object.entries(await raw(db, w)).map(([id, r]) => [id, r && { stripe: r.stripe, hubspot: r.hubspot }]));
}

/** What it should be once everything has settled, read from the simulators: every mapped field, '' for an empty one. */
export function held(w: World): Record<string, Remembered | null> {
  const s = w.stripe.admin.snapshot();
  const h = w.hubspot.admin.snapshot();
  const docs = defaultMappings();
  const out: Record<string, Remembered | null> = {};
  const add = (id: string, fields: { to: string }[], stripe: Values, hubspot: Record<string, string | null>) => {
    const all = (from: Record<string, string | null>) => Object.fromEntries(fields.map((f) => [f.to, from[f.to] ?? '']));
    out[id] = { stripe: all(stripe), hubspot: all(hubspot) };
  };
  for (const c of s.customers) {
    const own = h.contacts.find((o) => o.properties.stripe_customer_id === c.id);
    if (c.deleted || !own) out[c.id] = null; // gone from Stripe, or on the contact of another customer
    else add(c.id, docs.customer_to_contact.fields, applyMapping(docs.customer_to_contact, c), own.properties);
  }
  for (const pi of s.paymentIntents.filter((p) => p.status === 'succeeded')) {
    const refunded = s.charges.find((ch) => ch.id === pi.latest_charge)?.amount_refunded ?? 0;
    const deal = h.deals.find((o) => o.properties.stripe_payment_intent_id === pi.id)!;
    add(pi.id, docs.payment_to_deal.fields, applyMapping(docs.payment_to_deal, { ...pi, amount: pi.amount - refunded }), deal.properties);
  }
  return out;
}
