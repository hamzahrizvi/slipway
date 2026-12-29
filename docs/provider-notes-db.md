# Notes: the database layer

What was found out while building `src/db` and `src/queue`, so nobody has to find it out twice.

## Local Postgres (`embedded-postgres` 18.7.0-beta.19, Postgres 18.7 as online, Windows x64)

- `npm run db:start` / `db:stop` / `db:migrate`. Data in `.pgdata/18`, port 54329 or the one in `.pgport`,
  superuser `postgres` / `postgres`. The server log is `.pgdata/18.log`.
- Up to version 19 beta the data was in `.pgdata` itself. A server that still runs from there is stopped by the next
  start or `db:stop`. Its files stay, so that an older commit still runs; nothing reads them any more, and everything in
  `.pgdata` but what begins with `18` or `finished-` can be deleted. A server of another version from another folder is named, not used.
- `initdb` takes the character set of Windows (WIN1252 here) unless told otherwise. A name in Chinese or with an emoji
  then never got past the inbox. `makeCluster` therefore says UTF-8, and the locale C, which every PC has.
- The package is used for `initdb` only. Its own `start()` keeps the server as a child of the Node process,
  pipes its output to the parent, and its `stop()` on Windows is `taskkill /f`. We start with the
  `pg_ctl` binary the same package ships: the server is detached and logs to a file. We stop with the signal that
  `pg_ctl stop -m fast` sends, a proper shutdown. Nothing inherits the caller's stdout, which is what made an early
  probe hang behind `| tail`.
- On Windows `npm ci` fails with EPERM while the server runs from `node_modules`, after it has deleted nearly everything
  else there, `pg_ctl` included. So `db:stop` uses no package: then `npm run db:stop` and `npm ci` once more put it right.
- npm 11 did not run the package's postinstall (symlink hydration). On Windows the server starts without it.
- With `DATABASE_URL_ADMIN` set (CI service container) nothing is started or stopped; that server is used.
- `startDb()` is safe to call from several processes at once: only one of them at a time starts or stops the server
  (`takeTurn`), and a start that comes during a stop waits for its end. The turn is a named pipe, a socket file elsewhere.
- `pg_ctl start -w` beside a server that is already up returns after 33 to 45 seconds with status 1. Run with `spawnSync`,
  it held the whole process for that long, once for each database a score run asked for. The connections made in between
  were answered at once, but when the process went on, their 30 seconds were over: `write CONNECT_TIMEOUT` after 100
  seconds, 4 times out of 4 with `npm start` beside it. Now `pg_ctl` runs beside, and only when no server is there.
- After a crash the server opens and syncs every file it has before it takes a connection: 104 seconds with 34 test
  databases, 5 with none. `pg_ctl -w` gives up after 60, so `startDb()` waits for as long as the server says it is
  starting. With its log in the data folder it waited 30 seconds more, as Windows keeps the log open.
- Windows starts each process of the server asleep. When the server is killed before it wakes one, that one sleeps for ever
  (nine stood on one PC, up to two days old): it keeps the port, and `postgres.exe` from being replaced. `db:stop` and a
  start after a crash end those of their own checkout.
- The test helper calls `startDb()`, so `npm test` leaves the server running. `npm run db:stop` stops it.
  Stopping writes out every new page first. With the 34 databases of a full run still there that took 60 to 112 seconds,
  longer than `pg_ctl stop -w` waits. So the stop first drops the databases the tests are done with (8 to 13 seconds in
  all) and then waits for as long as it takes. With `fsync=off` it still took 40 seconds. It also stops servers that a
  cut-off test left running from this checkout's `node_modules`. When a server refuses, it says so and ends with an error.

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
- Test databases: a template is migrated once per migration-file hash, then copied per test file. Before a database is made,
  its name goes on the list of the process that makes it (`.pgdata/finished-test-databases.txt.<process>`). Once that
  process is gone, however it ended, the next run or `db:stop` drops what is on its list. What cannot be dropped stays listed.
- Roles belong to the whole server. Two databases migrated at the same moment on a new one both made them, and one failed
  on `pg_authid_rolname_index`; `migrate` now tries that migration once more.
- `drop database` forces a checkpoint, which writes out the new pages of every other database first. Dropped as each
  test file ended, with a second full run beside it, that took up to a minute and held up the files making theirs. So
  a run leaves its databases (`tests/helpers/db.ts`). The next run drops them before its tests, or `npm run db:stop` does.
- The timed checkpoint does the same: started in the middle of a run it took 94 seconds to sync 6,658 files, and one
  `create database` stood still for over 50, with the lock on the template that the next ones wait for. The local
  server therefore has `checkpoint_timeout=1h` instead of 5 minutes.
- The online set-up test (`tests/db/hosted.test.ts`) needs a cluster of its own. `initdb` takes 7 to 12 seconds on a
  quiet PC and up to 108 beside two full test runs; copying a finished cluster takes 1.5 and 4 to 9. So
  `tests/helpers/empty-cluster.ts` makes one before the first run of a checkout and keeps it in `node_modules/.cache`.
- Measured on this PC with the claim lock removed: 8 workers claiming 8 different kinds of job for one object
  ran 1, 1, 1, 3, 6, 4, 8, 4, 7, 8 of them at once over ten rounds. `FOR UPDATE SKIP LOCKED` alone stops two
  workers taking the same job; it does not stop two jobs for the same object. The test repeats the round 8 times.
