import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { expect, it, onTestFinished } from 'vitest';
import { listen } from './world.ts';

// On a PC whose range begins at 1024, Windows gives nine thousand low ports one after the other. Trying them all took over a minute.
it('a server gets a port that fetch takes in a few tries, also when Windows gives one low port after the other', async () => {
  const server = createServer((_, res) => res.end('here'));
  onTestFinished(() => void server.close());
  const real = server.listen.bind(server) as (...args: unknown[]) => typeof server;
  let [low, tries] = [2_000, 0];
  server.listen = ((port: number, ...more: unknown[]) => {
    if (++tries > 20) throw new Error('it tries one after the other');
    return real(port || low++, ...more);
  }) as typeof server.listen;
  const port = await listen(server);
  expect(port).toBe((server.address() as AddressInfo).port);
  expect(await (await fetch(`http://127.0.0.1:${port}`)).text()).toBe('here');
});

it('a port that is taken is not the end of it', async () => {
  const [first, second] = [createServer(), createServer()];
  onTestFinished(() => { first.close(); second.close(); });
  const taken = await listen(first);
  const real = second.listen.bind(second) as (...args: unknown[]) => typeof second;
  let tries = 0;
  second.listen = ((port: number, ...more: unknown[]) => real(tries++ ? port : taken, ...more)) as typeof second.listen;
  expect(await listen(second)).not.toBe(taken);
  expect(tries).toBeGreaterThan(1);
});
