// The go-live checklist. Every gate is checked by code against the two live accounts and leaves its evidence
// behind. Until the last one passes, the queue holds the customer's jobs (tenants.live_at, see claim()).
import type { Trouble } from '../core/connection.ts';
import { ProviderError } from '../core/types.ts';
import type {
  DocumentId, Gate, GateId, GoLive, HubSpotClient, HubSpotObjectType, HubSpotProperty, MappingDoc, Provider, StripeClient,
  StripeCustomer, StripePaymentIntent, TenantId, Transport,
} from '../core/types.ts';
import { withTenant } from '../db/pool.ts';
import type { Tx } from '../db/pool.ts';
import { applyMapping, validateMapping } from '../mapping/mapping.ts';
import { troubleOf } from './connections.ts';
import { renderDocument } from './documents.ts';
import { HISTORY } from './records.ts';
import { clientsFor, createHandlers, HOLDER, OUR_PROPERTIES } from '../sync/engine.ts';
import type { EngineDeps } from '../sync/engine.ts';

const ORDER: GateId[] = ['credentials', 'permissions', 'required_fields', 'mapping', 'dry_run', 'test_run', 'sign_off', 'live'];
/** Read-only, and what they check can change after sign-off, so going live runs them once more. */
const RECHECK: GateId[] = ['credentials', 'permissions', 'required_fields', 'mapping'];
const SCOPES = [
  'crm.objects.contacts.read', 'crm.objects.contacts.write', 'crm.objects.deals.read', 'crm.objects.deals.write',
  'crm.schemas.contacts.read', 'crm.schemas.contacts.write', 'crm.schemas.deals.read', 'crm.schemas.deals.write',
];
const SAMPLE = 20;
const SAMPLE_PAYMENTS = 10;
const RATE_WINDOW_MS = 10_000;

interface Outcome { passed: boolean; text: string; details?: string[] }
interface Clients { stripe: StripeClient; hubspot: HubSpotClient }

