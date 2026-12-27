import type { Customer, Payment, PayboxEvent, ProviderId } from '@paybox/shared';
import type { Storage } from '@paybox/core';
import type {
  AttemptRecord,
  FormattedWebhook,
  FormatterContext,
  ResponseClassification,
  RetryPolicy,
  SigningContext,
  TransportResult,
  WebhookFormatter,
} from '@paybox/webhooks';
import { createHash } from 'node:crypto';
import { invoiceIdOf } from './billing.js';
import { decimalCurrency } from './rates.js';
import { payoutFacts, payoutIdOf } from './treasury.js';
import { refundRecord } from './refunds.js';
import { toDecimal } from './money.js';
import {
  amountPaidOf,
  metadataOf,
  referenceOf,
  serializeInvoiceData,
  serializeWebhookSubscription,
  settlementOf,
  corridorOf,
  dataTime,
  envelopeTime,
  feeOf,
  paymentMethodDetails,
  serializeWebhookCustomer,
  sessionAmount,
  customerName,
} from './serializers.js';
import { bachsSignatureHeaders } from './signature.js';
import { bachsState, type StoredCheckout, type StoredPaymentMeta } from './state.js';
import { disputeWebhookData } from './disputes.js';
import { paymentPot } from './actor.js';
import { feePaidByOf } from './split.js';
import { isConnectTransfer, transferView } from './transfers.js';
import { disputeIdOf, eventId } from './ids.js';
import {
  bachsDisputeStatus,
  paymentStatusOf,
  subscriptionStatusOf,
  toBachsRefundEventStatus,
  webhookStatus,
} from './status.js';

const PROVIDER = 'bachs' as const;

/**
 * Bachs' published retry ladder: "up to 5 tries: the first one, then retries
 * about 1 minute, 5 minutes, 15 minutes and 1 hour after each failed try"
 * (guides/webhooks/overview, read 2026-10-10).
 */
const LADDER_MS = [60_000, 300_000, 900_000, 3_600_000];
export const BACHS_RETRY: RetryPolicy = {
  enabled: true,
  maxAttempts: 5,
  backoff: (attempt) => LADDER_MS[Math.min(attempt, LADDER_MS.length - 1)]!,
};

/** Bachs' reading of a response (guides/webhooks/overview, "Retries"). */
export function classifyBachsResponse(result: TransportResult): ResponseClassification {
  const status = result.status;
  // Timed out or never connected.
  if (status === null) return 'retry';
  if (status >= 200 && status < 300) return 'delivered';
  // "Returns 408 or 429: Try again"; "a 5xx: Try again".
  if (status === 408 || status === 429 || status >= 500) return 'retry';
  // "Returns any other 4xx ... Stop." and "Returns a redirect (3xx) ... Stop.
  // We do not follow redirects."
  return 'stop';
}

/** One Bachs event as stored: the exact payload, so a resend is byte-identical. */
export interface StoredBachsEvent {
  id: string;
  type: string;
  canonicalEventId: string;
  entityType:
    | 'charge'
    | 'checkout'
    | 'customer'
    | 'refund'
    | 'subscription'
    | 'invoice'
    | 'payment_method'
    | 'payout'
    | 'conversion'
    | 'dispute'
    | 'account'
    | 'transfer'
    | 'app_authorization';
  entityId: string;
  /**
   * Who receives it, when that is not decided by its origin. Only
   * `app.deauthorized` sets it: "Only your app receives it, on the webhook
   * Bachs set up for that business".
   */
  endpointIds?: string[];
  /**
   * The account the event happened on, its origin (guides/webhooks/overview,
   * "Connect events"); absent for the platform's own. It decides who receives
   * it and is the envelope's `organization_id`.
   */
  origin?: string;
  payload: Record<string, unknown>;
  createdAt: string;
  seq: number;
}

/** One delivery attempt, as Bachs lists it (`WebhookEventAttempt`). */
export interface StoredAttempt {
  id: string;
  eventId: string;
  endpointId: string;
  deliveryId: string;
  attemptNo: number;
  status: 'pending' | 'succeeded' | 'failed';
  callbackUrl: string;
  httpStatus: number | null;
  responseSnippet: string | null;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
}

interface EndpointHealth {
  failingSince: string | null;
  warnedAt: string | null;
}

const HOUR = 3_600_000;

/**
 * Bachs' webhook contract.
 *
 * Bodies follow the event pages (docs.bachs.io/guides/webhooks/events/*), which
 * win over the OpenAPI spec for payloads under docs/bachs.md's source rule.
 * Each Bachs event is built **once**, when its canonical event is published,
 * and stored. That is what makes `id` stable across a resend -- Bachs tells
 * subscribers to deduplicate on it -- and what lets the events API return "the
 * exact JSON body sent to your endpoint, byte for byte".
 */
export class BachsWebhookFormatter implements WebhookFormatter {
  readonly provider: ProviderId = PROVIDER;
  readonly resignsPerAttempt = true;
  readonly followsEndpointChanges = true;
  readonly retry = BACHS_RETRY;
  readonly #organizationId: string;
  #seq: number | null = null;

  constructor(options: { organizationId: string }) {
    this.#organizationId = options.organizationId;
  }

  classifyResponse(result: TransportResult): ResponseClassification {
    return classifyBachsResponse(result);
  }

  sign(rawBody: string, secret: string, context: SigningContext): Record<string, string> {
    return bachsSignatureHeaders(rawBody, context.secrets ?? [secret], context.timestamp);
  }

