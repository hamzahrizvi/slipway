// Applies migrations/*.sql in name order, once each. `node src/db/migrate.ts` migrates the dev database.
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import postgres from 'postgres';
import type { Sql } from 'postgres';

export const MIGRATIONS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../migrations');

/** `sql` must be connected as a superuser (the migrations create roles). Returns the names applied now. */
export async function migrate(sql: Sql, dir = MIGRATIONS_DIR): Promise<string[]> {
  await sql`create table if not exists schema_migrations (name text primary key, applied_at timestamptz not null default now())`;
  const applied: string[] = [];
  for (const name of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
    const apply = () => sql.begin(async (tx) => {
      await tx`lock table schema_migrations in exclusive mode`; // two runners at once: the second waits, then skips
      if ((await tx`select 1 from schema_migrations where name = ${name}`).length) return;
      await tx.unsafe(readFileSync(path.join(dir, name), 'utf8'));
      await tx`insert into schema_migrations (name) values (${name})`;
      applied.push(name);
    });
    // The roles belong to the whole server: on a new one, another database's migration can be making them at this moment.
    // By the time that is refused here, the other one is through, and the second time they are there.
    await apply().catch((e: { table_name?: string }) => { if (e.table_name !== 'pg_authid') throw e; return apply(); });
  }
  return applied;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { startDb } = await import('./embedded.ts');
  const url = new URL(await startDb().catch((e: Error) => { console.error(e.message); process.exit(1); }));
  if (!process.env.DATABASE_URL_ADMIN) {
    // Local dev: the product lives in its own database, "slipway", not in "postgres".
    const root = postgres(url.href, { max: 1 });
    if (!(await root`select 1 from pg_database where datname = 'slipway'`).length) await root`create database slipway`;
    await root.end();
    url.pathname = '/slipway';
  }
  const sql = postgres(url.href, { max: 1, onnotice: () => {} });
  console.log('applied:', await migrate(sql));
  await sql.end();
}
