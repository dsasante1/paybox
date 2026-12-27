/**
 * In-process mutual exclusion, keyed -- the same helper Bachs and Quid keep
 * (`providers/bachs/src/locks.ts`), held in this adapter so none reaches
 * into another.
 *
 * Simulated settlement funds are a read of the running total, an event that
 * records the new one, and an evaluation of every allocation waiting on the
 * reference; the engine opens its own transaction for the middle step, so the
 * three cannot share one. paybox is one process on one SQLite connection, so
 * serialising per key here is enough.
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

/** One `BYOPSP_` payment reference: its funds total and the allocations matched on it. */
export const settlementLock = (paymentReference: string) => `settlement:${paymentReference}`;