  async format(event: PayboxEvent, context: FormatterContext): Promise<FormattedWebhook[] | null> {
    if (event.provider !== PROVIDER) return null;
    const state = bachsState(context.storage, () => event.createdAt);

    // Already built: a replay of the canonical event re-sends what was sent.
    const known = await context.storage.providerState.get(PROVIDER, `event-canonical:${event.id}`);
    if (known) {
      const ids = (JSON.parse(known) as { ids: string[] }).ids;
      const stored = await Promise.all(ids.map((id) => readEvent(context.storage, id)));
      const out: FormattedWebhook[] = [];
      for (const entry of stored) {
        if (!entry) continue;
        out.push({ eventType: entry.type, body: entry.payload, ...(await this.#recipientsOf(state, context.storage, entry)) });
      }
      return out;
    }

    const drafts = await this.#build(event, context.storage, state);
    if (drafts.length === 0) return null;

    const seq = await this.#reserveSeq(context.storage, drafts.length);
    const built: StoredBachsEvent[] = [];
    for (const [index, draft] of drafts.entries()) {
      const id = eventId(event.id, draft.type);
      const origin = draft.origin === undefined ? await originOf(event, context.storage, state) : draft.origin;
      built.push({
        id,
        type: draft.type,
        canonicalEventId: event.id,
        entityType: draft.entityType,
        entityId: draft.entityId,
        createdAt: event.createdAt,
        seq: seq + index,
        ...(origin ? { origin } : {}),
        ...(draft.endpointIds ? { endpointIds: draft.endpointIds } : {}),
        payload: {
          id,
          type: draft.type,
          created_at: envelopeTime(event.createdAt),
          // "On a connected account's event, organization_id is that
          // account, not the platform", and `account` repeats it: "present
          // only when the origin has a parent".
          organization_id: origin ?? this.#organizationId,
          ...(origin && (await state.accounts.get(origin))?.parent ? { account: origin } : {}),
          data: draft.data,
        },
      });
    }

    for (const entry of built) {
      await context.storage.providerState.put(
        PROVIDER,
        `event:${entry.id}`,
        JSON.stringify(entry),
        event.createdAt,
      );
    }
    await context.storage.providerState.put(
      PROVIDER,
      `event-canonical:${event.id}`,
      JSON.stringify({ ids: built.map((entry) => entry.id) }),
      event.createdAt,
    );
    const out: FormattedWebhook[] = [];
    for (const entry of built) {
      out.push({ eventType: entry.type, body: entry.payload, ...(await this.#recipientsOf(state, context.storage, entry)) });
    }
    return out;
  }

  /**
   * Who receives an event (guides/webhooks/overview): "The origin's own
   * endpoints receive it on `account` or `all`, and the origin's parent
   * receives it on `connect` or `all`. Delivery walks up one level and no
   * further." An endpoint registered with paybox's own control API has no
   * Bachs record and keeps receiving everything, as it always has.
   */
  async #recipientsOf(
    state: ReturnType<typeof bachsState>,
    storage: Storage,
    entry: StoredBachsEvent,
  ): Promise<{ endpointIds: string[] }> {
    if (entry.endpointIds) return { endpointIds: entry.endpointIds };
    return this.#recipients(state, storage, entry.origin);
  }

  async #recipients(
    state: ReturnType<typeof bachsState>,
    storage: Storage,
    origin: string | undefined,
  ): Promise<{ endpointIds: string[] }> {
    // "The origin's parent receives it": only an account this platform owns
    // has the platform as its parent. A business connected to an app is not
    // one, so the platform's connect endpoints never see its events.
    const child = origin !== undefined && (await state.accounts.get(origin))?.parent === this.#organizationId;
    const endpointIds: string[] = [];
    for (const endpoint of await storage.webhooks.listEndpoints()) {
      if (endpoint.provider !== PROVIDER) continue;
      const stored = await state.endpoints.get(endpoint.id);
      if (!stored) {
        endpointIds.push(endpoint.id);
        continue;
      }
      const owner = stored.account ?? null;
      const source = stored.eventSource;
      const own = owner === (origin ?? null) && (source === 'account' || source === 'all');
      const parent = child && owner === null && (source === 'connect' || source === 'all');
      if (own || parent) endpointIds.push(endpoint.id);
    }
    return { endpointIds };
  }

  /**
   * Events are listed newest first in the order they were built. The counter
   * lives in memory so two concurrent publishes cannot draw the same number,
   * and starts from the highest stored one so it survives a restart.
   */
  async #reserveSeq(storage: Storage, count: number): Promise<number> {
    if (this.#seq === null) {
      const rows = await storage.providerState.listByPrefix(PROVIDER, 'event:');
      const highest = rows.reduce((max, row) => Math.max(max, (JSON.parse(row.value) as StoredBachsEvent).seq), 0);
      // Another publish may have initialised it while this one awaited.
      this.#seq ??= highest + 1;
    }
    const seq = this.#seq;
    this.#seq += count;
    return seq;
  }

  async #build(
    event: PayboxEvent,
    storage: Storage,
    state: ReturnType<typeof bachsState>,
  ): Promise<Draft[]> {
    switch (event.resourceType) {
      case 'payment':
        return this.#paymentEvents(event, storage, state);
      case 'refund':
        return this.#refundEvents(event, storage, state);
      case 'customer':
        return this.#customerEvents(event, storage, state);
      case 'checkout':
        return this.#checkoutOnlyEvents(event, storage, state);
      case 'subscription':
        return this.#subscriptionEvents(event, storage, state);
      case 'invoice':
        return this.#invoiceEvents(event, storage, state);
      case 'authorization':
        return this.#paymentMethodEvents(event, storage, state);
      case 'transfer':
        return (await this.#transferCreated(event, storage, state)) ?? this.#payoutEvents(event, storage);
      case 'conversion':
        return this.#conversionEvents(event, state);
      case 'dispute':
        return this.#disputeEvents(event, storage);
      case 'subaccount':
        return accountEvents(event);
      case 'app_authorization':
        return appEvents(event);
      default:
        return [];
    }
  }

  /**
   * `payout.created`, `payout.paid` (with `status: "completed"`, not "paid"),
   * `payout.failed`. There is no `payout.processing`. The event pages give a
   * different view from REST: `withdrawal_id` rather than `id`, and `amount`
   * and `currency` on the *source* side, with the destination in `to_*`. No
   * `failure_reason` -- the event page has none.
   */
  async #payoutEvents(event: PayboxEvent, storage: Storage): Promise<Draft[]> {
    const type =
      event.type === 'transfer.pending'
        ? 'payout.created'
        : event.type === 'transfer.successful'
          ? 'payout.paid'
          : event.type === 'transfer.failed'
            ? 'payout.failed'
            : null;
    if (!type) return [];
    const transfer = await storage.transfers.byId(event.resourceId);
    if (!transfer?.metadata.bachs_payout) return [];
    const facts = payoutFacts(transfer);
    const source = facts.sourceCurrency;
    const destinationCurrency = decimalCurrency(facts.destinationCurrency);
    const id = payoutIdOf(transfer.id);
    return [
      {
        type,
        entityType: 'payout',
        entityId: id,
        data: {
          withdrawal_id: id,
          reference: facts.reference,
          status: type === 'payout.created' ? 'pending' : type === 'payout.paid' ? 'completed' : 'failed',
          amount: toDecimal(facts.totalDebited, source),
          currency: source,
          from_currency: source,
          to_currency: facts.destinationCurrency,
          exchange_rate: facts.rate,
          to_amount: toDecimal(facts.destinationAmount, destinationCurrency),
          withdrawal_fee: toDecimal(facts.fee, source),
          net_from_amount: toDecimal(facts.totalDebited - facts.fee, source),
        },
      },
    ];
  }

  /**
   * `dispute.created` when a dispute opens, and `dispute.updated` "whenever
   * its status actually changes" on the network side (connect/disputes):
   * "Saving or submitting evidence does not send dispute.updated", and
   * neither does a deadline moving. The status is read from the event, not
   * the row, so a dispute already ruled on by the time this runs still
   * reports the status the event recorded.
   */
  async #disputeEvents(event: PayboxEvent, storage: Storage): Promise<Draft[]> {
    if (event.type === 'dispute.submitted') return [];
    const dispute = await storage.disputes.byId(event.resourceId);
    if (!dispute) return [];
    const status = bachsDisputeStatus({
      status: String(event.data.status ?? dispute.status),
      providerStatus: String(event.data.provider_status ?? dispute.providerStatus),
      resolution: (event.data.resolution as string | null | undefined) ?? null,
    });
    let type = 'dispute.created';
    if (event.type !== 'dispute.created') {
      // An event that moved no status (a deadline moved, a warning escalated).
      if (!event.previousStatus) return [];
      // The canonical status a dispute left. `resolved` is terminal, so the
      // status it left is always an open one, whose Bachs name follows from it.
      const previous = event.previousStatus
        ? bachsDisputeStatus({ status: event.previousStatus, providerStatus: '', resolution: null })
        : null;
      if (previous === status) return [];
      type = 'dispute.updated';
    }
    const payment = await storage.payments.byId(dispute.paymentId);
    return [
      {
        type,
        entityType: 'dispute',
        entityId: disputeIdOf(dispute),
        data: disputeWebhookData(dispute, payment, status),
      },
    ];
  }

  /**
   * `transfer.created`, "once at creation for every transfer (manual and
   * settlement `payout`); no later events". Its origin "is the account in
   * both directions". The payload is the event page's: `transfer_id`, not
   * `id`, and no `status` or `transfer_group`. Null for a payout to a bank.
   */
  async #transferCreated(
    event: PayboxEvent,
    storage: Storage,
    state: ReturnType<typeof bachsState>,
  ): Promise<Draft[] | null> {
    const transfer = await storage.transfers.byId(event.resourceId);
    if (!transfer || !isConnectTransfer(transfer)) return null;
    if (event.previousStatus !== null) return [];
    const view = await transferView(transfer, storage, state, this.#organizationId);
    const account = view.source === this.#organizationId ? view.destination : view.source;
    return [
      {
        type: 'transfer.created',
        entityType: 'transfer',
        entityId: view.id,
        origin: account,
        data: {
          transfer_id: view.id,
          source: view.source,
          destination: view.destination,
          amount: view.amount,
          currency: view.currency,
          description: view.description,
          metadata: view.metadata,
          kind: view.kind,
          source_charge_id: view.source_charge_id,
          created_at: envelopeTime(view.created_at),
        },
      },
    ];
  }

  /** `conversion.completed` (and `conversion.failed`, which nothing produces). */
  async #conversionEvents(event: PayboxEvent, state: ReturnType<typeof bachsState>): Promise<Draft[]> {
    if (event.type !== 'conversion.completed' && event.type !== 'conversion.failed') return [];
    const conversion = await state.conversions.get(event.resourceId);
    if (!conversion) return [];
    return [
      {
        type: event.type,
        entityType: 'conversion',
        entityId: conversion.id,
        data: {
          conversion_id: conversion.id,
          quote_id: conversion.quoteId,
          from_currency: conversion.fromCurrency,
          to_currency: conversion.toCurrency,
          from_amount: toDecimal(conversion.fromAmount, conversion.fromCurrency),
          to_amount: toDecimal(conversion.toAmount, conversion.toCurrency),
          exchange_rate: conversion.rate,
          status: conversion.status,
          created_at: dataTime(conversion.createdAt),
        },
      },
    ];
  }

