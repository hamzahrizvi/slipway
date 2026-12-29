// The tests and the demo on a developer machine run on the Postgres that is online, and hold names in any script as it does.
// tests/db/hosted.test.ts asks the same of the cluster it has for itself.
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { parse } from 'yaml';
import { MAJOR } from '../../src/db/embedded.ts';
import { createTestDb } from '../helpers/db.ts';
import type { TestDb } from '../helpers/db.ts';

let db: TestDb;
beforeAll(async () => { db = await createTestDb(); });
afterAll(() => db?.drop());

test('the server here is the version that is online', async () => {
  const [{ version }] = await db.admin<[{ version: string }]>`select current_setting('server_version') as version`;
  // The workflows bring a server of their own; there the major version is what counts.
  expect(version).toMatch(process.env.DATABASE_URL_ADMIN ? new RegExp(`^${MAJOR}\\.`) : /^18\.7( |$)/);
});

// Asked of the server's databases one and all: the test databases, and template1, which the demo's is copied from.
test('every database here is in UTF-8', async () => {
  const all = await db.admin<{ name: string; encoding: string }[]>`select datname as name, pg_encoding_to_char(encoding) as encoding from pg_database`;
  expect(all.map((d) => d.name)).toEqual(expect.arrayContaining(['template1', db.admin.options.database]));
  expect(all.filter((d) => d.encoding !== 'UTF8')).toEqual([]);
});

test('every job of the workflows that uses a database has the version that is online', () => {
  const dir = path.resolve(import.meta.dirname, '../../.github/workflows');
  const found: Record<string, string[]> = {};
  for (const file of readdirSync(dir)) {
    const { jobs } = parse(readFileSync(path.join(dir, file), 'utf8')) as { jobs: Record<string, { services?: Record<string, { image: string }> }> };
    for (const [name, job] of Object.entries(jobs)) {
      const images = Object.values(job.services ?? {}).map((s) => s.image);
      if (images.length || /DATABASE_URL|postgres/i.test(JSON.stringify(job))) found[`${file} ${name}`] = images;
    }
  }
  expect(found).toEqual({ 'ci.yml check': [`postgres:${MAJOR}`], 'ci.yml image': [`postgres:${MAJOR}`], 'nightly.yml score': [`postgres:${MAJOR}`] });
});
