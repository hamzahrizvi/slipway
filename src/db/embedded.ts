// Local Postgres for dev and tests. `node src/db/embedded.ts start|stop`.
// With DATABASE_URL_ADMIN set (CI service container) nothing is started or stopped.
import { execFile, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { connect, createServer } from 'node:net';
import type { Server } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import type postgres from 'postgres';

/** The Postgres that is online, and so the one that runs here and in the workflows (tests/db/version.test.ts). */
export const MAJOR = 18;
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const HOME = path.join(ROOT, '.pgdata'); // up to version 19 beta the database itself was in here; its files are left alone
export const DATA_DIR = path.join(HOME, String(MAJOR));
// Not in that folder: a server that was killed first opens every file in it, and waits half a minute for one that is in use.
const LOG = `${DATA_DIR}.log`;
// Several checkouts on one PC can each run their own server: a git-ignored `.pgport` file holds that checkout's port.
const PORT_FILE = path.join(ROOT, '.pgport');
export const PORT = existsSync(PORT_FILE) ? Number(readFileSync(PORT_FILE, 'utf8')) : 54329;
/** The names of test databases that nobody needs any more. With the number of a process behind it, a list holds what that
 *  process made (src/lab/scratch-db.ts), and nobody needs those once the process is gone. Kept beside the databases
 *  themselves: in node_modules, `npm ci` would forget them. */
export const DONE_LIST = path.join(HOME, 'finished-test-databases.txt');
const LOCAL_URL = `postgres://postgres:postgres@127.0.0.1:${PORT}/postgres`;

const incomplete = () => new Error('node_modules is not complete, as when npm ci breaks off because the database server still runs: run npm run db:stop, then npm ci');

// Loaded only when used: `db:stop` must also work without them (see interrupt).
async function load(name: string) {
  try {
    return await import(name);
  } catch (e) {
    throw (e as { code?: string }).code === 'ERR_MODULE_NOT_FOUND' ? incomplete() : e;
  }
}
const driver = async () => (await load('postgres')).default as typeof postgres;

const WINDOWS = process.platform === 'win32';
const TURN = (WINDOWS ? '//./pipe/' : `${tmpdir()}/`) + `slipway-db-${createHash('sha256').update(HOME.toLowerCase()).digest('hex').slice(0, 16)}`;

/** Only one process at a time starts or stops this checkout's server. Undefined while another one is at it, else to be
 *  closed. A process that is killed gives its turn back, as the system closes the pipe. */
async function takeTurn(): Promise<Server | undefined> {
  const turn = createServer((socket) => socket.destroy());
  try {
    await once(turn.listen(TURN), 'listening');
    return turn;
  } catch (e) {
    if ((e as { code?: string }).code !== 'EADDRINUSE') throw e;
    if (WINDOWS) return undefined;
    // Elsewhere it is a file, and stays there when its process is killed. Nobody answers on it then.
    // ponytail: of two processes that find such a file at the same moment, one can remove the file the other has just made.
    const socket = connect(TURN);
    const nobody = await new Promise((done) => socket.on('connect', () => done(false)).on('error', (e: { code?: string }) => done(e.code === 'ECONNREFUSED')));
    socket.destroy();
    if (nobody) rmSync(TURN, { force: true });
    return undefined;
  }
}

// "Up" means it runs a query. "Busy" is a server that is there but is still starting, or has no time for us now.
// One of another version says where it lives.
async function look(): Promise<'up' | 'busy' | 'stopped' | { major: number; folder: string }> {
  const sql = (await driver())(LOCAL_URL, { max: 1, connect_timeout: 2 });
  try {
    const [at] = await sql<{ major: number; folder: string }[]>`
      select current_setting('server_version_num')::int / 10000 as major, current_setting('data_directory') as folder`;
    return at!.major === MAJOR ? 'up' : at!;
  } catch (e) {
    return (e as { code?: string }).code === 'ECONNREFUSED' ? 'stopped' : 'busy';
  } finally {
    await sql.end({ timeout: 1 });
  }
}

export function alive(pid: number): boolean {
  try { return process.kill(pid, 0); } catch (e) { return (e as { code?: string }).code === 'EPERM'; } // 0 only asks whether it is there
}

const fileOf = (folder: string) => path.join(folder, 'postmaster.pid');

/** What the server says of itself in the file it keeps while it is there. Killed, it leaves the file. */
export function server(folder = DATA_DIR): { pid: number; state?: string } | undefined {
  try {
    const lines = readFileSync(fileOf(folder), 'utf8').split('\n');
    const pid = Number(lines[0]);
    return pid > 0 && alive(pid) ? { pid, state: lines[7]?.trim() } : undefined;
  } catch { return undefined; }
}

/** The servers of this checkout, whatever folder their data is in, and the processes that are left of servers that are gone:
 *  Windows starts each of them asleep, and one whose server is killed before it wakes it sleeps for ever. It keeps the
 *  server's files from being replaced, and a new server from starting. */
async function running(): Promise<{ servers: number[]; left: number[] }> {
  const known = [DATA_DIR, HOME].flatMap((folder) => server(folder)?.pid ?? []);
  if (!WINDOWS) return { servers: known, left: [] }; // there they end with their server, and files in use can be replaced
  const list = "$ErrorActionPreference = 'Stop'; [Console]::OutputEncoding = [Text.Encoding]::UTF8; Get-CimInstance Win32_Process -Filter 'Name=''postgres.exe''' |"
    + " ForEach-Object { '{0}|{1}|{2}|{3}' -f $_.ProcessId, $_.ParentProcessId, $_.CreationDate.Ticks, $_.CommandLine }";
  const { stdout } = await promisify(execFile)('powershell', ['-NoProfile', '-Command', list], { windowsHide: true, maxBuffer: 2 ** 26 })
    .catch(() => { throw new Error('Windows does not say which processes run, so the database server may still be there: try again'); });
  const same = (text: string) => text.replaceAll('\\', '/').toLowerCase();
  const all = stdout.split(/\r?\n/).filter(Boolean).map((line) => {
    const [pid, parent, born, ...command] = line.split('|');
    return { pid: Number(pid), parent: Number(parent), born: Number(born), command: same(command.join('|')) };
  });
  const ours = all.filter((p) => [`${ROOT}/node_modules/@embedded-postgres/`, `"${DATA_DIR}"`, `"${HOME}"`].some((at) => p.command.includes(same(at)))
    || (!p.command && known.includes(p.pid))); // nobody but an administrator sees the command of what an administrator started
  const child = (p: { command: string }) => p.command.includes(' --forkchild');
  return {
    servers: ours.filter((p) => !p.command || (p.command.includes(' -d ') && !child(p))).map((p) => p.pid),
    left: ours.filter((p) => child(p) && !all.some((q) => q.pid === p.parent && q.born <= p.born)).map((p) => p.pid),
  };
}

/**
 * Asks a server to stop as `pg_ctl stop -m fast` does, and says whether it took that. Not with pg_ctl, nor with anything
 * else from a package: on Windows `npm ci` fails half-way while a server runs from node_modules, and then those are gone.
 */
function interrupt(pid: number): Promise<boolean> {
  if (!WINDOWS) {
    try { return Promise.resolve(process.kill(pid, 'SIGINT')); } catch { return Promise.resolve(false); }
  }
  // Windows has no signals. Postgres takes their numbers from this pipe and sends them back; 2 is SIGINT.
  return new Promise((done) => {
    const pipe = connect(`//./pipe/pgsignal_${pid}`, () => pipe.write(Buffer.of(2)));
    pipe.on('data', () => { done(true); pipe.destroy(); }).on('error', () => done(false)).on('close', () => done(false));
  });
}

function kill(pid: number): boolean {
  try { return process.kill(pid, 'SIGKILL'); } catch { return false; }
}

/** Stops the server of that folder and waits until it is down, however long its last checkpoint takes. False when none runs there. */
async function halt(folder: string): Promise<boolean> {
  const there = server(folder);
  if (!there || !(await interrupt(there.pid))) return false;
  while (server(folder)?.pid === there.pid) await sleep(200);
  return true;
}

/** An empty cluster, in UTF-8 as online: left to itself, Postgres takes the character set and the language of this PC. */
export async function makeCluster(databaseDir: string): Promise<void> {
  const { default: EmbeddedPostgres } = (await load('embedded-postgres')) as typeof import('embedded-postgres');
  await new EmbeddedPostgres({
    databaseDir, user: 'postgres', password: 'postgres', persistent: true,
    initdbFlags: ['--encoding=UTF8', '--locale=C'], onLog: () => {}, onError: () => {},
  }).initialise();
}

// pg_ctl detaches the server and sends its output to a log file. Nothing is inherited from us:
// a postgres.exe child holding our stdout pipe is what made an earlier probe hang.
// Not spawnSync: whatever else this process waits for would stand still, and a connection that is made meanwhile would run out
// of time although the server had answered.
export async function pgCtl(args: string[]): Promise<number | null> {
  const bin: { pg_ctl: string } = await load(`@embedded-postgres/${WINDOWS ? 'windows' : process.platform}-${process.arch}`);
  const child = spawn(bin.pg_ctl, args, { stdio: 'ignore', windowsHide: true });
  return new Promise((done) => child.on('exit', done).on('error', () => done(null)));
}

/** Starts the server if needed and returns the superuser URL. Safe to call repeatedly and from several processes.
 *  When it cannot, the message of its error is one plain line that says what to do. */
export async function startDb(): Promise<string> {
  if (process.env.DATABASE_URL_ADMIN) return process.env.DATABASE_URL_ADMIN;
  return (starting ??= bringUp().finally(() => { starting = undefined; }));
}
let starting: Promise<string> | undefined;

async function bringUp(): Promise<string> {
  let launches = 0;
  for (let round = 1, unanswered = 0; unanswered < 300; round++) {
    const seen = await look(); // before our turn: many ask at once, and nearly always the server is up
    const turn = await takeTurn();
    if (turn) {
      try {
        const found = seen === 'up' ? seen : await look();
        if (found === 'up') return LOCAL_URL;
        const there = server();
        // A server that was killed leaves its file, and sometimes a process that keeps its port. When its number has gone to
        // another program meanwhile, it only looks as if it were there.
        if (WINDOWS && existsSync(fileOf(DATA_DIR)) && (!there || round % 25 === 0)) {
          const { servers, left } = await running();
          if (!there || !servers.includes(there.pid)) {
            left.forEach(kill);
            rmSync(fileOf(DATA_DIR), { force: true });
            continue;
          }
        }
        if (there) {
          // Killed, it first saves every file it has when it starts, and before it stops it writes out every new page. Either
          // can take minutes, and it says that it is at it.
          if (found !== 'busy' || there.state === 'ready') unanswered++;
        // This checkout's own server from before the move to this version. It can be busy for ever: on Windows it cannot take a
        // connection any more once `npm install` has put the new version where it runs from.
        } else if (found !== 'stopped' && (await halt(HOME))) {
          console.error(`stopped the old Postgres server of this checkout, Slipway now runs on ${MAJOR}`);
        } else if (typeof found === 'object') {
          throw new Error(`Port ${PORT} is taken by Postgres ${found.major} from ${found.folder}, and Slipway needs ${MAJOR}: stop that one (npm run db:stop in its own checkout), or write another port in ${PORT_FILE}`);
        } else if (found === 'busy') {
          unanswered++;
        // More than once: the processes of a server that was killed can keep a new one from starting until they are gone.
        } else if (launches++ < 3) {
          if (await launch()) return LOCAL_URL;
        } else {
          throw new Error(`postgres did not start, see ${LOG}`);
        }
      } finally {
        turn.close();
      }
    }
    await sleep(200);
  }
  throw new Error(server() ? `postgres runs but does not answer, see ${LOG}`
    : `Port ${PORT} is taken by something that does not answer as Postgres does: stop it, or write another port in ${PORT_FILE}`);
}

/** Starts the server that is not there, and first makes its folder if need be. True once it is up. */
async function launch(): Promise<boolean> {
  const unfinished = `${DATA_DIR}.unfinished`; // there while the folder is being made: with it, the folder is only half there
  if (existsSync(unfinished)) rmSync(DATA_DIR, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  if (!existsSync(DATA_DIR)) {
    mkdirSync(HOME, { recursive: true });
    writeFileSync(unfinished, '');
    await makeCluster(DATA_DIR);
    const made = readFileSync(path.join(DATA_DIR, 'PG_VERSION'), 'utf8').trim();
    if (made !== String(MAJOR)) throw new Error(`node_modules still has Postgres ${made}, and Slipway needs ${MAJOR}: run npm ci`);
    rmSync(unfinished);
  }
  // Every 5 minutes, as is usual, a checkpoint falls in the middle of a full test run. It syncs thousands of small files,
  // and whoever is making a database then waits up to a minute. Later costs nothing here but a slower start after a crash.
  // It waits a minute at most and then says that it failed, though the server may still be at its files.
  const status = await pgCtl(['start', '-w', '-D', DATA_DIR, '-l', LOG, '-o', `-p ${PORT} -c max_connections=200 -c checkpoint_timeout=1h`]);
  if (status === null) throw incomplete();
  return status === 0;
}

/** Drops the test databases that nobody needs any more and returns their names. What cannot be dropped stays on its list,
 *  and is said. The lists of processes that still run are left alone. */
export async function dropListed(url?: string): Promise<string[]> {
  // ponytail: when another program has been given the number of a process that is gone, its list waits until that one ends too.
  const nobodys = (existsSync(HOME) ? readdirSync(HOME) : []).filter((file) => {
    const [, ofProcess] = /^finished-test-databases\.txt(?:\.(\d+)(?:\..+)?)?$/.exec(file) ?? [, 'none'];
    return ofProcess !== 'none' && !(ofProcess && alive(Number(ofProcess)));
  });
  const lists = nobodys.flatMap((file) => {
    const mine = `${DONE_LIST}.${process.pid}.${randomUUID()}`;
    try { renameSync(path.join(HOME, file), mine); } catch { return []; } // another run has just taken it
    return { mine, names: readFileSync(mine, 'utf8').split('\n').filter((name) => /^slipway_test_\w+$/.test(name)) };
  });
  const names = lists.flatMap((list) => list.names);
  const left = new Map<string, string>();
  if (names.length) {
    // All at once: the server then forgets their pages before the first of them makes it write those out. 44 take 3 seconds, eight at a time 23.
    const root = (await driver())(url ?? (await startDb()), { max: 100, connection: { lock_timeout: 30_000 }, onnotice: () => {} });
    try {
      // The server goes on making a database for a process that was killed meanwhile.
      await root`select pg_terminate_backend(pid, 60000) from pg_stat_activity where query like 'create database %' and split_part(query, ' ', 3) = any(${names})`.catch(() => {});
      await Promise.all(names.map((name) => root.unsafe(`drop database if exists ${name} with (force)`).catch((e: Error) => { left.set(name, e.message); })));
    } finally {
      await root.end();
    }
  }
  for (const { mine, names } of lists) {
    const still = names.filter((name) => left.has(name));
    if (still.length) writeFileSync(mine, `${still.join('\n')}\n`);
    else rmSync(mine);
  }
  if (left.size) console.error(`test databases are left, the next test run or npm run db:stop tries again: ${left.size} could not be dropped (${[...left.values()][0]})`);
  return names.filter((name) => !left.has(name));
}

/** Stops every server of this checkout and waits until they are down and nothing is left of them. When one stays, the
 *  message of the error is one plain line. */
export async function stopDb(): Promise<void> {
  if (process.env.DATABASE_URL_ADMIN) return;
  let turn: Server | undefined;
  while (!(turn = await takeTurn())) await sleep(200);
  try {
    // Before it goes, the server writes out every new page. The databases of one full test run take it a minute or two; dropped first, they take seconds.
    // Whatever goes wrong with that, the server is still to be stopped. One that is not up is not started for it: the next run drops them.
    if (server()?.state === 'ready') await dropListed(LOCAL_URL).catch((e: Error) => console.error(`test databases are left, the next test run or npm run db:stop tries again: ${e.message}`));
    for (let refusals = 0; ;) {
      const { servers, left } = await running();
      if (!servers.length && !left.length) break;
      const refused: number[] = [];
      for (const pid of servers) if (!(await interrupt(pid)) && alive(pid)) refused.push(pid);
      for (const pid of left) if (!kill(pid) && alive(pid)) refused.push(pid);
      refusals = refused.length ? refusals + 1 : 0; // one that has only just started, or is nearly gone, takes no signal either
      if (refusals === 3) throw new Error(`the database server still runs and refuses to stop (process ${refused.join(', ')}): if it was started from an administrator window, run npm run db:stop in one`);
      const going = [...servers, ...left].filter((pid) => !refused.includes(pid));
      for (let i = 0; i < 25 && (i === 0 || going.some(alive)); i++) await sleep(200);
    }
  } finally {
    turn.close();
  }
  console.log('the database server is stopped');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await (process.argv[2] === 'stop' ? stopDb() : startDb().then(console.log)).catch((e: Error) => { console.error(e.message); process.exitCode = 1; });
}