  /**
   * `customer.subscription.*`. Every change the engine reports -- created,
   * a status move, the adapter's own `subscription.updated` -- is one of
   * three Bachs events: "Every state change emits a webhook".
   */
  async #subscriptionEvents(
    event: PayboxEvent,
    storage: Storage,
    state: ReturnType<typeof bachsState>,
  ): Promise<Draft[]> {
    const type =
      event.type === 'subscription.created'
        ? 'customer.subscription.created'
        : event.type === 'subscription.cancelled' || event.type === 'subscription.completed'
          ? 'customer.subscription.deleted'
          : ['subscription.updated', 'subscription.active', 'subscription.attention', 'subscription.non_renewing', 'subscription.trialing'].includes(event.type)
            ? 'customer.subscription.updated'
            : null;
    if (!type) return [];
    const core = await storage.subscriptions.byId(event.resourceId);
    if (!core) return [];
    const stored = await state.subscriptions.get(core.providerSubscriptionCode);
    const customer = await storage.customers.byId(core.customerId);
    if (!stored || !customer) return [];
    const productRecord = await state.products.get(stored.productId);
    const data = serializeWebhookSubscription({
      core,
      stored,
      status: subscriptionStatusOf(core, stored, Date.parse(event.createdAt)),
      customer,
      customerRecord: await state.customers.get(customer.providerCustomerId),
      product: productRecord ? await storage.products.byId(productRecord.engineId) : null,
      productRecord,
    });
    return [{ type, entityType: 'subscription', entityId: stored.id, data }];
  }

  /** `invoice.created`, `invoice.paid`, `invoice.payment_failed`. */
  async #invoiceEvents(
    event: PayboxEvent,
    storage: Storage,
    state: ReturnType<typeof bachsState>,
  ): Promise<Draft[]> {
    const type =
      event.type === 'invoice.created'
        ? 'invoice.created'
        : event.type === 'invoice.success'
          ? 'invoice.paid'
          : event.type === 'invoice.payment_failed'
            ? 'invoice.payment_failed'
            : null;
    if (!type) return [];
    const invoice = await storage.invoices.byId(event.resourceId);
    if (!invoice) return [];
    const core = invoice.subscriptionId ? await storage.subscriptions.byId(invoice.subscriptionId) : null;
    const customer = await storage.customers.byId(invoice.customerId);
    if (!customer) return [];
    const payment = invoice.paymentId ? await storage.payments.byId(invoice.paymentId) : null;
    const data = serializeInvoiceData({
      invoice,
      record: await state.invoices.get(invoice.id),
      items: await storage.invoiceItems.listByInvoice(invoice.id),
      bachsId: invoiceIdOf(invoice.id),
      subscriptionId: core?.providerSubscriptionCode ?? null,
      customer: {
        customer_id: customer.providerCustomerId,
        email: customer.email,
        name: customerName(customer, await state.customers.get(customer.providerCustomerId)),
      },
      charge: payment ? await this.#chargeObject(payment, customer.providerCustomerId, {}, state, storage) : null,
      metadata: {},
    });
    return [{ type, entityType: 'invoice', entityId: invoiceIdOf(invoice.id), data }];
  }

  /**
   * `payment_method.saved`, from the saved-card guide's example: the only
   * published shape, as the event has no reference page.
   */
  async #paymentMethodEvents(
    event: PayboxEvent,
    storage: Storage,
    state: ReturnType<typeof bachsState>,
  ): Promise<Draft[]> {
    if (event.type !== 'authorization.created') return [];
    const authorization = await storage.authorizations.byId(event.resourceId);
    if (!authorization?.customerId) return [];
    const method = await state.paymentMethods.get(authorization.providerAuthorizationCode);
    const customer = await storage.customers.byId(authorization.customerId);
    if (!method || !customer) return [];
    const isDefault = (await state.paymentMethods.defaultFor(customer.id))?.id === method.id;
    return [
      {
        type: 'payment_method.saved',
        entityType: 'payment_method',
        entityId: method.id,
        data: {
          payment_method_id: method.id,
          customer: {
            customer_id: customer.providerCustomerId,
            email: customer.email,
            name: customerName(customer, await state.customers.get(customer.providerCustomerId)),
          },
          type: 'card',
          card_brand: authorization.brand,
          card_last4: authorization.last4,
          card_exp_month: Number(authorization.expMonth),
          card_exp_year: Number(authorization.expYear),
          currency: method.currency,
          is_default: isDefault,
          created_at: dataTime(authorization.createdAt),
        },
      },
    ];
  }

  /** The charge object `checkout.completed` carries, reused where Bachs publishes no other. */
  async #chargeObject(
    payment: Payment,
    customerId: string | null,
    metadata: Record<string, unknown>,
    state: ReturnType<typeof bachsState>,
    storage: Storage,
  ) {
    const fee = feeOf(payment) ?? 0;
    const settlement = settlementOf(payment, await feePaidByOf(storage, payment));
    // A direct charge belongs to its account.
    const pot = paymentPot(payment);
    const owner = pot ? (await state.accounts.all()).find((account) => account.engineId === pot)?.id : undefined;
    return {
      id: payment.providerTransactionId,
      organization_id: owner ?? this.#organizationId,
      customer_id: customerId,
      amount: toDecimal(payment.amount, payment.currency),
      currency: payment.currency,
      settlement_currency: settlement.currency,
      settlement_amount: toDecimal(settlement.amount, settlement.currency),
      status: paymentStatusOf(payment),
      metadata,
      created_at: dataTime(payment.createdAt),
      updated_at: dataTime(payment.updatedAt),
    };
  }

  async #paymentEvents(
    event: PayboxEvent,
    storage: Storage,
    state: ReturnType<typeof bachsState>,
  ): Promise<Draft[]> {
    const payment = await storage.payments.byId(event.resourceId);
    if (!payment) return [];
    const checkout = await state.checkouts.byPayment(payment.id);
    const meta = await state.paymentMeta.get(payment.id);
    const customer = payment.customerId ? await storage.customers.byId(payment.customerId) : null;
    const status = paymentStatusOf(payment);
    const priorFailure = await hadFailureBefore(storage, payment.id, event.sequence);

    switch (event.type) {
      case 'payment.successful': {
        const collection = this.#collectionSucceeded(payment, checkout, meta, customer, state, storage);
        const completed = checkout
          ? this.#checkoutCompleted(checkout, payment, customer, state, storage)
          : null;
        return [await collection, ...(completed ? [await completed] : [])];
      }
      case 'payment.failed':
        // "Bachs sends this event once per payment, for the first failure."
        if (priorFailure) return [];
        return [await this.#collectionFailed(payment, checkout, meta, customer, state, 'FAILED')];
      case 'payment.expired': {
        const drafts: Draft[] = [];
        // EXPIRED: "nobody paid before the charge closed" -- unless a failure
        // already reported this charge, which is the one collection.failed
        // it gets.
        if (!priorFailure && event.previousStatus !== 'failed') {
          drafts.push(await this.#collectionFailed(payment, checkout, meta, customer, state, 'EXPIRED'));
        }
        if (checkout) drafts.push(await this.#checkoutExpired(checkout, customer, state));
        return drafts;
      }
      case 'payment.processing':
        // Crypto only: "A bank transfer that arrives short does not send this
        // event: the checkout does not complete" (collection-underpaid).
        if (status === 'underpaid' && corridorOf(payment) === 'CRYPTO') {
          return [this.#collectionUnderpaid(payment, checkout, meta)];
        }
        return [];
      default:
        return [];
    }
  }

  async #collectionSucceeded(
    payment: Payment,
    checkout: StoredCheckout | null,
    meta: StoredPaymentMeta | null,
    customer: Customer | null,
    state: ReturnType<typeof bachsState>,
    storage: Storage,
  ): Promise<Draft> {
    const c = payment.currency;
    const status = paymentStatusOf(payment);
    const fee = feeOf(payment) ?? 0;
    const paid = amountPaidOf(payment);
    const overpaid = status === 'overpaid';
    const settlement = settlementOf(payment, await feePaidByOf(storage, payment));
    return {
      type: 'collection.succeeded',
      entityType: 'charge',
      entityId: payment.providerTransactionId,
      data: {
        charge_id: payment.providerTransactionId,
        checkout_id: checkout?.id ?? null,
        reference: referenceOf({ checkout, meta }),
        status: webhookStatus(status),
        amount: toDecimal(payment.amount, c),
        currency: c,
        settlement_amount: toDecimal(settlement.amount, settlement.currency),
        settlement_currency: settlement.currency,
        processing_fee: toDecimal(fee, c),
        processing_fee_currency: c,
        // "Who bears the fee": the customer, when the owner passed it on.
        fee_bearer: typeof payment.paymentMethodDetails.customer_fee === 'number' ? 'customer' : 'merchant',
        product_cart: cartOf(checkout),
        customer: await webhookCustomerRef(customer, checkout, state),
        payment_method_details: paymentMethodDetails(payment),
        metadata: metadataOf({ checkout, meta }),
        ...(overpaid
          ? {
              expected_amount: toDecimal(payment.amount, c),
              received_amount: toDecimal(paid, c),
              overpaid_amount: toDecimal(paid - payment.amount, c),
            }
          : {}),
      },
    };
  }

  async #collectionFailed(
    payment: Payment,
    checkout: StoredCheckout | null,
    meta: StoredPaymentMeta | null,
    customer: Customer | null,
    state: ReturnType<typeof bachsState>,
    status: 'FAILED' | 'EXPIRED',
  ): Promise<Draft> {
    const c = payment.currency;
    const fee = feeOf(payment) ?? 0;
    return {
      type: 'collection.failed',
      entityType: 'charge',
      entityId: payment.providerTransactionId,
      data: {
        charge_id: payment.providerTransactionId,
        checkout_id: checkout?.id ?? null,
        reference: referenceOf({ checkout, meta }),
        status,
        amount: toDecimal(payment.amount, c),
        currency: c,
        settlement_amount: toDecimal(settlementOf(payment).amount, settlementOf(payment).currency),
        settlement_currency: settlementOf(payment).currency,
        processing_fee: null,
        processing_fee_currency: null,
        fee_bearer: 'merchant',
        product_cart: cartOf(checkout),
        customer: await webhookCustomerRef(customer, checkout, state),
        payment_method_details: null,
        reason:
          status === 'EXPIRED'
            ? amountPaidOf(payment) > 0
              ? 'Payment window expired before the full amount was received'
              : 'Payment window expired before payment was received'
            : (payment.failureMessage ?? 'Payment authorization failed'),
        metadata: metadataOf({ checkout, meta }),
      },
    };
  }

  #collectionUnderpaid(payment: Payment, checkout: StoredCheckout | null, meta: StoredPaymentMeta | null): Draft {
    const c = payment.currency;
    const paid = amountPaidOf(payment);
    return {
      type: 'collection.underpaid',
      entityType: 'charge',
      entityId: payment.providerTransactionId,
      data: {
        charge_id: payment.providerTransactionId,
        reference: referenceOf({ checkout, meta }),
        checkout_id: checkout?.id ?? null,
        amount_paid: toDecimal(paid, c),
        amount_expected: toDecimal(payment.amount, c),
        amount_remaining: toDecimal(Math.max(0, payment.amount - paid), c),
        currency: c,
        status: 'UNDERPAID',
        metadata: metadataOf({ checkout, meta }),
      },
    };
  }

  async #checkoutCompleted(
    checkout: StoredCheckout,
    payment: Payment | null,
    customer: Customer | null,
    state: ReturnType<typeof bachsState>,
    storage: Storage,
  ): Promise<Draft> {
    const completedAt = payment?.paidAt ?? checkout.completedAt ?? checkout.updatedAt;
    const fulfilment = await state.fulfilments.get(checkout.id);
    return {
      type: 'checkout.completed',
      entityType: 'checkout',
      entityId: checkout.id,
      data: {
        checkout_id: checkout.id,
        status: 'completed',
        mode: checkout.mode ?? 'payment',
        payment_status: payment ? 'paid' : 'no_payment_required',
        // "`"0"` for a free checkout."
        amount: payment ? sessionAmount(checkout, payment) : '0',
        currency: checkout.currency,
        reference: checkout.reference,
        customer: await webhookCustomer(customer, state),
        customer_details: checkout.customerDetails,
        charge: payment ? await this.#chargeObject(payment, customer?.providerCustomerId ?? null, checkout.metadata, state, storage) : null,
        // "`{ subscription_id }` for a subscription-mode checkout."
        subscription: fulfilment?.subscriptionId ? { subscription_id: fulfilment.subscriptionId } : null,
        success_url: checkout.successUrl,
        cancel_url: checkout.cancelUrl,
        metadata: checkout.metadata,
        completed_at: envelopeTime(completedAt),
        expires_at: envelopeTime(checkout.expiresAt),
        created_at: envelopeTime(checkout.createdAt),
      },
    };
  }

  async #checkoutExpired(
    checkout: StoredCheckout,
    customer: Customer | null,
    state: ReturnType<typeof bachsState>,
  ): Promise<Draft> {
    return {
      type: 'checkout.expired',
      entityType: 'checkout',
      entityId: checkout.id,
      data: {
        checkout_id: checkout.id,
        status: 'expired',
        mode: checkout.mode ?? 'payment',
        payment_status: null,
        amount: toDecimal(checkout.amount ?? 0, checkout.currency),
        currency: checkout.currency,
        reference: checkout.reference,
        customer: await webhookCustomer(customer, state),
        // "An expired checkout has no charge" -- even one that was attempted.
        charge: null,
        subscription: null,
        success_url: checkout.successUrl,
        cancel_url: checkout.cancelUrl,
        metadata: checkout.metadata,
        completed_at: null,
        expires_at: envelopeTime(checkout.expiresAt),
        created_at: envelopeTime(checkout.createdAt),
      },
    };
  }

  /** `checkout.completed` / `checkout.expired` for a session with no payment behind it. */
  async #checkoutOnlyEvents(
    event: PayboxEvent,
    storage: Storage,
    state: ReturnType<typeof bachsState>,
  ): Promise<Draft[]> {
    const checkout = await state.checkouts.get(event.resourceId);
    if (!checkout) return [];
    const customer = checkout.customerId ? await storage.customers.byId(checkout.customerId) : null;
    if (event.type === 'checkout.completed') {
      return [await this.#checkoutCompleted(checkout, null, customer, state, storage)];
    }
    if (event.type === 'checkout.expired') {
      return [await this.#checkoutExpired(checkout, customer, state)];
    }
    return [];
  }

  async #refundEvents(
    event: PayboxEvent,
    storage: Storage,
    state: ReturnType<typeof bachsState>,
  ): Promise<Draft[]> {
    const type =
      event.type === 'refund.created'
        ? 'refund.created'
        : event.type === 'refund.successful'
          ? 'refund.paid'
          : event.type === 'refund.failed'
            ? 'refund.failed'
            : null;
    if (!type) return [];
    const refund = await storage.refunds.byId(event.resourceId);
    if (!refund) return [];
    const payment = await storage.payments.byId(refund.paymentId);
    if (!payment) return [];
    const stored = await refundRecord(state, refund, payment);
    const c = stored.currency;
    return [
      {
        type,
        entityType: 'refund',
        entityId: stored.id,
        data: {
          refund_id: stored.id,
          charge_id: stored.chargeId,
          reference: stored.reference,
          status: toBachsRefundEventStatus(refund.status),
          requested_amount: toDecimal(stored.requestedAmount, c),
          refunded_amount: toDecimal(refund.status === 'successful' ? refund.amount : 0, c),
          refund_fee_amount: toDecimal(0, c),
          // The event pages' vocabulary: `customer` or `merchant`, where the
          // REST object says `org`.
          fee_bearer: stored.feeBearer === 'org' ? 'merchant' : 'customer',
          reason: stored.reason,
        },
      },
    ];
  }

  async #customerEvents(
    event: PayboxEvent,
    storage: Storage,
    state: ReturnType<typeof bachsState>,
  ): Promise<Draft[]> {
    if (event.type !== 'customer.created' && event.type !== 'customer.updated') return [];
    const customer = await storage.customers.byId(event.resourceId);
    if (!customer) return [];
    const stored = await state.customers.get(customer.providerCustomerId);
    return [
      {
        type: event.type,
        entityType: 'customer',
        entityId: customer.providerCustomerId,
        data: serializeWebhookCustomer(customer, stored),
      },
    ];
  }

  /* ------------------------------ attempt log ------------------------------ */

  async afterAttempt(attempt: AttemptRecord, context: FormatterContext): Promise<void> {
    const { delivery } = attempt;
    if (delivery.provider !== PROVIDER) return;
    const storage = context.storage;
    const evtId = (JSON.parse(delivery.payload) as { id?: string }).id ?? '';
    const ok = attempt.classification === 'delivered';

    // Deterministic per delivery and attempt, so a resend can hand back the
    // attempt id before the attempt runs and this finds the same record.
    const id = attemptId(delivery.id, attempt.attemptNo);
    const existing = await storage.providerState.get(PROVIDER, `attempt:${id}`);
    const prior = existing ? (JSON.parse(existing) as StoredAttempt) : null;
    const record: StoredAttempt = {
      id,
      eventId: evtId,
      endpointId: delivery.endpointId,
      deliveryId: delivery.id,
      attemptNo: prior?.attemptNo ?? (await countAttempts(storage, evtId, delivery.endpointId)) + 1,
      status: ok ? 'succeeded' : 'failed',
      callbackUrl: attempt.url,
      httpStatus: attempt.result.status,
      responseSnippet: attempt.result.body === null ? null : attempt.result.body.slice(0, 500),
      lastError: ok
        ? null
        : (attempt.result.error ??
          (attempt.result.status !== null ? `Endpoint returned HTTP ${attempt.result.status}` : null)),
      createdAt: prior?.createdAt ?? attempt.at,
      updatedAt: attempt.at,
    };
    await storage.providerState.put(PROVIDER, `attempt:${id}`, JSON.stringify(record), attempt.at);
    await this.#trackHealth(storage, delivery.endpointId, ok, attempt.at);
  }

  /**
   * "When an endpoint keeps failing" (guides/webhooks/overview): after 24
   * hours of unbroken failure Bachs warns the owner; after 72 hours, and at
   * least 48 hours after that warning, it turns the endpoint off with
   * `disabled_reason: consecutive_failures`. One success resets the count,
   * every failed try counts, and the check happens only when a delivery fails.
   * paybox sends no email, so the warning is recorded rather than sent.
   */
  async #trackHealth(storage: Storage, endpointId: string, ok: boolean, at: string): Promise<void> {
    const key = `endpoint-health:${endpointId}`;
    if (ok) {
      await storage.providerState.delete(PROVIDER, key);
      return;
    }
    const raw = await storage.providerState.get(PROVIDER, key);
    const health: EndpointHealth = raw
      ? (JSON.parse(raw) as EndpointHealth)
      : { failingSince: at, warnedAt: null };
    const now = Date.parse(at);
    const since = Date.parse(health.failingSince ?? at);
    if (!health.warnedAt && now - since >= 24 * HOUR) health.warnedAt = at;
    const warned = health.warnedAt ? Date.parse(health.warnedAt) : null;
    if (now - since >= 72 * HOUR && warned !== null && now - warned >= 48 * HOUR) {
      const endpoint = await storage.webhooks.endpointById(endpointId);
      if (endpoint?.enabled) {
        await storage.webhooks.updateEndpoint(endpointId, { enabled: false, updatedAt: at });
        const state = bachsState(storage, () => at);
        const stored = await state.endpoints.get(endpointId);
        await state.endpoints.put({
          ...(stored ?? {}),
          id: endpointId,
          name: stored?.name ?? endpoint.description,
          eventSource: stored?.eventSource ?? 'all',
          disabledAt: at,
          disabledReason: 'consecutive_failures',
        });
      }
      await storage.providerState.delete(PROVIDER, key);
      return;
    }
    await storage.providerState.put(PROVIDER, key, JSON.stringify(health), at);
  }
}

