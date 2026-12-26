import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, test, vi } from 'vitest';
import { buildServer } from '../../src/api/server.ts';
import type { World } from '../../src/core/types.ts';
import { startLoop } from '../../src/demo/loop.ts';
import { fakeSql } from '../helpers/fake-sql.ts';

test('the loop steps each world until it is idle, sweeps and ticks on the slower beat, and survives a failing world', async () => {
  vi.useFakeTimers();
  let left = 2;
  const good = { tenantId: 't1', step: vi.fn(async () => left-- > 0), engine: { sweep: vi.fn(async () => 0), tick: vi.fn(async () => {}) } };
  const bad = { tenantId: 't2', step: vi.fn(async () => { throw new Error('broken world'); }), engine: { sweep: vi.fn(async () => 0), tick: vi.fn(async () => {}) } };
  const onError = vi.fn();
  const stop = startLoop(() => [bad, good] as unknown as World[], { stepMs: 100, sweepMs: 1000, onError });
  await vi.advanceTimersByTimeAsync(100);
  expect(good.step).toHaveBeenCalledTimes(3); // true, true, false
  expect(onError).toHaveBeenCalledTimes(1);
  expect(good.engine.sweep).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(900);
  expect(good.engine.sweep).toHaveBeenCalledExactlyOnceWith('t1');
  expect(good.engine.tick).toHaveBeenCalledTimes(1);
  stop();
  const steps = good.step.mock.calls.length;
  await vi.advanceTimersByTimeAsync(1000);
  expect(good.step).toHaveBeenCalledTimes(steps);
  vi.useRealTimers();
});

test('serves the built web app when its folder exists, and keeps /api answers as JSON', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'slipway-web-'));
  writeFileSync(path.join(dir, 'index.html'), '<title>Slipway test page</title>');
  const app = buildServer({ sql: fakeSql(), clock: { now: () => new Date(), sleep: async () => {} }, sessionSecret: 's', webDir: dir, createWorld: async () => ({}) as World });
  expect((await app.inject({ url: '/' })).body).toContain('Slipway test page');
  expect((await app.inject({ url: '/connections' })).body).toContain('Slipway test page'); // a page route of the web app
  const missing = await app.inject({ url: '/api/nope' });
  expect(missing.statusCode).toBe(404);
  expect(missing.json()).toEqual({ error: 'Not found.' });
  await app.close();
  rmSync(dir, { recursive: true, force: true });
});
