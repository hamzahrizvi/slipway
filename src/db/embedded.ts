// Local Postgres for dev and tests. `node src/db/embedded.ts start|stop`.
// With DATABASE_URL_ADMIN set (CI service container) nothing is started or stopped.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import postgres from 'postgres';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export const DATA_DIR = path.join(ROOT, '.pgdata');
// Several checkouts on one PC can each run their own server: a git-ignored `.pgport` file holds that checkout's port.
const PORT_FILE = path.join(ROOT, '.pgport');
export const PORT = existsSync(PORT_FILE) ? Number(readFileSync(PORT_FILE, 'utf8')) : 54329;
/** The names of the test databases whose test file is done with them (tests/helpers/db.ts). */
export const DONE_LIST = path.join(ROOT, 'node_modules/.cache/finished-test-databases.txt');
const LOCAL_URL = `postgres://postgres:postgres@127.0.0.1:${PORT}/postgres`;

// "Up" means it runs a query. "Busy" is a server that is there but is still starting, or has no time for us now.
async function look(): Promise<'up' | 'busy' | 'stopped'> {
  const sql = postgres(LOCAL_URL, { max: 1, connect_timeout: 2 });
  try {
    await sql`select 1`;
    return 'up';
  } catch (e) {
    return (e as { code?: string }).code === 'ECONNREFUSED' ? 'stopped' : 'busy';
  } finally {
    await sql.end({ timeout: 1 });
  }
}

/** What the server says of itself in the file it keeps while it is there. After a crash the file stays. */
function server(): { pid: number; stopping: boolean } | undefined {
  try {
    const lines = readFileSync(path.join(DATA_DIR, 'postmaster.pid'), 'utf8').split('\n');
    return { pid: Number(lines[0]), stopping: lines[7]?.trim() === 'stopping' };
  } catch { return undefined; }
}

/** Waits until that server is down, however long its last checkpoint takes. Removing its file is the last thing it does. */
async function down(pid: number): Promise<void> {
  while (server()?.pid === pid) {
    try { process.kill(pid, 0); } catch { return; } // 0 only asks whether it is there: killed, it leaves its file
    await sleep(200);
  }
}

// pg_ctl detaches the server and sends its output to a log file. Nothing is inherited from us:
// a postgres.exe child holding our stdout pipe is what made an earlier probe hang.
export async function pgCtl(args: string[]): Promise<number | null> {
  const bin: { pg_ctl: string } = await import(`@embedded-postgres/${process.platform === 'win32' ? 'windows' : process.platform}-${process.arch}`);
  return spawnSync(bin.pg_ctl, args, { stdio: 'ignore', windowsHide: true }).status;
}

/** Starts the server if needed and returns the superuser URL. Safe to call repeatedly and from several processes. */
export async function startDb(): Promise<string> {
  if (process.env.DATABASE_URL_ADMIN) return process.env.DATABASE_URL_ADMIN;
  let before: string | undefined;
  for (let i = 0; i <= 300; i++) {
    const found = await look();
    if (found === 'up') return LOCAL_URL;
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
  try {
    mkdirSync(DATA_DIR); // atomic: of several processes starting at once, exactly one gets to run initdb
    created = true;
  } catch { /* exists: initialised already, or another process is doing it right now */ }
  if (created) {
    const { default: EmbeddedPostgres } = await import('embedded-postgres');
    await new EmbeddedPostgres({
      databaseDir: DATA_DIR, port: PORT, user: 'postgres', password: 'postgres', persistent: true,
      onLog: () => {}, onError: () => {},
    }).initialise();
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
  const root = postgres(await startDb(), { max: 100, onnotice: () => {} });
  try {
    await Promise.all(names.map((name) => root.unsafe(`drop database if exists ${name} with (force)`)));
  } finally {
    await root.end();
  }
  rmSync(mine);
  return names;
}

/** Stops the server and waits until it is down. */
export async function stopDb(): Promise<void> {
  const there = server();
  if (process.env.DATABASE_URL_ADMIN || !there) return;
  // Before it goes, the server writes out every new page. The databases of one full test run take it a minute or two; dropped first, they take seconds.
  // Whatever goes wrong with that, the server is still to be stopped.
  if (!there.stopping && (await look()) !== 'stopped') await dropListed().catch(() => {});
  // pg_ctl only asks: its own wait ends after 60 seconds and calls that a failure.
  if ((await pgCtl(['stop', '-W', '-m', 'fast', '-D', DATA_DIR])) !== 0) throw new Error('pg_ctl stop failed');
  await down(there.pid);
  console.log('the database server is stopped');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv[2] === 'stop') await stopDb();
  else console.log(await startDb());
}
