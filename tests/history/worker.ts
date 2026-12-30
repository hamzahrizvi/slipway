// A worker as a process of its own: jobs, sweep, tick and the history import of one customer, over real web calls, for as
// long as the import takes. The test that starts it kills it, and starts it again with the same settings.
import { setTimeout as sleep } from 'node:timers/promises';
import postgres from 'postgres';
import { withTenant } from '../../src/db/pool.ts';
import { createHistoryImport } from '../../src/history/import.ts';
import { fetchTransport } from '../../src/providers/fetch.ts';
import { createSyncEngine } from '../../src/sync/engine.ts';
import type { EngineDeps } from '../../src/sync/engine.ts';

export interface Settings {
  database: string;
  tenantId: string;
  secretsKey: string;
  stripe: string;
  hubspot: string;
  /** The simulated time goes on from `from`, which it was at `at` on this PC's clock, `speed` times as fast. */
  from: number;
  at: number;
  speed: number;
}
export const running = ({ from, at, speed }: Settings) => ({
  now: () => new Date(from + (Date.now() - at) * speed),
  sleep: (ms: number) => sleep(ms / speed),
});

if (process.argv[1] === import.meta.filename) {
  const settings = JSON.parse(process.argv[2]!) as Settings;
  const { tenantId } = settings;
  const sql = postgres(settings.database, { max: 2, onnotice: () => {} });
  const clock = running(settings);
  const deps: EngineDeps = {
    sql, clock, secretsKey: Buffer.from(settings.secretsKey, 'hex'),
    transportFor: (_, provider) => (req, o) => {
      const { pathname, search } = new URL(req.url);
      return fetchTransport({ ...req, url: settings[provider] + pathname + search }, o);
    },
  };
  const engine = createSyncEngine(deps, [tenantId]);
  const history = createHistoryImport(deps);
  await history.start(tenantId);
  for (let ticked = 0; ;) {
    if ((await engine.runOnce('import')) || (await history.step(tenantId))) continue;
    if (clock.now().getTime() - ticked >= 5_000) {
      ticked = clock.now().getTime();
      await engine.sweep(tenantId);
      await engine.tick();
      const [left] = await withTenant(sql, tenantId, (tx) => tx`
        select 1 from imports where state <> 'finished' union all select 1 from jobs where state in ('ready', 'running')
        union all select 1 from incidents where state <> 'resolved'`);
      if (!left) break;
    }
    await sleep(5);
  }
  await sql.end();
}
