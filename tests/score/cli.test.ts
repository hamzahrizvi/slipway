import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { expect, it } from 'vitest';
import { SMALLEST } from '../../src/score/import.ts';

const CLI = path.resolve(import.meta.dirname, '../../src/score/cli.ts');
// There is no database server at this address, so whoever asks for a database hears that first.
const run = (...args: string[]) =>
  spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', env: { ...process.env, DATABASE_URL_ADMIN: 'postgres://nobody@127.0.0.1:1/none' } });

it.each(['seed', 'faults', 'stories', 'story', 'world', 'pairs', 'pair'])('--%s that is not a whole number is refused before any database is made', (name) => {
  for (const value of ['abc', '1.5', '-3', '', ' ', '1e3', '0x10', '99999999999999999999']) {
    const { status, stdout, stderr } = run(`--${name}=${value}`);
    expect(stderr, value).toContain(`--${name} must be a whole number`);
    expect({ status, stdout }).toEqual({ status: 1, stdout: '' });
  }
}, 60_000);

it('a wrong number beside a right one is refused too, and a right one goes on to the database', () => {
  expect(run('--stories', '5', '--seed', 'x').stderr).toContain('--seed must be a whole number');
  expect(run('--story', '5', '--faults', 'x').stderr).toContain('--faults must be a whole number');
  expect(run('--import', 'x').stderr).toContain('--import must be a whole number');
  expect(run('--story', '5').stderr).toContain('ECONNREFUSED');
}, 60_000);

it('--import with fewer records than its company needs is refused in one line, before any database is made', () => {
  for (const size of [0, 1, 2, SMALLEST - 1]) {
    expect(run('--import', String(size))).toMatchObject({ status: 1, stdout: '', stderr: `--import must be at least ${SMALLEST}, or the company that is made has too few customers\n` });
  }
  expect(run('--import', String(SMALLEST)).stderr).toContain('ECONNREFUSED');
}, 60_000);
