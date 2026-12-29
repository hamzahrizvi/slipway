// A demo customer lives in one server's memory, and that server deletes it when it expires and when it stops. What is left
// over is of a server that was cut off. Only a sandbox has expires_at; a real customer never does.
import { withSystem } from '../db/pool.ts';
import type { Sql } from '../db/pool.ts';

/** How much longer than its hour a customer is left alone: its own server may be answering a last request, or its clock be behind. */
const SPARE_MS = 60_000;

/** Deletes every sandbox customer whose hour is over, with all it owns (the audit log keeps its rows). Returns how many. The
 *  others may have a visitor: in an update the server before this one is still running.
 *  ponytail: at the start only, so what a server that was cut off left behind stays until the first start after its hour. */
export async function deleteLeftoverSandboxes(sql: Sql, now: Date): Promise<number> {
  return (await withSystem(sql, (tx) => tx`delete from tenants where expires_at < ${new Date(now.getTime() - SPARE_MS)} returning id`)).length;
}
