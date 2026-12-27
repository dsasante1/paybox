import type { FastifyRequest } from 'fastify';
import { PayboxError } from '@paybox/shared';
import { STRIPE_API_VERSION } from './webhook.js';

/**
 * Stripe API versions, as far as the adapter needs them.
 *
 * Stripe pins every account to a version and lets a request override it with
 * a `Stripe-Version` header; the official SDKs always send one. paybox's
 * account version is `STRIPE_API_VERSION`, so a client that sends no header
 * gets exactly the behaviour it got before, and a client on a newer SDK gets
 * the newer version's rules.
 *
 * Source: docs.stripe.com/changelog/endive and the `stripe/openapi` spec at
 * `2026-09-30.endive`, both read 2026-12-04.
 */

/** The first Endive version. Endive's breaking changes all start here. */
export const ENDIVE = '2026-09-30.endive';

const DATED_VERSION = /^\d{4}-\d{2}-\d{2}\.[a-z_]+$/;

/** The version a request runs under: its header, or the account's. */
export function requestApiVersion(request: FastifyRequest): string {
  const header = request.headers['stripe-version'];
  // A beta header rides on the version after a `;`
  // (`2026-09-30.endive; foo_beta=v1`); the version is the part before it.
  const value = typeof header === 'string' ? (header.split(';')[0] ?? '').trim() : '';
  // Only a dated version (`2026-09-30.endive`) is ordered. Anything else --
  // `latest`, a typo -- runs under the account's version, as paybox did
  // before it read the header, rather than sorting after every date as a
  // string and switching Endive's rules on. Real Stripe answers an unknown
  // version with a 400; paybox does not reproduce that (docs/stripe.md).
  return DATED_VERSION.test(value) ? value : STRIPE_API_VERSION;
}

/** Stripe versions are dated, so comparing the date part orders them. */
export function isAtLeast(version: string, floor: string): boolean {
  return version.slice(0, 10) >= floor.slice(0, 10);
}

/**
 * `payment_method_types` was removed from PaymentIntents, SetupIntents and
 * Checkout Sessions in Endive ("Removes the payment method types parameter",
 * 2026-09-30.endive). Under Endive Stripe answers it the way it answers any
 * parameter it does not know: `parameter_unknown`.
 *
 * Checked against the raw body because the zod schemas would otherwise drop
 * an unknown key silently.
 */
export function refuseEndiveRemovals(request: FastifyRequest): void {
  if (!isAtLeast(requestApiVersion(request), ENDIVE)) return;
  const body = request.body;
  if (typeof body !== 'object' || body === null) return;
  if (!('payment_method_types' in body)) return;
  throw new PayboxError('invalid_request', 'Received unknown parameter: payment_method_types', {
    details: { stripeCode: 'parameter_unknown', stripeParam: 'payment_method_types' },
  });
}

/**
 * Add `payment_record: null` to every PaymentIntent in a response, wherever
 * it sits. See the hook in routes.ts for why it is always null.
 */
export function addPaymentRecord(value: unknown): void {
  if (Array.isArray(value)) {
    for (const item of value) addPaymentRecord(item);
    return;
  }
  if (value === null || typeof value !== 'object') return;
  const record = value as Record<string, unknown>;
  if (record.object === 'payment_intent' && !('payment_record' in record)) record.payment_record = null;
  for (const child of Object.values(record)) addPaymentRecord(child);
}

/**
 * `ui_mode` on Checkout Session create. `hosted_page` (the default) is a
 * page paybox serves. The other three are drawn by Stripe.js on the
 * merchant's own site: `elements` ("Checkout elements on your website"),
 * `embedded_page` ("an embedded form on your website") and Endive's `form`
 * ("the Checkout form on your website"), and paybox does not emulate
 * Stripe.js. Refused rather than silently served as a hosted page, which is
 * what happened before: a session that said `form` but could only be paid on
 * a page the client never shows would be a wrong answer that looked right.
 */
export function refuseUiMode(uiMode: string | undefined): void {
  if (uiMode === undefined || uiMode === 'hosted_page') return;
  throw new PayboxError(
    'unsupported_operation',
    `paybox serves Checkout as ui_mode=hosted_page only. ui_mode=${uiMode} is rendered by Stripe.js on your site, which paybox does not emulate.`,
    { details: { stripeParam: 'ui_mode' } },
  );
}
