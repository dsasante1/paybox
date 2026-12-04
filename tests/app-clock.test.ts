import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp, buildContext, loadConfig, type PayboxContext } from '@paybox/api';
import { RecordingTransport, type TransportRequest } from '@paybox/webhooks';
import { verifyStripeSignature } from '@paybox/stripe';
import { PAYBOX_NOW_HEADER as SHARED_NOW_HEADER } from '@paybox/shared';
import {
  PAYBOX_NOW_HEADER,
  connectClock,
  getTime,
  nowFromHeaders,
  type PayboxClock,
} from '@paybox/testing';

/**
 * Keeping the developer's app on the emulator's clock.
 *
 * Flaky payment tests mostly come from time, not from the provider: the app
 * reads the wall clock while paybox's is frozen or advanced, and a good
 * signature reads as stale or a fresh checkout as expired. These pin the
 * pieces that close that gap -- `x-paybox-now` on responses and on every
 * webhook attempt, signature-skew chaos, the stale-signature hint, and the
 * `paybox-emulator/testing` client (docs/time.md, "Your app's clock").
 */

const START = '2026-01-01T09:00:00.000Z';
const START_MS = Date.parse(START);

let app: FastifyInstance;
let context: PayboxContext;
let transport: RecordingTransport;

async function start(env: Record<string, string> = {}): Promise<void> {
  process.env.PAYBOX_DATABASE = ':memory:';
  process.env.PAYBOX_FREEZE_CLOCK = env.PAYBOX_FREEZE_CLOCK ?? '1';
  process.env.PAYBOX_START_AT = START;
  process.env.PAYBOX_SEED = 'app-clock';
  if (env.PAYBOX_VIRTUAL_DATE) process.env.PAYBOX_VIRTUAL_DATE = env.PAYBOX_VIRTUAL_DATE;
  else delete process.env.PAYBOX_VIRTUAL_DATE;
  if (env.PAYBOX_FREEZE_CLOCK === '0') delete process.env.PAYBOX_START_AT;
  transport = new RecordingTransport();
  const { config } = loadConfig();
  context = await buildContext({ config, transport, logSink: () => {} });
  app = await buildApp(context);
  await app.ready();
  started = true;
}

let started = false;

afterEach(async () => {
  delete process.env.PAYBOX_VIRTUAL_DATE;
  if (!started) return;
  started = false;
  await app.close();
  await context.shutdown();
});

const api = (method: 'GET' | 'POST' | 'DELETE', url: string, payload?: object) =>
  app.inject({ method, url, ...(payload ? { payload } : {}) });

const advance = (value: string) => api('POST', '/api/time', { action: 'advance', value });

async function stripeEndpoint(): Promise<void> {
  await api('POST', '/api/webhooks/endpoints', {
    url: 'http://localhost:9999/hook',
    provider: 'stripe',
    secret: 'whsec_x',
  });
}

async function stripeCharge(): Promise<void> {
  const params = new URLSearchParams({
    amount: '2000',
    currency: 'usd',
    confirm: 'true',
    'payment_method_data[type]': 'card',
    'payment_method_data[card][number]': '4242424242424242',
    'payment_method_data[card][exp_month]': '12',
    'payment_method_data[card][exp_year]': '2034',
  });
  const res = await app.inject({
    method: 'POST',
    url: '/stripe/v1/payment_intents',
    headers: {
      authorization: 'Bearer sk_test_local_suite',
      'content-type': 'application/x-www-form-urlencoded',
    },
    payload: params.toString(),
  });
  expect(res.statusCode).toBe(200);
}

async function paystackChargeSucceeds(): Promise<void> {
  await api('POST', '/api/webhooks/endpoints', {
    url: 'http://localhost:9999/paystack',
    provider: 'paystack',
  });
  const init = await app.inject({
    method: 'POST',
    url: '/paystack/transaction/initialize',
    headers: { authorization: 'Bearer sk_test_local_suite' },
    payload: { email: 'dev@example.com', amount: 5000, reference: 'clock_ref' },
  });
  expect(init.statusCode).toBe(200);
  const { items } = (await api('GET', '/api/payments?reference=clock_ref')).json();
  const simulated = await api('POST', `/api/payments/${items[0].id}/simulate`, {
    outcome: 'success',
    immediate: true,
  });
  expect(simulated.statusCode).toBe(200);
  // Deliveries are jobs; an advance runs every one that is due before returning.
  await advance('1s');
}

