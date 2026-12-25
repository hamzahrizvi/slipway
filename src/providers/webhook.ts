import { createHmac, timingSafeEqual } from 'node:crypto';

export type SignatureResult = { ok: true } | { ok: false; reason: 'bad_signature' | 'stale_timestamp' | 'malformed' };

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

  const expected = Buffer.from(createHmac('sha256', secret).update(`${t}.${rawBody}`).digest('hex'));
  const matches = v1.some((sig) => {
    const got = Buffer.from(sig);
    return got.length === expected.length && timingSafeEqual(got, expected);
  });
  // Signature before age: the timestamp means nothing until the signature over it holds.
  if (!matches) return { ok: false, reason: 'bad_signature' };
  if (Math.abs(now.getTime() / 1000 - Number(t)) > toleranceSec) return { ok: false, reason: 'stale_timestamp' };
  return { ok: true };
}
