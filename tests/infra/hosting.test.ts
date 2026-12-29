// The hosting files, read by the checkers of the tools that use them. The Terraform files have their own test,
// infra/hosting.tftest.hcl, which the "hosting" job in ci.yml runs: it needs Terraform and its AWS plugin.
import { execFile, execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { registerHooks } from 'node:module';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { promisify } from 'node:util';
import { validate as checkDockerfile } from 'dockerfile-utils';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { expect, onTestFinished, test } from 'vitest';
import { parse } from 'yaml';

// GitHub's checker imports its JSON files without saying that they are JSON, which Node refuses.
registerHooks({ load: (url, context, next) => next(url, url.endsWith('.json') ? { ...context, importAttributes: { type: 'json' } } : context) });
const { registerLogger, validate } = await import('@actions/languageservice');
// It logs its own crashes and then reports no mistakes. Here a crash fails the test.
registerLogger({ error: (m) => { throw new Error(m); }, warn: () => {}, info: () => {}, log: () => {} });
/** The name must differ for every text: the checker remembers what it read under a name. */
const checkWorkflow = (name: string, text: string) => validate(TextDocument.create(`file:///.github/workflows/${name}`, 'yaml', 1, text));

const ROOT = path.resolve(import.meta.dirname, '../..');
const read = (file: string) => readFileSync(path.join(ROOT, file), 'utf8');
const said = (found: { message: unknown; range: { start: { line: number } } }[]) => found.map((d) => `line ${d.range.start.line + 1}: ${d.message}`);

test.each(readdirSync(path.join(ROOT, '.github/workflows')))("GitHub's own checker accepts %s", async (name) => {
  expect(said(await checkWorkflow(name, read(`.github/workflows/${name}`)))).toEqual([]);
});

test("GitHub's own checker does find a mistake", async () => {
  const wrong = read('.github/workflows/deploy.yml').replace('needs: plan', 'needs: plam');
  expect(said(await checkWorkflow('wrong.yml', wrong))).toContainEqual(expect.stringContaining("unknown job 'plam'"));
});

test('the Dockerfile checker accepts the container file', () => {
  expect(said(checkDockerfile(read('Dockerfile')))).toEqual([]);
  expect(checkDockerfile(read('Dockerfile').replace('WORKDIR', 'WORKDIRR'))).not.toEqual([]);
});

/** The bash that the workflows run in. On Windows `bash` alone can be another one. */
const BASH = process.platform === 'win32' ? path.resolve(execFileSync('git', ['--exec-path'], { encoding: 'utf8' }).trim(), '../../../bin/bash.exe') : 'bash';
/** Runs a step as GitHub does. Returns the exit code and what it said. */
const runStep = (script: string, env: NodeJS.ProcessEnv): Promise<{ code: number; out: string }> => promisify(execFile)(BASH, ['-e', '-c', script], { env })
  .then((r) => ({ code: 0, out: r.stdout + r.stderr }), (e: { code: number; stdout: string; stderr: string }) => ({ code: e.code, out: e.stdout + e.stderr }));

// ---------- the deploy waits for a person ----------

interface Step { uses?: string; run?: string; env?: Record<string, string> }
const { jobs } = parse(read('.github/workflows/deploy.yml')) as { jobs: Record<string, { needs?: string; environment?: string; permissions: Record<string, string>; steps: Step[] }> };

/** Runs the deploy's first step as GitHub does, against a stand-in for GitHub's API. Returns the exit code and what it said. */
async function firstStep(status: number, answer: unknown): Promise<{ code: number; out: string }> {
  const asked: string[] = [];
  const github = createServer((req, res) => {
    asked.push(req.url ?? '');
    res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(answer));
  }).listen(0, '127.0.0.1');
  await new Promise((up) => github.once('listening', up));
  onTestFinished(() => { github.close(); });
  // gh speaks plain http to github.localhost only, on port 80; as its proxy, the stand-in gets that call on any port.
  const proxy = `http://127.0.0.1:${(github.address() as AddressInfo).port}`;
  const env = { ...process.env, GITHUB_REPOSITORY: 'example/slipway', GH_HOST: 'github.localhost', GH_TOKEN: 'none', GH_ENTERPRISE_TOKEN: 'none', HTTP_PROXY: proxy, http_proxy: proxy, NO_PROXY: '', no_proxy: '' };
  const run = await runStep(jobs.plan!.steps[0]!.run!, env);
  expect(asked.map((url) => url.replace(/^http:\/\/[^/]+/, ''))).toEqual(['/repos/example/slipway/environments/production']);
  return run;
}
const environment = (...protection_rules: unknown[]) => ({ name: 'production', protection_rules });
const reviewers = (...names: string[]) => ({ type: 'required_reviewers', reviewers: names.map((login) => ({ type: 'User', reviewer: { login } })) });

test.each([
  ['the environment does not exist', 404, { message: 'Not Found' }],
  ['it has no rules', 200, environment()],
  ['it only waits some minutes', 200, environment({ type: 'wait_timer', wait_timer: 30 })],
  ['nobody is named to approve', 200, environment(reviewers())],
])('the deploy stops at its first step when %s', async (_when, status, answer) => {
  const { code, out } = await firstStep(status, answer);
  expect(out).toContain('::error::');
  expect(code).toBe(1);
});

test('the deploy goes on when a person must approve', async () => {
  expect(await firstStep(200, environment({ type: 'branch_policy' }, reviewers('ada')))).toMatchObject({ code: 0 });
});

test('only a person starts a deploy to AWS, and no other workflow touches it', () => {
  for (const name of readdirSync(path.join(ROOT, '.github/workflows'))) {
    const text = read(`.github/workflows/${name}`);
    if (name === 'deploy.yml') expect(parse(text).on).toEqual({ workflow_dispatch: null });
    else expect(text).not.toMatch(/aws-actions|terraform (apply|plan)|workflows\/deploy\.yml|workflow run/);
  }
});

