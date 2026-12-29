// Two copies of the project can share one database server. Each tests against a template made from its own
// migrations, and many test files may ask for a database at the same moment.
import { cpSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, expect, onTestFinished, test, vi } from 'vitest';
import { migrate, MIGRATIONS_DIR } from '../../src/db/migrate.ts';
import { createTestDb } from '../helpers/db.ts';
import type { TestDb } from '../helpers/db.ts';

const other = mkdtempSync(path.join(tmpdir(), 'slipway-migrations-'));
cpSync(MIGRATIONS_DIR, other, { recursive: true });
writeFileSync(path.join(other, '999_only_in_the_other_copy.sql'), 'create table only_in_the_other_copy (id int);');

let dbs: TestDb[];
beforeAll(async () => { dbs = await Promise.all([createTestDb(), createTestDb(other)]); });
afterAll(async () => {
  await Promise.all((dbs ?? []).map((db) => db.drop()));
  rmSync(other, { recursive: true, force: true });
});

test('databases asked for together each come from the migrations of the copy that asked', async () => {
  const has = async (db: TestDb) => (await db.admin`select to_regclass('only_in_the_other_copy') as found`)[0]!.found !== null;
  expect(await Promise.all(dbs.map(has))).toEqual([false, true]);
});

// The roles belong to the whole server. On a new one, npm start and a score run begun together both made them.
test('of two databases migrated at the same moment on a new server, neither fails over the roles', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'slipway-migrations-'));
  const role = `slipway_test_role_${process.pid}`;
  writeFileSync(path.join(dir, '001_role.sql'), `do $$ begin if not exists (select from pg_roles where rolname = '${role}') then create role ${role}; end if; end $$; create table made (id int);`);
  const [one, two] = dbs.map((db) => db.admin) as [TestDb['admin'], TestDb['admin']];
  onTestFinished(async () => {
    await one.unsafe(`drop role if exists ${role}`);
    rmSync(dir, { recursive: true, force: true });
  });
  let second: Promise<string[]>;
  await one.begin(async (tx) => {
    await tx.unsafe(`create role ${role}`);
    second = migrate(two, dir);
    second.catch(() => {}); // looked at below
    // It does not see the role yet, makes it too, and then has to wait for this transaction.
    await vi.waitUntil(async () => (await two`select 1 from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`).length > 0, { timeout: 10_000 });
  });
  expect(await second!).toEqual(['001_role.sql']);
  expect((await two`select to_regclass('made') as made`)[0]!.made).toBe('made');
});
