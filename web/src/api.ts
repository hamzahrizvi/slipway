// The server contract the web UI codes against. The same contract is written out in docs/api-contract.md.
// Two implementations: `realApi` calls the server and is what a build uses. `createDemoApi` is an in-memory
// stand-in, used only when the build flag VITE_API=demo asks for it.
import { describeConnection } from '../../src/core/connection.ts';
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
  /** How it is doing in a few words, "Connected" when nothing is wrong. The runbook says the same. */
  label: string;
  tone: 'ok' | 'wait' | 'bad';
  /** What is wrong and what to do, when that is more than its incidents say. */
  note: string | null;
  /** The open incidents about it, oldest first. */
  incidents: { id: string; cause: Cause }[];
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
  /** The fault of the demo that keeps it open until the visitor switches it off, when only that ends it. */
  demoFault: FaultId | null;
  /** Stripe ids of the records it touched. */
  affected: string[];
  /** Whose each of them is, in words, by Stripe id. One that Slipway has no stored event about is left out. */
  about: Record<string, string>;
  /** What was done about it, oldest first. `at` is the time of a replay, whose text says how it ended once that is known. */
  actions: { text: string; at: string | null }[];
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

/** How long an answer is waited for. A server that sleeps takes about a minute to wake up. */
const GIVE_UP_MS = 120_000;

/**
 * Whether an answer is our server's. While the demo sleeps, starts or is updated something else answers in its place: a
 * gateway's error, a loading page, or our web framework, which says more than one sentence when the server is stopping.
 * Our own 503 says that every sandbox is in use, and 502 and 504 are never ours.
 */
function isOurs(path: string, status: number, body: any): boolean {
  if (status < 300) return Array.isArray(body) || ['expiresAt', 'provider', 'stripe'].some((key) => body?.[key] !== undefined);
  return typeof body?.error === 'string' && Object.keys(body).length === 1 && (status < 502 || (status === 503 && path === '/sandbox'));
}

