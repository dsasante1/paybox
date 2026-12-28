import type { FastifyInstance } from 'fastify';
import type { Payment, Refund } from '@paybox/shared';
import { REFUND_SETTLE_JOB } from '@paybox/simulator';
import { fail } from './errors.js';
import { everyRow, newestFirst, notFound, readPage } from './http.js';
import { refundId } from './ids.js';
import { refundRecord } from './refunds.js';
import { chargeLock, withLock } from './locks.js';
import { toDecimal, toMinor } from './money.js';
import { ownerKey, ownsPayment, type Actor } from './actor.js';
import type { RouteContext } from './route-context.js';
import { createRefundSchema, listPaymentsQuery, listRefundsQuery } from './schemas.js';
import {
  amountPaidOf,
  corridorOf,
  pagination,
  serializeChargeStatus,
  serializePayment,
  serializePaymentListItem,
  serializeRefund,
} from './serializers.js';
import { bachsState, type StoredRefund } from './state.js';
import { convertMinor } from './rates.js';
import { settlementCurrency } from './treasury.js';
import { paymentStatusOf, toBachsRefundStatus } from './status.js';

const PROVIDER = 'bachs' as const;

/** Refunds settle "asynchronously"; Bachs publishes no sandbox delay, so paybox uses its payments' one second. */
const REFUND_SETTLE_DELAY_MS = 1_000;
/** "If you send the same idempotency_key twice for the same charge, the second request returns the existing refund." */
const REFUND_KEY_WINDOW_MS = 24 * 3_600_000;