/**
 * `app.deauthorized` (guides/webhooks/events/app-deauthorized, read
 * 2026-12-04): to the connection's own endpoint only, and to nobody when the
 * app has no webhook. routes-apps.ts records the event.
 */
function appEvents(event: PayboxEvent): Draft[] {
  if (event.type !== 'app.deauthorized') return [];
  const data = event.data as {
    connection: string;
    account: string;
    app: string;
    reason: string;
    endpoint: string | null;
  };
  return [
    {
      type: 'app.deauthorized',
      entityType: 'app_authorization',
      entityId: data.connection,
      origin: data.account,
      endpointIds: data.endpoint ? [data.endpoint] : [],
      data: {
        object: 'app_authorization',
        id: data.connection,
        account_id: data.account,
        app_id: data.app,
        reason: data.reason,
      },
    },
  ];
}

interface Draft {
  type: string;
  entityType: StoredBachsEvent['entityType'];
  entityId: string;
  data: Record<string, unknown>;
  /** Overrides the canonical event's origin; null for the platform. */
  origin?: string | null;
  /** Overrides who receives it (StoredBachsEvent.endpointIds). */
  endpointIds?: string[];
}

/**
 * `account.updated` (`{account, outstanding}`) and `capability.updated`
 * (`{account, capability, status, requested}`), from the connect event pages.
 * Their data is fixed when the change is recorded, so a later change cannot
 * rewrite what an earlier event said.
 */
