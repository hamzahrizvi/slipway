import type { AttemptSink, Clock, HttpRequest, HubSpotClient, HubSpotObject, HubSpotProperty, Transport } from '../core/types.ts';
import { call } from './http.ts';
import type { Api } from './http.ts';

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
