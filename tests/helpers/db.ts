import { appendFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { DONE_LIST } from '../../src/db/embedded.ts';
import { createTestDb as create } from '../../src/lab/scratch-db.ts';
import type { TestDb } from '../../src/lab/scratch-db.ts';

export type { TestDb };

/** As in the lab, but drop() only closes the database and notes its name. Dropping one makes the server write out the
 *  pages of all the others first: beside a second full run that took up to a minute, for the file that dropped and for
 *  the files that were making theirs. The next run drops it before its first test, where no time limit applies, or the
 *  server does when it is stopped (dropListed). */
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
