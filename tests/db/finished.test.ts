// Dropping a database holds up every file that is making one, so a run leaves that to the start of the next.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import postgres from 'postgres';
import { afterAll, beforeAll, expect, inject, test, vi } from 'vitest';
import { DONE_LIST, dropListed, startDb } from '../../src/db/embedded.ts';
import { createTestDb } from '../helpers/db.ts';
import type { TestDb } from '../helpers/db.ts';

let db: TestDb, root: postgres.Sql;
beforeAll(async () => {
  db = await createTestDb();
  root = postgres(await startDb(), { max: 1 });
});
// The server writes out all that the run has made so far before it drops a database. Late in a full run that takes minutes,
// so this file goes first (vitest.config.ts). What is new by then, the second test waits for in the same way.
beforeAll(async () => { await root`checkpoint`; });
afterAll(() => root?.end());

const there = async (names: string[]) => (await root`select datname from pg_database where datname = any(${names})`).map((r) => r.datname);

test('a database its test file is done with stays until the next run, which drops it before the first test', async () => {
  const name = db.admin.options.database!;
  await db.drop();
  expect(await there([name])).toEqual([name]);
  expect(await there(inject('droppedDatabases'))).toEqual([]); // the ones the last run was done with; none on a first run
});

// A test file that ran out of time while its database was being made never heard of it, and so nobody dropped it.
test('a database whose process was killed while it was being made is dropped, and nothing of it comes after', async () => {
  const child = spawn(process.execPath, ['--input-type=module', '-e', "await (await import('./tests/helpers/db.ts')).createTestDb(); setInterval(() => {}, 1000);"], { stdio: 'ignore' });
  const ended = once(child, 'exit');
  const list = `${DONE_LIST}.${child.pid}`;
  try {
    await vi.waitUntil(() => existsSync(list) && readFileSync(list, 'utf8').endsWith('\n'), { timeout: 15_000, interval: 5 });
  } finally {
    child.kill('SIGKILL');
    await ended;
  }
  const names = readFileSync(list, 'utf8').trim().split('\n');
  expect(names).toHaveLength(1);
  expect(await dropListed()).toEqual(expect.arrayContaining(names));
  expect(existsSync(list)).toBe(false);
  expect(await there(names)).toEqual([]);
  expect(await root`select 1 from pg_stat_activity where query like ${`create database ${names[0]}%`} and state = 'active'`).toHaveLength(0);
}, 120_000); // the drop waits until the server has written out what the files beside this one made: on a busy PC it ran out at 20
