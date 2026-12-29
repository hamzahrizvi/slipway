// The real server, src/main.ts, as a process of its own: started with the settings of a test, stopped as Render stops it.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { onTestFinished } from 'vitest';
import { listen } from '../contract/world.ts';
import type { TestDb } from './db.ts';

const ROOT = path.resolve(import.meta.dirname, '../..');
/** On Windows no program can send another one SIGTERM. It is sent as a message there, and this makes it the signal. */
const SIGNALS = "data:text/javascript,process.on('message',(s)=>process.emit(s,s));process.channel.unref()";

/**
 * Starts src/main.ts with these settings and nothing of this PC's own but what Windows needs. `args` and `cwd`: started in
 * another way, or in another folder.
 */
export async function startServer(db: Pick<TestDb, 'admin'>, settings: Record<string, string>, { args = ['src/main.ts'], cwd = ROOT } = {}) {
  const place = createServer();
  const at = await listen(place);
  await new Promise((done) => place.close(done));
  const { user, pass, host, port, database } = db.admin.options as unknown as { user: string; pass: string; host: string[]; port: number[]; database: string };
  const env = { SystemRoot: process.env.SystemRoot, HOST: '127.0.0.1', PORT: String(at), DATABASE_URL_ADMIN: `postgres://${user}:${pass}@${host[0]}:${port[0]}/${database}`, ...settings };
  const app = spawn(process.execPath, ['--import', SIGNALS, ...args], { cwd, env, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  const gone = once(app, 'exit');
  const stop = async () => { app.kill(); await gone; };
  onTestFinished(stop);
  /** Render's way to stop it. It then has 30 seconds to end by itself. */
  const sigterm = () => void (process.platform === 'win32' ? app.send('SIGTERM') : app.kill('SIGTERM'));
  const server = { said: '', address: '', gone, stop, sigterm };
  const listening = new Promise<void>((ready) => {
    const hear = (chunk: Buffer) => {
      server.said += chunk;
      server.address ||= /^listening on (\S+)/m.exec(server.said)?.[1] ?? '';
      if (server.address) ready();
    };
    app.stdout!.on('data', hear);
    app.stderr!.on('data', hear);
  });
  const up = Promise.race([listening, gone.then(() => { throw new Error(`stopped before it was listening:\n${server.said}`); })]);
  up.catch(() => {}); // a test that wants it to stop does not wait for this
  return { server, listening: up };
}

/** Looks again and again until it is so. */
export async function until(what: string, so: () => unknown, ms = 30_000): Promise<number> {
  const from = Date.now();
  while (!(await so())) {
    if (Date.now() - from > ms) throw new Error(`not within ${ms} ms: ${what}`);
    await sleep(20);
  }
  return Date.now() - from;
}
