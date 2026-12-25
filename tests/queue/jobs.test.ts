import { afterAll, beforeAll, beforeEach, expect, test } from 'vitest';
import { withTenant } from '../../src/db/pool.ts';
import { BACKOFF_CAP_MS, backoffMs, claim, complete, enqueue, fail, MAX_ATTEMPTS, reapExpired } from '../../src/queue/jobs.ts';
import type { EnqueueInput } from '../../src/queue/jobs.ts';
import { createTestDb } from '../helpers/db.ts';
import type { TestDb } from '../helpers/db.ts';

let db: TestDb;
let tenant: string;
const t0 = new Date('2026-01-01T00:00:00Z');
const at = (seconds: number) => new Date(t0.getTime() + seconds * 1000);
const add = (job: Omit<EnqueueInput, 'tenantId'>, now = t0) =>
  withTenant(db.sql, tenant, (tx) => enqueue(tx, { tenantId: tenant, ...job }, now));
const row = async (id: string) => (await db.admin`select * from jobs where id = ${id}`)[0]!;

beforeAll(async () => {
  db = await createTestDb();
}, 120_000);
afterAll(() => db?.drop());
beforeEach(async () => {
  await db.admin`delete from tenants`;
  tenant = (await db.admin<{ id: string }[]>`insert into tenants (name) values ('Tenant A') returning id`)[0]!.id;
});

test('enqueue coalesces: one ready job per object, with the earlier run_at', async () => {
  const first = await add({ kind: 'sync', objectKey: 'customer:cus_1', runAt: at(60) });
  const second = await add({ kind: 'sync', objectKey: 'customer:cus_1', runAt: at(10) });
  const third = await add({ kind: 'sync', objectKey: 'customer:cus_1', runAt: at(90) });
  expect(second).toBe(first);
  expect(third).toBe(first);
  const jobs = await db.admin`select run_at from jobs`;
  expect(jobs).toHaveLength(1);
  expect(jobs[0]!.run_at).toEqual(at(10));
});

test('a job is not claimable before its run_at, and the oldest run_at goes first', async () => {
  const later = await add({ kind: 'sync', objectKey: 'customer:cus_2', runAt: at(20) });
  const sooner = await add({ kind: 'sync', objectKey: 'customer:cus_1', runAt: at(10) });
  expect(await claim(db.sql, 'w1', at(5))).toBeNull();
  expect((await claim(db.sql, 'w1', at(30)))?.id).toBe(sooner);
  expect((await claim(db.sql, 'w1', at(30)))?.id).toBe(later);
});

test('a ready job is not claimable while another job for the same object is running', async () => {
  const running = await add({ kind: 'sync', objectKey: 'customer:cus_1' });
  expect((await claim(db.sql, 'w1', t0))?.id).toBe(running);
  const again = await add({ kind: 'sync', objectKey: 'customer:cus_1' }); // a new event while the first runs
  const otherKind = await add({ kind: 'refund', objectKey: 'customer:cus_1' });
  expect(again).not.toBe(running);
  expect(await claim(db.sql, 'w2', at(1))).toBeNull();
  expect(await complete(db.sql, running, 'w1')).toBe(true);
  const next = [await claim(db.sql, 'w2', at(1)), await claim(db.sql, 'w2', at(1))];
  expect(next[0]).not.toBeNull();
  expect(next[1]).toBeNull(); // the two ready jobs share the object, so only one runs at a time
  expect([again, otherKind]).toContain(next[0]!.id);
});

test('two concurrent claimers never get the same job', async () => {
  for (let i = 0; i < 20; i++) await add({ kind: 'sync', objectKey: `customer:cus_${i}` });
  const claimed = await Promise.all(Array.from({ length: 40 }, (_, i) => claim(db.sql, `w${i % 2}`, t0)));
  const ids = claimed.filter((j) => j !== null).map((j) => j.id);
  expect(ids).toHaveLength(20);
  expect(new Set(ids).size).toBe(20);
});

test('concurrent claimers never run two jobs for the same object', async () => {
  // Several rounds: measured without the claim lock, the first rounds pass by luck and later ones run up to 8 at once.
  for (let round = 0; round < 8; round++) {
    const objectKey = `customer:cus_${round}`;
    for (let k = 0; k < 8; k++) await add({ kind: `kind_${k}`, objectKey });
    const claimed = await Promise.all(Array.from({ length: 8 }, (_, i) => claim(db.sql, `w${i}`, t0)));
    expect(claimed.filter((j) => j !== null), `round ${round}`).toHaveLength(1);
    await db.admin`delete from jobs`;
  }
});

