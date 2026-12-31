import type { AttemptSink, Clock, HttpRequest, HubSpotClient, HubSpotObject, HubSpotProperty, Transport } from '../core/types.ts';
import { call } from './http.ts';
import type { Api } from './http.ts';

/** HubSpot's name for the time a contact last changed. */
const CHANGED = 'lastmodifieddate';
const changedAt = (o: HubSpotObject | undefined) => Date.parse(o?.properties[CHANGED] ?? '');
/** HubSpot's search is some seconds behind its records, and its clock need not agree with ours. */
const SEARCH_BEHIND_MS = 60_000;

export function createHubSpotClient(opts: {
  transport: Transport;
  token: string | (() => string);
  clock: Clock;
  onAttempt: AttemptSink;
  baseUrl?: string;
}): HubSpotClient {
  // Read on every call, so a refreshed token is picked up without a new client.
  const token = () => (typeof opts.token === 'function' ? opts.token() : opts.token);
  const api: Api = {
    provider: 'hubspot',
    baseUrl: opts.baseUrl ?? 'https://api.hubapi.com',
    transport: opts.transport,
    clock: opts.clock,
    onAttempt: opts.onAttempt,
    secret: token,
  };
  // objectType ("contacts" or "deals") stays in the route: it is not an id and says which flow failed.
  const json = <T>(method: HttpRequest['method'], template: string, body?: unknown, params?: Record<string, string>, properties?: string[]) =>
    call<T>(api, method, template, { params, properties, body: body === undefined ? undefined : JSON.stringify(body) });

  return {
    getTokenInfo: () => json('POST', '/oauth/v2/private-apps/get/access-token-info', { tokenKey: token() }),
    listProperties: async (t) =>
      (
        await call<{ results: HubSpotProperty[] }>(api, 'GET', `/crm/v3/properties/${t}`, {
          // A 200 without a list says nothing about the fields.
          rejects: (d) => !Array.isArray((d as { results?: unknown } | null | undefined)?.results),
        })
      ).results,
    createProperty: (t, p) => json('POST', `/crm/v3/properties/${t}`, { hasUniqueValue: false, ...p }),
    upsert: async (t, idProperty, idValue, properties) => {
      type Result = { results?: (HubSpotObject & { new?: boolean })[] };
      const r = await call<Result>(api, 'POST', `/crm/v3/objects/${t}/batch/upsert`, {
        body: JSON.stringify({ inputs: [{ idProperty, id: idValue, properties }] }),
        properties: [idProperty, ...Object.keys(properties)],
        // A 2xx with no result (HubSpot's 207 partial failure) is not a success.
        rejects: (d) => !(d as Result | undefined)?.results?.[0],
      });
      const o = r.results![0]!;
      return { id: o.id, created: o.new === true, properties: o.properties, updatedAt: o.updatedAt };
    },
    update: (t, id, properties) => json('PATCH', `/crm/v3/objects/${t}/:id`, { properties }, { id }, Object.keys(properties)),
    // ponytail: first 10 matches only, no paging. Enough to find a contact by email; page on `total` if a caller needs all.
    search: async (t, propertyName, value, properties) =>
      (
        await json<{ results: HubSpotObject[] }>('POST', `/crm/v3/objects/${t}/search`, {
          filterGroups: [{ filters: [{ propertyName, operator: 'EQ', value }] }],
          properties,
          limit: 10,
        }, undefined, [propertyName, ...(properties ?? [])])
      ).results,
    async *changedContacts(since, properties) {
      type Page = { results: HubSpotObject[]; paging?: { next?: { after: string } } };
      let next = opts.clock.now().getTime() - SEARCH_BEHIND_MS;
      // A search ends at 10,000 results, so each page is a new search from the time of the last contact before it. Only among
      // contacts that share that one time it goes on by number.
      // ponytail: more than about 9,800 contacts with one time end in HubSpot's 400. Page those by hs_object_id if it happens.
      let from = since.getTime();
      let after = 0;
      let wentBack = false;
      let given = new Set<string>(); // of the contacts changed at `from`
      const isGiven = (o: HubSpotObject | undefined) => changedAt(o) === from && given.has(o!.id);
      for (;;) {
        const { results, paging } = await call<Page>(api, 'POST', '/crm/v3/objects/contacts/search', {
          body: JSON.stringify({
            filterGroups: [{ filters: [{ propertyName: CHANGED, operator: 'GTE', value: String(from) }] }],
            sorts: [{ propertyName: CHANGED, direction: 'ASCENDING' }],
            properties: [CHANGED, ...properties],
            limit: 200,
            after: String(after),
          }),
          properties: [CHANGED, ...properties],
          rejects: (d) => !Array.isArray((d as Partial<Page> | null | undefined)?.results),
        });
        // A page by number begins with the last contact of the one before. If not, some of those before it changed again or were
        // deleted, and others moved up past us: back to the first of this time, once. After that the next question starts here.
        if (after > 0 && !isGiven(results[0])) {
          if (!wentBack) {
            wentBack = true;
            after = 0;
            continue;
          }
          next = Math.min(next, from);
        }
        const more = paging?.next?.after;
        yield { contacts: results.filter((o) => !isGiven(o)), next: more ? null : new Date(next) };
        if (!more) return;
        const last = changedAt(results.at(-1));
        if (last > from) {
          from = last;
          after = 0;
          wentBack = false;
          given = new Set();
        } else after = Number(more) - 1;
        for (const o of results) if (changedAt(o) === from) given.add(o.id);
      }
    },
    get: (t, id, properties, idProperty) =>
      call<HubSpotObject>(api, 'GET', `/crm/v3/objects/${t}/:id`, {
        params: { id },
        properties: idProperty ? [idProperty, ...properties] : properties,
        query: `properties=${properties.map(encodeURIComponent).join(',')}${idProperty ? `&idProperty=${encodeURIComponent(idProperty)}` : ''}`,
      }),
    getMany: async (t, ids, properties, idProperty) =>
      (
        await call<{ results: HubSpotObject[] }>(api, 'POST', `/crm/v3/objects/${t}/batch/read`, {
          body: JSON.stringify({ inputs: ids.map((id) => ({ id })), properties, idProperty }),
          properties: idProperty ? [idProperty, ...properties] : properties,
          rejects: (d) => !Array.isArray((d as { results?: unknown } | null | undefined)?.results),
        })
      ).results,
    getHistory: async (t, ids, properties) =>
      (
        await call<{ results: HubSpotObject[] }>(api, 'POST', `/crm/v3/objects/${t}/batch/read`, {
          body: JSON.stringify({ inputs: ids.map((id) => ({ id })), properties: [], propertiesWithHistory: properties }),
          properties,
          rejects: (d) => !Array.isArray((d as { results?: unknown } | null | undefined)?.results),
        })
      ).results,
    associateDealToContact: async (dealId, contactId) => {
      await json('PUT', '/crm/v4/objects/deals/:dealId/associations/default/contacts/:contactId', undefined, { dealId, contactId });
    },
    detachDealFromContact: async (dealId, contactId) => {
      await json('DELETE', '/crm/v4/objects/deals/:dealId/associations/contacts/:contactId', undefined, { dealId, contactId });
    },
  };
}
