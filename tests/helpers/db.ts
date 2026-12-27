import { appendFileSync, mkdirSync, readFileSync, renameSync, rmSync } from 'node:fs';
import path from 'node:path';
import postgres from 'postgres';
import { startDb } from '../../src/db/embedded.ts';
import { createTestDb as create } from '../../src/lab/scratch-db.ts';
import type { TestDb } from '../../src/lab/scratch-db.ts';

export type { TestDb };

/** The names of the databases whose test file is done with them. */
const DONE_LIST = path.resolve(import.meta.dirname, '../../node_modules/.cache/finished-test-databases.txt');

/** As in the lab, but drop() only closes the database and notes its name. Dropping one makes the server write out the
 *  pages of all the others first: beside a second full run that took up to a minute, for the file that dropped and for
 *  the files that were making theirs. */
export async function createTestDb(migrations?: string): Promise<TestDb> {
  const db = await create(migrations);
  return {
    ...db,
    async drop() {
      await Promise.all([db.sql.end(), db.admin.end()]);
      mkdirSync(path.dirname(DONE_LIST), { recursive: true });
      appendFileSync(DONE_LIST, `${db.admin.options.database}\n`);
    },
  };
}

/** Drops the listed databases and returns their names. The next run does it before its first test, where no time limit applies. */
export async function dropListed(): Promise<string[]> {
  const mine = `${DONE_LIST}.${process.pid}`;
  try { renameSync(DONE_LIST, mine); } catch { return []; } // nothing to drop, or another run is at it
  const names = readFileSync(mine, 'utf8').trim().split('\n');
  // All at once: the server then forgets their pages before the first of them makes it write those out. 44 take 3 seconds, eight at a time 23.
  const root = postgres(await startDb(), { max: 100, onnotice: () => {} });
  try {
    await Promise.all(names.map((name) => root.unsafe(`drop database if exists ${name} with (force)`)));
  } finally {
    await root.end();
  }
  rmSync(mine);
  return names;
}
