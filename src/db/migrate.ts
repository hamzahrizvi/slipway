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
    await sql.begin(async (tx) => {
      await tx`lock table schema_migrations in exclusive mode`; // two runners at once: the second waits, then skips
      if ((await tx`select 1 from schema_migrations where name = ${name}`).length) return;
      await tx.unsafe(readFileSync(path.join(dir, name), 'utf8'));
      await tx`insert into schema_migrations (name) values (${name})`;
      applied.push(name);
    });
  }
  return applied;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { startDb } = await import('./embedded.ts');
  const url = new URL(await startDb());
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
