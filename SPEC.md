# Slipway: technical contract

`ROADMAP.md` says what is being built. This file says how the parts fit. Shared types are in
`src/core/types.ts`.

## One paragraph

A webhook arrives, the receiver checks its signature and stores it in the inbox, which drops duplicates. Each
stored event becomes a job for the object it mentions. A worker claims the job, fetches the latest version of
that object from Stripe (it does not trust the event's contents), applies the customer's field mapping and
upserts into HubSpot keyed on the Stripe id. Every outbound call is recorded as an attempt. Diagnosis reads
those records and says what went wrong and whose side it is on. A sweep lists Stripe's own event log to find
events whose webhook never arrived.

## Modules

| Path | Kind | What it owns |
|---|---|---|
| `src/core` | shared | Types, clock, small helpers |
| `src/db` | product | Postgres start-up for dev and tests, migrations runner, tenant-scoped transactions |
| `src/queue` | product | Job table access: enqueue (coalescing), claim, complete, fail with backoff, lease reaper |
| `src/providers` | product | Stripe and HubSpot clients over a `Transport`, the `Transport` over the network (`fetchTransport`; nothing uses it yet), webhook signature checks, error classification |
| `src/mapping` | product | Apply and validate a `MappingDoc`; `reconcile`, the two-way write rule |
| `src/diagnosis` | product | `diagnose(evidence)`: coded rules from evidence to findings |
| `src/sync` | product | Receiver, job handlers, sweep, connection health (built after the above) |
| `src/golive` | product | The eight go-live gates, checked by code, and the three hand-over documents |
| `src/api` | product | Fastify routes (built after the above) |
| `src/sim` | lab | Simulated Stripe and HubSpot |
| `src/faults` | lab | Fault layer and the answer key |
| `src/lab` | lab | One simulated customer (`createWorld`), its clock, its history, the oracle, throwaway databases |
| `src/score` | lab | The score: seeded worlds of random work and faults, judged on records and causes; random stories, judged on records |
| `web` | UI | React app |
| `infra`, `.github` | ops | Terraform, Dockerfile, CI |

Product code never imports lab code and never reads the `lab` database schema.

## Database

Postgres. Migrations are plain `.sql` files in `migrations/`, applied in name order.

Two roles: `slipway_app` (the product; row-level security applies; no access to schema `lab`) and
`slipway_lab` (simulators, fault injection, scoring). Every product table has `tenant_id uuid not null` and a
policy `tenant_id = current_setting('app.tenant_id', true)::uuid`, with a second policy letting the system
context (`current_setting('app.system', true) = 'on'`) see all rows. Row-level security does not narrow
a worker down to its customers; the claim does (see Queue rules).

Migration 001 gives both roles a fixed password for developer machines. Online `APP_DB_PASSWORD` is set, made by Terraform:
every start gives `slipway_app` that password and leaves `slipway_lab` without one, so neither fixed password works there.

| Table | Purpose | Key points |
|---|---|---|
| `tenants` | One per customer | `id`, `name`, `created_at`, `expires_at` (set on sandbox tenants only, in the insert that makes one), `live_at` (null until go-live passes) |
| `connections` | One per tenant and provider | `status` (`active`, `paused_auth`, `paused_outage`, `disconnected`), `not_before` (rate-limit pause), encrypted secrets, `webhook_secret_at` (when the signing secret on file was entered), `api_base_url` |
| `mappings` | Versioned `MappingDoc` per tenant and flow | unique `(tenant_id, flow, version)`, `active` flag, `flow_paused` |
| `inbox_events` | Every webhook received | unique `(tenant_id, provider, event_id)`; `disposition` (`accepted`, `duplicate`, `rejected`, `recovered`); raw body, of a rejected one only the event id it names |
| `jobs` | The queue | `kind`, `object_key`, `state` (`ready`, `running`, `done`, `dead`), `run_at`, `attempts`, `locked_by`, `locked_at`, `last_error`, `diagnosed` (a dead job that has raised its incident); unique partial index on `(tenant_id, kind, object_key) where state = 'ready'` |
| `links` | Stripe id to HubSpot id | unique `(tenant_id, stripe_type, stripe_id)`; `synced_at`; `email_held_by`, the contact that has a customer's email, and `synced_hash`, a hash of the email seen on it then; `remembered`, what each side held at the last sync (see Two-way rules) |
| `attempts` | Every outbound call | the `Attempt` type plus `tenant_id`, `job_id` |
| `incidents` | Open and past findings | `cause`, `side`, `provider`, `state` (`open`, `recovering`, `resolved`), `detected_at`, `resolved_at`, `summary`, `fix` |
| `gate_results` | Go-live checklist | `gate`, `passed`, `evidence jsonb`, `checked_at` |
| `audit_log` | Who did what | append-only: a trigger refuses `UPDATE` and `DELETE` |
| `lab.fault_log` | The answer key | readable by `slipway_lab` only |

A demo sandbox is deleted when it expires: the server deletes its `tenants` row, which takes every row that hangs off it
(`audit_log`, linked to nothing, keeps its rows). A request that was under way at that moment is answered `401` "has
expired", whether it failed or read a customer with no rows left. When a server starts it deletes every tenant that has
`expires_at`, since the sandboxes of a server that stopped have no visitor left; a tenant without it is never touched.

## Queue rules

- **Coalescing:** at most one `ready` job per object. Enqueueing again for the same object keeps the existing
  job and takes the earlier `run_at`. A job that has used an attempt and waits for its next one keeps its own `run_at`,
  so a burst of changes cannot use up the attempts. Events are hints; the handler reads the truth from the provider.
- **One object at a time:** a `ready` job is not claimable while another job with the same `object_key` is
  `running`.
- **Who may claim what:** a worker is set up with the customers it serves (`createSyncEngine(deps, tenants)`) and
  claims, takes back and diagnoses for those only. The job of any other customer, a probe included, stays as it is and
  uses no attempt: this worker has neither its credentials nor its way to the providers. In the demo every visitor has
  a worker of its own. Jobs of a customer whose worker is gone wait in the table; nobody else reads or runs them.
- **Claim:** `FOR UPDATE SKIP LOCKED`, oldest `run_at` first, skipping jobs whose connection is paused or
  whose `not_before` is in the future. Held jobs do not use up attempts.
- **Go-live:** no job of a tenant is claimed, not even a probe, until `tenants.live_at` is set. Webhooks are
  stored and jobs queued meanwhile.
- **Failure:** backoff with jitter, capped; after the last attempt the job is `dead` with its last error.
- **Given up:** the next tick turns a dead job into a `GAVE_UP` incident that names the record and the last error in
  plain words; whose side it is on follows from that error. A record has at most one open: another give-up updates it.
  It closes when a later job for that record goes through, replayed or not, and never just because the queue is quiet.
- **Lease:** a `running` job whose `locked_at` is older than the lease goes back to `ready`, put there by a worker that
  serves its customer. Handlers are therefore idempotent.
- The current time is always passed in from the `Clock`, never `now()` in SQL.

## Sync rules

- Customer to contact: upsert keyed on the unique property `stripe_customer_id`. If no link exists and the
  mapping says `matchBy: 'email'`, adopt an existing contact with that email first.
- Payment to deal: only `succeeded` payment intents. Upsert keyed on `stripe_payment_intent_id`, stage
  `closedwon`, then associate the deal to the customer's contact. A refund updates the deal. A deal that moves is taken off
  the old contact first, and the new one is noted before the call, so a lost answer never leaves it on two.
- A deleted Stripe customer marks the contact; it does not delete it.
- A contact that someone deleted in HubSpot is made again while its customer is in Stripe: at that customer's next change,
  payment or refund, or at the next payment or refund of a customer that shared it. The earlier deals are put on the new
  contact and no incident is raised. Made again for a payment or refund, it has the details of the customer it belonged to.
  When a customer that shared it, or a new one with the email, changes first, that one's details are on the contact and the
  other then shares it. Until one of these comes, the contact stays away: nothing tells Slipway that it was deleted. A
  customer deleted in Stripe gets no new one.
- Contacts that were merged in HubSpot are not settled yet: Slipway does not follow a contact to the one it was merged into.
- `auth` errors pause the connection and hold its jobs. `rate_limit` sets `not_before`. Repeated `server` or
  `timeout` errors open the circuit (`paused_outage`) and a single probe job closes it: a failed probe is let go of and the next one planned in one transaction, and the
  tick plans one for any paused connection that has none waiting or running. A `validation` error
  naming a property pauses that flow only.

- The sweep leaves an event alone for 30 seconds, because its webhook may still be on the way, and never looks
  further back than the moment the customer connected.

## Rejected webhooks

Anyone can post to the webhook address, so a request with a signature that does not match proves nothing by itself. It is
answered `400` and raises no incident.

- **What is kept** of a rejected request, whatever it was rejected for: when it came, why it was rejected, and the event id
  it names, if that is 1 to 255 letters, digits and underscores. Nothing else, so its size does not count.
- **For how long:** one day. Then the tick of the worker that serves the customer deletes it, the ones stored whole by an
  earlier version included. Accepted and recovered events stay.

- **A wrong signing secret** is an event that is in Stripe's own log, was in a request we rejected for its signature, and
  never got in. Only Stripe knows its event ids, so a stranger cannot make this up. The sweep finds it, once the event is
  30 seconds old, and queues its record; the next tick raises `SIGNATURE_MISMATCH`, which names the records.
- **It stays open**, and takes in every later record, however quiet it is and also after a replay, until another secret is
  entered. It then closes 30 seconds later at the earliest, when the sweep has found everything that was rejected before,
  and only when no job waits. Entering the secret that is already on file changes nothing.
- It also closes when a webhook for an event newer than all of that passes the check: the secret on file is right.
- **A new secret that is wrong too** cannot be told from a right one until Stripe sends something: the incident closes, and
  the next rejected webhook of Stripe's raises a new one.
- **A missed webhook** is an event in Stripe's log that was in no request rejected for its signature. It is named as
  `MISSED_WEBHOOK` whatever else is being rejected at the time.

## Two-way rules

`reconcile(settings, base, stripe, hubspot, policy)` in `src/mapping/reconcile.ts` is a plain function: no network, no
database. Each field has a setting (`stripe` owns it, `hubspot` owns it, or `both` may change it); the customer has one
policy (`stripe_wins`, `hubspot_wins`, `ask`). `base` is what both sides held at the last sync. A side that still holds
`base` is unchanged, so our own write coming back is no change. `''` is an empty value. Nothing uses the function yet.

What each side held is kept with every link, in `links.remembered`: for each field of the mapping the value Stripe had, as
the mapping gives it, and the value HubSpot has, from its answer to the write. Both are always there, `''` when empty; the fixed
values of a mapping are not in it. Nothing reads it yet.

- It is saved with the link in one transaction, after HubSpot has answered. When the answer is lost or the worker stops
  before that, the values from before stay until the next try.
- An email that waits for another contact is remembered as each side has it: the new one in Stripe, the old one in HubSpot.
- Nothing is remembered (null) for a customer that shares another one's contact, for one that was deleted in Stripe, and for
  a link from before this was kept, until its next sync.
- When HubSpot refuses a write because a field was removed, that field is remembered as empty in HubSpot on every link of
  that kind, because its values are gone. So nobody takes it for a person emptying the field record by record. A field
  that is removed and put back while nothing is written to it goes unnoticed.

| Setting | `base` | Stripe / HubSpot against `base` | Write | Remember |
|---|---|---|---|---|
| any | none | Stripe has a value | Stripe's value to HubSpot | Stripe's value |
| any | none | Stripe is empty, HubSpot has a value | nothing (nothing is ever written to Stripe now) | nothing |
| any | none | both are empty | nothing | the empty value, so a value filled in later counts as a change |
| `stripe` | set | any | Stripe's value to HubSpot, if HubSpot differs (a change on HubSpot is put back) | Stripe's value |
| `hubspot` | set | any | HubSpot's value to Stripe, if Stripe differs (a change on Stripe is put back) | HubSpot's value |
| `both` | set | neither changed | nothing | `base` |
| `both` | set | only Stripe changed | Stripe's value to HubSpot, emptying included | Stripe's value |
| `both` | set | only HubSpot changed | HubSpot's value to Stripe, emptying included | HubSpot's value |
| `both` | set | both changed to the same value | nothing | that value |
| `both` | set | both changed to different values, `stripe_wins` | Stripe's value to HubSpot | Stripe's value |
| `both` | set | both changed to different values, `hubspot_wins` | HubSpot's value to Stripe | HubSpot's value |
| `both` | set | both changed to different values, `ask` | nothing; the field is returned with both values | `base` (it clashes again until a person decides) |

Fields are decided one by one: a field waiting for a person does not hold back the others. Doing what the answer says
and asking again gives nothing to write, except for fields that wait for a person.

## Customers with one email

HubSpot allows one contact per email; Stripe allows any number of customers with it.

- A second customer with the email of a live one shares that customer's contact. The first one's details stand, the
  second writes nothing, and the payments of both are attached to the contact.
- When the first is deleted, the second takes the contact over. When the first changes email, the second gets a
  contact of its own and its deals move to it.
- When a synced customer changes to an email and a new customer has that email too, the synced one goes first, whichever
  job runs first. Before a contact is made for a new customer, Stripe is asked once for the customers with exactly that
  email. If one of them has a contact of its own, the new customer shares that contact at once, and the other's job is
  queued to bring the email over. So a fault that turns the order around changes nothing in the end. A contact that is no
  longer in HubSpot is passed over: with none left to share, the new customer gets its own. Two spellings of one email
  (`Pat@` and `pat@`) are not matched here, and can still end as the incident below.
- A contact that carries a customer's Stripe id is that customer's own, also when Slipway never noted it: HubSpot stored it
  and the answer was lost, or the worker stopped. HubSpot is asked for it by that id (a read, because the search lags)
  where the difference counts: before a customer without a contact of its own on file shares another one's, before a new
  customer takes an email that such a customer has in Stripe too (ten of them at most), and when such a customer is
  deleted, so that its contact is marked. A deleted customer that never reached HubSpot gets no contact and raises no
  incident.
- When the customer that changes email was itself sharing a contact, it gets one of its own, and it does not go first: if a
  new customer has the new email too, the one whose job runs first has its details on the contact and the other shares it. So
  whose details stand can depend on the order of the jobs, and a fault can change that order.
- When a customer that has its own contact changes to an email another contact has, only a person can say whether the
  two are one. Everything but the email is synced, payments go to the customer's own contact, and an `EMAIL_CONFLICT`
  incident stays open until it is settled.
- Two customers that swap emails, or more that pass theirs round, all wait like that, in one incident that names them all.
  A waiting customer is looked at again when the contact it waits for no longer has the email it had then, and not each time
  that contact's customer is worked on, so they do not keep waking each other. When one of them changes to a free email, the
  others get theirs one after the other and the incident closes by itself.

## Go-live rules

- Eight gates in order: credentials, permissions, required fields, mapping, dry run, test run, sign-off, live. A gate
  runs only when every gate before it has passed. Every run is kept in `gate_results`.
- A result counts only while everything before it is older. Running a check again undoes what came after it, the
  sign-off included.
- The dry run reads up to 20 of the newest records and writes nothing. The test run writes those records with the same
  handlers that real events use, reads them back and compares every field. When a record shares a contact that waits for
  the email of an older customer, that customer is synced with it, because no job runs before go-live.
- Going live runs the four read-only checks once more. If one fails, the checklist goes back to that gate.
- The checks' own failed calls are reported by the gate and raise no incident.

- The mapping document, test report and runbook are HTML pages written from the database at the moment they are
  opened. They are drafts until go-live. The runbook's advice is the answer of the diagnosis rules themselves.

## Replay

- An incident keeps the Stripe ids of the records it touched. While a connection is paused, that includes every record
  waiting for it.
- Replaying queues those records again. Each job reads the record from Stripe as it is now and writes to the same HubSpot
  record, so a replay is safe at any time, before the cause is fixed included.

## The score

`npm run score -- --faults 50 --seed 7` plays seeded worlds, five faults each, one at a time, at the demo server's
rhythm (a sweep and a tick every five seconds). After each fault everything must settle, every record must match, and
the product must have named the right cause, side and provider with no incident of another cause. `--world <seed>`
plays one world again. `npm run score:nightly` injects 500 and records the run in `score/history`.

What it does not cover: two faults at once on one customer (the stories do), values cleared in Stripe, and an email changed
to one that another contact already has. Several customers side by side are covered by `tests/scenarios/two-visitors.test.ts`.

A stopped worker (`worker_crash`) stops during the next job it gets. In the score and the stories that is before any one of
the job's provider calls or database transactions, chosen from the seed; in the demo it is before the first of them. Nothing
it would have done after that happens. Where it stops, the job stays `running` until its lease ends, except for a probe that
was already let go of. `createWorld({ stopHere })` picks the point.

## Random stories

`npm run score -- --stories 1000 --seed 7` plays random stories. A story is one new customer and 5 to 20 random steps:
records added, changed, paid, refunded and deleted, faults switched on and off (at most two at once), workers stopped.
Then every fault is put right. The story passes when the world comes to rest with nothing lost, duplicated or mismatched
and no job `ready`, `running` or `dead`, a dead job whose record a later job brought over included. Which causes were
named is not judged. A story that failed is printed with its seed and its steps, and the command exits 1; `--story <seed>`
plays it again step for step. 25 stories run with the normal tests.

What the stories leave out is printed with every result: a value emptied in Stripe, an email changed to one that another
contact has, changes made in HubSpot.

## Fault to cause

See `FAULT_TRUTH` in `src/core/types.ts`. Diagnosis must reach the same cause and side from evidence alone.
