import { createTestDb as create } from '../../src/lab/scratch-db.ts';
import type { TestDb } from '../../src/lab/scratch-db.ts';

export type { TestDb };

/** As in the lab, but drop() only closes the database. Dropping one makes the server write out the
 *  pages of all the others first: beside a second full run that took up to a minute, for the file that dropped and for
 *  the files that were making theirs. It stays on the list of this process, so the next run drops it before its
 *  first test, where no time limit applies, or `npm run db:stop` does (dropListed). */
export async function createTestDb(migrations?: string): Promise<TestDb> {
  const db = await create(migrations);
  return {
    ...db,
    async drop() {
      await Promise.all([db.sql.end(), db.admin.end()]);
    },
  };
}
