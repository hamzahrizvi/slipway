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
import { copyEmptyCluster, hostedFolder, removeLeftFolders } from '../helpers/empty-cluster.ts';

const ROOT = path.resolve(import.meta.dirname, '../..');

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

test('set up online, the product signs in with its own password and those of the first migration are refused', { timeout: 120_000 }, async () => {
  const databaseDir = mkdtempSync(hostedFolder());
  const port = await freePort();
  const data = path.join(databaseDir, 'data');
  const log = path.join(databaseDir, 'server.log');
  copyEmptyCluster(data);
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

  /** Starts the server as Render does and waits until it listens. */
  const start = async (password: string) => {
    const asked: Record<string, string> = { DATABASE_URL_ADMIN: url('slipway_admin', 'admin-for-this-test') };
    const settings = envVars.map((v) => [v.key, v.generateValue ? password : v.sync === false ? asked[v.key] : String(v.value)]);
    // Nothing of this PC's own settings goes along, but what Windows needs. PORT is Render's to choose.
    const app = spawn(process.execPath, ['src/main.ts'], { cwd: ROOT, env: { SystemRoot: process.env.SystemRoot, PORT: '0', ...Object.fromEntries(settings) } });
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
    return { address, stop };
  };

  const password = 'B0jr/hAPOY7+g92AN0c9MN4yecczLMdwnx4OkA1KFUk='; // the kind that Render makes
  const { address, stop } = await start(password);
  expect(await signIn('slipway_app', password)).toBe('slipway_app');
  expect(await refused('slipway_app', 'slipway_app_dev')).toBe(true);
  expect(await refused('slipway_lab', 'slipway_lab_dev')).toBe(true);

  // The server works with that sign-in and no other: once it listens, the owner role is signed out.
  expect((await fetch(`${address}/api/sandbox`, { method: 'POST' })).status).toBe(200);
  expect(await root`select distinct usename from pg_stat_activity where datname = 'slipway' and backend_type = 'client backend'`).toEqual([{ usename: 'slipway_app' }]);
  await root.end();

  // Each visitor has a limit of their own, and made-up addresses do not get past it.
  const gate = await edge(address);
  const change = (visitor: string, headers = {}) => new Promise<number>((done, fail) => {
    request({ host: '127.0.0.1', port: gate, localAddress: visitor, method: 'POST', path: '/api/lab/customers', headers }, (res) => {
      res.resume();
      done(res.statusCode!);
    }).on('error', fail).end();
  });
  const madeUp = (n: number) => ({ 'x-forwarded-for': `192.0.2.${n}`, 'x-visitor-address': `192.0.2.${n}`, 'cf-connecting-ip': `192.0.2.${n}` });
  expect(await Promise.all(Array.from({ length: 100 }, (_, n) => change('127.0.0.2', madeUp(n))))).toContain(429);
  expect(await change('127.0.0.3')).toBe(401); // counted alone: past the limit, and asked for a sandbox

  // A new password takes effect at the next start, and the one before it stops working.
  await stop();
  await start("a-later-one's");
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
