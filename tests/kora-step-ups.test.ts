import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp, buildContext, loadConfig, type PayboxContext } from '@paybox/api';
import { RecordingTransport } from '@paybox/webhooks';

/**
 * Kora's card and mobile-money step-ups, driven by Kora's own published test
 * instruments ("Testing your Integration", updated 2026-12-11; the card and
 * mobile-money guides; all read 2026-12-26).
 */
let app: FastifyInstance;
let context: PayboxContext;

const API = '/kora/merchant/api/v1';

beforeEach(async () => {
  process.env.PAYBOX_DATABASE = ':memory:';
  process.env.PAYBOX_FREEZE_CLOCK = '1';
  process.env.PAYBOX_START_AT = '2026-05-01T00:00:00.000Z';
  process.env.PAYBOX_SEED = 'kora-step-ups';
  const { config } = loadConfig();
  context = await buildContext({ config, transport: new RecordingTransport(), logSink: () => {} });
  app = await buildApp(context);
  await app.ready();
});

afterEach(async () => {
  await app.close();
  await context.shutdown();
});

const auth = () => ({ authorization: `Bearer ${context.koraKeys.secretKey}`, 'content-type': 'application/json' });
const post = async (url: string, body: unknown) =>
  (await app.inject({ method: 'POST', url, headers: auth(), payload: body as object })).json();
const get = async (url: string) =>
  (await app.inject({ method: 'GET', url, headers: { authorization: auth().authorization } })).json();

const customer = { name: 'Ada Lovelace', email: 'ada@example.com' };

function charge(number: string, reference: string, extra: Record<string, unknown> = {}) {
  return post(`${API}/charges/card`, {
    reference,
    amount: 200,
    currency: 'NGN',
    customer,
    redirect_url: 'https://shop.example/done',
    card: { number, cvv: '123', expiry_month: '09', expiry_year: '30', ...extra },
  });
}

const authorize = (reference: string, authorization: Record<string, unknown>) =>
  post(`${API}/charges/card/authorize`, { transaction_reference: reference, authorization });

describe('Kora’s published test cards', () => {
  it('charges the no-authentication card in one call', async () => {
    const body = await charge('4084 1278 8317 2787', 'card-noauth-1');
    expect(body.message).toBe('Card charged successfully');
    expect(body.data).toMatchObject({ status: 'success', auth_model: 'NO_AUTH' });
  });

  it('asks for a PIN, or takes it with the charge', async () => {
    const asked = await charge('5188513618552975', 'card-pin-0001');
    expect(asked.data).toMatchObject({
      status: 'processing',
      auth_model: 'PIN',
      authorization: { required_fields: ['pin'] },
    });
    const done = await authorize(asked.data.transaction_reference, { pin: '1234' });
    expect(done.data.status).toBe('success');

    const withPin = await charge('5188513618552975', 'card-pin-0002', { pin: '1234' });
    expect(withPin.data).toMatchObject({ status: 'success', auth_model: 'NO_AUTH' });
  });

  it('takes three tries at a PIN, then fails with Kora’s message', async () => {
    const asked = await charge('5188513618552975', 'card-pin-0003');
    const ref = asked.data.transaction_reference;
    const first = await authorize(ref, { pin: '0000' });
    expect(first.data).toMatchObject({ status: 'processing', auth_model: 'PIN', message: 'Incorrect card PIN', attempts_left: 2 });
    await authorize(ref, { pin: '0000' });
    const last = await authorize(ref, { pin: '0000' });
    expect(last.data).toMatchObject({ status: 'failed', response_message: 'Pin tries exceeded' });
    expect((await get(`${API}/charges/card-pin-0003`)).data.response_message).toBe('Pin tries exceeded');
  });

  it('goes PIN then OTP on the OTP card', async () => {
    const asked = await charge('5442056106072595', 'card-otp-0001');
    const ref = asked.data.transaction_reference;
    expect((await authorize(ref, { pin: '1234' })).data.auth_model).toBe('OTP');
    const wrong = await authorize(ref, { otp: '000000' });
    expect(wrong.data).toMatchObject({ auth_model: 'OTP', message: 'The OTP entered is invalid', attempts_left: 2 });
    expect((await authorize(ref, { otp: '123456' })).data.status).toBe('success');
  });

  it('sends the 3-D Secure card to a page that takes OTP 1234, then to redirect_url', async () => {
    const asked = await charge('4562543755474674', 'card-3ds-0001');
    expect(asked.data.auth_model).toBe('3DS');
    const url = new URL(asked.data.authorization.redirect_url);

    // Not answered through the API.
    const viaApi = await app.inject({
      method: 'POST',
      url: `${API}/charges/card/authorize`,
      headers: auth(),
      payload: { transaction_reference: asked.data.transaction_reference, authorization: { otp: '1234' } },
    });
    expect(viaApi.statusCode).toBe(400);

    expect((await app.inject({ method: 'GET', url: url.pathname })).statusCode).toBe(200);
    const done = await app.inject({
      method: 'POST',
      url: url.pathname,
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      payload: 'otp=1234',
    });
    expect(done.statusCode).toBe(302);
    expect(done.headers.location).toBe('https://shop.example/done?reference=card-3ds-0001');
    expect((await get(`${API}/charges/card-3ds-0001`)).data.status).toBe('success');
  });

  it('goes PIN then the billing address on the AVS card', async () => {
    const asked = await charge('5384063928932071', 'card-avs-0001', { pin: '1234' });
    expect(asked.data.auth_model).toBe('AVS');
    const ref = asked.data.transaction_reference;
    const wrong = await authorize(ref, { avs: { city: 'Ikeja' } });
    expect(wrong.data.attempts_left).toBe(2);
    const done = await authorize(ref, {
      avs: { state: 'Lagos', city: 'Lekki', country: 'Nigeria', address: 'Osapa, Lekki', zip_code: '101010' },
    });
    expect(done.data.status).toBe('success');
  });

  it('goes PIN, phone, then OTP on the Verve card-enroll card', async () => {
    const asked = await charge('5061460410120223210', 'card-enroll-1', { pin: '1234' });
    expect(asked.data.auth_model).toBe('CARD_ENROLL');
    const ref = asked.data.transaction_reference;
    expect((await authorize(ref, { phone: '2348000000000' })).data.auth_model).toBe('OTP');
    expect((await authorize(ref, { otp: '123456' })).data.status).toBe('success');
  });

  it('fails the insufficient-funds card straight away', async () => {
    const body = await charge('5060665060665060 67', 'card-funds-01');
    expect(body.data).toMatchObject({
      status: 'failed',
      response_message: 'Card could not be charged due to insufficient funds',
    });
  });
});

