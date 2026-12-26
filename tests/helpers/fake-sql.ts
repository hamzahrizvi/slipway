import type { Sql } from 'postgres';

/** A stand-in for Sql in tests whose worlds are stubs: every statement is accepted and answers no rows. */
export function fakeSql(): Sql {
  const tx = () => Promise.resolve([]);
  return { begin: (fn: (t: typeof tx) => Promise<unknown>) => fn(tx) } as unknown as Sql;
}
