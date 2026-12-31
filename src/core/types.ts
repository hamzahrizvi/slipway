// Shared contracts. Every module codes against these. Change deliberately, never in passing.
import type { Trouble } from './connection.ts';

export type Provider = 'stripe' | 'hubspot';
export type TenantId = string; // uuid

// ---------- time and network: always injected, so seeded runs repeat exactly ----------

export interface Clock {
  now(): Date;
  sleep(ms: number): Promise<void>;
}

export interface HttpRequest {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  /** Absolute URL, e.g. https://api.stripe.com/v1/customers/cus_1 */
  url: string;
  /** Header names are lower-case. */
  headers: Record<string, string>;
  body?: string;
}

export interface HttpResponse {
  status: number;
  /** Header names are lower-case. */
  headers: Record<string, string>;
  body: string;
}

/** The only way product code reaches a provider. Throws TransportError when no response arrives. */
export type Transport = (req: HttpRequest, opts?: { timeoutMs?: number }) => Promise<HttpResponse>;

export class TransportError extends Error {
  kind: 'timeout' | 'connection';
  constructor(kind: 'timeout' | 'connection', message?: string) {
    super(message ?? kind);
    this.name = 'TransportError';
    this.kind = kind;
  }
}

// ---------- provider errors and the evidence trail ----------

export type ErrorClass =
  | 'auth' // 401, or 403 for a missing permission
  | 'rate_limit' // 429
  | 'server' // 5xx
  | 'timeout' // no response in time; the call may still have succeeded
  | 'connection' // could not connect, or the connection broke; the call may still have succeeded
  | 'validation' // 400 or 422: our request is wrong for this account, e.g. a property no longer exists
  | 'not_found' // 404
  | 'conflict' // 409
  | 'unknown';

export class ProviderError extends Error {
  provider: Provider;
  /** null when no response arrived. */
  status: number | null;
  errorClass: ErrorClass;
  /** The provider's own code, e.g. PROPERTY_DOESNT_EXIST or resource_missing. */
  code: string | null;
  retryAfterMs: number | null;
  /** Parsed response body, if any. Never contains our credentials. */
  detail: unknown;
  constructor(init: {
    provider: Provider;
    status: number | null;
    errorClass: ErrorClass;
    code?: string | null;
    retryAfterMs?: number | null;
    detail?: unknown;
    message?: string;
  }) {
    super(init.message ?? `${init.provider} ${init.errorClass}${init.code ? ` ${init.code}` : ''}`);
    this.name = 'ProviderError';
    this.provider = init.provider;
    this.status = init.status;
    this.errorClass = init.errorClass;
    this.code = init.code ?? null;
    this.retryAfterMs = init.retryAfterMs ?? null;
    this.detail = init.detail;
  }
}

/** One outbound call, recorded whether it worked or not. Diagnosis reads these. */
export interface Attempt {
  provider: Provider;
  /** Templated, never with ids in it: "GET /v1/customers/:id". */
  route: string;
  status: number | null;
  errorClass: ErrorClass | null;
  code: string | null;
  latencyMs: number;
  at: Date;
  /** On PROPERTY_DOESNT_EXIST: the fields we named that HubSpot says it does not have. Empty when its answer names none. */
  missingFields?: string[];
}

export type AttemptSink = (a: Attempt) => void | Promise<void>;

// ---------- Stripe: the subset we use ----------

export interface StripeAddress {
  line1: string | null;
  line2: string | null;
  city: string | null;
  state: string | null;
  postal_code: string | null;
  country: string | null;
}

export interface StripeCustomer {
  id: string; // cus_...
  object: 'customer';
  email: string | null;
  name: string | null;
  phone: string | null;
  address: StripeAddress | null;
  metadata: Record<string, string>;
  created: number; // unix seconds
  /** Present and true only on a deleted customer. */
  deleted?: true;
}

export interface StripePaymentIntent {
  id: string; // pi_...
  object: 'payment_intent';
  amount: number; // smallest currency unit
  amount_received: number;
  currency: string; // lower-case ISO code
  status: 'succeeded' | 'processing' | 'requires_payment_method' | 'canceled';
  customer: string | null;
  description: string | null;
  latest_charge: string | null; // ch_...
  metadata: Record<string, string>;
  created: number;
}

