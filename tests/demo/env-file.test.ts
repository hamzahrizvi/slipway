// On a developer machine `npm start` takes the owner's settings from a .env file, and nothing else reads that file. Here it is
// always an invented one, in a folder of its own: a test that looked for .env in the checkout could find the real one.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { resolveConfig } from 'vite';
import { createTestDb } from '../helpers/db.ts';
import type { TestDb } from '../helpers/db.ts';
import { startServer } from '../helpers/server.ts';

const ROOT = path.resolve(import.meta.dirname, '../..');
const read = (file: string) => readFileSync(path.join(ROOT, file), 'utf8');
const { scripts } = JSON.parse(read('package.json')) as { scripts: Record<string, string> };
const MAIN = path.join(ROOT, 'src/main.ts').replaceAll('\\', '/');

let db: TestDb;
let folder: string;
beforeAll(async () => {
  db = await createTestDb();
  folder = mkdtempSync(path.join(tmpdir(), 'slipway-env-'));
  // A key that stops the server: whoever has read the file says so.
  writeFileSync(path.join(folder, '.env'), 'STRIPE_SECRET_KEY=sk_live_madeup2\nVITE_INVENTED=read\n');
  writeFileSync(path.join(folder, 'package.json'), JSON.stringify({ scripts: { start: scripts.start!.replace('src/main.ts', `"${MAIN}"`) } }));
  mkdirSync(path.join(folder, 'empty'));
}, 60_000);
afterAll(async () => {
  await db?.drop();
  rmSync(folder, { recursive: true, force: true });
});

test('npm start reads a .env file', { timeout: 120_000 }, async () => {
  const { STRIPE_SECRET_KEY, ...env } = process.env; // what is set already goes before the file
  const npm = spawn('npm start', { shell: true, cwd: folder, env: { ...env, DATABASE_URL_ADMIN: 'postgres://nobody@127.0.0.1:1/none' } });
  let said = '';
  for (const out of [npm.stdout, npm.stderr]) out.on('data', (chunk) => { said += chunk; });
  expect((await once(npm, 'close'))[0]).toBe(1);
  expect(said).toContain('STRIPE_SECRET_KEY is a live key');
  expect(said).not.toContain('madeup2');
});

test('npm start does without a .env file', { timeout: 120_000 }, async () => {
  const args = scripts.start!.split(' ').slice(1).map((a) => (a === 'src/main.ts' ? MAIN : a));
  await (await startServer(db, {}, { args, cwd: path.join(folder, 'empty') })).listening;
});

test('the server as the Docker image starts it does not read one that is there, and the image holds none', { timeout: 120_000 }, async () => {
  const [node, ...args] = JSON.parse(/^CMD (.*)$/m.exec(read('Dockerfile'))![1]!) as string[];
  expect([node, ...args]).toEqual(['node', 'src/main.ts']);
  const { server, listening } = await startServer(db, {}, { args: [MAIN], cwd: folder });
  await listening;
  expect(server.said).not.toContain('lasting');
  expect(read('.dockerignore').split(/\r?\n/)).toEqual(expect.arrayContaining(['.env', '.env.*']));
});

test('the tests, the score and every other command do not read one', async () => {
  // Vite reads one by itself, and the tests run on it.
  expect((await resolveConfig({ configFile: path.join(ROOT, 'vitest.config.ts'), root: folder, logLevel: 'silent' }, 'serve')).env).not.toHaveProperty('VITE_INVENTED');
  const readers = Object.entries(scripts).filter(([, command]) => command.includes('--env-file')).map(([name]) => name);
  expect(readers).toEqual(['start']);
  const code = readdirSync(path.join(ROOT, 'src'), { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.ts'));
  expect(code).toContain(path.join('score', 'cli.ts'));
  for (const file of code) expect(read(path.join('src', file)), file).not.toMatch(/loadEnv|dotenv|--env-file/);
});
