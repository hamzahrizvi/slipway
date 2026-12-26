// Lab code: random stories. Each is one new customer and 5 to 20 random steps: work in Stripe, faults switched on and
// off, workers stopped. Then every fault is put right, and everything must have arrived once and no job be left.
import type { FaultId } from '../core/types.ts';
import { FAULT_TRUTH } from '../core/types.ts';
import { withSystem, withTenant } from '../db/pool.ts';
import type { Sql } from '../db/pool.ts';
import { createManualClock } from '../lab/clock.ts';
import { checkWorld } from '../lab/oracle.ts';
import { createWorld as realWorld, stopAnywhere } from '../lab/world.ts';
import { dice, inLanes, liveFor, workload } from './run.ts';
import type { CreateWorld } from './run.ts';

export const LEFT_OUT = 'a value emptied in Stripe, an email changed to one that another contact has, changes made in HubSpot';
/** Stopping a worker is a step of its own: it happens once, there is nothing to switch off. */
const SWITCHES = (Object.keys(FAULT_TRUTH) as FaultId[]).filter((f) => f !== 'worker_crash');

export interface Story {
  seed: number;
  steps: string[];
  /** Everything that was not as it should be at the end. Empty: the story passed. */
  wrong: string[];
}

/** Plays one story. Everything in it follows from the seed, so a failing one can be played again step for step. */
export async function playStory(sql: Sql, seed: number, createWorld: CreateWorld = realWorld): Promise<Story> {
  const { int, pick } = dice(seed);
  const clock = createManualClock();
  const w = await createWorld({ sql, clock, seed, stopHere: stopAnywhere(seed) });
  const steps: string[] = [];
  const wrong: string[] = [];
  try {
    const act = workload(w, int, pick, (did) => steps.push(did));
    const live = liveFor([w], clock);
    const on = () => w.faults.truth().filter((t) => !t.endedAt).map((t) => t.faultId); // some end by themselves
    const work = () => { // what finds nothing to do, such as a refund with nothing paid, is no step
      for (const before = steps.length; steps.length === before;) act.random();
    };
    try {
      for (let left = int(5, 20); left > 0; left--) {
        const active = on().filter((f) => f !== 'worker_crash');
        const roll = int(1, 10);
        if (roll <= 6) work();
        else if (roll === 7 && !on().includes('worker_crash')) {
          w.faults.inject('worker_crash');
          steps.push('stop the worker during a job');
        } else if (active.length && (roll === 8 || active.length === 2)) { // never more than two at once
          const fault = pick(active);
          await w.cure(fault);
          steps.push(`put right ${fault}`);
        } else {
          const fault = pick(SWITCHES.filter((f) => !active.includes(f)));
          w.faults.inject(fault);
          steps.push(`start ${fault}${active.length ? ` beside ${active[0]}` : ''}`);
        }
        const seconds = pick([0, 0, 1, 2, 3, 5, 10, 30]);
        await live(seconds * 1_000);
        steps.push(`${steps.pop()}, then ${seconds} s`);
      }
      for (const fault of on()) await w.cure(fault);
      await w.settle();
    } catch (e) {
      wrong.push(e instanceof Error ? e.message : String(e));
    }
    for (const [what, records] of Object.entries(checkWorld(w))) for (const r of records as string[]) wrong.push(`${what}: ${r}`);
    const jobs = await withTenant(sql, w.tenantId, (tx) => tx<{ kind: string; object_key: string; state: string; last_error: string | null }[]>`
      select kind, object_key, state, last_error from jobs where state <> 'done' order by seq`);
    for (const j of jobs) wrong.push(`${j.state === 'dead' ? 'given up' : 'waiting'}: ${j.kind} ${j.object_key} (${j.last_error ?? 'no error'})`);
    return { seed, steps, wrong };
  } finally {
    await withSystem(sql, (tx) => tx`delete from tenants where id = ${w.tenantId}`); // as playWorld does
  }
}

/** Plays `stories` stories, one lane per database. Which ones they are depends only on the seed. */
export const runStories = (opts: { lanes: Sql[]; seed: number; stories: number; onStory?: (played: Story[]) => void }): Promise<Story[]> =>
  inLanes(opts.lanes, opts.seed, opts.stories, (sql, seed) => playStory(sql, seed), opts.onStory);

/** A story as it is printed: its seed, its steps and what was wrong. */
export const told = (s: Story): string => [
  `story ${s.seed}: ${s.wrong.length ? 'FAILED' : 'passed'}`, ...s.steps.map((step, i) => `  ${i + 1}. ${step}`), ...s.wrong.map((x) => `  wrong: ${x}`),
].join('\n');
