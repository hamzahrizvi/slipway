// A test file asks startDb() for the server while a dozen others keep it busy, so the answer can be slow. After a full
// run the server can be slow to stop as well.
import { execFile, spawn, spawnSync } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { once } from 'node:events';
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { connect, createServer } from 'node:net';
import type { AddressInfo, Socket } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, onTestFinished, test, vi } from 'vitest';
import type { TestContext } from 'vitest';
import { DONE_LIST, MAJOR, pgCtl, server, startDb } from '../../src/db/embedded.ts';
import { copyEmptyCluster } from '../helpers/empty-cluster.ts';

const ROOT = path.resolve(import.meta.dirname, '../..');
const WINDOWS = process.platform === 'win32';
// These tests start one program after another, and beside a full run starting one takes up to 30 times longer. On 31 December
// 2026 a test with a limit of 120 seconds took up to 137 with its clean-up, and one with a limit of 20 took 32. The clean-up of
// a test has as long as the test.
const [QUICK, LONG] = [60_000, 300_000];

/** A checkout of its own, whose database is on that port. `run` is what its npm run db:start and db:stop do, `ends` is how
 *  they end, with all they say. Only one version of Postgres is installed, so a checkout that finds an old server is one that
 *  asks for another version. With `own` it has the server's program for itself, for Windows only. */
function checkoutOn(t: Pick<TestContext, 'onTestFinished'>, port: number, major = MAJOR, own = false, limit = QUICK) {
  const checkout = mkdtempSync(path.join(tmpdir(), 'slipway-checkout-'));
  const modules = path.join(checkout, 'node_modules');
  mkdirSync(path.join(checkout, 'src/db'), { recursive: true });
  mkdirSync(modules);
  const code = readFileSync(path.join(ROOT, 'src/db/embedded.ts'), 'utf8');
  writeFileSync(path.join(checkout, 'src/db/embedded.ts'), code.replace(`MAJOR = ${MAJOR}`, `MAJOR = ${major}`));
  cpSync(path.join(ROOT, 'src/db/migrate.ts'), path.join(checkout, 'src/db/migrate.ts'));
  writeFileSync(path.join(checkout, 'package.json'), '{ "type": "module" }');
  writeFileSync(path.join(checkout, '.pgport'), String(port));
  // Only what embedded.ts needs, not the whole folder: some tests take it away.
  const server = '@embedded-postgres/windows-x64';
  const names = ['postgres', ...(own ? ['lib', 'share'].map((dir) => `${server}/native/${dir}`) : ['@embedded-postgres'])];
  if (own) for (const dir of ['dist', 'native/bin']) cpSync(path.join(ROOT, 'node_modules', server, dir), path.join(modules, server, dir), { recursive: true });
  if (own) cpSync(path.join(ROOT, 'node_modules', server, 'package.json'), path.join(modules, server, 'package.json'));
  const links = names.map((name) => path.join(modules, name));
  for (const link of links) symlinkSync(path.join(ROOT, 'node_modules', path.relative(modules, link)), link, 'junction');
  const home = path.join(checkout, '.pgdata');
  const data = path.join(home, String(major));
  t.onTestFinished(async () => {
    for (const dir of [data, home]) if (existsSync(path.join(dir, 'postmaster.pid'))) await pgCtl(['stop', '-w', '-m', 'fast', '-D', dir]); // it ends after its processes, which keep the folder
    for (const link of links) if (existsSync(link)) unlinkSync(link); // the links first, by themselves: what they point to is this checkout's own
    await rm(checkout, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); // rmSync would hold up the tests beside this one
  }, limit);
  const node = (...args: string[]) => promisify(execFile)(process.execPath, args, { cwd: checkout, env: { ...process.env, DATABASE_URL_ADMIN: undefined }, windowsHide: true });
  const run = async (what: 'start' | 'stop') => (await node('src/db/embedded.ts', what)).stdout.trim();
  const ends = (...args: string[]) => node(...args).then((r) => ({ code: 0, ...r }), (e: { code: number; stdout: string; stderr: string }) => ({ code: e.code, stdout: e.stdout, stderr: e.stderr }));
  /** The number of its server's process, as the server's own file has it. */
  const pid = () => Number(readFileSync(path.join(data, 'postmaster.pid'), 'utf8').split('\n')[0]);
  return { checkout, home, data, modules, links, run, ends, pid };
}

const query = async <T>(url: string, work: (sql: postgres.Sql) => Promise<T>): Promise<T> => {
  const sql = postgres(url, { max: 1, onnotice: () => {} });
  try { return await work(sql); } finally { await sql.end(); }
};
/** One line, and so no source text and no stack trace. */
const ONE_LINE = /^[^\n]+\n$/;

