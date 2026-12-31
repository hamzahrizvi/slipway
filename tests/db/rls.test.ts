import { afterAll, beforeAll, expect, test } from 'vitest';
import { migrate } from '../../src/db/migrate.ts';
import { withSystem, withTenant } from '../../src/db/pool.ts';
import { createTestDb } from '../helpers/db.ts';
import type { TestDb } from '../helpers/db.ts';

let db: TestDb;
let a: string;
let b: string;
const at = new Date('2026-01-01T00:00:00Z');

beforeAll(async () => {
  db = await createTestDb();
  [a, b] = (await db.admin<{ id: string }[]>`insert into tenants (name) values ('Tenant A'), ('Tenant B') returning id`).map((r) => r.id) as [string, string];
  for (const t of [a, b]) {
    await db.admin`insert into links (tenant_id, stripe_type, stripe_id, hubspot_type, hubspot_id) values (${t}, 'customer', 'cus_1', 'contacts', '101')`;
    await db.admin`insert into audit_log (tenant_id, actor, action, at) values (${t}, 'tester', 'created', ${at})`;
  }
}, 120_000);
afterAll(() => db?.drop());

test('migrating twice applies nothing the second time', async () => {
  expect(await migrate(db.admin)).toEqual([]);
});

test('tenant A reads its own rows and none of tenant B', async () => {
  const links = await withTenant(db.sql, a, (tx) => tx`select tenant_id from links`);
  expect(links.map((r) => r.tenant_id)).toEqual([a]);
  const tenants = await withTenant(db.sql, a, (tx) => tx`select id from tenants`);
  expect(tenants.map((r) => r.id)).toEqual([a]);
  expect(await withTenant(db.sql, a, (tx) => tx`select 1 from links where tenant_id = ${b}`)).toHaveLength(0);
});

test('tenant A cannot write a row for tenant B, or change one', async () => {
  await expect(
    withTenant(db.sql, a, (tx) => tx`insert into links (tenant_id, stripe_type, stripe_id, hubspot_type, hubspot_id) values (${b}, 'customer', 'cus_2', 'contacts', '102')`),
  ).rejects.toThrow(/row-level security/);
  const changed = await withTenant(db.sql, a, (tx) => tx`update links set hubspot_id = 'stolen' where tenant_id = ${b} returning id`);
  expect(changed).toHaveLength(0);
});

test('with no tenant set, zero rows are visible', async () => {
  // Also after the same connections have been used for a tenant: the setting must not stick.
  await Promise.all(Array.from({ length: 8 }, () => withTenant(db.sql, a, (tx) => tx`select 1 from links`)));
  for (const table of ['tenants', 'connections', 'mappings', 'inbox_events', 'jobs', 'links', 'attempts', 'incidents', 'gate_results', 'audit_log', 'imports', 'sending']) {
    expect(await db.sql`select 1 from ${db.sql(table)}`, table).toHaveLength(0);
  }
});

test('the system context sees every tenant', async () => {
  const links = await withSystem(db.sql, (tx) => tx`select tenant_id from links`);
  expect(links.map((r) => r.tenant_id).sort()).toEqual([a, b].sort());
});

test('every product table has row-level security enabled and forced', async () => {
  const open = await db.admin`
    select relname from pg_class
    where relnamespace = 'public'::regnamespace and relkind = 'r' and relname <> 'schema_migrations'
      and not (relrowsecurity and relforcerowsecurity)`;
  expect(open.map((r) => r.relname)).toEqual([]);
});

test('slipway_app cannot select from lab.fault_log', async () => {
  await expect(db.sql`select * from lab.fault_log`).rejects.toThrow(/permission denied/);
  await expect(withSystem(db.sql, (tx) => tx`select * from lab.fault_log`)).rejects.toThrow(/permission denied/);
});

test('audit_log refuses UPDATE and DELETE, from the app and from the superuser', async () => {
  await expect(withTenant(db.sql, a, (tx) => tx`update audit_log set actor = 'x'`)).rejects.toThrow();
  await expect(withTenant(db.sql, a, (tx) => tx`delete from audit_log`)).rejects.toThrow();
  await expect(db.admin`update audit_log set actor = 'x'`).rejects.toThrow(/append-only/);
  await expect(db.admin`delete from audit_log`).rejects.toThrow(/append-only/);
  await withTenant(db.sql, a, (tx) => tx`insert into audit_log (tenant_id, actor, action, at) values (${a}, 'tester', 'appended', ${at})`);
  expect(await db.admin`select 1 from audit_log`).toHaveLength(3);
});
