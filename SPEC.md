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
| `src/core` | shared | Types, clock, small helpers, and the words for how a connection is doing |
| `src/db` | product | Postgres start-up for dev and tests, migrations runner, tenant-scoped transactions |
| `src/queue` | product | Job table access: enqueue (coalescing), claim, complete, fail with backoff, lease reaper |
| `src/providers` | product | Stripe and HubSpot clients over a `Transport`, the `Transport` over the network (`fetchTransport`), webhook signature checks, the reading of a HubSpot webhook, error classification |
| `src/mapping` | product | Apply and validate a `MappingDoc`; `reconcile`, the one step that decides everything about a contact both ways |
| `src/diagnosis` | product | `diagnose(evidence)`: coded rules from evidence to findings |
| `src/sync` | product | Receiver, job handlers, sweep, connection health (built after the above) |
| `src/golive` | product | The eight go-live gates, checked by code, the three hand-over documents, and how the two connections are doing |
| `src/history` | product | The import of what Stripe had before the customer connected. Nothing starts or runs it yet |
| `src/api` | product | Fastify routes (built after the above) |
| `src/demo` | demo | The loop that runs every visitor's world, the clean-up of the last server's visitors, and the lasting customer (`lasting.ts`, product code) with a loop of its own |
| `src/sim` | lab | Simulated Stripe and HubSpot |
| `src/faults` | lab | Fault layer and the answer key |
| `src/lab` | lab | One simulated customer (`createWorld`), its clock, its history, the oracle, throwaway databases |
| `src/score` | lab | The score: seeded worlds of random work and faults, judged on records and causes; random stories, judged on records; the history import at full size |
| `web` | UI | React app |
| `infra`, `.github`, `render.yaml` | ops | Hosting: Render and Neon, Terraform for AWS (not running), CI |

Product code never imports lab code and never reads the `lab` database schema.

## Database

Postgres 18 in UTF-8, online, on a developer machine and in the workflows alike (`tests/db/version.test.ts`). Migrations
are plain `.sql` files in `migrations/`, applied in name order.

Two roles: `slipway_app` (the product; row-level security applies; no access to schema `lab`) and
`slipway_lab` (simulators, fault injection, scoring). Every product table has `tenant_id uuid not null` and a
policy `tenant_id = current_setting('app.tenant_id', true)::uuid`, with a second policy letting the system
context (`current_setting('app.system', true) = 'on'`) see all rows. Row-level security does not narrow
a worker down to its customers; the claim does (see Queue rules).

Migration 001 gives both roles a fixed password for developer machines. Online `APP_DB_PASSWORD` is set, made by Render:
every start gives `slipway_app` that password and leaves `slipway_lab` without one, so neither fixed password works there.