test('nothing in the deploy runs before that first step, and the job that applies is held for approval', () => {
  expect(Object.keys(jobs)).toEqual(['plan', 'apply']);
  expect(jobs.plan!.permissions.actions).toBe('read'); // what GitHub asks for to show an environment
  expect(jobs.apply).toMatchObject({ needs: 'plan', environment: 'production' });
});

// ---------- a checked commit on main goes online by itself ----------

const ci = parse(read('.github/workflows/ci.yml')) as { jobs: Record<string, { needs?: string | string[]; if?: string; steps: Step[] }> };
const COMMIT = 'c7c17cafe0123456789012345678901234567890';
const push = { event_name: 'push', ref: 'refs/heads/main', ref_type: 'branch', repository: 'hamzahrizvi/slipway', sha: COMMIT };

/** The jobs that GitHub runs for this event when the job `failed` fails. The conditions read the same as JavaScript. */
function jobsRun(github: object, failed?: string): string[] {
  const holds = (name: string): boolean => {
    const { needs = [], if: when = 'true' } = ci.jobs[name]!;
    expect(when).not.toMatch(/always|failure|cancelled/); // with one of these a job runs after a failure too
    return [needs].flat().every((n) => n !== failed && holds(n)) && new Function('github', `return ${when}`)(github) === true;
  };
  return Object.keys(ci.jobs).filter(holds);
}

/** What the job `online` does for this push, against a stand-in for Render that answers `status`; null: with no secret on GitHub. */
async function online(status: number | null, hang = false) {
  const asked: URL[] = [];
  const render = createServer((req, res) => {
    asked.push(new URL(req.url!, 'http://render.test'));
    if (hang) res.destroy();
    else res.writeHead(status!, { 'content-type': 'application/json' }).end(JSON.stringify({ deploy: { id: 'dep-invented' }, asked: req.url }));
  }).listen(0, '127.0.0.1');
  await new Promise((up) => render.once('listening', up));
  onTestFinished(() => { render.close(); });
  const address = `http://127.0.0.1:${(render.address() as AddressInfo).port}/deploy/srv-invented?key=invented-key`;
  const { steps } = ci.jobs.online!;
  expect(steps).toHaveLength(1);
  // Pasted with a line break, as happens.
  const values: Record<string, string> = { 'secrets.RENDER_DEPLOY_HOOK': status === null ? '' : `${address}\n`, 'github.repository': push.repository, 'github.sha': push.sha };
  const env = Object.fromEntries(Object.entries(steps[0]!.env!).map(([k, v]) => [k, v.replace(/\$\{\{ (.*?) \}\}/g, (_, name) => values[name]!)]));
  const run = await runStep(steps[0]!.run!, { ...process.env, ...env });
  expect(run.out).not.toMatch(/invented|127\.0\.0\.1/); // neither the address nor the answer
  return { ...run, asked };
}

test('a push to main whose checks passed asks Render once, for the image of exactly that commit', async () => {
  expect(jobsRun(push)).toEqual(['check', 'hosting', 'image', 'online']);
  for (const status of [200, 202]) { // 202: another update is under way and this one comes after it
    const { code, out, asked } = await online(status);
    expect(code).toBe(0);
    expect(out).toContain(COMMIT);
    expect(asked).toHaveLength(1);
    expect(asked[0]!.pathname).toBe('/deploy/srv-invented');
    // Render refuses an image that differs from the one in its settings in more than the tag.
    const { image } = parse(read('render.yaml')).services[0];
    expect(Object.fromEntries(asked[0]!.searchParams)).toEqual({ key: 'invented-key', imgURL: image.url.replace(/:main$/, `:${COMMIT}`) });
  }
  // The image job has kept it under that name.
  expect(ci.jobs.image!.steps.at(-1)!.run).toContain('names="main $GITHUB_SHA"');
});

test('a pull request, a version tag, another branch or a failed check never asks Render', () => {
  expect(jobsRun({ ...push, event_name: 'pull_request', ref: 'refs/pull/7/merge' })).toEqual(['check', 'hosting', 'image']);
  expect(jobsRun({ ...push, ref: 'refs/tags/v0.2.0', ref_type: 'tag' })).toEqual(['check', 'hosting', 'image', 'release']);
  expect(jobsRun({ ...push, ref: 'refs/heads/other' })).not.toContain('online');
  for (const failed of ['check', 'hosting', 'image']) expect(jobsRun(push, failed)).not.toContain('online');
  // Nothing else knows the address.
  for (const name of readdirSync(path.join(ROOT, '.github/workflows'))) {
    expect(read(`.github/workflows/${name}`).match(/secrets\.RENDER_DEPLOY_HOOK/g) ?? []).toHaveLength(name === 'ci.yml' ? 1 : 0);
  }
});

test('without the secret the step says so in one line, asks nobody and stays green', async () => {
  const { code, out, asked } = await online(null);
  expect(code).toBe(0);
  expect(asked).toEqual([]);
  expect(out.trim().split('\n')).toEqual([expect.stringMatching(/^Not put online: .*RENDER_DEPLOY_HOOK/)]);
});

test.each([400, 401, 404, 409, 500, 302])('when Render refuses with %i the run fails and says so', async (status) => {
  const { code, out } = await online(status);
  expect(code).toBe(1);
  expect(out).toMatch(new RegExp(`^::error::Render refused .*${status}`));
});

test('when Render gives no answer the run fails and says so', async () => {
  const { code, out } = await online(200, true);
  expect(code).toBe(1);
  expect(out).toMatch(/^::error::Render gave no answer/);
});
