// What a browser test was doing when it stopped, and what its pages showed. An error of Playwright names its step by
// itself. A test that reaches its limit only says that it did, and a hook too.
import { chromium, type Page } from 'playwright-core';

interface Step { what: string; at: number }
/** What Playwright tells of a call (apiZone in its own code). */
interface Call { apiName: string; frames: { file: string; line: number }[] }

/** Notes every step from now on. The files that share a worker's process also share Playwright: stop() before the next one. */
export function noteSteps() {
  let last: Step & { ended?: number };
  const open = new Map<unknown, Step>();
  const begin = (what: string, call: unknown = what) => void open.set(call, last = { what, at: Date.now() });
  const end = (call: unknown) => {
    const step = open.get(call);
    if (step) (step as typeof last).ended = Date.now();
    open.delete(call);
  };
  /** For the next test: one that ran out of time leaves its step open. */
  const forget = () => { open.clear(); last = { what: 'none yet', at: Date.now() }; };
  forget();
  const listener = {
    onApiCallBegin(call: Call, { params }: { params?: Record<string, unknown> }) {
      if (call.apiName.startsWith('route.')) return; // an answer to the page, no step of the test
      const about = params?.url ?? params?.selector ?? params?.expression ?? params?.waitTimeout ?? '';
      const lines = call.frames.flatMap((f) => { const file = /tests[\\/]browser[\\/]([\w.-]+)$/.exec(f.file)?.[1]; return file ? [`${file}:${f.line}`] : []; });
      begin(`${call.apiName} ${String(about).trim().slice(0, 200)} (${lines.join(', from ')})`, call);
    },
    onApiCallEnd: end,
  };
  // Playwright's own test runner names its steps in this way. It is not in the types: without it the start fails, and says so here.
  const { _instrumentation: calls } = chromium as unknown as { _instrumentation: Record<'addListener' | 'removeListener', (l: object) => void> };
  calls.addListener(listener);

  /** The steps it was in, and the address and the text of each of its pages. */
  const report = async (pages: Page[]): Promise<string> => {
    const now = Date.now();
    const ago = (t: number) => `${((now - t) / 1000).toFixed(1)} s`;
    const said = open.size ? [...open.values()].map((s) => `it was in this step, for ${ago(s.at)}: ${s.what}`)
      : [`its last step, ended ${ago(last.ended ?? last.at)} before: ${last.what}`];
    if (!pages.length) said.push('the browser had not given a page yet');
    said.push(...await Promise.all(pages.map(async (page) => {
      const text = await page.locator('body').innerText({ timeout: 5_000 }).catch(() => '(its text could not be read in 5 seconds: it is still loading, or the browser does not answer)');
      return `the page when it stopped: ${page.url()}\n${text || '(it was empty)'}`;
    })));
    return said.join('\n');
  };
  return { begin, end, forget, report, stop: () => calls.removeListener(listener) };
}
