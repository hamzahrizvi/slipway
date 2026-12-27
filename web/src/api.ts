// The server contract the web UI codes against. The same contract is written out in docs/api-contract.md.
// Two implementations: `realApi` calls the server and is what a build uses. `createDemoApi` is an in-memory
// stand-in, used only when the build flag VITE_API=demo asks for it.
import type { Cause, FaultId, Gate, GateId, Provider, Side } from '../../src/core/types.ts';
import { FAULT_TRUTH, FAULTS } from '../../src/core/types.ts';

export type { Cause, FaultId, Gate, GateId, Provider, Side };

// ---------- types ----------

export interface Connection {
  provider: Provider;
  status: 'active' | 'paused_auth' | 'paused_outage' | 'disconnected';
  account: string;
  /** What the last event was, e.g. "customer.updated received". */
  lastEvent: string | null;
  lastEventAt: string | null; // ISO
  /** Why it is not healthy, when it is not. */
  note: string | null;
  /** When the visitor last reconnected it. */
  reconnectedAt: string | null; // ISO
  /** Whether it still gave no answer when it was reconnected. */
  stillDown: boolean;
}

export type SyncMark = 'in_sync' | 'pending';
/**
 * sharedContactId: the contact of another customer with the same email, when this one has none of its own.
 * note: a full sentence when that contact carries another name, saying whose details stand and which name was not copied.
 */
export interface LabCustomer { id: string; name: string; email: string; sync: SyncMark; sharedContactId: string | null; note: string | null }
/** amount is in the smallest currency unit. */
export interface LabPayment { id: string; customerId: string; amount: number; currency: string; sync: SyncMark }
export interface LabContact { id: string; stripeCustomerId: string; name: string; email: string }
export interface LabDeal { id: string; stripePaymentId: string; amount: number; contactId: string | null }
/** incidentId: the incident the line is about, when it is about one. */
export interface FeedEntry { id: number; at: string; kind: 'action' | 'fault' | 'effect' | 'recovery'; text: string; incidentId: string | null }

export interface LabState {
  stripe: { customers: LabCustomer[]; payments: LabPayment[] };
  hubspot: { contacts: LabContact[]; deals: LabDeal[] };
  activeFaults: FaultId[];
  /** False until the go-live checklist has passed: events are stored and wait. */
  live: boolean;
  /** Ids of the customers and payments the visitor added, edited or took, the last one first. */
  changed: string[];
  /** Newest first, at most 50. */
  feed: FeedEntry[];
}

export interface Incident {
  id: string;
  cause: Cause;
  side: Side;
  provider: Provider | null;
  state: 'open' | 'recovering' | 'resolved';
  detectedAt: string; // ISO
  resolvedAt: string | null;
  summary: string;
  fix: string;
  /** Stripe ids of the records it touched. */
  affected: string[];
  /** Whose each of them is, in words, by Stripe id. One that Slipway has no stored event about is left out. */
  about: Record<string, string>;
  /** What was done about it, oldest first. */
  actions: string[];
}

export interface NightlyRun {
  id: string;
  startedAt: string; // ISO
  seed: number;
  /** passed: nothing lost, nothing duplicated, every cause identified. */
  status: 'passed' | 'failed';
  faultsInjected: number;
  recordsLost: number;
  recordsDuplicated: number;
  causesCorrect: number;
  causesTotal: number;
  /** Why it failed, when it did. */
  note: string | null;
}

export interface Api {
  connections(): Promise<Connection[]>;
  reconnect(provider: Provider): Promise<Connection>;
  gates(): Promise<Gate[]>;
  checkGate(id: GateId, signedOffBy?: string): Promise<Gate[]>;
  lab(): Promise<LabState>;
  addCustomer(input: { name: string; email: string }): Promise<LabState>;
  editCustomer(id: string, patch: { name?: string; email?: string }): Promise<LabState>;
  takePayment(input: { customerId: string; amount: number }): Promise<LabState>;
  injectFault(id: FaultId): Promise<LabState>;
  clearFault(id: FaultId): Promise<LabState>;
  incidents(): Promise<Incident[]>;
  replayIncident(id: string): Promise<Incident>;
  runs(): Promise<NightlyRun[]>;
}

// ---------- real implementation: the server in src/api ----------

