// Simulated HubSpot (lab code). State is in memory; time comes only from the injected clock.
import { createHash, createHmac } from 'node:crypto';
import type {
  Clock,
  HttpRequest,
  HttpResponse,
  HubSpotObject,
  HubSpotObjectType,
  HubSpotProperty,
  HubSpotSim,
  Transport,
} from '../core/types.ts';

const WINDOW_MS = 10_000;
const SEARCH_LAG_MS = 10_000;
const DEFAULT_LIMIT = 100;
const MINUTE_MS = 60_000;
/** Wait before each retry of a webhook delivery. HubSpot documents ten within 24 hours, not when; the times are ours. */
const RETRY_SCHEDULE_MS = [1 / 6, 1, 5, 15, 60, 120, 240, 300, 300, 360].map((minutes) => minutes * MINUTE_MS);
/** The most records in one batch read. */
const READ_CAP = 100;
/** The most changes in one webhook delivery. */
const BATCH = 100;
/** A search gives no more than this many results, however they are paged. */
const SEARCH_CAP = 10_000;
/** HubSpot's name for the time a contact last changed. Deals have another one, which nothing here needs yet. */
const CHANGED = 'lastmodifieddate';
/** What a search returns when the caller names no properties. */
const SEARCH_DEFAULTS: Record<HubSpotObjectType, string[]> = {
  contacts: ['email', 'firstname', 'lastname'],
  deals: ['dealname', 'amount', 'closedate', 'dealstage', 'pipeline'],
};
const DEFAULT_SCOPES = [
  'crm.objects.contacts.read',
  'crm.objects.contacts.write',
  'crm.objects.deals.read',
  'crm.objects.deals.write',
  'crm.schemas.contacts.read',
  'crm.schemas.contacts.write',
  'crm.schemas.deals.read',
  'crm.schemas.deals.write',
];

function prop(
  groupName: string,
  name: string,
  label: string,
  type: HubSpotProperty['type'] = 'string',
  fieldType = 'text',
  hasUniqueValue = false,
): HubSpotProperty {
  return { name, label, type, fieldType, groupName, hasUniqueValue };
}

function choice(name: string, label: string, options: string[]): HubSpotProperty {
  return {
    ...prop('dealinformation', name, label, 'enumeration', name === 'dealstage' ? 'radio' : 'select'),
    options: options.map((value) => ({ value, label: value })),
  };
}

function validDate(value: string): boolean {
  if (/^-?\d+$/.test(value)) return Number.isFinite(new Date(Number(value)).getTime());
  if (!/^\d{4}-\d\d-\d\d(?:T\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d))?$/.test(value)) return false;
  // Date.parse normalizes February 30 to March. Check the calendar day separately from the time zone.
  const day = value.slice(0, 10);
  return Number.isFinite(Date.parse(value)) && new Date(day).toISOString().startsWith(day);
}

function accepts(p: HubSpotProperty, value: string): boolean {
  switch (p.type) {
    case 'number': return /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(value) && Number.isFinite(Number(value));
    case 'date':
    case 'datetime': return validDate(value);
    case 'enumeration': return p.options?.some((o) => o.value === value) ?? false;
    default: return true;
  }
}

/** changeSource: who made a change. All an app learns about it is that some app's API call did it, not whose. */
type Source = 'INTEGRATION' | 'CRM_UI';

interface Delivery {
  id: string;
  events: object[];
  dueAt: number; // ms
  failures: number;
  /** Handed out by dueDeliveries and not yet reported. Not handed out again until it is. */
  inFlight: boolean;
}

// Request bodies come from outside, so they are read defensively.
type Json = any;
const arr = (x: unknown): Json[] => (Array.isArray(x) ? x : []);
const values = (x: unknown): Record<string, string | null> =>
  Object.fromEntries(
    Object.entries(x && typeof x === 'object' ? x : {}).map(([k, v]) => [k, v == null ? null : String(v)]),
  );