/** Stripe's `t=` in seconds. */
const stripeT = (request: TransportRequest): number =>
  Number(/t=(\d+)/.exec(request.headers['stripe-signature']!)![1]);

describe('x-paybox-now on API responses', () => {
  beforeEach(() => start());

  it('carries virtual time on provider and control-plane responses, after an advance too', async () => {
    const before = await app.inject({
      method: 'GET',
      url: '/paystack/transaction',
      headers: { authorization: 'Bearer sk_test_local_suite' },
    });
    expect(before.headers[PAYBOX_NOW_HEADER]).toBe(START);

    await advance('2h');
    const after = await api('GET', '/api/health');
    expect(nowFromHeaders(after.headers as Record<string, string>)).toBe(START_MS + 7_200_000);
  });

  it('exposes the header to browser apps through CORS', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/health',
      headers: { origin: 'http://localhost:3000' },
    });
    expect(String(res.headers['access-control-expose-headers'])).toContain(PAYBOX_NOW_HEADER);
  });

  it('leaves the HTTP Date header on the wall clock by default', async () => {
    await advance('400d');
    const res = await api('GET', '/api/health');
    expect(new Date(String(res.headers.date)).getUTCFullYear()).not.toBe(2027);
  });
});

describe('PAYBOX_VIRTUAL_DATE', () => {
  beforeEach(() => start({ PAYBOX_VIRTUAL_DATE: '1' }));

  it('stamps the Date header with virtual time', async () => {
    await advance('400d');
    const res = await api('GET', '/api/health');
    expect(Date.parse(String(res.headers.date))).toBe(START_MS + 400 * 86_400_000);
  });
});

describe('x-paybox-now on webhook attempts', () => {
  beforeEach(() => start());

  it('is the instant of each attempt, not the instant the clock was advanced to', async () => {
    transport.respondWith(() => ({ status: 500, body: 'down', durationMs: 1, error: null }));
    await stripeEndpoint();
    await stripeCharge();
    await advance('1h');

    const attempts = transport.sent.filter((r) => r.headers['stripe-signature']);
    expect(attempts.length).toBeGreaterThan(2);
    const stamps = attempts.map((r) => nowFromHeaders(r.headers)!);
    // Every retry carries its own due instant, and each agrees with the
    // signature it travels with.
    expect(new Set(stamps).size).toBeGreaterThan(1);
    for (const [i, r] of attempts.entries()) {
      expect(stamps[i]).toBeLessThan(START_MS + 3_600_000);
      expect(stripeT(r)).toBe(Math.floor(stamps[i]! / 1000));
    }
  });

  it('is never stored, so a replayed delivery cannot carry a stale one', async () => {
    await stripeEndpoint();
    await stripeCharge();
    await advance('30s');
    const { items } = (await api('GET', '/api/webhooks/deliveries')).json();
    expect(items.length).toBeGreaterThan(0);
    for (const delivery of items) expect(delivery.headers[PAYBOX_NOW_HEADER]).toBeUndefined();
  });

  it('is sent by a provider that signs the body alone, too', async () => {
    await paystackChargeSucceeds();
    const sent = transport.sent.find((r) => r.headers['x-paystack-signature']);
    expect(sent).toBeTruthy();
    expect(nowFromHeaders(sent!.headers)).toBe(START_MS);
  });
});

