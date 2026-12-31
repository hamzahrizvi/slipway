// An expired demo customer is deleted for real: its rows, not only the server's memory of it.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { buildServer } from '../../src/api/server.ts';
import type { World } from '../../src/core/types.ts';
import { GATE_TITLES } from '../../src/core/types.ts';
import { MIGRATIONS_DIR } from '../../src/db/migrate.ts';
import { deleteLeftoverSandboxes } from '../../src/demo/cleanup.ts';
import { startLoop } from '../../src/demo/loop.ts';
import { createManualClock } from '../../src/lab/clock.ts';
import { createWorld } from '../../src/lab/world.ts';
import { createTestDb } from '../helpers/db.ts';
import type { TestDb } from '../helpers/db.ts';

let db: TestDb;
let tables: string[]; // every table with a tenant_id, found in the catalog so a new table is covered at once
beforeAll(async () => {
  db = await createTestDb();
  tables = (await db.admin<{ table_name: string }[]>`
    select table_name from information_schema.columns where table_schema = 'public' and column_name = 'tenant_id'`).map((r) => r.table_name);
}, 120_000);
afterAll(() => db?.drop());

/** How many rows of this customer each table holds. */
async function rowsOf(tenantId: string): Promise<Record<string, number>> {
  const counts: Record<string, number> = {};
  for (const t of tables) counts[t] = (await db.admin.unsafe<{ n: number }[]>(`select count(*)::int as n from ${t} where tenant_id = $1`, [tenantId]))[0]!.n;
  counts.tenants = (await db.admin<{ n: number }[]>`select count(*)::int as n from tenants where id = ${tenantId}`)[0]!.n;
  return counts;
}

/** Gives a customer at least one row in every table, with plain inserts for what its own activity did not reach. */
async function fillEveryTable(tenantId: string) {
  const at = new Date();
  const has = async (t: string) => (await rowsOf(tenantId))[t]! > 0;
  if (!(await has('connections'))) await db.admin`insert into connections (tenant_id, provider, api_base_url) values (${tenantId}, 'stripe', 'https://api.stripe.com')`;
  if (!(await has('mappings'))) await db.admin`insert into mappings (tenant_id, flow, version, doc) values (${tenantId}, 'customer_to_contact', 1, '{}')`;
  if (!(await has('incidents'))) await db.admin`insert into incidents (tenant_id, cause, side, detected_at, summary, fix) values (${tenantId}, 'AUTH_EXPIRED', 'customer_config', ${at}, 's', 'f')`;
  if (!(await has('attempts'))) await db.admin`insert into attempts (tenant_id, provider, route, latency_ms, at) values (${tenantId}, 'stripe', '/v1/x', 1, ${at})`;
  if (!(await has('inbox_events'))) await db.admin`insert into inbox_events (tenant_id, provider, disposition, body, received_at) values (${tenantId}, 'stripe', 'accepted', '{}', ${at})`;
  if (!(await has('jobs'))) await db.admin`insert into jobs (tenant_id, kind, object_key, run_at, created_at) values (${tenantId}, 'k', 'o', ${at}, ${at})`;
  if (!(await has('links'))) await db.admin`insert into links (tenant_id, stripe_type, stripe_id, hubspot_type, hubspot_id) values (${tenantId}, 'customer', 'cus_1', 'contact', '1')`;
  if (!(await has('gate_results'))) await db.admin`insert into gate_results (tenant_id, gate, passed, checked_at) values (${tenantId}, 'g', true, ${at})`;
  if (!(await has('imports'))) await db.admin`insert into imports (tenant_id, state) values (${tenantId}, 'running')`;
  if (!(await has('sending'))) await db.admin`insert into sending (tenant_id, stripe_type, stripe_id, fields) values (${tenantId}, 'customer', 'cus_1', '{phone}')`;
  await db.admin`insert into audit_log (tenant_id, actor, action, at) values (${tenantId}, 'test', 'seen', ${at})`;
}

