/**
 * In-process mutual exclusion, keyed -- the same helper Bachs, Quid and Wise
 * keep (`providers/bachs/src/locks.ts`), held in this adapter so none reaches
 * into another.
 *
 * Pausing writes a pause record and then moves the subscription; resuming
 * clears it and moves it back. The engine opens its own transaction for the
 * move, so the record and the move cannot share one. Two pauses (or a pause
 * and a resume) racing on one subscription must not interleave, or the loser
 * deletes the winner's record. paybox is one process on one SQLite
 * connection, so serialising per key here is enough.
 *
 * `StripeResumeWatcher` (pause.ts) writes a pause record and re-pauses
 * without taking this lock, and must not take it: it runs from the bus, and
 * `EventBus.emit` awaits handlers, so it can run inline under the resume
 * route's own hold of this lock -- taking it there would wait on itself.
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

/** One subscription's pause state: its pause record and its paused/active move. */
export const pauseLock = (subscriptionId: string) => `stripe-pause:${subscriptionId}`;
