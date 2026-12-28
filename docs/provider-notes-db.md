# Notes: the database layer

What was found out while building `src/db` and `src/queue`, so nobody has to find it out twice.

## Local Postgres (`embedded-postgres` 19.0.0-beta.20, Postgres 19.0, Windows x64)

- `npm run db:start` / `db:stop` / `db:migrate`. Data in `.pgdata`, port 54329, superuser `postgres` / `postgres`.
  The server log is `.pgdata/server.log`.
- The package is used for `initdb` only. Its own `start()` keeps the server as a child of the Node process,
  pipes its output to the parent, and its `stop()` on Windows is `taskkill /f`. We start and stop with the
  `pg_ctl` binary the same package ships: the server is detached, logs to a file, and `stop -m fast` is a
  proper shutdown. Nothing inherits the caller's stdout, which is what made an early probe hang behind `| tail`.
- npm 11 did not run the package's postinstall (symlink hydration). On Windows the server starts without it.
- With `DATABASE_URL_ADMIN` set (CI service container) nothing is started or stopped; that server is used.
- `startDb()` is safe to call from several processes at once: the loser of the start race sees the port answer.
- `pg_ctl start -w` beside a server that is already up returns after 45 seconds with status 1 and writes nothing to
  `server.log`. So `startDb()` starts one only when the port refuses; a busy server that takes over 2 seconds to answer
  is asked again. One that is on its way down (its `postmaster.pid` says so) is waited for and then started again.
- The test helper calls `startDb()`, so `npm test` leaves the server running. `npm run db:stop` stops it.
  Stopping writes out every new page first. With the 34 databases of a full run still there that took 60 to 112 seconds,
  and `pg_ctl stop -w` gives up after 60 and reports a failure while the server is still going down. So the stop first
  drops the databases the tests are done with (8 to 13 seconds in all) and then waits for as long as it takes. With
  `fsync=off` it still took 40 seconds.

## Row-level security

- The policy is `tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid`, not the bare cast.
  After a transaction that used `set_config(..., true)`, the setting reads `''` on that pooled connection,
  not null, and `''::uuid` is an error. With `nullif` an unset tenant sees zero rows instead.
- Tables are owned by the superuser, and RLS is forced, but a superuser still bypasses it. Product code must
  connect as `slipway_app`. `tests/helpers/db.ts` gives both: `sql` (app) and `admin` (superuser).
- The audit trigger is per statement, so it refuses UPDATE and DELETE even when RLS hides every row. It also
  refuses TRUNCATE. `audit_log.tenant_id` has no foreign key: deleting a tenant leaves its audit rows.
- Roles are cluster-wide; their dev passwords (`slipway_app_dev`, `slipway_lab_dev`) are in `001_init.sql`.

## Queue decisions worth knowing before writing a handler

- `enqueue(tx, ...)` runs in the caller's transaction, so it commits with the inbox row. `claim`, `complete`,
  `fail` and `reapExpired` take the pool and open their own system transaction.
- `claim` and `reapExpired` take the list of tenants the worker serves. An empty list claims nothing.
- Attempts are counted at claim. A held job is never claimed, so it uses none.
- A hold is per tenant: any connection of the tenant that is not `active`, or whose `not_before` is ahead,
  holds all of that tenant's jobs. A job enqueued with `bypassHold: true` (the outage probe) is exempt.
- "One object at a time" is per `(tenant_id, object_key)` across kinds. Claims are serialised by one advisory
  lock to make that hold under concurrency (marked `ponytail:` in `src/queue/jobs.ts`).
- A job going back to ready (failed, or reaped) replaces a newer ready job for the same object.
- `fail` takes a `rand` for the jitter; pass a seeded one in scored runs. The default is `Math.random`.
- Test databases: a template is migrated once per migration-file hash, then copied per test file. Databases
  left by a killed test run (`slipway_test_*`) are not cleaned up; stop the server and delete `.pgdata`.
- `drop database` forces a checkpoint, which writes out the new pages of every other database first. Dropped as each
  test file ended, with a second full run beside it, that took up to a minute and held up the files making theirs. So
  a run only lists the databases it is done with (`tests/helpers/db.ts`). The next run drops them before its tests, or
  `npm run db:stop` does.
- The timed checkpoint does the same: started in the middle of a run it took 94 seconds to sync 6,658 files, and one
  `create database` stood still for over 50, with the lock on the template that the next ones wait for. The local
  server therefore has `checkpoint_timeout=1h` instead of 5 minutes.
- The online set-up test (`tests/db/hosted.test.ts`) needs a cluster of its own. `initdb` takes 7 to 12 seconds on a
  quiet PC and up to 108 beside two full test runs; copying a finished cluster takes 1.5 and 4 to 9. So
  `tests/helpers/empty-cluster.ts` makes one before the first run of a checkout and keeps it in `node_modules/.cache`.
- Measured on this PC with the claim lock removed: 8 workers claiming 8 different kinds of job for one object
  ran 1, 1, 1, 3, 6, 4, 8, 4, 7, 8 of them at once over ten rounds. `FOR UPDATE SKIP LOCKED` alone stops two
  workers taking the same job; it does not stop two jobs for the same object. The test repeats the round 8 times.
