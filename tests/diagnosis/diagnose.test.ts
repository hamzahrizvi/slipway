import { describe, expect, it } from 'vitest';
import type { Attempt, ErrorClass, Evidence, Finding, Provider } from '../../src/core/types.ts';
import { diagnose } from '../../src/diagnosis/diagnose.ts';

const at = new Date('2026-01-01T00:00:00Z');

const evidence = (part: Partial<Evidence>): Evidence => ({
  attempts: [],
  webhookRejections: [],
  duplicateDeliveries: [],
  outOfOrderEvents: [],
  sweepRecovered: [],
  expiredLeases: [],
  openCircuits: [],
  emailConflicts: [],
  givenUp: [],
  ...part,
});

const attempt = (errorClass: ErrorClass | null, code: string | null = null, provider: Provider = 'hubspot'): Attempt => ({
  provider,
  route: 'POST /crm/v3/objects/contacts',
  status: null,
  errorClass,
  code,
  latencyMs: 10,
  at,
});

const event = (provider: Provider = 'stripe') => ({ provider, eventId: 'evt_1', at });
const badSignature = (provider: Provider = 'stripe') => ({ provider, reason: 'bad_signature' as const, at });

const cases: [string, Partial<Evidence>, Partial<Finding>[]][] = [
  ['healthy evidence', { attempts: [attempt(null), attempt(null, null, 'stripe')] }, []],
  [
    'a duplicate delivery',
    { duplicateDeliveries: [event()] },
    [{ cause: 'DUPLICATE_DELIVERY', side: 'provider', provider: 'stripe', severity: 'note', evidenceCount: 1 }],
  ],
  [
    'an out-of-order event',
    { outOfOrderEvents: [event(), event()] },
    [{ cause: 'OUT_OF_ORDER', side: 'provider', provider: 'stripe', severity: 'note', evidenceCount: 2 }],
  ],
  [
    'a bad signature',
    { webhookRejections: [badSignature()] },
    [{ cause: 'SIGNATURE_MISMATCH', side: 'customer_config', provider: 'stripe', severity: 'incident', evidenceCount: 1 }],
  ],
  ['a stale or malformed webhook is not a signature problem', { webhookRejections: [{ provider: 'stripe', reason: 'stale_timestamp', at }, { provider: 'stripe', reason: 'malformed', at }] }, []],
  [
    'a webhook that never arrived',
    { sweepRecovered: [event()] },
    [{ cause: 'MISSED_WEBHOOK', side: 'provider', provider: 'stripe', severity: 'incident', evidenceCount: 1 }],
  ],
  [
    'a webhook that never arrived is named next to one we rejected',
    { webhookRejections: [{ ...badSignature(), record: 'cus_1' }], sweepRecovered: [{ ...event(), record: 'cus_2' }] },
    [
      { cause: 'SIGNATURE_MISMATCH', provider: 'stripe', evidenceCount: 1, records: ['cus_1'] },
      { cause: 'MISSED_WEBHOOK', provider: 'stripe', evidenceCount: 1, records: ['cus_2'] },
    ],
  ],
  [
    "one provider's bad signature does not explain another provider's missed webhook",
    { webhookRejections: [badSignature('stripe')], sweepRecovered: [event('hubspot')] },
    [
      { cause: 'SIGNATURE_MISMATCH', provider: 'stripe' },
      { cause: 'MISSED_WEBHOOK', provider: 'hubspot' },
    ],
  ],
  [
    'an email that another contact has',
    { emailConflicts: [{ record: 'cus_1' }] },
    [{ cause: 'EMAIL_CONFLICT', side: 'customer_config', provider: 'hubspot', severity: 'incident', evidenceCount: 1, records: ['cus_1'] }],
  ],
  [
    'an expired token',
    { attempts: [attempt('auth'), attempt(null)] },
    [{ cause: 'AUTH_EXPIRED', side: 'customer_config', provider: 'hubspot', severity: 'incident', evidenceCount: 1 }],
  ],
  [
    'a rate limit',
    { attempts: [attempt('rate_limit'), attempt('rate_limit')] },
    [{ cause: 'RATE_LIMITED', side: 'provider', provider: 'hubspot', severity: 'incident', evidenceCount: 2 }],
  ],
  [
    'a removed property',
    { attempts: [attempt('validation', 'PROPERTY_DOESNT_EXIST')] },
    [{ cause: 'SCHEMA_DRIFT', side: 'customer_config', provider: 'hubspot', severity: 'incident', evidenceCount: 1 }],
  ],
  ['another validation error is not schema drift', { attempts: [attempt('validation', 'INVALID_EMAIL')] }, []],
  [
    'three server or connection errors',
    { attempts: [attempt('server'), attempt('connection'), attempt('server')] },
    [{ cause: 'PROVIDER_OUTAGE', side: 'provider', provider: 'hubspot', severity: 'incident', evidenceCount: 3 }],
  ],
  ['two server errors alone are not yet an outage', { attempts: [attempt('server'), attempt('server')] }, []],
  [
    'three errors spread over two providers are not an outage',
    { attempts: [attempt('server'), attempt('server'), attempt('server', null, 'stripe')] },
    [],
  ],
  [
    'precedence: timeouts during an outage count towards it',
    { attempts: [attempt('server'), attempt('server'), attempt('server'), attempt('timeout'), attempt('timeout')] },
    [{ cause: 'PROVIDER_OUTAGE', provider: 'hubspot', evidenceCount: 5 }],
  ],
  [
    'a timeout with no outage',
    { attempts: [attempt('timeout'), attempt('server')] },
    [{ cause: 'AMBIGUOUS_TIMEOUT', side: 'provider', provider: 'hubspot', severity: 'incident', evidenceCount: 1 }],
  ],
  [
    'three timeouts and no successful call are an outage (M2)',
    { attempts: [attempt('timeout'), attempt('timeout'), attempt('timeout')] },
    [{ cause: 'PROVIDER_OUTAGE', side: 'provider', provider: 'hubspot', severity: 'incident', evidenceCount: 3 }],
  ],
  [
    'two server errors and a timeout in a row are an outage (M2)',
    { attempts: [attempt('server'), attempt('server'), attempt('timeout')] },
    [{ cause: 'PROVIDER_OUTAGE', provider: 'hubspot', evidenceCount: 3 }],
  ],
  [
    'timeouts with a success between them stay ambiguous timeouts',
    { attempts: [attempt('timeout'), attempt(null), attempt('timeout'), attempt(null), attempt('timeout')] },
    [{ cause: 'AMBIGUOUS_TIMEOUT', provider: 'hubspot', evidenceCount: 3 }],
  ],
  ...(['not_found', 'conflict', 'validation', 'auth', 'rate_limit'] as const).map((answer): (typeof cases)[number] => [
    `three timeouts beside a "${answer}" stay ambiguous timeouts, because only a provider that is up answers that`,
    { attempts: [attempt('timeout'), attempt('timeout'), attempt('timeout'), attempt(answer)], openCircuits: ['hubspot'] },
    [...(answer === 'auth' ? [{ cause: 'AUTH_EXPIRED' as const }] : answer === 'rate_limit' ? [{ cause: 'RATE_LIMITED' as const }] : []),
      { cause: 'AMBIGUOUS_TIMEOUT', provider: 'hubspot', evidenceCount: 3 }],
  ]),
  [
    'three timeouts and an answer that could not be read are an outage: a gateway in front of HubSpot can give that',
    { attempts: [attempt('timeout'), attempt('timeout'), attempt('timeout'), attempt('unknown')] },
    [{ cause: 'PROVIDER_OUTAGE', provider: 'hubspot', evidenceCount: 3 }],
  ],
  [
    'timeouts at Stripe with a success between them are an outage, because reading leaves no write in doubt',
    { attempts: [attempt('timeout', null, 'stripe'), attempt(null, null, 'stripe'), attempt('timeout', null, 'stripe'), attempt('timeout', null, 'stripe')] },
    [{ cause: 'PROVIDER_OUTAGE', side: 'provider', provider: 'stripe', severity: 'incident', evidenceCount: 3 }],
  ],
  ['one timeout at Stripe is no incident', { attempts: [attempt('timeout', null, 'stripe')] }, []],
  [
    'one timeout at Stripe is an outage once several calls in a row have failed',
    { attempts: [attempt('timeout', null, 'stripe')], openCircuits: ['stripe'] },
    [{ cause: 'PROVIDER_OUTAGE', provider: 'stripe', severity: 'incident', evidenceCount: 1 }],
  ],
  [
    'a crashed worker',
    { expiredLeases: [{ jobId: 'job_1', at }] },
    [{ cause: 'WORKER_CRASH', side: 'platform', provider: null, severity: 'incident', evidenceCount: 1 }],
  ],
  [
    'one server error is an outage once the circuit is open',
    { attempts: [attempt('server'), attempt(null)], openCircuits: ['hubspot'] },
    [{ cause: 'PROVIDER_OUTAGE', provider: 'hubspot', severity: 'incident', evidenceCount: 1 }],
  ],
  [
    'an open circuit with only timeouts and a success stays an ambiguous timeout',
    { attempts: [attempt('timeout'), attempt(null)], openCircuits: ['hubspot'] },
    [{ cause: 'AMBIGUOUS_TIMEOUT', provider: 'hubspot', severity: 'incident', evidenceCount: 1 }],
  ],
  [
    'three causes at once',
    {
      duplicateDeliveries: [event()],
      attempts: [attempt('auth'), attempt('auth'), attempt(null, null, 'stripe')],
      expiredLeases: [{ jobId: 'job_1', at }],
    },
    [
      { cause: 'DUPLICATE_DELIVERY', provider: 'stripe', severity: 'note', evidenceCount: 1 },
      { cause: 'AUTH_EXPIRED', provider: 'hubspot', severity: 'incident', evidenceCount: 2 },
      { cause: 'WORKER_CRASH', provider: null, severity: 'incident', evidenceCount: 1 },
    ],
  ],
];