describe('signature-skew chaos', () => {
  beforeEach(() => start());

  it('dates a timestamped signature away from the attempt, by the readable or the raw form', async () => {
    const set = await api('POST', '/api/webhooks/chaos', { signatureSkew: '-6m' });
    expect(set.json().signatureSkewMs).toBe(-360_000);

    await stripeEndpoint();
    await stripeCharge();
    await advance('30s');
    const sent = transport.sent.find((r) => r.headers['stripe-signature'])!;
    const now = nowFromHeaders(sent.headers)!;
    expect(stripeT(sent)).toBe(Math.floor((now - 360_000) / 1000));
    // Six minutes stale is outside Stripe's tolerance: a correct verifier
    // using the emulator's now must refuse it.
    expect(
      verifyStripeSignature(sent.body, 'whsec_x', sent.headers['stripe-signature']!, { nowMs: now }),
    ).toBe(false);
  });

  it('stays inside the tolerance at -4m', async () => {
    await api('POST', '/api/webhooks/chaos', { signatureSkewMs: -240_000 });
    await stripeEndpoint();
    await stripeCharge();
    await advance('30s');
    const sent = transport.sent.find((r) => r.headers['stripe-signature'])!;
    expect(
      verifyStripeSignature(sent.body, 'whsec_x', sent.headers['stripe-signature']!, {
        nowMs: nowFromHeaders(sent.headers)!,
      }),
    ).toBe(true);
  });

  it('does not touch a body-only signature', async () => {
    await api('POST', '/api/webhooks/chaos', { signatureSkew: '-6m' });
    await paystackChargeSucceeds();
    const sent = transport.sent.find((r) => r.headers['x-paystack-signature'])!;
    const { items } = (await api('GET', '/api/webhooks/deliveries')).json();
    expect(sent.headers['x-paystack-signature']).toBe(items[0].headers['x-paystack-signature']);
  });

  it('is cleared by null and by a chaos reset, and refuses a malformed duration', async () => {
    await api('POST', '/api/webhooks/chaos', { signatureSkew: '+2m' });
    expect((await api('GET', '/api/webhooks/chaos')).json().signatureSkewMs).toBe(120_000);
    await api('POST', '/api/webhooks/chaos', { signatureSkew: null });
    expect((await api('GET', '/api/webhooks/chaos')).json().signatureSkewMs).toBeNull();
    await api('POST', '/api/webhooks/chaos', { signatureSkew: '2m' });
    await api('DELETE', '/api/webhooks/chaos');
    expect((await api('GET', '/api/webhooks/chaos')).json().signatureSkewMs).toBeUndefined();

    const bad = await api('POST', '/api/webhooks/chaos', { signatureSkew: 'soon' });
    expect(bad.statusCode).toBe(400);
  });
});

describe('the stale-signature hint', () => {
  const refuse = () =>
    transport.respondWith(() => ({ status: 401, body: 'bad sig', durationMs: 1, error: null }));

  it('names the clock when a timestamped signature is refused under a frozen clock', async () => {
    await start();
    refuse();
    await stripeEndpoint();
    await stripeCharge();
    await advance('30s');
    const { items } = (await api('GET', '/api/webhooks/deliveries')).json();
    expect(items[0].errorMessage).toMatch(/^Endpoint responded 401\. Hint: .*frozen/);
    expect(items[0].errorMessage).toContain(PAYBOX_NOW_HEADER);
  });

  it('names the chaos setting when signatures are being skewed on purpose', async () => {
    await start();
    refuse();
    await api('POST', '/api/webhooks/chaos', { signatureSkew: '-6m' });
    await stripeEndpoint();
    await stripeCharge();
    await advance('30s');
    const { items } = (await api('GET', '/api/webhooks/deliveries')).json();
    expect(items[0].errorMessage).toContain('webhook chaos is dating signatures in the past');
  });

  it('stays quiet for a body-only signature, which no clock can make stale', async () => {
    await start();
    refuse();
    await paystackChargeSucceeds();
    const { items } = (await api('GET', '/api/webhooks/deliveries')).json();
    expect(items[0].errorMessage).toBe('Endpoint responded 401.');
  });

  it('stays quiet while virtual time tracks the wall clock', async () => {
    await start({ PAYBOX_FREEZE_CLOCK: '0' });
    refuse();
    await stripeEndpoint();
    await stripeCharge();
    await api('POST', '/api/time', { action: 'advance', value: '30s' });
    const { items } = (await api('GET', '/api/webhooks/deliveries')).json();
    expect(items.length).toBeGreaterThan(0);
    expect(items[0].errorMessage).toBe('Endpoint responded 401.');
  });
});

