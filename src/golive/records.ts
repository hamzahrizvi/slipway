// Whose record a Stripe id is, in words, for the incident page and the runbook. It comes from the events Slipway has
// stored and from nowhere else, so looking at an incident calls no provider.
import type { MappingDoc } from '../core/types.ts';
import type { Tx } from '../db/pool.ts';
import { applyMapping } from '../mapping/mapping.ts';

/** The amount as the deal gets it, by the rules of its currency. */
const PRICE: MappingDoc = {
  flow: 'payment_to_deal', version: 0,
  fields: [{ from: 'amount', to: 'amount', transform: 'cents_to_units' }, { from: 'currency', to: 'currency', transform: 'upper' }],
};

/** The `reason` of a stored event from before the customer connected. It came with the test run and was never a webhook. */
export const HISTORY = 'before_connecting';

/**
 * "49.00 EUR from Ada Example" for a payment, "Ada Example" for a customer, by Stripe id. An id with nothing to say about
 * it is left out. `tx` is the customer's own transaction, so another customer's events are never seen.
 */
export async function describeRecords(tx: Tx, ids: string[]): Promise<Record<string, string>> {
  // What the newest stored event about each record says. Stripe's times are whole seconds: within one, "created" came first.
  // An event that Postgres cannot read as jsonb (a zero byte in a name) counts as nothing stored.
  const newest = async (keys: string[]) => new Map(keys.length ? (await tx<{ id: string; name: string | null; amount: number | null; currency: string | null; customer: string | null }[]>`
    select id, o->>'name' as name, (o->>'amount')::float8 as amount, o->>'currency' as currency, o->>'customer' as customer
    from (
      select id, case when pg_input_is_valid(body, 'jsonb') then body::jsonb #> '{data,object}' end as o
      from (
        select distinct on (object_key) object_key as id, body from inbox_events
        where provider = 'stripe' and object_key = any(${keys}::text[])
        order by object_key, event_created desc, event_type = 'customer.created', received_at desc
      ) e
    ) r`).map((r) => [r.id, r]) : []);

  const found = await newest(ids);
  const buyers = await newest([...new Set([...found.values()].flatMap((r) => r.customer ?? []))].filter((id) => !found.has(id)));
  const nameOf = (id: string) => (found.get(id) ?? buyers.get(id))?.name?.trim();
  return Object.fromEntries([...found.values()].flatMap((r) => {
    if (r.amount === null) return nameOf(r.id) ? [[r.id, nameOf(r.id)!]] : [];
    const { amount, currency } = applyMapping(PRICE, r);
    return [[r.id, `${amount} ${currency}${r.customer ? ` from ${nameOf(r.customer) || `customer ${r.customer}`}` : ', no customer'}`]];
  }));
}
