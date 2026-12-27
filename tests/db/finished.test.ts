// Dropping a database holds up every file that is making one, so a run leaves that to the start of the next.
import postgres from 'postgres';
import { afterAll, beforeAll, expect, inject, test } from 'vitest';
import { startDb } from '../../src/db/embedded.ts';
import { createTestDb } from '../helpers/db.ts';
import type { TestDb } from '../helpers/db.ts';

let db: TestDb, root: postgres.Sql;
beforeAll(async () => {
  db = await createTestDb();
  root = postgres(await startDb(), { max: 1 });
});
afterAll(() => root?.end());

test('a database its test file is done with stays until the next run, which drops it before the first test', async () => {
  const there = async (names: string[]) => (await root`select datname from pg_database where datname = any(${names})`).map((r) => r.datname);
  const name = db.admin.options.database!;
  await db.drop();
  expect(await there([name])).toEqual([name]);
  expect(await there(inject('droppedDatabases'))).toEqual([]); // the ones the last run was done with; none on a first run
});
