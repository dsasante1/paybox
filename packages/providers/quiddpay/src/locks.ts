/**
 * In-process mutual exclusion, keyed -- the same helper Bachs uses
 * (`providers/bachs/src/locks.ts`), kept in this adapter so neither reaches
 * into the other.
 *
 * Quid's payout rules are a read (a reference unused, a balance large enough)
 * followed by engine calls that each open their own transaction, so the read
 * and the write cannot share one. paybox is one process on one SQLite
 * connection, so serialising per key here is enough.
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

/**
 * Every Quid movement of payout money: a single payout, a batch submission
 * and a rail return. One key for all three because a batch's single balance
 * check must hold for every item it then issues, and a return reference is
 * unique across payouts. Every other write of a batch record (a create, a
 * new version, a quote, a cancel, a replacement) takes it too, so none can
 * land during a submission and be overwritten by it, or overwrite it, and a
 * batch reference is checked and claimed in one step. Import creation,
 * selection and acceptance take it as well (an import reference is claimed
 * the same way, and acceptance creates a batch or recipients). Never taken inside itself: `issuePayout` does not
 * take it, its callers do.
 */
export const PAYOUTS_LOCK = 'quiddpay:payouts';
