import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp, buildContext, loadConfig, type PayboxContext } from '@paybox/api';
import { RecordingTransport } from '@paybox/webhooks';

/**
 * Pausing and resuming a Stripe subscription.
 *
 * `POST /v1/subscriptions/{id}/pause` arrived in 2026-09-30.endive; resume is
 * older. "A paused subscription does not generate invoices and will not
 * advance to new billing periods." Source: `stripe/openapi` at that version
 * and docs.stripe.com/changelog/endive, read 2026-12-04.
 */
let app: FastifyInstance;
let context: PayboxContext;
let transport: RecordingTransport;

const START = '2026-01-15T09:00:00.000Z';

beforeEach(async () => {
  process.env.PAYBOX_DATABASE = ':memory:';
  process.env.PAYBOX_FREEZE_CLOCK = '1';
  process.env.PAYBOX_START_AT = START;
  process.env.PAYBOX_SEED = 'stripe-pause';
  transport = new RecordingTransport();
  const { config } = loadConfig();
  context = await buildContext({ config, transport, logSink: () => {} });
  app = await buildApp(context);
  await app.ready();
});

afterEach(async () => {
  await app.close();
  await context.shutdown();
});

const auth = { authorization: 'Bearer sk_test_local_suite' };

async function post(url: string, fields: Record<string, string | number> = {}) {
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(fields)) params.append(k, String(v));
  return app.inject({
    method: 'POST',
    url,
    headers: { ...auth, 'content-type': 'application/x-www-form-urlencoded' },
    payload: params.toString(),
  });
}

const get = (url: string) => app.inject({ method: 'GET', url, headers: auth });
const advance = (value: string) =>
  app.inject({ method: 'POST', url: '/api/time', payload: { action: 'advance', value } });

async function activeSubscription(): Promise<string> {
  const customer = (await post('/stripe/v1/customers', { email: 'ada@example.com' })).json();
  const pm = (
    await post('/stripe/v1/payment_methods', {
      type: 'card',
      'card[number]': '4242424242424242',
      'card[exp_month]': '12',
      'card[exp_year]': '2034',
    })
  ).json();
  await post(`/stripe/v1/payment_methods/${pm.id}/attach`, { customer: customer.id });
  const price = (
    await post('/stripe/v1/prices', {
      currency: 'usd',
      unit_amount: 1500,
      'recurring[interval]': 'month',
      'product_data[name]': 'Pro plan',
    })
  ).json();
  const sub = (
    await post('/stripe/v1/subscriptions', { customer: customer.id, 'items[0][price]': price.id })
  ).json();
  return sub.id as string;
}

async function invoiceCount(id: string): Promise<number> {
  return (await get(`/stripe/v1/invoices?subscription=${id}`)).json().data.length;
}