export interface StripeCharge {
  id: string; // ch_...
  object: 'charge';
  amount: number;
  amount_refunded: number;
  refunded: boolean;
  currency: string;
  payment_intent: string | null;
  customer: string | null;
  created: number;
}

export interface StripeEvent {
  id: string; // evt_...
  object: 'event';
  type: string; // customer.created | customer.updated | customer.deleted | payment_intent.succeeded | charge.refunded
  created: number;
  livemode: false;
  data: { object: Record<string, unknown> };
}

export interface StripeList<T> {
  object: 'list';
  data: T[];
  has_more: boolean;
}

/** Only the fields named here change. null or '' empties one. */
export type StripeCustomerChange = Partial<Pick<StripeCustomer, 'name' | 'email' | 'phone'>> & {
  address?: Partial<Pick<StripeAddress, 'city' | 'country'>>;
};

export interface StripeClient {
  getAccount(): Promise<{ id: string }>;
  /** A deleted customer comes back with `deleted: true`, not as an error. */
  getCustomer(id: string): Promise<StripeCustomer>;
  /**
   * Safe to repeat for 24 hours with the same `idempotencyKey`: the change is made once. The same key with another change
   * is refused (`validation`). A deleted customer is `not_found`.
   */
  updateCustomer(id: string, change: StripeCustomerChange, idempotencyKey: string): Promise<StripeCustomer>;
  getPaymentIntent(id: string): Promise<StripePaymentIntent>;
  getCharge(id: string): Promise<StripeCharge>;
  /** Newest first, without deleted ones. `email` keeps only customers with exactly that email, upper and lower case as typed. */
  listCustomers(params?: { email?: string; startingAfter?: string; limit?: number }): Promise<StripeList<StripeCustomer>>;
  /** Newest first, whatever their status. At most 100 a page; the next page starts after the last id of this one. */
  listPaymentIntents(params?: { startingAfter?: string; limit?: number }): Promise<StripeList<StripePaymentIntent>>;
  /** Newest first, as Stripe returns them. Used by the sweep to find events whose webhook never arrived. */
  listEvents(params?: { createdGte?: number; startingAfter?: string; limit?: number; types?: string[] }): Promise<StripeList<StripeEvent>>;
  /** `secret` is told here and never again. Safe to repeat for 24 hours with the same `idempotencyKey`: one endpoint. */
  createWebhookEndpoint(url: string, enabledEvents: string[], idempotencyKey?: string): Promise<{ id: string; secret: string }>;
  /** The newest 100. An account can have 16. */
  listWebhookEndpoints(): Promise<StripeList<{ id: string; url: string; status: 'enabled' | 'disabled' }>>;
  /** One that is gone already is `not_found`. */
  deleteWebhookEndpoint(id: string): Promise<void>;
}

// ---------- HubSpot: the subset we use ----------

export type HubSpotObjectType = 'contacts' | 'deals';

export interface HubSpotObject {
  id: string; // numeric string
  properties: Record<string, string | null>;
  createdAt: string; // ISO
  updatedAt: string; // ISO
  archived: boolean;
  /** Only from getHistory: what each field has held and since when (ISO), the value of now included. */
  propertiesWithHistory?: Record<string, { value: string; timestamp: string }[]>;
}

export interface HubSpotProperty {
  name: string;
  label: string;
  type: 'string' | 'number' | 'date' | 'datetime' | 'enumeration' | 'bool';
  fieldType: string;
  groupName: string;
  hasUniqueValue: boolean;
  options?: { value: string; label: string }[];
  /** ISO 8601. HubSpot does not promise it. One that was removed and made again has the later time. */
  createdAt?: string;
  modificationMetadata?: { readOnlyValue: boolean };
}

/** A change to a contact, as a webhook of HubSpot's tells it. A hint to read the contact anew, not the truth about it. */
export type HubSpotChange = {
  /** For a merge the contact that is left. */
  contactId: string;
  at: Date;
  /** `app`: through the API, by us or by any other app. `unknown`: a source that is neither, such as an import. */
  by: 'app' | 'person' | 'unknown';
} & (
  | { kind: 'created' | 'deleted' }
  | { kind: 'edited'; field: string }
  | { kind: 'merged'; goneIds: string[] }
);

