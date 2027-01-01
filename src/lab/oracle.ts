// Lab code: compares what Stripe holds with what reached HubSpot.
import type { World } from '../core/types.ts';
import { applyMapping, defaultMappings } from '../mapping/mapping.ts';
import type { Owner } from '../mapping/reconcile.ts';

export interface WorldCheck { lost: string[]; duplicated: string[]; mismatched: string[] }

// ponytail: checks against the default mappings. Pass the tenant's active mapping in when a scenario changes it.
/**
 * `settings`: who may change each contact field, for a customer with two ways on. Then what is empty on one side only is wrong
 * too, unless that side has the field to itself, and a name may be split in any way. A field that waits for a person is mismatched.
 */
export function checkWorld(world: World, settings?: Record<string, Owner>): WorldCheck {
  const out: WorldCheck = { lost: [], duplicated: [], mismatched: [] };
  const s = world.stripe.admin.snapshot();
  const h = world.hubspot.admin.snapshot();
  const docs = defaultMappings();
  const contactOf = new Map<string, string>();

  const alive = new Set(s.customers.filter((c) => !c.deleted).map((c) => c.id));
  const lower = (v: string | null | undefined) => v?.toLowerCase();
  const nameOf = (p: Record<string, string | null>) => [p.firstname, p.lastname].filter(Boolean).join(' ');
  const same = (field: string, a: string | null | undefined, b: string | undefined) => (field === 'email' ? lower(a) === lower(b) : a === b);
  const events = Map.groupBy(s.events, (e) => e.data.object.id);

  for (const c of s.customers) {
    const found = h.contacts.filter((o) => o.properties.stripe_customer_id === c.id);
    if (found.length > 1) out.duplicated.push(c.id);
    if (c.deleted) continue;
    if (found.length === 0) {
      // HubSpot allows one contact per email, so a second live customer with that email shares the first one's.
      const shared = c.email && h.contacts.find((o) =>
        lower(o.properties.email) === lower(c.email) && alive.has(o.properties.stripe_customer_id ?? ''));
      if (shared) contactOf.set(c.id, shared.id);
      else out.lost.push(c.id);
      continue;
    }
    contactOf.set(c.id, found[0]!.id);
    const want = applyMapping(docs.customer_to_contact, c);
    for (const { to: k } of docs.customer_to_contact.fields) {
      const got = found[0]!.properties[k];
      if (settings && k.endsWith('name') && nameOf(found[0]!.properties) === nameOf(want)) continue;
      if (settings?.[k] && settings[k] !== 'stripe') {
        if (!same(k, got || undefined, want[k]) && (got || settings[k] !== 'hubspot')) out.mismatched.push(`${c.id}.${k}`);
        continue;
      }
      // Empty in Stripe: HubSpot may have what a person typed there, or an earlier owner of the contact left, but not what
      // this customer once had itself.
      const wrong = want[k] !== undefined ? !same(k, got, want[k])
        : got && events.get(c.id)?.some((e) => same(k, got, applyMapping(docs.customer_to_contact, e.data.object)[k]));
      if (wrong) out.mismatched.push(`${c.id}.${k}`);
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
    // A payment's description never changes in Stripe, so a field that is empty there has to be empty on the deal too.
    const doc = docs.payment_to_deal;
    const want = applyMapping(doc, { ...pi, amount: pi.amount - refunded });
    for (const k of [...doc.fields.map((f) => f.to), ...Object.keys(doc.constants ?? {})]) {
      if ((found[0]!.properties[k] ?? '') !== (want[k] ?? '')) out.mismatched.push(`${pi.id}.${k}`);
    }
    const contactId = pi.customer ? contactOf.get(pi.customer) : undefined;
    const on = h.associations.filter((a) => a.dealId === found[0]!.id).map((a) => a.contactId);
    if (contactId && (on.length !== 1 || on[0] !== contactId)) {
      out.mismatched.push(`${pi.id}.contact`);
    }
  }
  for (const o of h.deals) {
    const id = o.properties.stripe_payment_intent_id;
    if (id && !s.paymentIntents.some((p) => p.id === id)) out.duplicated.push(`deal ${o.id} for unknown ${id}`);
  }
  return out;
}
