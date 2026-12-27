// Runs before the code tests (vitest.config.ts) and makes ready what they would otherwise make under a time limit.
// The project's own database server: test files that all find it stopped start it together, and all but the first then
// wait half a minute or more.
// The online set-up test's cluster, as that test needs one of its own. Making one takes 10 seconds on a quiet PC and
// nearly 2 minutes while other tests run, copying one takes seconds either way. So it is made once per checkout and
// kept in node_modules, where `npm ci` clears it.
// And the databases that the last run left to be dropped are dropped (./db.ts).
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { TestProject } from 'vitest/node';
import { startDb } from '../../src/db/embedded.ts';
import { dropListed } from './db.ts';

const MODULES = path.resolve(import.meta.dirname, '../../node_modules');
const CACHE = path.join(MODULES, '.cache');
const { version } = JSON.parse(readFileSync(path.join(MODULES, 'embedded-postgres/package.json'), 'utf8')) as { version: string };
// Names the folder of the finished cluster. Written last, so one that was interrupted half-way is never used.
const FINISHED = path.join(CACHE, `empty-cluster-${version}.txt`);

declare module 'vitest' { interface ProvidedContext { droppedDatabases: string[] } }

export default async function setup(project: TestProject): Promise<void> {
  await startDb();
  project.provide('droppedDatabases', await dropListed());
  if (existsSync(FINISHED)) return;
  mkdirSync(CACHE, { recursive: true });
  const dir = mkdtempSync(path.join(CACHE, 'empty-cluster-'));
  const { default: EmbeddedPostgres } = await import('embedded-postgres');
  await new EmbeddedPostgres({ databaseDir: path.join(dir, 'data'), user: 'postgres', password: 'postgres', persistent: true, onLog: () => {}, onError: () => {} }).initialise();
  writeFileSync(FINISHED, path.basename(dir));
}

/** Puts a cluster with nothing in it but the superuser postgres (password postgres) at `to`. */
export function copyEmptyCluster(to: string): void {
  cpSync(path.join(CACHE, readFileSync(FINISHED, 'utf8'), 'data'), to, { recursive: true });
  chmodSync(to, 0o700); // a copy is readable by others on Linux, and Postgres will not start from such a folder
}
