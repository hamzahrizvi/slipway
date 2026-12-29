// The composition root: the one place that joins the product to the lab for the public demo.
// Settings come from the environment, all optional. `npm start`, and nothing else, adds those of a .env file when there is one:
//   DATABASE_URL_ADMIN  the owner's connection, used for migrations. Absent: the local dev Postgres is started.
//   DATABASE_URL        the product's connection (role slipway_app). Absent: the admin URL with that role and
//                       APP_DB_PASSWORD, or the dev password that migration 001 gives the role.
//   APP_DB_PASSWORD     set it online. Every start gives slipway_app this password and takes slipway_lab's away.
//                       Not on a developer machine: the roles are shared by every database there, the tests' included.
//   SESSION_SECRET      signs the sandbox cookie. Absent: a random one for this process. Sandboxes live in
//                       this process's memory, so a cookie could not outlive a restart anyway.
//   VISITOR_ADDRESS_HEADER  the header that holds the visitor's address. The gateway before the server must overwrite it
//                       on every request (render.yaml, infra/service.tf). Absent: behind a gateway the limit on changes
//                       counts all visitors as one.
//   STRIPE_SECRET_KEY, HUBSPOT_TOKEN, PUBLIC_URL  the secret key of a Stripe sandbox, the token of a HubSpot test account and
//                       the address at which the internet reaches this server. All three: the server also keeps one lasting
//                       customer on those accounts (src/demo/lasting.ts). A Stripe key that is no test key stops the start.
//   RENDER_EXTERNAL_URL  set by Render itself: the address of this server there. It stands in for PUBLIC_URL.
//   STRIPE_API_URL, HUBSPOT_API_URL  where the two are called instead, for a trial against simulators behind web servers.
//   PORT (8080), HOST (0.0.0.0), MAX_SANDBOXES (30), SANDBOX_TTL_MS (3600000)
import { randomBytes } from 'node:crypto';
import postgres from 'postgres';
import { buildServer } from './api/server.ts';
import type { Clock } from './core/types.ts';
import { migrate } from './db/migrate.ts';
import { deleteLeftoverSandboxes } from './demo/cleanup.ts';
import { openLasting, readAccounts } from './demo/lasting.ts';
import { startLoop } from './demo/loop.ts';
import { createWorld } from './lab/world.ts';
import { setRolePasswords } from './db/passwords.ts';

const env = process.env;
const number = (name: string): number | undefined => (env[name] ? Number(env[name]) : undefined);
const quiet = { onnotice: () => {} };

let accounts: ReturnType<typeof readAccounts>;
try {
  accounts = readAccounts({ ...env, PUBLIC_URL: env.PUBLIC_URL || env.RENDER_EXTERNAL_URL }, console.log);
} catch (e) {
  console.error((e as Error).message); // names the setting and never shows its value
  process.exit(1);
}

let adminUrl = env.DATABASE_URL_ADMIN;
if (!adminUrl) {
  // Local dev, as in src/db/migrate.ts: the product lives in its own database, "slipway".
  const { startDb } = await import('./db/embedded.ts');
  const local = new URL(await startDb().catch((e: Error) => { console.error(e.message); process.exit(1); }));
  const root = postgres(local.href, { max: 1, ...quiet });
  if (!(await root`select 1 from pg_database where datname = 'slipway'`).length) await root`create database slipway`;
  await root.end();
  local.pathname = '/slipway';
  adminUrl = local.href;
}
const admin = postgres(adminUrl, { max: 1, ...quiet });
console.log('migrations applied:', await migrate(admin));
if (env.APP_DB_PASSWORD) await setRolePasswords(admin, env.APP_DB_PASSWORD);
await admin.end();

const appUrl = new URL(adminUrl);
appUrl.username = 'slipway_app';
appUrl.password = env.APP_DB_PASSWORD ?? 'slipway_app_dev';

const clock: Clock = { now: () => new Date(), sleep: (ms) => new Promise((done) => setTimeout(done, ms)) };
const sql = postgres(env.DATABASE_URL ?? appUrl.href, quiet);
const lasting = accounts && await openLasting({ sql, clock, accounts, log: console.log });
const app = buildServer({
  sql,
  clock,
  // A visitor gets a customer half-way through a rollout: connected, with some history, not live yet.
  createWorld: (o) => createWorld({ ...o, live: false, company: true }),
  sessionSecret: env.SESSION_SECRET ?? randomBytes(32).toString('hex'),
  maxSandboxes: number('MAX_SANDBOXES'),
  sandboxTtlMs: number('SANDBOX_TTL_MS'),
  visitorHeader: env.VISITOR_ADDRESS_HEADER,
  receiveStripe: lasting?.receive,
  logger: true,
});
console.log('demo customers left behind and deleted:', await deleteLeftoverSandboxes(sql, clock.now()));
const stopLoop = startLoop(app.worlds, { visits: { clock, of: app.visit } });

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, async () => {
    // Render ends the process by force after 30 seconds. What this one had no time for, the next start puts right.
    setTimeout(() => { console.error('stopped before everything had ended'); process.exit(1); }, 25_000).unref();
    // A connection that gets its last answer from now on would stay open for over a minute, and the server with it.
    setInterval(() => app.server.closeIdleConnections(), 250).unref();
    setTimeout(() => app.server.closeAllConnections(), 10_000).unref(); // a request that does not end
    stopLoop();
    const resting = lasting?.stop();
    await app.close();
    await resting;
    await sql.end();
  });
}

console.log('listening on', await app.listen({ port: number('PORT') ?? 8080, host: env.HOST ?? '0.0.0.0' }));
lasting?.start();
