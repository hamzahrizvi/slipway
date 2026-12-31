// The dry run: what the test run will write to HubSpot, record by record, worked out without writing anything. It plays
// the steps of the sync (place() in src/sync/engine.ts) on what HubSpot holds now, in the order in which the test run takes them.
import type { HubSpotClient, HubSpotObject, HubSpotObjectType, HubSpotProperty, MappingDoc, StripeClient, StripeCustomer, StripePaymentIntent, TenantId } from '../core/types.ts';
import { withTenant } from '../db/pool.ts';
import type { Sql } from '../db/pool.ts';
import { applyMapping } from '../mapping/mapping.ts';
import { HOLDER, unlessGone } from '../sync/engine.ts';
import type { createHandlers } from '../sync/engine.ts';

type Properties = Record<string, string | null | undefined>;

/** The newest records, oldest first as real events would bring them. */
export interface Sample {
  customers: StripeCustomer[];
  payments: StripePaymentIntent[];
  /** The newest customers in one answer of Stripe, the ones above among them. */
  page: StripeCustomer[];
  /** Stripe has older ones than those of the page. */
  more: boolean;
}

export interface Preview {
  fine: string[];
  problems: string[];
  /** The ids in the order in which the test run writes them. */
  records: { customers: string[]; payments: string[] };
  /** Stripe has customers that are not listed. */
  leftOut: boolean;
}

/** What HubSpot gives back is the same value in its own words: 49 for 49.00, an ISO date for milliseconds. */
export function sameValue(sent: string, got: string | null | undefined, type: HubSpotProperty['type'] | undefined, name: string): boolean {
  if (!got) return got != null && sent === got;
  if (type === 'number') return Number(sent) === Number(got);
  if (type === 'date' || type === 'datetime') return ms(sent) === ms(got);
  return name === 'email' ? sent.toLowerCase() === got.toLowerCase() : sent === got;
}
const ms = (v: string) => new Date(/^\d+$/.test(v) ? Number(v) : v).getTime();

/** By how the mapping makes the value, because asking HubSpot for the type would be a call more. The mapping check has just compared the two. */
function typeOf(doc: MappingDoc, name: string): HubSpotProperty['type'] | undefined {
  const how = doc.fields.find((f) => f.to === name)?.transform;
  return how === 'cents_to_units' ? 'number' : how === 'unix_to_ms' ? 'datetime' : undefined;
}

/** `phone: empty -> "555-0100"` for each field that would change. */
function changes(doc: MappingDoc, now: Properties, props: Record<string, string>): string {
  const all = Object.entries(props).flatMap(([name, value]) => {
    const type = typeOf(doc, name);
    if (sameValue(value, now[name], type, name)) return [];
    const shown = (v: string | null | undefined) => {
      if (!v) return 'empty';
      if (type === 'datetime' && !Number.isNaN(ms(v))) return new Date(ms(v)).toISOString();
      return `"${name === 'email' ? v.toLowerCase() : v}"`; // HubSpot keeps emails in small letters
    };
    return [`${name}: ${shown(now[name])} -> ${shown(value)}`];
  });
  return all.length ? `(${all.join(', ')})` : '(no field changes)';
}

/**
 * Calls per customer: at most two to HubSpot, and one to Stripe for one that is not on the page. What more there is to know
 * comes from our own links.
 */