function accountEvents(event: PayboxEvent): Draft[] {
  if (event.type !== 'account.updated' && event.type !== 'capability.updated') return [];
  const account = String(event.data.account ?? '');
  const data =
    event.type === 'account.updated'
      ? { account, outstanding: event.data.outstanding ?? [] }
      : { account, capability: event.data.capability, status: event.data.status, requested: event.data.requested };
  return [{ type: event.type, entityType: 'account', entityId: account, data }];
}

/**
 * The account a canonical event happened on: whoever owns the resource. A
 * direct charge, its refunds and disputes are the account's; a customer and
 * everything billed to them are their owner's; a payout leaves its owner's
 * balance. Undefined for the platform.
 */
async function originOf(
  event: PayboxEvent,
  storage: Storage,
  state: ReturnType<typeof bachsState>,
): Promise<string | undefined> {
  const accountOfPot = async (pot: string | null | undefined) => {
    if (!pot) return undefined;
    return (await state.accounts.all()).find((account) => account.engineId === pot)?.id;
  };
  const ofPayment = async (paymentId: string | null | undefined) => {
    const payment = paymentId ? await storage.payments.byId(paymentId) : null;
    return payment ? accountOfPot(paymentPot(payment)) : undefined;
  };
  const ofCustomer = async (customerId: string | null | undefined) => {
    const customer = customerId ? await storage.customers.byId(customerId) : null;
    return accountOfPot(customer?.subaccountId);
  };
  switch (event.resourceType) {
    case 'payment':
      return ofPayment(event.resourceId);
    case 'refund':
      return ofPayment((await storage.refunds.byId(event.resourceId))?.paymentId);
    case 'dispute':
      return ofPayment((await storage.disputes.byId(event.resourceId))?.paymentId);
    case 'customer':
      return ofCustomer(event.resourceId);
    case 'subscription':
      return ofCustomer((await storage.subscriptions.byId(event.resourceId))?.customerId);
    case 'invoice':
      return ofCustomer((await storage.invoices.byId(event.resourceId))?.customerId);
    case 'authorization':
      return ofCustomer((await storage.authorizations.byId(event.resourceId))?.customerId);
    case 'transfer':
      return accountOfPot((await storage.transfers.byId(event.resourceId))?.sourceSubaccountId);
    case 'subaccount':
      return accountOfPot(event.resourceId);
    case 'checkout':
      return (await state.checkouts.get(event.resourceId))?.account;
    case 'conversion':
      return (await state.conversions.get(event.resourceId))?.account;
    default:
      return undefined;
  }
}