export function registerPaymentRoutes(fastify: FastifyInstance, ctx: RouteContext): void {
  const { engine, storage, state, clock, ids } = ctx;

  /** A charge the actor owns: a direct charge is its account's, anything else the platform's. */
  async function loadPayment(actor: Actor, id: string, what = 'Payment'): Promise<Payment> {
    const payment = await storage.payments.byProviderTransactionId(PROVIDER, id);
    if (!payment || payment.provider !== PROVIDER || !ownsPayment(actor, payment)) throw notFound(what);
    return payment;
  }

  /** Every Bachs payment the actor owns, newest first. Small enough locally to filter in memory. */
  async function allPayments(actor: Actor): Promise<Payment[]> {
    const payments = (await everyRow((page) => storage.payments.list({ provider: PROVIDER, ...page }))).filter(
      (payment) => ownsPayment(actor, payment),
    );
    const rows = await Promise.all(
      payments.map(async (payment) => ({
        payment,
        seq:
          (await state.checkouts.byPayment(payment.id))?.paymentSeq ??
          (await state.paymentMeta.get(payment.id))?.seq,
      })),
    );
    return rows
      .sort((a, b) =>
        newestFirst({ seq: a.seq, createdAt: a.payment.createdAt }, { seq: b.seq, createdAt: b.payment.createdAt }),
      )
      .map((row) => row.payment);
  }

  /* -------------------------------- payments -------------------------------- */

  fastify.get('/v1/payments', async (request, reply) => {
    const actor = await ctx.actor(request);
    const query = listPaymentsQuery.parse(request.query);
    // The spec gives this list a default of 50; the pagination guide says 20.
    // The REST shape wins: 50.
    const { limit, offset } = readPage(query, 50);
    let payments = await allPayments(actor);
    if (query.status_filter) {
      payments = payments.filter((payment) => paymentStatusOf(payment) === query.status_filter);
    }
    const page = payments.slice(offset, offset + limit);
    const items = await Promise.all(
      page.map(async (payment) => {
        const context = await ctx.paymentContext(payment);
        return serializePaymentListItem(payment, context);
      }),
    );
    return reply.send({ items, pagination: pagination(payments.length, limit, offset, items.length) });
  });

  fastify.get<{ Params: { payment_id: string } }>('/v1/payments/:payment_id', async (request, reply) => {
    const actor = await ctx.actor(request);
    const payment = await loadPayment(actor, request.params.payment_id);
    return reply.send(serializePayment(payment, await ctx.paymentContext(payment)));
  });

  fastify.get<{ Params: { charge_id: string } }>('/v1/payments/charges/:charge_id', async (request, reply) => {
    const actor = await ctx.actor(request);
    const payment = await loadPayment(actor, request.params.charge_id);
    const context = await ctx.paymentContext(payment);
    const customer = payment.customerId ? await storage.customers.byId(payment.customerId) : null;
    return reply.send(
      serializeChargeStatus(payment, {
        organizationId: actor.id,
        customerId: customer?.providerCustomerId ?? null,
        checkout: context.checkout,
        meta: context.meta,
        history: context.history,
        feePaidBy: context.feePaidBy,
      }),
    );
  });

  /* -------------------------------- refunds -------------------------------- */

  /** Every refund on a charge, however it was made. */
  async function refundsOf(payment: Payment): Promise<Array<{ refund: Refund; stored: StoredRefund }>> {
    const refunds = await storage.refunds.listByPayment(payment.id);
    const rows: Array<{ refund: Refund; stored: StoredRefund }> = [];
    for (const refund of refunds) rows.push({ refund, stored: await refundRecord(state, refund, payment) });
    return rows;
  }

  fastify.post('/v1/refunds', async (request, reply) => {
    const actor = await ctx.actor(request);
    const body = createRefundSchema.parse(request.body);
    // connect/refunds: a refund debits whoever owns the charge, and is made as them.
    const payment = await loadPayment(actor, body.charge_id, 'Charge');

    // One lock per charge across "is there already a refund?" and the create:
    // "A charge carries at most one refund that did not fail".
    // References are unique across the account, charges one refund at a
    // time: both locks, always in this order.
    return withLock(`refund-reference:${ownerKey(actor.account?.id ?? null, body.reference)}`, () => withLock(chargeLock(payment.id), async () => {
      // The body's own idempotency key: "the second request returns the existing refund".
      if (body.idempotency_key) {
        const raw = await storage.providerState.get(PROVIDER, `refund-key:${payment.id}:${body.idempotency_key}`);
        if (raw) {
          const remembered = JSON.parse(raw) as { refundId: string; at: string };
          if (clock.now() - Date.parse(remembered.at) < REFUND_KEY_WINDOW_MS) {
            const stored = await state.refunds.get(remembered.refundId);
            const refund = stored ? await storage.refunds.byId(stored.engineId) : null;
            if (stored && refund) return reply.status(201).send(serializeRefund(refund, stored));
          }
        }
      }

      if (await state.refunds.referenceTaken(body.reference, actor.account?.id ?? null)) {
        throw fail('duplicate_reference', 'CONFLICT', 'Refund reference already exists');
      }
      const existing = await refundsOf(payment);
      if (existing.some(({ refund }) => refund.status !== 'failed')) {
        throw fail('duplicate_reference', 'CONFLICT', 'A refund already exists for this charge');
      }
      // guides/refunds: an NGN bank transfer cannot be refunded.
      const corridor = corridorOf(payment);
      if (corridor === 'NGN_BANK_TRANSFER') {
        throw fail('invalid_request', 'BAD_REQUEST', 'Refunds are not supported for this charge');
      }
      const status = paymentStatusOf(payment);
      if (status === 'underpaid') {
        // Refundable at Bachs, but paybox's engine refunds only money it has
        // collected in full. Recorded in docs/bachs.md.
        throw fail(
          'unsupported_operation',
          'NOT_IMPLEMENTED',
          'Refunding an underpaid charge is not supported by paybox. See docs/bachs.md.',
        );
      }
      // guides/refunds: refundable when "succeeded, accepted, or underpaid".
      if (!['succeeded', 'accepted'].includes(status)) {
        throw fail('invalid_request', 'BAD_REQUEST', `Charge is not refundable in status \`${status}\``);
      }
      if (corridor === 'CRYPTO' && !body.refund_address) {
        throw fail(
          'validation_failed',
          'VALIDATION_ERROR',
          'refund_address: required when refunding a crypto charge.',
        );
      }

      // What was collected, not what was asked: an accepted underpayment
      // holds only what arrived.
      // A lost dispute's amount has gone back to the customer already.
      const refundable = amountPaidOf(payment) - payment.amountRefunded - (await ctx.disputes.lostOn(payment.id));
      const amount = body.amount ? toMinor(body.amount, payment.currency, 'amount') : refundable;
      if (amount > refundable) {
        throw fail(
          'refund_exceeds_amount',
          'BAD_REQUEST',
          `Refund amount \`${toDecimal(amount, payment.currency)}\` exceeds refundable balance`,
        );
      }
      // The money is in a held balance now: NGN for an NGN charge, USD for
      // everything else, which settled into USD when it arrived. Checked and
      // held in one step, with every other balance movement waiting: a refund
      // "reserves" its amount when it is created, so a payout made before it
      // settles cannot spend the same money.
      const held = settlementCurrency(payment.currency);
      const { refund, draft, now } = await ctx.treasury.exclusive(async () => {
        const balance = await ctx.treasury.available(held, actor.pot);
        if (balance < convertMinor(amount, payment.currency, held)) {
          throw fail('balance_insufficient', 'BAD_REQUEST', 'Insufficient balance to refund');
        }

        // The refund, its hold, the Bachs record and its indexes, the
        // idempotency marker and the settlement job commit as one, inside the
        // engine's transaction: a crash cannot leave a refund with no hold (a
        // payout could spend the money), no record, or nothing to settle it.
        // refund.created is published after commit, so it finds the record.
        const now = clock.nowISO();
        const draft: StoredRefund = {
          id: refundId(ids),
          engineId: '',
          seq: await state.nextSeq(),
          chargeId: payment.providerTransactionId,
          reference: body.reference,
          requestedAmount: amount,
          currency: payment.currency,
          feeBearer: body.fee_bearer ?? 'org',
          reason: body.reason ?? null,
          simulatedOutcome: body.simulated_outcome ?? 'success',
          createdAt: now,
        };
        const refund = await engine.createRefund({
          paymentId: payment.id,
          amount,
          reason: draft.reason,
          metadata: { bachs_refund_id: draft.id },
          apply: async (tx, created) => {
            await ctx.treasury.holdForRefund(
              {
                refundId: created.id,
                currency: held,
                amount: convertMinor(amount, payment.currency, held),
                pot: actor.pot,
              },
              tx,
            );
            const inTx = bachsState(tx, () => clock.nowISO());
            const stored = { ...draft, engineId: created.id };
            await inTx.refunds.put(stored);
            await inTx.refunds.indexEngine(created.id, stored.id);
            await inTx.refunds.indexReference(stored.reference, stored.id, actor.account?.id ?? null);
            if (body.idempotency_key) {
              await tx.providerState.put(
                PROVIDER,
                `refund-key:${payment.id}:${body.idempotency_key}`,
                JSON.stringify({ refundId: stored.id, at: now }),
                now,
              );
            }
            await tx.jobs.enqueue({
              id: ids.next('job'),
              kind: REFUND_SETTLE_JOB,
              payload: {
                refundId: created.id,
                outcome: stored.simulatedOutcome === 'failed' ? 'failed' : 'successful',
              },
              status: 'ready',
              runAt: new Date(clock.now() + REFUND_SETTLE_DELAY_MS).toISOString(),
              attempt: 0,
              maxAttempts: 1,
              leaseExpiresAt: null,
              lastError: null,
              groupKey: `refund:${created.id}`,
              createdAt: now,
              updatedAt: now,
            });
          },
        });
        return { refund, draft, now };
      });
      const stored = { ...draft, engineId: refund.id };
      return reply.status(201).send(serializeRefund(refund, stored));
    }));
  });

  /** Every refund on a Bachs charge, with its Bachs record, newest first. */
  async function allRefunds(actor: Actor): Promise<Array<{ refund: Refund; stored: StoredRefund }>> {
    const rows: Array<{ refund: Refund; stored: StoredRefund }> = [];
    for (const payment of await allPayments(actor)) rows.push(...(await refundsOf(payment)));
    return rows.sort((a, b) =>
      newestFirst({ seq: a.stored.seq, createdAt: a.refund.createdAt }, { seq: b.stored.seq, createdAt: b.refund.createdAt }),
    );
  }

  /** listRefunds: `{ total, items }` -- not the `{ items, pagination }` the guide promises. */
  fastify.get('/v1/refunds', async (request, reply) => {
    const actor = await ctx.actor(request);
    const query = listRefundsQuery.parse(request.query);
    const { limit, offset } = readPage(query, 50);
    let rows = await allRefunds(actor);
    if (query.status) rows = rows.filter(({ refund }) => toBachsRefundStatus(refund.status) === query.status);
    const page = rows.slice(offset, offset + limit);
    return reply.send({
      total: rows.length,
      items: page.map(({ refund, stored }) => serializeRefund(refund, stored)),
    });
  });

  fastify.get<{ Params: { refund_id: string } }>('/v1/refunds/:refund_id', async (request, reply) => {
    const actor = await ctx.actor(request);
    const stored = await state.refunds.get(request.params.refund_id);
    const refund = stored?.engineId ? await storage.refunds.byId(stored.engineId) : null;
    const payment = refund ? await storage.payments.byId(refund.paymentId) : null;
    if (!stored || !refund || !payment || !ownsPayment(actor, payment)) throw notFound('Refund');
    return reply.send(serializeRefund(refund, stored));
  });

  /** The refund on a charge: the live one if there is one, else the latest. */
  fastify.get<{ Params: { payment_id: string } }>(
    '/v1/refunds/by-charge/:payment_id',
    async (request, reply) => {
      const actor = await ctx.actor(request);
      const payment = await loadPayment(actor, request.params.payment_id);
      const rows = await refundsOf(payment);
      const chosen =
        rows.find(({ refund }) => refund.status !== 'failed') ??
        rows.sort((a, b) =>
          newestFirst({ seq: a.stored.seq, createdAt: a.refund.createdAt }, { seq: b.stored.seq, createdAt: b.refund.createdAt }),
        )[0];
      if (!chosen) throw notFound('Refund');
      return reply.send(serializeRefund(chosen.refund, chosen.stored));
    },
  );

  /* -------------------------------- balances -------------------------------- */

  /**
   * `AccountBalanceResponse`. Bachs holds USD and NGN only -- a collection in
   * any other currency "is converted when it settles" into USD -- so those are
   * the only balances, both always: the opening float is held in each, and
   * spendable. The sandbox settles at once
   * (connect/testing), so nothing is ever pending. `total_balance_usd` is both,
   * in dollars at the fixed rate, "display only".
   *
   * A read: anything a sweep has not yet moved into USD is projected, never
   * written (treasury.ts).
   */
  fastify.get('/v1/balances', async (request, reply) => {
    // connect/balances: with the header, the account's own balance, "from the
    // moment the account exists, whatever state its capabilities are in".
    const actor = await ctx.actor(request);
    const usd = await ctx.treasury.available('USD', actor.pot);
    const balances = [{ currency: 'USD', available_balance: toDecimal(usd, 'USD'), pending_balance: toDecimal(0, 'USD') }];
    const ngn = await ctx.treasury.available('NGN', actor.pot);
    balances.unshift({ currency: 'NGN', available_balance: toDecimal(ngn, 'NGN'), pending_balance: toDecimal(0, 'NGN') });
    const total = usd + convertMinor(ngn, 'NGN', 'USD');
    return reply.send({
      account_id: actor.id,
      balances,
      total_balance_usd: toDecimal(total, 'USD'),
      pending_settlements_by_day: [],
    });
  });
}
