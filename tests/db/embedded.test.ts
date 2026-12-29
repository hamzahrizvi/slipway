// A test file asks startDb() for the server while a dozen others keep it busy, so the answer can be slow. After a full
// run the server can be slow to stop as well.
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { connect, createServer } from 'node:net';
import type { AddressInfo, Socket } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import postgres from 'postgres';
import { expect, onTestFinished, test, vi } from 'vitest';
import type { TestContext } from 'vitest';
import { MAJOR, pgCtl, startDb } from '../../src/db/embedded.ts';
import { copyEmptyCluster } from '../helpers/empty-cluster.ts';

const ROOT = path.resolve(import.meta.dirname, '../..');

/** A checkout of its own, whose database is on that port. `run` is what its npm run db:start and db:stop do.
 *  Only one version of Postgres is installed, so a checkout that finds an old server is one that asks for another version. */
function checkoutOn(t: Pick<TestContext, 'onTestFinished'>, port: number, major = MAJOR) {
  const checkout = mkdtempSync(path.join(tmpdir(), 'slipway-checkout-'));
  const modules = path.join(checkout, 'node_modules');
  mkdirSync(path.join(checkout, 'src/db'), { recursive: true });
  mkdirSync(modules);
  const code = readFileSync(path.join(ROOT, 'src/db/embedded.ts'), 'utf8');
  writeFileSync(path.join(checkout, 'src/db/embedded.ts'), code.replace(`MAJOR = ${MAJOR}`, `MAJOR = ${major}`));
  writeFileSync(path.join(checkout, 'package.json'), '{ "type": "module" }');
  writeFileSync(path.join(checkout, '.pgport'), String(port));
  // Only what embedded.ts needs, not the whole folder: the list of finished test databases in there is this checkout's own.
  const links = ['postgres', '@embedded-postgres'].map((name) => path.join(modules, name));
  for (const link of links) symlinkSync(path.join(ROOT, 'node_modules', path.basename(link)), link, 'junction');
  const home = path.join(checkout, '.pgdata');
  const data = path.join(home, String(major));
  t.onTestFinished(async () => {
    for (const dir of [data, home]) if (existsSync(path.join(dir, 'postmaster.pid'))) await pgCtl(['stop', '-w', '-m', 'immediate', '-D', dir]);
    for (const link of links) if (existsSync(link)) unlinkSync(link); // the links first, by themselves: what they point to is this checkout's own
    rmSync(checkout, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });
  const run = async (what: 'start' | 'stop') => (await promisify(execFile)(process.execPath, [path.join(checkout, 'src/db/embedded.ts'), what],
    { env: { ...process.env, DATABASE_URL_ADMIN: undefined }, windowsHide: true })).stdout.trim();
  return { home, data, modules, links, run };
}

async function freePort(): Promise<number> {
  const free = createServer().listen(0, '127.0.0.1');
  await once(free, 'listening');
  const { port } = free.address() as AddressInfo;
  await new Promise((done) => free.close(done));
  return port;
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
  const { data, run } = checkoutOn({ onTestFinished }, port);

  expect(await run('start')).toBe(`postgres://postgres:postgres@127.0.0.1:${port}/postgres`);
  expect(open.length).toBeGreaterThan(1);
  expect(existsSync(data)).toBe(false); // starting one begins with making this folder
});

// This one and the next mostly wait, each for servers of its own, so they wait side by side.
test.concurrent('a server that takes its time to stop is waited for, and a start meanwhile starts it again once it is down', { timeout: 120_000 }, async (t) => {
  const { data, modules, run } = checkoutOn(t, await freePort());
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

  const stopped = run('stop');
  await vi.waitUntil(() => file()[7]?.trim() === 'stopping', { timeout: 100_000 });
  const started = run('start');
  expect(await stopped).toBe('the database server is stopped');
  expect(readFileSync(path.join(data, 'server.log'), 'utf8')).toMatch(/checkpoint starting: shutdown[^]*checkpoint complete/);
  expect(existsSync(path.join(data, 'postmaster.pid')) && Number(file()[0]) === first).toBe(false); // it is really down
  expect(await started).toBe(url);
  sql = postgres(url, { max: 1 });
  expect(await sql`select datname from pg_database where datname like 'slipway%'`).toEqual([]);
  await sql.end();
  expect(Number(file()[0])).not.toBe(first);
});

// Before version 18 a checkout kept its database in .pgdata itself.
test.concurrent("a checkout's own old server is stopped by a start and by a stop, also when npm took its files away", { timeout: 120_000 }, async (t) => {
  const port = await freePort();
  const { home, data, links, run } = checkoutOn(t, port, 17);
  copyEmptyCluster(home);
  copyEmptyCluster(data);
  const old = path.join(home, 'postmaster.pid');
  const startOld = async (on: number) => {
    expect(await pgCtl(['start', '-w', '-D', home, '-l', path.join(home, 'server.log'), '-o', `-p ${on}`])).toBe(0);
    expect(existsSync(old)).toBe(true);
  };

  writeFileSync(path.join(home, 'pg_hba.conf'), 'host all all all reject'); // it takes no connection, as when npm install replaced its files on Windows
  await startOld(port);
  const sql = postgres(await run('start'), { max: 1 });
  expect(path.resolve((await sql`show data_directory`)[0]!.data_directory)).toBe(data);
  await sql.end();
  expect(existsSync(old)).toBe(false);

  await startOld(await freePort()); // now the new one runs as well
  for (const link of links) unlinkSync(link); // on Windows npm ci stops half-way at the server's own files, with these gone
  expect(await run('stop')).toBe('the database server is stopped');
  expect([old, path.join(data, 'postmaster.pid')].filter(existsSync)).toEqual([]);
});

test("another checkout's server of another version is named, with what to do, and not used", async () => {
  const { port } = new URL(await startDb());
  const { home, run } = checkoutOn({ onTestFinished }, Number(port), 17);
  await expect(run('start')).rejects.toThrow(new RegExp(`Port ${port} is taken by Postgres ${MAJOR} from \\S.*, and Slipway needs 17: stop that one \\(npm run db:stop in its own checkout\\)`));
  expect(existsSync(home)).toBe(false);
});
