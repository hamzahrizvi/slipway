import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import type { HttpRequest, HubSpotChange } from '../core/types.ts';

type Refused = { ok: false; reason: 'bad_signature' | 'stale_timestamp' | 'malformed' };
export type SignatureResult = { ok: true } | Refused;

function same(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/** Checks a `stripe-signature` header: `t=<unix seconds>,v1=<hex HMAC-SHA256 of "t.body">`, possibly several v1. */
export function verifyStripeSignature(
  rawBody: string,
  header: string | undefined,
  secret: string,
  now: Date,
  toleranceSec = 300,
): SignatureResult {
  // Anyone can compute an HMAC with an empty key, so no secret means no valid signature.
  if (!secret) return { ok: false, reason: 'bad_signature' };
  let t: string | undefined;
  const v1: string[] = [];
  for (const part of (header ?? '').split(',')) {
    const i = part.indexOf('=');
    const key = part.slice(0, i).trim();
    const value = part.slice(i + 1).trim();
    if (key === 't') t = value;
    else if (key === 'v1') v1.push(value);
  }
  if (!t || !/^\d+$/.test(t) || v1.length === 0) return { ok: false, reason: 'malformed' };

  const expected = createHmac('sha256', secret).update(`${t}.${rawBody}`).digest('hex');
  const matches = v1.some((sig) => same(sig, expected));
  // Signature before age: the timestamp means nothing until the signature over it holds.
  if (!matches) return { ok: false, reason: 'bad_signature' };
  if (Math.abs(now.getTime() / 1000 - Number(t)) > toleranceSec) return { ok: false, reason: 'stale_timestamp' };
  return { ok: true };
}

/** The characters HubSpot decodes in an address before it signs it. The others stay encoded. */
const DECODED = /%(3A|2F|3F|40|21|24|27|28|29|2A|2C|3B)/gi;

/**
 * Checks a webhook of HubSpot's. `x-hubspot-signature-v3` is the base64 HMAC-SHA256 of method, address, body and
 * `x-hubspot-request-timestamp` (ms). `req.url` is the address as HubSpot has it: the public one, not one behind a proxy.
 * Without that header the older `x-hubspot-signature` counts: the hex SHA-256 of secret and body, so the time is not checked.
 */
export function verifyHubSpotSignature(
  req: HttpRequest,
  secret: string,
  now: Date,
): { ok: true; timeChecked: boolean } | Refused {
  if (!secret) return { ok: false, reason: 'bad_signature' };
  const body = req.body ?? '';
  const v3 = req.headers['x-hubspot-signature-v3'];
  if (v3 === undefined) {
    const v1 = req.headers['x-hubspot-signature'] ?? '';
    if (!/^[0-9a-f]{64}$/.test(v1)) return { ok: false, reason: 'malformed' };
    if (!same(v1, createHash('sha256').update(secret + body).digest('hex'))) return { ok: false, reason: 'bad_signature' };
    return { ok: true, timeChecked: false };
  }
  const t = req.headers['x-hubspot-request-timestamp'] ?? '';
  if (!/^\d+$/.test(t) || !/^[A-Za-z0-9+/]{43}=$/.test(v3)) return { ok: false, reason: 'malformed' };
  const signed = `${req.method}${req.url.replace(DECODED, decodeURIComponent)}${body}${t}`;
  if (!same(v3, createHmac('sha256', secret).update(signed).digest('base64'))) return { ok: false, reason: 'bad_signature' };
  if (Math.abs(now.getTime() - Number(t)) > 5 * 60_000) return { ok: false, reason: 'stale_timestamp' };
  return { ok: true, timeChecked: true };
}

const isId = (x: unknown) => /^\d+$/.test(String(x));

/** The changes in the body of a checked webhook. A kind that we do not know is left out. */
export function readHubSpotChanges(rawBody: string): { ok: true; changes: HubSpotChange[] } | { ok: false; reason: 'malformed' } {
  const malformed = { ok: false, reason: 'malformed' } as const;
  let events: any;
  try {
    events = JSON.parse(rawBody);
  } catch {
    return malformed;
  }
  if (!Array.isArray(events)) return malformed;
  const changes: HubSpotChange[] = [];
  for (const e of events) {
    // The guide's table calls it subscriptionType, its example eventType.
    const type = e?.subscriptionType ?? e?.eventType;
    if (typeof type !== 'string') return malformed;
    if (!['contact.creation', 'contact.propertyChange', 'contact.merge', 'contact.deletion'].includes(type)) continue;

    // Until March 2027 a merge can make a new contact, and then the one it was merged into is gone too.
    const merge = type === 'contact.merge';
    const id = merge ? (e.newObjectId ?? e.primaryObjectId) : e.objectId;
    const at = new Date(typeof e.occurredAt === 'number' ? e.occurredAt : NaN);
    if (!isId(id) || Number.isNaN(at.getTime())) return malformed;
    const by = e.changeSource === 'INTEGRATION' ? 'app' : e.changeSource === 'CRM_UI' ? 'person' : 'unknown';
    const common = { contactId: String(id), at, by } as const;

    if (merge) {
      if (!Array.isArray(e.mergedObjectIds)) return malformed;
      const gone = [e.primaryObjectId, ...e.mergedObjectIds];
      if (!gone.every(isId)) return malformed;
      changes.push({ ...common, kind: 'merged', goneIds: gone.map(String).filter((x) => x !== common.contactId) });
    } else if (type === 'contact.propertyChange') {
      if (typeof e.propertyName !== 'string') return malformed;
      changes.push({ ...common, kind: 'edited', field: e.propertyName });
    } else changes.push({ ...common, kind: type === 'contact.creation' ? 'created' : 'deleted' });
  }
  return { ok: true, changes };
}
