import { afterAll, beforeAll, expect, it } from 'vitest';
import { createWorld } from '../../src/lab/world.ts';
import { playWorld } from '../../src/score/run.ts';
import { playStory, runStories, told } from '../../src/score/stories.ts';
import type { World } from '../../src/core/types.ts';
import { withTenant } from '../../src/db/pool.ts';
import { enqueue } from '../../src/queue/jobs.ts';
import { createTestDb } from '../helpers/db.ts';
import type { TestDb } from '../helpers/db.ts';

let dbs: TestDb[];
beforeAll(async () => { dbs = await Promise.all([createTestDb(), createTestDb()]); }, 60_000);
afterAll(async () => { for (const db of dbs ?? []) await db.drop(); });

const sabotage = (change: (w: World) => unknown): typeof createWorld => async (opts) => {
  const w = await createWorld(opts);
  await change(w);
  return w;
};

// The short set that runs on every commit. `node src/score/cli.ts --stories 1000` plays more of them, with another seed.
it('25 random stories: nothing lost, duplicated or mismatched, and no job left', async () => {
  const stories = await runStories({ lanes: dbs.map((d) => d.sql), seed: 2026, stories: 25 });
  expect(stories.filter((s) => s.wrong.length)).toEqual([]);
  expect(stories).toHaveLength(25);
  for (const s of stories) {
    expect(s.steps.length).toBeGreaterThanOrEqual(5);
    expect(s.steps.length).toBeLessThanOrEqual(20);
  }
  const all = stories.flatMap((s) => s.steps).join('\n');
  for (const what of [/^add customer/m, /^rename/m, /^change the email/m, /^rename \S+ to \S+, /m, /without a phone/, /without an address/, /pays/, /^refund/m, /^delete/m, /^start /m, /^start .* beside /m, /^put right /m, /^stop the worker/m]) {
    expect(all).toMatch(what);
  }
}, 180_000);

// In each of these HubSpot stored a contact that Slipway never noted, and then the customer changed email or was deleted.
it.each([598570299, 370095871, 2074332848])('story %i, which once left a contact behind, passes', async (seed) => {
  expect((await playStory(dbs[0]!.sql, seed)).wrong).toEqual([]);
}, 60_000);

// The field that was removed came back empty, and the comparison looked only at a deal's amount and contact.
it('story 1674743930, in which a removed field once cost the deals their names, passes', async () => {
  const story = await playStory(dbs[0]!.sql, 1674743930);
  expect(story.steps.join()).toMatch(/start schema_drift.*put right schema_drift/);
  expect(story.wrong).toEqual([]);
}, 60_000);

it('one deal without its name fails the story and the world of the score', async () => {
  const nameless = sabotage((w) => {
    const settle = w.settle;
    w.settle = async () => {
      await settle();
      const [deal, ...others] = w.hubspot.admin.snapshot().deals;
      if (!deal || others.some((d) => !d.properties.dealname)) return;
      await w.hubspot.handle({
        method: 'PATCH', url: `https://api.hubapi.com/crm/v3/objects/deals/${deal.id}`,
        headers: { authorization: `Bearer ${w.hubspot.admin.issueToken()}` }, body: JSON.stringify({ properties: { dealname: '' } }),
      });
    };
  });
  expect((await playStory(dbs[0]!.sql, 1674743930, nameless)).wrong).toEqual([expect.stringMatching(/^mismatched: pi_\w+\.dealname$/)]);
  const [first] = await playWorld(dbs[0]!.sql, 1346631033, nameless);
  expect(first!.mismatched).toEqual([expect.stringMatching(/^pi_\w+\.dealname$/)]);
}, 60_000);

it('the same seed plays the same story, in any database', async () => {
  const [a, b] = await Promise.all(dbs.map((d) => playStory(d.sql, 77)));
  expect(b).toEqual(a);
  expect(a!.steps).not.toEqual((await playStory(dbs[0]!.sql, 78)).steps);
}, 60_000);

it('a story fails when a record is lost, a job is given up or it never comes to rest', async () => {
  const lossy = await playStory(dbs[0]!.sql, 77, sabotage((w) => { w.hubspot.admin.createContact({ stripe_customer_id: 'cus_nobody' }); }));
  expect(lossy.wrong.join()).toMatch(/^duplicated: contact \d+ for unknown cus_nobody$/);

  // A payment that Stripe does not know: every try fails, until the job is given up.
  const add = (key: string) => sabotage((w) => withTenant(dbs[0]!.sql, w.tenantId, (tx) =>
    enqueue(tx, { tenantId: w.tenantId, kind: 'payment', objectKey: key }, new Date(Date.UTC(2026, 0, 1)))));
  const given = await playStory(dbs[0]!.sql, 77, add('pi_unknown'));
  expect(given.wrong).toEqual(['given up: payment pi_unknown (stripe not_found resource_missing)']);

  expect(told(given).split('\n')).toEqual([
    'story 77: FAILED', ...given.steps.map((s, i) => `  ${i + 1}. ${s}`), `  wrong: ${given.wrong[0]}`,
  ]);

  const restless = await playStory(dbs[0]!.sql, 77, sabotage((w) => { w.engine.sweep = async () => 1; }));
  expect(restless.wrong[0]).toMatch(/did not settle/);
}, 120_000);