describe('mobile money', () => {
  const momo = (number: string, reference: string, currency: string) =>
    post(`${API}/charges/mobile-money`, { reference, amount: 50, currency, customer, mobile_money: { number } });

  it('goes straight to the STK prompt where Kora’s table has no OTP (KES)', async () => {
    const first = await momo('254700000000', 'momo-kes-0001', 'KES');
    expect(first.data.auth_model).toBe('STK_PROMPT');
    const otp = await app.inject({
      method: 'POST',
      url: `${API}/charges/mobile-money/authorize`,
      headers: auth(),
      payload: { reference: 'momo-kes-0001', token: '123456' },
    });
    expect(otp.statusCode).toBe(400);
    const done = await post(`${API}/charges/mobile-money/sandbox/authorize-stk`, { reference: 'momo-kes-0001', pin: '1234' });
    expect(done.data.status).toBe('success');
  });

  it('declines Kora’s failing number', async () => {
    await momo('254734611986', 'momo-kes-0002', 'KES');
    const done = await post(`${API}/charges/mobile-money/sandbox/authorize-stk`, { reference: 'momo-kes-0002', pin: '1234' });
    expect(done.data.status).toBe('failed');
  });

  it('keeps a wrong OTP at OTP with attempts_left, then fails after three', async () => {
    await momo('233240000000', 'momo-ghs-0001', 'GHS');
    const wrong = await post(`${API}/charges/mobile-money/authorize`, { reference: 'momo-ghs-0001', token: '000000' });
    expect(wrong.data).toMatchObject({ auth_model: 'OTP', message: 'The OTP you provided is invalid', attempts_left: 2 });
    await post(`${API}/charges/mobile-money/authorize`, { reference: 'momo-ghs-0001', token: '000000' });
    const last = await post(`${API}/charges/mobile-money/authorize`, { reference: 'momo-ghs-0001', token: '000000' });
    expect(last.data).toMatchObject({ status: 'failed', response_message: 'Otp attempts exceeded' });
  });

  it('sends a number ending 0004 to a telco page after the OTP (paybox’s trigger)', async () => {
    await momo('0550000004', 'momo-redirect-1', 'GHS');
    const next = await post(`${API}/charges/mobile-money/authorize`, { reference: 'momo-redirect-1', token: '123456' });
    expect(next.data.auth_model).toBe('REDIRECT');
    const page = new URL(next.data.authorization.redirect_url).pathname;
    const approved = await app.inject({
      method: 'POST',
      url: page,
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      payload: 'decision=approve',
    });
    expect(approved.statusCode).toBe(200);
    expect((await get(`${API}/charges/momo-redirect-1`)).data.status).toBe('success');
  });
});