export interface HubSpotClient {
  getTokenInfo(): Promise<{ hubId: number; scopes: string[] }>;
  listProperties(objectType: HubSpotObjectType): Promise<HubSpotProperty[]>;
  createProperty(
    objectType: HubSpotObjectType,
    p: Pick<HubSpotProperty, 'name' | 'label' | 'type' | 'fieldType' | 'groupName'> & { hasUniqueValue?: boolean },
  ): Promise<HubSpotProperty>;
  /**
   * Create or update keyed on a unique property. Safe to repeat: the same call twice leaves one record. `properties` is
   * what the record has after it, as HubSpot answers, and `updatedAt` when that was by HubSpot's clock.
   */
  upsert(
    objectType: HubSpotObjectType,
    idProperty: string,
    idValue: string,
    properties: Record<string, string>,
  ): Promise<Pick<HubSpotObject, 'id' | 'properties' | 'updatedAt'> & { created: boolean }>;
  update(objectType: HubSpotObjectType, id: string, properties: Record<string, string>): Promise<HubSpotObject>;
  /** Only a few default properties come back unless the others are named. */
  search(objectType: HubSpotObjectType, propertyName: string, value: string, properties?: string[]): Promise<HubSpotObject[]>;
  /**
   * The contacts changed at `since` or later, oldest change first, with the named properties. One call a page, made when the
   * page is asked for; a page can be empty. A contact can come twice; a deleted or merged-away one never comes. `next` comes
   * with the last page: the moment to ask from the next time.
   */
  changedContacts(since: Date, properties: string[]): AsyncIterable<{ contacts: HubSpotObject[]; next: Date | null }>;
  /** One record by its HubSpot id, or by its value of the unique `idProperty`, with the named properties. */
  get(objectType: HubSpotObjectType, id: string, properties: string[], idProperty?: string): Promise<HubSpotObject>;
  /** Up to 100 records by HubSpot id or a unique property, with the named properties. Missing records are left out. */
  getMany(objectType: HubSpotObjectType, ids: string[], properties: string[], idProperty?: string): Promise<HubSpotObject[]>;
  /** Up to 100 records by their HubSpot ids, with the history of the named properties. One that HubSpot does not have is left out. */
  getHistory(objectType: HubSpotObjectType, ids: string[], properties: string[]): Promise<HubSpotObject[]>;
  /** Idempotent. */
  associateDealToContact(dealId: string, contactId: string): Promise<void>;
  /** Idempotent. */
  detachDealFromContact(dealId: string, contactId: string): Promise<void>;
}

// ---------- mapping ----------

export type Transform =
  | 'identity'
  | 'first_name' // "Ada Lovelace" -> "Ada"
  | 'last_name' // "Ada Lovelace" -> "Lovelace"
  | 'cents_to_units' // 1250 -> "12.50"
  | 'unix_to_ms' // 1700000000 -> "1700000000000" (HubSpot datetime)
  | 'upper'
  | 'lower';

export interface FieldMap {
  /** Dot path in the source object, e.g. "address.city" or "metadata.plan". */
  from: string;
  /** HubSpot property name. */
  to: string;
  transform?: Transform;
}

export type Flow = 'customer_to_contact' | 'payment_to_deal';

export interface MappingDoc {
  flow: Flow;
  version: number;
  fields: FieldMap[];
  /** Properties set to a fixed value, e.g. { dealstage: "closedwon" }. */
  constants?: Record<string, string>;
  /** When no link exists yet, adopt an existing HubSpot record with the same value instead of creating one. */
  matchBy?: 'email';
}

export interface MappingProblem {
  field: string;
  problem: string;
}

// ---------- faults, ground truth and diagnosis ----------

export type FaultId =
  | 'duplicate_webhook'
  | 'out_of_order'
  | 'dropped_webhook'
  | 'bad_signature'
  | 'auth_expired'
  | 'rate_limit'
  | 'provider_down'
  | 'timeout_after_success'
  | 'schema_drift'
  | 'worker_crash';

