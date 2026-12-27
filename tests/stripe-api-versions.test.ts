import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp, buildContext, loadConfig, type PayboxContext } from '@paybox/api';
import { RecordingTransport } from '@paybox/webhooks';
import { STRIPE_API_VERSION } from '@paybox/stripe';

/**
 * Stripe API versions: what changes when a request names Endive.
 *
 * `2026-09-30.endive` removed `payment_method_types` from PaymentIntents,
 * SetupIntents and Checkout Sessions, and gave Checkout
 * `allowed_payment_method_types` instead (docs.stripe.com/changelog/endive
 * and `stripe/openapi` at that version, both read 2026-12-04). paybox's
 * account version is still Dahlia, so a client that sends no
 * `Stripe-Version` header behaves exactly as before.
 */
let app: FastifyInstance;
let context: PayboxContext;

beforeEach(async () => {
  process.env.PAYBOX_DATABASE = ':memory:';
  process.env.PAYBOX_FREEZE_CLOCK = '1';
  process.env.PAYBOX_START_AT = '2026-01-01T09:00:00.000Z';
  process.env.PAYBOX_SEED = 'stripe-versions';
  const { config } = loadConfig();
  context = await buildContext({ config, transport: new RecordingTransport(), logSink: () => {} });
  app = await buildApp(context);
  await app.ready();
});

afterEach(async () => {
  await app.close();
  await context.shutdown();
});

const ENDIVE = '2026-09-30.endive';

async function post(url: string, fields: Record<string, string>, version?: string) {
  return app.inject({
    method: 'POST',
    url,
    headers: {
      authorization: 'Bearer sk_test_local_suite',
      'content-type': 'application/x-www-form-urlencoded',
      ...(version ? { 'stripe-version': version } : {}),
    },
    payload: new URLSearchParams(fields).toString(),
  });
}

const INTENT = { amount: '2000', currency: 'usd', 'payment_method_types[0]': 'card' };

const SESSION = {
  mode: 'payment',
  success_url: 'https://shop.example/done',
  'line_items[0][price_data][currency]': 'usd',
  'line_items[0][price_data][unit_amount]': '2000',
  'line_items[0][price_data][product_data][name]': 'A very nice hat',
  'line_items[0][quantity]': '1',
};

const UNKNOWN_PARAM = {
  type: 'invalid_request_error',
  code: 'parameter_unknown',
  param: 'payment_method_types',
  message: 'Received unknown parameter: payment_method_types',
};

describe('the account version', () => {
  it('is still Dahlia, so a request without a header keeps payment_method_types', async () => {
    expect(STRIPE_API_VERSION).toBe('2026-08-26.dahlia');
    const response = await post('/stripe/v1/payment_intents', INTENT);
    expect(response.statusCode).toBe(200);
    expect(response.json().payment_method_types).toEqual(['card']);
  });
});

describe('a version header carrying a beta flag', () => {
  it('still runs under the version before the `;`', async () => {
    const response = await post('/stripe/v1/payment_intents', INTENT, `${ENDIVE}; foo_beta=v1`);
    expect(response.statusCode).toBe(400);
    expect(response.json().error).toMatchObject(UNKNOWN_PARAM);
  });
});

describe('a version header that is not a dated version', () => {
  for (const version of ['latest', 'garbage-version', '9999-01-01']) {
    it(`runs under the account version, not Endive (${version})`, async () => {
      const response = await post('/stripe/v1/payment_intents', INTENT, version);
      expect(response.statusCode, response.body).toBe(200);
      expect(response.json().payment_method_types).toEqual(['card']);
      expect(response.json()).not.toHaveProperty('payment_record');
    });
  }
});

