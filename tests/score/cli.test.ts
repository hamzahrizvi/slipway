import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { SMALLEST } from '../../src/score/import.ts';

const CLI = path.resolve(import.meta.dirname, '../../src/score/cli.ts');
// There is no database server at this address, so whoever asks for a database hears that first.
const NO_DATABASE = 'postgres://nobody@127.0.0.1:1/none';
const run = (...args: string[]) =>
  spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', env: { ...process.env, DATABASE_URL_ADMIN: NO_DATABASE } });

afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });
let played = 0;
/** What stops the command, played in this process: starting the real one takes up to 16 seconds on a busy PC. */
async function stops(...args: string[]): Promise<string> {
  vi.stubEnv('DATABASE_URL_ADMIN', NO_DATABASE);
  const log = vi.spyOn(console, 'log');
  const argv = process.argv;
  process.argv = [process.execPath, CLI, ...args];
  try {
    await import(/* @vite-ignore */ `${CLI}?${++played}`); // another address each time, or it would run only once
    return 'nothing';
  } catch (e) {
    expect(log).not.toHaveBeenCalled();
    return (e as Error).message;
  } finally {
    process.argv = argv;
  }
}

const VALUES = ['abc', '1.5', '-3', '', ' ', '1e3', '0x10', '99999999999999999999'];
it.each(['seed', 'faults', 'stories', 'story', 'world', 'pairs', 'pair', 'import'].map((name, i) => [name, VALUES[i]!]))('--%s that is not a whole number is refused before any database is made', async (name, real) => {
  for (const value of VALUES) expect(await stops(`--${name}=${value}`), value).toBe(`--${name} must be a whole number`);
  // The real command once for each name, with another of the values each time.
  const { status, stdout, stderr } = run(`--${name}=${real}`);
  expect(stderr, real).toContain(`--${name} must be a whole number`);
  expect({ status, stdout }).toEqual({ status: 1, stdout: '' });
}, 60_000);

it('a wrong number beside a right one is refused too, and a right one goes on to the database', async () => {
  expect(await stops('--stories', '5', '--seed', 'x')).toBe('--seed must be a whole number');
  expect(await stops('--story', '5', '--faults', 'x')).toBe('--faults must be a whole number');
  expect(await stops('--import', 'x')).toBe('--import must be a whole number');
  expect(run('--story', '5').stderr).toContain('ECONNREFUSED');
}, 60_000);

it('--import with fewer records than its company needs is refused in one line, before any database is made', () => {
  for (const size of [0, 1, 2, SMALLEST - 1]) {
    expect(run('--import', String(size))).toMatchObject({ status: 1, stdout: '', stderr: `--import must be at least ${SMALLEST}, or the company that is made has too few customers\n` });
  }
  expect(run('--import', String(SMALLEST)).stderr).toContain('ECONNREFUSED');
}, 60_000);
