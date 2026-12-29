// Local Postgres for dev and tests. `node src/db/embedded.ts start|stop`.
// With DATABASE_URL_ADMIN set (CI service container) nothing is started or stopped.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { connect } from 'node:net';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

/** The Postgres that is online, and so the one that runs here and in the workflows (tests/db/version.test.ts). */
export const MAJOR = 18;
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const HOME = path.join(ROOT, '.pgdata'); // up to version 19 beta the database itself was in here; its files are left alone
export const DATA_DIR = path.join(HOME, String(MAJOR));
// Several checkouts on one PC can each run their own server: a git-ignored `.pgport` file holds that checkout's port.
const PORT_FILE = path.join(ROOT, '.pgport');
export const PORT = existsSync(PORT_FILE) ? Number(readFileSync(PORT_FILE, 'utf8')) : 54329;
/** The names of the test databases whose test file is done with them (tests/helpers/db.ts). */
export const DONE_LIST = path.join(ROOT, 'node_modules/.cache/finished-test-databases.txt');
const LOCAL_URL = `postgres://postgres:postgres@127.0.0.1:${PORT}/postgres`;

// Loaded only when used: `db:stop` must also work without it (see interrupt).
const driver = async () => (await import('postgres')).default;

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

/** What the server says of itself in the file it keeps while it is there. After a crash the file stays. */
function server(folder = DATA_DIR): { pid: number; stopping: boolean } | undefined {
  try {
    const lines = readFileSync(path.join(folder, 'postmaster.pid'), 'utf8').split('\n');
    return { pid: Number(lines[0]), stopping: lines[7]?.trim() === 'stopping' };
  } catch { return undefined; }
}

/** Waits until that server is down, however long its last checkpoint takes. Removing its file is the last thing it does. */
async function down(pid: number, folder = DATA_DIR): Promise<void> {
  while (server(folder)?.pid === pid) {
    try { process.kill(pid, 0); } catch { return; } // 0 only asks whether it is there: killed, it leaves its file
    await sleep(200);
  }
}

/**
 * Asks a server to stop as `pg_ctl stop -m fast` does, and says whether it was there. Not with pg_ctl, nor with anything
 * else from a package: on Windows `npm ci` fails half-way while a server runs from node_modules, and then those are gone.
 */
function interrupt(pid: number): Promise<boolean> {
  if (process.platform !== 'win32') {
    try { return Promise.resolve(process.kill(pid, 'SIGINT')); } catch { return Promise.resolve(false); }
  }
  // Windows has no signals. Postgres takes their numbers from this pipe and sends them back; 2 is SIGINT.
  return new Promise((done) => {
    const pipe = connect(`//./pipe/pgsignal_${pid}`, () => pipe.write(Buffer.of(2)));
    pipe.on('data', () => { done(true); pipe.destroy(); }).on('error', () => done(false)).on('close', () => done(false));
  });
}

/** Stops the server of that folder and waits until it is down. False when none runs there. */
async function halt(folder: string): Promise<boolean> {
  const there = server(folder);
  if (!there || !(await interrupt(there.pid))) return false;
  await down(there.pid, folder);
  return true;
}

/** An empty cluster, in UTF-8 as online: left to itself, Postgres takes the character set and the language of this PC. */
export async function makeCluster(databaseDir: string): Promise<void> {
  const { default: EmbeddedPostgres } = await import('embedded-postgres');
  await new EmbeddedPostgres({
    databaseDir, user: 'postgres', password: 'postgres', persistent: true,
    initdbFlags: ['--encoding=UTF8', '--locale=C'], onLog: () => {}, onError: () => {},
  }).initialise();
}

// pg_ctl detaches the server and sends its output to a log file. Nothing is inherited from us:
// a postgres.exe child holding our stdout pipe is what made an earlier probe hang.
export async function pgCtl(args: string[]): Promise<number | null> {
  const bin: { pg_ctl: string } = await import(`@embedded-postgres/${process.platform === 'win32' ? 'windows' : process.platform}-${process.arch}`);
  return spawnSync(bin.pg_ctl, args, { stdio: 'ignore', windowsHide: true }).status;
}

/** Starts the server if needed and returns the superuser URL. Safe to call repeatedly and from several processes.
 *  When it cannot, the message of its error is one plain line that says what to do. */
