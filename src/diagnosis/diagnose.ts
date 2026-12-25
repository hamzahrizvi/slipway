import type { Cause, ErrorClass, Evidence, Finding, Provider, Side } from '../core/types.ts';

const NAMES: Record<Provider, string> = { stripe: 'Stripe', hubspot: 'HubSpot' };
const OUTAGE_AT = 3;

const n = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`;

/** Coded rules from what the product observed to what went wrong. At most one finding per cause and provider. */
export function diagnose(evidence: Evidence): Finding[] {
  const findings: Finding[] = [];
  // A rule with no evidence raises nothing, so every rule below just passes its count.
  const add = (
    cause: Cause,
    side: Side,
    provider: Provider | null,
    severity: Finding['severity'],
    evidenceCount: number,
    summary: string,
    fix: string,
  ) => {
    if (evidenceCount > 0) findings.push({ cause, side, provider, severity, summary, fix, evidenceCount });
  };

  for (const provider of ['stripe', 'hubspot'] as const) {
    const name = NAMES[provider];
    const mine = (rows: { provider: Provider }[]) => rows.filter((r) => r.provider === provider).length;
    const attempts = evidence.attempts.filter((a) => a.provider === provider);
    const failed = (errorClass: ErrorClass) => attempts.filter((a) => a.errorClass === errorClass).length;

    const duplicates = mine(evidence.duplicateDeliveries);
    add('DUPLICATE_DELIVERY', 'provider', provider, 'note', duplicates,
      `${name} delivered ${n(duplicates, 'webhook event')} more than once.`,
      'Nothing to do: each repeat was recognised by its event id and dropped.');

    const late = mine(evidence.outOfOrderEvents);
    add('OUT_OF_ORDER', 'provider', provider, 'note', late,
      `${name} delivered ${n(late, 'webhook event')} after a newer event for the same record.`,
      `Nothing to do: the platform reads the current record from ${name} instead of trusting the event, so the late one changed nothing.`);

    // Webhooks we rejected never reached the inbox, so the sweep finding them is the same problem, not a second one.
    const badSignatures = mine(evidence.webhookRejections.filter((r) => r.reason === 'bad_signature'));
    const swept = mine(evidence.sweepRecovered);
    add('SIGNATURE_MISMATCH', 'customer_config', provider, 'incident', badSignatures ? badSignatures + swept : 0,
      `We rejected ${n(badSignatures, 'webhook')} from ${name} because the signature did not match the signing secret on file.`,
      `Enter the current ${name} webhook signing secret in the connection settings, and the sweep will fetch the events rejected meanwhile.`);
    add('MISSED_WEBHOOK', 'provider', provider, 'incident', badSignatures ? 0 : swept,
      `${n(swept, 'event')} from ${name} never arrived as a webhook.`,
      `Nothing to do: the sweep fetched what was missed from ${name} and processed it.`);

    const auth = failed('auth');
    add('AUTH_EXPIRED', 'customer_config', provider, 'incident', auth,
      `${name} refused ${n(auth, 'call')} because our access has expired, been revoked or lacks a permission.`,
      `Reconnect ${name} in the connection settings, and the held jobs will then run.`);

    const limited = failed('rate_limit');
    add('RATE_LIMITED', 'provider', provider, 'incident', limited,
      `${name} turned away ${n(limited, 'call')} for exceeding its rate limit.`,
      `Nothing to do: the platform waits as long as ${name} asks and then retries.`);

    const drift = attempts.filter((a) => a.errorClass === 'validation' && a.code === 'PROPERTY_DOESNT_EXIST').length;
    add('SCHEMA_DRIFT', 'customer_config', provider, 'incident', drift,
      `${name} rejected ${n(drift, 'write')} because a mapped property no longer exists there.`,
      `Restore the property in ${name} or map the field to a property that exists, then resume the flow.`);

    // ponytail: counts over the whole evidence window, not errors in a row; the caller picks the window.
    const down = failed('server') + failed('connection');
    const timeouts = failed('timeout');
    // An outage can show up as nothing but timeouts: it is one when no call in the window succeeded at all.
    // ponytail: a run of timeouts after an earlier success in the same window stays AMBIGUOUS_TIMEOUT, because
    // parallel jobs that each lose one answer look the same; telling them apart needs per-job evidence.
    const ok = attempts.filter((a) => a.errorClass === null).length;
    // An open circuit means the failures in a row were already counted, perhaps over several windows.
    const open = evidence.openCircuits.includes(provider) && down > 0;
    const outage = open || down >= OUTAGE_AT || (ok === 0 && down + timeouts >= OUTAGE_AT);
    add('PROVIDER_OUTAGE', 'provider', provider, 'incident', outage ? down + timeouts : 0,
      `${n(down + timeouts, 'call')} to ${name} failed with a server error, a connection error or a timeout.`,
      `Nothing to do: jobs are held and will resume when a probe call to ${name} succeeds.`);
    add('AMBIGUOUS_TIMEOUT', 'provider', provider, 'incident', outage ? 0 : timeouts,
      `${n(timeouts, 'call')} to ${name} timed out with no answer.`,
      'Nothing to do: the write may have gone through, and the retry is safe because writes are keyed on the Stripe id.');
  }

  const taken = evidence.emailConflicts.length;
  add('EMAIL_CONFLICT', 'customer_config', 'hubspot', 'incident', taken,
    `The email of ${n(taken, 'Stripe customer')} already belongs to a different HubSpot contact, so it was not copied.`,
    'Merge the two contacts in HubSpot or correct the email in Stripe, then replay this incident; everything but the email is still synced.');

  const crashed = evidence.expiredLeases.length;
  add('WORKER_CRASH', 'platform', null, 'incident', crashed,
    `A worker stopped while running ${n(crashed, 'job')}.`,
    'Nothing to do: each job returned to the queue when its lease ran out and was run again.');

  return findings;
}
