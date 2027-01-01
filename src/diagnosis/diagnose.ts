import type { Attempt, Cause, ErrorClass, Evidence, Finding, Provider, Side } from '../core/types.ts';

const NAMES: Record<Provider, string> = { stripe: 'Stripe', hubspot: 'HubSpot' };
const OUTAGE_AT = 3;

const n = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`;

const REFUSALS: Record<ErrorClass, [Side, string]> = {
  auth: ['customer_config', 'refused our access'],
  rate_limit: ['provider', 'turned the call away for exceeding its rate limit'],
  server: ['provider', 'answered with a server error'],
  timeout: ['provider', 'did not answer in time'],
  connection: ['provider', 'could not be reached'],
  validation: ['customer_config', 'rejected the data as not valid'],
  not_found: ['customer_config', 'said that something the change needs does not exist'],
  conflict: ['customer_config', 'said the change clashes with a record that is already there'],
  unknown: ['provider', 'gave an answer that could not be read'],
};

/** The classes of a call that shows nothing of the provider being up: no answer, an error of its own, or one we cannot read. */
const NOT_UP: (ErrorClass | null)[] = ['server', 'connection', 'timeout', 'unknown'];
/** Refusals of HubSpot's own that have no class: payment required, and locked. Unlike the others, they show that it is up. */
const REFUSED = [402, 423];

/**
 * The fields that these refused calls and the open incident name, as Finding has them. One that HubSpot did not name counts
 * only while no other of its kind is named, because it may be the same one.
 */
function missingFields(refused: Attempt[], known: string[]): string[] {
  const found = new Set(known);
  for (const a of refused) {
    const type = a.route.includes('/deals') ? 'deals' : 'contacts';
    for (const name of a.missingFields?.length ? a.missingFields : ['']) found.add(`${type}.${name}`);
  }
  return [...found].filter((f) => !f.endsWith('.') || ![...found].some((other) => other !== f && other.startsWith(f))).sort();
}

const all = (words: string[]) => new Intl.ListFormat('en-GB').format(words);

/** What a removed field's incident says and advises. `fields` as Finding has them. */
export function aboutMissing(name: string, fields: string[]): [summary: string, fix: string] {
  const each = fields.map((f) => {
    const [type, field] = f.split('.');
    return { kind: type === 'deals' ? 'deal' : 'contact', field };
  });
  const words = (unnamed: (kind: string) => string) => all(each.map(({ kind, field }) => (field ? `the ${kind} field "${field}"` : unnamed(kind))));
  const unnamed = each.filter((e) => !e.field).map((e) => `the ${e.kind} field`);
  const one = fields.length === 1;
  return [
    `${name} refused calls because ${words((kind) => `a ${kind} field`)} no longer ${one ? 'exists' : 'exist'} there${
      unnamed.length ? `, and ${name} did not name ${all(unnamed)}` : ''}.`,
    `Restore ${words((kind) => `the missing ${kind} field`)} in ${name}'s settings and do not make ${one ? 'it' : 'them'} anew, because a new field with the same name starts empty; the changes that wait go in within a minute after that${
      unnamed.length ? ', and the mapping document on the Go-live page lists the fields to look for' : ''}.`,
  ];
}

/**
 * A job's last error in plain words. A provider's refusal reads "hubspot validation CODE" (ProviderError's message). One with
 * a status we have no class for reads "hubspot unknown 423 CODE", and an answer that could not be read "hubspot unknown".
 */
function lastError(error: string): { side: Side; provider: Provider | null; why: string } {
  const [, provider, errorClass, code] = /^(stripe|hubspot) (\w+)(?: (.+))?$/.exec(error) ?? [];
  if (errorClass && Object.hasOwn(REFUSALS, errorClass)) {
    const [side, what] = errorClass === 'unknown' && code ? ['provider' as const, 'refused the call'] : REFUSALS[errorClass as ErrorClass];
    return { side, provider: provider as Provider, why: `${NAMES[provider as Provider]} ${what}${code ? ` (${code})` : ''}` };
  }
  const why = error.startsWith('lease expired') ? 'the worker stopped or hung while working on it' : `Slipway itself failed: ${error}`;
  return { side: 'platform', provider: null, why };
}

const count = (stuck: number, of: number) =>
  of === 1 ? 'The record' : stuck === of ? `None of the ${of} records` : `${stuck} of the ${of} records`;

/** How a replay of `of` records ended, as a sentence. `stuck` of them did not get through, and `why` says what they wait for. */
export const replayEnded = (of: number, stuck = 0, why = ''): string =>
  !stuck ? (of === 1 ? 'The record got through.' : `All ${of} records got through.`)
    : `${count(stuck, of)} ${stuck === of && of > 1 ? 'got' : 'did not get'} through: ${why}`;

/** What keeps a record from getting through, and what has to happen first. By itself it goes in after that. */
export const WAITS_FOR = {
  go_live: () => 'the company is not live yet. What waits goes in by itself once the go-live checklist has passed.',
  auth: (p: Provider) => `${NAMES[p]} still refuses our ${p === 'stripe' ? 'key. Slipway needs a new Stripe key' : 'login. Reconnect HubSpot'} first, and what waits then goes in by itself.`,
  outage: (p: Provider) => `${NAMES[p]} does not answer yet. What waits goes in by itself once it answers again.`,
  rate_limit: (p: Provider) => `${NAMES[p]} still turns our calls away. What waits goes in by itself once it takes them again.`,
  field: () => 'a field that is written to is still missing in HubSpot. What waits goes in by itself once it is put back.',
  email: () => 'the email still belongs to a different HubSpot contact. Put that right first, then replay again.',
};

/**
 * The same for a job that has not got in, from the last error that the queue kept. Null while it may still get in by trying again:
 * only a job that was given up on (`dead`) is over after any error.
 */
export function stuckOn(error: string | null, dead: boolean): string | null {
  const [, provider, errorClass, code] = /^(stripe|hubspot) (\w+)(?: (.+))?$/.exec(error ?? '') ?? [];
  if (code === 'PROPERTY_DOESNT_EXIST') return WAITS_FOR.field();
  if (!dead) return errorClass === 'auth' || errorClass === 'rate_limit' ? WAITS_FOR[errorClass](provider as Provider) : null;
  return `${lastError(error ?? '').why.replace(/\.$/, '')}. Put that right first, then replay again.`;
}

/** Coded rules from what the product observed to what went wrong. At most one finding per cause and provider, except GAVE_UP: one per record. */
export function diagnose(evidence: Evidence): Finding[] {
  const findings: Finding[] = [];
  // A rule with no evidence raises nothing, so every rule below just passes what it found.
  const add = (
    cause: Cause,
    side: Side,
    provider: Provider | null,
    severity: Finding['severity'],
    found: { record?: string | null; at?: Date }[],
    summary: string,
    fix: string,
    more: Partial<Finding> = {},
  ) => {
    if (!found.length) return;
    const records = [...new Set(found.map((f) => f.record).filter((r) => r != null))];
    findings.push({ cause, side, provider, severity, summary, fix, evidenceCount: found.length, records, ...more });
  };

  for (const provider of ['stripe', 'hubspot'] as const) {
    const name = NAMES[provider];
    const mine = <T extends { provider: Provider }>(rows: T[]) => rows.filter((r) => r.provider === provider);
    const attempts = evidence.attempts.filter((a) => a.provider === provider);
    const failed = (errorClass: ErrorClass) => attempts.filter((a) => a.errorClass === errorClass);

    const duplicates = mine(evidence.duplicateDeliveries);
    add('DUPLICATE_DELIVERY', 'provider', provider, 'note', duplicates,
      `${name} delivered ${n(duplicates.length, 'webhook event')} more than once.`,
      'Nothing to do: each repeat was recognised by its event id and dropped.');

    const late = mine(evidence.outOfOrderEvents);
    add('OUT_OF_ORDER', 'provider', provider, 'note', late,
      `${name} delivered ${n(late.length, 'webhook event')} after a newer event for the same record.`,
      `Nothing to do: the platform reads the current record from ${name} instead of trusting the event, so the late one changed nothing.`);

    const badSignatures = mine(evidence.webhookRejections.filter((r) => r.reason === 'bad_signature'));
    const swept = mine(evidence.sweepRecovered);
    add('SIGNATURE_MISMATCH', 'customer_config', provider, 'incident', badSignatures,
      `We rejected ${n(badSignatures.length, 'webhook')} from ${name} because the signature did not match the signing secret on file.`,
      `Press Reconnect ${name} on the Connections page to renew the signing secret, and the sweep will fetch the events rejected meanwhile.`);
    add('MISSED_WEBHOOK', 'provider', provider, 'incident', swept,
      `${n(swept.length, 'event')} from ${name} never arrived as a webhook.`,
      `Nothing to do: the sweep fetched what was missed from ${name} and processed it.`);

    const auth = failed('auth');
    add('AUTH_EXPIRED', 'customer_config', provider, 'incident', auth,
      `${name} refused ${n(auth.length, 'call')} because our access has expired, been revoked or lacks a permission.`,
      // Reconnect Stripe renews only the signing secret of its webhooks, so for a refused key it is no help.
      provider === 'stripe'
        ? 'Slipway needs a new Stripe key, and everything that changed meanwhile will be synced once it has one.'
        : `Press Reconnect ${name} on the Connections page, and everything that changed meanwhile will then be synced.`);

    const limited = failed('rate_limit');
    add('RATE_LIMITED', 'provider', provider, 'incident', limited,
      `${name} turned away ${n(limited.length, 'call')} for exceeding its rate limit.`,
      `Nothing to do: the platform waits as long as ${name} asks and then retries.`);

    const drift = attempts.filter((a) => a.errorClass === 'validation' && a.code === 'PROPERTY_DOESNT_EXIST');
    const missing = missingFields(drift, evidence.missingFields);
    add('SCHEMA_DRIFT', 'customer_config', provider, 'incident', drift, ...aboutMissing(name, missing), { missingFields: missing });

    // ponytail: counts over the whole evidence window, not errors in a row; the caller picks the window.
    // Slipway only reads from Stripe, so a timeout there leaves no write in doubt: it is one more call without an answer.
    const reads = provider === 'stripe';
    const down = [...failed('server'), ...failed('connection'), ...(reads ? failed('timeout') : [])];
    const timeouts = reads ? [] : failed('timeout');
    // An outage can show up as nothing but timeouts: it is one when no call in the window was answered at all. A refusal is
    // an answer, "not found" included: only a provider that is up gives one. An answer that could not be read is not: a
    // gateway in front of it can give that.
    // ponytail: a run of timeouts beside an earlier answer in the same window stays AMBIGUOUS_TIMEOUT, because
    // parallel jobs that each lose one answer look the same; telling them apart needs per-job evidence.
    const up = attempts.some((a) => !NOT_UP.includes(a.errorClass) || REFUSED.includes(a.status ?? 0));
    // An open circuit means the failures in a row were already counted, perhaps over several windows.
    const open = evidence.openCircuits.includes(provider) && down.length > 0;
    const outage = open || down.length >= OUTAGE_AT || (!up && down.length + timeouts.length >= OUTAGE_AT);
    add('PROVIDER_OUTAGE', 'provider', provider, 'incident', outage ? [...down, ...timeouts] : [],
      `${n(down.length + timeouts.length, 'call')} to ${name} failed with a server error, a connection error or a timeout.`,
      `Nothing to do: Slipway keeps asking ${name}, and syncs everything that changed meanwhile once it answers.`);
    add('AMBIGUOUS_TIMEOUT', 'provider', provider, 'incident', outage ? [] : timeouts,
      `${n(timeouts.length, 'call')} to ${name} timed out with no answer.`,
      'Nothing to do: the write may have gone through, and the retry is safe because writes are keyed on the Stripe id.');
  }

  const taken = evidence.emailConflicts;
  add('EMAIL_CONFLICT', 'customer_config', 'hubspot', 'incident', taken,
    `The email of ${n(taken.length, 'Stripe customer')} already belongs to a different HubSpot contact, so it was not copied.`,
    'Merge the two contacts in HubSpot or correct the email in Stripe, then replay this incident; everything but the email is still synced.');

  const crashed = evidence.expiredLeases;
  add('WORKER_CRASH', 'platform', null, 'incident', crashed,
    `A worker stopped while running ${n(crashed.length, 'job')}.`,
    'Nothing to do: a job goes back to the queue when its lease runs out and is run again, unless that was its last try, which has an incident of its own.');

  // The newest error of each record.
  for (const g of new Map(evidence.givenUp.map((x) => [x.record, x])).values()) {
    const { side, provider, why } = lastError(g.error);
    add('GAVE_UP', side, provider, 'incident', [g],
      `Slipway gave up on ${g.record} after ${g.attempts} tries; the last error was that ${why.replace(/\.$/, '')}.`,
      'Put right what the last error says, then replay this incident: the record is read from Stripe as it is at that moment.');
  }

  return findings;
}