export type Cause =
  | 'DUPLICATE_DELIVERY'
  | 'OUT_OF_ORDER'
  | 'MISSED_WEBHOOK'
  | 'SIGNATURE_MISMATCH'
  | 'AUTH_EXPIRED'
  | 'RATE_LIMITED'
  | 'PROVIDER_OUTAGE'
  | 'AMBIGUOUS_TIMEOUT'
  | 'SCHEMA_DRIFT'
  | 'WORKER_CRASH'
  | 'EMAIL_CONFLICT' // not one of the lab's faults: two customers' own data collide
  | 'GAVE_UP'; // not a fault either: a job used its last attempt

/** Whose side the problem is on: the customer's setup, the provider, or our own platform. */
export type Side = 'customer_config' | 'provider' | 'platform';

export const CAUSE_TITLES: Record<Cause, string> = {
  DUPLICATE_DELIVERY: 'Webhook delivered twice',
  OUT_OF_ORDER: 'Events arrived out of order',
  MISSED_WEBHOOK: 'Webhook never arrived',
  SIGNATURE_MISMATCH: 'Webhook signature does not match',
  AUTH_EXPIRED: 'Login expired',
  RATE_LIMITED: 'Rate limit reached',
  PROVIDER_OUTAGE: 'Provider outage',
  AMBIGUOUS_TIMEOUT: 'Timeout with an unknown result',
  SCHEMA_DRIFT: 'A mapped field was removed or changed',
  WORKER_CRASH: 'Worker crashed',
  EMAIL_CONFLICT: 'Email already in use',
  GAVE_UP: 'A change was given up on',
};

export const SIDE_TITLES: Record<Side, string> = {
  customer_config: "The customer's setup",
  provider: 'The provider',
  platform: 'Slipway itself',
};

const UNTIL_OFF = 'It stays on until you switch it off';
const HALF_A_MINUTE = 'Slipway notices after about half a minute.';
const CRASH = 'The worker stops as it starts its next job. Slipway notices after about a minute.';
/**
 * The ten faults, in plain words: the name on the button, and under it what happens, what sets it off and when it ends.
 * `slow`: what Activity adds when one that Slipway does not notice at once is switched on.
 */
export const FAULTS: Record<FaultId, { title: string; simulates: string; slow?: string }> = {
  duplicate_webhook: { title: 'Duplicate webhook', simulates: `Stripe sends every event more than once. Any change sets it off. ${UNTIL_OFF}.` },
  out_of_order: { title: 'Out of order', simulates: 'An event arrives after a newer event for the same record. A customer added or edited sets it off. It ends by itself once it has happened.' },
  dropped_webhook: { title: 'Dropped webhook', simulates: `Stripe sends its events but none arrives. Any change sets it off. ${HALF_A_MINUTE} ${UNTIL_OFF}.`, slow: HALF_A_MINUTE },
  bad_signature: { title: 'Bad signature', simulates: `The Stripe signing secret was changed, so every webhook fails its signature check. Any change sets it off. ${HALF_A_MINUTE} ${UNTIL_OFF} or reconnect Stripe.`, slow: HALF_A_MINUTE },
  auth_expired: { title: 'Expired login', simulates: `The HubSpot token has expired, so HubSpot refuses every call. Any change sets it off. ${UNTIL_OFF} or reconnect HubSpot.` },
  rate_limit: { title: 'Rate limit', simulates: `HubSpot refuses every call because too many were made. Any change sets it off. ${UNTIL_OFF}.` },
  provider_down: { title: 'HubSpot down', simulates: `Every call to HubSpot fails. Any change sets it off. ${UNTIL_OFF}.` },
  timeout_after_success: { title: 'Timeout after success', simulates: `HubSpot saves each write, but its first answer never comes back. Any change sets it off. ${UNTIL_OFF}.` },
  schema_drift: { title: 'Field removed', simulates: `A HubSpot admin deleted the deal name, a field that the mapping writes to. A payment sets it off; customers still sync. ${UNTIL_OFF}.` },
  worker_crash: { title: 'Worker crash', simulates: `${CRASH} Any change sets it off. It ends by itself once it has happened.`, slow: CRASH },
};