function demo(ttl = 60_000) {
  const clock = createManualClock();
  let w!: World;
  let once: (() => Promise<void>) | undefined;
  /** Runs fn just before the next transaction starts: the moment between accepting a call and reading its rows. */
  const beforeNextRead = (fn: () => Promise<void>) => { once = fn; };
  const sql = new Proxy(db.sql, {
    get: (target, key) => key !== 'begin' ? Reflect.get(target, key) : async (fn: never) => {
      const first = once;
      once = undefined;
      await first?.();
      return target.begin(fn);
    },
  });
  const app = buildServer({
    sql, clock, sessionSecret: 's', webDir: 'no-such-folder', sandboxTtlMs: ttl,
    createWorld: async (o) => (w = await createWorld({ ...o, live: false, company: true })),
  });
  const enter = async () => String((await app.inject({ method: 'POST', url: '/api/sandbox' })).headers['set-cookie']).split(';')[0]!;
  /** The sandbox runs out and its rows are deleted, now. */
  const expire = async () => {
    clock.advance(ttl + 1);
    app.worlds();
    await vi.waitFor(async () => expect((await rowsOf(w.tenantId)).tenants).toBe(0), { timeout: 10_000 });
  };
  return { app, clock, enter, expire, beforeNextRead, world: () => w };
}
const zero = (r: Record<string, number>) => Object.entries(r).filter(([t, n]) => t !== 'audit_log' && n > 0);

it('an expired sandbox leaves no row in any table but the audit log, and one that is still live is untouched', async () => {
  const { app, clock, enter, world } = demo();
  const cookie = await enter();
  const mine = world();
  for (const g of Object.keys(GATE_TITLES)) await app.inject({ method: 'POST', url: `/api/golive/${g}/check`, headers: { cookie }, payload: { signedOffBy: 'Ada Example' } });
  await mine.settle();
  await fillEveryTable(mine.tenantId);
  const other = demo();
  await other.enter();
  const bystander = other.world();
  await bystander.settle();
  const before = await rowsOf(mine.tenantId);
  for (const t of [...tables, 'tenants']) expect(before[t], `${t} holds rows before expiry`).toBeGreaterThan(0);
  const bystanderBefore = await rowsOf(bystander.tenantId);

  clock.advance(60_001); // the loop calls worlds() on every beat; that is what notices the expiry
  expect(app.worlds()).toHaveLength(0);
  await vi.waitFor(async () => {
    const after = await rowsOf(mine.tenantId);
    expect(after).toEqual({ ...Object.fromEntries(Object.keys(after).map((t) => [t, 0])), audit_log: before.audit_log });
  }, { timeout: 10_000 });
  expect(before.audit_log).toBeGreaterThan(0);
  expect(await rowsOf(bystander.tenantId)).toEqual(bystanderBefore);
  await app.close();
  await other.app.close();
}, 120_000);

it('a sandbox customer is stored with the time it expires, never without it for a moment', async () => {
  const { app, clock, enter, world } = demo(90_000);
  // A server can die between any two statements, so a customer stored first and marked later is refused here.
  await db.admin`alter table tenants add constraint always_marked check (expires_at is not null) not valid`;
  await enter().finally(() => db.admin`alter table tenants drop constraint always_marked`);
  const [t] = await db.admin<{ expires_at: Date }[]>`select expires_at from tenants where id = ${world().tenantId}`;
  expect(t!.expires_at.getTime()).toBe(clock.now().getTime() + 90_000);
  await app.close();
});

it('a sandbox that fails after its customer was stored is deleted at once', async () => {
  let tenantId = '';
  const app = buildServer({
    sql: db.sql, clock: createManualClock(), sessionSecret: 's', webDir: 'no-such-folder',
    createWorld: async (o) => {
      tenantId = (await createWorld({ ...o, live: false, company: true })).tenantId;
      throw new Error('failed half-way');
    },
  });
  expect((await app.inject({ method: 'POST', url: '/api/sandbox' })).statusCode).toBe(500);
  await app.close(); // waits for the delete
  expect(zero(await rowsOf(tenantId))).toEqual([]);
});

it('the first start after their hour also deletes the demo customers of the versions that did not mark them', async () => {
  const [demoOne, older, ...real] = (await db.admin<{ id: string }[]>`
    insert into tenants (name) values ('Demo sandbox 1a2b3c4d (invented data, simulated accounts)'), ('sandbox-1a2b3c4d'),
      ('sandbox-1a2b3c4d Ltd'), ('my-sandbox-1a2b3c4d'), ('sandbox-toys'), ('Demo sandbox Ltd'), ('Not a Demo sandbox 1a2b3c4d (invented data, simulated accounts)'), ('A customer') returning id`).map((r) => r.id);
  for (const id of [demoOne!, older!]) await fillEveryTable(id);
  // As the product's own role: the owner of a hosted database is held by row-level security too.
  await db.sql.begin((tx) => tx.unsafe(readFileSync(path.join(MIGRATIONS_DIR, '008_mark_sandboxes.sql'), 'utf8')));

  await deleteLeftoverSandboxes(db.sql, new Date(Date.now() + 2 * 3_600_000));

  for (const id of [demoOne!, older!]) expect(zero(await rowsOf(id))).toEqual([]);
  for (const id of real) expect((await rowsOf(id)).tenants).toBe(1);
});

