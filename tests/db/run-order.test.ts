// db/finished waits until the server has written out what the run has made so far: seconds at the start of a full run,
// minutes at its end. Left to itself, vitest starts with what failed the last time, or with the longest file.
import { expect, test } from 'vitest';
import type { TestSpecification, Vitest } from 'vitest/node';
import config from '../../vitest.config.ts';

const files = ['tests/score/cli.test.ts', 'tests/db/finished.test.ts', 'tests/browser/demo.test.ts'].map((name) => ({
  moduleId: `/slipway/${name}`,
  project: name.includes('/browser/') ? { name: 'browser', config: { isolate: false, sequence: { groupOrder: 1 } } } : { name: 'code', config: { isolate: false, sequence: { groupOrder: 0 } } },
}) as unknown as TestSpecification);

test.each([
  ['remembers nothing, as in a fresh checkout', () => undefined],
  ['remembers that another file failed and took longer', (file: TestSpecification) => ({ failed: file === files[0], duration: file === files[0] ? 9_000 : 1 })],
])('db/finished goes first when vitest %s', async (_, getTestSpecificationResult) => {
  const sequencer = new config.test!.sequence!.sequencer!({ cache: { getTestSpecificationResult } } as unknown as Vitest);
  expect((await sequencer.sort(files)).map((file) => file.moduleId)).toEqual(['/slipway/tests/db/finished.test.ts', '/slipway/tests/score/cli.test.ts', '/slipway/tests/browser/demo.test.ts']);
});