/** The answer key for each fault. Lab code and the scorer may read this; diagnosis must never import it. */
export const FAULT_TRUTH: Record<FaultId, { cause: Cause; side: Side; provider: Provider | null }> = {
  duplicate_webhook: { cause: 'DUPLICATE_DELIVERY', side: 'provider', provider: 'stripe' },
  out_of_order: { cause: 'OUT_OF_ORDER', side: 'provider', provider: 'stripe' },
  dropped_webhook: { cause: 'MISSED_WEBHOOK', side: 'provider', provider: 'stripe' },
  bad_signature: { cause: 'SIGNATURE_MISMATCH', side: 'customer_config', provider: 'stripe' },
  auth_expired: { cause: 'AUTH_EXPIRED', side: 'customer_config', provider: 'hubspot' },
  rate_limit: { cause: 'RATE_LIMITED', side: 'provider', provider: 'hubspot' },
  provider_down: { cause: 'PROVIDER_OUTAGE', side: 'provider', provider: 'hubspot' },
  timeout_after_success: { cause: 'AMBIGUOUS_TIMEOUT', side: 'provider', provider: 'hubspot' },
  schema_drift: { cause: 'SCHEMA_DRIFT', side: 'customer_config', provider: 'hubspot' },
  worker_crash: { cause: 'WORKER_CRASH', side: 'platform', provider: null },
};

export interface GroundTruth {
  faultId: FaultId;
  cause: Cause;
  side: Side;
  provider: Provider | null;
  startedAt: Date;
  endedAt: Date | null;
}

/** `record` is the Stripe id of the record a piece of evidence is about, when that is known. */
interface About { record?: string | null }

/** What the product itself observed. The only input diagnosis gets. */
export interface Evidence {
  attempts: (Attempt & About)[];
  /**
   * Webhooks we turned away that the provider really sent: its own log has the event, and it never got in. Reported for
   * as long as nothing shows the secret on file is right. Any other rejected request may be a stranger's and is not evidence.
   */
  webhookRejections: ({ provider: Provider; reason: 'bad_signature' | 'stale_timestamp' | 'malformed'; at: Date } & About)[];
  /** Deliveries dropped at the inbox because the event id was already stored. */
  duplicateDeliveries: ({ provider: Provider; eventId: string; at: Date } & About)[];
  /** An event that arrived after a newer event for the same object had been processed. */
  outOfOrderEvents: ({ provider: Provider; eventId: string; at: Date } & About)[];
  /** Events the sweep found at the provider that never arrived as a webhook, not even as one we turned away. */
  sweepRecovered: ({ provider: Provider; eventId: string; at: Date } & About)[];
  /** Jobs whose worker stopped renewing its lease. */
  expiredLeases: ({ jobId: string; at: Date } & About)[];
  /** Providers that several calls in a row could not reach: the engine has stopped calling them, or the sweep keeps failing. */
  openCircuits: Provider[];
  /** Customers whose email could not be written, because another HubSpot contact has it. Reported for as long as it is so. */
  emailConflicts: { record: string }[];
  /** Jobs that used their last attempt, oldest first, with the last error as the queue kept it. */
  givenUp: { record: string; error: string; attempts: number }[];
  /** The fields that the open SCHEMA_DRIFT incident names already, as Finding has them. No evidence by themselves. */
  missingFields: string[];
}

export interface Finding {
  cause: Cause;
  side: Side;
  provider: Provider | null;
  /** "note" is counted but raises nothing (a duplicate webhook). "incident" needs someone to know. */
  severity: 'note' | 'incident';
  /** One plain sentence saying what happened. */
  summary: string;
  /** One plain sentence saying what to do, or what the platform already did. */
  fix: string;
  /** How many pieces of evidence support it. */
  evidenceCount: number;
  /** Stripe ids of the records the evidence is about, each once. */
  records: string[];
  /**
   * SCHEMA_DRIFT only: the removed fields, those of the open incident included, as "contacts.phone". "contacts." is a
   * contact field that HubSpot did not name.
   */
  missingFields?: string[];
}

// ---------- the lab: simulators and the fault layer ----------

export type CustomerInput = Partial<Pick<StripeCustomer, 'email' | 'name' | 'phone' | 'address' | 'metadata'>>;

