// The command that imports 50,000 old records, at a small size.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { appendFileSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, it } from 'vitest';
import { DONE_LIST } from '../../src/db/embedded.ts';
import { withTenant } from '../../src/db/pool.ts';
import { createWorld } from '../../src/lab/world.ts';
import { playImport, toldImport } from '../../src/score/import.ts';
import { createTestDb } from '../helpers/db.ts';
import type { TestDb } from '../helpers/db.ts';

let db: TestDb;
beforeAll(async () => { db = await createTestDb(); }, 60_000);
afterAll(() => db?.drop());

const RECORDS = 100; // in some 25 pages, and each interruption takes one of its own
/**
 * The command itself, but for dropping its database at the end: beside other tests that takes minutes (tests/helpers/db.ts).
 * It goes on this process's list, so the next run drops it. `preload` is code that runs in the command's process first.
 */
async function command(seed: number, preload = '') {
  const end = "const log = console.log; console.log = (x) => { log(x); if (/ s in all$/.test(x)) setImmediate(() => process.exit()); };";
  const cli = path.resolve(import.meta.dirname, '../../src/score/cli.ts');
  const app = spawn(process.execPath, ['--import', `data:text/javascript,${encodeURIComponent(end + preload)}`, cli, '--import', String(RECORDS), '--seed', String(seed)]);
  let said = '';
  for (const out of [app.stdout, app.stderr]) out.setEncoding('utf8').on('data', (text) => { said += text; });
  const [code] = await once(app, 'close');
  const list = `${DONE_LIST}.${app.pid}`;
  appendFileSync(`${DONE_LIST}.${process.pid}`, readFileSync(list));
  rmSync(list);
  return { code, said };
}

it.concurrent('the command passes, and ends with exit code 1 when HubSpot has lost a deal', async ({ expect }) => {
  const [good, bad] = await Promise.all([
    command(5),
    // What the comparison is given comes from structuredClone: this HubSpot no longer has the last deal.
    command(6, 'const clone = structuredClone; globalThis.structuredClone = (x) => { const y = clone(x); if (y?.deals) y.deals.pop(); return y; };'),
  ]);
  expect(good.said).toMatch(/^\d+ of 100 records, \d+ s$/m);
  expect(good.said.match(/^interrupted after \d+ records, among the (customers|payments): /gm)).toHaveLength(20);
  expect(good.said).toMatch(/^first tenth: [\d.]+ ms a record: [\d.]+ in the simulators, [\d.]+ in Slipway's sweep and tick, [\d.]+ in its import and jobs$/m);
  expect(good.said).toMatch(/^last tenth: [\d.]+ ms a record: [\d.]+ in the simulators, [\d.]+ in Slipway's sweep and tick, [\d.]+ in its import and jobs$/m);
  expect(good.said).toMatch(/^most memory used by this process.*: \d+ MB/m);
  expect(good.said).toMatch(/^seed 5: passed\. 100 records, 20 interruptions, 0 wrong\.$/m);
  expect(good.code).toBe(0);

  expect(bad.said).toMatch(/^wrong: lost: pi_\w+$/m);
  expect(bad.said).toMatch(/^seed 6: failed\. 100 records, 20 interruptions, 1 wrong\.$/m);
  expect(bad.code).toBe(1);
}, 180_000);

it.concurrent('it is interrupted in each way at least three times, among customers and payments, and says what is not as it should be', async ({ expect }) => {
  const run = await playImport(db.sql, 7, RECORDS, {
    createWorld: async (opts) => {
      const w = await createWorld(opts);
      const settle = w.settle;
      w.settle = async () => {
        await settle();
        const [deal] = w.hubspot.admin.snapshot().deals;
        await w.hubspot.handle({
          method: 'PATCH', url: `https://api.hubapi.com/crm/v3/objects/deals/${deal!.id}`,
          headers: { authorization: `Bearer ${w.hubspot.admin.issueToken()}` }, body: JSON.stringify({ properties: { dealname: 'Another' } }),
        });
        w.hubspot.admin.createContact({ stripe_customer_id: 'cus_nobody' });
        await withTenant(db.sql, w.tenantId, async (tx) => {
          await tx`
            insert into incidents (tenant_id, cause, side, detected_at, summary, fix) values (${w.tenantId}, 'EMAIL_CONFLICT', 'customer_config', ${opts.clock.now()}, '', '')`;
          await tx`
            insert into jobs (tenant_id, kind, object_key, state, run_at, created_at) values (${w.tenantId}, 'payment', 'pi_left', 'dead', ${opts.clock.now()}, ${opts.clock.now()})`;
        });
      };
      return w;
    },
  });
  expect(run.wrong).toEqual([
    expect.stringMatching(/^duplicated: contact \d+ for unknown cus_nobody$/),
    expect.stringMatching(/^mismatched: pi_\w+\.dealname$/),
    'incident left open: EMAIL_CONFLICT',
    'job left: payment pi_left is dead',
  ]);
  expect(toldImport(run)).toMatch(/^seed 7: failed\. 100 records, 20 interruptions, 4 wrong\.$/m);
  expect(run.closed).toBeGreaterThan(0);
  const count = (of: (x: (typeof run.interruptions)[number]) => string) => Object.values(Object.groupBy(run.interruptions, of)).map((xs) => xs!.length);
  expect(count((x) => x.kind)).toHaveLength(3);
  expect(Math.min(...count((x) => x.kind))).toBeGreaterThanOrEqual(3);
  expect(count((x) => x.phase)).toHaveLength(2);
  expect(Math.min(...count((x) => x.phase))).toBeGreaterThanOrEqual(8);
}, 120_000);