/** The number of a process that is gone. */
const gone = () => spawnSync(process.execPath, ['-e', '']).pid;

async function freePort(): Promise<number> {
  const free = createServer().listen(0, '127.0.0.1');
  await once(free, 'listening');
  const { port } = free.address() as AddressInfo;
  await new Promise((done) => free.close(done));
  return port;
}

test('a server that is slow to answer is waited for, not started a second time', { timeout: QUICK }, async () => {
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
test.concurrent('a server that takes its time to stop is waited for, and a start meanwhile starts it again once it is down', { timeout: LONG }, async (t) => {
  const { home, data, run } = checkoutOn(t, await freePort(), MAJOR, false, LONG);
  await copyEmptyCluster(data);
  // Before it goes, the server puts its last log away with this command: that makes the stop take 4 seconds.
  appendFileSync(path.join(data, 'postgresql.conf'), `\narchive_mode = on\narchive_command = '"${process.execPath.replaceAll('\\', '/')}" -e "setTimeout(Boolean, 4000)"'\n`);
  const file = () => readFileSync(path.join(data, 'postmaster.pid'), 'utf8').split('\n');
  const url = await run('start');
  const first = Number(file()[0]);
  // A database that a test file is done with goes before the server does: written out, a run's worth takes a minute.
  let sql = postgres(url, { max: 1 });
  await sql`create database slipway_test_done`;
  await sql.end();
  writeFileSync(path.join(home, path.basename(DONE_LIST)), 'slipway_test_done\n');

  const stopped = run('stop');
  await vi.waitUntil(() => file()[7]?.trim() === 'stopping', { timeout: 100_000 });
  const started = run('start');
  expect(await stopped).toBe('the database server is stopped');
  expect(readFileSync(`${data}.log`, 'utf8')).toMatch(/checkpoint starting: shutdown[^]*checkpoint complete/);
  expect(existsSync(path.join(data, 'postmaster.pid')) && Number(file()[0]) === first).toBe(false); // it is really down
  expect(await started).toBe(url);
  sql = postgres(url, { max: 1 });
  expect(await sql`select datname from pg_database where datname like 'slipway%'`).toEqual([]);
  await sql.end();
  expect(Number(file()[0])).not.toBe(first);
});

// Before version 18 a checkout kept its database in .pgdata itself.
test.concurrent("a checkout's own old server is stopped by a start and by a stop, also when npm took its files away", { timeout: LONG }, async (t) => {
  const port = await freePort();
  const { home, data, links, run } = checkoutOn(t, port, 17, false, LONG);
  await Promise.all([home, data].map(copyEmptyCluster));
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

test("another checkout's server of another version is named, with what to do, and not used", { timeout: QUICK }, async () => {
  const { port } = new URL(await startDb());
  const { home, run } = checkoutOn({ onTestFinished }, Number(port), 17);
  await expect(run('start')).rejects.toThrow(new RegExp(`Port ${port} is taken by Postgres ${MAJOR} from \\S.*, and Slipway needs 17: stop that one \\(npm run db:stop in its own checkout\\)`));
  expect(existsSync(home)).toBe(false);
});

test("a server of another version on the port ends db:migrate with the same one line as a start", { timeout: QUICK }, async () => {
  const { port } = new URL(await startDb());
  const { ends } = checkoutOn({ onTestFinished }, Number(port), 17);
  const [migrated, started] = await Promise.all([ends('src/db/migrate.ts'), ends('src/db/embedded.ts', 'start')]);
  expect(migrated).toEqual({ code: 1, stdout: '', stderr: expect.stringMatching(ONE_LINE) });
  expect(migrated).toEqual(started);
});

test('when npm ci broke off half-way, a start says in one line what to run', { timeout: QUICK }, async () => {
  const { links, ends } = checkoutOn({ onTestFinished }, await freePort());
  for (const link of links) unlinkSync(link);
  const start = await ends('src/db/embedded.ts', 'start');
  expect(start).toEqual({ code: 1, stdout: '', stderr: expect.stringMatching(ONE_LINE) });
  expect(start.stderr).toContain('run npm run db:stop, then npm ci');
});

// The rest needs a server that can be killed, refuse and fail. They share one checkout, one after the other, whether its
// server is up or not: on a busy PC, making each of them its own took longer than a test may.
describe('one checkout', () => {
  const cleanups: (() => Promise<unknown>)[] = [];
  let it: ReturnType<typeof checkoutOn>;
  let sleeper: ChildProcessWithoutNullStreams;
  beforeAll(async () => {
    if (WINDOWS) sleeper = startSleeper();
    it = checkoutOn({ onTestFinished: (undo) => void cleanups.push(async () => undo({} as TestContext)) }, await freePort(), MAJOR, WINDOWS);
    await copyEmptyCluster(it.data);
    appendFileSync(path.join(it.data, 'postgresql.conf'), '\nfsync = off\n'); // else it syncs a thousand files after each time it was killed
  }, 120_000);
  afterAll(async () => { sleeper?.stdin.end(); for (const undo of cleanups) await undo(); }, 120_000);

  // A connection made while pg_ctl held the whole process ran out of time: "write CONNECT_TIMEOUT".
  test('two programs begun at the same moment with the server stopped both get their connections', { timeout: LONG }, async () => {
    writeFileSync(path.join(it.checkout, 'four.ts'), `
      import postgres from 'postgres';
      import { startDb } from './src/db/embedded.ts';
      await Promise.all([1, 2, 3, 4].map(async () => {
        const sql = postgres(await startDb(), { max: 1 });
        await sql\`select pg_sleep(0.1)\`;
        await sql.end();
      }));
      console.log('done');`);
    const done = { code: 0, stdout: 'done\n', stderr: '' };
    expect(await Promise.all([it.ends('four.ts'), it.ends('four.ts')])).toEqual([done, done]);
  });

  // As when it was started from an administrator window. Here whatever would carry the signal refuses it, and the server is a real one.
  test('a server that refuses the stop is said to run still, and db:stop ends with an error', { timeout: LONG }, async () => {
    writeFileSync(path.join(it.checkout, 'refuse.mjs'), `
      import net from 'node:net';
      import { syncBuiltinESMExports } from 'node:module';
      const refused = Object.assign(new Error('refused'), { code: 'EPERM' });
      const { connect } = net;
      net.connect = (...to) => {
        if (!String(to[0]).includes('pgsignal_')) return connect(...to);
        const socket = new net.Socket();
        process.nextTick(() => socket.destroy(refused));
        return socket;
      };
      syncBuiltinESMExports();
      const kill = process.kill.bind(process);
      process.kill = (pid, signal) => { if (signal) throw refused; return kill(pid, signal); };`);
    const url = await it.run('start');
    const stop = await it.ends('--import', './refuse.mjs', 'src/db/embedded.ts', 'stop');
    expect(stop).toEqual({ code: 1, stdout: '', stderr: expect.stringMatching(ONE_LINE) });
    expect(stop.stderr).toContain(`the database server still runs and refuses to stop (process ${it.pid()})`);
    await query(url, (sql) => sql`select 1`);
  });

  test('a stop drops what is on the lists of runs that are gone and says what it cannot, and a start asked for meanwhile ends with a server that stays up', { timeout: LONG }, async () => {
    const url = await it.run('start');
    const first = it.pid();
    const sql = postgres(url, { max: 3 });
    await Promise.all(['at_work', 'killed', 'stuck'].map((name) => sql.unsafe(`create database slipway_test_${name}`)));
    await sql`alter database slipway_test_stuck is_template true`; // refuses to be dropped
    const lists = path.basename(DONE_LIST);
    const list = (process: number | string, ...names: string[]) => writeFileSync(path.join(it.home, `${lists}.${process}`), `${names.join('\n')}\n`);
    list(gone(), 'slipway_test_killed', 'slipway_test_never_made', 'template1'); // no test database, whatever a list says
    list(`${gone()}.taken-to-drop`, 'slipway_test_stuck');
    list(process.pid, 'slipway_test_at_work');

    // While this transaction is open, the stop cannot drop that database and waits.
    const held = await sql.reserve();
    await held`begin`;
    await held`comment on database slipway_test_killed is 'held'`;
    const stopped = it.ends('src/db/embedded.ts', 'stop');
    const waits = async () => (await sql`select 1 from pg_stat_activity where query like 'drop database%' and wait_event_type = 'Lock'`).length > 0;
    await vi.waitUntil(waits, { timeout: 60_000, interval: 100 });
    const started = it.run('start');
    await new Promise((done) => setTimeout(done, 2_000)); // long enough for that start to see the server that is still up
    await held`commit`;
    held.release();
    await sql.end();

    expect(await stopped).toEqual({ code: 0, stdout: 'the database server is stopped\n', stderr: expect.stringMatching(/^test databases are left[^\n]*\n$/) });
    expect(await started).toBe(url);
    expect(it.pid()).not.toBe(first);
    const there = await query(url, (up) => up`select datname from pg_database where datname like 'slipway%' or datname = 'template1' order by 1`);
    expect(there.map((d) => d.datname)).toEqual(['slipway_test_at_work', 'slipway_test_stuck', 'template1']);
    const left = readdirSync(it.home).filter((file) => file.startsWith(lists)).map((file) => readFileSync(path.join(it.home, file), 'utf8'));
    expect(left.sort()).toEqual(['slipway_test_at_work\n', 'slipway_test_stuck\n']);
  });

  // Windows starts each of the server's processes asleep. When the server is killed before it wakes one, that one stays.
  test('a server that was killed is started again although one of its processes keeps the port', { timeout: LONG }, async () => {
    const url = await it.run('start');
    const killed = it.pid();
    if (WINDOWS) await putToSleep(killed);
    process.kill(killed, 'SIGKILL');
    expect(await it.run('start')).toBe(url);
    await query(url, (sql) => sql`select 1`);
    expect(it.pid()).not.toBe(killed);
  });

  test('just after the server was killed, db:stop leaves none of its processes, and starts no other server', { timeout: LONG }, async () => {
    await it.run('start');
    const starts = () => readFileSync(`${it.data}.log`, 'utf8').match(/starting PostgreSQL/g)!.length;
    const [before, killed] = [starts(), it.pid()];
    const asleep = WINDOWS ? await putToSleep(killed) : undefined;
    process.kill(killed, 'SIGKILL');
    expect(await it.run('stop')).toBe('the database server is stopped');
    expect(starts()).toBe(before);
    for (const one of [killed, asleep]) if (one) expect(() => process.kill(one, 0)).toThrow();
    // npm ci replaces the server's files, and Windows refuses that for one that runs.
    if (WINDOWS) {
      const program = path.join(it.modules, '@embedded-postgres/windows-x64/native/bin/postgres.exe');
      renameSync(program, `${program}.away`);
      try {
        await vi.waitFor(() => appendFileSync(`${program}.away`, ''), { timeout: 10_000 }); // the virus scanner looks at it for a moment, a process stays
      } finally { renameSync(`${program}.away`, program); }
    }
  });

  test('a folder that was only half made is made again, and one that is whole is never called half-made', { timeout: LONG }, async () => {
    if (server(it.data)) await it.run('stop'); // as when the test before broke off
    appendFileSync(path.join(it.data, 'postgresql.conf'), '\nno_such_setting = 1\n');
    const start = await it.ends('src/db/embedded.ts', 'start');
    expect(start).toEqual({ code: 1, stdout: '', stderr: expect.stringMatching(ONE_LINE) });
    expect(start.stderr).toContain(`${it.data}.log`);
    expect(start.stderr).not.toMatch(/delete/);
    expect(existsSync(path.join(it.data, 'PG_VERSION'))).toBe(true);

    writeFileSync(`${it.data}.unfinished`, ''); // as a start leaves it that was killed while it made the folder
    // Making one for real takes up to two minutes on a busy PC.
    mkdirSync(path.join(it.modules, 'embedded-postgres'));
    await copyEmptyCluster(`${it.data}.whole`);
    writeFileSync(path.join(it.modules, 'embedded-postgres/index.js'), `const { renameSync } = require('node:fs');
      module.exports = class { constructor(o) { this.to = o.databaseDir; } async initialise() { renameSync(this.to + '.whole', this.to); } };`);
    await query(await it.run('start'), (sql) => sql`select 1`);
    expect(existsSync(`${it.data}.unfinished`)).toBe(false);
  });

  /** Suspends a process of each server whose number it is given, and answers with that process's own. One for both tests, begun
   *  before the first: on a busy PC PowerShell takes 10 to 50 seconds to start and to compile this. */
  function startSleeper(): ChildProcessWithoutNullStreams {
    const script = `$ErrorActionPreference = 'Stop'
      Add-Type -Name Sleeper -Namespace Slipway -MemberDefinition '[DllImport("ntdll.dll")] public static extern int NtSuspendProcess(IntPtr process);'
      while ($server = [Console]::In.ReadLine()) {
        $child = (Get-CimInstance Win32_Process -Filter "ParentProcessId=$server and CommandLine like '%io_worker%'" | Select-Object -First 1).ProcessId
        if ([Slipway.Sleeper]::NtSuspendProcess((Get-Process -Id $child).Handle) -ne 0) { throw 'not suspended' }
        [Console]::Out.WriteLine($child)
      }`;
    return spawn('powershell', ['-NoProfile', '-Command', script], { windowsHide: true });
  }

  /** Suspends one of the processes of this server and returns its number. */
  async function putToSleep(server: number): Promise<number> {
    let wrong = '';
    sleeper.stderr.on('data', (chunk) => { wrong += chunk; });
    const failed = once(sleeper, 'exit').then(() => { throw new Error(`no process was suspended: ${wrong}`); });
    sleeper.stdin.write(`${server}\n`);
    const asleep = Number(String((await Promise.race([once(sleeper.stdout, 'data'), failed]))[0]));
    expect(asleep).toBeGreaterThan(0);
    onTestFinished(() => { try { process.kill(asleep, 'SIGKILL'); } catch { /* gone, as it should be */ } });
    return asleep;
  }
});