test('failure backs off with capped jitter and ends as dead with the last error', async () => {
  const id = await add({ kind: 'sync', objectKey: 'customer:cus_1' });
  let now = t0;
  for (let attempt = 1; attempt < MAX_ATTEMPTS; attempt++) {
    const job = await claim(db.sql, 'w1', now);
    expect(job?.attempts).toBe(attempt);
    expect(await fail(db.sql, id, 'w1', `boom ${attempt}`, now, () => 0.5)).toBe('ready');
    const r = await row(id);
    expect(r.run_at.getTime() - now.getTime()).toBe(backoffMs(attempt, () => 0.5));
    expect(await claim(db.sql, 'w1', new Date(r.run_at.getTime() - 1))).toBeNull(); // not before the backoff is over
    now = r.run_at;
  }
  expect((await claim(db.sql, 'w1', now))?.attempts).toBe(MAX_ATTEMPTS);
  expect(await fail(db.sql, id, 'w1', 'boom last', now)).toBe('dead');
  expect(await row(id)).toMatchObject({ state: 'dead', last_error: 'boom last', locked_by: null });
  expect(await claim(db.sql, 'w1', at(86_400))).toBeNull();
});

test('backoff grows, stays inside its jitter band and under the cap', () => {
  expect(backoffMs(1, () => 0)).toBe(500);
  expect(backoffMs(1, () => 1)).toBe(1000);
  expect(backoffMs(3, () => 0)).toBe(2000);
  expect(backoffMs(40, () => 1)).toBe(BACKOFF_CAP_MS);
});

test('fail and complete are refused for a worker that no longer holds the job', async () => {
  const id = await add({ kind: 'sync', objectKey: 'customer:cus_1' });
  await claim(db.sql, 'w1', t0);
  expect(await complete(db.sql, id, 'w2')).toBe(false);
  expect(await fail(db.sql, id, 'w2', 'not mine', t0)).toBeNull();
  expect((await row(id)).state).toBe('running');
});

test('the lease reaper returns a stuck job to ready, and leaves a live one alone', async () => {
  const stuck = await add({ kind: 'sync', objectKey: 'customer:cus_1' });
  await claim(db.sql, 'crashed', t0);
  const live = await add({ kind: 'sync', objectKey: 'customer:cus_2' }, at(50));
  await claim(db.sql, 'alive', at(50));
  const twin = await add({ kind: 'sync', objectKey: 'customer:cus_1' }, at(55)); // an event that arrived meanwhile
  expect(await reapExpired(db.sql, at(59), 60_000)).toEqual([]); // lease not over yet
  expect(await reapExpired(db.sql, at(61), 60_000)).toEqual([stuck]);
  expect(await row(stuck)).toMatchObject({ state: 'ready', locked_by: null, locked_at: null });
  expect((await row(live)).state).toBe('running');
  expect(await db.admin`select 1 from jobs where id = ${twin}`).toHaveLength(0); // still one ready job per object
  expect(await complete(db.sql, stuck, 'crashed')).toBe(false); // the crashed worker cannot finish it late
  expect(await claim(db.sql, 'w2', at(61))).toMatchObject({ id: stuck, attempts: 2 });
});

test('jobs of a paused connection are held and use no attempts', async () => {
  const [conn] = await db.admin<{ id: string }[]>`
    insert into connections (tenant_id, provider, status, api_base_url)
    values (${tenant}, 'hubspot', 'paused_auth', 'https://api.hubapi.com') returning id`;
  const id = await add({ kind: 'sync', objectKey: 'customer:cus_1' });
  const probe = await add({ kind: 'probe', objectKey: 'connection:hubspot', bypassHold: true });
  expect((await claim(db.sql, 'w1', at(1)))?.id).toBe(probe); // only the probe gets through
  expect(await claim(db.sql, 'w1', at(1))).toBeNull();
  expect(await claim(db.sql, 'w1', at(3600))).toBeNull();
  expect(await row(id)).toMatchObject({ state: 'ready', attempts: 0 });
  await db.admin`update connections set status = 'active' where id = ${conn!.id}`;
  expect(await claim(db.sql, 'w1', at(3601))).toMatchObject({ id, attempts: 1 });
});

test('jobs of a connection with not_before in the future are held and use no attempts', async () => {
  await db.admin`
    insert into connections (tenant_id, provider, not_before, api_base_url)
    values (${tenant}, 'hubspot', ${at(30)}, 'https://api.hubapi.com')`;
  const id = await add({ kind: 'sync', objectKey: 'customer:cus_1' });
  expect(await claim(db.sql, 'w1', at(29))).toBeNull();
  expect(await row(id)).toMatchObject({ state: 'ready', attempts: 0 });
  expect(await claim(db.sql, 'w1', at(30))).toMatchObject({ id, attempts: 1 });
});

test('a held tenant does not hold another tenant', async () => {
  const [other] = await db.admin<{ id: string }[]>`insert into tenants (name) values ('Tenant B') returning id`;
  await db.admin`insert into connections (tenant_id, provider, status, api_base_url) values (${other!.id}, 'hubspot', 'paused_outage', 'https://api.hubapi.com')`;
  await withTenant(db.sql, other!.id, (tx) => enqueue(tx, { tenantId: other!.id, kind: 'sync', objectKey: 'customer:cus_1' }, t0));
  const mine = await add({ kind: 'sync', objectKey: 'customer:cus_1' }, at(1));
  expect((await claim(db.sql, 'w1', at(2)))?.id).toBe(mine);
  expect(await claim(db.sql, 'w1', at(2))).toBeNull();
});
