import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createRateLimiter } from '../src/rate-limit.mjs';

test('a burst of callers never exceeds the limit in any window', async () => {
  let clock = 0;
  const starts = [];
  const acquire = createRateLimiter({
    limit: 10,
    windowMs: 1000,
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
    },
  });
  await Promise.all(Array.from({ length: 35 }, () => acquire().then(() => starts.push(clock))));
  assert.deepEqual(
    [0, 1000, 2000, 3000].map((t) => starts.filter((s) => s === t).length),
    [10, 10, 10, 5],
  );
});