export async function startDb(): Promise<string> {
  if (process.env.DATABASE_URL_ADMIN) return process.env.DATABASE_URL_ADMIN;
  let before: Awaited<ReturnType<typeof look>> | undefined;
  for (let i = 0; i <= 300; i++) {
    const found = await look();
    if (found === 'up') return LOCAL_URL;
    // This checkout's own server from before the move to this version. It can be busy for ever: on Windows it cannot take a
    // connection any more once `npm install` has put the new version where it runs from.
    if (found !== 'stopped' && !server() && (await halt(HOME))) console.error(`stopped the old Postgres server of this checkout, Slipway now runs on ${MAJOR}`);
    // Seen twice, as the first time it can be this checkout's own, which another process has just stopped.
    else if (typeof found === 'object' && typeof before === 'object') {
      throw new Error(`Port ${PORT} is taken by Postgres ${found.major} from ${found.folder}, and Slipway needs ${MAJOR}: stop that one (npm run db:stop in its own checkout), or write another port in ${PORT_FILE}`);
    }
    // Only a stopped server is started: beside a busy one, pg_ctl holds this whole process for 45 seconds and then fails.
    // And only once, as another process may be starting it at this moment; again if the one we waited for went down.
    if (found === 'stopped' && before !== 'stopped' && (await start())) return LOCAL_URL;
    before = found;
    const there = server();
    if (found === 'busy' && there?.stopping) await down(there.pid);
    else await sleep(200);
  }
  throw new Error(`postgres did not start, see ${path.join(DATA_DIR, 'server.log')} (a half-made ${DATA_DIR} can be deleted)`);
}

async function start(): Promise<boolean> {
  let created = false;
  mkdirSync(HOME, { recursive: true });
  try {
    mkdirSync(DATA_DIR); // atomic: of several processes starting at once, exactly one gets to run initdb
    created = true;
  } catch { /* exists: initialised already, or another process is doing it right now */ }
  if (created) {
    await makeCluster(DATA_DIR);
    const made = readFileSync(path.join(DATA_DIR, 'PG_VERSION'), 'utf8').trim();
    if (made !== String(MAJOR)) { // left there, the right version would not start on it later
      rmSync(DATA_DIR, { recursive: true });
      throw new Error(`node_modules still has Postgres ${made}, and Slipway needs ${MAJOR}: run npm ci`);
    }
  }
  // Every 5 minutes, as is usual, a checkpoint falls in the middle of a full test run. It syncs thousands of small files,
  // and whoever is making a database then waits up to a minute. Later costs nothing here but a slower start after a crash.
  const status = await pgCtl(['start', '-w', '-D', DATA_DIR, '-l', path.join(DATA_DIR, 'server.log'), '-o', `-p ${PORT} -c max_connections=200 -c checkpoint_timeout=1h`]);
  return status === 0;
}

/** Drops the listed test databases and returns their names. */
export async function dropListed(): Promise<string[]> {
  const mine = `${DONE_LIST}.${process.pid}`;
  try { renameSync(DONE_LIST, mine); } catch { return []; } // nothing to drop, or another run is at it
  const names = readFileSync(mine, 'utf8').trim().split('\n');
  // All at once: the server then forgets their pages before the first of them makes it write those out. 44 take 3 seconds, eight at a time 23.
  const root = (await driver())(await startDb(), { max: 100, onnotice: () => {} });
  try {
    await Promise.all(names.map((name) => root.unsafe(`drop database if exists ${name} with (force)`)));
  } finally {
    await root.end();
  }
  rmSync(mine);
  return names;
}

/** Stops the server and waits until it is down, and also the one from before the move to this version. */
export async function stopDb(): Promise<void> {
  if (process.env.DATABASE_URL_ADMIN) return;
  const there = server();
  // Before it goes, the server writes out every new page. The databases of one full test run take it a minute or two; dropped first, they take seconds.
  // Whatever goes wrong with that, the server is still to be stopped.
  if (there && !there.stopping) await look().then((found) => { if (found !== 'stopped') return dropListed(); }).catch(() => {});
  const stopped = [await halt(DATA_DIR), await halt(HOME)];
  if (stopped.includes(true)) console.log('the database server is stopped');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv[2] === 'stop') await stopDb();
  else await startDb().then(console.log, (e: Error) => { console.error(e.message); process.exitCode = 1; });
}
