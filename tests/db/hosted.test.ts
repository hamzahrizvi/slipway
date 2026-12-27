// The product set up as it is online: the real server, a database cluster of its own (roles and their passwords
// belong to the whole cluster, so the shared one would lock the other tests out), and passwords made for it.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import postgres from 'postgres';
import { expect, onTestFinished, test } from 'vitest';
import { pgCtl } from '../../src/db/embedded.ts';
import { copyEmptyCluster } from '../helpers/empty-cluster.ts';

const ROOT = path.resolve(import.meta.dirname, '../..');

async function freePort(): Promise<number> {
  const s = createServer().listen(0, '127.0.0.1');
  await once(s, 'listening');
  const { port } = s.address() as AddressInfo;
  s.close();
  await once(s, 'close');
  return port;
}

test('set up online, the product signs in with its own password and those of the first migration are refused', { timeout: 120_000 }, async () => {
  const databaseDir = mkdtempSync(path.join(tmpdir(), 'slipway-hosted-'));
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
  // As on RDS: the admin is not a superuser, it may only make databases and roles.
  const root = postgres(`postgres://postgres:postgres@127.0.0.1:${port}/postgres`, { max: 1 });
  await root`create role slipway_admin login createdb createrole password 'admin-for-this-test'`;
  await root`create database slipway owner slipway_admin`;
  await root.end();

  const url = (user: string, password: string) => `postgres://${user}:${password}@127.0.0.1:${port}/slipway`;
  const signIn = async (user: string, password: string) => {
    const sql = postgres(url(user, password), { max: 1 });
    try { return (await sql`select current_user as name`)[0]!.name as string; } catch (e) { return (e as { code: string }).code; } finally { await sql.end(); }
  };

  // Read from the server's log: on Windows, one refusal in 9,000 tried was lost on the way and only a cut connection arrived.
  const refused = async (user: string, password: string) => {
    const before = readFileSync(log, 'utf8').length;
    return (await signIn(user, password)) !== user && readFileSync(log, 'utf8').slice(before).includes(`password authentication failed for user "${user}"`);
  };

  /** Starts the server as the hosting does and waits until it listens. */
  const start = async (password: string) => {
    const app = spawn(process.execPath, ['src/main.ts'], {
      cwd: ROOT, env: { ...process.env, PORT: '0', HOST: '127.0.0.1', DATABASE_URL_ADMIN: url('slipway_admin', 'admin-for-this-test'), DATABASE_URL: undefined, APP_DB_PASSWORD: password, TRUST_PROXY: '1' },
    });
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

  const password = "made-during-set-up-it's";
  const { address, stop } = await start(password);
  expect(await signIn('slipway_app', password)).toBe('slipway_app');
  expect(await refused('slipway_app', 'slipway_app_dev')).toBe(true);
  expect(await refused('slipway_lab', 'slipway_lab_dev')).toBe(true);

  // The server works with that sign-in, and has been told about the gateway: each visitor has a limit of their own.
  expect((await fetch(`${address}/api/sandbox`, { method: 'POST' })).status).toBe(200);
  const change = async (visitor: string) =>
    (await fetch(`${address}/api/lab/customers`, { method: 'POST', headers: { 'x-visitor-address': visitor } })).status;
  for (let i = 0; i < 31; i++) await change('192.0.2.1');
  expect(await change('192.0.2.1')).toBe(429);
  expect(await change('192.0.2.2')).toBe(401); // counted alone: past the limit, and asked for a sandbox

  // A new password takes effect at the next start, and the one before it stops working.
  await stop();
  await start('a-later-one');
  expect(await signIn('slipway_app', 'a-later-one')).toBe('slipway_app');
  expect(await refused('slipway_app', password)).toBe(true);
});
