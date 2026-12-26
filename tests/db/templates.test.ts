// Two copies of the project can share one database server. Each tests against a template made from its own
// migrations, and many test files may ask for a database at the same moment.
import { cpSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, expect, test } from 'vitest';
import { MIGRATIONS_DIR } from '../../src/db/migrate.ts';
import { createTestDb } from '../helpers/db.ts';
import type { TestDb } from '../helpers/db.ts';

const other = mkdtempSync(path.join(tmpdir(), 'slipway-migrations-'));
cpSync(MIGRATIONS_DIR, other, { recursive: true });
writeFileSync(path.join(other, '999_only_in_the_other_copy.sql'), 'create table only_in_the_other_copy (id int);');

const made: TestDb[] = [];
afterAll(async () => {
  await Promise.all(made.map((db) => db.drop()));
  rmSync(other, { recursive: true, force: true });
});

test('databases asked for together each come from the migrations of the copy that asked', async () => {
  const dbs = await Promise.all([createTestDb(), createTestDb(other), createTestDb(), createTestDb(other)]);
  made.push(...dbs);
  const has = async (db: TestDb) => (await db.admin`select to_regclass('only_in_the_other_copy') as found`)[0]!.found !== null;
  expect(await Promise.all(dbs.map(has))).toEqual([false, true, false, true]);
});
