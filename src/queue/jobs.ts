// The job queue, on Postgres. Every function takes the current time from the caller's Clock:
// there is no now() in this file's SQL.
import type { TenantId } from '../core/types.ts';
import { withSystem } from '../db/pool.ts';
import type { Sql, Tx } from '../db/pool.ts';

export const MAX_ATTEMPTS = 5;
export const BACKOFF_BASE_MS = 1_000;
export const BACKOFF_CAP_MS = 5 * 60_000;
const CLAIM_LOCK = 733102;

export interface Job {
  id: string;
  tenantId: TenantId;
  kind: string;
  objectKey: string;
  /** Counts this claim: 1 on the first run. */
  attempts: number;
  runAt: Date;
}

export interface EnqueueInput {
  tenantId: TenantId;
  kind: string;
  objectKey: string;
  /** Defaults to now. */
  runAt?: Date;
  /** Claimable even while the tenant's connections are paused. Only the outage probe sets this. */
  bypassHold?: boolean;
}

/**
 * Adds a job, or keeps the ready job that already exists for this object and takes the earlier run_at. A job
 * waiting for its next try keeps its own: otherwise a burst of changes would use up every try at once.
 * Runs in the caller's transaction (withTenant or withSystem), so it commits together with whatever
 * caused it, such as the inbox row. Returns the id of the ready job.
 */
export async function enqueue(tx: Tx, job: EnqueueInput, now: Date): Promise<string> {
  const [row] = await tx<{ id: string }[]>`
    insert into jobs (tenant_id, kind, object_key, run_at, bypass_hold, created_at)
    values (${job.tenantId}, ${job.kind}, ${job.objectKey}, ${job.runAt ?? now}, ${job.bypassHold ?? false}, ${now})
    on conflict (tenant_id, kind, object_key) where state = 'ready'
    do update set run_at = case when jobs.attempts > 0 then jobs.run_at else least(jobs.run_at, excluded.run_at) end
    returning id`;
  return row!.id;
}

/**
 * Takes the oldest due job of the tenants this worker serves and marks it running. Another tenant's job is
 * never touched, a probe included: only its own worker holds its credentials and its way to the providers.
 * Skipped: an object that already has a running job, every job of a tenant that is not live yet, and every job
 * of a tenant with a connection that is not active or whose not_before is still ahead (unless the job bypasses
 * the hold). A skipped job is not touched, so it uses no attempt.
 */
export function claim(sql: Sql, tenants: TenantId[], workerId: string, now: Date): Promise<Job | null> {
  return withSystem(sql, async (tx) => {
    // ponytail: one claim at a time, system-wide. Without it two workers could each take a different
    // kind of job for the same object in the same instant. Per-object locks if claiming ever shows up
    // as the bottleneck; the transaction is two short statements.
    await tx`select pg_advisory_xact_lock(${CLAIM_LOCK})`;
    const [job] = await tx<Job[]>`
      update jobs set state = 'running', locked_by = ${workerId}, locked_at = ${now}, attempts = attempts + 1
      where id = (
        select j.id from jobs j
        where j.tenant_id = any(${tenants}::uuid[]) and j.state = 'ready' and j.run_at <= ${now}
          and exists (select 1 from tenants t where t.id = j.tenant_id and t.live_at is not null)
          and not exists (
            select 1 from jobs r
            where r.tenant_id = j.tenant_id and r.object_key = j.object_key and r.state = 'running')
          and (j.bypass_hold or not exists (
            select 1 from connections c
            where c.tenant_id = j.tenant_id and (c.status <> 'active' or c.not_before > ${now})))
        order by j.run_at, j.seq
        limit 1
        for update skip locked)
      returning id, tenant_id as "tenantId", kind, object_key as "objectKey", attempts, run_at as "runAt"`;
    return job ?? null;
  });
}

/** False when the job is no longer this worker's (its lease expired and it was taken back). In the caller's transaction. */
export async function completeIn(tx: Tx, jobId: string, workerId: string): Promise<boolean> {
  const rows = await tx`
    update jobs set state = 'done', locked_by = null, locked_at = null
    where id = ${jobId} and state = 'running' and locked_by = ${workerId} returning id`;
  return rows.length === 1;
}

/** As completeIn, in a transaction of its own. */
export const complete = (sql: Sql, jobId: string, workerId: string): Promise<boolean> =>
  withSystem(sql, (tx) => completeIn(tx, jobId, workerId));