/** One request. It fails when no answer comes, or one that is not our server's. */
async function send(signal: AbortSignal, method: string, path: string, body?: unknown) {
  const res = await fetch(`/api${path}`, {
    method,
    signal,
    headers: body === undefined ? undefined : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const answer = await res.json();
  if (!isOurs(path, res.status, answer)) throw new Error('This is not an answer of our server.');
  return { ok: res.ok, status: res.status, body: answer };
}

/** Fails when `run` has not finished in time, and ends its requests, so the browser's few connections are free again. */
async function inTime<T>(run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const over = new AbortController();
  const timer = setTimeout(() => over.abort(), GIVE_UP_MS);
  try {
    return await Promise.race([run(over.signal), new Promise<never>((_, fail) => over.signal.addEventListener('abort', fail))]);
  } finally {
    clearTimeout(timer);
  }
}

// The server keeps each visitor's data in a sandbox named by a cookie, and answers 401 to a call without
// one. So the first call of a first visit starts a sandbox (POST /api/sandbox) and is sent again. Calls refused
// together share one new sandbox, also from two tabs, which have one cookie: a second one would replace the first.
// ponytail: started on the first 401, not on every page load, so a reload keeps the sandbox the cookie
// already names and does not use up another of the limited places on the server.
//
// A page that has shown a sandbox and finds it gone does not send its call again: what was pressed was meant for the
// old one. It is told instead. The page cannot read the cookie, so every new sandbox gets a mark that all tabs can read:
// when that is another one than this page has shown, another tab found the old one gone and started the new one.
const MARK = 'slipway_demo';
let kept = ''; // stands in where the browser does not let the page store anything
const mark = () => {
  try { return localStorage.getItem(MARK) ?? kept; } catch { return kept; }
};
const setMark = () => {
  kept = String(Math.random());
  try { localStorage.setItem(MARK, kept); } catch { /* the other tabs then find out when they are refused */ }
};

// Two steps of the first page are known only here: that a fault was switched on, since Activity forgets old lines, and that an
// incident was read. They are kept beside the mark of the demo they were done in, so a new demo starts with none.
const STEPS = 'slipway_steps';
let keptSteps = '';
export const stepsDone = (): string[] => {
  let all = keptSteps;
  try { all = localStorage.getItem(STEPS) ?? all; } catch { /* only this tab knows them then */ }
  const [demo, ...steps] = all.split(' ');
  return demo === mark() ? steps : [];
};
export const stepDone = (step: string) => {
  if (stepsDone().includes(step)) return;
  keptSteps = [mark(), ...stepsDone(), step].join(' ');
  try { localStorage.setItem(STEPS, keptSteps); } catch { /* the same */ }
};

/** The mark of the sandbox this page has shown. Undefined until the first answer. */
let shown: string | undefined;
let tell = () => {};
const checkMark = () => {
  if (shown === undefined || shown === mark()) return;
  shown = undefined;
  tell();
};
/** Calls `listener` each time the demo this page has shown turns out to have ended and a new one has started. */
export function whenDemoEnds(listener: () => void) {
  tell = listener;
  addEventListener('storage', checkMark); // another tab has set the mark
  return () => removeEventListener('storage', checkMark);
}

let starting: Promise<Awaited<ReturnType<typeof send>> | null> | null = null;
/** Starts a sandbox, unless one was started since the mark was `old`: then the answer is null. */
const startSandbox = (old: string) => {
  const start = async () => {
    if (mark() !== old) return null;
    const res = await inTime((signal) => send(signal, 'POST', '/sandbox'));
    if (res.ok) setMark();
    return res;
  };
  return (starting ??= (navigator.locks ? navigator.locks.request(MARK, start) : start()).finally(() => (starting = null)));
};

async function ask(signal: AbortSignal, method: string, path: string, body?: unknown) {
  const mine = shown;
  const old = mark();
  const gone = () => mine !== undefined && mine !== mark();
  if (!gone()) {
    let res = await send(signal, method, path, body);
    if (res.status === 401) {
      const start = await startSandbox(old);
      if (start && !start.ok) return start;
      if (mine === undefined) res = await send(signal, method, path, body);
    }
    if (!gone()) {
      if (res.ok) shown ??= kept = mark();
      return res;
    }
  }
  checkMark();
  throw new Error('The demo has ended.'); // nobody reads this: the page starts anew
}

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  const answer = await inTime((signal) => ask(signal, method, path, body)).catch(() => null);
  if (answer?.ok) return answer.body as T;
  throw new Error(answer?.body.error ?? (method === 'GET'
    ? 'The demo cannot be reached just now. It may be being updated. Try again in a few minutes.'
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
  bad_signature: ['Stripe webhooks are failing their signature check.', 'Press Reconnect Stripe on the Connections page to renew the signing secret. The sweep then recovers what was missed.'],
  auth_expired: ['HubSpot is refusing the stored token (401).', 'Press Reconnect HubSpot on the Connections page. Held jobs continue afterwards and none is lost.'],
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

  const conns: Record<Provider, Omit<Connection, 'label' | 'tone' | 'incidents'>> = {
    stripe: { provider: 'stripe', status: 'active', account: 'Fernhollow Cycles (test account acct_demo_7Q2)', lastEvent: 'payment_intent.succeeded received', lastEventAt: iso(2 * HOUR), note: null, reconnectedAt: null, stillDown: false },
    hubspot: { provider: 'hubspot', status: 'active', account: 'Fernhollow Cycles sandbox (hub 40021)', lastEvent: 'deal 5505 written', lastEventAt: iso(2 * HOUR), note: null, reconnectedAt: null, stillDown: false },
  };

  /** A card as the server gives it: the words come from what is wrong. */
  const card = (provider: Provider): Connection => {
    const open = incidents.filter((i) => i.provider === provider && i.state !== 'resolved').map(({ id, cause }) => ({ id, cause }));
    const { label, tone } = describeConnection({ ...conns[provider], trouble: null, incidents: open });
    return { ...conns[provider], label, tone, incidents: open };
  };

  type Kept = Omit<Incident, 'about' | 'demoFault'>;
  const incidents: Kept[] = [
    {
      id: 'inc_0007', ...FAULT_TRUTH.rate_limit, state: 'resolved', detectedAt: iso(26 * HOUR), resolvedAt: iso(26 * HOUR - 40_000),
      summary: INCIDENT_TEXT.rate_limit![0], fix: INCIDENT_TEXT.rate_limit![1], affected: ['cus_1002', 'pi_0902'],
      actions: ['Held 2 jobs for 40 seconds, the time HubSpot asked for.', 'Ran both jobs again. Both records are in sync.'].map((text) => ({ text, at: null })),
    },
  ];

  const nameOf = (id: string) => customers.find((c) => c.id === id)?.name;
  /** As the server's Activity does: each with its code beside it. */
  const named = (id: string): string => {
    const p = payments.find((x) => x.id === id);
    return p ? `${(p.amount / 100).toFixed(2)} ${p.currency.toUpperCase()} (${id}) from ${named(p.customerId)}` : `${nameOf(id)} (${id})`;
  };
  const withNames = (inc: Kept): Incident => {
    const demoFault = (['schema_drift', 'provider_down', 'rate_limit'] as const).find((f) => inc.state !== 'resolved' && faults.has(f) && FAULT_TRUTH[f].cause === inc.cause) ?? null;
    return { ...inc, demoFault, about: Object.fromEntries(inc.affected.map((id) => {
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
    inc.actions.push({ text: action, at: null });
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
    connections: () => out([card('stripe'), card('hubspot')]),
    reconnect(provider) {
      say('action', `${provider === 'stripe' ? 'Stripe' : 'HubSpot'} reconnected.`);
      lift(provider === 'stripe' ? 'bad_signature' : 'auth_expired');
      Object.assign(conns[provider], { reconnectedAt: iso(), stillDown: provider === 'hubspot' && faults.has('provider_down') });
      return out(card(provider));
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
      inc.actions.push({ text, at: iso() });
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
if (DEMO) setMark(); // it starts anew with every load of the page
