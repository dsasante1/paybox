import { describe, expect, it } from 'vitest';
import { PayboxError } from '@paybox/shared';
import { stateCodeFor, toStripeError } from '../packages/providers/stripe/src/errors.js';

/**
 * Stripe's `code` on a request refused because of an object's state.
 * docs.stripe.com/error-codes (read 2026-12-27) documents an "unexpected
 * state" code for PaymentIntents, SetupIntents and PaymentMethods only, and
 * says that only "some API errors include a code".
 */
describe('Stripe state-refusal codes', () => {
  it("names each object's own documented code", () => {
    expect(stateCodeFor('/stripe/v1/payment_intents/pi_1/capture')).toBe('payment_intent_unexpected_state');
    expect(stateCodeFor('/stripe/v1/setup_intents/seti_1/confirm')).toBe('setup_intent_unexpected_state');
    expect(stateCodeFor('/stripe/v1/payment_methods/pm_1/detach')).toBe('payment_method_unexpected_state');
    expect(stateCodeFor('/stripe/v1/invoiceitems')).toBe('invoice_not_editable');
    expect(stateCodeFor('/stripe/v1/invoiceitems/ii_1')).toBe('invoice_not_editable');
  });

  it('gives no code where Stripe documents none', () => {
    for (const path of [
      '/stripe/v1/subscriptions/sub_1/resume',
      '/stripe/v1/invoices/in_1/void',
      '/stripe/v1/checkout/sessions/cs_1/expire',
      '/stripe/v1/payouts/po_1/cancel',
    ]) {
      const body = toStripeError(new PayboxError('invalid_state_transition', 'No.'), path).body.error;
      expect(body, path).not.toHaveProperty('code');
      expect(body.type).toBe('invalid_request_error');
    }
  });

  it("keeps a route's own code when it names one", () => {
    const error = new PayboxError('invalid_state_transition', 'Already captured.', {
      details: { stripeCode: 'charge_already_captured' },
    });
    expect(toStripeError(error, '/stripe/v1/charges/ch_1/capture').body.error.code).toBe('charge_already_captured');
  });
});
