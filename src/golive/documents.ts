// The three documents a rollout hands over, written from what the platform holds and not from what someone remembers:
// how the fields map, what was tested, and what to do when something goes wrong. Plain pages: open, print, send.
import { CAUSE_TITLES, GATE_TITLES, SIDE_TITLES } from '../core/types.ts';
import type { Attempt, Cause, Clock, DocumentId, Evidence, Gate, MappingDoc, TenantId, Transform } from '../core/types.ts';
import { withTenant } from '../db/pool.ts';
import type { Sql } from '../db/pool.ts';
import { diagnose } from '../diagnosis/diagnose.ts';
import { MAX_ATTEMPTS } from '../queue/jobs.ts';
import { LEASE_MS, PROBE_EVERY_MS, SWEEP_GRACE_MS } from '../sync/engine.ts';
import { connectionStates } from './connections.ts';
import { describeRecords } from './records.ts';

/** Names and emails in here come from other people's accounts, so everything goes through this. */
const h = (v: unknown) => String(v).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const when = (d: Date | string) => `${new Date(d).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
const ul = (html: string[]) => `<ul>${html.map((i) => `<li>${i}</li>`).join('')}</ul>`;
const list = (items: string[]) => ul(items.map(h));
/** A cell can be text, or a text with a list under it. */
const table = (head: string[], rows: (string | [string, string[]])[][]) =>
  `<table><thead><tr>${head.map((c) => `<th scope="col">${h(c)}</th>`).join('')}</tr></thead><tbody>${
    rows.map((r) => `<tr>${r.map((c, i) => `<td data-label="${h(head[i])}">${typeof c === 'string' ? h(c) : h(c[0]) + list(c[1])}</td>`).join('')}</tr>`).join('')}</tbody></table>`;

const STYLE = `body{font:16px/1.5 system-ui,sans-serif;max-width:60rem;margin:2rem auto;padding:0 1rem;color:#111;background:#fff;overflow-wrap:anywhere}
h2{margin-top:2rem}h3{margin-bottom:.2rem}table{border-collapse:collapse;width:100%}th,td{border:1px solid #999;padding:.4rem .6rem;text-align:left;vertical-align:top;overflow-wrap:break-word}
th{background:#eee}.meta{color:#555}.draft{border:2px solid #111;padding:.5rem 1rem;font-weight:600}@media print{body{margin:0}h3,tr{break-inside:avoid}}
/* A name that turns the direction of writing turns only itself. As a box of its own: some characters close a plain bdi.
   The span keeps the brackets with it. */
bdi,span{display:inline-block}
/* On a phone each row is a block and each cell says its column's name. */
@media screen and (max-width:40rem){thead{display:none}tr,td{display:block}tr{margin-bottom:1rem;border:1px solid #999}td{border:0}
td:empty{display:none}td::before{content:attr(data-label);display:block;color:#555;font-size:.85rem}}`;

const CHANGES: Record<Transform, string> = {
  identity: 'Copied as it is',
  first_name: 'The part before the first space',
  last_name: 'Everything after the first space',
  cents_to_units: 'As a decimal amount, by the rules of its currency',
  unix_to_ms: 'As a date and time',
  upper: 'In capitals',
  lower: 'In small letters',
};
const FLOWS = {
  customer_to_contact: ['Stripe customers to HubSpot contacts', 'contacts'],
  payment_to_deal: ['Stripe payments to HubSpot deals', 'deals'],
} as const;

function mapping(docs: MappingDoc[]): string {
  const flows = docs.map((doc) => {
    const [title] = FLOWS[doc.flow];
    return `<h2>${h(title)}</h2><p class="meta">Version ${doc.version}</p>${table(
      ['Stripe field', 'HubSpot field', 'What happens to the value'],
      [
        ...doc.fields.map((f) => [f.from, f.to, CHANGES[f.transform ?? 'identity']]),
        ...Object.entries(doc.constants ?? {}).map(([name, value]) => ['(none)', name, `Always "${value}"`]),
      ],
    )}`;
  });
  return `${flows.join('')}<h2>Rules</h2>${list([
    'Stripe is the source. A mapped field changed by hand in HubSpot is overwritten when the record next changes in Stripe.',
    'A field that is emptied in Stripe is emptied in HubSpot too. One that Stripe never had leaves what is in HubSpot as it is.',
    'The same goes for the last name: while the name in Stripe is one word and Slipway has seen no last name there, the last name in HubSpot stays.',
    'A customer whose email is already on a contact takes that contact over instead of creating a second one.',
    'Two Stripe customers with one email share one contact, because HubSpot allows one contact per email. The details of the first stand, and the payments of both are attached.',
    'A customer deleted in Stripe keeps its contact, with stripe_customer_deleted set to "true".',
    'A payment becomes a deal once it has succeeded. After a refund the deal amount is what is left.',
    'stripe_customer_id and stripe_payment_intent_id tie the two systems together. Do not edit or remove them.',
  ])}`;
}

interface Run { gate: Gate['id']; passed: boolean; text: string; details: string[]; checked_at: Date }

function testReport(gates: Gate[], runs: Run[]): string {
  const status = { passed: 'Passed', failed: 'Failed', waiting: 'Not passed' };
  // What failed, and what HubSpot held before an earlier test run: a dry run that was run again no longer finds that.
  const more = (r: Run) => r.details.length > 0
    && (!r.passed || (r.gate === 'dry_run' && !gates.some((g) => g.id === r.gate && g.checkedAt === r.checked_at.toISOString())));
  return `<h2>Result of each check</h2>${table(
    ['Check', 'Result', 'Evidence', 'When'],
    gates.map((g, i) => [`${i + 1}. ${GATE_TITLES[g.id]}`, status[g.status], g.evidence, g.checkedAt ? when(g.checkedAt) : '']),
  )}${gates.filter((g) => g.details.length).map((g) => `<h3>${h(GATE_TITLES[g.id])}: in detail</h3>${list(g.details)}`).join('')}
  <h2>Every run, failed ones included</h2>${runs.length
    ? table(['When', 'Check', 'Result', 'Evidence'], runs.map((r) => [when(r.checked_at), GATE_TITLES[r.gate], r.passed ? 'Passed' : 'Failed', more(r) ? [r.text, r.details] : r.text]))
    : '<p>No check has been run yet.</p>'}`;
}

const at = new Date(0);
const NONE: Evidence = {
  attempts: [], webhookRejections: [], duplicateDeliveries: [], outOfOrderEvents: [], sweepRecovered: [], expiredLeases: [],
  openCircuits: [], emailConflicts: [], givenUp: [], missingFields: [],
};
const event = { provider: 'stripe', eventId: 'evt', at } as const;
const failed = (errorClass: Attempt['errorClass'], code: string | null = null, more: Partial<Attempt> = {}): Partial<Evidence> => ({
  attempts: [{ provider: 'hubspot', route: '', status: null, errorClass, code, latencyMs: 0, at, ...more }],
});
/**
 * The least evidence that makes the diagnosis name each cause. The runbook's advice is what the rules answer to it,
 * so it cannot say one thing while an incident says another. Typed by cause: a new one cannot be forgotten here.
 */
const EXAMPLES: Record<Cause, Partial<Evidence>> = {
  AUTH_EXPIRED: failed('auth'),
  SIGNATURE_MISMATCH: { webhookRejections: [{ provider: 'stripe', reason: 'bad_signature', at }] },
  SCHEMA_DRIFT: failed('validation', 'PROPERTY_DOESNT_EXIST', { route: 'PATCH /crm/v3/objects/deals/:id', missingFields: ['example_field'] }),
  EMAIL_CONFLICT: { emailConflicts: [{ record: '' }] },
  GAVE_UP: { givenUp: [{ record: 'cus_example', error: 'hubspot validation VALIDATION_ERROR', attempts: MAX_ATTEMPTS }] },
  PROVIDER_OUTAGE: { ...failed('server'), openCircuits: ['hubspot'] },
  RATE_LIMITED: failed('rate_limit'),
  AMBIGUOUS_TIMEOUT: failed('timeout'),
  MISSED_WEBHOOK: { sweepRecovered: [event] },
  WORKER_CRASH: { expiredLeases: [{ jobId: '', at }] },
  DUPLICATE_DELIVERY: { duplicateDeliveries: [event] },
  OUT_OF_ORDER: { outOfOrderEvents: [event] },
};

interface Now {
  liveAt: Date | null;
  accounts: string | null;
  connections: Awaited<ReturnType<typeof connectionStates>>;
  open: { cause: Cause; detected_at: Date; affected: string[]; summary: string; missing_fields: string[] }[];
  dead: { object_key: string; last_error: string | null }[];
  /** Whose records they are, by Stripe id. */
  about: Record<string, string>;
}

function runbook(now: Now): string {
  /** As HTML. */
  const named = (id: string) => (now.about[id] ? `${h(id)} <span>(<bdi>${h(now.about[id])}</bdi>)</span>` : h(id));
  const causes = (Object.keys(EXAMPLES) as Cause[]).map((cause) => {
    const f = diagnose({ ...NONE, ...EXAMPLES[cause] }).find((x) => x.cause === cause)!;
    // Whose side a give-up is on follows from its last error, so the example cannot say.
    return [CAUSE_TITLES[cause], f.summary, cause === 'GAVE_UP' ? 'Depends on the last error' : SIDE_TITLES[f.side], f.fix];
  });
  const secs = (ms: number) => `${ms / 1000} seconds`;
  return `<h2>The connection</h2>${list([
    now.liveAt ? `Live since ${when(now.liveAt)}.` : 'Not live yet: changes in Stripe are stored and wait.',
    now.accounts ?? 'The accounts have not been checked yet.',
    ...now.connections.map((c) => [
      `${c.provider === 'stripe' ? 'Stripe' : 'HubSpot'} connection: ${c.label}.`, ...(c.note ? [c.note] : []),
      ...c.incidents.map((i) => `Open incident: ${CAUSE_TITLES[i.cause]}.`),
    ].join(' ')),
  ])}
  <h2>What needs attention, as of this document</h2>${now.open.length || now.dead.length ? ul([
    ...now.open.map((i) => `Open incident since ${when(i.detected_at)}: ${h(CAUSE_TITLES[i.cause])}.${i.missing_fields.length ? ` ${h(i.summary)}` : ''} Records: ${i.affected.map(named).join(', ') || 'none'}.`),
    ...now.dead.map((j) => `Given up after ${MAX_ATTEMPTS} attempts: ${named(j.object_key)}: ${h(j.last_error ?? 'no error recorded')}.`),
  ]) : '<p>Nothing.</p>'}
  <h2>When something goes wrong</h2><p>The Incidents page names the cause. What each one looks like and what to do:</p>
  ${table(['Problem', 'What you see, for example', 'Whose side', 'What to do'], causes)}
  <h2>How to</h2>
  <h3>Reconnect an account</h3><p>Connections page. Reconnect HubSpot renews the login. Reconnect Stripe renews the signing secret of its webhooks and nothing else: when Stripe refuses our key, Slipway needs a new key from Stripe. Jobs that were held run by themselves afterwards. None of them has used up an attempt.</p>
  <h3>Replay an incident</h3><p>Incidents page, Replay affected records. Each record is read from Stripe as it is at that moment and written to the same HubSpot record as before, so a replay is safe at any time and as often as you like.</p>
  <h3>Get a change through that was given up on</h3><p>Its incident names the record and the last error. Put that right, then Incidents page, Replay affected records. The incident closes once the record has gone through.</p>
  <h2>What it does by itself</h2>${list([
    `A failed job is tried ${MAX_ATTEMPTS} times, with a longer wait each time. After that it is given up, listed above, and an incident is raised that names the record and the last error.`,
    'A new change to a record that is waiting for its next try waits with it, so a burst of changes cannot use up the tries.',
    `A webhook that has not arrived after ${secs(SWEEP_GRACE_MS)} is fetched from Stripe's own event log.`,
    `When a provider is down, calls to it stop and one test call is made every ${secs(PROBE_EVERY_MS)} until it answers.`,
    `A job whose worker has stopped is given to another one after ${secs(LEASE_MS)}.`,
  ])}`;
}

export async function renderDocument(sql: Sql, clock: Clock, tenantId: TenantId, id: DocumentId, gates: Gate[]): Promise<string> {
  const [title, body, tenant] = await withTenant(sql, tenantId, async (tx) => {
    const [t] = await tx<{ name: string; live_at: Date | null }[]>`select name, live_at from tenants`;
    if (id === 'mapping') {
      const docs = await tx<{ doc: MappingDoc }[]>`select doc from mappings where active order by flow`;
      return ['Mapping document', mapping(docs.map((r) => r.doc)), t!] as const;
    }
    if (id === 'test-report') {
      const runs = await tx<Run[]>`select gate, passed, evidence->>'text' as text, evidence->'details' as details, checked_at from gate_results order by id`;
      return ['Test report', testReport(gates, runs), t!] as const;
    }
    const open = await tx<Now['open']>`select cause, detected_at, affected, summary, missing_fields from incidents where state <> 'resolved' order by detected_at`;
    // Only while it still matters: a later job for the same record that went through settles it.
    const dead = await tx<Now['dead']>`
      select distinct on (object_key) object_key, last_error from jobs d where state = 'dead'
        and not exists (select 1 from jobs n where n.kind = d.kind and n.object_key = d.object_key and n.seq > d.seq and n.state <> 'dead')
      order by object_key, seq desc`;
    return ['Runbook', runbook({
      liveAt: t!.live_at,
      accounts: gates.find((g) => g.id === 'credentials' && g.status === 'passed')?.evidence ?? null,
      connections: await connectionStates(tx),
      open, dead,
      about: await describeRecords(tx, [...open.flatMap((i) => i.affected), ...dead.map((j) => j.object_key)]),
    }), t!] as const;
  });
  const draft = tenant.live_at ? '' : '<p class="draft">Draft: your company has not gone live yet.</p>';
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${h(title)}: ${h(tenant.name)}</title><style>${STYLE}</style></head>
<body><h1>${h(title)}</h1><p class="meta">Company: ${h(tenant.name)}. Stripe to HubSpot. Written by Slipway on ${when(clock.now())}.</p>${draft}${body}</body></html>`;
}
