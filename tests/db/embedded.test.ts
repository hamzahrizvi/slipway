// A test file asks startDb() for the server while a dozen others keep it busy, so the answer can be slow. After a full
// run the server can be slow to stop as well.
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { connect, createServer } from 'node:net';
import type { AddressInfo, Socket } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import postgres from 'postgres';
import { expect, onTestFinished, test, vi } from 'vitest';
import { pgCtl, startDb } from '../../src/db/embedded.ts';
import { copyEmptyCluster } from '../helpers/empty-cluster.ts';

const ROOT = path.resolve(import.meta.dirname, '../..');

/** A checkout of its own, whose database is on that port. `run` is what its npm run db:start and db:stop do. */
function checkoutOn(port: number) {
  const checkout = mkdtempSync(path.join(tmpdir(), 'slipway-checkout-'));
  const modules = path.join(checkout, 'node_modules');
  mkdirSync(path.join(checkout, 'src/db'), { recursive: true });
  mkdirSync(modules);
  copyFileSync(path.join(ROOT, 'src/db/embedded.ts'), path.join(checkout, 'src/db/embedded.ts'));
  writeFileSync(path.join(checkout, 'package.json'), '{ "type": "module" }');
  writeFileSync(path.join(checkout, '.pgport'), String(port));
  // Only what embedded.ts needs, not the whole folder: the list of finished test databases in there is this checkout's own.
  const links = ['postgres', '@embedded-postgres'].map((name) => path.join(modules, name));
  for (const link of links) symlinkSync(path.join(ROOT, 'node_modules', path.basename(link)), link, 'junction');
  const data = path.join(checkout, '.pgdata');
  onTestFinished(async () => {
    if (existsSync(data)) await pgCtl(['stop', '-w', '-m', 'immediate', '-D', data]);
    for (const link of links) unlinkSync(link); // the links first, by themselves: what they point to is this checkout's own
    rmSync(checkout, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });
  const run = async (what: 'start' | 'stop', env = {}) => (await promisify(execFile)(process.execPath, [path.join(checkout, 'src/db/embedded.ts'), what],
    { env: { ...process.env, DATABASE_URL_ADMIN: undefined, ...env }, windowsHide: true })).stdout.trim();
  return { data, modules, run };
}

test('a server that is slow to answer is waited for, not started a second time', async () => {
  const real = new URL(await startDb());
  // In front of the real server: the first caller gets no answer at all, the next ones do.
  const open: Socket[] = [];
  const slow = createServer((socket) => {
    open.push(socket.on('error', () => {}));
    if (open.length === 1) return;
    const server = connect(Number(real.port), real.hostname).on('error', () => socket.destroy());
    socket.pipe(server).pipe(socket);
  });
  await new Promise<void>((done) => slow.listen(0, '127.0.0.1', done));
  const { port } = slow.address() as AddressInfo;
  onTestFinished(() => {
    for (const socket of open) socket.destroy();
    slow.close();
  });
  const { data, run } = checkoutOn(port);

  expect(await run('start')).toBe(`postgres://postgres:postgres@127.0.0.1:${port}/postgres`);
  expect(open.length).toBeGreaterThan(1);
  expect(existsSync(data)).toBe(false); // starting one begins with making this folder
});

test('a server that takes its time to stop is waited for, and a start meanwhile starts it again once it is down', { timeout: 120_000 }, async () => {
  const free = createServer().listen(0, '127.0.0.1');
  await once(free, 'listening');
  const { port } = free.address() as AddressInfo;
  await new Promise((done) => free.close(done));
  const { data, modules, run } = checkoutOn(port);
  copyEmptyCluster(data);
  // Before it goes, the server puts its last log away with this command: that makes the stop take 4 seconds.
  appendFileSync(path.join(data, 'postgresql.conf'), `\narchive_mode = on\narchive_command = '"${process.execPath.replaceAll('\\', '/')}" -e "setTimeout(Boolean, 4000)"'\n`);
  const file = () => readFileSync(path.join(data, 'postmaster.pid'), 'utf8').split('\n');
  const url = await run('start');
  const first = Number(file()[0]);
  // A database that a test file is done with goes before the server does: written out, a run's worth takes a minute.
  let sql = postgres(url, { max: 1 });
  await sql`create database slipway_test_done`;
  await sql.end();
  mkdirSync(path.join(modules, '.cache'));
  writeFileSync(path.join(modules, '.cache/finished-test-databases.txt'), 'slipway_test_done\n');

  const stopped = run('stop', { PGCTLTIMEOUT: '1' }); // pg_ctl itself then waits 1 second instead of 60
  await vi.waitUntil(() => file()[7]?.trim() === 'stopping', { timeout: 100_000 });
  const started = run('start');
  expect(await stopped).toBe('the database server is stopped');
  expect(readFileSync(path.join(data, 'server.log'), 'utf8')).toContain('checkpoint complete: shutdown');
  expect(existsSync(path.join(data, 'postmaster.pid')) && Number(file()[0]) === first).toBe(false); // it is really down
  expect(await started).toBe(url);
  sql = postgres(url, { max: 1 });
  expect(await sql`select datname from pg_database where datname like 'slipway%'`).toEqual([]);
  await sql.end();
  expect(Number(file()[0])).not.toBe(first);
});