/** `wha_` and 32 hex, stable for a delivery's nth attempt. */
export function attemptId(deliveryId: string, attemptNo: number): string {
  return `wha_${createHash('sha256').update(`${deliveryId}:${attemptNo}`).digest('hex').slice(0, 32)}`;
}

export async function readEvent(storage: Storage, id: string): Promise<StoredBachsEvent | null> {
  const raw = await storage.providerState.get(PROVIDER, `event:${id}`);
  return raw ? (JSON.parse(raw) as StoredBachsEvent) : null;
}

export async function listAttempts(storage: Storage): Promise<StoredAttempt[]> {
  const rows = await storage.providerState.listByPrefix(PROVIDER, 'attempt:');
  return rows.map((row) => JSON.parse(row.value) as StoredAttempt);
}

async function countAttempts(storage: Storage, evtId: string, endpointId: string): Promise<number> {
  const all = await listAttempts(storage);
  return all.filter((entry) => entry.eventId === evtId && entry.endpointId === endpointId).length;
}

/** Whether this payment failed at any point before the event at `sequence`. */
async function hadFailureBefore(storage: Storage, paymentId: string, sequence: number): Promise<boolean> {
  const history = await storage.events.listByResource(paymentId);
  return history.some((entry) => entry.sequence < sequence && entry.currentStatus === 'failed');
}

