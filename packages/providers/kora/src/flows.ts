import type { Storage } from '@paybox/core';
import type { Clock } from '@paybox/shared';

/**
 * Kora's step-ups: what a charge has to go through before it settles.
 *
 * Kora publishes a test card for each card authentication model and a test
 * number for each mobile-money market, in "Testing your Integration"
 * (developers.korapay.com/docs/testing-your-integration, updated 2026-12-11)
 * and the card and mobile-money guides (updated 2026-12-04 and 2026-09-09),
 * all read 2026-12-26. Those instruments follow Kora's own path here, and
 * need Kora's own PIN, OTP and address. Any other instrument keeps paybox's
 * earlier behaviour: an OTP, then the outcome paybox's shared last-four
 * convention gives (docs/test-instruments.md).
 */

export type Step = 'PIN' | 'OTP' | '3DS' | 'AVS' | 'CARD_ENROLL' | 'STK_PROMPT' | 'REDIRECT';

export interface TestCard {
  steps: Step[];
  pin?: string;
  otp?: string;
  /** The OTP the 3-D Secure page takes. */
  threeDsOtp?: string;
  outcome: 'success' | 'insufficient_funds';
}

/** Kora's published test cards, by number. */
export const KORA_TEST_CARDS: Readonly<Record<string, TestCard>> = {
  // "For Successful Payment (No Authentication)"
  '4084127883172787': { steps: [], outcome: 'success' },
  // "For Successful Payment (with PIN)"
  '5188513618552975': { steps: ['PIN'], pin: '1234', outcome: 'success' },
  // "For Successful Payment (with OTP)": PIN 1234, then OTP 123456.
  '5442056106072595': { steps: ['PIN', 'OTP'], pin: '1234', otp: '123456', outcome: 'success' },
  // "For Successful Payment (with 3D Secure)": OTP 1234 on the secure page.
  '4562543755474674': { steps: ['3DS'], threeDsOtp: '1234', outcome: 'success' },
  // "Successful (with Address Verification Service, AVS)": PIN 1234, then the address.
  '5384063928932071': { steps: ['PIN', 'AVS'], pin: '1234', outcome: 'success' },
  // "Successful (with Card Enroll)" (Verve): PIN 1234, the phone, then OTP 123456.
  '5061460410120223210': { steps: ['PIN', 'CARD_ENROLL', 'OTP'], pin: '1234', otp: '123456', outcome: 'success' },
  // "For Failed Payment (Insufficient Funds)" (Verve)
  '506066506066506067': { steps: [], outcome: 'insufficient_funds' },
};

/** The address Kora's AVS test card takes. */
export const KORA_TEST_ADDRESS = {
  city: 'Lekki',
  address: 'Osapa, Lekki',
  state: 'Lagos',
  country: 'Nigeria',
  zip_code: '101010',
} as const;

export interface TestNumber {
  /** null where Kora's table says "N/A": the charge goes straight to the STK prompt. */
  otp: string | null;
  outcome: 'success' | 'declined';
}

/** Kora's published pay-in mobile-money numbers. The wallet PIN is 1234 throughout. */
export const KORA_TEST_NUMBERS: Readonly<Record<string, TestNumber>> = {
  '254700000000': { otp: null, outcome: 'success' },
  '254734611986': { otp: null, outcome: 'declined' },
  '233240000000': { otp: '123456', outcome: 'success' },
  '233274611986': { otp: '123456', outcome: 'declined' },
  '237655123456': { otp: null, outcome: 'success' },
  '237677123456': { otp: null, outcome: 'declined' },
  '2250500000000': { otp: '123456', outcome: 'success' },
  '2250123456789': { otp: '123456', outcome: 'declined' },
  '255780000000': { otp: '123456', outcome: 'success' },
  '255780000002': { otp: '123456', outcome: 'declined' },
  '201200000000': { otp: null, outcome: 'success' },
  '201200000002': { otp: null, outcome: 'declined' },
};

/**
 * How many wrong answers a step takes. Kora's mobile-money guide shows an
 * invalid OTP answered with `attempts_left: 2`, and its card guide lists
 * "Pin tries exceeded" and "Otp attempts exceeded" among the failures, so
 * both rails allow three tries and then fail.
 */
export const ATTEMPTS = 3;

export interface Flow {
  steps: Step[];
  index: number;
  attemptsLeft: number;
  outcome: 'success' | 'insufficient_funds' | 'declined';
  pin?: string;
  otp?: string;
  threeDsOtp?: string;
  /** Kora's own failure message, once the charge failed on a step. */
  failureMessage?: string;
}

export const digitsOf = (value: string) => value.replace(/\D/g, '');

export function currentStep(flow: Flow): Step | null {
  return flow.steps[flow.index] ?? null;
}

/** The flow store: Kora's provider state, keyed by payment. */
export function flowStore(storage: Storage, clock: Clock) {
  const key = (paymentId: string) => `flow:${paymentId}`;
  return {
    async get(paymentId: string): Promise<Flow | null> {
      const raw = await storage.providerState.get('kora', key(paymentId));
      return raw ? (JSON.parse(raw) as Flow) : null;
    },
    async put(paymentId: string, flow: Flow): Promise<void> {
      await storage.providerState.put('kora', key(paymentId), JSON.stringify(flow), clock.nowISO());
    },
  };
}

/** What Kora tells the payer at each step. */
export const STEP_MESSAGES: Record<Step, string> = {
  PIN: 'Card PIN required',
  OTP: 'Please enter the OTP sent to your mobile number and email address.',
  '3DS': 'You would be redirected to a secure page to complete your authorization',
  // Kora publishes no message for these two; paybox's words.
  AVS: 'Please provide the billing address on the card to authorize this transaction',
  CARD_ENROLL: 'Please provide the phone number linked to your bank account to enroll the card',
  STK_PROMPT:
    'You will receive a prompt on your mobile number. Kindly enter your wallet PIN to authorize the payment',
  REDIRECT: "You will be redirected to complete this transaction on the telco's page",
};

/** What a wrong answer at each step says, and what running out of tries says. */
export const WRONG: Partial<Record<Step, { retry: string; exhausted: string }>> = {
  PIN: { retry: 'Incorrect card PIN', exhausted: 'Pin tries exceeded' },
  OTP: { retry: 'The OTP entered is invalid', exhausted: 'Otp attempts exceeded' },
  AVS: { retry: 'The address provided does not match the card', exhausted: 'Transaction failed' },
  CARD_ENROLL: { retry: 'A phone number is required to enroll the card', exhausted: 'Transaction failed' },
};

/** Does a submitted AVS block match the test address? Case and spacing aside. */
export function addressMatches(avs: Record<string, unknown> | undefined): boolean {
  if (!avs) return false;
  const norm = (value: unknown) => String(value ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
  return (Object.keys(KORA_TEST_ADDRESS) as Array<keyof typeof KORA_TEST_ADDRESS>).every(
    (field) => norm(avs[field]) === norm(KORA_TEST_ADDRESS[field]),
  );
}