export function createHubSpotSim(opts: { clock: Clock; seed: number }): HubSpotSim {
  const { clock, seed } = opts;
  const hubId = 10_000 + (Math.abs(Math.trunc(seed)) % 90_000);
  const tokens = new Map<string, { scopes: string[]; revoked: boolean; calls: number[] }>();
  const props: Record<HubSpotObjectType, HubSpotProperty[]> = {
    contacts: [
      prop('contactinformation', 'email', 'Email', 'string', 'text', true),
      prop('contactinformation', 'firstname', 'First Name'),
      prop('contactinformation', 'lastname', 'Last Name'),
      prop('contactinformation', 'phone', 'Phone Number', 'string', 'phonenumber'),
      prop('contactinformation', 'city', 'City'),
      prop('contactinformation', 'country', 'Country/Region'),
    ],
    deals: [
      prop('dealinformation', 'dealname', 'Deal Name'),
      prop('dealinformation', 'amount', 'Amount', 'number', 'number'),
      choice('dealstage', 'Deal Stage', ['appointmentscheduled', 'qualifiedtobuy', 'presentationscheduled',
        'decisionmakerboughtin', 'contractsent', 'closedwon', 'closedlost']),
      choice('pipeline', 'Pipeline', ['default']),
      prop('dealinformation', 'closedate', 'Close Date', 'datetime', 'date'),
      choice('deal_currency_code', 'Currency', ['EUR', 'USD', 'GBP', 'JPY', 'KWD']),
    ],
  };
  const objects: Record<HubSpotObjectType, Map<string, HubSpotObject>> = { contacts: new Map(), deals: new Map() };
  /** The removed properties, with the value that each record had, by the record's id. */
  const archived: Record<HubSpotObjectType, Map<string, { property: HubSpotProperty; values: Map<string, string | null> }>> = {
    contacts: new Map(), deals: new Map(),
  };
  /** What each record has had in a property, newest first. By the property itself: one made anew has a history of its own. */
  const histories = new WeakMap<HubSpotProperty, Map<string, { value: string; timestamp: string; sourceType: Source }[]>>();
  const associations: { dealId: string; contactId: string }[] = [];
  let lastChange = 0;
  let nextId = 101;
  let limit = DEFAULT_LIMIT;
  let serial = 0;
  const clientSecret = `client-secret-sim-${seed}`;
  let webhookUrl: string | null = null;
  /** Changes not yet put in a delivery, oldest first. */
  const unsent: object[] = [];
  const deliveries: Delivery[] = [];
  let deliverySeq = 0;
  let eventSeq = 0;
  /** What the listener is subscribed to; the place in the list is the subscription's id. */
  const subscriptions: string[] = [];

  /** The time of a change. No two have the same one, as in a real account, also when the lab's clock stands still. */
  const changedAt = () => new Date((lastChange = Math.max(clock.now().getTime(), lastChange + 1))).toISOString();
  /** When each record last changed by the lab's own clock, which the search is a fixed time behind. */
  const storedAt = new WeakMap<HubSpotObject, number>();

  const json = (status: number, body: unknown, headers: Record<string, string> = {}): HttpResponse => ({
    status,
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  const error = (status: number, category: string, message: string, extra: Record<string, unknown> = {}) =>
    json(status, { status: 'error', message, correlationId: `sim-${seed}-${++serial}`, category, ...extra });
  const invalid = (message: string) => error(400, 'VALIDATION_ERROR', message);
  /** The real service stores contact emails lower-cased, so uniqueness ignores case. */
  const lowerEmail = (type: HubSpotObjectType, vals: Record<string, string | null>): Record<string, string | null> =>
    type === 'contacts' && typeof vals.email === 'string' ? { ...vals, email: vals.email.toLowerCase() } : vals;

  /** The answer to a call that names properties we do not have, or null. */
  function unknownProperty(type: HubSpotObjectType, names: string[]) {
    const missing = names.filter((name) => !props[type].some((p) => p.name === name));
    if (!missing.length) return null;
    const list = missing.map((name) => ({
      isValid: false,
      message: `Property "${name}" does not exist`,
      error: 'PROPERTY_DOESNT_EXIST',
      name,
    }));
    return invalid(`Property values were not valid: ${JSON.stringify(list)}`);
  }

  function invalidValues(type: HubSpotObjectType, vals: Record<string, string | null>) {
    const unknown = unknownProperty(type, Object.keys(vals));
    if (unknown) return unknown;
    for (const p of props[type]) {
      const v = vals[p.name];
      if (!v) continue; // clearing a value
      if (!accepts(p, v)) return invalid(`Invalid value for ${p.type} property "${p.name}"`);
    }
    return null;
  }

  function conflict(type: HubSpotObjectType, self: HubSpotObject | null, vals: Record<string, string | null>) {
    for (const p of props[type]) {
      const v = vals[p.name];
      if (!p.hasUniqueValue || !v) continue;
      for (const o of objects[type].values()) {
        if (o !== self && o.properties[p.name] === v) {
          const noun = type === 'contacts' ? 'Contact' : 'Deal';
          return error(409, 'CONFLICT', `${noun} already exists. Existing ID: ${o.id}`);
        }
      }
    }
    return null;
  }

  function only(type: HubSpotObjectType, o: HubSpotObject, names: string[], defaults: string[] = []) {
    const all = type === 'contacts' ? { ...o.properties, [CHANGED]: o.updatedAt } : o.properties;
    const asked = names.filter((name) => Object.hasOwn(all, name) || props[type].some((p) => p.name === name));
    return Object.fromEntries([...defaults.filter((name) => Object.hasOwn(all, name)), ...asked].map((name) => [name, all[name] ?? null]));
  }

  /** Single and batch reads use the current record, even while search is behind. */
  function lookup(type: HubSpotObjectType, by: string | null | undefined) {
    if (!by) return (id: string) => objects[type].get(id);
    const unknown = unknownProperty(type, [by]);
    if (unknown) return unknown;
    if (!props[type].some((p) => p.name === by && p.hasUniqueValue)) return invalid(`Property "${by}" cannot be used as idProperty`);
    return (id: string) => [...objects[type].values()].find((o) => o.properties[by] === id);
  }

  function emit(
    kind: 'creation' | 'propertyChange' | 'merge' | 'deletion',
    id: string,
    source: Source,
    extra: { propertyName?: string; [k: string]: unknown } = {},
  ) {
    if (!webhookUrl) return;
    const subscription = `${kind} ${extra.propertyName ?? ''}`;
    if (!subscriptions.includes(subscription)) subscriptions.push(subscription);
    unsent.push({
      eventId: ++eventSeq,
      subscriptionId: subscriptions.indexOf(subscription) + 1,
      portalId: hubId,
      appId: 1,
      occurredAt: clock.now().getTime(),
      subscriptionType: `contact.${kind}`,
      objectId: Number(id),
      changeSource: source,
      ...extra,
    });
  }

  function save(type: HubSpotObjectType, self: HubSpotObject | null, vals: Record<string, string | null>, source: Source) {
    const now = changedAt();
    const o = self ?? { id: String(nextId++), properties: {}, createdAt: now, updatedAt: now, archived: false };
    const changed = Object.entries(vals).filter(([name, v]) => (v ?? '') !== (o.properties[name] ?? ''));
    Object.assign(o.properties, vals);
    o.updatedAt = now;
    storedAt.set(o, clock.now().getTime());
    objects[type].set(o.id, o);
    for (const [name, v] of changed) {
      const p = props[type].find((x) => x.name === name)!;
      if (!histories.has(p)) histories.set(p, new Map());
      const history = histories.get(p)!;
      history.set(o.id, [{ value: v ?? '', timestamp: now, sourceType: source }, ...(history.get(o.id) ?? [])]);
    }
    if (type === 'contacts') {
      if (!self) emit('creation', o.id, source);
      for (const [name, v] of changed) emit('propertyChange', o.id, source, { propertyName: name, propertyValue: v ?? '' });
    }
    return o;
  }

  /** Signed as sent now: v3 over the method, the decoded address, the body and the time; v1 over the body alone. */
  function signed(url: string, events: object[], attemptNumber: number): HttpRequest {
    const body = JSON.stringify(events.map((e) => ({ ...e, attemptNumber })));
    const at = String(clock.now().getTime());
    const decoded = url.replace(/%(3A|2F|3F|40|21|24|27|28|29|2A|2C|3B)/gi, decodeURIComponent);
    return {
      method: 'POST',
      url,
      headers: {
        'content-type': 'application/json',
        'x-hubspot-request-timestamp': at,
        'x-hubspot-signature-v3': createHmac('sha256', clientSecret).update(`POST${decoded}${body}${at}`).digest('base64'),
        'x-hubspot-signature-version': 'v1',
        'x-hubspot-signature': createHash('sha256').update(clientSecret + body).digest('hex'),
      },
      body,
    };
  }

  function route(key: string, body: Json, token: { scopes: string[] }, query: URLSearchParams): HttpResponse {
    let m: RegExpExecArray | null;

    if (key === 'POST /oauth/v2/private-apps/get/access-token-info') {
      return json(200, { userId: 1, hubId, appId: 1, scopes: token.scopes });
    }

    const crm = /^(\w+) \/crm\/v[34]\/(properties|objects)\/(contacts|deals)(\/.*)?$/.exec(key);
    if (crm) {
      const [, method, resource, type, path] = crm;
      const read = method === 'GET' || (method === 'POST' && (path === '/search' || path === '/batch/read'));
      const scopes = [`crm.${resource === 'properties' ? 'schemas' : 'objects'}.${type}.${read ? 'read' : 'write'}`];
      if (path?.includes('/associations/')) scopes.push('crm.objects.contacts.write');
      const missing = scopes.filter((s) => !token.scopes.includes(s));
      if (missing.length) return error(403, 'MISSING_SCOPES', `Missing scopes: ${missing.join(', ')}`);
    }

    if ((m = /^(GET|POST) \/crm\/v3\/properties\/(contacts|deals)$/.exec(key))) {
      const list = props[m[2] as HubSpotObjectType];
      if (m[1] === 'GET') return json(200, { results: list });
      if (typeof body?.name !== 'string' || !body.name) return invalid('Property name is required');
      if (list.some((p) => p.name === body.name)) {
        return error(409, 'CONFLICT', `Property named '${body.name}' already exists.`);
      }
      const created: HubSpotProperty = {
        name: body.name,
        label: String(body.label ?? body.name),
        type: body.type ?? 'string',
        fieldType: String(body.fieldType ?? 'text'),
        groupName: String(body.groupName ?? ''),
        hasUniqueValue: body.hasUniqueValue === true,
        ...(body.type === 'enumeration' ? { options: arr(body.options).filter((o) => typeof o?.value === 'string') } : {}),
        createdAt: changedAt(),
      };
      list.push(created);
      archived[m[2] as HubSpotObjectType].delete(created.name); // a new property: the old one's values are not its own
      return json(201, created);
    }

    if ((m = /^POST \/crm\/v3\/objects\/(contacts|deals)\/batch\/upsert$/.exec(key))) {
      const type = m[1] as HubSpotObjectType;
      const inputs = arr(body?.inputs);
      if (!inputs.length) return invalid('inputs must be a non-empty array');
      const checked: { idProperty: string; vals: Record<string, string | null> }[] = [];
      for (const input of inputs) {
        const idProperty: unknown = input?.idProperty;
        const id: unknown = input?.id;
        if (typeof idProperty !== 'string' || typeof id !== 'string' || !id) {
          return invalid('Each input needs idProperty and id');
        }
        const p = props[type].find((x) => x.name === idProperty);
        if (p && !p.hasUniqueValue) {
          return invalid(`Property "${idProperty}" cannot be used as idProperty: its values are not unique`);
        }
        const vals = lowerEmail(type, { ...values(input.properties), [idProperty]: id });
        const refused = invalidValues(type, vals);
        if (refused) return refused;
        checked.push({ idProperty, vals });
      }
      // ponytail: uniqueness conflicts can still leave earlier inputs written. The product upserts one at a time.
      const results: (HubSpotObject & { new: boolean })[] = [];
      for (const { idProperty, vals } of checked) {
        const existing = [...objects[type].values()].find((o) => o.properties[idProperty] === vals[idProperty]) ?? null;
        const refused = conflict(type, existing, vals);
        if (refused) return refused;
        results.push({ ...structuredClone(save(type, existing, vals, 'INTEGRATION')), new: !existing });
      }
      return json(200, { status: 'COMPLETE', results });
    }

    if ((m = /^POST \/crm\/v3\/objects\/(contacts|deals)\/search$/.exec(key))) {
      const groups = arr(body?.filterGroups).map((g) => arr(g?.filters));
      const type = m[1] as HubSpotObjectType;
      // ponytail: EQ on any field, GTE and oldest first on a contact's last change. Add others when a caller needs one.
      const byTime = (f: Json) => type === 'contacts' && f?.propertyName === CHANGED;
      if (groups.flat().some((f) => f?.operator !== (byTime(f) ? 'GTE' : 'EQ'))) {
        return invalid(`Only EQ is supported, and only GTE on the ${CHANGED} of contacts`);
      }
      if (groups.flat().some((f) => byTime(f) && !/^\d+$/.test(String(f.value)))) {
        return invalid(`${CHANGED} is compared with a time in milliseconds`);
      }
      const sorts = arr(body?.sorts);
      if (sorts.length > 1 || sorts.some((s) => !byTime(s) || s.direction !== 'ASCENDING')) {
        return invalid(`Only one sort is supported: ${CHANGED} of contacts, ASCENDING`);
      }
      const size = Number(body?.limit ?? 10);
      const after = Number(body?.after ?? 0);
      if (!Number.isInteger(size) || size < 1 || size > 200) return invalid('limit must be from 1 to 200');
      if (!Number.isInteger(after) || after < 0 || after + size > SEARCH_CAP) {
        return invalid(`after must be a whole number, and paging stops at ${SEARCH_CAP} results`);
      }
      const matches = (o: HubSpotObject, f: Json) =>
        byTime(f) ? Date.parse(o.updatedAt) >= Number(f.value) : o.properties[f.propertyName] === String(f.value);
      const visibleThrough = clock.now().getTime() - SEARCH_LAG_MS;
      const found = [...objects[type].values()].filter((o) =>
        (!groups.length || groups.some((fs) => fs.every((f) => matches(o, f)))) && storedAt.get(o)! <= visibleThrough);
      if (sorts.length) found.sort((a, b) => Date.parse(a.updatedAt) - Date.parse(b.updatedAt));
      const names = arr(body?.properties).map(String);
      const results = found.slice(after, after + size).map((o) => ({ ...o, properties: only(type, o, names, SEARCH_DEFAULTS[type]) }));
      const paging = after + size < found.length ? { paging: { next: { after: String(after + size) } } } : {};
      return json(200, { total: found.length, results, ...paging });
    }

    if ((m = /^POST \/crm\/v3\/objects\/(contacts|deals)\/batch\/read$/.exec(key))) {
      const type = m[1] as HubSpotObjectType;
      const ids = arr(body?.inputs).map((input) => String(input?.id));
      if (!ids.length || ids.length > READ_CAP) return invalid(`inputs must hold from 1 to ${READ_CAP} records`);
      const find = lookup(type, body?.idProperty);
      if (typeof find !== 'function') return find;
      const missing: string[] = [];
      const results: HubSpotObject[] = [];
      const past = props[type].filter((p) => arr(body?.propertiesWithHistory).includes(p.name));
      const history = (o: HubSpotObject) => Object.fromEntries(past.map((p) => [p.name, histories.get(p)?.get(o.id) ?? []]));
      const names = arr(body?.properties).map(String);
      for (const id of ids) {
        const o = find(id);
        if (o) results.push({ ...o, properties: only(type, o, names), ...(past.length ? { propertiesWithHistory: history(o) } : {}) });
        else missing.push(id);
      }
      if (!missing.length) return json(200, { status: 'COMPLETE', results });
      const notFound = { status: 'error', category: 'OBJECT_NOT_FOUND', message: 'Could not get some objects', context: { ids: missing } };
      return json(207, { status: 'COMPLETE', results, numErrors: 1, errors: [notFound] });
    }

    if ((m = /^GET \/crm\/v3\/objects\/(contacts|deals)\/([^/]+)$/.exec(key))) {
      const type = m[1] as HubSpotObjectType;
      const find = lookup(type, query.get('idProperty'));
      if (typeof find !== 'function') return find;
      const o = find(decodeURIComponent(m[2]!));
      if (!o) return error(404, 'OBJECT_NOT_FOUND', `Object not found. objectId: ${m[2]}`);
      // Only the properties asked for come back, as in the real service.
      return json(200, { ...o, properties: only(type, o, (query.get('properties') ?? '').split(',')) });
    }

    if ((m = /^PATCH \/crm\/v3\/objects\/(contacts|deals)\/([^/]+)$/.exec(key))) {
      const type = m[1] as HubSpotObjectType;
      const o = objects[type].get(m[2]!);
      if (!o) return error(404, 'OBJECT_NOT_FOUND', `Object not found. objectId: ${m[2]}`);
      const vals = lowerEmail(type, values(body?.properties));
      return invalidValues(type, vals) ?? conflict(type, o, vals) ?? json(200, save(type, o, vals, 'INTEGRATION'));
    }

    if ((m = /^PUT \/crm\/v4\/objects\/deals\/([^/]+)\/associations\/default\/contacts\/([^/]+)$/.exec(key))) {
      const dealId = m[1]!;
      const contactId = m[2]!;
      if (!objects.deals.has(dealId) || !objects.contacts.has(contactId)) {
        return error(404, 'OBJECT_NOT_FOUND', 'Deal or contact not found');
      }
      if (!associations.some((a) => a.dealId === dealId && a.contactId === contactId)) {
        associations.push({ dealId, contactId });
      }
      return json(200, {});
    }

    if ((m = /^DELETE \/crm\/v4\/objects\/deals\/([^/]+)\/associations\/contacts\/([^/]+)$/.exec(key))) {
      const i = associations.findIndex((a) => a.dealId === m![1] && a.contactId === m![2]);
      if (i >= 0) associations.splice(i, 1);
      return { status: 204, headers: {}, body: '' };
    }

    return error(404, 'NOT_FOUND', `No route for ${key}`);
  }

  const handle: Transport = async (req) => {
    const url = new URL(req.url);
    const key = `${req.method} ${url.pathname}`;
    let body: Json = {};
    let badJson = false;
    try {
      if (req.body) body = JSON.parse(req.body);
    } catch {
      badJson = true;
    }

    // The token-info call names the token in its body; every other call carries it as a Bearer header.
    const bearer = /^Bearer (.+)$/.exec(req.headers['authorization'] ?? '')?.[1];
    const named = key.endsWith('/access-token-info') && typeof body?.tokenKey === 'string' ? body.tokenKey : bearer;
    const token = tokens.get(named ?? '');
    if (!token) {
      return error(401, 'INVALID_AUTHENTICATION', 'Authentication credentials not found.');
    }
    if (token.revoked) {
      return error(401, 'EXPIRED_AUTHENTICATION', 'The OAuth token used to make this call expired.');
    }

    const now = clock.now().getTime();
    token.calls = token.calls.filter((at) => at > now - WINDOW_MS);
    const rateHeaders = (remaining: number) => ({
      'x-hubspot-ratelimit-max': String(limit),
      'x-hubspot-ratelimit-remaining': String(remaining),
      'x-hubspot-ratelimit-interval-milliseconds': String(WINDOW_MS),
    });
    if (token.calls.length >= limit) {
      const refused = error(429, 'RATE_LIMITS', 'You have reached your ten_secondly_rolling limit.', {
        policyName: 'TEN_SECONDLY_ROLLING',
      });
      return { ...refused, headers: { ...refused.headers, ...rateHeaders(0) } };
    }
    token.calls.push(now);

    const res = badJson ? invalid('Invalid input JSON') : route(key, body, token, url.searchParams);
    return { ...res, headers: { ...res.headers, ...rateHeaders(limit - token.calls.length) } };
  };

  /** The rest is what people do in the CRM itself. */
  function liveContact(id: string): HubSpotObject {
    const o = objects.contacts.get(id);
    if (!o) throw new Error(`No such contact: ${id}`);
    return o;
  }
  function saveByHand(self: HubSpotObject | null, properties: Record<string, string>): HubSpotObject {
    const vals = lowerEmail('contacts', properties);
    const refused = invalidValues('contacts', vals) ?? conflict('contacts', self, vals);
    if (refused) throw new Error(JSON.parse(refused.body).message);
    return structuredClone(save('contacts', self, vals, 'CRM_UI'));
  }

  return {
    handle,
    admin: {
      issueToken(scopes = DEFAULT_SCOPES) {
        const token = `pat-sim-${seed}-${tokens.size + 1}`;
        tokens.set(token, { scopes: [...scopes], revoked: false, calls: [] });
        return token;
      },
      revokeToken(token) {
        const t = tokens.get(token);
        if (t) t.revoked = true;
      },
      archiveProperty(objectType, name) {
        const property = props[objectType].find((p) => p.name === name);
        if (!property) return;
        const values = new Map<string, string | null>();
        for (const o of objects[objectType].values()) {
          if (!(name in o.properties)) continue;
          values.set(o.id, o.properties[name] ?? null);
          delete o.properties[name];
        }
        archived[objectType].set(name, { property, values });
        props[objectType] = props[objectType].filter((p) => p !== property);
      },
      restoreProperty(objectType, name) {
        const old = archived[objectType].get(name);
        if (!old || props[objectType].some((p) => p.name === name)) return;
        archived[objectType].delete(name);
        props[objectType].push(old.property);
        for (const [id, value] of old.values) {
          const o = objects[objectType].get(id);
          if (o) o.properties[name] = value;
        }
      },
      renameProperty(objectType, from, to) {
        const p = props[objectType].find((x) => x.name === from);
        if (!p) return;
        p.name = to;
        for (const o of objects[objectType].values()) {
          if (from in o.properties) {
            o.properties[to] = o.properties[from] ?? null;
            delete o.properties[from];
          }
        }
      },
      setRateLimit(maxPer10s) {
        limit = maxPer10s ?? DEFAULT_LIMIT;
      },
      createContact: (properties) => saveByHand(null, properties),
      updateContact: (id, properties) => saveByHand(liveContact(id), properties),
      deleteContact(id) {
        liveContact(id);
        objects.contacts.delete(id);
        for (let i = associations.length - 1; i >= 0; i--) if (associations[i]!.contactId === id) associations.splice(i, 1);
        emit('deletion', id, 'CRM_UI');
      },
      mergeContacts(keep, drop) {
        if (keep === drop) throw new Error(`Contact ${keep} cannot be merged with itself`);
        const kept = liveContact(keep);
        liveContact(drop);
        objects.contacts.delete(drop);
        for (const a of associations) if (a.contactId === drop) a.contactId = keep;
        kept.updatedAt = changedAt();
        storedAt.set(kept, clock.now().getTime());
        emit('merge', keep, 'CRM_UI', { primaryObjectId: Number(keep), mergedObjectIds: [Number(drop)], numberOfPropertiesMoved: 0 });
      },
      registerWebhook(url) {
        webhookUrl = url;
        return { clientSecret };
      },
      dueDeliveries() {
        const url = webhookUrl;
        if (!url) return [];
        const now = clock.now().getTime();
        while (unsent.length) {
          deliveries.push({ id: `hsd_${++deliverySeq}`, events: unsent.splice(0, BATCH), dueAt: now, failures: 0, inFlight: false });
        }
        return deliveries
          .filter((d) => !d.inFlight && d.dueAt <= now)
          .map((d) => {
            d.inFlight = true;
            return { deliveryId: d.id, request: signed(url, d.events, d.failures) };
          });
      },
      reportDelivery(deliveryId, result) {
        const index = deliveries.findIndex((d) => d.id === deliveryId && d.inFlight);
        const delivery = deliveries[index];
        if (!delivery) return; // already settled, or never handed out
        const delivered = typeof result === 'number' && result >= 200 && result < 300;
        const wait = RETRY_SCHEDULE_MS[delivery.failures];
        if (delivered || wait === undefined) {
          deliveries.splice(index, 1); // done, or given up
          return;
        }
        delivery.failures++;
        delivery.inFlight = false;
        delivery.dueAt = clock.now().getTime() + wait;
      },
      snapshot() {
        return structuredClone({
          contacts: [...objects.contacts.values()],
          deals: [...objects.deals.values()],
          associations,
          properties: props,
        });
      },
    },
  };
}
