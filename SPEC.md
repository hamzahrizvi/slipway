# Slipway: technical contract

`PLAN.md` says what is being built and why. This file says how the parts fit. Shared types are in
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
| `src/providers` | product | Stripe and HubSpot clients over a `Transport`, webhook signature checks, error classification |
| `src/mapping` | product | Apply and validate a `MappingDoc` |
| `src/diagnosis` | product | `diagnose(evidence)`: coded rules from evidence to findings |
| `src/sync` | product | Receiver, job handlers, sweep, connection health (built after the above) |
| `src/golive` | product | Checklist gates and exports (built after the above) |
| `src/api` | product | Fastify routes (built after the above) |
| `src/sim` | lab | Simulated Stripe and HubSpot |
| `src/faults` | lab | Fault layer and the answer key |
| `src/score` | lab | Scenario runner and the invariants (built after the above) |
| `web` | UI | React app |
| `infra`, `.github` | ops | Terraform, Dockerfile, CI |

Product code never imports lab code and never reads the `lab` database schema.

## Database

Postgres. Migrations are plain `.sql` files in `migrations/`, applied in name order.

Two roles: `slipway_app` (the product; row-level security applies; no access to schema `lab`) and
`slipway_lab` (simulators, fault injection, scoring). Every product table has `tenant_id uuid not null` and a
policy `tenant_id = current_setting('app.tenant_id', true)::uuid`, with a second policy letting the system
context (`current_setting('app.system', true) = 'on'`) see all rows so the worker can claim across tenants.

| Table | Purpose | Key points |
|---|---|---|
| `tenants` | One per customer | `id`, `name`, `created_at`, `expires_at` (sandbox tenants) |
| `connections` | One per tenant and provider | `status` (`active`, `paused_auth`, `paused_outage`, `disconnected`), `not_before` (rate-limit pause), encrypted secrets, `api_base_url` |
| `mappings` | Versioned `MappingDoc` per tenant and flow | unique `(tenant_id, flow, version)`, `active` flag, `flow_paused` |
| `inbox_events` | Every webhook received | unique `(tenant_id, provider, event_id)`; `disposition` (`accepted`, `duplicate`, `rejected`, `recovered`); raw body |
| `jobs` | The queue | `kind`, `object_key`, `state` (`ready`, `running`, `done`, `dead`), `run_at`, `attempts`, `locked_by`, `locked_at`, `last_error`; unique partial index on `(tenant_id, kind, object_key) where state = 'ready'` |
| `links` | Stripe id to HubSpot id | unique `(tenant_id, stripe_type, stripe_id)`; `synced_hash`, `synced_at` |
| `attempts` | Every outbound call | the `Attempt` type plus `tenant_id`, `job_id` |
| `incidents` | Open and past findings | `cause`, `side`, `provider`, `state` (`open`, `recovering`, `resolved`), `detected_at`, `resolved_at`, `summary`, `fix` |
| `gate_results` | Go-live checklist | `gate`, `passed`, `evidence jsonb`, `checked_at` |
| `audit_log` | Who did what | append-only: a trigger refuses `UPDATE` and `DELETE` |
| `lab.fault_log` | The answer key | readable by `slipway_lab` only |

## Queue rules

- **Coalescing:** at most one `ready` job per object. Enqueueing again for the same object keeps the existing
  job and takes the earlier `run_at`. Events are hints; the handler reads the truth from the provider.
- **One object at a time:** a `ready` job is not claimable while another job with the same `object_key` is
  `running`.
- **Claim:** `FOR UPDATE SKIP LOCKED`, oldest `run_at` first, skipping jobs whose connection is paused or
  whose `not_before` is in the future. Held jobs do not use up attempts.
- **Failure:** backoff with jitter, capped; after the last attempt the job is `dead` with its last error.
- **Lease:** a `running` job whose `locked_at` is older than the lease goes back to `ready`. Handlers are
  therefore idempotent.
- The current time is always passed in from the `Clock`, never `now()` in SQL.

## Sync rules

- Customer to contact: upsert keyed on the unique property `stripe_customer_id`. If no link exists and the
  mapping says `matchBy: 'email'`, adopt an existing contact with that email first.
- Payment to deal: only `succeeded` payment intents. Upsert keyed on `stripe_payment_intent_id`, stage
  `closedwon`, then associate the deal to the customer's contact. A refund updates the deal.
- A deleted Stripe customer marks the contact; it does not delete it.
- `auth` errors pause the connection and hold its jobs. `rate_limit` sets `not_before`. Repeated `server` or
  `timeout` errors open the circuit (`paused_outage`) and a single probe job closes it. A `validation` error
  naming a property pauses that flow only.

## Fault to cause

See `FAULT_TRUTH` in `src/core/types.ts`. Diagnosis must reach the same cause and side from evidence alone.
