import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { verifyStripeSignature } from '../../src/providers/webhook.ts';

const SECRET = 'whsec_slipway_test';
const BODY = '{"id":"evt_1","object":"event","type":"customer.created"}';
const T = 1_800_000_000;
const at = (offsetSec: number) => new Date((T + offsetSec) * 1000);
const sign = (body: string, secret: string, t: number) => createHmac('sha256', secret).update(`${t}.${body}`).digest('hex');
const header = (t = T, secret = SECRET, body = BODY) => `t=${t},v1=${sign(body, secret, t)}`;

describe('verifyStripeSignature', () => {
  it('accepts a valid signature inside the tolerance', () => {
    expect(verifyStripeSignature(BODY, header(), SECRET, at(0))).toEqual({ ok: true });
    expect(verifyStripeSignature(BODY, header(), SECRET, at(300))).toEqual({ ok: true });
  });

  it('rejects a tampered body', () => {
    expect(verifyStripeSignature(BODY.replace('evt_1', 'evt_2'), header(), SECRET, at(0))).toEqual({ ok: false, reason: 'bad_signature' });
  });

  it('rejects a signature made with another secret', () => {
    expect(verifyStripeSignature(BODY, header(T, 'whsec_rotated'), SECRET, at(0))).toEqual({ ok: false, reason: 'bad_signature' });
  });

  it('rejects a timestamp changed after signing', () => {
    const moved = header().replace(`t=${T}`, `t=${T + 1}`);
    expect(verifyStripeSignature(BODY, moved, SECRET, at(0))).toEqual({ ok: false, reason: 'bad_signature' });
  });

  it('rejects a stale timestamp, at the default and at a given tolerance', () => {
    expect(verifyStripeSignature(BODY, header(), SECRET, at(301))).toEqual({ ok: false, reason: 'stale_timestamp' });
    expect(verifyStripeSignature(BODY, header(), SECRET, at(61), 60)).toEqual({ ok: false, reason: 'stale_timestamp' });
    expect(verifyStripeSignature(BODY, header(), SECRET, at(60), 60)).toEqual({ ok: true });
    expect(verifyStripeSignature(BODY, header(), SECRET, at(-301))).toEqual({ ok: false, reason: 'stale_timestamp' });
  });

  it('says bad_signature, not stale, when an old delivery is also wrongly signed', () => {
    expect(verifyStripeSignature(BODY, header(T, 'whsec_rotated'), SECRET, at(9999))).toEqual({ ok: false, reason: 'bad_signature' });
  });

  it.each([
    ['no header', undefined],
    ['empty', ''],
    ['no timestamp', `v1=${sign(BODY, SECRET, T)}`],
    ['no v1', `t=${T}`],
    ['only an old scheme', `t=${T},v0=${sign(BODY, SECRET, T)}`],
    ['timestamp not a number', `t=soon,v1=${sign(BODY, SECRET, T)}`],
    ['not key=value', 'garbage'],
  ])('calls a header malformed: %s', (_name, value) => {
    expect(verifyStripeSignature(BODY, value, SECRET, at(0))).toEqual({ ok: false, reason: 'malformed' });
  });

  it('accepts a header with several v1 values when any one matches', () => {
    const good = sign(BODY, SECRET, T);
    const other = sign(BODY, 'whsec_previous', T);
    expect(verifyStripeSignature(BODY, `t=${T},v1=${other},v1=${good}`, SECRET, at(0))).toEqual({ ok: true });
    expect(verifyStripeSignature(BODY, `t=${T}, v1=${good}, v1=${other}, v0=abc`, SECRET, at(0))).toEqual({ ok: true });
    expect(verifyStripeSignature(BODY, `t=${T},v1=${other},v1=${other}`, SECRET, at(0))).toEqual({ ok: false, reason: 'bad_signature' });
  });

  it('refuses an empty signing secret even when the signature matches it (H1)', () => {
    expect(verifyStripeSignature(BODY, header(T, ''), '', at(0))).toEqual({ ok: false, reason: 'bad_signature' });
  });

  it('does not throw on a v1 of the wrong length', () => {
    expect(verifyStripeSignature(BODY, `t=${T},v1=abc`, SECRET, at(0))).toEqual({ ok: false, reason: 'bad_signature' });
    expect(verifyStripeSignature(BODY, `t=${T},v1=${sign(BODY, SECRET, T)}00`, SECRET, at(0))).toEqual({ ok: false, reason: 'bad_signature' });
  });
});