describe('diagnose', () => {
  it.each(cases)('%s', (_name, part, expected) => {
    const findings = diagnose(evidence(part));
    expect(findings).toHaveLength(expected.length);
    expect(findings).toMatchObject(expected);
    for (const f of findings) {
      // One plain sentence each: ends with a full stop and has no second one.
      for (const text of [f.summary, f.fix]) expect(text).toMatch(/^[A-Z0-9][^.]*\.$/);
    }
  });

  it.each([
    ['hubspot server', 'provider', 'hubspot', 'HubSpot answered with a server error'],
    ['stripe connection', 'provider', 'stripe', 'Stripe could not be reached'],
    ['hubspot not_found', 'customer_config', 'hubspot', 'HubSpot said that something the change needs does not exist'],
    ['hubspot unknown 423 LOCKED', 'provider', 'hubspot', 'HubSpot refused the call (423 LOCKED)'],
    ['stripe unknown 402', 'provider', 'stripe', 'Stripe refused the call (402)'],
    ['hubspot unknown', 'provider', 'hubspot', 'HubSpot gave an answer that could not be read'],
    ['the call to HubSpot was never sent', 'platform', null, 'Slipway itself failed: the call to HubSpot was never sent'],
    ['no active mapping for payment_to_deal', 'platform', null, 'Slipway itself failed: no active mapping for payment_to_deal'],
  ])('a give-up after "%s" says so in plain words, on the right side', (error, side, provider, why) => {
    expect(diagnose(evidence({ givenUp: [{ record: 'cus_1', error, attempts: 5 }] }))).toMatchObject([{
      cause: 'GAVE_UP', side, provider, records: ['cus_1'],
      summary: `Slipway gave up on cus_1 after 5 tries; the last error was that ${why}.`,
    }]);
  });

  it('gives one give-up finding per record, with its newest error', () => {
    const gave = (record: string, error: string) => ({ record, error, attempts: 5 });
    const findings = diagnose(evidence({ givenUp: [gave('cus_1', 'hubspot server'), gave('pi_2', 'hubspot server'), gave('cus_1', 'hubspot timeout')] }));
    expect(findings.map((f) => [f.records[0], f.summary.split('was that ')[1]])).toEqual([
      ['cus_1', 'HubSpot did not answer in time.'],
      ['pi_2', 'HubSpot answered with a server error.'],
    ]);
  });

  it('says a timed-out write may have gone through and that the retry is safe', () => {
    const [finding] = diagnose(evidence({ attempts: [attempt('timeout')] }));
    expect(finding?.fix).toContain('may have gone through');
    expect(finding?.fix).toContain('retry is safe because writes are keyed on the Stripe id');
  });

  it('names the button that puts it right, and for a refused Stripe key, which no button renews, asks for a new one', () => {
    const fix = (part: Partial<Evidence>) => diagnose(evidence(part))[0]!.fix;
    expect(fix({ webhookRejections: [badSignature()] })).toContain('Press Reconnect Stripe on the Connections page');
    expect(fix({ attempts: [attempt('auth')] })).toContain('Press Reconnect HubSpot on the Connections page');
    expect(fix({ attempts: [attempt('auth', null, 'stripe')] })).toMatch(/^Slipway needs a new Stripe key\b(?!.*[Rr]econnect)/);
  });

  it('gives one finding per cause and provider however much evidence there is', () => {
    const many = Array.from({ length: 20 }, () => attempt('rate_limit'));
    const findings = diagnose(evidence({ attempts: [...many, attempt('rate_limit', null, 'stripe')] }));
    expect(findings.map((f) => [f.cause, f.provider, f.evidenceCount])).toEqual([
      ['RATE_LIMITED', 'stripe', 1],
      ['RATE_LIMITED', 'hubspot', 20],
    ]);
  });
});