describe('a request on Endive', () => {
  for (const version of [ENDIVE, '2026-11-18.endive']) {
    it(`refuses payment_method_types on a PaymentIntent (${version})`, async () => {
      const response = await post('/stripe/v1/payment_intents', INTENT, version);
      expect(response.statusCode).toBe(400);
      expect(response.json().error).toMatchObject(UNKNOWN_PARAM);
    });
  }

  it('accepts the same PaymentIntent without it, and still reports the type', async () => {
    const response = await post(
      '/stripe/v1/payment_intents',
      { amount: '2000', currency: 'usd' },
      ENDIVE,
    );
    expect(response.statusCode).toBe(200);
    // Removed from the request, not from the object.
    expect(response.json().payment_method_types).toEqual(['card']);
  });

  it('refuses it on update and confirm too', async () => {
    const intent = (await post('/stripe/v1/payment_intents', { amount: '2000', currency: 'usd' })).json();

    const update = await post(
      `/stripe/v1/payment_intents/${intent.id}`,
      { 'payment_method_types[0]': 'card' },
      ENDIVE,
    );
    expect(update.statusCode).toBe(400);
    expect(update.json().error.code).toBe('parameter_unknown');

    const confirm = await post(
      `/stripe/v1/payment_intents/${intent.id}/confirm`,
      { 'payment_method_types[0]': 'card' },
      ENDIVE,
    );
    expect(confirm.statusCode).toBe(400);
    expect(confirm.json().error.code).toBe('parameter_unknown');
  });

  it('refuses it on a SetupIntent', async () => {
    const response = await post(
      '/stripe/v1/setup_intents',
      { 'payment_method_types[0]': 'card' },
      ENDIVE,
    );
    expect(response.statusCode).toBe(400);
    expect(response.json().error).toMatchObject(UNKNOWN_PARAM);
  });

  it('refuses it on a Checkout Session, and takes allowed_payment_method_types', async () => {
    const refused = await post(
      '/stripe/v1/checkout/sessions',
      { ...SESSION, 'payment_method_types[0]': 'card' },
      ENDIVE,
    );
    expect(refused.statusCode).toBe(400);
    expect(refused.json().error).toMatchObject(UNKNOWN_PARAM);

    const session = await post(
      '/stripe/v1/checkout/sessions',
      { ...SESSION, 'allowed_payment_method_types[0]': 'card' },
      ENDIVE,
    );
    expect(session.statusCode).toBe(200);
    expect(session.json().allowed_payment_method_types).toEqual(['card']);
    expect(session.json().payment_method_types).toEqual(['card']);
  });
});

describe('a Checkout Session on any version', () => {
  it('reports ui_mode as hosted_page and no filter when none was set', async () => {
    const session = (await post('/stripe/v1/checkout/sessions', SESSION)).json();
    // `hosted` is in no version's enum; `hosted_page` is in Dahlia's and Endive's.
    expect(session.ui_mode).toBe('hosted_page');
    expect(session.allowed_payment_method_types).toBeNull();
  });
});

/**
 * `payment_record` (Endive, "Adds the Payment Record property to the Payment
 * Intent object"). Stripe creates a PaymentRecord for each PaymentIntent only
 * "if you've enabled Orchestration" (docs.stripe.com/payments/payment-records,
 * read 2026-12-26), which paybox's account has not, so it is always null.
 */
describe('payment_record', () => {
  const NO_TYPES = { amount: '2000', currency: 'usd' };

  it('is null on an Endive PaymentIntent, wherever the intent appears', async () => {
    const intent = (await post('/stripe/v1/payment_intents', NO_TYPES, ENDIVE)).json();
    expect(intent).toHaveProperty('payment_record', null);

    const listed = await app.inject({
      method: 'GET',
      url: '/stripe/v1/payment_intents',
      headers: { authorization: 'Bearer sk_test_local_suite', 'stripe-version': ENDIVE },
    });
    expect(listed.json().data[0]).toHaveProperty('payment_record', null);

    const session = (await post('/stripe/v1/checkout/sessions', { ...SESSION, 'expand[0]': 'payment_intent' }, ENDIVE)).json();
    expect(session.payment_intent).toMatchObject({ object: 'payment_intent', payment_record: null });
  });

  it('is absent on the account’s own version', async () => {
    const intent = (await post('/stripe/v1/payment_intents', INTENT)).json();
    expect(intent).not.toHaveProperty('payment_record');
  });
});

describe('Checkout ui_mode', () => {
  it('takes hosted_page explicitly', async () => {
    const session = await post('/stripe/v1/checkout/sessions', { ...SESSION, ui_mode: 'hosted_page' });
    expect(session.statusCode).toBe(200);
    expect(session.json().ui_mode).toBe('hosted_page');
  });

  // `form` (Endive), `elements` and `embedded_page` are drawn by Stripe.js on
  // the merchant's site, which paybox does not emulate. Refused, never served
  // as a hosted page in disguise.
  for (const mode of ['form', 'elements', 'embedded_page']) {
    it(`refuses ui_mode=${mode} with a clear reason`, async () => {
      const response = await post('/stripe/v1/checkout/sessions', { ...SESSION, ui_mode: mode }, ENDIVE);
      expect(response.statusCode).toBe(400);
      expect(response.json().error).toMatchObject({ type: 'invalid_request_error', param: 'ui_mode' });
      expect(response.json().error.message).toContain('Stripe.js');
    });
  }
});