const refuse = (statusCode: number, message: string): never => {
  throw Object.assign(new Error(message), { statusCode });
};
const n = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`;
const NAMES = { stripe: 'Stripe', hubspot: 'HubSpot' };

function plain(e: ProviderError): string {
  const who = NAMES[e.provider];
  if (e.errorClass === 'auth') {
    return `${who} refused our access (${e.status}). ${e.provider === 'stripe'
      ? 'Slipway needs a new Stripe key before this check can pass.' : `Press Reconnect ${who} on the Connections page, then run this check again.`}`;
  }
  if (e.errorClass === 'rate_limit') return `${who} is turning calls away for exceeding its rate limit. Wait a moment, then run this check again.`;
  if (e.status === null || e.errorClass === 'server') return `${who} did not answer properly (${e.errorClass}). Run this check again when it is back.`;
  return `${who} refused a call: ${e.code ?? e.errorClass}.`;
}

/** What HubSpot gives back is the same value in its own words: 49 for 49.00, an ISO date for milliseconds. */
function sameValue(sent: string, got: string | null | undefined, type: HubSpotProperty['type'] | undefined, name: string): boolean {
  if (got == null) return false;
  if (type === 'number') return Number(sent) === Number(got);
  if (type === 'date' || type === 'datetime') {
    const ms = (v: string) => new Date(/^\d+$/.test(v) ? Number(v) : v).getTime();
    return ms(sent) === ms(got);
  }
  return name === 'email' ? sent.toLowerCase() === got.toLowerCase() : sent === got;
}

/** A sample fits in one batch per lookup. Shared contacts need only one read. */
async function readBy(hub: HubSpotClient, type: HubSpotObjectType, ids: string[], fields: string[], by?: string) {
  const rows = ids.length ? await hub.getMany(type, [...new Set(ids)], fields, by) : [];
  return new Map(rows.map((o) => [by ? o.properties[by] : o.id, o]));
}

export function createGoLive(deps: EngineDeps): GoLive {
  const { sql, clock } = deps;
  // The checks make many calls in a burst. One polite wait for the rate window to pass, then the answer stands.
  const patient = (next: Transport): Transport => async (req, o) => {
    const res = await next(req, o);
    if (res.status !== 429) return res;
    await clock.sleep(RATE_WINDOW_MS);
    return next(req, o);
  };
  const checkDeps: EngineDeps = { ...deps, transportFor: (t, p) => patient(deps.transportFor(t, p)) };
  const handlers = createHandlers(checkDeps);

  /** The newest records: up to ten payments, the rest customers. Oldest first, as real events would bring them. */
  async function sample(c: Clients): Promise<{ customers: StripeCustomer[]; payments: StripePaymentIntent[]; more: boolean }> {
    // Stripe's event log goes back 30 days, so a quieter account gives fewer payments and more customers.
    const events = await c.stripe.listEvents({ types: ['payment_intent.succeeded'], limit: SAMPLE_PAYMENTS });
    const ids = new Set(events.data.map((e) => String(e.data.object.id)));
    const payments: StripePaymentIntent[] = [];
    for (const id of ids) payments.push(await c.stripe.getPaymentIntent(id));
    const page = await c.stripe.listCustomers({ limit: SAMPLE - payments.length });
    return { customers: page.data.reverse(), payments: payments.reverse(), more: page.has_more };
  }

  /**
   * Stores what Stripe's log still has from before the customer connected, so an incident about an old customer can name it.
   * No sweep looks so far back. No job is queued, and diagnosis leaves them alone. The webhook of such an event can still
   * come, because Stripe retries a failed one for days. So these have no event id: that webhook is then no repeat.
   */
  // ponytail: the newest 100, and Stripe's log goes back 30 days. An older customer is shown by its code until it changes.
  async function keepHistory(c: Clients, tenantId: TenantId): Promise<void> {
    const { data } = await c.stripe.listEvents({ types: ['customer.created', 'customer.updated', 'payment_intent.succeeded'], limit: 100 });
    await withTenant(sql, tenantId, async (tx) => {
      const [conn] = await tx<{ created_at: Date }[]>`select created_at from connections where provider = 'stripe'`;
      const rows = data.filter((e) => e.created < Math.floor(conn!.created_at.getTime() / 1000)).map((e) => ({
        tenant_id: tenantId, provider: 'stripe', event_type: e.type, event_created: new Date(e.created * 1000),
        disposition: 'recovered', reason: HISTORY, object_key: String(e.data.object.id), diagnosed: true, body: JSON.stringify(e), received_at: clock.now(),
      }));
      if (!rows.length) return;
      // An earlier test run stored them too.
      await tx`delete from inbox_events where reason = ${HISTORY} and object_key = any(${rows.map((r) => r.object_key)}::text[])`;
      await tx`insert into inbox_events ${tx(rows)}`;
    });
  }

  const nothing: Outcome = { passed: false, text: 'Stripe has no customers or payments yet, so there is nothing to try. Add one, then run this check again.' };

  const checks: Record<Exclude<GateId, 'sign_off' | 'live'>, (c: Clients, tenantId: TenantId) => Promise<Outcome>> = {
    async credentials(c) {
      const account = await c.stripe.getAccount();
      const token = await c.hubspot.getTokenInfo();
      return { passed: true, text: `Stripe accepted our key for account ${account.id}. HubSpot accepted our token for hub ${token.hubId}.` };
    },

    async permissions(c) {
      const { scopes } = await c.hubspot.getTokenInfo();
      const missing = SCOPES.filter((s) => !scopes.includes(s)).map((s) => `HubSpot: ${s}`);
      const readable = async (what: string, call: () => Promise<unknown>) => {
        try { await call(); } catch (e) {
          if (!(e instanceof ProviderError)) throw e;
          if (e.status === 403) missing.push(`Stripe: read ${what}`); // a 401 is about the key itself
          // "No such payment" is a yes: we were allowed to look. Not yet confirmed against the real Stripe.
          else if (e.errorClass !== 'not_found') throw e;
        }
      };
      await readable('customers', () => c.stripe.listCustomers({ limit: 1 }));
      await readable('events', () => c.stripe.listEvents({ limit: 1 }));
      await readable('payments', () => c.stripe.getPaymentIntent('pi_slipway_permission_check'));
      await readable('charges', () => c.stripe.getCharge('ch_slipway_permission_check'));
      return missing.length
        ? { passed: false, text: `${n(missing.length, 'permission')} missing. Grant what is listed, then run this check again.`, details: missing }
        : { passed: true, text: 'HubSpot lets us read and write contacts, deals and their fields. Stripe lets us read customers, payments, charges and events.' };
    },

    async required_fields(c) {
      const problems: string[] = [];
      for (const type of ['contacts', 'deals'] as const) {
        const have = await c.hubspot.listProperties(type);
        for (const p of OUR_PROPERTIES.filter((x) => x.type === type)) {
          const found = have.find((h) => h.name === p.name);
          if (!found) problems.push(`${type}: "${p.name}" does not exist`);
          else if (p.unique && !found.hasUniqueValue) problems.push(`${type}: "${p.name}" allows the same value twice`);
        }
      }
      return problems.length
        ? { passed: false, text: 'HubSpot is missing a field that Slipway needs to avoid duplicates.', details: problems }
        : { passed: true, text: 'The fields that hold the Stripe ids exist in HubSpot and refuse duplicate values.' };
    },

    async mapping(c, tenantId) {
      const s = await sample(c);
      const customer = await handlers.activeDoc(tenantId, 'customer_to_contact');
      const payment = await handlers.activeDoc(tenantId, 'payment_to_deal');
      const problems = [
        ...validateMapping(customer, await c.hubspot.listProperties('contacts'), s.customers).map((p) => `contacts: ${p.problem}`),
        ...validateMapping(payment, await c.hubspot.listProperties('deals'), s.payments).map((p) => `deals: ${p.problem}`),
      ];
      const lines = (doc: MappingDoc, type: string) => doc.fields.map((f) => `${f.from} -> ${type} ${f.to}`);
      return problems.length
        ? { passed: false, text: `${n(problems.length, 'mapped field')} cannot be written.`, details: problems }
        : {
            passed: true,
            text: `Every mapped field exists in HubSpot and takes the right kind of value (customers version ${customer.version}, payments version ${payment.version}).`,
            details: [...lines(customer, 'contact'), ...lines(payment, 'deal')],
          };
    },

    async dry_run(c, tenantId) {
      const s = await sample(c);
      if (!s.customers.length && !s.payments.length) return nothing;
      const doc = await handlers.activeDoc(tenantId, 'customer_to_contact');
      const fine: string[] = [];
      const problems: string[] = [];
      const emails = new Map<string, string>();
      // Searches can miss recent writes. All three keys are unique, so read by them directly.
      const contacts = await readBy(c.hubspot, 'contacts', s.customers.map((x) => x.id), HOLDER, 'stripe_customer_id');
      const holders = await readBy(c.hubspot, 'contacts', s.customers.flatMap((x) => x.email ? [x.email.toLowerCase()] : []), HOLDER, 'email');
      for (const customer of s.customers) {
        const email = customer.email?.toLowerCase();
        const mine = contacts.get(customer.id);
        const holder = email ? holders.get(email) : undefined;
        const twin = email ? emails.get(email) : undefined;
        if (email && !twin) emails.set(email, customer.id);
        const other = holder && holder.id !== mine?.id ? holder : undefined;
        const owner = other?.properties.stripe_customer_deleted === 'true' ? undefined : other?.properties.stripe_customer_id;
        if (other && (mine || doc.matchBy !== 'email')) {
          problems.push(`${customer.id}: its email already belongs to contact ${other.id}${mine ? `, and it has a contact of its own (${mine.id})` : ''}`);
        } else if (twin || owner) {
          fine.push(`${customer.id}: share the contact of ${owner ?? twin}, which has the same email (nothing is written)`);
        } else {
          const props = applyMapping(doc, customer);
          const target = mine ? `update contact ${mine.id}` : other ? `take over existing contact ${other.id}` : 'create a contact';
          fine.push(`${customer.id}: ${target} (${Object.entries(props).filter(([k]) => k !== 'stripe_customer_id').map(([k, v]) => `${k}: ${v}`).join(', ')})`);
        }
      }
      const deals = await readBy(c.hubspot, 'deals', s.payments.map((x) => x.id), ['stripe_payment_intent_id'], 'stripe_payment_intent_id');
      const payment = s.payments.length ? await handlers.activeDoc(tenantId, 'payment_to_deal') : undefined;
      for (const pi of s.payments) {
        const deal = deals.get(pi.id);
        const props = await handlers.dealProps(c, tenantId, pi, payment);
        fine.push(`${pi.id}: ${deal ? `update deal ${deal.id}` : 'create a deal'} (${props.amount} ${props.deal_currency_code ?? ''})`);
      }
      const total = fine.length + problems.length;
      const rest = s.more ? ' Stripe holds more customers than this: older ones are synced when they next change.' : '';
      return problems.length
        ? { passed: false, text: `Dry run on ${n(total, 'record')}: ${problems.length} would fail. Nothing was written.${rest}`, details: [...problems, ...fine] }
        : { passed: true, text: `Dry run on ${n(total, 'record')}: all would sync. Nothing was written.${rest}`, details: fine };
    },

    async test_run(c, tenantId) {
      const s = await sample(c);
      if (!s.customers.length && !s.payments.length) return nothing;
      await keepHistory(c, tenantId);
      const problems: string[] = [];
      const types: Record<HubSpotObjectType, Map<string, HubSpotProperty['type']>> = { contacts: new Map(), deals: new Map() };
      for (const t of ['contacts', 'deals'] as const) for (const p of await c.hubspot.listProperties(t)) types[t].set(p.name, p.type);

      const written: Record<HubSpotObjectType, Map<string, Record<string, string>>> = { contacts: new Map(), deals: new Map() };
      /** Write through the event handler and keep the expected fields for a separate read. */
      const tryOne = async (id: string, type: HubSpotObjectType, sync: () => Promise<Record<string, string>>) => {
        try {
          written[type].set(id, await sync());
        } catch (e) {
          // A refusal is about this record, so the others are still worth trying. Anything else is about the provider.
          if (!(e instanceof ProviderError) || !['validation', 'conflict', 'not_found'].includes(e.errorClass)) throw e;
          problems.push(`${id}: ${plain(e)}`);
        }
      };
      const doc = await handlers.activeDoc(tenantId, 'customer_to_contact');
      for (const x of s.customers) {
        await tryOne(x.id, 'contacts', async () => {
          const at = await handlers.syncCustomer(c, tenantId, x.id);
          // A shared contact can be waiting for its owner's job, and no job runs before go-live.
          if (at?.behind) await handlers.syncCustomer(c, tenantId, at.behind);
          return applyMapping(doc, x);
        });
      }
      const payment = s.payments.length ? await handlers.activeDoc(tenantId, 'payment_to_deal') : undefined;
      for (const x of s.payments) {
        await tryOne(x.id, 'deals', async () => {
          await handlers.syncPayment(c, tenantId, x.id);
          return handlers.dealProps(c, tenantId, x, payment);
        });
      }
      for (const type of ['contacts', 'deals'] as const) {
        const expected = written[type];
        if (!expected.size) continue;
        const links = await withTenant(sql, tenantId, (tx) => tx<{ stripe_id: string; hubspot_id: string; shared: boolean }[]>`
          select stripe_id, hubspot_id, shared from links
          where stripe_type = ${type === 'contacts' ? 'customer' : 'payment_intent'} and stripe_id = any(${[...expected.keys()]}::text[])`);
        const fields = [...new Set([...expected.values()].flatMap((want) => Object.keys(want)))];
        const records = await readBy(c.hubspot, type, links.map((l) => l.hubspot_id), fields);
        for (const [id, want] of expected) {
          const link = links.find((l) => l.stripe_id === id);
          const got = link && records.get(link.hubspot_id);
          if (!got) {
            problems.push(`${id}: HubSpot did not return the record.`);
            continue;
          }
          for (const [name, value] of Object.entries(want)) {
            // A customer sharing a contact wrote nothing to it. The email is what they have in common.
            if (link.shared && name !== 'email') continue;
            if (!sameValue(value, got.properties[name], types[type].get(name), name)) {
              problems.push(`${id}: ${name} should be "${value}" and is "${got.properties[name] ?? ''}"`);
            }
          }
        }
      }
      const synced = `${n(s.customers.length, 'customer')} and ${n(s.payments.length, 'payment')}`;
      return problems.length
        ? { passed: false, text: `Synced ${synced} to HubSpot and read them back: ${n(problems.length, 'problem')}.`, details: problems }
        : { passed: true, text: `Synced ${synced} to HubSpot and read them back. Every field matched.` };
    },
  };

  async function run(id: keyof typeof checks, tenantId: TenantId): Promise<Outcome> {
    const c = await clientsFor(checkDeps, tenantId, null, true);
    try {
      return await checks[id](c, tenantId);
    } catch (e) {
      if (e instanceof ProviderError) return { passed: false, text: plain(e) };
      throw e;
    }
  }

  const record = (tx: Tx, tenantId: TenantId, gate: GateId, o: Outcome) => tx`
    insert into gate_results (tenant_id, gate, passed, evidence, checked_at)
    values (${tenantId}, ${gate}, ${o.passed}, ${tx.json({ text: o.text, details: o.details ?? [] })}, ${clock.now()})`;
  const audit = (tx: Tx, tenantId: TenantId, actor: string, action: string) => tx`
    insert into audit_log (tenant_id, actor, action, at) values (${tenantId}, ${actor}, ${action}, ${clock.now()})`;
  const liveAt = async (tenantId: TenantId): Promise<Date | null> => {
    const [t] = await withTenant(sql, tenantId, (tx) => tx<{ live_at: Date | null }[]>`select live_at from tenants`);
    return t?.live_at ?? null;
  };

  async function gates(tenantId: TenantId): Promise<Gate[]> {
    const live = await liveAt(tenantId);
    const rows = await withTenant(sql, tenantId, (tx) => tx<{ id: string; gate: GateId; passed: boolean; evidence: { text: string; details: string[] }; checked_at: Date }[]>`
      select distinct on (gate) id, gate, passed, evidence, checked_at from gate_results order by gate, id desc`);
    let newest = 0;
    return ORDER.map((id): Gate => {
      const r = rows.find((x) => x.gate === id);
      if (!r) return { id, status: 'waiting', evidence: 'Not checked yet.', details: [], checkedAt: null };
      // A result only counts while everything before it is older: a sign-off covers what had been checked by then.
      const stale = !live && Number(r.id) < newest;
      newest = Math.max(newest, Number(r.id));
      if (stale) return { id, status: 'waiting', evidence: 'An earlier check was run again after this one, so this one must be repeated.', details: [], checkedAt: null };
      return { id, status: r.passed ? 'passed' : 'failed', evidence: r.evidence.text, details: r.evidence.details, checkedAt: r.checked_at.toISOString() };
    });
  }

  async function check(tenantId: TenantId, id: GateId, signedOffBy?: string): Promise<Gate[]> {
    if (!ORDER.includes(id)) refuse(404, 'No such check.');
    if (await liveAt(tenantId)) refuse(409, 'This customer is already live.');
    const before = (await gates(tenantId)).slice(0, ORDER.indexOf(id));
    if (before.some((g) => g.status !== 'passed')) refuse(409, 'An earlier check has not passed yet.');

    if (id === 'sign_off') {
      const name = signedOffBy?.trim() || refuse(400, 'A sign-off needs the name of the person signing.');
      await withTenant(sql, tenantId, async (tx) => {
        await record(tx, tenantId, id, { passed: true, text: `Signed off by ${name}, on the results above.` });
        await audit(tx, tenantId, name, 'golive.sign_off');
      });
    } else if (id === 'live') {
      for (const again of RECHECK) {
        const o = await run(again as keyof typeof checks, tenantId);
        if (o.passed) continue;
        // Something changed since it passed. The new result sends the checklist back to that gate.
        await withTenant(sql, tenantId, (tx) => record(tx, tenantId, again, o));
        return gates(tenantId);
      }
      await withTenant(sql, tenantId, async (tx) => {
        const [first] = await tx`update tenants set live_at = ${clock.now()} where live_at is null returning id`;
        if (!first) refuse(409, 'This customer is already live.');
        const [held] = await tx<{ n: number }[]>`select count(*)::int as n from jobs where state = 'ready'`;
        const waiting = held!.n ? ` ${n(held!.n, 'change')} that arrived before this ${held!.n === 1 ? 'is' : 'are'} now being synced.` : '';
        await record(tx, tenantId, id, { passed: true, text: `Live.${waiting}` });
        await audit(tx, tenantId, 'system', 'golive.live');
      });
    } else {
      const o = await run(id, tenantId);
      await withTenant(sql, tenantId, (tx) => record(tx, tenantId, id, o));
    }
    return gates(tenantId);
  }

  async function ask(tenantId: TenantId, provider: Provider): Promise<Trouble> {
    const c = await clientsFor(deps, tenantId, null, true);
    try {
      // What the sweep asks of Stripe, and a read at HubSpot: a fault that loses the answers to writes is not in its way.
      await (provider === 'stripe' ? c.stripe.listEvents({ limit: 1 }) : c.hubspot.listProperties('contacts'));
      return null;
    } catch (e) {
      if (!(e instanceof ProviderError)) throw e;
      return troubleOf(e.errorClass);
    }
  }

  const document = async (tenantId: TenantId, id: DocumentId) => renderDocument(sql, clock, tenantId, id, await gates(tenantId));

  return { gates, check, ask, document };
}
