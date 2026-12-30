// The import in a process of its own, which the operating system kills in the middle of its work. The simulators are behind
// a web server in this process, so they see what a real provider would: a caller that is suddenly gone.
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import path from 'node:path';
import { afterAll, beforeAll, expect, it, onTestFinished } from 'vitest';
import type { HttpRequest, World } from '../../src/core/types.ts';
import { withTenant } from '../../src/db/pool.ts';
import { createHistoryImport } from '../../src/history/import.ts';
import type { ManualClock } from '../../src/lab/clock.ts';
import { checkWorld } from '../../src/lab/oracle.ts';
import { oldCompany } from '../../src/score/import.ts';
import { simServer } from '../contract/world.ts';
import { createTestDb } from '../helpers/db.ts';
import type { TestDb } from '../helpers/db.ts';
import { running } from './worker.ts';
import type { Settings } from './worker.ts';

const SEED = 81;
const [CUSTOMERS, PAYMENTS] = [200, 150];
const stripeServer = simServer();
const hubspotServer = simServer();
let dbs: TestDb[];
beforeAll(async () => { dbs = await Promise.all([createTestDb(), createTestDb()]); }, 60_000);
afterAll(() => Promise.all((dbs ?? []).map((db) => db.drop())));

/** What HubSpot holds, without its own ids and times. */
function held(w: World) {
  const { contacts, deals, associations } = w.hubspot.admin.snapshot();
  const owner = new Map(contacts.map((c) => [c.id, c.properties.stripe_customer_id]));
  const sorted = (properties: object) => Object.entries(properties).sort();
  return {
    contacts: contacts.map((c) => JSON.stringify(sorted(c.properties))).sort(),
    deals: deals.map((d) => JSON.stringify([sorted(d.properties), associations.filter((a) => a.dealId === d.id).map((a) => owner.get(a.contactId))])).sort(),
  };
}
const progress = async (db: TestDb) => (await db.admin`select state, customers_done, payments_done from imports`)[0];

/** The same import, in this process and with nothing to stop it. */
async function undisturbed(db: TestDb) {
  const { w, clock } = await oldCompany(db.sql, SEED, CUSTOMERS, PAYMENTS);
  const history = createHistoryImport({
    sql: db.sql, clock, secretsKey: Buffer.alloc(32, SEED), transportFor: (_, provider) => w[provider].handle,
  });
  await history.start(w.tenantId);
  while ((await progress(db))!.state !== 'finished') {
    while ((await w.step()) || (await history.step(w.tenantId)));
    clock.advance(1_000);
  }
  await w.settle();
  return { ...held(w), progress: await progress(db) };
}

async function killedThreeTimes(db: TestDb) {
  const { w, clock } = await oldCompany(db.sql, SEED, CUSTOMERS, PAYMENTS);
  const { user, pass, host, port, database } = db.sql.options as unknown as { user: string; pass: string; host: string[]; port: number[]; database: string };
  // 60 times as fast as the clock on the wall: at HubSpot's limit the import would take a quarter of an hour.
  const time = { from: clock.now().getTime(), at: Date.now(), speed: 60 };
  let worker: ChildProcess;
  const jobs = async () => (await withTenant(db.sql, w.tenantId, (tx) => tx`select kind from jobs where state = 'running'`)).map((r) => r.kind as string);
  const kills: { exit: unknown; running: string[] }[] = [];
  /** When this call comes in, the caller is killed: before the simulator does what it asks, or after, so that the answer finds nobody. */
  const plan: { at: (req: HttpRequest) => boolean; done: boolean }[] = [
    { at: (req) => req.url.includes('/contacts/batch/upsert') && w.hubspot.admin.snapshot().contacts.filter((c) => c.properties.stripe_customer_id).length > 80, done: true },
    { at: (req) => /\/customers\?.*starting_after/.test(req.url), done: false },
    { at: (req) => req.url.includes('/deals/batch/upsert') && w.hubspot.admin.snapshot().deals.length > 70, done: false },
  ];
  const watched = (provider: 'stripe' | 'hubspot') => async (req: HttpRequest) => {
    const due = plan[0]?.at(req) ? plan.shift() : undefined;
    if (due && !due.done) await kill();
    const answer = await w[provider].handle(req);
    if (due?.done) await kill();
    return answer;
  };
  const kill = async () => {
    const gone = once(worker, 'exit');
    worker.kill('SIGKILL');
    kills.push({ exit: (await gone)[1], running: await jobs() });
  };
  const settings: Settings = {
    ...time, database: `postgres://${user}:${pass}@${host[0]}:${port[0]}/${database}`, tenantId: w.tenantId,
    secretsKey: Buffer.alloc(32, SEED).toString('hex'), stripe: stripeServer(watched('stripe')), hubspot: hubspotServer(watched('hubspot')),
  };
  Object.assign(clock satisfies ManualClock, running(settings));
  onTestFinished(() => void worker?.kill('SIGKILL'));

  let ended: number | null = null;
  for (let starts = 1; ended === null; starts++) {
    expect(starts).toBeLessThanOrEqual(4);
    worker = spawn(process.execPath, [path.resolve(import.meta.dirname, 'worker.ts'), JSON.stringify(settings)], { stdio: ['ignore', 'inherit', 'inherit'] });
    [ended] = await once(worker, 'exit') as [number | null];
  }
  expect(ended).toBe(0);
  expect(kills).toEqual([
    { exit: 'SIGKILL', running: ['customer'] },
    { exit: 'SIGKILL', running: [] }, // while the import itself read Stripe's list
    { exit: 'SIGKILL', running: ['payment'] },
  ]);
  expect(checkWorld(w)).toEqual({ lost: [], duplicated: [], mismatched: [] });
  expect(await db.admin`select 1 from jobs where state <> 'done'`).toHaveLength(0);
  const incidents = await db.admin`select distinct cause, state from incidents`;
  expect([...incidents]).toEqual([{ cause: 'WORKER_CRASH', state: 'resolved' }]);
  return { ...held(w), progress: await progress(db) };
}

it(`a process that is killed three times and started again brings ${CUSTOMERS} customers and ${PAYMENTS} payments over as one that nobody stopped`, async () => {
  const [plain, killed] = await Promise.all([undisturbed(dbs[0]!), killedThreeTimes(dbs[1]!)]);
  expect(plain.progress).toEqual({ state: 'finished', customers_done: CUSTOMERS, payments_done: PAYMENTS });
  expect(plain.deals).toHaveLength(PAYMENTS);
  expect(killed).toEqual(plain);
}, 180_000);