describe('paybox-emulator/testing', () => {
  let url: string;
  let clock: PayboxClock | undefined;

  beforeEach(async () => {
    await start();
    url = await app.listen({ port: 0, host: '127.0.0.1' });
  });

  afterEach(() => {
    clock?.close();
    clock = undefined;
    vi.useRealTimers();
  });

  it('agrees with the shared header name', () => {
    expect(PAYBOX_NOW_HEADER).toBe(SHARED_NOW_HEADER);
  });

  it('reads the header from Fetch Headers, Node headers and any casing, and rejects junk', () => {
    expect(nowFromHeaders(new Headers({ 'X-Paybox-Now': START }))).toBe(START_MS);
    expect(nowFromHeaders({ 'X-PAYBOX-NOW': START })).toBe(START_MS);
    expect(nowFromHeaders({ 'x-paybox-now': [START, 'ignored'] })).toBe(START_MS);
    expect(nowFromHeaders({ 'x-paybox-now': 'not a date' })).toBeNull();
    expect(nowFromHeaders({})).toBeNull();
    expect(nowFromHeaders(undefined)).toBeNull();
  });

  it('starts at the emulator time and applies its own advance before resolving', async () => {
    clock = await connectClock(url);
    expect(clock.now()).toBe(START_MS);
    const state = await clock.advance('2h');
    expect(state.now).toBe(START_MS + 7_200_000);
    // No waiting for the stream: the response itself moved the clock.
    expect(clock.now()).toBe(START_MS + 7_200_000);
    expect(clock.nowISO()).toBe('2026-01-01T11:00:00.000Z');
  });

  it('follows a change made somewhere else, through the event stream', async () => {
    const seen: number[] = [];
    clock = await connectClock(url, { onChange: (s) => seen.push(s.now) });
    // No wait here: connectClock resolves only once the stream is open.
    await fetch(`${url}/api/time`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'advance', value: '1d' }),
    });
    await vi.waitFor(() => expect(clock!.now()).toBe(START_MS + 86_400_000), { timeout: 3_000 });
    expect(seen).toContain(START_MS + 86_400_000);
  });

  it('moves fake timers, so an app calling Date.now() is on the emulator clock', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    clock = await connectClock(url, { timers: vi });
    expect(Date.now()).toBe(START_MS);
    await clock.advance('10m');
    expect(Date.now()).toBe(START_MS + 600_000);
    expect(new Date().toISOString()).toBe('2026-01-01T09:10:00.000Z');
  });

  it('freezes at an ISO instant, and reports an unparseable one as such', async () => {
    clock = await connectClock(url);
    await clock.freeze('2026-01-02T00:00:00Z');
    expect(clock.nowISO()).toBe('2026-01-02T00:00:00.000Z');
    await expect(clock.freeze('next tuesday')).rejects.toThrow(/unparseable/);
  });

  it('refuses to move time backwards, as the emulator does', async () => {
    clock = await connectClock(url);
    await clock.advance('1h');
    await expect(clock.set(START)).rejects.toThrow(/400/);
    expect(clock.now()).toBe(START_MS + 3_600_000);
    expect((await getTime(url)).now).toBe(START_MS + 3_600_000);
  });
});

describe('start-at presets', () => {
  afterEach(() => {
    delete process.env.PAYBOX_START_AT;
  });

  it('resolve a preset name to its fixed instant, and pass an ISO instant through', async () => {
    const { loadConfig: load } = await import('@paybox/api');
    process.env.PAYBOX_START_AT = 'leap-day';
    expect(load().config.startAt).toBe('2028-02-28T23:59:00.000Z');
    process.env.PAYBOX_START_AT = ' Month-End ';
    expect(load().config.startAt).toBe('2028-01-31T23:59:00.000Z');
    process.env.PAYBOX_START_AT = '2026-05-01T00:00:00Z';
    expect(load().config.startAt).toBe('2026-05-01T00:00:00Z');
  });

  it('leave a numeric startAt from paybox.yml alone instead of crashing on it', async () => {
    const { resolveStartAt } = await import('@paybox/api');
    expect(resolveStartAt(1767225600000)).toBe(1767225600000);
    expect(resolveStartAt(null)).toBeNull();
  });

  it('each sits just before the boundary it names', async () => {
    const { START_AT_PRESETS } = await import('@paybox/api');
    const at = (name: string) => Date.parse(START_AT_PRESETS[name]!.at);
    expect(new Date(at('leap-day') + 60_000).toISOString()).toBe('2028-02-29T00:00:00.000Z');
    expect(new Date(at('month-end') + 60_000).toISOString()).toBe('2028-02-01T00:00:00.000Z');
    expect(new Date(at('year-end') + 60_000).toISOString()).toBe('2029-01-01T00:00:00.000Z');
    const local = (ms: number, timeZone: string) =>
      new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(ms);
    expect(local(at('dst-london'), 'Europe/London')).toBe('00:59');
    expect(local(at('dst-london') + 60_000, 'Europe/London')).toBe('02:00');
    expect(local(at('dst-new-york'), 'America/New_York')).toBe('01:59');
    expect(local(at('dst-new-york') + 60_000, 'America/New_York')).toBe('03:00');
    expect(local(at('lagos-midnight') + 30 * 60_000, 'Africa/Lagos')).toBe('00:00');
  });
});
