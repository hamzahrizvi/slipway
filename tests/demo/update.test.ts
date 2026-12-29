// An update of the demo online: Render starts the new server beside the old one, sends the visits to it once it answers, and
// a minute later stops the old one with SIGTERM and 30 seconds. Both are the real server here, on one database.
import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, beforeAll, expect, onTestFinished, test } from 'vitest';
import { GATE_TITLES } from '../../src/core/types.ts';
import { createTestDb } from '../helpers/db.ts';
import type { TestDb } from '../helpers/db.ts';
import { startServer, until } from '../helpers/server.ts';

let db: TestDb;
beforeAll(async () => { db = await createTestDb(); }, 60_000);
afterAll(() => db?.drop());

/** A visitor of this server who has passed these gates, by default all: then they are live. `answers`: the status of every answer so far, 0 when none came. */
async function visit(address: string, gates = Object.keys(GATE_TITLES)) {
  const cookie = String((await fetch(`${address}/api/sandbox`, { method: 'POST' })).headers.get('set-cookie')).split(';')[0]!;
  const answers: number[] = [];
  const ask = async (method: string, url: string, body?: object): Promise<any> => {
    try {
      const res = await fetch(address + url, { method, headers: { cookie, ...(body && { 'content-type': 'application/json' }) }, body: body && JSON.stringify(body) });
      answers.push(res.status);
      return await res.json();
    } catch { answers.push(0); }
  };
  for (const gate of gates) await ask('POST', `/api/golive/${gate}/check`, { signedOffBy: 'Ada Example' });
  const pay = async (): Promise<string> => {
    const { stripe } = await ask('GET', '/api/lab');
    return (await ask('POST', '/api/lab/payments', { customerId: stripe.customers[0].id, amount: 4_900 })).changed[0];
  };
  const sync = async (id: string) => (await ask('GET', '/api/lab')).stripe.payments.find((p: { id: string }) => p.id === id).sync;
  return { answers, ask, pay, sync };
}

test('a second server beside the first: both keep their visitors, and the first ends by itself when it is told to', { timeout: 240_000 }, async () => {
  const first = await startServer(db, {});
  await first.listening;
  const old = await visit(first.server.address);
  const beginner = await visit(first.server.address, ['credentials', 'permissions', 'required_fields', 'mapping']);

  // The payment is under way for as long as the second server takes to start, and the pages go on asking.
  await old.ask('POST', '/api/lab/faults/rate_limit');
  const held = await old.pay();
  let open = true;
  onTestFinished(() => { open = false; });
  const pages = (async () => {
    while (open) for (const url of ['/api/lab', '/api/connections', '/api/golive', '/api/incidents']) { await old.ask('GET', url); await sleep(50); }
  })();
  const second = await startServer(db, {});
  await second.listening;
  const fresh = await visit(second.server.address);
  expect(await old.sync(held)).toBe('pending');
  await old.ask('DELETE', '/api/lab/faults/rate_limit');
  await until('the payment that was under way', async () => await old.sync(held) === 'in_sync');
  expect(new Set(old.answers)).toEqual(new Set([200]));

  // Told to stop with a payment on its way and a check that is running, which still gets its answer.
  await old.pay();
  const check = beginner.ask('POST', '/api/golive/dry_run/check', {});
  await sleep(30);
  const from = Date.now();
  first.server.sigterm();
  expect(await check).toEqual(expect.arrayContaining([expect.objectContaining({ id: 'dry_run', status: 'passed' })]));
  expect(await first.server.gone).toEqual([0, null]);
  expect(Date.now() - from).toBeLessThan(30_000);
  open = false;
  await pages;
  expect(old.answers).not.toContain(500);
  expect(first.server.said).not.toContain('"level":50');

  // It took its own visitor's customer with it and nobody else's.
  expect(await db.admin`select 1 from tenants`).toHaveLength(1);
  const later = await fresh.pay();
  await until("the second server's visitor", async () => await fresh.sync(later) === 'in_sync');
  expect(new Set(fresh.answers)).toEqual(new Set([200]));
});

test('a request that never ends does not keep a stopped server past its 30 seconds', { timeout: 120_000 }, async () => {
  const { server, listening } = await startServer(db, {});
  await listening;
  const { connect } = await import('node:net');
  const socket = connect(Number(new URL(server.address).port), '127.0.0.1');
  onTestFinished(() => void socket.destroy());
  socket.on('error', () => {});
  await new Promise((sent) => socket.write('POST /api/lab/customers HTTP/1.1\r\nhost: localhost\r\ncontent-type: application/json\r\ncontent-length: 100\r\n\r\n{', sent));
  await sleep(200);
  const from = Date.now();
  server.sigterm();
  expect(await server.gone).toEqual([0, null]);
  expect(Date.now() - from).toBeLessThan(30_000);
});
