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
/** The way out in the guide, when check 3 or 4 fails. The file may be in either state. */
const wayOut = text.replace('value: cf-connecting-ip', 'value: ""');

test("Render's schema accepts the settings file, and refuses one with a mistake", () => {
  const fits = new Ajv2020({ formats: { uri: true } }).compile(JSON.parse(read('tests/infra/render.schema.json')));
  fits(parse(text));
  expect(fits.errors).toBeNull();
  expect(fits(parse(wayOut))).toBe(true);
  expect(fits(parse(text.replace('plan: free', 'plan: fre')))).toBe(false);
  expect(fits(parse(text.replace('healthCheckPath', 'healthCheck')))).toBe(false);
});

// The whole file, so that nothing that costs money, builds on Render or holds a secret gets in unseen: a plan that is
// left out is a paid one, and the schema accepts paid ones.
test.each([['as it is', text], ['with the way out', wayOut]])('it asks for one free web service in Frankfurt that runs the kept image, for nothing else, and holds no secret: %s', (state, text) => {
  const header = parse(text).services[0].envVars[2].value;
  expect(state === 'as it is' ? ['cf-connecting-ip', ''] : ['']).toContain(header);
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
        { key: 'VISITOR_ADDRESS_HEADER', value: header },
        { key: 'MAX_SANDBOXES', value: 30 }, // measured: SPEC.md, "The demo server"
        { key: 'STRIPE_SECRET_KEY', sync: false }, // Render asks for these two, and they may stay empty
        { key: 'HUBSPOT_TOKEN', sync: false },
      ],
    }],
  });
});

test('the server reads every setting in the file', () => {
  const main = read('src/main.ts') + read('src/demo/lasting.ts');
  for (const { key } of parse(text).services[0].envVars) expect(main).toMatch(new RegExp(`env\\.${key}\\b|(number|secret)\\('${key}'\\)`));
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

test('the guide to put the demo online is one page, and gives the way out as it is tried here', () => {
  const guide = read('infra/render-and-neon.md');
  expect(guide).toContain('change the line `value: cf-connecting-ip` in `render.yaml` to `value: ""`');
  expect(guide.trimEnd().split('\n').length).toBeLessThanOrEqual(90);
});
