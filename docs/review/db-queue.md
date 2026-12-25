# Review: database and queue

Scope: `migrations/001_init.sql`, `src/db/**`, `src/queue/**`, `tests/db/**`, `tests/queue/**`, against the
"Database" and "Queue rules" sections of `SPEC.md`. Reviewed 2026-12-25, no source file edited.

**Surviving findings: 0 high, 3 medium, 5 low.**

## What was read

- Read fully: `migrations/001_init.sql`, `src/queue/jobs.ts`, `src/db/pool.ts`, `src/db/migrate.ts`,
  `tests/helpers/db.ts`, `tests/db/rls.test.ts`, `tests/queue/jobs.test.ts`, `SPEC.md`, `CLAUDE.md`,
  `docs/provider-notes-db.md`.
- Skimmed: `src/db/embedded.ts` (start and stop of the local server; not reviewed for defects),
  `src/main.ts`, `infra/README.md` lines 156 to 164 (only to see which database role a deployment uses).
- Appeared during the review, read once: `migrations/002_sync.sql` (adds columns to `connections`,
  `inbox_events` and `attempts`; no new table, policy, grant or function, so it changes no finding here).
- Not reached: `src/core/types.ts`, the callers of the queue (`src/sync` did not exist yet, so what a worker
  does when `fail` throws is unknown), `infra/*.tf`.
- Existing test suites were not run. Experiments were two scratch scripts outside the repo, against a
  throwaway database from `createTestDb`, dropped afterwards. Findings 1, 2, 3 and 4 were reproduced there;
  5 to 8 are from reading only, and say so.

## Medium

### 1. `fail` and `reapExpired` throw a unique-index error when an enqueue for the same object overlaps them (author's first named race: confirmed)

- Where: `src/queue/jobs.ts:118-122` (`fail`) and `:138-144` (`reapExpired`).
- Scenario: job J for `customer:A` is `running`. The receiver opens a transaction, enqueues `customer:A`
  (a new `ready` row, no conflict because J is `running`) and has not committed yet. `fail(J)` runs:
  `dropReadyTwins` does not see the uncommitted row, the `update ... set state = 'ready'` waits on it, the
  receiver commits, and the update fails with `23505 jobs_one_ready_per_object`. The window is the whole
  life of the receiver's transaction after its insert, not only the gap between the two statements.
- Measured: `fail()` threw 23505 and J stayed `running`, `locked_by = 'w1'`. For `reapExpired` with two
  stuck jobs and an overlapping enqueue for one of them, the call threw 23505 and **neither** job was
  returned (one transaction for the whole batch). A second reap a moment later returned both.
- How bad: nothing is lost or run twice. After a thrown `fail`, J sits `running` for a full lease and blocks
  its object until the reaper takes it; the new ready job is then deleted as its twin and J runs again. A
  thrown reap delays every stuck job of every tenant until the next reap that does not overlap an enqueue.
  It becomes worse only if the worker loop does not survive an exception from `fail` (caller not written yet).
- Smallest fix: retry the transaction on that one error, in both functions. On the second pass
  `dropReadyTwins` sees the now-committed twin.
  `for (;;) { try { return await withSystem(...); } catch (e) { if (e.code !== '23505') throw e; } }`
- No test covers it: `tests/queue/jobs.test.ts:110-123` adds the twin before the reap starts.

### 2. A job whose worker dies or hangs every time is retried for ever (author's second named case: confirmed)

- Where: `src/queue/jobs.ts:139-144`. Only `fail` moves a job to `dead`; `reapExpired` always sets `ready`.
- Measured: 9 rounds of claim then reap left the job `ready`, `attempts = 9`, `last_error = 'lease expired'`
  (`MAX_ATTEMPTS` is 5).
- Scenario: a handler crashes the process, or a provider call hangs past the lease. The job comes back one
  lease later, each time. It never reaches `dead`, so "after the last attempt the job is dead with its last
  error" (SPEC) does not hold and nothing downstream sees a dead job to report.
- How bad: no record lost or duplicated. Each round holds one worker for a lease, blocks every other job of
  that object while it runs, and deletes any newer ready twin at each reap. With as many such jobs as
  workers, the queue stops for all tenants, since claiming is global.
- Smallest fix, in the last statement of `reapExpired` (and skip `dropReadyTwins` for the rows going dead):
  `set state = case when attempts >= ${MAX_ATTEMPTS} then 'dead' else 'ready' end`

### 3. Claim order among jobs enqueued at the same instant is decided by a random UUID, so a seeded run does not repeat

- Where: `src/queue/jobs.ts:69` (`order by j.run_at, j.created_at, j.id`) with `migrations/001_init.sql:67`
  (`id uuid default gen_random_uuid()`).
- Scenario: under a simulated `Clock` many jobs share one `now`, so `run_at` and `created_at` tie and `id`
  decides. Measured: 6 jobs for 6 objects enqueued at one instant, then claimed one by one; in 5 rounds of 5
  the claim order differed from the enqueue order, and from round to round.
- Wrong result: the same seed processes objects in a different order each run, so a fault that is injected by
  call count or by time lands on a different object. `CLAUDE.md` gives repeatable seeded runs as the reason
  for the `Clock` and `Transport` rules; this breaks it one level down.
