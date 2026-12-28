import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp, buildContext, loadConfig, type PayboxContext } from '@paybox/api';
import { RecordingTransport } from '@paybox/webhooks';

/**
 * Quid Payments payouts: recipients, quotes, idempotency and the balance.
 *
 * Behaviour transcribed from `docs.quiddpayments.com/payouts/`, the payout
 * section of `/merchant-api.md` and the `Payout`, `PayoutBalance` and
 * `PayoutRecipient` components of the published OpenAPI document (contract
 * `2026-06`), all read 2026-09-15.
 */
let app: FastifyInstance;
let context: PayboxContext;
let transport: RecordingTransport;

const API = '/quiddpay/api/v1';

beforeEach(async () => {
  process.env.PAYBOX_DATABASE = ':memory:';
  process.env.PAYBOX_FREEZE_CLOCK = '1';
  process.env.PAYBOX_START_AT = '2026-06-14T12:00:00.000Z';
  process.env.PAYBOX_SEED = 'quiddpay-payouts';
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

const key = () => context.quiddpayKeys.apiKey;
const auth = () => ({ authorization: `Bearer ${key()}`, 'content-type': 'application/json' });

const post = (url: string, body?: unknown) =>
  app.inject({ method: 'POST', url, headers: auth(), payload: (body ?? {}) as object });

const get = (url: string) =>
  app.inject({ method: 'GET', url, headers: { authorization: `Bearer ${key()}` } });

const del = (url: string) =>
  app.inject({ method: 'DELETE', url, headers: { authorization: `Bearer ${key()}` } });

const patch = (url: string, body: unknown) =>
  app.inject({ method: 'PATCH', url, headers: auth(), payload: body as object });

const advance = (value: string) =>
  app.inject({ method: 'POST', url: '/api/time', payload: { action: 'advance', value } });

async function bankRecipient() {
  const response = await post(`${API}/payouts/recipients`, {
    bank_id: 'gcb-bank',
    account_number: '1234567890',
    account_name: 'Kwame Owusu',
  });
  return { status: response.statusCode, body: response.json() };
}

async function walletRecipient() {
  const response = await post(`${API}/payouts/recipients`, {
    account_type: 'momo',
    network: 'mtn',
    phone: '0241234567',
    account_name: 'Ama Mensah',
  });
  return { status: response.statusCode, body: response.json() };
}

describe('capabilities and balance', () => {
  it('reports the account types and networks the guide names', async () => {
    const body = (await get(`${API}/payouts/capabilities`)).json();

    expect(body.enabled).toBe(true);
    expect(body.account_types).toEqual(['bank', 'momo']);
    expect(body.mobile_money_networks.map((n: { id: string }) => n.id)).toEqual([
      'mtn',
      'telecel',
      'at',
    ]);
    // The worked example from Quid's own payout guide.
    expect(body.banks.map((b: { id: string }) => b.id)).toContain('gcb-bank');
  });

  it('folds the three figures from the ledger', async () => {
    const body = (await get(`${API}/payouts/balance`)).json();

    expect(body.currency).toBe('GHS');
    expect(body.environment).toBe('test');
    expect(body.available_minor).toBe(10_000_000);
    expect(body.held_minor).toBe(0);
    expect(body.eligible_minor).toBe(body.available_minor + body.held_minor);
  });

  it('debits the balance by the amount plus the fee', async () => {
    const { body: recipient } = await walletRecipient();
    await post(`${API}/payouts`, {
      recipient_id: recipient.id,
      amount_minor: 50_000,
      client_reference: 'PO-BAL-1',
    });

    const balance = (await get(`${API}/payouts/balance`)).json();
    // 100 pesewas is paybox's wallet fee, documented as paybox's own.
    expect(balance.available_minor).toBe(10_000_000 - 50_000 - 100);
  });
});

describe('recipients', () => {
  it('creates a bank recipient pending verification', async () => {
    const { status, body } = await bankRecipient();

    expect(status).toBe(201);
    expect(body.account_type).toBe('bank');
    expect(body.bank_id).toBe('gcb-bank');
    expect(body.bank_name).toBe('GCB Bank');
    expect(body.verified).toBe(false);
    expect(body.verification_status).toBe('pending_verification');
    // Quid marks every field required for both account types, so the wallet
    // fields are present and empty rather than absent.
    expect(body.phone).toBe('');
    expect(body.network).toBe('');
  });

  it('returns a wallet number in +233 form whichever form was sent', async () => {
    const { body } = await walletRecipient();

    expect(body.account_type).toBe('momo');
    expect(body.phone).toBe('+233241234567');
    expect(body.network_name).toBe('MTN MoMo');
    expect(body.account_number).toBe('');
  });

  it('refuses to mix bank and wallet fields', async () => {
    const response = await post(`${API}/payouts/recipients`, {
      account_type: 'momo',
      bank_id: 'gcb-bank',
      account_number: '1234567890',
      account_name: 'Kwame Owusu',
    });

    expect(response.statusCode).toBe(400);
  });

  it('is deliberately not idempotent, as the guide states', async () => {
    const first = await bankRecipient();
    const second = await bankRecipient();

    // Quid tells an integration to list recipients after an uncertain
    // response rather than retrying, precisely because of this.
    expect(second.body.id).not.toBe(first.body.id);
    expect((await get(`${API}/payouts/recipients`)).json().total).toBe(2);
  });

  it('answers with the recipient detail Quid publishes', async () => {
    const { status, body: recipient } = await bankRecipient();

    expect(status).toBe(201);
    // `PayoutRecipientDetail`, docs.quiddpayments.com/openapi.json, read 2026-12-04.
    expect(recipient).toMatchObject({
      purpose: 'recipient',
      verification_required: false,
      payout_method_enabled: true,
      category: 'other',
      groups: [],
      recipient_reference: '',
    });
  });

  it('archives on delete, keeping the record, and refuses to pay it again', async () => {
    const { body: recipient } = await bankRecipient();

    expect((await get(`${API}/payouts/recipients/${recipient.id}`)).json().id).toBe(recipient.id);
    expect((await del(`${API}/payouts/recipients/${recipient.id}`)).statusCode).toBe(204);
    // "Repeating the call returns 204."
    expect((await del(`${API}/payouts/recipients/${recipient.id}`)).statusCode).toBe(204);

    // "The record and its payout history stay."
    const archived = await get(`${API}/payouts/recipients/${recipient.id}`);
    expect(archived.statusCode).toBe(200);
    expect(archived.json().status).toBe('inactive');

    const payout = await post(`${API}/payouts`, {
      recipient_id: recipient.id,
      amount_minor: 5_000,
      client_reference: 'PO-ARCHIVED',
    });
    expect(payout.statusCode).toBe(409);
    expect(payout.json().error.code).toBe('RECIPIENT_UNAVAILABLE');
  });

  it('archives with POST for clients that cannot send DELETE', async () => {
    const { body: recipient } = await bankRecipient();

    const first = await post(`${API}/payouts/recipients/${recipient.id}/archive`);
    expect(first.statusCode).toBe(200);
    expect(first.json().status).toBe('inactive');
    // "Repeating the call returns the inactive recipient."
    const again = await post(`${API}/payouts/recipients/${recipient.id}/archive`);
    expect(again.statusCode).toBe(200);
    expect(again.json().id).toBe(recipient.id);
  });

  it('changes only the category, and refuses payment details', async () => {
    const { body: recipient } = await bankRecipient();

    const updated = await patch(`${API}/payouts/recipients/${recipient.id}`, {
      category: 'supplier',
    });
    expect(updated.statusCode).toBe(200);
    expect(updated.json().category).toBe('supplier');

    const details = await patch(`${API}/payouts/recipients/${recipient.id}`, {
      account_number: '9999999999',
    });
    expect(details.statusCode).toBe(400);
  });

  it('organises recipients into groups without touching payment details', async () => {
    const created = await post(`${API}/payouts/recipient-groups`, {
      name: 'Suppliers',
      description: 'Monthly',
    });
    expect(created.statusCode).toBe(201);
    const group = created.json();
    expect(group).toMatchObject({
      name: 'Suppliers',
      description: 'Monthly',
      member_count: 0,
      archived_at: null,
    });

    // "Names are unique among active groups, ignoring case."
    const clash = await post(`${API}/payouts/recipient-groups`, { name: 'suppliers' });
    expect(clash.statusCode).toBe(409);

    const { body: recipient } = await bankRecipient();
    const joined = await patch(`${API}/payouts/recipients/${recipient.id}`, {
      group_ids: [group.id],
    });
    expect(joined.json().groups).toEqual([{ id: group.id, name: 'Suppliers' }]);

    const listed = (await get(`${API}/payouts/recipient-groups`)).json();
    expect(listed.results).toHaveLength(1);
    expect(listed.results[0].member_count).toBe(1);

    const renamed = await patch(`${API}/payouts/recipient-groups/${group.id}`, { name: 'Vendors' });
    expect(renamed.json().name).toBe('Vendors');

    const bogus = await patch(`${API}/payouts/recipients/${recipient.id}`, {
      group_ids: ['not-a-group'],
    });
    expect(bogus.statusCode).toBe(400);

    // "Archived groups leave the list and cannot take new members."
    const archived = await post(`${API}/payouts/recipient-groups/${group.id}/archive`);
    expect(archived.json().archived_at).toBe('2026-06-14T12:00:00.000Z');
    expect((await post(`${API}/payouts/recipient-groups/${group.id}/archive`)).statusCode).toBe(200);
    expect((await get(`${API}/payouts/recipient-groups`)).json().results).toEqual([]);
    expect(
      (await patch(`${API}/payouts/recipient-groups/${group.id}`, { name: 'Again' })).statusCode,
    ).toBe(409);
    const { body: other } = await walletRecipient();
    expect(
      (await patch(`${API}/payouts/recipients/${other.id}`, { group_ids: [group.id] })).statusCode,
    ).toBe(400);
  });

  it('answers a missing record with detail, not a coded envelope', async () => {
    const response = await get(`${API}/payouts/recipients/rcp_nope`);

    // `MerchantErrorCode` has no NOT_FOUND member; Quid's 404s carry `detail`.
    expect(response.statusCode).toBe(404);
    expect(response.json().detail).toContain('rcp_nope');
    expect(response.json().error).toBeUndefined();
  });
});

describe('pricing', () => {
  it('describes the same schedule the quote charges', async () => {
    const pricing = (await get(`${API}/payouts/pricing`)).json();
    expect(pricing).toMatchObject({
      environment: 'test',
      currency: 'GHS',
      fee_bearer: 'business',
      rounding: 'half_up',
    });
    const bank = pricing.prices.find((price: { rail: string }) => price.rail === 'bank');
    const momo = pricing.prices.find((price: { rail: string }) => price.rail === 'momo');
    expect(bank).toMatchObject({ pricing_type: 'flat', fixed_minor: 250, percent_bps: 0, cap_minor: null });
    expect(momo.fixed_minor).toBe(100);

    const { body: recipient } = await bankRecipient();
    const quote = (
      await post(`${API}/payouts/quote`, { recipient_id: recipient.id, amount_minor: 25_000 })
    ).json();
    expect(quote.fee_minor).toBe(bank.fixed_minor);
  });
});

describe('quotes', () => {
  it('previews the fee without reserving anything', async () => {
    const { body: recipient } = await bankRecipient();
    const before = (await get(`${API}/payouts/balance`)).json();

    const quote = (
      await post(`${API}/payouts/quote`, { recipient_id: recipient.id, amount_minor: 25_000 })
    ).json();

    expect(quote.amount_minor).toBe(25_000);
    expect(quote.fee_minor).toBe(250);
    expect(quote.total_debit_minor).toBe(25_250);
    expect(quote.expires_at).toBe('2026-06-14T12:15:00.000Z');

    // A quote is a preview: it reserves no funds and locks no pricing.
    expect((await get(`${API}/payouts/balance`)).json()).toEqual(before);
  });
});

describe('creating a payout', () => {
  it('settles a test payout immediately with a TEST- reference', async () => {
    const { body: recipient } = await bankRecipient();
    const response = await post(`${API}/payouts`, {
      recipient_id: recipient.id,
      amount_minor: 120_000,
      client_reference: 'PO-2026-001',
      notes: 'June settlement',
    });
    const payout = response.json();

    expect(response.statusCode).toBe(201);
    expect(payout.status).toBe('paid');
    expect(payout.status_label).toBe('Paid');
    expect(payout.amount_minor).toBe(120_000);
    expect(payout.fee_minor).toBe(250);
    expect(payout.total_debit_minor).toBe(120_250);
    expect(payout.bank_reference).toMatch(/^TEST-/);
    expect(payout.reconciliation_status).toBe('not_required');
    // Completed test payouts cannot be cancelled, and a key cannot approve.
    expect(payout.can_cancel).toBe(false);
    expect(payout.can_approve).toBe(false);
  });

  it('replays an unchanged client_reference and refuses a changed one', async () => {
    const { body: recipient } = await bankRecipient();
    const payload = {
      recipient_id: recipient.id,
      amount_minor: 30_000,
      client_reference: 'PO-2026-002',
    };

    const first = await post(`${API}/payouts`, payload);
    const replay = await post(`${API}/payouts`, payload);
    const changed = await post(`${API}/payouts`, { ...payload, amount_minor: 40_000 });

    expect(first.statusCode).toBe(201);
    expect(replay.statusCode).toBe(200);
    expect(replay.json().id).toBe(first.json().id);
    expect(changed.statusCode).toBe(409);
    expect(changed.json().error.code).toBe('REFERENCE_CONFLICT');

    // A replay must not send the money twice.
    const balance = (await get(`${API}/payouts/balance`)).json();
    expect(balance.available_minor).toBe(10_000_000 - 30_000 - 250);
  });

  it('creates neither a payout nor a hold when max_fee_minor is exceeded', async () => {
    const { body: recipient } = await bankRecipient();
    const before = (await get(`${API}/payouts/balance`)).json();

    const response = await post(`${API}/payouts`, {
      recipient_id: recipient.id,
      amount_minor: 10_000,
      client_reference: 'PO-2026-003',
      max_fee_minor: 10,
    });

    expect(response.statusCode).toBe(409);
    expect(response.json().error.code).toBe('FEE_LIMIT_EXCEEDED');
    expect((await get(`${API}/payouts/balance`)).json()).toEqual(before);
    expect((await get(`${API}/payouts`)).json().total).toBe(0);
  });

  it('refuses a payout the balance cannot cover', async () => {
    const { body: recipient } = await bankRecipient();
    const response = await post(`${API}/payouts`, {
      recipient_id: recipient.id,
      amount_minor: 99_000_000,
      client_reference: 'PO-2026-004',
    });

    expect(response.statusCode).toBe(409);
    expect(response.json().error.code).toBe('INSUFFICIENT_FUNDS');
  });

  it('validates client_reference against the published pattern', async () => {
    const { body: recipient } = await bankRecipient();
    const response = await post(`${API}/payouts`, {
      recipient_id: recipient.id,
      amount_minor: 1_000,
      client_reference: '-starts-with-a-dash',
    });

    expect(response.statusCode).toBe(400);
    expect(response.json().client_reference).toBeDefined();
  });
});

describe('reading payouts back', () => {
  it('pages and filters by client_reference', async () => {
    const { body: recipient } = await bankRecipient();
    for (const reference of ['PO-A', 'PO-B', 'PO-C']) {
      await post(`${API}/payouts`, {
        recipient_id: recipient.id,
        amount_minor: 1_000,
        client_reference: reference,
      });
    }

    const paged = (await get(`${API}/payouts?page=1&limit=2`)).json();
    expect(paged.payouts).toHaveLength(2);
    expect(paged.total).toBe(3);
    expect(paged.limit).toBe(2);

    const filtered = (await get(`${API}/payouts?reference=PO-B`)).json();
    expect(filtered.total).toBe(1);
    expect(filtered.payouts[0].client_reference).toBe('PO-B');
  });

  it('serves the payment confirmation at its path and the older one', async () => {
    const { body: recipient } = await bankRecipient();
    const payout = (
      await post(`${API}/payouts`, {
        recipient_id: recipient.id,
        amount_minor: 5_000,
        client_reference: 'PO-RECEIPT',
      })
    ).json();

    expect(payout.confirmation_available).toBe(true);
    expect(payout.paid_at).toBe('2026-06-14T12:00:00.000Z');
    expect(payout).toMatchObject({
      returned_at: null,
      returned_principal_minor: 0,
      returned_fee_minor: 0,
      return_status: '',
    });
    // Dropped from Quid's document by 2026-12-04.
    expect(payout.evidence).toBeUndefined();

    const confirmation = await get(`${API}/payouts/${payout.id}/confirmation`);
    expect(confirmation.statusCode).toBe(200);
    expect(confirmation.headers['content-type']).toContain('application/pdf');
    // Real bytes, not JSON: code that writes the file or checks the magic
    // number works here exactly as it would in production.
    expect(confirmation.rawPayload.subarray(0, 5).toString()).toBe('%PDF-');
    const number = confirmation.headers['quid-confirmation-number'];
    expect(number).toBeTruthy();

    // "/receipt is the older path for the same file."
    const receipt = await get(`${API}/payouts/${payout.id}/receipt`);
    expect(receipt.statusCode).toBe(200);
    expect(receipt.headers['quid-confirmation-number']).toBe(number);

    expect(
      (await get(`${API}/payouts/${payout.id}/evidence/ev_${payout.id}`)).statusCode,
    ).toBe(404);
  });

  it('refuses to cancel a payout that has already paid', async () => {
    const { body: recipient } = await bankRecipient();
    const payout = (
      await post(`${API}/payouts`, {
        recipient_id: recipient.id,
        amount_minor: 5_000,
        client_reference: 'PO-CANCEL',
      })
    ).json();

    const response = await post(`${API}/payouts/${payout.id}/cancel`);
    expect(response.statusCode).toBe(409);
    expect(response.json().error.code).toBe('MANUAL_PAYOUT_CONFLICT');
  });
});

describe('payout webhooks', () => {
  it('reports the lifecycle, not just the ending', async () => {
    await app.inject({
      method: 'POST',
      url: '/api/webhooks/endpoints',
      payload: { url: 'https://merchant.example.com/hook', provider: 'quiddpay', eventTypes: [] },
    });

    const { body: recipient } = await bankRecipient();
    await post(`${API}/payouts`, {
      recipient_id: recipient.id,
      amount_minor: 7_500,
      client_reference: 'PO-HOOK',
    });
    await advance('30s');

    const types = transport.sent.map(
      (request) => request.headers['x-payment-platform-event-type'],
    );
    // Unlike checkout, where only final events are sent, a payout reports its
    // whole lifecycle so a merchant can follow it.
    expect(types).toEqual(['payout.requested', 'payout.paid']);

    const paid = JSON.parse(
      transport.sent.find(
        (request) => request.headers['x-payment-platform-event-type'] === 'payout.paid',
      )!.body,
    );
    expect(paid.data.payout).toMatchObject({
      reference: 'PO-HOOK',
      status: 'paid',
      amount_minor: 7_500,
      fee_minor: 250,
      currency: 'GHS',
      reconciliation_status: 'not_required',
    });
    // Quid states payout events carry no session and no client_reference.
    expect(paid.data.session).toBeUndefined();
    expect(paid.data.payout.client_reference).toBeUndefined();
  });
});

/**
 * Returns. Quid's payouts page (read 2026-12-26): "payout.partially_returned
 * identifies a partial return. The payout stays paid until its full principal
 * is returned … payout.returned identifies a full return … A repeated
 * economic reference creates no second credit." The return itself is the
 * rail's, so paybox drives it with an emulator-only route.
 */
describe('payout returns', () => {
  async function paidPayout() {
    await app.inject({
      method: 'POST',
      url: '/api/webhooks/endpoints',
      payload: { url: 'https://merchant.example.com/hook', provider: 'quiddpay', eventTypes: [] },
    });
    const { body: recipient } = await bankRecipient();
    const created = await post(`${API}/payouts`, {
      recipient_id: recipient.id,
      amount_minor: 10_000,
      client_reference: 'PO-RET',
    });
    expect(created.json().status).toBe('paid');
    return created.json().id as string;
  }

  const available = async () => (await get(`${API}/payouts/balance`)).json();
  const events = (type: string) =>
    transport.sent
      .filter((request) => request.headers['x-payment-platform-event-type'] === type)
      .map((request) => JSON.parse(request.body));

  it('returns in part, keeps the payout paid, and completes with payout.returned', async () => {
    const id = await paidPayout();
    const before = await available();

    const part = await post(`/quiddpay/paybox/payouts/${id}/return`, {
      amount_minor: 4_000,
      return_reference: 'RET-1',
    });
    expect(part.statusCode).toBe(200);
    expect(part.json()).toMatchObject({
      status: 'paid',
      returned_at: null,
      returned_principal_minor: 4_000,
      returned_fee_minor: 0,
      return_status: 'partial',
    });

    // The same economic reference credits nothing twice.
    const again = await post(`/quiddpay/paybox/payouts/${id}/return`, {
      amount_minor: 4_000,
      return_reference: 'RET-1',
    });
    expect(again.json().returned_principal_minor).toBe(4_000);

    const full = await post(`/quiddpay/paybox/payouts/${id}/return`, { return_reference: 'RET-2' });
    expect(full.json()).toMatchObject({
      status: 'returned',
      returned_principal_minor: 10_000,
      returned_fee_minor: 250,
      return_status: 'full',
    });
    expect(full.json().returned_at).not.toBeNull();

    // Principal and fee are back, once.
    const after = await available();
    const field = Object.keys(before).find((k) => typeof before[k] === 'number' && /available/.test(k))!;
    expect(after[field] - before[field]).toBe(10_250);

    await advance('30s');
    const [partial] = events('payout.partially_returned');
    expect(partial.data.payout).toMatchObject({
      status: 'paid',
      returned_principal_minor: 4_000,
      return_status: 'partial',
      return_reference: 'RET-1',
      outcome: { type: 'partial_return', returned_principal_minor: 4_000, returned_fee_minor: 0, return_reference: 'RET-1' },
    });
    expect(events('payout.partially_returned')).toHaveLength(1);
    const [returned] = events('payout.returned');
    expect(returned.data.payout).toMatchObject({
      status: 'returned',
      returned_principal_minor: 10_000,
      returned_fee_minor: 250,
      return_status: 'full',
      outcome: { type: 'full_return', returned_principal_minor: 6_000, returned_fee_minor: 250 },
    });
    // The other payout events carry no return fields, as in Quid's example.
    expect(events('payout.paid')[0].data.payout.return_status).toBeUndefined();
  });

  it('refuses more than is outstanding, and a payout that is not paid', async () => {
    const id = await paidPayout();
    const tooMuch = await post(`/quiddpay/paybox/payouts/${id}/return`, { amount_minor: 10_001 });
    expect(tooMuch.statusCode).toBe(400);
    await post(`/quiddpay/paybox/payouts/${id}/return`, {});
    expect((await post(`/quiddpay/paybox/payouts/${id}/return`, {})).statusCode).toBe(409);
  });
});

describe('payout returns: a failed return keeps its reference usable', () => {
  it('lets the same return_reference credit after the engine failed the first try', async () => {
    const { body: recipient } = await bankRecipient();
    const id = (await post(`${API}/payouts`, { recipient_id: recipient.id, amount_minor: 10_000, client_reference: 'PO-RET-2' })).json().id;

    // The return fails inside the engine, after the route's own checks passed.
    const engine = context.engine as unknown as { reverseTransfer: (...args: unknown[]) => Promise<unknown> };
    const real = engine.reverseTransfer.bind(context.engine);
    engine.reverseTransfer = async () => {
      engine.reverseTransfer = real;
      throw new Error('simulated engine failure');
    };
    const failedTry = await post(`/quiddpay/paybox/payouts/${id}/return`, { amount_minor: 2_000, return_reference: 'RET-X' });
    expect(failedTry.statusCode).toBeGreaterThanOrEqual(400);

    const retried = await post(`/quiddpay/paybox/payouts/${id}/return`, { amount_minor: 2_000, return_reference: 'RET-X' });
    expect(retried.json()).toMatchObject({ returned_principal_minor: 2_000, return_status: 'partial' });
  });

  it('credits two identical concurrent returns once', async () => {
    const { body: recipient } = await bankRecipient();
    const id = (await post(`${API}/payouts`, { recipient_id: recipient.id, amount_minor: 10_000, client_reference: 'PO-RET-3' })).json().id;
    const before = await context.engine.getBalance('quiddpay', 'GHS');
    // Hold each return inside the engine long enough for the other request to
    // reach its reference check: the window the lock closes.
    const engine = context.engine as unknown as { reverseTransfer: (...args: unknown[]) => Promise<unknown> };
    const real = engine.reverseTransfer.bind(context.engine);
    engine.reverseTransfer = async (...args: unknown[]) => {
      await new Promise((resolve) => setTimeout(resolve, 25));
      return real(...args);
    };
    const [a, b] = await Promise.all([
      post(`/quiddpay/paybox/payouts/${id}/return`, { amount_minor: 3_000, return_reference: 'RET-RACE' }),
      post(`/quiddpay/paybox/payouts/${id}/return`, { amount_minor: 3_000, return_reference: 'RET-RACE' }),
    ]);
    expect(a.statusCode).toBe(200);
    expect(b.statusCode).toBe(200);
    expect((await context.engine.getBalance('quiddpay', 'GHS')) - before).toBe(3_000);
    expect(b.json().returned_principal_minor).toBe(3_000);
  });

  it('leaves the payout reference alone when the engine refuses the return', async () => {
    const { body: recipient } = await bankRecipient();
    const id = (await post(`${API}/payouts`, { recipient_id: recipient.id, amount_minor: 10_000, client_reference: 'PO-RET-4' })).json().id;
    const engine = context.engine as unknown as { reverseTransfer: (...args: unknown[]) => Promise<unknown> };
    const real = engine.reverseTransfer.bind(context.engine);
    engine.reverseTransfer = async () => {
      engine.reverseTransfer = real;
      throw new Error('simulated engine failure');
    };
    const refused = await post(`/quiddpay/paybox/payouts/${id}/return`, { amount_minor: 2_000, return_reference: 'RET-NEVER' });
    expect(refused.statusCode).toBeGreaterThanOrEqual(400);
    const transfer = (await context.storage.transfers.list({ limit: 100 })).items.find((row) => row.metadata.client_reference === 'PO-RET-4');
    expect(transfer!.metadata.return_reference).toBe('');
  });

  it('never credits a return twice when the reference fails to record (a crash at that point)', async () => {
    const { body: recipient } = await bankRecipient();
    const id = (await post(`${API}/payouts`, { recipient_id: recipient.id, amount_minor: 10_000, client_reference: 'PO-RET-5' })).json().id;
    const before = await context.engine.getBalance('quiddpay', 'GHS');
    // The reference write fails once, wherever it is made from.
    let armed = true;
    const failRef = (state: { put: (...args: unknown[]) => Promise<unknown> }) => {
      const real = state.put.bind(state);
      state.put = async (...args: unknown[]) => {
        if (armed && String(args[1]).startsWith('return-ref:')) {
          armed = false;
          throw new Error('simulated crash before the reference was recorded');
        }
        return real(...args);
      };
    };
    failRef(context.storage.providerState as never);
    const storage = context.storage as unknown as { transaction: (fn: (tx: unknown) => Promise<unknown>) => Promise<unknown> };
    const realTransaction = storage.transaction.bind(context.storage);
    storage.transaction = (fn) =>
      realTransaction(async (tx) => {
        failRef((tx as { providerState: never }).providerState);
        return fn(tx);
      });
    const first = await post(`/quiddpay/paybox/payouts/${id}/return`, { amount_minor: 3_000, return_reference: 'RET-CRASH' });
    storage.transaction = realTransaction;
    expect(first.statusCode).toBeGreaterThanOrEqual(500);
    const retried = await post(`/quiddpay/paybox/payouts/${id}/return`, { amount_minor: 3_000, return_reference: 'RET-CRASH' });
    expect(retried.statusCode).toBe(200);
    const again = await post(`/quiddpay/paybox/payouts/${id}/return`, { amount_minor: 3_000, return_reference: 'RET-CRASH' });
    expect(again.statusCode).toBe(200);
    // One credit of 3,000 in total, however the first attempt ended.
    expect((await context.engine.getBalance('quiddpay', 'GHS')) - before).toBe(3_000);
  });

  it('leaves no return label behind when the return is cut short', async () => {
    const { body: recipient } = await bankRecipient();
    const id = (await post(`${API}/payouts`, { recipient_id: recipient.id, amount_minor: 10_000, client_reference: 'PO-RET-6' })).json().id;
    // The money move fails, and so does anything that would tidy up after it:
    // a crash, as far as the payout is concerned.
    const engine = context.engine as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
    const realReverse = engine.reverseTransfer!.bind(context.engine);
    const realMeta = engine.updateTransferMetadata!.bind(context.engine);
    let metaCalls = 0;
    engine.reverseTransfer = async () => {
      throw new Error('simulated crash during the return');
    };
    engine.updateTransferMetadata = async (...args: unknown[]) => {
      metaCalls += 1;
      if (metaCalls > 1) throw new Error('simulated crash: no tidy-up');
      return realMeta(...args);
    };
    const failed = await post(`/quiddpay/paybox/payouts/${id}/return`, { amount_minor: 2_000, return_reference: 'RET-CUT' });
    engine.reverseTransfer = realReverse;
    engine.updateTransferMetadata = realMeta;
    expect(failed.statusCode).toBeGreaterThanOrEqual(500);
    const transfer = (await context.storage.transfers.list({ limit: 100 })).items.find((row) => row.metadata.client_reference === 'PO-RET-6');
    expect(transfer!.metadata.return_reference).toBe('');
  });
});
