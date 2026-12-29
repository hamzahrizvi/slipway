// Lab code: a fresh, migrated, throwaway database for a test file or a score run. The migrations run once
// into a template database; each call then copies the template, which takes a fraction of the time. Many test
// files ask at once, and the copies are made side by side: only building the template is done one at a time.
import { createHash, randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import postgres from 'postgres';
import type { Sql } from 'postgres';
import { DONE_LIST, startDb } from '../db/embedded.ts';
import { migrate, MIGRATIONS_DIR } from '../db/migrate.ts';

export interface TestDb {
  /** Connected as slipway_app: row-level security applies. */
  sql: Sql;
  /** Connected as the superuser: bypasses row-level security. For set-up and for looking at the truth. */
  admin: Sql;
  /** Removes every tenant and all that hangs off it, so the next test starts empty. Much faster than a new database. Only audit_log, which nothing may delete from, keeps its rows. */
  clear(): Promise<void>;
  drop(): Promise<void>;
}

const quiet = { onnotice: () => {} };

function urlFor(base: string, database: string, user?: string): string {
  const u = new URL(base);
  u.pathname = `/${database}`;
  if (user) { u.username = user; u.password = `${user}_dev`; }
  return u.href;
}

/** `migrations` is another copy's folder: its databases come from a template of its own. */
export async function createTestDb(migrations = MIGRATIONS_DIR): Promise<TestDb> {
  const base = await startDb();
  // The template's name carries a hash of the migrations, so editing one builds a new template.
  const hash = createHash('sha256');
  for (const f of readdirSync(migrations).sort()) hash.update(f).update(readFileSync(path.join(migrations, f)));
  const template = `slipway_tpl_${hash.digest('hex').slice(0, 12)}`;
  const name = `slipway_test_${randomUUID().replaceAll('-', '')}`;
  // On this process's list before it is made: whatever cuts this off, once the process is gone the next run or stop drops it.
  const list = `${DONE_LIST}.${process.pid}`;
  mkdirSync(path.dirname(list), { recursive: true });
  appendFileSync(list, `${name}\n`);

  const root = postgres(base, { max: 1, ...quiet }); // one connection, so the session lock below is ours
  try {
    await root`select pg_advisory_lock(733101)`; // test files run in parallel: one builds, the rest wait
    if (!(await root`select 1 from pg_database where datname = ${template}`).length) {
      const building = `${template}_building`;
      await root.unsafe(`drop database if exists ${building} with (force)`);
      await root.unsafe(`create database ${building}`);
      const t = postgres(urlFor(base, building), { max: 1, ...quiet });
      try { await migrate(t, migrations); } finally { await t.end(); }
      await root.unsafe(`alter database ${building} rename to ${template}`);
    }
    // A finished template never changes. Copying it under this lock, one file after another, made the last of a dozen files wait over a minute.
    await root`select pg_advisory_unlock(733101)`;
    await root.unsafe(`create database ${name} template ${template}`);
    // Thrown away afterwards, so commits need not wait for the disk. Changes speed, not what a transaction sees.
    await root.unsafe(`alter database ${name} set synchronous_commit = off`);
  } finally {
    await root.end(); // closing the session releases the lock if the build threw
  }

  const admin = postgres(urlFor(base, name), { max: 4, ...quiet });
  const sql = postgres(urlFor(base, name, 'slipway_app'), { max: 8, ...quiet });
  return {
    sql,
    admin,
    async clear() { await admin`delete from tenants`; },
    async drop() {
      await Promise.all([sql.end(), admin.end()]);
      const r = postgres(base, { max: 1, ...quiet });
      try { await r.unsafe(`drop database if exists ${name} with (force)`); } finally { await r.end(); }
      const others = readFileSync(list, 'utf8').replace(`${name}\n`, '');
      if (others) writeFileSync(list, others);
      else rmSync(list);
    },
  };
}