it('a start deletes the demo customers whose hour is over, and never one that may have a visitor or that is not a sandbox', async () => {
  const now = new Date('2030-01-01T00:00:00Z');
  const ago = (seconds: number) => new Date(now.getTime() - seconds * 1_000);
  const [gone, over, open, real] = (await db.admin<{ id: string }[]>`
    insert into tenants (name, expires_at) values ('Left behind', ${ago(61)}), ('Just over', ${ago(30)}), ('Of a server that is running', ${ago(-1_800)}), ('A real customer', null) returning id`).map((r) => r.id);
  for (const id of [gone!, over!, open!, real!]) await fillEveryTable(id);
  const auditBefore = (await rowsOf(gone!)).audit_log;

  await deleteLeftoverSandboxes(db.sql, now);

  expect(zero(await rowsOf(gone!))).toEqual([]);
  expect((await rowsOf(gone!)).audit_log).toBe(auditBefore);
  for (const id of [over!, open!, real!]) {
    const kept = await rowsOf(id);
    for (const t of [...tables, 'tenants']) expect(kept[t], t).toBeGreaterThan(0);
  }
});

it('expiry in the middle of a request answers "has expired", not an error', async () => {
  const { app, enter, expire, world } = demo();
  const cookie = await enter();
  const w = world();
  const check = w.golive.check;
  // The sandbox runs out while this call is already being served, and its rows are deleted before it reaches them.
  w.golive.check = async (...args) => {
    await expire();
    return check(...args);
  };
  const res = await app.inject({ method: 'POST', url: '/api/golive/credentials/check', headers: { cookie }, payload: {} });
  expect(res.statusCode).toBe(401);
  expect(res.json()).toEqual({ error: 'This sandbox has expired. Start a new one.' });
  await app.close();
}, 60_000);

it.each(['/api/golive', '/api/connections', '/api/incidents'])(
  'a read that finds the rows gone answers "has expired", not an empty customer: %s', async (url) => {
    const { app, enter, expire, beforeNextRead } = demo();
    const cookie = await enter();
    expect((await app.inject({ url, headers: { cookie } })).statusCode).toBe(200);
    beforeNextRead(expire);
    const res = await app.inject({ url, headers: { cookie } });
    expect(res.statusCode).toBe(401);
    expect(res.headers['content-type']).toMatch(/^application\/json/);
    expect(res.json()).toEqual({ error: 'This sandbox has expired. Start a new one.' });
    await app.close();
  }, 60_000);

it.each(['mapping', 'test-report', 'runbook'])('a document of a demo that has ended is a page that says so and leads back: %s', async (name) => {
  const { app, clock, enter, expire, beforeNextRead } = demo();
  const url = `/api/golive/documents/${name}`;
  const cookie = await enter();
  expect((await app.inject({ url, headers: { cookie } })).statusCode).toBe(200);
  const saysSo = (res: Awaited<ReturnType<typeof app.inject>>) => {
    expect(res.statusCode).toBe(401);
    expect(res.headers['content-type']).toBe('text/html; charset=utf-8');
    expect(res.headers['content-security-policy']).toMatch(/^default-src 'none'/);
    expect(res.body).toContain('<h1>This demo has ended</h1>');
    expect(res.body).toContain('<a href="/#/go-live">');
    expect(res.body).not.toContain('error');
  };
  beforeNextRead(expire); // the hour ends while the document is being written
  saysSo(await app.inject({ url, headers: { cookie } }));
  const next = await enter();
  clock.advance(60_001);
  saysSo(await app.inject({ url, headers: { cookie: next } })); // it was over before
  saysSo(await app.inject({ url })); // the browser has dropped the cookie
  saysSo(await app.inject({ url, headers: { cookie: 'slipway_session=of-another.server' } }));
  await app.close();
}, 60_000);

it('the loop does not report the failure of a world that expired while it was being stepped', async () => {
  vi.useFakeTimers();
  let expired = false;
  const world = {
    tenantId: 't1',
    step: vi.fn(async () => { expired = true; throw new Error('foreign key violation'); }),
    engine: { sweep: vi.fn(async () => 0), tick: vi.fn(async () => {}) },
  } as unknown as World;
  const onError = vi.fn();
  const stop = startLoop(() => (expired ? [] : [world]), { stepMs: 100, sweepMs: 10_000, onError });
  await vi.advanceTimersByTimeAsync(100);
  expect(world.step).toHaveBeenCalledTimes(1);
  expect(onError).not.toHaveBeenCalled();
  stop();
  vi.useRealTimers();
});