/** Delay before retry number `attempts`: doubles from the base, capped, then jittered into its upper half. */
export function backoffMs(attempts: number, rand: () => number): number {
  const ceiling = Math.min(BACKOFF_CAP_MS, BACKOFF_BASE_MS * 2 ** (attempts - 1));
  return Math.round(ceiling / 2 + rand() * (ceiling / 2));
}

// A job going back to ready takes the place of a newer ready job for the same object: both would do the
// same work (the handler reads the truth from the provider) and only one ready job per object may exist.
// The upsert comes first because a delete alone does not see an enqueue that has not committed yet, and
// the move to ready then broke jobs_one_ready_per_object. The upsert waits for that enqueue, and from
// then until our commit it holds the object's ready slot, so a later enqueue waits for us and coalesces.
// ponytail: a receiver that enqueues two objects in one transaction while the reaper takes back the same
// two can deadlock with it, and Postgres ends one of them (40P01). Reap one job per transaction if seen.
async function dropReadyTwins(tx: Tx, jobIds: string[]): Promise<void> {
  const slots = await tx<{ id: string }[]>`
    insert into jobs (tenant_id, kind, object_key, run_at, created_at)
    select tenant_id, kind, object_key, run_at, created_at from jobs where id = any(${jobIds}::uuid[])
    on conflict (tenant_id, kind, object_key) where state = 'ready' do update set run_at = jobs.run_at
    returning id`;
  await tx`delete from jobs where id = any(${slots.map((r) => r.id)}::uuid[])`;
}

/**
 * Records a failed run. Back to ready after a backoff, or dead with the error once the last attempt is
 * used. `rand` gives the jitter; pass a seeded one where runs must repeat. Returns the new state, or
 * null when the job is no longer this worker's.
 */
export function fail(
  sql: Sql, jobId: string, workerId: string, error: string, now: Date, rand: () => number = Math.random,
): Promise<'ready' | 'dead' | null> {
  return withSystem(sql, async (tx) => {
    const [job] = await tx<{ attempts: number }[]>`
      select attempts from jobs where id = ${jobId} and state = 'running' and locked_by = ${workerId} for update`;
    if (!job) return null;
    if (job.attempts >= MAX_ATTEMPTS) {
      await tx`update jobs set state = 'dead', locked_by = null, locked_at = null, last_error = ${error} where id = ${jobId}`;
      return 'dead';
    }
    await dropReadyTwins(tx, [jobId]);
    await tx`
      update jobs set state = 'ready', locked_by = null, locked_at = null, last_error = ${error},
        run_at = ${new Date(now.getTime() + backoffMs(job.attempts, rand))}
      where id = ${jobId}`;
    return 'ready';
  });
}

export const LEASE_EXPIRED_LAST = `lease expired on the last attempt (${MAX_ATTEMPTS} of ${MAX_ATTEMPTS}): the worker died or hung`;

/**
 * Takes back these tenants' running jobs whose worker stopped: locked longer ago than the lease. They go back
 * to ready, due now, or end as dead when that run was the last attempt (a job that kills its worker every
 * time must not come back for ever). Returns their ids (evidence of a crashed worker).
 */
export function reapExpired(sql: Sql, tenants: TenantId[], now: Date, leaseMs: number): Promise<string[]> {
  return withSystem(sql, async (tx) => {
    const cutoff = new Date(now.getTime() - leaseMs);
    const stuck = await tx<{ id: string; spent: boolean }[]>`
      select id, attempts >= ${MAX_ATTEMPTS} as spent from jobs
      where tenant_id = any(${tenants}::uuid[]) and state = 'running' and locked_at < ${cutoff} for update skip locked`;
    const ids = stuck.map((r) => r.id);
    if (!ids.length) return ids;
    const retry = stuck.filter((r) => !r.spent).map((r) => r.id); // a job going dead leaves its ready twin alone
    if (retry.length) await dropReadyTwins(tx, retry);
    await tx`
      update jobs set locked_by = null, locked_at = null, run_at = ${now},
        state = case when attempts >= ${MAX_ATTEMPTS} then 'dead' else 'ready' end,
        last_error = case when attempts >= ${MAX_ATTEMPTS} then ${LEASE_EXPIRED_LAST} else 'lease expired' end
      where id = any(${ids}::uuid[])`;
    return ids;
  });
}