describe('pausing', () => {
  it('pauses, reports why and when, and raises no invoices while paused', async () => {
    const id = await activeSubscription();
    await advance('1h');
    const before = await invoiceCount(id);

    const paused = await post(`/stripe/v1/subscriptions/${id}/pause`);
    expect(paused.statusCode).toBe(200);
    expect(paused.json().status).toBe('paused');
    expect(paused.json().status_details).toEqual({
      paused: {
        type: 'subscription',
        transitioned_at: Date.parse('2026-01-15T10:00:00.000Z') / 1000,
        subscription: { type: 'pause_requested' },
      },
    });

    // "will not advance to new billing periods"
    await advance('100d');
    expect(await invoiceCount(id)).toBe(before);
    expect((await get(`/stripe/v1/subscriptions/${id}`)).json().status).toBe('paused');
  });

  it('refuses to pause twice, or to resume what is not paused', async () => {
    const id = await activeSubscription();
    expect((await post(`/stripe/v1/subscriptions/${id}/resume`)).statusCode).toBe(400);
    await post(`/stripe/v1/subscriptions/${id}/pause`);
    expect((await post(`/stripe/v1/subscriptions/${id}/pause`)).statusCode).toBe(400);
  });

  it("carries no PaymentIntent code on a subscription's state refusal, since Stripe documents none", async () => {
    const id = await activeSubscription();
    const refused = (await post(`/stripe/v1/subscriptions/${id}/resume`)).json().error;
    expect(refused.type).toBe('invalid_request_error');
    expect(refused).not.toHaveProperty('code');
    expect(refused.paybox_code).toBe('invalid_state_transition');
  });

  it('leaves no pause behind when the pause is refused', async () => {
    const id = await activeSubscription();
    expect((await post(`/stripe/v1/subscriptions/${id}`, { cancel_at_period_end: 'true' })).statusCode).toBe(200);
    expect((await post(`/stripe/v1/subscriptions/${id}/pause`)).statusCode).toBeGreaterThanOrEqual(400);
    expect(await context.storage.providerState.listByPrefix('stripe', 'subscription-pause:')).toEqual([]);
  });

  it('keeps the pause record when the same pause is sent twice at once', async () => {
    const id = await activeSubscription();
    // Hold each pause inside its move, so the second reads `active` too.
    const engine = context.engine as unknown as { transitionSubscription: (...args: unknown[]) => Promise<unknown> };
    const real = engine.transitionSubscription.bind(context.engine);
    engine.transitionSubscription = async (...args: unknown[]) => {
      await new Promise((resolve) => setTimeout(resolve, 25));
      return real(...args);
    };
    const results = await Promise.all([post(`/stripe/v1/subscriptions/${id}/pause`), post(`/stripe/v1/subscriptions/${id}/pause`)]);
    engine.transitionSubscription = real;
    expect(results.map((r) => r.statusCode).sort()).toEqual([200, 400]);
    // The serializer falls back to defaults without it, so check the record itself.
    expect(await context.storage.providerState.listByPrefix('stripe', 'subscription-pause:')).toHaveLength(1);
  });

  it('sends customer.subscription.paused and, on resume, .resumed', async () => {
    await app.inject({
      method: 'POST',
      url: '/api/webhooks/endpoints',
      payload: { url: 'http://localhost:9999/hook', provider: 'stripe', secret: 'whsec_x' },
    });
    const id = await activeSubscription();
    await post(`/stripe/v1/subscriptions/${id}/pause`);
    await post(`/stripe/v1/subscriptions/${id}/resume`);
    await advance('1m');

    const types = transport.sent.map((call) => JSON.parse(call.body).type as string);
    expect(types).toContain('customer.subscription.paused');
    expect(types).toContain('customer.subscription.resumed');
    const pausedEvent = transport.sent
      .map((call) => JSON.parse(call.body))
      .find((body) => body.type === 'customer.subscription.paused');
    expect(pausedEvent.data.object.status).toBe('paused');
    expect(pausedEvent.data.object.status_details.paused.subscription.type).toBe('pause_requested');
  });
});

describe('resuming', () => {
  it('with billing_cycle_anchor now (the default), starts a new period and bills at once', async () => {
    const id = await activeSubscription();
    await advance('1h');
    await post(`/stripe/v1/subscriptions/${id}/pause`);
    await advance('10d');
    const before = await invoiceCount(id);

    const resumed = await post(`/stripe/v1/subscriptions/${id}/resume`);
    expect(resumed.json().status).toBe('active');
    expect(resumed.json().status_details).toBeUndefined();
    expect(resumed.json().current_period_start).toBe(Date.parse('2026-01-25T10:00:00.000Z') / 1000);

    await advance('1m');
    // The resumption invoice.
    expect(await invoiceCount(id)).toBe(before + 1);
  });

  it('with billing_cycle_anchor unchanged, keeps the original cycle', async () => {
    const id = await activeSubscription();
    await post(`/stripe/v1/subscriptions/${id}/pause`);
    await advance('40d');

    // Endive's object form.
    const resumed = (
      await post(`/stripe/v1/subscriptions/${id}/resume`, { 'billing_cycle_anchor[type]': 'unchanged' })
    ).json();
    expect(resumed.status).toBe('active');
    // Started 15 Jan; the next boundary after 24 Feb is 15 Mar.
    expect(resumed.current_period_end).toBe(Date.parse('2026-03-15T09:00:00.000Z') / 1000);
  });

  it('with resume_on_payment_success, goes back to paused if the first charge fails', async () => {
    const id = await activeSubscription();
    await post(`/stripe/v1/subscriptions/${id}/pause`);
    await post(`/stripe/v1/subscriptions/${id}/resume`, {
      payment_behavior: 'resume_on_payment_success',
    });

    // What the renewal runner does when the resumption charge is declined.
    const canonical = (await context.storage.subscriptions.list({ limit: 10 })).items[0]!;
    await context.engine.transitionSubscription(canonical.id, 'attention');

    const after = (await get(`/stripe/v1/subscriptions/${id}`)).json();
    expect(after.status).toBe('paused');
    expect(after.status_details.paused.subscription.type).toBe('pause_requested');
  });
});
