/**
 * The Clock port (spec §39).
 *
 * Nothing outside packages/core/src/time reads the wall clock. Everything --
 * timestamps on rows, webhook backoff deadlines, payment expiry, scenario step
 * delays -- reads from here, which is what lets `paybox time advance 5m` fire
 * five minutes of scheduled work instantly and deterministically.
 *
 * The implementation lives in @paybox/core; only the port is here, so that
 * every package can depend on the port without depending on the runtime.
 */
export interface Clock {
  /** Current virtual time, epoch milliseconds. */
  now(): number;
  /** Current virtual time as an ISO-8601 string. */
  nowISO(): string;
}

export interface ClockState {
  mode: 'system' | 'frozen';
  /** Virtual now, epoch ms. */
  now: number;
  /** virtual - real, in ms. Non-zero after an advance. */
  offsetMs: number;
}

export function toISO(epochMs: number): string {
  return new Date(epochMs).toISOString();
}

/**
 * The header carrying the emulator's virtual "now", ISO 8601, on every
 * provider API response and every webhook attempt.
 *
 * It exists for the developer's app, not for paybox: a test can set the app's
 * clock from the request it is handling, so a frozen or advanced emulator
 * clock and the app's own idea of "now" cannot disagree (docs/time.md, "Your
 * app's clock"). No real provider sends it; a receiver that ignores unknown
 * headers is unaffected.
 */
export const PAYBOX_NOW_HEADER = 'x-paybox-now';
