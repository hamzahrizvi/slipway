// Runs before the code tests (vitest.config.ts) and makes ready what they would otherwise make under a time limit.
// The project's own database server: test files that all find it stopped start it together, and all but the first then
// wait half a minute or more.
// The online set-up test's cluster, as that test needs one of its own. Making one takes 10 seconds on a quiet PC and
// nearly 2 minutes while other tests run, copying one takes seconds either way. So it is made once per checkout and
// kept in node_modules, where `npm ci` clears it.
// And the databases that the last run left to be dropped are dropped, and the folders that cut-off runs left are removed.
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { TestProject } from 'vitest/node';
import { alive, dropListed, makeCluster, server, startDb } from '../../src/db/embedded.ts';

const MODULES = path.resolve(import.meta.dirname, '../../node_modules');
const CACHE = path.join(MODULES, '.cache');
const { version } = JSON.parse(readFileSync(path.join(MODULES, 'embedded-postgres/package.json'), 'utf8')) as { version: string };
// Names the folder of the finished cluster. Written last, so one that was interrupted half-way is never used.
const FINISHED = path.join(CACHE, `empty-cluster-${version}.txt`);

declare module 'vitest' { interface ProvidedContext { droppedDatabases: string[] } }

export default async function setup(project: TestProject): Promise<void> {
  await startDb();
  project.provide('droppedDatabases', await dropListed());
  await removeLeftFolders();
  if (existsSync(FINISHED)) return;
  mkdirSync(CACHE, { recursive: true });
  const dir = mkdtempSync(path.join(CACHE, 'empty-cluster-'));
  await makeCluster(path.join(dir, 'data'));
  writeFileSync(FINISHED, path.basename(dir));
}

/** Puts a cluster with nothing in it but the superuser postgres (password postgres) at `to`. */
export function copyEmptyCluster(to: string): void {
  cpSync(path.join(CACHE, readFileSync(FINISHED, 'utf8'), 'data'), to, { recursive: true });
  chmodSync(to, 0o700); // a copy is readable by others on Linux, and Postgres will not start from such a folder
}

/** The start of the name of the folder that the online set-up test works in. It says whose it is. */
export const hostedFolder = (temp = tmpdir()): string => path.join(temp, `slipway-hosted-${process.pid}-`);

/** Removes such folders of runs that were cut off, unless a server still runs from it (`npm run db:stop` stops that one). */
export async function removeLeftFolders(temp = tmpdir()): Promise<void> {
  for (const name of readdirSync(temp).filter((n) => n.startsWith('slipway-hosted-'))) {
    const folder = path.join(temp, name);
    const run = /^slipway-hosted-(\d+)-/.exec(name)?.[1];
    try {
      // Before, the name did not say whose it was. The test takes two minutes at most, so nobody is at work in one of ten.
      if ((run ? alive(Number(run)) : Date.now() - statSync(folder).mtimeMs < 600_000) || server(path.join(folder, 'data'))) continue;
      await rm(folder, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
    } catch (e) { console.error(`${folder} cannot be removed: ${(e as Error).message}`); }
  }
}
