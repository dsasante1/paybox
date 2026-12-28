/**
 * In-process mutual exclusion, keyed -- the same helper Bachs, Quid, Wise and
 * Stripe keep (`providers/bachs/src/locks.ts`), held in this adapter so none
 * reaches into another.
 *
 * WeWire's `idempotencyKey` is checked, then the payout is made, then the
 * response is recorded against the key: three writes the engine cannot put in
 * one transaction. Two requests with one key must not both pass the check.
 * paybox is one process on one SQLite connection, so serialising per key here
 * is enough.
 */
const tails = new Map<string, Promise<unknown>>();

export async function withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const previous = tails.get(key) ?? Promise.resolve();
  const run = previous.then(fn, fn);
  const settled = run.catch(() => undefined);
  tails.set(key, settled);
  try {
    return await run;
  } finally {
    if (tails.get(key) === settled) tails.delete(key);
  }
}

/** One WeWire idempotency key. */
export const idempotencyLock = (key: string) => `wewire-idempotency:${key}`;
