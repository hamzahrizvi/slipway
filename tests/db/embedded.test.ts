// A test file asks startDb() for the server while a dozen others keep it busy, so the answer can be slow.
import { execFile } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { connect, createServer } from 'node:net';
import type { AddressInfo, Socket } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { expect, onTestFinished, test } from 'vitest';
import { pgCtl, startDb } from '../../src/db/embedded.ts';

const ROOT = path.resolve(import.meta.dirname, '../..');

test('a server that is slow to answer is waited for, not started a second time', async () => {
  const real = new URL(await startDb());
  // In front of the real server: the first caller gets no answer at all, the next ones do.
  const open: Socket[] = [];
  const slow = createServer((socket) => {
    open.push(socket.on('error', () => {}));
    if (open.length === 1) return;
    const server = connect(Number(real.port), real.hostname).on('error', () => socket.destroy());
    socket.pipe(server).pipe(socket);
  });
  await new Promise<void>((done) => slow.listen(0, '127.0.0.1', done));
  const { port } = slow.address() as AddressInfo;

  // A checkout of its own, whose database is on that port.
  const checkout = mkdtempSync(path.join(tmpdir(), 'slipway-checkout-'));
  const modules = path.join(checkout, 'node_modules');
  mkdirSync(path.join(checkout, 'src/db'), { recursive: true });
  copyFileSync(path.join(ROOT, 'src/db/embedded.ts'), path.join(checkout, 'src/db/embedded.ts'));
  writeFileSync(path.join(checkout, 'package.json'), '{ "type": "module" }');
  writeFileSync(path.join(checkout, '.pgport'), String(port));
  symlinkSync(path.join(ROOT, 'node_modules'), modules, 'junction');
  const data = path.join(checkout, '.pgdata');
  onTestFinished(async () => {
    for (const socket of open) socket.destroy();
    slow.close();
    if (existsSync(data)) await pgCtl(['stop', '-w', '-m', 'immediate', '-D', data]);
    unlinkSync(modules); // the link first, by itself: what it points to is this checkout's own
    rmSync(checkout, { recursive: true, force: true });
  });

  const { stdout } = await promisify(execFile)(process.execPath, [path.join(checkout, 'src/db/embedded.ts'), 'start'],
    { env: { ...process.env, DATABASE_URL_ADMIN: undefined }, windowsHide: true });
  expect(stdout.trim()).toBe(`postgres://postgres:postgres@127.0.0.1:${port}/postgres`);
  expect(open.length).toBeGreaterThan(1);
  expect(existsSync(data)).toBe(false); // starting one begins with making this folder
});