const send = (method: string, path: string, body?: unknown) =>
  fetch(`/api${path}`, {
    method,
    headers: body === undefined ? undefined : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

// The server keeps each visitor's data in a sandbox named by a cookie, and answers 401 to a call without
// one. So the first call of a first visit starts a sandbox (POST /api/sandbox) and is sent again, and so is
// a call that finds its sandbox expired. Calls refused together share one new sandbox, and a call that was sent
// before the sandbox was made but refused after it is only sent again: a second sandbox would replace the first.
// ponytail: started on the first 401, not on every page load, so a reload keeps the sandbox the cookie
// already names and does not use up another of the limited places on the server.
let starting: Promise<Response> | null = null;
let made = 0;
const startSandbox = () =>
  (starting ??= send('POST', '/sandbox')
    .then((res) => {
      if (res.ok) made++;
      return res;
    })
    .finally(() => (starting = null)));

async function ask(method: string, path: string, body?: unknown) {
  const madeBefore = made;
  let res = await send(method, path, body);
  if (res.status === 401) {
    const start = made === madeBefore ? await startSandbox() : null;
    res = !start || start.ok ? await send(method, path, body) : start.clone();
  }
  return { ok: res.ok, body: await res.json() };
}

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  // Null: no connection, an answer cut off halfway, or a gateway's own page in place of the server's answer.
  const answer = await ask(method, path, body).catch(() => null);
  if (answer?.ok) return answer.body as T;
  throw new Error(answer?.body?.error ?? (method === 'GET'
    ? 'No answer came from the server, so what this page shows may be missing or out of date.'
    : 'No answer came from the server, so the change may not have been made. Look at this page before you try again.'));
}

export const realApi: Api = {
  connections: () => call('GET', '/connections'),
  reconnect: (provider) => call('POST', `/connections/${provider}/reconnect`),
  gates: () => call('GET', '/golive'),
  checkGate: (id, signedOffBy) => call('POST', `/golive/${id}/check`, { signedOffBy }),
  lab: () => call('GET', '/lab'),
  addCustomer: (input) => call('POST', '/lab/customers', input),
  editCustomer: (id, patch) => call('PATCH', `/lab/customers/${id}`, patch),
  takePayment: (input) => call('POST', '/lab/payments', input),
  injectFault: (id) => call('POST', `/lab/faults/${id}`),
  clearFault: (id) => call('DELETE', `/lab/faults/${id}`),
  incidents: () => call('GET', '/incidents'),
  replayIncident: (id) => call('POST', `/incidents/${id}/replay`),
  runs: () => call('GET', '/score/runs'),
};

// =====================================================================================================
// DEMO IMPLEMENTATION. Not the product. Invented data held in the browser tab, with a small imitation of
// the sync pipeline so the pages behave: a change in Stripe reaches HubSpot a moment later, and an
// injected fault changes what happens next. Delete this block once every page runs against the server.
// =====================================================================================================

type Job = { kind: 'customer' | 'payment'; id: string; runAt: number; held: FaultId | null; retry: 'sweep' | 'lease' | 'timeout' | null };

/** Faults that stop HubSpot writes until they are lifted. */
const BLOCKERS = ['auth_expired', 'rate_limit', 'provider_down', 'schema_drift'] as const;

const HOLD_TEXT: Record<(typeof BLOCKERS)[number], (id: string) => string> = {
  auth_expired: (id) => `HubSpot answered 401 for ${id}: the token has expired. The connection is paused and the job is held without using up an attempt.`,
  rate_limit: (id) => `HubSpot answered 429 for ${id}. The job waits for as long as HubSpot asked.`,
  provider_down: (id) => `HubSpot answered 503 for ${id}. Calls to HubSpot are paused until a single probe call succeeds.`,
  schema_drift: (id) => `HubSpot answered 400 for ${id}: a mapped deal field no longer exists. Payments are paused; customer updates keep flowing.`,
};

const LIFT_TEXT: Partial<Record<FaultId, string>> = {
  bad_signature: "Signing secret updated. The sweep read Stripe's event log and queued every event that had been rejected.",
  auth_expired: 'HubSpot token renewed. Held jobs were released; none used up an attempt.',
  rate_limit: "HubSpot's rate limit window passed. Waiting jobs continue.",
  provider_down: 'A probe call to HubSpot succeeded, so held jobs continue.',
  schema_drift: 'The deal field exists again. Payments are flowing.',
};

const INCIDENT_TEXT: Partial<Record<FaultId, [summary: string, fix: string]>> = {
  dropped_webhook: ['Stripe sent an event that never arrived as a webhook.', "The sweep of Stripe's event log finds it and syncs the record."],
  bad_signature: ['Stripe webhooks are failing their signature check.', 'Reconnect Stripe so the current signing secret is stored. The sweep then recovers what was missed.'],
  auth_expired: ['HubSpot is refusing the stored token (401).', 'Reconnect HubSpot. Held jobs continue afterwards and none is lost.'],
  rate_limit: ['HubSpot refused calls because its rate limit was reached (429).', 'Slipway waits for as long as HubSpot asked, then continues.'],
  provider_down: ['HubSpot answered with server errors (503).', 'Slipway paused HubSpot calls and probes with a single call until it answers again.'],
  timeout_after_success: ['A HubSpot write timed out, so it was unclear whether it had been saved.', 'Slipway retried with an upsert keyed on the Stripe id, which cannot create a second record.'],
  schema_drift: ['HubSpot rejected a deal write because a mapped field no longer exists.', 'Restore the field in HubSpot or take it out of the mapping. Only payments are paused.'],
  worker_crash: ['A worker stopped while it held a job.', 'The lease ran out and another worker ran the job again. The job is safe to repeat.'],
};

export function createDemoApi(): Api {
  const iso = (msAgo = 0) => new Date(Date.now() - msAgo).toISOString();
  const out = <T,>(value: T) => Promise.resolve(structuredClone(value));
  const HOUR = 3_600_000;
  let seq = 1003;
  let hubSeq = 5504;
  let feedSeq = 0;

  const customers: LabCustomer[] = [
    { id: 'cus_1001', name: 'Ilse Brandvold', email: 'ilse.brandvold@example.test', sync: 'in_sync', sharedContactId: null, note: null },
    { id: 'cus_1002', name: 'Joren Akintola', email: 'joren.akintola@example.test', sync: 'in_sync', sharedContactId: null, note: null },
    { id: 'cus_1003', name: 'Pim Castellane', email: 'pim.castellane@example.test', sync: 'in_sync', sharedContactId: null, note: null },
  ];
  const payments: LabPayment[] = [
    { id: 'pi_0901', customerId: 'cus_1001', amount: 4900, currency: 'eur', sync: 'in_sync' },
    { id: 'pi_0902', customerId: 'cus_1003', amount: 12900, currency: 'eur', sync: 'in_sync' },
  ];
  const contacts: LabContact[] = customers.map((c, i) => ({ id: String(5501 + i), stripeCustomerId: c.id, name: c.name, email: c.email }));
  const deals: LabDeal[] = [
    { id: '5504', stripePaymentId: 'pi_0901', amount: 4900, contactId: '5501' },
    { id: '5505', stripePaymentId: 'pi_0902', amount: 12900, contactId: '5503' },
  ];
  hubSeq = 5505;

  const feed: FeedEntry[] = [];
  let changed: string[] = [];
  const faults = new Set<FaultId>();
  const jobs: Job[] = [];
  const rejected: Job[] = []; // webhooks refused for a bad signature, waiting for the sweep

  const conns: Record<Provider, Connection> = {
    stripe: { provider: 'stripe', status: 'active', account: 'Fernhollow Cycles (test account acct_demo_7Q2)', lastEvent: 'payment_intent.succeeded received', lastEventAt: iso(2 * HOUR), note: null, reconnectedAt: null, stillDown: false },
    hubspot: { provider: 'hubspot', status: 'active', account: 'Fernhollow Cycles sandbox (hub 40021)', lastEvent: 'deal 5505 written', lastEventAt: iso(2 * HOUR), note: null, reconnectedAt: null, stillDown: false },
  };

  const incidents: Omit<Incident, 'about'>[] = [
    {
      id: 'inc_0007', ...FAULT_TRUTH.rate_limit, state: 'resolved', detectedAt: iso(26 * HOUR), resolvedAt: iso(26 * HOUR - 40_000),
      summary: INCIDENT_TEXT.rate_limit![0], fix: INCIDENT_TEXT.rate_limit![1], affected: ['cus_1002', 'pi_0902'],
      actions: ['Held 2 jobs for 40 seconds, the time HubSpot asked for.', 'Ran both jobs again. Both records are in sync.'],
    },
  ];

  const nameOf = (id: string) => customers.find((c) => c.id === id)?.name;
  /** As the server's Activity does: each with its code beside it. */
  const named = (id: string): string => {
    const p = payments.find((x) => x.id === id);
    return p ? `${(p.amount / 100).toFixed(2)} ${p.currency.toUpperCase()} (${id}) from ${named(p.customerId)}` : `${nameOf(id)} (${id})`;
  };
  const withNames = (inc: Omit<Incident, 'about'>): Incident => {
    return { ...inc, about: Object.fromEntries(inc.affected.map((id) => {
      const p = payments.find((x) => x.id === id);
      return [id, p ? `${(p.amount / 100).toFixed(2)} ${p.currency.toUpperCase()} from ${nameOf(p.customerId)}` : nameOf(id) ?? ''];
    })) };
  };

  const gates: Gate[] = [
    { id: 'credentials', status: 'passed', evidence: 'Stripe key accepted for account acct_demo_7Q2. HubSpot token accepted for hub 40021.', details: [], checkedAt: iso(3 * HOUR) },
    { id: 'permissions', status: 'passed', evidence: 'HubSpot token can read and write contacts and deals. Stripe key can read customers, payments and events.', details: [], checkedAt: iso(3 * HOUR) },
    { id: 'required_fields', status: 'passed', evidence: 'Contact field stripe_customer_id and deal field stripe_payment_intent_id exist and hold unique values.', details: [], checkedAt: iso(3 * HOUR) },
    { id: 'mapping', status: 'passed', evidence: 'Mapping version 3: 6 contact fields and 4 deal fields. Every target field exists with a matching type.', details: [], checkedAt: iso(3 * HOUR) },
    { id: 'dry_run', status: 'failed', evidence: 'Dry run on 20 records: 19 would sync, 1 would fail. A customer changed to an email that already belongs to a different contact.', details: [], checkedAt: iso(2 * HOUR) },
    { id: 'test_run', status: 'waiting', evidence: 'Not run yet.', details: [], checkedAt: null },
    { id: 'sign_off', status: 'waiting', evidence: 'Nobody has signed off yet.', details: [], checkedAt: null },
    { id: 'live', status: 'waiting', evidence: 'Not live.', details: [], checkedAt: null },
  ];

  const say = (kind: FeedEntry['kind'], text: string, incidentId: string | null = null) => {
    feed.unshift({ id: ++feedSeq, at: iso(), kind, text, incidentId });
    feed.length = Math.min(feed.length, 50);
  };

  const openIncident = (fault: FaultId, record: string): string => {
    const truth = FAULT_TRUTH[fault];
    let inc = incidents.find((i) => i.cause === truth.cause && i.state !== 'resolved');
    if (!inc) {
      const [summary, fix] = INCIDENT_TEXT[fault] ?? ['', ''];
      inc = { id: `inc_${String(incidents.length + 7).padStart(4, '0')}`, ...truth, state: 'open', detectedAt: iso(), resolvedAt: null, summary, fix, affected: [], actions: [] };
      incidents.unshift(inc);
    }
    if (!inc.affected.includes(record)) inc.affected.push(record);
    return inc.id;
  };

  const resolveIncident = (fault: FaultId, action: string) => {
    const inc = incidents.find((i) => i.cause === FAULT_TRUTH[fault].cause && i.state !== 'resolved');
    say('recovery', action, inc?.id);
    if (!inc) return;
    inc.state = 'resolved';
    inc.resolvedAt = iso();
    inc.actions.push(action);
  };

  /** At most one waiting job per record, as in the real queue: a second change rides on the first job. */
  const enqueue = (job: Job) => {
    if (!jobs.some((j) => j.id === job.id)) jobs.push(job);
  };

  /** A change happened in Stripe: an event is created and its webhook sets off. */
  const emit = (kind: Job['kind'], id: string, type: string) => {
    const evt = `evt_${++seq}`;
    const job: Job = { kind, id, runAt: Date.now() + 900, held: null, retry: null };
    changed = [id, ...changed.filter((x) => x !== id)];
    say('action', `Stripe: ${type} for ${named(id)}. Webhook ${evt} sent.`);
    if (faults.has('bad_signature')) {
      rejected.push(job);
      const inc = openIncident('bad_signature', id);
      conns.stripe.note = 'Webhooks are failing their signature check. Reconnect to store the current signing secret.';
      return say('effect', `Webhook ${evt} rejected: its signature does not match the stored signing secret. ${id} stays pending until Stripe is reconnected.`, inc);
    }
    if (faults.has('dropped_webhook')) {
      enqueue({ ...job, runAt: Date.now() + 5000, retry: 'sweep' });
      return say('effect', `Webhook ${evt} never arrived, so nothing has been told about ${id}. The sweep of Stripe's event log runs in a few seconds.`);
    }
    if (faults.has('duplicate_webhook')) say('effect', `Webhook ${evt} arrived twice. The inbox kept the first and dropped the second because that event id was already stored. No incident raised.`);
    if (kind === 'customer' && faults.delete('out_of_order')) say('effect', `Webhook ${evt} arrived after a newer event for ${id}. The job reads the current record from Stripe, so the stale event cannot overwrite newer data.`);
    conns.stripe.lastEvent = `${type} received`;
    conns.stripe.lastEventAt = iso();
    enqueue(job);
  };

  /** Upsert into HubSpot keyed on the Stripe id. Running it twice leaves one record. */
  const write = (job: Job): string => {
    let text: string;
    if (job.kind === 'customer') {
      const c = customers.find((x) => x.id === job.id)!;
      let h = contacts.find((x) => x.stripeCustomerId === c.id);
      text = `contact ${h ? `${h.id} updated` : `${hubSeq + 1} created`}`;
      if (!h) contacts.push((h = { id: String(++hubSeq), stripeCustomerId: c.id, name: '', email: '' }));
      h.name = c.name;
      h.email = c.email;
    } else {
      const p = payments.find((x) => x.id === job.id)!;
      let d = deals.find((x) => x.stripePaymentId === p.id);
      text = `deal ${d ? `${d.id} updated` : `${hubSeq + 1} created`}`;
      if (!d) deals.push((d = { id: String(++hubSeq), stripePaymentId: p.id, amount: 0, contactId: null }));
      d.amount = p.amount;
      d.contactId = contacts.find((x) => x.stripeCustomerId === p.customerId)?.id ?? null;
    }
    conns.hubspot.lastEvent = `${text.replace(/ (created|updated)$/, '')} written`;
    conns.hubspot.lastEventAt = iso();
    return text;
  };

  const lift = (fault: FaultId) => {
    if (!faults.delete(fault)) return;
    if (fault === 'bad_signature') {
      rejected.splice(0).forEach(enqueue);
      conns.stripe.note = null;
    }
    if (fault === 'auth_expired' || fault === 'provider_down') {
      conns.hubspot.status = 'active';
      conns.hubspot.note = null;
    }
    const text = LIFT_TEXT[fault];
    if (!text) return; // a one-off fault that was switched off before it hit anything
    resolveIncident(fault, text);
  };

  const tick = () => {
    const now = Date.now();
    for (const job of [...jobs]) {
      if (job.runAt > now) continue;
      const { id } = job;
      if (job.retry === 'sweep') {
        job.retry = null;
        openIncident('dropped_webhook', id);
        const text = `The sweep found the event for ${id} in Stripe's event log and queued it.`;
        resolveIncident('dropped_webhook', text);
      }
      const block = BLOCKERS.find((f) => faults.has(f) && (f !== 'schema_drift' || job.kind === 'payment'));
      if (block) {
        if (job.held !== block) {
          job.held = block;
          const inc = openIncident(block, id);
          say('effect', HOLD_TEXT[block](id), inc);
          if (block === 'auth_expired') Object.assign(conns.hubspot, { status: 'paused_auth', note: 'HubSpot refused the token. Reconnect to renew it.' });
          if (block === 'provider_down') Object.assign(conns.hubspot, { status: 'paused_outage', note: 'HubSpot is answering with server errors. Calls resume by themselves when a probe succeeds.' });
        }
        continue;
      }
      job.held = null;
      // A deal is linked to its contact, so it waits until the customer has arrived.
      if (job.kind === 'payment' && !contacts.some((c) => c.stripeCustomerId === payments.find((p) => p.id === id)?.customerId)) continue;
      if (job.retry === null && faults.delete('worker_crash')) {
        job.retry = 'lease';
        job.runAt = now + 3000;
        const inc = openIncident('worker_crash', id);
        say('effect', `The worker stopped halfway through the job for ${id}. Its lease on the job runs out in 3 seconds.`, inc);
        continue;
      }
      if (job.retry === null && faults.has('timeout_after_success')) {
        write(job);
        job.retry = 'timeout';
        job.runAt = now + 2500;
        const inc = openIncident('timeout_after_success', id);
        say('effect', `HubSpot saved ${id} but its answer timed out, so Slipway cannot tell whether the write happened. It will try again.`, inc);
        continue;
      }
      const result = write(job);
      if (job.retry === 'lease') {
        const text = `The lease ran out and another worker took the job for ${id}. Nothing was written twice.`;
        resolveIncident('worker_crash', text);
      }
      if (job.retry === 'timeout') {
        const text = `The retry for ${id} upserted on the Stripe id and found the record already there: one record, not two.`;
        resolveIncident('timeout_after_success', text);
      }
      const record = job.kind === 'customer' ? customers.find((c) => c.id === id) : payments.find((p) => p.id === id);
      if (record) record.sync = 'in_sync';
      say('effect', `HubSpot: ${result} from ${named(id)}. In sync.`);
      jobs.splice(jobs.indexOf(job), 1);
    }
  };
  setInterval(tick, 300);

  const lab = (): Promise<LabState> => out({ stripe: { customers, payments }, hubspot: { contacts, deals }, activeFaults: [...faults], live: true, changed, feed });

  return {
    connections: () => out(Object.values(conns)),
    reconnect(provider) {
      say('action', `${provider === 'stripe' ? 'Stripe' : 'HubSpot'} reconnected.`);
      lift(provider === 'stripe' ? 'bad_signature' : 'auth_expired');
      return out(Object.assign(conns[provider], { reconnectedAt: iso(), stillDown: provider === 'hubspot' && faults.has('provider_down') }));
    },
    gates: () => out(gates),
    checkGate(id, signedOffBy) {
      const i = gates.findIndex((g) => g.id === id);
      const gate = gates[i];
      if (!gate) return Promise.reject(new Error('No such gate.'));
      if (gates.slice(0, i).some((g) => g.status !== 'passed')) return Promise.reject(new Error('An earlier gate has not passed yet.'));
      const name = signedOffBy?.trim();
      if (id === 'sign_off' && !name) return Promise.reject(new Error('A sign-off needs the name of the person signing.'));
      const today = new Date().toLocaleDateString();
      const evidence: Partial<Record<GateId, string>> = {
        dry_run: 'Dry run on 20 records: all 20 would sync. Nothing was written to HubSpot.',
        test_run: 'Test run wrote 5 customers and 3 payments to HubSpot and read them back. All 8 matched.',
        sign_off: `Signed off by ${name} on ${today}.`,
        live: `Live since ${today}.`,
      };
      Object.assign(gate, { status: 'passed', evidence: evidence[id] ?? gate.evidence, checkedAt: iso() });
      return out(gates);
    },
    lab,
    addCustomer({ name, email }) {
      const id = `cus_${++seq}`;
      customers.push({ id, name, email, sync: 'pending', sharedContactId: null, note: null });
      emit('customer', id, 'customer.created');
      return lab();
    },
    editCustomer(id, patch) {
      const c = customers.find((x) => x.id === id);
      if (!c) return Promise.reject(new Error('No such customer.'));
      Object.assign(c, patch, { sync: 'pending' });
      emit('customer', id, 'customer.updated');
      return lab();
    },
    takePayment({ customerId, amount }) {
      if (!customers.some((c) => c.id === customerId)) return Promise.reject(new Error('No such customer.'));
      const id = `pi_${++seq}`;
      payments.push({ id, customerId, amount, currency: 'eur', sync: 'pending' });
      emit('payment', id, 'payment_intent.succeeded');
      return lab();
    },
    injectFault(id) {
      faults.add(id);
      say('fault', `Fault switched on: ${FAULTS[id].title}.`);
      return lab();
    },
    clearFault(id) {
      say('action', `Fault switched off: ${FAULTS[id].title}.`);
      lift(id);
      return lab();
    },
    incidents: () => out(incidents.map(withNames)),
    replayIncident(id) {
      const inc = incidents.find((i) => i.id === id);
      if (!inc) return Promise.reject(new Error('No such incident.'));
      for (const rec of inc.affected) enqueue({ kind: rec.startsWith('cus_') ? 'customer' : 'payment', id: rec, runAt: Date.now() + 600, held: null, retry: null });
      const text = `Replayed ${inc.affected.length} affected records. Writes are keyed on the Stripe id, so a replay cannot create a second record.`;
      inc.actions.push(text);
      say('action', `Incident ${inc.id}: ${text}`, inc.id);
      return out(withNames(inc));
    },
    // No invented score rows: a nightly run is listed only when the server has recorded one.
    runs: () => out([]),
  };
}

// ---------- the one flag ----------

/** The server is the default. Build or run with VITE_API=demo to get the in-memory demo instead. */
export const DEMO = import.meta.env.VITE_API === 'demo';
export const api: Api = DEMO ? createDemoApi() : realApi;
