// Local Postgres for dev and tests. `node src/db/embedded.ts start|stop`.
// With DATABASE_URL_ADMIN set (CI service container) nothing is started or stopped.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import postgres from 'postgres';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export const DATA_DIR = path.join(ROOT, '.pgdata');
// Several checkouts on one PC can each run their own server: a git-ignored `.pgport` file holds that checkout's port.
const PORT_FILE = path.join(ROOT, '.pgport');
export const PORT = existsSync(PORT_FILE) ? Number(readFileSync(PORT_FILE, 'utf8')) : 54329;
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

// pg_ctl detaches the server and sends its output to a log file. Nothing is inherited from us:
// a postgres.exe child holding our stdout pipe is what made an earlier probe hang.
export async function pgCtl(args: string[]): Promise<number | null> {
  const bin: { pg_ctl: string } = await import(`@embedded-postgres/${process.platform === 'win32' ? 'windows' : process.platform}-${process.arch}`);
  return spawnSync(bin.pg_ctl, args, { stdio: 'ignore', windowsHide: true }).status;
}

/** Starts the server if needed and returns the superuser URL. Safe to call repeatedly and from several processes. */
export async function startDb(): Promise<string> {
  if (process.env.DATABASE_URL_ADMIN) return process.env.DATABASE_URL_ADMIN;
  const found = await look();
  if (found === 'up') return LOCAL_URL;
  // Only a stopped server is started: beside a busy one, pg_ctl holds this whole process for 45 seconds and then fails.
  if (found === 'busy' || !(await start())) {
    // Or another process is starting it at this moment: wait for that one to come up.
    for (let i = 0; (await look()) !== 'up'; i++) {
      if (i === 300) throw new Error(`postgres did not start, see ${path.join(DATA_DIR, 'server.log')} (a half-made ${DATA_DIR} can be deleted)`);
      await new Promise((r) => setTimeout(r, 200));
    }
  }
  return LOCAL_URL;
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

export async function stopDb(): Promise<void> {
  if (process.env.DATABASE_URL_ADMIN || !existsSync(path.join(DATA_DIR, 'postmaster.pid'))) return;
  const status = await pgCtl(['stop', '-w', '-m', 'fast', '-D', DATA_DIR]);
  if (status !== 0) throw new Error('pg_ctl stop failed');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv[2] === 'stop') await stopDb();
  else console.log(await startDb());
}
