// Runs once before the browser tests (vitest.config.ts): builds the pages that all their servers show, and starts the
// database server, which files that start together would otherwise wait for one after another. The databases that the last
// run left to be dropped are dropped: five a run, where the browser tests are run alone again and again.
// And on Windows it keeps the browsers' threads from waiting for a processor that other programs keep busy.
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import path from 'node:path';
import type { TestProject } from 'vitest/node';
import { dropListed, startDb } from '../../src/db/embedded.ts';

declare module 'vitest' { interface ProvidedContext { pagesNotBuilt: string } }

export default async function setup(project: TestProject): Promise<() => void> {
  // Keeps the browsers from standing still on a full processor (lift.ps1). If it cannot start, it says so and the tests run without it.
  const lift = process.platform === 'win32'
    ? spawn('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(import.meta.dirname, 'lift.ps1'), String(process.pid)], { stdio: ['ignore', 'pipe', 'inherit'] })
    : undefined;
  const lifting = lift && Promise.race([once(lift.stdout!, 'data'), once(lift, 'exit')]).catch(console.error);
  let failed = '';
  // Built every time: pages left over from last week would pass with last week's buttons.
  try {
    execFileSync(process.execPath, ['node_modules/vite/bin/vite.js', 'build', '--logLevel', 'warn'],
      { cwd: path.resolve(import.meta.dirname, '../..'), env: { ...process.env, NODE_ENV: 'production', VITE_API: '' }, stdio: 'pipe' });
  } catch (e) { failed = (e as Error).message; } // thrown here it would also keep the code tests from running
  project.provide('pagesNotBuilt', failed);
  await startDb();
  await dropListed();
  await lifting;
  return () => void lift?.kill();
}
