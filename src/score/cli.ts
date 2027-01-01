// Lab code: runs the score from the command line, in a throwaway database.
//   node src/score/cli.ts [--faults 50] [--seed 7] [--record]   a run; --record keeps it in score/history
//   node src/score/cli.ts --world 123456                        plays one world again and prints each episode
//   node src/score/cli.ts --stories 1000 [--seed 7]             plays random stories and prints those that failed
//   node src/score/cli.ts --story 123456                        plays one story again and prints its steps
//   node src/score/cli.ts --pairs 200 [--seed 7]                two faults at the same time: how often each cause was named
//   node src/score/cli.ts --pair 123456                         plays one pair again
//   node src/score/cli.ts --import 50000 [--seed 7]             imports that many old records and interrupts it 20 times
// Exits 1 when the run, a story, a pair or the import failed.
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { createTestDb } from '../lab/scratch-db.ts';
import { playImport, SMALLEST, toldImport } from './import.ts';
import { byCause, passed, playPair, runPairs, untold } from './pairs.ts';
import { playWorld, runScore } from './run.ts';
import { LEFT_OUT, playStory, runStories, told } from './stories.ts';

const { values } = parseArgs({
  options: {
    faults: { type: 'string' }, seed: { type: 'string' }, world: { type: 'string' }, record: { type: 'boolean' },
    stories: { type: 'string' }, story: { type: 'string' }, pairs: { type: 'string' }, pair: { type: 'string' },
    import: { type: 'string' },
  },
});
const startedAt = new Date();
const whole = (name: Exclude<keyof typeof values, 'record'>, fallback = 0): number => {
  const text = values[name] ?? String(fallback);
  if (!/^\d+$/.test(text) || !Number.isSafeInteger(Number(text))) throw new Error(`--${name} must be a whole number`);
  return Number(text);
};
// All of them now, before any database is made: whoever is refused leaves nothing behind.
const given = {
  seed: whole('seed', startedAt.getTime() % 2 ** 31), faults: whole('faults', 50), world: whole('world'),
  stories: whole('stories'), story: whole('story'), pairs: whole('pairs'), pair: whole('pair'),
  import: whole('import'),
};
if (values.import !== undefined && given.import < SMALLEST) {
  console.error(`--import must be at least ${SMALLEST}, or the company that is made has too few customers`);
  process.exit(1);
}
const { seed } = given;

const LANES = 4;
const one = [values.world, values.story, values.pair, values.import].some((v) => v !== undefined);
const dbs = await Promise.all(Array.from({ length: one ? 1 : LANES }, createTestDb));
const seconds = () => Math.round((Date.now() - startedAt.getTime()) / 1000);
try {
  if (values.world !== undefined) {
    console.log(JSON.stringify(await playWorld(dbs[0]!.sql, given.world), null, 2));
  } else if (values.story !== undefined) {
    const story = await playStory(dbs[0]!.sql, given.story);
    console.log(told(story));
    console.log(`Left out of the stories: ${LEFT_OUT}.`);
    if (story.wrong.length) process.exitCode = 1;
  } else if (values.stories !== undefined) {
    const stories = await runStories({
      lanes: dbs.map((d) => d.sql), seed, stories: given.stories,
      onStory: (played) => { if (played.length % 100 === 0) console.log(`${played.length} stories, ${played.filter((s) => s.wrong.length).length} failed, ${seconds()} s`); },
    });
    const failed = stories.filter((s) => s.wrong.length);
    for (const s of failed) console.log(told(s));
    console.log(`seed ${seed}: ${failed.length || !stories.length ? 'failed' : 'passed'}. ${stories.length} stories, ${failed.length} failed, ${seconds()} s.`);
    console.log(`Left out of the stories: ${LEFT_OUT}.`);
    if (failed.length || !stories.length) process.exitCode = 1;
  } else if (values.pair !== undefined) {
    const pair = await playPair(dbs[0]!.sql, given.pair);
    console.log(JSON.stringify(pair, null, 2));
    if (!passed(pair)) process.exitCode = 1;
  } else if (values.pairs !== undefined) {
    const pairs = await runPairs({
      lanes: dbs.map((d) => d.sql), seed, pairs: given.pairs,
      onPair: (played) => { if (played.length % 50 === 0) console.log(`${played.length} pairs, ${seconds()} s`); },
    });
    const failed = pairs.filter((p) => !passed(p));
    console.table(byCause(pairs));
    console.log('Not named, because nothing that Slipway stored can tell it:');
    for (const line of untold(pairs)) console.log(`  ${line}`);
    for (const p of failed) {
      console.log(`FAILED pair ${p.seed}: ${p.faults.join(' and ')}; not named ${p.missed.join(', ') || 'none'}; incidents of another cause ${p.extra.map((n) => n.cause).join(', ') || 'none'}; ${p.wrong.join(', ') || 'records right'}`);
    }
    const both = pairs.filter((p) => !p.missed.length).length;
    const cannot = pairs.filter((p) => p.missed.length && passed(p)).length;
    console.log(`seed ${seed}: ${failed.length || !pairs.length ? 'failed' : 'passed'}. ${pairs.length} pairs, both causes named in ${both}, one cannot be told in ${cannot}, ${failed.length} failed, ${seconds()} s.`);
    if (failed.length || !pairs.length) process.exitCode = 1;
  } else if (values.import !== undefined) {
    let printed = 0;
    const run = await playImport(dbs[0]!.sql, seed, given.import, {
      onStop: ({ kind, phase, done }) => console.log(`interrupted after ${done} records, among the ${phase}: ${kind}`),
      onProgress: (done) => {
        if (done - printed < given.import / 50) return;
        printed = done;
        console.log(`${done} of ${given.import} records, ${seconds()} s`);
      },
    });
    console.log(toldImport(run));
    console.log(`most memory used by this process, the simulators included: ${Math.round(process.resourceUsage().maxRSS / 1024)} MB; ${seconds()} s in all`);
    if (run.wrong.length) process.exitCode = 1;
  } else {
    const run = await runScore({
      lanes: dbs.map((d) => d.sql), seed, startedAt, faults: given.faults,
      onWorld: (done) => { if (done.length % 50 === 0) console.log(`${done.length} faults, ${done.filter((e) => e.correct).length} named correctly`); },
    });
    console.table(run.byFault);
    for (const f of run.failures.slice(0, 20)) {
      console.log(`world ${f.worldSeed} ${f.fault}: incidents ${f.incidents.map((n) => n.cause).join(', ') || 'none'}; notes ${f.notes.map((n) => n.cause).join(', ') || 'none'};`
        + ` lost ${f.lost.length}, duplicated ${f.duplicated.length}, mismatched ${f.mismatched.join(' ') || 0}, unresolved ${f.unresolved}${f.error ? `, error: ${f.error}` : ''}`);
    }
    if (run.failures.length > 20) console.log(`and ${run.failures.length - 20} more failures`);
    console.log(`seed ${run.seed}: ${run.status}. ${run.faultsInjected} faults, ${run.recordsLost} lost, ${run.recordsDuplicated} duplicated, ${run.recordsMismatched} mismatched, ${run.causesCorrect} of ${run.causesTotal} causes named correctly, ${seconds()} s.`);
    if (values.record) {
      const dir = path.resolve(import.meta.dirname, '../../score/history');
      mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(dir, `${run.id}.json`), `${JSON.stringify(run, null, 2)}\n`);
      console.log(`recorded in score/history/${run.id}.json`);
    }
    if (run.status === 'failed') process.exitCode = 1;
  }
} finally {
  await Promise.all(dbs.map((d) => d.drop()));
}