/** The request's cart, as `collection.*` webhooks echo it; null for a raw-amount checkout. */
function cartOf(checkout: StoredCheckout | null) {
  if (!checkout || checkout.source !== 'cart') return null;
  return checkout.lines.map((line) => ({
    product_id: line.productId,
    quantity: line.quantity,
    ...(line.priceType === 'custom' ? { amount: toDecimal(line.unitAmount, line.currency) } : {}),
  }));
}

/** `{ id, email, name }` on `collection.*`: `id` is always present, null for a guest. */
async function webhookCustomerRef(
  customer: Customer | null,
  checkout: StoredCheckout | null,
  state: ReturnType<typeof bachsState>,
) {
  if (customer) {
    const stored = await state.customers.get(customer.providerCustomerId);
    return {
      id: customer.providerCustomerId,
      email: customer.email,
      name: customerName(customer, stored),
    };
  }
  return {
    id: null,
    email: checkout?.customerDetails?.email ?? null,
    name: checkout?.customerDetails?.name ?? null,
  };
}

/** The full customer object on `checkout.*`, or null when no record backs the checkout. */
async function webhookCustomer(customer: Customer | null, state: ReturnType<typeof bachsState>) {
  if (!customer) return null;
  return serializeWebhookCustomer(customer, await state.customers.get(customer.providerCustomerId));
}