| Table | Purpose | Key points |
|---|---|---|
| `tenants` | One per customer | `id`, `name`, `created_at`, `expires_at` (set on sandbox tenants only, in the insert that makes one), `live_at` (null until go-live passes); `two_way` (off for everybody), `field_settings` and `clash_rule` (see The two-way job) |
| `connections` | One per tenant and provider | `status` (`active`, `paused_auth`, `paused_outage`, `disconnected`), `not_before` (rate-limit pause), encrypted secrets, `webhook_secret_at` (when the signing secret on file was entered), `webhook_since` (the lasting customer's only: when its first one came on file), `api_base_url` |
| `mappings` | Versioned `MappingDoc` per tenant and flow | unique `(tenant_id, flow, version)`, `active` flag, `flow_paused` |
| `inbox_events` | Every webhook received, and the events the sweep and the test run found in Stripe's log | unique `(tenant_id, provider, event_id)`; `disposition` (`accepted`, `duplicate`, `rejected`, `recovered`); raw body, of a rejected one only the event id it names |
| `jobs` | The queue | `kind`, `object_key`, `state` (`ready`, `running`, `done`, `dead`), `run_at`, `attempts`, `locked_by`, `locked_at`, `last_error`, `diagnosed` (a dead job that has raised its incident); unique partial index on `(tenant_id, kind, object_key) where state = 'ready'` |
| `links` | Stripe id to HubSpot id | unique `(tenant_id, stripe_type, stripe_id)`; `synced_at`; `email_held_by`, the contact that has a customer's email, and `synced_hash`, a hash of the email seen on it then; `remembered`, what each side held at the last sync (see Two-way rules); `waiting`, what waits for a person, with both values (see The two-way job) |
| `attempts` | Every outbound call, except the regular look at HubSpot's fields while HubSpot answers (see Two-way rules). Those of the lasting customer are kept for 30 days | the `Attempt` type plus `tenant_id`, `job_id` |
| `incidents` | Open and past findings | `cause`, `side`, `provider`, `state` (`open`, `recovering`, `resolved`), `detected_at`, `resolved_at`, `summary`, `fix`, `missing_fields` (see Removed fields), `replays`: the time of each replay and how it ended (see Replay) |
| `gate_results` | Go-live checklist | `gate`, `passed`, `evidence jsonb`, `checked_at` |
| `sending` | The fields a sync gave a value and of which HubSpot's answer is not noted yet (see Sync rules) | one row per record, with field names only. With two ways on also the write under way to each side, `to_hubspot` and `to_stripe`, with its values, until the link remembers it |
| `imports` | The history import, one per customer | `state` (`running`, `stopped`, `finished`), `customers_done`, `payments_done`, and its place: `phase` and `page` (see History import) |
| `audit_log` | Who did what | append-only: a trigger refuses `UPDATE` and `DELETE` |
| `lab.fault_log` | The answer key | readable by `slipway_lab` only |

A demo sandbox is deleted when it expires: the server deletes its `tenants` row, which takes every row that hangs off it
(`audit_log`, linked to nothing, keeps its rows). A request that was under way at that moment is answered `401` "has
expired", whether it failed or read a customer with no rows left. A server that is told to stop deletes its own sandboxes, as
no other server knows their visitors. One that is cut off cannot, so a server that starts deletes every tenant whose
`expires_at` is more than a minute ago. The others may belong to a server that still runs beside it, and a tenant without it
is never touched.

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
  stored and jobs queued meanwhile. The checklist sets it, and for the lasting customer its set-up.
- **Failure:** backoff with jitter, capped; after the last attempt the job is `dead` with its last error.
- **Given up:** the next tick turns a dead job into a `GAVE_UP` incident that names the record and the last error in
  plain words; whose side it is on follows from that error. A refusal with a status that has no class of its own (402, 423) is
  told with its number. A record has at most one open: another give-up updates it.
  It closes when a later job for that record goes through, replayed or not, and never just because the queue is quiet. That of a
  customer closes too when a payment's job has written that customer, as it does for one that was not in HubSpot yet.
- **Lease:** a `running` job whose `locked_at` is older than the lease goes back to `ready`, put there by a worker that
  serves its customer. Handlers are therefore idempotent. A worker ends, fails or puts back only a job that is still locked
  under its own name (`locked_by`), so one that wakes up late changes nothing of a job that another has taken over.
- The current time is always passed in from the `Clock`, never `now()` in SQL.

## Sync rules

- Customer to contact: upsert keyed on the unique property `stripe_customer_id`. If no link exists and the
  mapping says `matchBy: 'email'`, adopt an existing contact with that email first.
- Payment to deal: only `succeeded` payment intents. Upsert keyed on `stripe_payment_intent_id`, stage
  `closedwon`, then associate the deal to the customer's contact. A refund updates the deal. A deal that moves is taken off
  the old contact first, and the new one is noted before the call, so a lost answer never leaves it on two.
- **A value emptied in Stripe is emptied in HubSpot,** of a deal at its next refund. Stripe had the value when the last sync
  remembered it (`links.remembered`), or when an earlier try may have sent it: the fields that get a value are noted in `sending`
  before the call and taken off when the link is saved. So a lost answer, a stopped worker or a job that was given up leaves no
  old value behind. A customer that shares another one's contact keeps its row, for when it takes that contact over.
- **A value that Stripe is not known to have had wipes nothing.** What someone typed in HubSpot stays while Stripe's field is empty,
  at the first sync of a contact that was there already too. A last name counts as never had while Stripe's name is one word and no
  sync saw a last name: 'Mira' renamed to 'Ada' leaves 'Van Oost'. `oneWay` in `src/mapping/mapping.ts` decides this, and
  `reconcile` decides the same for a field that is Stripe's (`tests/mapping/one-way.test.ts`). One-way sync does not look at the
  contact first, so two cases come out wrong, and remain so for a customer that syncs one way:
  - **It keeps no other split of a name than Stripe's,** and can double a word. Stripe's 'Quill' beside an empty first name and the last
    name 'Quill' in HubSpot becomes 'Quill Quill', and 'Ada Quill' once Stripe's is renamed to 'Ada'.
  - **It can empty what a person typed before the first sync.** When a try did not get through, it does not know whether HubSpot has the
    values of that try. If Stripe has lost a phone or last name by the next one, the contact's own is emptied.

  With two ways on both come out right (see The two-way job).
- What an earlier, deleted owner of a contact left there stays when another customer takes the contact over, unless that one had
  such a value too.
- A deleted Stripe customer marks the contact; it does not delete it.
- A contact that someone deleted in HubSpot is made again while its customer is in Stripe: at that customer's next change,
  payment or refund, or at the next payment or refund of a customer that shared it. The earlier deals are put on the new
  contact and no incident is raised. Made again for a payment or refund, it has the details of the customer it belonged to.
  When a customer that shared it, or a new one with the email, changes first, that one's details are on the contact and the
  other then shares it. Until one of these comes, the contact stays away: nothing tells Slipway that it was deleted. A
  customer deleted in Stripe gets no new one.
- Contacts that were merged in HubSpot are not settled yet: Slipway does not follow a contact to the one it was merged into.
- `auth` errors pause the connection (`paused_auth`) and hold its jobs, also when it was paused for an outage: that pause
  then becomes this one, its test calls stop, and its incident closes. Only when the refused key or token is still the one on
  file, checked in the same transaction: one saved while a call with the old one was under way is tried at once. `rate_limit` sets `not_before`. Repeated `server` or
  `timeout` errors open the circuit (`paused_outage`) and a single probe job closes it: a failed probe is let go of and the next one planned in one transaction, and the
  tick plans one for any paused connection that has none waiting or running. A `validation` error
  naming a property pauses that flow only (see Removed fields).

- **When trouble with one provider is over** its incident closes: a refused key, an outage, timeouts, a rate limit, or a wrong signing
  secret (see Rejected webhooks). For the first four that is once the newest call to that provider was answered and the connection
  is neither paused nor on hold. It closes within two minutes, also while a change still waits for something else: for go-live,
  for the other provider, or for a removed field. While a change of a live customer still waits for that same
  provider, it stays open. Where no job calls HubSpot, because the changes wait for Stripe, the look at HubSpot's fields asks.
- The other incidents, except that of a given-up record, close once they are no longer seen and no job waits at all.
- The sweep leaves an event alone for 30 seconds, because its webhook may still be on the way, and never looks
  further back than the moment the customer connected. It asks for the five kinds of event that Slipway follows
  (`STRIPE_EVENTS`): Stripe has many more, which are never sent to us and so are not missed.

## Removed fields

When HubSpot refuses a call because it does not have a field that the call names (`PROPERTY_DOESNT_EXIST`), `SCHEMA_DRIFT` opens.

- **It names every such field** as HubSpot calls it, and says whether it is a contact or a deal field: in the summary, the
  advice, its line in Activity and, while it is open, the runbook. The advice is to restore the old field, because a new one with
  the same name starts empty.
- **There is one open incident,** and a field that goes missing later is added to it, in the summary and the advice. One that HubSpot
  has again while another is still missing is taken off it by the next look at HubSpot's fields (see When HubSpot is asked for its
  fields), within a minute while the connection is active. With all of them back it keeps the last names and closes once no change waits.
  Activity's line stays as it was when the incident opened, and its closing line names no field.
- **It speaks of refused calls and not of writes,** because looking up a contact by `stripe_customer_id` can be refused too. So while
  that field is missing the incident also opens for a customer that was deleted in Stripe and never reached HubSpot.
- **When HubSpot's answer names no field,** the incident opens too and says so, for the kind of record that the call was about. A
  name that a later answer gives for that kind takes its place.
- **Only field names are kept of that answer,** in `attempts.missing_fields` and `incidents.missing_fields`, and only names that the
  refused call itself sent. HubSpot's text can quote a customer's details; none of it is kept.

## Trouble at Stripe itself

The sweep asks Stripe for its events also when nothing changes, so a quiet customer whose Stripe fails hears of it: in the
demo within two minutes. A sweep without an answer stores nothing and moves nothing on. The next one starts at the same place,
so what changed meanwhile arrives afterwards, once. The tick goes on as always: diagnosis, jobs of stopped workers, test calls.

| At Stripe | What the sweep does | Incident |
|---|---|---|
| The key is refused (401, 403) | pauses the connection (`paused_auth`), also when jobs had paused it for an outage, and does not call Stripe again until a new key is entered; a new signing secret is no new key. One call tells whether the new key works. Of the lasting customer the old key is tried again once an hour | `AUTH_EXPIRED`, after one refusal |
| Rate limit (429) | sets `not_before`, for the jobs too, and waits until then | `RATE_LIMITED`, after one |
| Server errors, no connection, timeouts | goes on asking: it is its own test call, and pauses nothing | `PROVIDER_OUTAGE`, after three sweeps in a row, or when jobs opened the circuit |

- The incident stays open until a call to Stripe is answered, also when no job waits. It is one incident for as long as that takes.
  Before go-live, or while HubSpot refuses our login, it closes then too, although changes wait (see Sync rules).
  A refused key is an answer too: an outage or a rate limit before it is then over, and only `AUTH_EXPIRED` stays open.
  Activity then says that the provider answers but refuses our login, not that no change is waiting for that.
- A refused key, whoever was told, ends the count of sweeps without an answer. So after a new key it takes three in a row again to
  name an outage.
