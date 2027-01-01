// The product set up as it is online: the real server with exactly the settings of render.yaml, a database cluster of its
// own (roles and their passwords belong to the whole cluster, so the shared one would lock the other tests out), and a
// stand-in for what Render puts before the server.
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync } from 'node:fs';
import { createServer as createHttpServer, request } from 'node:http';
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import postgres from 'postgres';
import { expect, onTestFinished, test } from 'vitest';
import { parse } from 'yaml';
import { MAJOR, pgCtl } from '../../src/db/embedded.ts';
import { createHubSpotSim } from '../../src/sim/hubspot.ts';
import { createStripeSim } from '../../src/sim/stripe.ts';
import { simServer } from '../contract/world.ts';
import { copyEmptyCluster, hostedFolder, removeLeftFolders } from '../helpers/empty-cluster.ts';
import { until } from '../helpers/server.ts';

const ROOT = path.resolve(import.meta.dirname, '../..');
/** Render gives every web service its own address in RENDER_EXTERNAL_URL. */
const ADDRESS = 'https://slipway-invented.onrender.example.test';
const stripeServer = simServer();
const hubspotServer = simServer();

async function freePort(): Promise<number> {
  const s = createServer().listen(0, '127.0.0.1');
  await once(s, 'listening');
  const { port } = s.address() as AddressInfo;
  s.close();
  await once(s, 'close');
  return port;
}

const { envVars } = parse(readFileSync(path.join(ROOT, 'render.yaml'), 'utf8')).services[0] as
  { envVars: { key: string; value?: string | number; sync?: false; generateValue?: true }[] };

/**
 * What stands before the server on Render, as far as the pages of Render and Cloudflare say: every request passes
 * Cloudflare, which writes the visitor's address over whatever CF-Connecting-IP says and behind whatever X-Forwarded-For
 * says. Other headers go through as sent.
 */
async function edge(server: string): Promise<number> {
  const gate = createHttpServer((req, res) => {
    const address = req.socket.remoteAddress!;
    const forwarded = [req.headers['x-forwarded-for'], address].filter(Boolean).join(', ');
    req.pipe(request(server + req.url, { method: req.method, headers: { ...req.headers, 'cf-connecting-ip': address, 'x-forwarded-for': forwarded } }, (answer) => {
      res.writeHead(answer.statusCode!, answer.headers);
      answer.pipe(res);
    }).on('error', () => res.destroy()));
  }).listen(0, '127.0.0.1');
  await once(gate, 'listening');
  onTestFinished(() => { gate.close(); gate.closeAllConnections(); });
  return (gate.address() as AddressInfo).port;
}

