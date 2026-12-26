// A demo customer lives in one server's memory, so one still in the database when a server starts has no
// visitor left. Only a sandbox has expires_at; a real customer never does.
import { withSystem } from '../db/pool.ts';
import type { Sql } from '../db/pool.ts';

/** Deletes every sandbox customer, with all it owns (the audit log keeps its rows). Returns how many.
 *  ponytail: assumes one server process per database; a second one running would lose its visitors' customers. */
export async function deleteLeftoverSandboxes(sql: Sql): Promise<number> {
  return (await withSystem(sql, (tx) => tx`delete from tenants where expires_at is not null returning id`)).length;
}