- After a refusal only the key matters. A call that fails in another way, such as a go-live check or one that was under way
  at that moment, does not send the sweep back to Stripe and raises no incident.
- A timeout at Stripe is never `AMBIGUOUS_TIMEOUT`. One-way sync only reads there, and after a write of two-way sync the next try
  asks Stripe whether it was carried out (see The two-way job).
- Before go-live a check can get through with the same key, because the missing permission was granted. The sweep then asks
  again, until Stripe answers it, and lifts the pause.
- A webhook rejected more than a day before the sweep can compare it (see Rejected webhooks) is named as missed, not as
  rejected, because the rejected request is no longer kept. Its record still arrives.
- An answer 200 from HubSpot without a list of fields counts as no answer. The next look asks again.

- No button enters a new Stripe key yet. Reconnect Stripe renews only the signing secret of the webhooks, so the incident, the
  card on Connections and the go-live check ask for a new key and do not name it. Pressing it asks Stripe first. While the
  key is refused nothing is renewed, and the answer (`409`) says that.

`tests/scenarios/stripe-trouble.test.ts` plays each of the four with the demo's own loop, through `faults.breakStripe`. A
visitor cannot switch them on, and the score and the stories do not play them.

## How a connection reads

The card on Connections and the runbook's line about it use the same words (`describeConnection` in `src/core/connection.ts`),
from three things in the database: the connection's status, its open incidents, and how the newest call to that account
ended. The first row that fits decides:

| State | Reads |
|---|---|
| Paused | "Paused: " and why: login or key refused, provider not answering, too many calls |
| An incident about it is open | "Connected, with a problem" |
| The newest call was refused, turned away for too many calls, or not answered | "Login refused" ("Key refused" at Stripe), "Too many calls", "Provider not answering" |
| None of these | "Connected" |

- Beside it stand the open incidents by name and, when the newest call failed like that, a sentence that says so and what
  to do. Of an account that is paused for a refused key it only says that, whatever a call ran into since.
- Every call that is kept counts, whoever made it: a job, a sweep, a go-live check, or the one call that a press of Reconnect
  makes to see whether the account answers. So it stands before go-live too, and until a later call is answered. A quiet
  customer that is live hears of that within a minute: from the sweep, or from the look at HubSpot's fields. Before
  the test run nothing asks HubSpot but a check or a press of Reconnect.
- The call of Reconnect and those of the checks raise no incident and pause nothing.

## Rejected webhooks

Anyone can post to the webhook address, so a request with a signature that does not match proves nothing by itself. It is
answered `400` and raises no incident.

- **What is kept** of a rejected request, whatever it was rejected for: when it came, why it was rejected, and the event id
  it names, if that is 1 to 255 letters, digits and underscores. Nothing else, so its size does not count.
- **For how long:** one day. Then the tick of the worker that serves the customer deletes it, the ones stored whole by an
  earlier version included. Accepted and recovered events stay.
- **How many, for the lasting customer:** its address is open to the internet, so 50 at once and then one in five seconds.
  That is 17,000 a day, some 10 MB. The rest is answered `400` before the database is asked for anything. While a flood takes
  up that room, an event signed with a wrong secret can be named as missed; its record arrives all the same.

- **A wrong signing secret** is an event that is in Stripe's own log, was in a request we rejected for its signature, and
  never got in. Only Stripe knows its event ids, so a stranger cannot make this up. The sweep finds it, once the event is
  30 seconds old, and queues its record; the next tick raises `SIGNATURE_MISMATCH`, which names the records.
- **It stays open**, and takes in every later record, however quiet it is and also after a replay, until another secret is
  entered. It then closes 30 seconds later at the earliest, when the sweep has found everything that was rejected before,
  and not while a change of a live customer waits for Stripe. One that waits for HubSpot, a removed field or go-live
  does not keep it open. Entering the secret that is already on file changes nothing.
- It also closes when a webhook for an event newer than all of that passes the check: the secret on file is right.
- **A new secret that is wrong too** cannot be told from a right one until Stripe sends something: the incident closes, and
  the next rejected webhook of Stripe's raises a new one.
- **A missed webhook** is an event in Stripe's log that was in no request rejected for its signature. It is named as
  `MISSED_WEBHOOK` whatever else is being rejected at the time. Of the lasting customer, an event from before its first set-up
  was done is none: Stripe had no address to send it to. The sweep stores it with the reason `before_set_up`, and its record
  arrives like any other.

## Two-way rules

`reconcile(mapping, settings, policy, remembered, customer, contact)` in `src/mapping/reconcile.ts` decides everything about a
customer and its contact in one step. It is a plain function: no network, no database. It gives the change for Stripe, the
values for HubSpot, what to remember for each side, and what waits for a person, with the value of each side. The job of a customer
with two ways on uses it (see The two-way job).

