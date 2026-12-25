// Lab code: compares what Stripe holds with what reached HubSpot.
import type { World } from '../core/types.ts';
import { applyMapping, defaultMappings } from '../mapping/mapping.ts';

export interface WorldCheck { lost: string[]; duplicated: string[]; mismatched: string[] }

// ponytail: checks against the default mappings. Pass the tenant's active mapping in when a scenario changes it.
export function checkWorld(world: World): WorldCheck {
  const out: WorldCheck = { lost: [], duplicated: [], mismatched: [] };
  const s = world.stripe.admin.snapshot();
  const h = world.hubspot.admin.snapshot();
  const docs = defaultMappings();
  const contactOf = new Map<string, string>();

  for (const c of s.customers) {
    const found = h.contacts.filter((o) => o.properties.stripe_customer_id === c.id);
    if (found.length > 1) out.duplicated.push(c.id);
    if (c.deleted) continue;
    if (found.length === 0) { out.lost.push(c.id); continue; }
    contactOf.set(c.id, found[0]!.id);
    for (const [k, v] of Object.entries(applyMapping(docs.customer_to_contact, c))) {
      if (found[0]!.properties[k] !== v) out.mismatched.push(`${c.id}.${k}`);
    }
  }
  for (const o of h.contacts) {
    const id = o.properties.stripe_customer_id;
    if (id && !s.customers.some((c) => c.id === id)) out.duplicated.push(`contact ${o.id} for unknown ${id}`);
  }

  for (const pi of s.paymentIntents) {
    if (pi.status !== 'succeeded') continue;
    const found = h.deals.filter((o) => o.properties.stripe_payment_intent_id === pi.id);
    if (found.length > 1) out.duplicated.push(pi.id);
    if (found.length === 0) { out.lost.push(pi.id); continue; }
    const refunded = s.charges.find((ch) => ch.id === pi.latest_charge)?.amount_refunded ?? 0;
    const amount = applyMapping(docs.payment_to_deal, { ...pi, amount: pi.amount - refunded }).amount;
    if (found[0]!.properties.amount !== amount) out.mismatched.push(`${pi.id}.amount`);
    const contactId = pi.customer ? contactOf.get(pi.customer) : undefined;
    if (contactId && !h.associations.some((a) => a.dealId === found[0]!.id && a.contactId === contactId)) {
      out.mismatched.push(`${pi.id}.contact`);
    }
  }
  for (const o of h.deals) {
    const id = o.properties.stripe_payment_intent_id;
    if (id && !s.paymentIntents.some((p) => p.id === id)) out.duplicated.push(`deal ${o.id} for unknown ${id}`);
  }
  return out;
}