export async function preview(
  sql: Sql, handlers: ReturnType<typeof createHandlers>, c: { stripe: StripeClient; hubspot: HubSpotClient }, tenantId: TenantId, s: Sample,
): Promise<Preview> {
  const doc = await handlers.activeDoc(tenantId, 'customer_to_contact');
  const names = [...new Set([...HOLDER, ...doc.fields.map((f) => f.to), ...Object.keys(doc.constants ?? {})])];
  const listed = new Map<string, StripeCustomer>();
  /** `owner`: whose contact it is that a customer shares. */
  const links = new Map<string, { shared: boolean; on: string; owner: string | null }>();
  const linksRead = new Set<string>();
  /** What HubSpot has now, by contact id, as far as it was read. */
  const contacts = new Map<string, Properties>();
  const has = (name: string, value: string) => [...contacts.values()].some((p) => p[name] === value);
  const keep = (o: HubSpotObject | undefined) => {
    if (o) contacts.set(o.id, { ...o.properties, email: o.properties.email?.toLowerCase() });
  };

  const readLinks = async (ids: string[]) => {
    const fresh = ids.filter((id) => !linksRead.has(id));
    if (!fresh.length) return;
    const rows = await withTenant(sql, tenantId, (tx) => tx<{ id: string; shared: boolean; on: string; owner: string | null }[]>`
      select l.stripe_id as id, l.shared, l.hubspot_id as "on", o.stripe_id as owner
      from links l left join links o on l.shared and o.stripe_type = 'customer' and o.hubspot_id = l.hubspot_id and not o.shared
      where l.stripe_type = 'customer' and l.stripe_id = any(${fresh}::text[])`);
    for (const id of fresh) linksRead.add(id);
    for (const { id, ...link } of rows) links.set(id, link);
  };

  const add = async (ids: string[]) => {
    await readLinks(ids);
    for (const id of ids) {
      const x = s.page.find((p) => p.id === id) ?? (await c.stripe.getCustomer(id));
      listed.set(id, x);
      if (!has('stripe_customer_id', id)) keep(await unlessGone(c.hubspot.get('contacts', id, names, 'stripe_customer_id')));
      const email = x.email?.toLowerCase();
      if (email && !has('email', email)) {
        const [hit] = await c.hubspot.search('contacts', 'email', email, names);
        if (hit && !contacts.has(hit.id)) keep(hit); // the search lags behind a contact that was read itself
      }
      const link = links.get(id);
      if (!link?.shared || link.owner) continue;
      // It was put on the contact of a customer that we have no link for. The contact itself says whose it is.
      if (!contacts.has(link.on)) keep(await unlessGone(c.hubspot.get('contacts', link.on, names)));
      link.owner = contacts.get(link.on)?.stripe_customer_id ?? null;
    }
  };

  /** The older customers first: the newest ones are the sample, so whoever comes with them is older. */
  const inOrder = () => {
    const newest = new Set(s.customers.map((x) => x.id));
    return [...[...listed.values()].filter((x) => !newest.has(x.id)).sort((a, b) => (a.created ?? 0) - (b.created ?? 0)), ...s.customers];
  };

  /** One line per customer, and who else has to be on the list because of it. */
  const play = () => {
    const now = new Map([...contacts].map(([id, p]) => [id, { ...p }]));
    const find = (name: string, value: string) => [...now].find(([, p]) => p[name] === value)?.[0];
    const called = (id: string) => (contacts.has(id) ? `contact ${id}` : `the contact of ${now.get(id)!.stripe_customer_id}`);
    const fine: string[] = [];
    const problems: string[] = [];
    const others = new Set<string>();
    for (const x of inOrder()) {
      const { id } = x;
      const say = (what: string) => fine.push(`${id}: ${x.name?.trim() ? `${x.name.trim()}, ` : ''}${what}`);
      const write = (what: string, contact: string, props: Record<string, string>) => {
        const had = now.get(contact);
        say(`${what} ${had
          ? changes(doc, contacts.get(contact) ?? had, props) // against what HubSpot has now, also when a line above changes it too
          : `(${Object.entries(props).filter(([k]) => k !== 'stripe_customer_id').map(([k, v]) => `${k}: "${v}"`).join(', ')})`}`);
        now.set(contact, { ...had, ...props, ...(props.email ? { email: props.email.toLowerCase() } : {}) });
      };
      const share = (owner: string) => {
        others.add(owner);
        say(`share the contact of ${owner}, which has the same email (nothing is written)`);
      };

      const mine = find('stripe_customer_id', id);
      if (x.deleted) {
        if (mine) write(`is deleted in Stripe: mark contact ${mine}`, mine, { stripe_customer_deleted: 'true' });
        else say('is deleted in Stripe and has no contact of its own (nothing is written)');
        continue;
      }
      const link = links.get(id);
      if (link?.shared && link.owner) others.add(link.owner);
      const props = applyMapping(doc, x);
      const holder = x.email ? find('email', x.email.toLowerCase()) : undefined;
      if (holder && holder !== mine) {
        const { stripe_customer_id: owner, stripe_customer_deleted: gone } = now.get(holder)!;
        if (mine || doc.matchBy !== 'email') {
          problems.push(`${id}: its email already belongs to ${called(holder)}${mine ? `, and it has a contact of its own (${mine})` : ''}`);
        } else if (owner && gone !== 'true') share(owner);
        else write(`take over existing contact ${holder}`, holder, gone === 'true' ? { ...props, stripe_customer_deleted: 'false' } : props);
      } else if (mine) {
        write(`update contact ${mine}`, mine, props);
      } else {
        // A customer that has a contact and has just changed to this email keeps both, and this one shares them.
        const same = doc.matchBy === 'email' && x.email ? (y: StripeCustomer) => y.id !== id && !y.deleted && y.email === x.email : () => false;
        const changed = link && !link.shared ? undefined : inOrder().find((y) => {
          const own = same(y) && find('stripe_customer_id', y.id);
          return own && (!link || own === link.on);
        });
        if (!link) for (const y of s.page) if (same(y) && links.get(y.id)?.shared === false) others.add(y.id);
        if (changed) share(changed.id);
        else write('create a contact', `new ${id}`, props);
      }
    }
    return { fine, problems, missing: [...others].filter((id) => !listed.has(id)) };
  };

  await readLinks([...new Set([...s.page.map((x) => x.id), ...s.payments.flatMap((p) => p.customer ?? [])])]);
  await add([...new Set([...s.customers.map((x) => x.id), ...s.payments.flatMap((p) => p.customer ?? [])])]);
  let { fine, problems, missing } = play();
  while (missing.length) {
    await add(missing);
    ({ fine, problems, missing } = play());
  }

  const dealDoc = await handlers.activeDoc(tenantId, 'payment_to_deal');
  for (const pi of s.payments) {
    const props = await handlers.dealProps(c, tenantId, pi, dealDoc);
    const deal = await unlessGone(c.hubspot.get('deals', pi.id, Object.keys(props), 'stripe_payment_intent_id'));
    const payer = pi.customer && listed.get(pi.customer)?.name?.trim();
    const from = !pi.customer ? ', no customer' : payer ? ` from ${payer} (${pi.customer})` : ` from customer ${pi.customer}`;
    fine.push(`${pi.id}: ${props.amount} ${props.deal_currency_code ?? ''}${from}: ${
      deal ? `update deal ${deal.id} ${changes(dealDoc, deal.properties, props)}` : 'create a deal'}`);
  }
  return {
    fine, problems,
    records: { customers: inOrder().map((x) => x.id), payments: s.payments.map((p) => p.id) },
    leftOut: s.more || s.page.some((x) => !listed.has(x.id)),
  };
}

/** A sample fits in one batch per lookup. Shared contacts need only one read. */
export async function readBy(hub: HubSpotClient, type: HubSpotObjectType, ids: string[], fields: string[], by?: string) {
  const rows = ids.length ? await hub.getMany(type, [...new Set(ids)], fields, by) : [];
  return new Map(rows.map((o) => [by ? o.properties[by] : o.id, o]));
}
