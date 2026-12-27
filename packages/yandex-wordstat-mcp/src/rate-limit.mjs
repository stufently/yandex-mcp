/**
 * Sliding window over request starts. Callers are served one by one, so a slot
 * freed for one of them cannot be taken by everyone waiting for it.
 */
export function createRateLimiter({ limit, windowMs, now = Date.now, sleep }) {
  const starts = [];
  let queue = Promise.resolve();
  return () => {
    queue = queue.then(async () => {
      while (starts.length >= limit) {
        const wait = starts[0] + windowMs - now();
        if (wait > 0) await sleep(wait);
        else starts.shift();
      }
      starts.push(now());
    });
    return queue;
  };
}
