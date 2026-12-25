// Simulated HubSpot (lab code). State is in memory; time comes only from the injected clock.
import type {
  Clock,
  HttpResponse,
  HubSpotObject,
  HubSpotObjectType,
  HubSpotProperty,
  HubSpotSim,
  Transport,
} from '../core/types.ts';

const WINDOW_MS = 10_000;
const DEFAULT_LIMIT = 100;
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
      prop('dealinformation', 'dealstage', 'Deal Stage', 'enumeration', 'radio'),
      prop('dealinformation', 'pipeline', 'Pipeline', 'enumeration', 'select'),
      prop('dealinformation', 'closedate', 'Close Date', 'datetime', 'date'),
      prop('dealinformation', 'deal_currency_code', 'Currency', 'enumeration', 'select'),
    ],
  };
  const objects: Record<HubSpotObjectType, Map<string, HubSpotObject>> = { contacts: new Map(), deals: new Map() };
  const associations: { dealId: string; contactId: string }[] = [];
  let nextId = 101;
  let limit = DEFAULT_LIMIT;
  let serial = 0;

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

  /** Why this write must be refused, or null. Nothing is changed here, so a refused write leaves no trace. */
  function refusal(type: HubSpotObjectType, self: HubSpotObject | null, vals: Record<string, string | null>) {
    const missing = Object.keys(vals).filter((name) => !props[type].some((p) => p.name === name));
    if (missing.length) {
      const list = missing.map((name) => ({
        isValid: false,
        message: `Property "${name}" does not exist`,
        error: 'PROPERTY_DOESNT_EXIST',
        name,
      }));
      return invalid(`Property values were not valid: ${JSON.stringify(list)}`);
    }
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

  const only = (o: HubSpotObject, names: string[]) =>
    Object.fromEntries(names.filter((name) => name in o.properties).map((name) => [name, o.properties[name]]));

  function save(type: HubSpotObjectType, self: HubSpotObject | null, vals: Record<string, string | null>) {
    const now = clock.now().toISOString();
    const o = self ?? { id: String(nextId++), properties: {}, createdAt: now, updatedAt: now, archived: false };
    Object.assign(o.properties, vals);
    o.updatedAt = now;
    objects[type].set(o.id, o);
    return o;
  }

  function route(key: string, body: Json, token: { scopes: string[] }, query: URLSearchParams): HttpResponse {
    let m: RegExpExecArray | null;

    if (key === 'POST /oauth/v2/private-apps/get/access-token-info') {
      return json(200, { userId: 1, hubId, appId: 1, scopes: token.scopes });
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
      };
      list.push(created);
      return json(201, created);
    }

    if ((m = /^POST \/crm\/v3\/objects\/(contacts|deals)\/batch\/upsert$/.exec(key))) {
      const type = m[1] as HubSpotObjectType;
      const inputs = arr(body?.inputs);
      if (!inputs.length) return invalid('inputs must be a non-empty array');
      const results: (HubSpotObject & { new: boolean })[] = [];
      // ponytail: not atomic across inputs. A refused input returns its error and earlier inputs in the
      // same call stay written. The product sends one input per call; make it all-or-nothing if that changes.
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
        const existing = [...objects[type].values()].find((o) => o.properties[idProperty] === vals[idProperty]) ?? null;
        const refused = refusal(type, existing, vals); // also covers an idProperty that no longer exists
        if (refused) return refused;
        results.push({ ...structuredClone(save(type, existing, vals)), new: !existing });
      }
      return json(200, { status: 'COMPLETE', results });
    }

    if ((m = /^POST \/crm\/v3\/objects\/(contacts|deals)\/search$/.exec(key))) {
      const groups = arr(body?.filterGroups).map((g) => arr(g?.filters));
      // ponytail: EQ is the only operator, and there is no paging. Add operators when a caller needs one.
      if (groups.flat().some((f) => f?.operator !== 'EQ')) return invalid('Only the EQ operator is supported');
      const type = m[1] as HubSpotObjectType;
      const found = [...objects[type].values()].filter(
        (o) =>
          !groups.length || groups.some((fs) => fs.every((f) => o.properties[f.propertyName] === String(f.value))),
      );
      const names = [...SEARCH_DEFAULTS[type], ...arr(body?.properties).map(String)];
      const results = found.slice(0, Number(body?.limit ?? 10)).map((o) => ({ ...o, properties: only(o, names) }));
      return json(200, { total: found.length, results });
    }

    if ((m = /^GET \/crm\/v3\/objects\/(contacts|deals)\/([^/]+)$/.exec(key))) {
      const o = objects[m[1] as HubSpotObjectType].get(m[2]!);
      if (!o) return error(404, 'OBJECT_NOT_FOUND', `Object not found. objectId: ${m[2]}`);
      // Only the properties asked for come back, as in the real service.
      return json(200, { ...o, properties: only(o, (query.get('properties') ?? '').split(',')) });
    }

    if ((m = /^PATCH \/crm\/v3\/objects\/(contacts|deals)\/([^/]+)$/.exec(key))) {
      const type = m[1] as HubSpotObjectType;
      const o = objects[type].get(m[2]!);
      if (!o) return error(404, 'OBJECT_NOT_FOUND', `Object not found. objectId: ${m[2]}`);
      const vals = lowerEmail(type, values(body?.properties));
      return refusal(type, o, vals) ?? json(200, save(type, o, vals));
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
        props[objectType] = props[objectType].filter((p) => p.name !== name);
        for (const o of objects[objectType].values()) delete o.properties[name];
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
      createContact(properties) {
        const refused = refusal('contacts', null, lowerEmail('contacts', properties));
        if (refused) throw new Error(JSON.parse(refused.body).message);
        return structuredClone(save('contacts', null, lowerEmail('contacts', properties)));
      },
      mergeContacts(keep, drop) {
        objects.contacts.delete(drop);
        for (const a of associations) if (a.contactId === drop) a.contactId = keep;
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