export interface StripeSimAdmin {
  /** The secret key that the simulated API accepts as a Bearer token. */
  apiKey(): string;
  /** The customer rolled the key without telling us. Calls with the old one now get 401; `apiKey` gives the new one. */
  rotateApiKey(): void;
  createCustomer(input: CustomerInput): StripeCustomer;
  updateCustomer(id: string, patch: CustomerInput): StripeCustomer;
  deleteCustomer(id: string): void;
  createSucceededPayment(input: { customer: string | null; amount: number; currency: string; description?: string }): StripePaymentIntent;
  /** Full refund when amount is omitted. */
  refund(paymentIntentId: string, amount?: number): StripeCharge;
  /** The customer rotated the signing secret without telling us. Later deliveries are signed with the new one. */
  rotateWebhookSecret(): void;
  snapshot(): { customers: StripeCustomer[]; paymentIntents: StripePaymentIntent[]; charges: StripeCharge[]; events: StripeEvent[] };
  /** Webhook deliveries due at clock.now(), already signed. The caller sends each and reports back. */
  dueDeliveries(): { deliveryId: string; request: HttpRequest }[];
  /** A non-2xx status or 'failed' schedules a retry with backoff, as Stripe does. */
  reportDelivery(deliveryId: string, result: number | 'failed'): void;
}

export interface HubSpotSimAdmin {
  issueToken(scopes?: string[]): string;
  /** The token expired or the customer uninstalled the app. Calls with it now get 401. */
  revokeToken(token: string): void;
  /** The customer's admin removed a field. Writes naming it now get 400 PROPERTY_DOESNT_EXIST. */
  archiveProperty(objectType: HubSpotObjectType, name: string): void;
  /** The admin restored a removed field in the settings: its old values and its old creation date are back. */
  restoreProperty(objectType: HubSpotObjectType, name: string): void;
  renameProperty(objectType: HubSpotObjectType, from: string, to: string): void;
  /** null restores the default limit. */
  setRateLimit(maxPer10s: number | null): void;
  /** Data that was in the CRM before we connected. */
  createContact(properties: Record<string, string>): HubSpotObject;
  /** A person edited a contact in the CRM. '' empties a field. */
  updateContact(id: string, properties: Record<string, string>): HubSpotObject;
  deleteContact(id: string): void;
  /** An admin merged two contacts. The first keeps its values and takes over the other's deals; the other is gone. */
  mergeContacts(keep: string, drop: string): void;
  /**
   * Webhooks for contacts go to this address from now on: added, deleted, merged, and an edit of any field. A person sets
   * this in the app's settings; HubSpot has no call for it. A second address replaces the first. Until then nothing is sent.
   */
  registerWebhook(url: string): { clientSecret: string };
  /** Webhook deliveries due at clock.now(), already signed. One holds several changes. The caller sends each and reports back. */
  dueDeliveries(): { deliveryId: string; request: HttpRequest }[];
  /** A non-2xx status or 'failed' makes the same delivery due again later. */
  reportDelivery(deliveryId: string, result: number | 'failed'): void;
  snapshot(): {
    contacts: HubSpotObject[];
    deals: HubSpotObject[];
    associations: { dealId: string; contactId: string }[];
    properties: Record<HubSpotObjectType, HubSpotProperty[]>;
  };
}

export interface StripeSim {
  /** Serves https://api.stripe.com/... requests. */
  handle: Transport;
  admin: StripeSimAdmin;
}

export interface HubSpotSim {
  /** Serves https://api.hubapi.com/... requests. */
  handle: Transport;
  admin: HubSpotSimAdmin;
}

/** What can be wrong at Stripe itself. Not among the faults a visitor can switch on, and not part of the score. */
export type StripeTrouble = 'key_refused' | 'server_errors' | 'timeouts' | 'rate_limit';

/** Sits between the product and the providers. The product cannot tell it is there. */
export interface FaultLayer {
  /** Wrap the transport the product uses for one provider. */
  outbound(provider: Provider, next: Transport): Transport;
  /** A webhook on its way in. Returns what the receiver should get now: none (dropped or held), one, or several. */
  inbound(provider: Provider, delivery: HttpRequest): HttpRequest[];
  /** Deliveries that were held back to arrive late or out of order. */
  releaseHeld(provider: Provider): HttpRequest[];
  inject(faultId: FaultId): void;
  clear(faultId: FaultId): void;
  /** Every call to Stripe fails like this from now on. null: it answers again, but a refused key stays refused until the new one is entered. */
  breakStripe(how: StripeTrouble | null): void;
  /** The answer key: what was injected and when. */
  truth(): GroundTruth[];
}