- Smallest fix: `seq bigint generated always as identity` on `jobs`, and `order by j.run_at, j.seq`.

## Low

### 4. Tenant isolation holds only while no `slipway_app` connection has `app.system` on outside `withSystem`

- Where: `migrations/001_init.sql:162` (policy `system_all`, granted to every role) and `src/db/pool.ts:20`.
- `slipway_app` can set `app.system` itself, and the two policies are permissive (OR). Measured: on a
  one-connection pool, `select set_config('app.system', 'on', false)` once, then `withTenant(A)` reading
  `jobs` returned 2 rows, 1 of them tenant B's. Before the `set_config` it returned 1.
- No code does this today: `set_config` appears only in `pool.ts`, both times transaction-local, and
  `withSystem` is called only from `src/queue/jobs.ts`. So this is not a leak now. It is one the first time
  a request handler uses `withSystem`, or anyone writes `false` as the third argument, and no test fails.
- Smallest fix: `create role slipway_worker`, `create policy system_all ... to slipway_worker`, and give the
  worker its own pool. A setting on a `slipway_app` connection then changes nothing.
- Checked and refuted on the way: with `app.system` on, `slipway_app` still gets `permission denied for
  schema lab`; it has no `usage` on `lab`, no `create` on `public`, no `select` on `schema_migrations`.
  There is no view, and the only function is the audit trigger. Cross-tenant insert and update are refused
  (`using` doubles as the check).

### 5. A new event cancels the backoff of a failing job (from reading, not run)

- Where: `src/queue/jobs.ts:42`, `run_at = least(jobs.run_at, excluded.run_at)`.
- Scenario: a job has failed three times and is `ready` with `run_at` 4 s ahead. Stripe sends two more events
  for that customer. Each enqueue sets `run_at` to now, the job is claimed at once, and attempts 4 and 5 are
  used within the same second: `dead`, where the backoff would have waited out a short fault.
- Smallest fix: `run_at = case when jobs.attempts > 0 then jobs.run_at else least(jobs.run_at, excluded.run_at) end`.

### 6. `now()` in SQL (from reading)

- `src/queue/jobs.ts` has none; `jobs.created_at` has no default. The rule holds for the queue.
- `migrations/001_init.sql:22`, `:34`, `:46`: `created_at ... default now()` on `tenants`, `connections`
  and `mappings`; `src/db/migrate.ts:12` the same on `schema_migrations` (harmless there). No insert into
  those three tables exists in `src` yet, so nothing relies on the default today. A lab world that creates
  tenants under a simulated clock and omits the column gets wall-clock time mixed with simulated time.
- Smallest fix: drop the three defaults, as `jobs.created_at` already does.

### 7. Tests that would still pass with the rule removed (from reading)

- `tests/db/rls.test.ts:26-32` and `:42-48`: only `tenants`, `links` and `audit_log` hold rows. For the other
  seven tables "zero rows are visible" is true of an empty table, and the "tenant A reads its own" check
  looks at `links` and `tenants` only. A wrong `tenant_isolation` policy on `jobs`, `connections`,
  `inbox_events`, `attempts`, `incidents`, `gate_results` or `mappings` passes. Fix: one row per tenant in
  every table, and loop both checks over the table list.
- `tests/queue/jobs.test.ts:58-64`: passes with `for update skip locked` deleted, because the advisory lock
  at `jobs.ts:57` already runs claims one at a time. Nothing tests the SPEC's `SKIP LOCKED` (a claim that
  meets a row locked by an open enqueue).
- `tests/db/rls.test.ts:69-70`: `rejects.toThrow()` with no pattern passes on either the revoke or the
  trigger, so the revoke at `001_init.sql:167` is untested; `TRUNCATE` on `audit_log` is not tested either.
- No test connects as `slipway_lab`: that it can read `lab.fault_log`, and that it cannot write product
  tables, is unchecked.

### 8. Both login roles keep a password that is in the repository (from reading)

- Where: `migrations/001_init.sql:12` and `:15`. The comment says to change them after migrating; nothing
  does (`infra` has no such step, and `infra/README.md:160-162` says creating the roles in the cloud is not
  covered). `slipway_lab` with that password reads the answer key and, with `app.system` on, every tenant.
- Needs network access to the database, hence low. Smallest fix: create the roles `nologin` in the migration
  and set login and password in the deploy step.

## Looked at and not raised

- Two claims for one object, or one job claimed twice: the advisory lock is taken in its own statement, so
  the claiming statement's snapshot is taken after the previous claim committed. Holds.
- Enqueue against a job being claimed: the `on conflict` either waits for the claim and then inserts a new
  ready row, or lands before it and the claim skips the locked row. No event is dropped.
- Enqueue against `dropReadyTwins` deleting the same ready row: the enqueue waits, then coalesces into the
  job that went back to ready. No loss (but see finding 5 for what it does to `run_at`).
- `complete` or `fail` from a worker whose job was reaped and re-claimed: refused by `locked_by`. Tested.
- A lease shorter than a healthy handler runs the object twice at once. That is the SPEC's stated reason for
  idempotent handlers; there is no heartbeat, so the lease must exceed the slowest provider timeout.
- Not verified, not counted: `create table if not exists schema_migrations` (`migrate.ts:12`) runs before the
  table lock, so two runners starting on an empty database at the same moment may collide once.
