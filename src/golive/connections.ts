// The state of the customer's two connections, as Slipway's own tables have it.
import { describeConnection } from '../core/connection.ts';
import type { Health, Trouble } from '../core/connection.ts';
import type { Cause, ErrorClass, Provider } from '../core/types.ts';
import type { Tx } from '../db/pool.ts';

/** What stands in the way when a call fails like this. Null for the others: only an account that takes our calls answers those. */
export const troubleOf = (e: ErrorClass | null): Trouble =>
  e === 'auth' ? 'refused' : e === 'rate_limit' ? 'too_many_calls' : e === 'server' || e === 'timeout' || e === 'connection' ? 'no_answer' : null;

/** Stripe first. `tx` is the customer's own transaction. */
export async function connectionStates(tx: Tx) {
  const rows = await tx<{ provider: Provider; status: Health['status']; url: string; route: string | null; at: Date | null; error: ErrorClass | null }[]>`
    select c.provider, c.status, c.api_base_url as url, a.route, a.at, a.error_class as error
    from connections c left join lateral (
      select route, at, error_class from attempts where tenant_id = c.tenant_id and provider = c.provider order by at desc, id desc limit 1) a on true
    order by c.provider desc`;
  const open = await tx<{ id: string; cause: Cause; provider: Provider | null }[]>`
    select id, cause, provider from incidents where state <> 'resolved' order by detected_at, id`;
  return rows.map(({ error, ...r }) => {
    const incidents = open.filter((i) => i.provider === r.provider).map(({ id, cause }) => ({ id, cause }));
    return { ...r, incidents, ...describeConnection({ ...r, incidents, trouble: troubleOf(error) }) };
  });
}