// ---------- go-live ----------

/** In checklist order. */
export type GateId =
  | 'credentials'
  | 'permissions'
  | 'required_fields'
  | 'mapping'
  | 'dry_run'
  | 'test_run'
  | 'sign_off'
  | 'live';

export const GATE_TITLES: Record<GateId, string> = {
  credentials: 'Credentials valid',
  permissions: 'Permissions checked',
  required_fields: 'Required fields exist',
  mapping: 'Mapping valid',
  dry_run: 'Dry run',
  test_run: 'Test run',
  sign_off: 'Named sign-off',
  live: 'Live',
};

export interface Gate {
  id: GateId;
  status: 'passed' | 'failed' | 'waiting';
  /** One or two plain sentences. */
  evidence: string;
  /** One line per record or field behind the evidence: the dry run's preview, or what is wrong. */
  details: string[];
  checkedAt: string | null; // ISO
}

export type DocumentId = 'mapping' | 'test-report' | 'runbook';

export interface GoLive {
  /** All eight, in checklist order. */
  gates(tenantId: TenantId): Promise<Gate[]>;
  /**
   * Runs one gate and resolves the whole list. Throws an error with a statusCode when it may not run yet.
   * Passing 'live' is what lets the queue start on this customer's jobs.
   */
  check(tenantId: TenantId, gate: GateId, signedOffBy?: string): Promise<Gate[]>;
  /**
   * Asks one account, with the key or login on file, whether it takes our calls now. Null: it does. The call is kept and
   * raises no incident, as those of the checks.
   */
  ask(tenantId: TenantId, provider: Provider): Promise<Trouble>;
  /** One of the hand-over documents as a complete HTML page. */
  document(tenantId: TenantId, id: DocumentId): Promise<string>;
}

// ---------- the sync engine (product) and the world it runs in (lab) ----------

export interface SyncEngine {
  /** The receiver. Checks the signature, stores the event in the inbox (dropping duplicates), enqueues a job, answers fast. */
  receiveWebhook(tenantId: TenantId, provider: Provider, req: HttpRequest): Promise<HttpResponse>;
  /** Claim and run one job of a customer this engine serves. Resolves false when nothing was claimable. */
  runOnce(workerId: string): Promise<boolean>;
  /**
   * List the provider's own event log since the last checkpoint and enqueue anything that never arrived. Resolves how many
   * events were recovered, or null when the provider did not answer or may not be asked now: the next sweep starts at the
   * same place.
   */
  sweep(tenantId: TenantId): Promise<number | null>;
  /** Housekeeping for the customers this engine serves: return expired leases to the queue, turn new evidence into incidents, resolve incidents whose cause has gone. */
  tick(): Promise<void>;
  /** The customer supplied new credentials. Stores them, and a new key or token lifts an auth pause. */
  reconnect(tenantId: TenantId, provider: Provider, secrets: { token?: string; webhookSecret?: string }): Promise<void>;
  /** Queue every record an incident touched again. Safe to repeat. Resolves how many, or null when there is no such incident. */
  replay(tenantId: TenantId, incidentId: string): Promise<number | null>;
}

/** One simulated customer: both simulators, the fault layer between them and the engine, and the engine itself. */
export interface World {
  tenantId: TenantId;
  stripe: StripeSim;
  hubspot: HubSpotSim;
  faults: FaultLayer;
  engine: SyncEngine;
  golive: GoLive;
  /** One scheduler step: deliver due webhooks through the fault layer to the receiver, then run one job (or, under worker_crash, lose one). Resolves false when there was nothing to do at the current time. */
  step(): Promise<boolean>;
  /** Keep stepping, sweeping and ticking, advancing the clock where needed, until the queue is empty and a sweep finds nothing. */
  settle(): Promise<void>;
  /** End a fault and do what the customer would do to put it right: reconnect, or restore the field. */
  cure(faultId: FaultId): Promise<void>;
}