Each field has a setting (`stripe` owns it, `hubspot` owns it, or `both` may change it; without one it is Stripe's); the
customer has one policy (`stripe_wins`, `hubspot_wins`, `ask`). `remembered` is what each side held at the last sync, a value per
side. A side that still holds its own is unchanged, so our own write coming back is no change.

- **Not read is not emptied.** `null` and `''` are empty, on either side. A field that is missing was not read: it is written to
  neither side and what was remembered stays. A key missing in Stripe's metadata is empty, because Stripe keeps no empty ones.
- **An empty field wipes nothing unless it was emptied.** A field that is empty, and was empty at the last sync or has nothing
  remembered, leaves the other side's value alone, whoever owns the field.
- **Nor does a last name that Stripe never had.** While Stripe's name is one word, and was at the last sync or nothing is
  remembered, the last name in HubSpot is never emptied, also when Stripe's one word changes or is emptied. When the name is
  Stripe's, only the first name in HubSpot follows Stripe. When it is HubSpot's, Stripe gets HubSpot's name. When both may
  change it, only the first names can clash, and both sides end with the whole: 'Mira' changed to 'Ada' in Stripe beside 'Mira' and
  'Van Oost' in HubSpot gives 'Ada Van Oost' on both, whatever the policy. No word is doubled: when the last name already has
  Stripe's word, in capitals or not, the first name is left empty.
- **A last name that Stripe had goes the usual way.** Removed in Stripe ("Mira Van Oost" is now "Mira"), it is emptied in HubSpot where
  Stripe's value goes there. The same holds for a name of one word that HubSpot keeps as the last name, with no first name: a
  new name in Stripe replaces it.
- **A name is one value.** First and last name are joined with a space, an empty one left out, and compared with Stripe's name as a
  whole. When one half was not read, the name was not read. While the whole is the same, HubSpot keeps its split: "Mary Ann" and
  "Smith", or an empty first name and "Van Oost". A new name from Stripe is split at the first space, and only a half that differs
  is written. A name that waits for a person is returned once, as `name`.
- **A country goes to Stripe only as one of the 249 two-letter codes in ISO 3166-1,** in capitals, or empty. Anything else that would
  go there, such as "Belgium", is written to neither side and waits for a person; the rest of the contact goes on. Stripe's
  country still goes to HubSpot over it when the setting or the policy says so.
- **A value too long for Stripe is not sent.** Stripe takes a name of 256 characters, an email of 512 and a phone of 20, and may refuse
  the contact's other changes along with a longer one. A longer value that would go there is written to neither side and
  waits for a person; the rest of the contact goes on. A first and last name are measured joined, an emoji as one character.
- **One value in two forms is one value:** an email in capitals and in small letters, because HubSpot keeps small ones; a country
  in capitals and in small letters; a name with one space or two; half an emoji and the replacement sign (U+FFFD) that is
  sent to Stripe for it.
- **An old value that waits to be replaced is nobody's change.** While a new email from Stripe waits for another contact, HubSpot
  still has the old one. It never goes to Stripe, unless a person changed the email in HubSpot since. Stripe's is offered to
  HubSpot again each time, except when only HubSpot may change the email. For this the caller has to remember what HubSpot
  answered: what the function gives to remember is right once both writes went through.
- It can change a customer's name, email, phone, city and country. Our own id fields, fixed values and everything of a payment never
  flow back; our id and the fixed values are put back in HubSpot when they differ there. When a second field is filled from
  a value that goes to Stripe, it gets the new value at once.
- `validateMapping` takes the settings too, and reports each field that may flow back and cannot be turned back: a first name
  without a last name or with another setting than the last name, a value that the mapping changes (an amount, capitals), two
  fields that flow into one, and a field that Slipway does not change in Stripe. `reconcile` writes such a field to neither side.

What each side held is kept with every link, in `links.remembered`: for each field of the mapping the value Stripe had, as
the mapping gives it, and the value HubSpot has, from its answer to the write. Both are always there, `''` when empty; the fixed
values of a mapping are not in it. With two ways on, a field on which the two sides never agreed is missing. One-way sync reads
Stripe's side, to know what was emptied (see Sync rules).

- It is saved with the link in one transaction, after HubSpot has answered. When the answer is lost or the worker stops
  before that, the values from before stay until the next try.
- An email that waits for another contact is remembered as each side has it: the new one in Stripe, the old one in HubSpot.
- Nothing is remembered (null) for a customer that shares another one's contact, for one that was deleted in Stripe, and for
  a link from before this was kept, until its next sync.
- When a mapped field is removed in HubSpot, it is remembered as empty in HubSpot on every link of that kind, because its
  values are gone. So nobody takes it for a person emptying the field record by record. It is noticed when HubSpot refuses a
  write for it, and otherwise by the look at HubSpot's fields. Such a link also lists the field under `removed`, beside the two
  sides, until the field is back and was read.
- HubSpot's answer to a write leaves out an empty field and a removed one alike. So a link lists under `removed` every field that
  was left out, unless the write made the record, which had nothing before. The next look reads what those fields held at the
  moment of the write, from HubSpot's history of each field. A value that came back with a restored field was there before, and is
  remembered. What a person typed or changed after the write was not, so it still counts as that person's change.
- A field that is back is told by its `createdAt`. If it is newer than a link's last write, the field was made anew and is empty
  there. If not, it was restored with its old values, and they are read. The time of a write is the one in HubSpot's own answer to
  it, kept with the link (`at`), so it does not matter whether HubSpot's clock and ours agree.

The table goes from top to bottom: the first row that fits decides. "Before" is what was remembered, and "none" when that is
missing for one side or both. A name counts as one field.

| Setting | Before | Stripe and HubSpot now | Write | Remember |
|---|---|---|---|---|
| any | any | one side was not read | nothing | as before |
| any | any | both hold the same, or both are empty | nothing | what each side holds; an empty value too, so one filled in later counts as a change |
| `stripe` | none, or Stripe empty | Stripe is empty, HubSpot has a value | nothing: an empty value wipes nothing | as before |
| `hubspot`, `both` | none, or Stripe empty | Stripe is empty, HubSpot has a value | HubSpot's value to Stripe | HubSpot's value |
| `hubspot` | none, or HubSpot empty | HubSpot is empty, Stripe has a value | nothing: an empty value wipes nothing | as before |
| `stripe`, `both` | none, or HubSpot empty | HubSpot is empty, Stripe has a value | Stripe's value to HubSpot | Stripe's value |
| `stripe` | none, or no last name in Stripe | a last name in HubSpot that Stripe never had | Stripe's first name to HubSpot where it differs; the last name there stays | what each side holds then |
| `hubspot` | none, or no last name in Stripe | a last name in HubSpot that Stripe never had | HubSpot's name to Stripe | HubSpot's name |
| `both` | none, or no last name in Stripe | a last name in HubSpot that Stripe never had; the first names are the same, or Stripe's did not change | HubSpot's name to Stripe | HubSpot's name |
| `both` | none, or no last name in Stripe | a last name in HubSpot that Stripe never had; HubSpot's first name did not change, or is empty with nothing remembered | Stripe's first name to HubSpot, and that with HubSpot's last name to Stripe | the joined name |
| `both` | none, or no last name in Stripe | a last name in HubSpot that Stripe never had; the first names differ in any other way | `stripe_wins`: as the row above; `hubspot_wins`: HubSpot's name to Stripe; `ask`: nothing, the name is returned with both values | what each side holds then; `ask`: as before |
| `stripe` | any | different | Stripe's value to HubSpot, emptying included (a change on HubSpot is put back) | Stripe's value |
| `hubspot` | a different value on each side | HubSpot did not change | nothing: its old value waits to be replaced | as before |
| `hubspot` | any | different | HubSpot's value to Stripe, emptying included (a change on Stripe is put back) | HubSpot's value |
| `both` | set | HubSpot did not change | Stripe's value to HubSpot, emptying included | Stripe's value |
| `both` | set | only HubSpot changed | HubSpot's value to Stripe, emptying included | HubSpot's value |
| `both` | none, or both changed | different, `stripe_wins` | Stripe's value to HubSpot | Stripe's value |
| `both` | none, or both changed | different, `hubspot_wins` | HubSpot's value to Stripe | HubSpot's value |
| `both` | none, or both changed | different, `ask` | nothing; the field is returned with both values | as before (it clashes again until a person decides) |

Where a value would go from HubSpot to Stripe and is a country that is no code in use, or is too long for Stripe, the last row
holds instead, whatever the setting and the policy. A value is remembered for each side as that side has it: of "Mary Ann" and
"Smith" Stripe's is "Mary" and "Ann Smith", as the mapping gives it.

Fields are decided one by one: a field waiting for a person does not hold back the others. Doing what the answer says
and asking again gives nothing to write, except for fields that wait for a person.

**When HubSpot is asked for its fields.** By the tick, every 30 seconds. The go-live checks ask too, but no job does, so
changing a record costs no call for its fields.

- A look is one call for each kind of record, contacts and deals, of which something is remembered or which the open incident for
  removed fields names. Then one call for each 50 records of which a field is still to be read, at most 1,000 of each kind in a
  look. Mostly those are the records changed since the last look that have an empty mapped field: 60 such customers renamed at
  once cost 63 calls, 60 writes, the list and two reads. HubSpot's guide allows 100 records in a batch and names no number for a read
  with history, so it is half of that.
- Of a customer at rest it costs two calls every 30 seconds at most, or as often as the server ticks. It writes nothing to HubSpot.
- While the newest call to HubSpot failed and an incident about that is open, the look is made also when nothing is remembered yet.
- It raises no incident and waits while the connection is paused or on hold. A look that gets no answer is made again 30 seconds
  later. It makes `attempts` rows only while the newest call to HubSpot on file was refused, turned away or not answered.

**What the switch to two ways has to do first.** Before anything is written, it shows a person every field that is empty in Stripe
and filled in HubSpot, a last name beside a name of one word in Stripe included. `reconcile` would bring such a value to Stripe
once HubSpot may change the field. Most are typed in HubSpot, but one that was emptied in Stripe before Slipway first saw the
customer, or that a deleted customer left on the contact before the switch, looks the same. The switch is not built.

## The two-way job

Whether a customer syncs two ways is kept in `tenants.two_way`, the setting of each field in `field_settings` (by its HubSpot name; one
that is not named is Stripe's) and the rule for clashes in `clash_rule`. Everybody is one way: no page, web call or start setting
changes that yet. For a one-way customer nothing here applies and no call is added.

With two ways on, the job of a customer does what `reconcile` says, once:

1. It reads the customer, and its contact with every mapped field.
2. It writes to HubSpot what differs there, saves the link, and then writes to Stripe what differs there. A job that finds nothing
   to change costs those two reads, when the customer has a contact of its own.
3. It remembers what both sides hold. Of a field that it wrote, HubSpot's side is HubSpot's answer. Of any other it is the contact as it
   was read, because the answer can have what a person typed in between, and that is still to be seen as a change.

- **What waits for a person** is in `links.waiting`, with both values. Each job writes it anew, so it is gone once the two sides agree.
- **The webhook about our own write** queues a job that finds nothing to change, so nothing goes round.
- **Nothing asks for a job when a contact changes in HubSpot yet.** Such a change is seen at the customer's next job.
- **A contact that is made,** the first time or again after someone deleted it, gets all that Stripe has, whoever may change the field.
- **Only the customer's own job writes to Stripe.** A payment that brings its customer in, or makes its contact again, does the first two
  steps up to the saved link. What Stripe is still to get then has a job of the customer, queued in the transaction that saves the
  link. A go-live test run does the same, so its part for Stripe waits until the customer is live.

**Lost answers and stopped workers.** Each write is noted in `sending` before the call, with what both sides hold if it goes through.
A try that finds one without an answer first finds out whether it did:

- At HubSpot from the history of the fields it wrote: they had its values at some time after the contact was read.
- At Stripe from the customer, or else from Stripe's log of events since: the customer had its values at some time.
- So what a person typed after the write is a change like any other, and what was typed before it is a clash that the rule
  decides. A write that did not go through is decided anew, from both sides as they are then.
- The write to Stripe has a key made for that change. When the same change is tried again the key is the same; any other change,
  and the same one wanted again after it went through, has a new one.

**Nothing false goes to Stripe:**

- A customer that shares another one's contact changes neither side. That contact goes with its own customer.
- While a new email waits for another contact, the old one there never goes to Stripe.
- A field that is empty in HubSpot empties Stripe's only when HubSpot's history of the contact has the field. One that was removed and made
  anew has none there, and one that was put back is compared with the value it had before. While a field is away
  that Stripe has a value for, nothing of the customer syncs: HubSpot refuses the write that names it, as in one-way sync (see
  Removed fields). The same holds while one half of a name is away that Stripe has no value for, when the name would have to be
  written if that half were empty: 'Ada' renamed to 'Eva' on either side while the last name is away. One-way sync writes the first
  name at once; with two ways on the job waits, because the half that is away may hold what a person typed.
- What a customer deleted in Stripe left on a contact that another one takes over stays in HubSpot and does not go to that one's
  record in Stripe, until a person changes it on the contact. For this the link lists such fields under `left`.

## Changes made in HubSpot

Two ways to hear of one: HubSpot's webhooks, and a question that also finds what a lost webhook would have told. Both are
in `src/providers` and nothing uses them yet: the running app has no address for these webhooks and never asks.

**A webhook** is checked by `verifyHubSpotSignature`, with the reasons for a refusal that Stripe's check has.

- The v3 signature covers the method, the address, the body and the time. A time more than five minutes off is refused. In the
  address the twelve encoded characters that HubSpot's page lists are decoded first, and no others.
- HubSpot's guide promises only the older v1 for these webhooks. Without a v3 header v1 is accepted, and the answer says
  `timeChecked: false`, because v1 covers the body only. When the v3 header is there it alone decides, so a wrong v3 beside a right
  v1 is refused.
- So whoever has an old message can send it again, without v3. That does no harm: a message only says which contact to read
  anew, and what is then written comes from the contact as it is now. Nobody can make up a message without the secret. Whoever
  uses a message has to keep to this: never write a value from it, and take no contact for deleted without having asked HubSpot.
- `readHubSpotChanges` makes a list of changes of the body: the contact, the time, `created`, `edited` with the field, `merged` with
  the ids that went away, or `deleted`, and by whom. `app` is any app, not only Slipway. A source that is neither an app nor a
  person at the screen, such as an import, is `unknown`. Other kinds of event are left out. A body that is no list of events,
  or in which one of these four kinds lacks what it needs, is `malformed` as a whole.

**The question** is `changedContacts(since, properties)` of the HubSpot client: the contacts changed since a moment, oldest
change first, up to 200 with each call.

- HubSpot's search ends at 10,000 results, so each page is a new search from the time of the last contact before it. There is
  no limit to how many contacts come, unless more than about 9,800 of them share one time: that ends in HubSpot's refusal.
- HubSpot's search is some seconds behind. So the last page comes with the moment to ask from the next time, a minute before
  this question was asked. A contact changed in that minute may therefore come twice, in this answer and the next. So may one that
  changes again while the pages are read.
- When more than a page of contacts share one time and some of them change or go away between the pages, the others move up.
  Then those of that time are read again from the first. If it happens to them a second time, the next question begins at their time.
- A deleted or merged-away contact never comes this way. Only a webhook tells of it, or reading the contact by its id.
- A refusal ends the question with the usual error. The pages before it are good; the moment for the next time did not come.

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
  incident, except while `stripe_customer_id` itself is missing in HubSpot (see Removed fields).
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
- The permissions gate asks for read and write access to both the objects and the schemas of contacts and deals.
  Setup needs schema write access to create the fields that hold Stripe ids.
- The dry run lists up to 20 of the newest records, and with them the older customers they bring along: the one who paid
  a listed payment, and the one whose contact a listed customer shares. It writes nothing. `src/golive/preview.ts` plays the
  steps of the sync on what HubSpot holds, so keep the two alike. For a contact or deal that is there already it names
  every mapped field that would change, with its value now and afterwards, emptied ones included. A payment in a currency
  that HubSpot's `deal_currency_code` does not offer counts as one that would fail.
- A contact can name a customer that this Stripe account does not know, left by an earlier connection or typed by hand. A
  listed customer with its email shares that contact, as in the sync. The unknown one is not listed and nothing is written.
- The dry run reads contacts by Stripe id and by email and deals by payment id, each in one batch, so it sees changes while
  search is still behind, and asks once which currencies HubSpot offers. An older customer that is not among the newest hundred
  costs one call to Stripe, and at most two to HubSpot when it is only found through a shared contact. Finding that Stripe
  does not know a customer costs that one call too.
- The test run writes the records that the dry run listed (their ids are in its evidence) and no others, with the same
  handlers that real events use. For each object type it reads the links together, reads back the records by HubSpot id in
  one batch and compares every field. For a customer deleted in Stripe it expects the mark only on a contact that still has
  that customer's id: elsewhere nothing is written. A missing result or a refused record fails the test run and names the record. After
  go-live a payment refused for its currency follows the usual retries and raises a `GAVE_UP` incident without holding up
  other payments.
- A listed customer can turn out to share the contact of an older one that the dry run could not know of. The test run then
  stops before it touches that contact, and the checklist goes back to the dry run, which now finds it.
- The test report shows the details of the dry run that counts, of every run that failed, and of every earlier dry run: once a
  test run has written, only that one knows what the contacts held before.
- Going live runs the four read-only checks once more. If one fails, the checklist goes back to that gate.
- The checks' own failed calls are reported by the gate and raise no incident.

- The mapping document, test report and runbook are HTML pages written from the database at the moment they are
  opened. They are drafts until go-live. The runbook's advice is the answer of the diagnosis rules themselves.
  It never speaks of the demo's switches.
- The test run also stores what Stripe's event log still has from before the customer connected: customers added and
  changed, and payments, the newest 100. They are there to name records (see Replay): no job is queued for them, they
  are no evidence, and they do not count as the last event received. Stripe's log goes back 30 days. They are stored
  without an event id, so a webhook of one of them that Stripe delivers late is accepted and synced, not taken for a repeat.

## History import

`createHistoryImport(deps)` in `src/history/import.ts` brings in the customers and then the payments that Stripe has. `start`
and `stop` set its state; `step` queues the next page when it is time for one, and has to be called again and again. No page,
web call or loop does that yet.

- **What it does itself** is list Stripe's records, newest first, and queue the ones without a link. The ordinary jobs bring
  them over, so everything under Sync rules holds. A record that has its link is not written again, except a payment from
  the go-live test run: a test run that broke off can have left its deal without a contact. Only a live customer's import
  starts.
- **One page at a time:** the next page waits until no job of the customer waits or runs, whatever brought it, and no
  connection is on hold. So a payment that comes in goes to HubSpot before the next page is queued. A page is saved in the
  transaction that queues it, so a stop anywhere loses nothing, and all the import knows is in its row.
- **Size of a page:** as many records as fit when each takes 20 calls to HubSpot and the customer makes no more than 80 in ten
  seconds, everything else it does counted. That is four at most. The other 20 calls stay free for what comes in meanwhile.
- **Two customers with one email** never share a page, so the newest one's details stand on the contact, also after a stop.
- **Done** counts records that are in HubSpot, page by page: the page in the queue is not in it yet, and
  neither is a record that never got in, or a payment that did not succeed. Records that came in since the connection are,
  if they are in Stripe's list when the import gets there.
- **A customer deleted in Stripe while it marks the place:** the one before it in the page does, and with none left the import
  begins at the top and counts again, without writing anything twice.
- **Stripe refuses the list:** it tries again after a pause that grows. After three failures in a row, or a refused key, the
  connection is paused as for any job, and the import goes on when it is active again.

`npm run test:import` plays the full size, 2,000 customers and 1,500 payments, in some minutes. It prints the time per record in
the first and the last tenth, and fails when the last is more than twice the first. The normal tests play the same with 200
and 150, without the time. They also run the import in a process of its own, over real web calls to the simulators, which the
operating system kills three times (`tests/history/killed.test.ts`). It ends with the same records as one that nobody stopped.

### 50,000 records and 20 interruptions

`npm run score -- --import 50000 --seed 7` makes an invented company with that many old records, half of them customers, takes it
through the whole go-live checklist and imports them. Every ninth customer has the email of an earlier one, every twentieth has none, every
sixth payment was refunded in part or whole, and one more customer with a payment was deleted in Stripe.

- **20 interruptions**, one at a random moment in each twentieth of the records. The import is asked to stop, or it breaks off before one of
  its own calls or transactions, or the worker stops in a job, as in the stories: each at least three times. After each one a new
  worker goes on, with nothing but the database. With fewer than some 100 records there are too few pages for all of them. Fewer
  than 13 are refused before any database is made, because the company would have no customer to delete.
- **It fails**, with exit code 1, when a record is lost, doubled or different, a job is left, an incident is open or has
  another cause than a stopped worker, an interruption was not played, or the import began again at the top of Stripe's list.
  An import that makes no page for an hour of simulated time is given up as failed, also in the middle of an interruption.
- **It prints** how far it is, each interruption, how long it all took on this PC and in simulated time, and the most memory that its own
  process used. For the first and the last tenth it prints the time for each record, with what the simulators took and what the
  sweep and the tick took apart. A slow last tenth does not make it fail. The same seed and size play the same import.
- **What does not grow** is the sweep and the tick, which run every five seconds and not once for each record. Indexes lead them to
  the newest call to each provider, the calls not read yet, the jobs that are not done, the last job of a record that was given up
  on, the oldest last write of the links and the links with a field to read again (`tests/db/many-records.test.ts`).
- **What grows** is what the tick does with the stored webhooks: it goes through all of the customer's every time, and an import
  brings none. While a mapped field is missing in HubSpot, or was made anew after the oldest link's last write, the look every 30
  seconds also goes through all the links of that kind.

## Replay

- An incident keeps the Stripe ids of the records it touched. While a connection is paused, that includes every record
  waiting for it. A worker that stopped during a test call touched none, so there is nothing to replay (`409`).
- Replaying queues those records again. Each job reads the record from Stripe as it is now and writes to the same HubSpot
  record, so a replay is safe at any time, before the cause is fixed included.
- **Recovering** means that a replay is under way and nothing is known to stand in its way. When Slipway knows of nothing, it asks
  HubSpot first for its contact fields, and for its deal fields when a payment is replayed: two calls at most, which are not kept. A
  payment needs the contact fields too, because it writes its customer when that is not in HubSpot yet. While the customer is not
  live, a connection is paused or on hold, HubSpot does not take the call or a field is missing, the incident stays open.
- HubSpot is asked also while its connection waits out an outage or a rate limit, because that may be over since the last call. When
  it answers, the connection is no longer paused or on hold, as after a test call that got through, and the replay goes at once.
- **Each replay is kept with its time and how it ended,** once the tick knows: every record got through, or how many did not and why. That
  is when one was given up on again, or waits for what trying again does not bring: go-live, a new login or key, an answer, the end
  of a rate limit, a removed field. What waits goes in by itself after that, and the incident closes without a second replay. What
  was said of the first one stays. Activity has a line for each that ended.
- The Incidents page and the runbook's "What needs attention" say whose each record is: a payment's amount, currency and
  customer's name, a customer's name. This comes from the newest event stored about the record (`src/golive/records.ts`),
  so no provider is called. The amount is what was paid, also after a refund. A payment without a customer says so. A
  record without a stored event, or a customer without a name, is shown by its code alone.

## The demo server

It runs on a free plan (512 MB, a tenth of a processor, a database that must not be talked to for nothing), so
`src/demo/loop.ts` asks the database only when there can be something to do:

- **After a change or a job**, for 20 seconds: the queue on every beat of 250 ms, as nearly everything that waits for a
  time of its own is due by then. A tick and a look at the queue every five seconds find the rest: a lease that ends, a job that
  waits a minute for a removed field. A sweep goes with the tick until one has seen the newest event in the simulated Stripe,
  and once a minute after that. After one without an answer the next two follow at once.
- **At rest**, two minutes after the last change or job, or **away**, a minute after the visitor's last request: one tick and
  one look at the queue every 30 seconds. What comes due meanwhile goes out within a minute, and at once when the
  visitor comes back or changes anything.
- **Away, and jobs were tried that will get in**: one look at the queue every five seconds until none has run for 20 seconds,
  because the rest wait for a retry or for an outage's test call.
- **Away with a fault on that no job gets past** (expired login, rate limit, outage, field removed), one job at most in
  each round: nobody but the visitor ends a fault, so the same jobs fail again, for as long as an hour.
  With a removed field a customer's job that came back late takes its turn among the payments that fail.
- `GET /api/lab` answers from memory until the loop or a change has done something.
- **Without visitors** there is no transaction at all.
- A page whose tab is not looked at asks for nothing, so its visitor counts as away and the server can go to sleep.

So a visitor who left costs at most 30 transactions a minute, with one exception: records that were still waiting and can
arrive. They do not wait for a cheaper moment, and a minute in which they arrive costs more, about 14 transactions for a
payment. It ends when the last one is in; after that it is under 30 again. Two ways to it are known: leaving within a
minute of putting a removed field back, and leaving with `timeout_after_success` on, where every write fails once first and
three failures in a row pause HubSpot for 15 seconds. Counted from the visitor's last request:

| Left with | Last record in HubSpot | Before the loop rested | Busiest minute, transactions |
|---|---|---|---|
| Timeouts on, 3 new customers with a payment each | 110 s | 85 s | 175 |
| The same with 12 | 305 s | 275 s | 550 |
| Timeouts on, 12 payments of a known customer | 150 s | 125 s | 323 |
| A removed field just put back, 12 payments | 90 s | 65 s | 166 |

At most 30 visitors at once (`MAX_SANDBOXES`); each keeps the place for its hour.

Measured on a development PC on 27 December 2026, with the invented company's 11 customers and 8 payments, and without what
TLS adds to the bytes:

| One visitor's hour | Transactions | MB sent out by the database | Such hours in 5 GB |
|---|---|---|---|
| Goes live, ten minutes on Break it with a fault, a customer and a payment in each, then leaves | 4,100 | 1.0 | about 5,000 |
| The same for twenty minutes, and the page stays open and looked at for the whole hour | 7,300 | 2.5 | about 2,000 |

| Asked for | Round trips to the database |
|---|---|
| Refresh of Connections / Go-live / Incidents / Score | 6 / 8 / 4, and up to 2 more once an incident lists a record / 0 |
| Refresh of Break it | 6 when something happened since the last one, otherwise 0 |
| A new visitor's customer | 36 |
| Checks: credentials, permissions, required fields, mapping | 36, 48, 36, 84 |
| Checks: dry run, test run, sign-off, live | 132, 841, 25, 135 |
| One payment | 6 for the request and 68 to bring it to HubSpot |

The dry run and test run figures are measured for checks run back to back on the new demo customer, with the
four existing contacts still outside the simulator's ten-second search window. Each check reads its payment mapping
once for the preview or comparison. From setup through live this takes 72 HubSpot calls, under the
budget of 90 in one ten-second window. The test in `tests/golive/checks.test.ts` counts them at the transport.

## The lasting customer

With three settings the server also keeps one customer on real test accounts, over real web calls (`src/demo/lasting.ts`).
Without them it is the demo alone. It has been tried against the simulators behind web servers, and on no real account yet.

| Setting | What it is |
|---|---|
| `STRIPE_SECRET_KEY` | The secret key of a Stripe sandbox, `sk_test_` or `rk_test_`. Anything else stops the start, also when the others are missing. A restricted key needs `customer_read`, `payment_intent_read`, `charge_read`, `event_read` and `webhook_write` |
| `HUBSPOT_TOKEN` | The token of a HubSpot test account with the eight scopes of the permissions check |
| `PUBLIC_URL` | Where the internet reaches this server. Stripe calls `/webhooks/stripe` there. Not needed on Render, which sets its own `RENDER_EXTERNAL_URL` |
| `STRIPE_API_URL`, `HUBSPOT_API_URL` | Only for a trial: a simulator behind a web server, called instead of the real one |

They come from the environment, and spaces and line breaks around them are cut off. On a developer machine `npm start` adds
what a `.env` file in the checkout sets and the environment does not; the Docker image, the tests, the score and every other
command do not read that file. With some of the three missing a log line says which, and the server starts without this customer.

- **One customer:** its id is fixed and it has no `expires_at`. A server puts the keys of its start on file when it begins to work
  for the customer.
- **One server works for it at a time.** It keeps one transaction open that holds a lock in the database. A server beside it, as
  during an update, only stores the webhooks it gets, which the working one finds within 30 seconds, and looks every 20 seconds
  whether the lock is free. It is free as soon as the working server has stopped, by itself or not, or the database has heard
  nothing from it for 30 seconds. A server that woke up after such a silence makes no call before it has the lock again. What
  it still had under way, such as Stripe's answer to a registration, changes nothing of what the other one put on file, and each
  server takes jobs under a name of its own, so it leaves alone what the other one is running.
- **What is on file is encrypted** with a key made from the Stripe key, so there is no further secret to keep. With another Stripe
  key it cannot be read any more, and Stripe is asked for a new signing secret.
- **Set-up** looks at the permissions, makes our fields in HubSpot, sets the customer live and registers the webhook address, in
  that order. It runs beside everything else and is tried again after 20 seconds, then twice as long each time, five minutes at
  most. While a permission is missing the log names it as the provider does, and the set-up is not done; once it is granted the
  next try finishes it. The first try looks at every permission. A later one asks Stripe only for those it has not seen, up to
  the first that is refused, and the log says of the rest "not looked at again". There is no checklist: this customer has no
  page, and starting the server with its keys is the word to go.
- **One registration at Stripe.** Stripe tells a signing secret once, so a registration for our address whose secret is not on file
  is deleted and made anew. A lost answer is asked for again under the same idempotency key. A registration that is on file, for the
  same address and enabled, is kept. Two servers with databases of their own must not share an address and a Stripe account.
- **Change the Stripe key and the public address one start at a time,** or delete the old registration at Stripe yourself. After
  another key the old registration is known by its address only, and after another address by what is on file, which the new key
  cannot read. So when both changed before the same start, two registrations stay there.
- **What stopped is tried again** at every start and once an hour (every 55 minutes) while the server runs, until it gets through: a
  connection that is paused for a refused key or permission, and each change that was given up on, for one try. A try of a payment
  costs some ten transactions and two calls to Stripe, so many of them make that minute dearer. When a set-up finishes that
  waited for a permission, this happens within 30 seconds.
- **When someone changes the signing secret at Stripe,** the sweep brings the changes in, half a minute later. To put it right, delete
  the registration at Stripe and start the server again.
- **Webhooks:** the signature is checked over the body as it came, up to 256 KB, before the database is asked for anything. Until
  there is a signing secret the answer is `503`, and Stripe sends the event again.
- **Its own loop:** a sweep, a tick and a look at the queue every 30 seconds, and a look at once after a webhook and when a retry is
  due. Nothing of it runs in the visitors' loop, so accounts that do not answer keep no visitor waiting. At rest it makes
  20 transactions and two calls to Stripe a minute, and at most 30 and four with an account that does not answer or refuses, the
  hourly try of one payment included.
- **Its calls are kept for 30 days,** some 2,900 a day at rest. Older ones are deleted, 1,000 at most in 30 seconds. What the
  diagnosis has not read yet stays, and of each provider the newest call and the newest that was answered or refused. An index
  leads the tick to the unread ones, so it does not go through the others.
- **After a stop or a sleep** the first sweep finds what changed meanwhile, as far back as Stripe keeps its events (30 days).
- **No page or API route shows it**, its incidents included. The log says when it is set up and what fails, by the kind of error
  only. It has one line when an incident opens, with its cause and the provider ("incident GAVE_UP at HubSpot opened"), and one when
  it ends. One that stays open or is tried again adds none, and a server that begins to work names once each that is still open.
  No line names a record or a person.

## Hosting

Not online yet. `render.yaml` holds the settings: one web service on Render's free plan in Frankfurt, which runs the image
that `ci.yml` keeps of each commit on `main` whose checks passed, so nothing is built there. The database is on Neon's free
plan. `infra/render-and-neon.md` says how to put it online, take it down and put it back.

- **Sign-in:** the server gets one address, Neon's direct one with the owner role. It uses that role for the migrations and
  `slipway_app`'s password at start, signs it out, and works as `slipway_app` only.
- **Health check:** `/`, the first page, a file. It asks the database nothing, so the database can sleep.
- **The limit on changes** (30 in ten seconds) counts by the address in the header that `VISITOR_ADDRESS_HEADER` names,
  which the gateway before the server must overwrite: `cf-connecting-ip` on Render, `x-visitor-address` on AWS. When it is
  not one plain address, the connection's own counts, which is the gateway's, so such visitors share one limit.
- **Online by itself:** the last job of `ci.yml` asks Render, through its deploy address (the secret `RENDER_DEPLOY_HOOK`), to
  run the image of exactly that commit. Only a push to `main` whose checks passed gets there. Without the secret it says so and
  stays green; a refusal, or no answer, makes the run fail.
- **An update** starts the new server beside the old one, which keeps its visitors until Render sends their requests to the new one.
  Then the page says that the demo has ended and starts another: within half a second on Break it, two on Connections and
  Incidents and ten on the first page, Go-live and Score, which go on showing the old demo until then. A minute later
  Render stops the old server with `SIGTERM` and gives it 30 seconds. It answers what it is answering, cuts off after
  10 seconds what does not end, deletes its visitors' customers, and ends after 25 seconds at the latest.
- **AWS:** the Terraform files in `infra` are written and validated, and not running. Only a person can start `deploy.yml`.

## The score

`npm run score -- --faults 50 --seed 7` plays seeded worlds, five faults each, one at a time, at the rhythm the
demo server has while something is going on (a sweep and a tick every five seconds). After each fault everything must
settle, every record must match (of a deal every field of the mapping, the fixed values and its contact), and the product
must have named the right cause, side and provider with no incident of another cause. `--world <seed>` plays one world again. `npm run score:nightly` injects 500 and records the run in `score/history`.

Some edits empty a last name, a phone or an address in Stripe; HubSpot may then not have a value that the customer had before.

What it does not cover: trouble at Stripe itself, two faults at once on one customer (the pairs and the stories do), and an
email changed to one that another contact already has. Several customers side by side are covered by
`tests/scenarios/two-visitors.test.ts`.

A stopped worker (`worker_crash`) stops during the next job it gets. In the score and the stories that is before any one of
the job's provider calls or database transactions, chosen from the seed; in the demo it is before the first of them. Nothing
it would have done after that happens. Where it stops, the job stays `running` until its lease ends, except for a probe that
was already let go of. `createWorld({ stopHere })` picks the point.

## Two faults at once

`npm run score -- --pairs 200 --seed 7` plays pairs: two different faults on a new customer, the second switched on while the
first is on, put right in either order, with work in between. It prints how often each cause was named. A pair passes when
both causes are named with the right side and provider, no incident has another cause and every record matches.

A fault that was put right before it touched anything cannot be named: with every call to HubSpot refused, nobody meets the
field that is missing behind it. Nor can two that look like something else: an outage in which fewer than three calls failed,
and lost answers followed by an outage without any answer in between, which is how an outage can begin. Such a pair passes and
is listed with the reason, after a check of the calls, webhooks and jobs that Slipway stored. Any other fault that was not
named fails the pair, and the command exits 1.
`--pair <seed>` plays one pair again.

How the diagnosis tells lost answers from an outage: an answer that is no server error, "not found", a refused login and a call
refused with 402 or 423 included, shows that HubSpot is up, so timeouts beside one are `AMBIGUOUS_TIMEOUT`. An answer that could
not be read, or one with any other status that has no class, shows nothing: a gateway in front of HubSpot can give it. With
nothing but timeouts it waits a minute for an answer. When a worker stopped while it held the test call, nobody asked HubSpot: the minute starts again once that call
is taken back, so an outage that shows as nothing but timeouts is then named a good minute later.

## Random stories

`npm run score -- --stories 1000 --seed 7` plays random stories. A story is one new customer and 5 to 20 random steps:
records added, changed, paid, refunded and deleted, faults switched on and off (at most two at once), workers stopped.
Then every fault is put right. The story passes when the world comes to rest with nothing lost, duplicated or mismatched
and no job `ready`, `running` or `dead`, a dead job whose record a later job brought over included. Which causes were
named is not judged. A story that failed is printed with its seed and its steps, and the command exits 1; `--story <seed>`
plays it again step for step. 25 stories run with the normal tests.

What the stories leave out is printed with every result: an email changed to one that another contact has, changes made in
HubSpot.

## Fault to cause

See `FAULT_TRUTH` in `src/core/types.ts`. Diagnosis must reach the same cause and side from evidence alone.