// It waits for a database server of its own to start and for the product to start on it twice: 127 and 128 seconds on a busy PC.
test('set up online, the product signs in with its own password and those of the first migration are refused', { timeout: 300_000 }, async () => {
  const databaseDir = mkdtempSync(hostedFolder());
  const port = await freePort();
  const data = path.join(databaseDir, 'data');
  const log = path.join(databaseDir, 'server.log');
  await copyEmptyCluster(data);
  onTestFinished(async () => {
    // Not the package's own stop(): it kills process by process, and a child the server starts meanwhile stays behind and keeps the folder.
    await pgCtl(['stop', '-w', '-m', 'immediate', '-D', data]);
    rmSync(databaseDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });
  expect(await pgCtl(['start', '-w', '-D', data, '-l', log, '-o', `-p ${port}`])).toBe(0);
  // As at Neon: the owner role is not a superuser. It may make databases and roles, and sees past row-level security.
  const root = postgres(`postgres://postgres:postgres@127.0.0.1:${port}/postgres`, { max: 1 });
  await root`create role slipway_admin login createdb createrole bypassrls password 'admin-for-this-test'`;
  await root`create database slipway owner slipway_admin`;
  const [kind] = await root`select current_setting('server_version_num')::int / 10000 as major, pg_encoding_to_char(encoding) as encoding from pg_database where datname = 'slipway'`;
  expect(kind).toEqual({ major: MAJOR, encoding: 'UTF8' });

  const url = (user: string, password: string) => `postgres://${user}:${encodeURIComponent(password)}@127.0.0.1:${port}/slipway`;
  const signIn = async (user: string, password: string) => {
    const sql = postgres(url(user, password), { max: 1 });
    try { return (await sql`select current_user as name`)[0]!.name as string; } catch (e) { return (e as { code: string }).code; } finally { await sql.end(); }
  };

  // Read from the server's log: on Windows, one refusal in 9,000 tried was lost on the way and only a cut connection arrived.
  const refused = async (user: string, password: string) => {
    const before = readFileSync(log, 'utf8').length;
    return (await signIn(user, password)) !== user && readFileSync(log, 'utf8').slice(before).includes(`password authentication failed for user "${user}"`);
  };

  /** Starts the server as Render does and waits until it listens. `more`: what else was typed in, or changed in the file. */
  const start = async (password: string, more: Record<string, string> = {}) => {
    // The two keys may be left empty.
    const asked: Record<string, string> = { DATABASE_URL_ADMIN: url('slipway_admin', 'admin-for-this-test'), STRIPE_SECRET_KEY: '', HUBSPOT_TOKEN: '' };
    const settings = envVars.map((v) => [v.key, v.generateValue ? password : v.sync === false ? asked[v.key] : String(v.value)]);
    // Nothing of this PC's own settings goes along, but what Windows needs. PORT is Render's to choose.
    const app = spawn(process.execPath, ['src/main.ts'], { cwd: ROOT, env: { SystemRoot: process.env.SystemRoot, PORT: '0', RENDER_EXTERNAL_URL: ADDRESS, ...Object.fromEntries(settings), ...more } });
    const gone = once(app, 'exit');
    const stop = async () => { app.kill(); await gone; };
    onTestFinished(stop);
    let said = '';
    const address = await new Promise<string>((ready, fail) => {
      const hear = (chunk: Buffer) => { said += chunk; const at = /^listening on (\S+)/m.exec(said)?.[1]; if (at) ready(at); };
      app.stdout.on('data', hear);
      app.stderr.on('data', hear);
      void gone.then(() => fail(new Error(`the server stopped before it was listening:\n${said}`)));
    });
    return { address, stop, log: () => said };
  };

  const password = 'B0jr/hAPOY7+g92AN0c9MN4yecczLMdwnx4OkA1KFUk='; // the kind that Render makes
  const { address, stop, log: said } = await start(password);
  expect(await signIn('slipway_app', password)).toBe('slipway_app');
  expect(await refused('slipway_app', 'slipway_app_dev')).toBe(true);
  expect(await refused('slipway_lab', 'slipway_lab_dev')).toBe(true);

  // The server works with that sign-in and no other: once it listens, the owner role is signed out.
  expect((await fetch(`${address}/api/sandbox`, { method: 'POST' })).status).toBe(200);
  expect(await root`select distinct usename from pg_stat_activity where datname = 'slipway' and backend_type = 'client backend'`).toEqual([{ usename: 'slipway_app' }]);
  await root.end();

  // Without the two keys it is the demo alone.
  expect(said()).toContain('lasting customer: off');
  expect((await fetch(`${address}/webhooks/stripe`, { method: 'POST', body: '{}' })).status).toBe(404);

  // Each visitor has a limit of their own, and made-up addresses do not get past it.
  const change = (gate: number, visitor: string, headers = {}) => new Promise<number>((done, fail) => {
    request({ host: '127.0.0.1', port: gate, localAddress: visitor, method: 'POST', path: '/api/lab/customers', headers }, (res) => {
      res.resume();
      done(res.statusCode!);
    }).on('error', fail).end();
  });
  const madeUp = (n: number) => ({ 'x-forwarded-for': `192.0.2.${n}`, 'x-visitor-address': `192.0.2.${n}`, 'cf-connecting-ip': `192.0.2.${n}` });
  /** One visitor goes past the limit. Another one, counted alone, is asked for a sandbox; counted with the first, refused. */
  const limits = async (address: string, header: string) => {
    const gate = await edge(address);
    expect(await Promise.all(Array.from({ length: 100 }, (_, n) => change(gate, '127.0.0.2', madeUp(n))))).toContain(429);
    expect(await change(gate, '127.0.0.3')).toBe(header ? 401 : 429);
  };
  await limits(address, String(envVars.find((v) => v.key === 'VISITOR_ADDRESS_HEADER')!.value));

  // A new password takes effect at the next start, and the one before it stops working. This start also has the two keys,
  // invented ones of the simulators that stand in for Stripe and HubSpot, and the way out of the guide: no header.
  await stop();
  const clock = { now: () => new Date(), sleep: async () => {} };
  const stripe = createStripeSim({ clock, seed: 9 });
  const hubspot = createHubSpotSim({ clock, seed: 9 });
  const later = await start("a-later-one's", {
    STRIPE_SECRET_KEY: stripe.admin.apiKey(), HUBSPOT_TOKEN: hubspot.admin.issueToken(), VISITOR_ADDRESS_HEADER: '',
    STRIPE_API_URL: stripeServer(stripe.handle), HUBSPOT_API_URL: hubspotServer(hubspot.handle),
  });
  await until('the lasting customer', () => later.log().includes('lasting customer: set up'));
  const { body } = await stripe.handle({ method: 'GET', url: 'https://api.stripe.com/v1/webhook_endpoints', headers: { authorization: `Bearer ${stripe.admin.apiKey()}` } });
  expect(JSON.parse(body).data).toMatchObject([{ url: `${ADDRESS}/webhooks/stripe` }]);
  await limits(later.address, '');
  expect(await signIn('slipway_app', "a-later-one's")).toBe('slipway_app');
  expect(await refused('slipway_app', password)).toBe(true);
});

test('the folder of a run that was cut off is removed, but not one that a server runs from or a run is at work in', async () => {
  const temp = mkdtempSync(path.join(tmpdir(), 'slipway-left-'));
  const inUse = path.join(ROOT, '.pgdata', String(MAJOR), 'postmaster.pid');
  onTestFinished(() => rmSync(temp, { recursive: true, force: true }));
  const folder = (name: string) => {
    mkdirSync(path.join(temp, name, 'data'), { recursive: true });
    return path.join(temp, name);
  };
  const ended = spawnSync(process.execPath, ['-e', '']).pid;
  const old = (name: string) => { const at = folder(name); utimesSync(at, 0, 0); return at; };
  const serving = (at: string) => { cpSync(inUse, path.join(at, 'data/postmaster.pid')); return at; };
  const left = [folder(`slipway-hosted-${ended}-abcdef`), old('slipway-hosted-abcdef')]; // before, the name did not say whose it was
  const kept = [mkdtempSync(hostedFolder(temp)), folder('slipway-hosted-ghijkl'), folder('something-else')];
  if (existsSync(inUse)) kept.push(serving(folder(`slipway-hosted-${ended}-mnopqr`))); // on GitHub the server is not ours

  await removeLeftFolders(temp);
  expect(left.filter(existsSync)).toEqual([]);
  expect(kept.filter(existsSync)).toEqual(kept);
});
