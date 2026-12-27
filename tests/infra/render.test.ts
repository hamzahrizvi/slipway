// render.yaml, the settings of the demo online, against Render's own rules and ours. tests/db/hosted.test.ts starts
// the server with them. render.schema.json is a copy of https://render.com/schema/render.yaml.json of 27 December 2026.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Ajv2020 } from 'ajv/dist/2020.js';
import type { Sql } from 'postgres';
import { expect, onTestFinished, test } from 'vitest';
import { parse } from 'yaml';
import { buildServer } from '../../src/api/server.ts';

const read = (file: string) => readFileSync(path.resolve(import.meta.dirname, '../..', file), 'utf8');
const text = read('render.yaml');

test("Render's schema accepts the settings file, and refuses one with a mistake", () => {
  const fits = new Ajv2020({ formats: { uri: true } }).compile(JSON.parse(read('tests/infra/render.schema.json')));
  fits(parse(text));
  expect(fits.errors).toBeNull();
  expect(fits(parse(text.replace('plan: free', 'plan: fre')))).toBe(false);
  expect(fits(parse(text.replace('healthCheckPath', 'healthCheck')))).toBe(false);
});

// The whole file, so that nothing that costs money, builds on Render or holds a secret gets in unseen: a plan that is
// left out is a paid one, and the schema accepts paid ones.
test('it asks for one free web service in Frankfurt that runs the kept image, for nothing else, and holds no secret', () => {
  expect(parse(text)).toEqual({
    services: [{
      type: 'web',
      name: 'slipway',
      runtime: 'image',
      image: { url: 'ghcr.io/hamzahrizvi/slipway:main' },
      plan: 'free',
      region: 'frankfurt',
      healthCheckPath: '/',
      envVars: [
        { key: 'DATABASE_URL_ADMIN', sync: false }, // Render asks for it
        { key: 'APP_DB_PASSWORD', generateValue: true }, // Render makes it
        { key: 'VISITOR_ADDRESS_HEADER', value: 'cf-connecting-ip' },
        { key: 'MAX_SANDBOXES', value: 30 }, // measured: SPEC.md, "The demo server"
      ],
    }],
  });
});

test('the server reads every setting in the file', () => {
  const main = read('src/main.ts');
  for (const { key } of parse(text).services[0].envVars) expect(main).toMatch(new RegExp(`env\\.${key}\\b|number\\('${key}'\\)`));
});

test('the health check is answered without the database', async () => {
  const webDir = mkdtempSync(path.join(tmpdir(), 'slipway-web-'));
  writeFileSync(path.join(webDir, 'index.html'), '<title>Slipway</title>');
  const touched = () => { throw new Error('the database was asked'); };
  const sql = new Proxy(touched, { get: touched, apply: touched }) as unknown as Sql;
  const app = buildServer({ sql, clock: { now: () => new Date(), sleep: async () => {} }, sessionSecret: 's', webDir, createWorld: touched });
  onTestFinished(async () => { await app.close(); rmSync(webDir, { recursive: true, force: true }); });
  expect((await app.inject({ url: parse(text).services[0].healthCheckPath })).statusCode).toBe(200);
  expect((await app.inject({ method: 'POST', url: '/api/sandbox' })).statusCode).toBe(500); // one that does ask fails here
});

test('the guide to put the demo online is one page', () => {
  expect(read('infra/render-and-neon.md').trimEnd().split('\n').length).toBeLessThanOrEqual(80);
});
