// The product set up as it is online: the real server with exactly the settings of render.yaml, a database cluster of its
// own (roles and their passwords belong to the whole cluster, so the shared one would lock the other tests out), and a
// stand-in for what Render puts before the server.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer as createHttpServer, request } from 'node:http';
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import EmbeddedPostgres from 'embedded-postgres';
import postgres from 'postgres';
import { beforeAll, expect, onTestFinished, test } from 'vitest';
import { parse } from 'yaml';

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

const databaseDir = mkdtempSync(path.join(tmpdir(), 'slipway-hosted-'));
let port: number;
let cluster: EmbeddedPostgres;
// Before the test's limit counts: writing the files of an empty cluster is most of the wait (83 of 111 seconds on a full PC),
// and none of it is the product's.
beforeAll(async () => {
  port = await freePort();
  cluster = new EmbeddedPostgres({ databaseDir: path.join(databaseDir, 'data'), port, user: 'postgres', password: 'postgres', persistent: true, onLog: () => {}, onError: () => {} });
  await cluster.initialise();
}, 240_000);

test('set up online, the product signs in with its own password and those of the first migration are refused', { timeout: 120_000 }, async () => {
  // As at Neon: the owner role is not a superuser. It may make databases and roles, and sees past row-level security.
  await cluster.start();
  onTestFinished(async () => { await cluster.stop(); rmSync(databaseDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); });
  const root = postgres(`postgres://postgres:postgres@127.0.0.1:${port}/postgres`, { max: 1 });
  await root`create role slipway_admin login createdb createrole bypassrls password 'admin-for-this-test'`;
  await root`create database slipway owner slipway_admin`;

  const url = (user: string, password: string) => `postgres://${user}:${encodeURIComponent(password)}@127.0.0.1:${port}/slipway`;
  const signIn = async (user: string, password: string) => {
    const sql = postgres(url(user, password), { max: 1 });
    try { return (await sql`select current_user as name`)[0]!.name as string; } catch (e) { return (e as { code: string }).code; } finally { await sql.end(); }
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
  expect(await signIn('slipway_app', 'slipway_app_dev')).toBe('28P01'); // refused: wrong password
  expect(await signIn('slipway_lab', 'slipway_lab_dev')).toBe('28P01');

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
  expect(await signIn('slipway_app', password)).toBe('28P01');
});
