// Lab code: runs the score from the command line, in a throwaway database.
//   node src/score/cli.ts [--faults 50] [--seed 7] [--record]   a run; --record keeps it in score/history
//   node src/score/cli.ts --world 123456                        plays one world again and prints each episode
// Exits 1 when the run failed.
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { createTestDb } from '../lab/scratch-db.ts';
import { playWorld, runScore } from './run.ts';

const { values } = parseArgs({
  options: { faults: { type: 'string' }, seed: { type: 'string' }, world: { type: 'string' }, record: { type: 'boolean' } },
});
const whole = (name: string, value: string | undefined, fallback: number): number => {
  const n = value === undefined ? fallback : Number(value);
  if (!Number.isInteger(n) || n < 0) throw new Error(`--${name} must be a whole number`);
  return n;
};

const LANES = 4;
const dbs = await Promise.all(Array.from({ length: values.world === undefined ? LANES : 1 }, createTestDb));
try {
  if (values.world !== undefined) {
    console.log(JSON.stringify(await playWorld(dbs[0]!.sql, whole('world', values.world, 0)), null, 2));
  } else {
    const startedAt = new Date();
    const seed = whole('seed', values.seed, startedAt.getTime() % 2 ** 31);
    const run = await runScore({
      lanes: dbs.map((d) => d.sql), seed, startedAt, faults: whole('faults', values.faults, 50),
      onWorld: (done) => { if (done.length % 50 === 0) console.log(`${done.length} faults, ${done.filter((e) => e.correct).length} named correctly`); },
    });
    console.table(run.byFault);
    for (const f of run.failures.slice(0, 20)) {
      console.log(`world ${f.worldSeed} ${f.fault}: incidents ${f.incidents.map((n) => n.cause).join(', ') || 'none'}; notes ${f.notes.map((n) => n.cause).join(', ') || 'none'};`
        + ` lost ${f.lost.length}, duplicated ${f.duplicated.length}, mismatched ${f.mismatched.join(' ') || 0}, unresolved ${f.unresolved}${f.error ? `, error: ${f.error}` : ''}`);
    }
    if (run.failures.length > 20) console.log(`and ${run.failures.length - 20} more failures`);
    console.log(`seed ${run.seed}: ${run.status}. ${run.faultsInjected} faults, ${run.recordsLost} lost, ${run.recordsDuplicated} duplicated, ${run.recordsMismatched} mismatched, ${run.causesCorrect} of ${run.causesTotal} causes named correctly, ${Math.round((Date.now() - startedAt.getTime()) / 1000)} s.`);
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
