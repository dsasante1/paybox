import type { Customer, Payment, Transfer } from '@paybox/shared';
import {
  isFinalized,
  payoutStatusLabel,
  toAttemptStatus,
  toQuiddpayPayoutStatus,
  toQuiddpaySessionStatus,
} from './status.js';
import { bankName, networkName } from './rails.js';
import type {
  StoredAttempt,
  StoredCashSlip,
  StoredQuote,
  StoredRecipient,
  StoredRecipientGroup,
} from './state.js';

/**
 * Engine model -> Quid Payments wire shapes.
 *
 * Every shape below is transcribed from a named component of Quid's published
 * OpenAPI document (`docs.quiddpayments.com/openapi.json`, contract `2026-06`,
 * read 2026-09-15); the component name is on each function. Required fields
 * are always present — Quid marks a great many of them required *and*
 * nullable, so the adapter emits `null` rather than omitting the key, which is
 * the difference between a client's optional-chaining working here and
 * failing there.
 *
 * Amounts need no conversion in either direction: Quid speaks `amount_minor`
 * in pesewas and the engine speaks integer minor units. The two agree, which
 * is why nothing in this file multiplies or divides.
 */

/** Quid is test-mode-only here, and says so in every envelope that has room. */
export const ENVIRONMENT = 'test';
export const LIVEMODE = false;

/** The merchant name shown on hosted checkout and on receipts. */
export const MERCHANT_NAME = 'paybox Test Merchant';

function customerName(payment: Payment, customer: Customer | null): string {
  const stored = payment.metadata.customer_name;
  if (typeof stored === 'string' && stored.length > 0) return stored;
  if (!customer) return '';
  return [customer.firstName, customer.lastName].filter(Boolean).join(' ');
}

function text(source: Record<string, unknown>, key: string): string {
  const value = source[key];
  return typeof value === 'string' ? value : '';
}

/** `CheckoutSessionResponse` — what the merchant's backend receives. */
export function serializeSession(
  payment: Payment,
  options: { checkoutUrl: string; apiKeyLabel: string },
): Record<string, unknown> {
  return {
    id: payment.providerTransactionId,
    status: toQuiddpaySessionStatus(payment.status),
    amount_minor: payment.amount,
    currency: payment.currency,
    invoice_ref: text(payment.metadata, 'invoice_ref'),
    description: text(payment.metadata, 'description'),
    checkout_url: options.checkoutUrl,
    expires_at: payment.expiresAt,
    environment: ENVIRONMENT,
    livemode: LIVEMODE,
    // Required and nullable: the key that created the session, as a label
    // rather than the secret itself. Echoing a credential into a response body
    // would put it in every log that captured one (spec §29).
    api_key: { environment: ENVIRONMENT, label: options.apiKeyLabel },
  };
}

/**
 * `PublicCheckoutSession` — what hosted checkout itself reads.
 *
 * Deliberately a different shape from the merchant-facing one: no
 * `checkout_url`, no `api_key`, but a merchant name, the payer's details and
 * the rails this session may use. The public view is what an unauthenticated
 * browser holds, so it carries only what a payer needs to see.
 */
export function serializePublicSession(
  payment: Payment,
  customer: Customer | null,
  options: {
    paidRail: string | null;
    receipt: Record<string, unknown> | null;
    receiptEmailAvailable: boolean;
    allowedRails: readonly string[];
  },
): Record<string, unknown> {
  return {
    id: payment.providerTransactionId,
    merchant_name: MERCHANT_NAME,
    status: toQuiddpaySessionStatus(payment.status),
    amount_minor: payment.amount,
    currency: payment.currency,
    invoice_ref: text(payment.metadata, 'invoice_ref'),
    description: text(payment.metadata, 'description'),
    customer_name: customerName(payment, customer),
    customer_email: customer?.email ?? '',
    allowed_rails: [...options.allowedRails],
    expires_at: payment.expiresAt,
    finalized_at: isFinalized(payment.status) ? payment.updatedAt : null,
    paid_rail: options.paidRail ?? '',
    receipt: options.receipt,
    environment: ENVIRONMENT,
    livemode: LIVEMODE,
    // A session is created from an amount, not from invoice lines, so it has
    // one line: the amount itself, as in Quid's own example.
    line_items: [
      {
        code: 'ORDER',
        name: text(payment.metadata, 'description') || 'Order payment',
        amount_minor: payment.amount,
        currency: payment.currency,
      },
    ],
    receipt_email_available: options.receiptEmailAvailable,
    // The fields below are required by `PublicCheckoutSession` but appear in
    // none of Quid's examples, so paybox sends the neutral value each one's
    // type allows rather than inventing a meaning. docs/quiddpay.md lists them.
    momo_attempt: null,
    momo_max_amount_minor: null,
    bank_collection: null,
    bank_collection_amounts: null,
    bank_collection_available: options.allowedRails.includes('bank_transfer'),
    bank_transfer_methods: [],
    // "The business layout. Same as theme.layout" and "Same as theme.brand_hue".
    brand_hue: PAYBOX_THEME.brand_hue,
    checkout_layout: PAYBOX_THEME.layout,
    theme: { ...PAYBOX_THEME },
    // Where the payer goes back to: the session's `callback_url`. Quid's own
    // example carries it; "The return is not payment proof."
    return_to_merchant_url: payment.callbackUrl ?? '',
  };
}

/**
 * `PublicBrandTheme`, required on the public session (read 2026-12-04). A
 * merchant sets it in Quid's dashboard, which paybox does not have, so this is
 * one fixed, neutral theme of paybox's own, drawn from the published enums.
 */
export const PAYBOX_THEME = {
  primary: '#111111',
  on_primary: '#ffffff',
  accent: '#111111',
  on_accent: '#ffffff',
  brand_hue: 0,
  layout: 'minimal',
  background: 'default',
  background_color: '#ffffff',
  corner_style: 'rounded',
  corner_scale: 1,
  font: 'system',
  // "Empty when there is no logo."
  logo_url: '',
  logo_width: 0,
  logo_height: 0,
} as const;

/** `PublicCheckoutQuoteResponse` — the amount and rails, before a rail is picked. */
export function serializeCheckoutQuote(
  payment: Payment,
  allowedRails: readonly string[],
): Record<string, unknown> {
  return {
    id: payment.providerTransactionId,
    status: toQuiddpaySessionStatus(payment.status),
    base_minor: payment.amount,
    currency: payment.currency,
    expires_at: payment.expiresAt,
    allowed_rails: [...allowedRails],
    // Quid displays per-rail surcharges at checkout. paybox charges none, and
    // an empty map says that honestly rather than inventing a fee table that
    // would then disagree with the amount actually collected.
    surcharges: {},
  };
}

/** `ProviderPaymentInitiationResponse` — the answer to starting an attempt. */
export function serializeAttemptInitiation(
  attempt: StoredAttempt,
  options: { replayed: boolean },
): Record<string, unknown> {
  return {
    attempt_reference: attempt.reference,
    provider: 'paybox',
    provider_reference: attempt.providerReference,
    rail: attempt.rail,
    status: attempt.status,
    amount_charged_minor: attempt.amountMinor,
    currency: attempt.currency,
    instructions: attempt.instructions,
    replayed: options.replayed,
  };
}

/**
 * `ProviderPaymentStatusResponse` — the attempt *and* its session.
 *
 * `finalized` is the field Quid's fulfilment checklist is built on, and it
 * describes the **session**, not the attempt: a failed attempt on a session
 * that is still open is not a final answer, because the payer can try another
 * rail. Deriving it from the session status is what keeps that true.
 */
export function serializeAttemptStatus(
  attempt: StoredAttempt,
  payment: Payment,
  options: { refreshed: boolean },
): Record<string, unknown> {
  return {
    attempt_reference: attempt.reference,
    provider: 'paybox',
    provider_reference: attempt.providerReference,
    rail: attempt.rail,
    status: toAttemptStatus(payment.status) === 'pending' ? attempt.status : toAttemptStatus(payment.status),
    amount_charged_minor: attempt.amountMinor,
    currency: attempt.currency,
    session_id: payment.providerTransactionId,
    session_status: toQuiddpaySessionStatus(payment.status),
    session_finalized_at: isFinalized(payment.status) ? payment.updatedAt : null,
    raw_status: attempt.rawStatus,
    refreshed: options.refreshed,
    finalized: isFinalized(payment.status),
    payment_declared_at: attempt.declaredAt,
  };
}

/** `PaymentReceiptResponse`. */
export function serializeReceipt(
  payment: Payment,
  options: { rail: string; emailStatus: string },
): Record<string, unknown> {
  return {
    reference: payment.providerTransactionId,
    merchant_name: MERCHANT_NAME,
    amount_minor: payment.amount,
    currency: payment.currency,
    rail: options.rail,
    paid_at: payment.paidAt ?? payment.updatedAt,
    is_test: true,
    email_status: options.emailStatus,
  };
}

/** `CashDepositSlipResponse`. */
export function serializeCashSlip(
  slip: StoredCashSlip,
  payment: Payment,
  customer: Customer | null,
  options: { replayed: boolean },
): Record<string, unknown> {
  return {
    slip_token: slip.token,
    reference: slip.reference,
    amount_minor: slip.amountMinor,
    currency: slip.currency,
    merchant_name: MERCHANT_NAME,
    session_reference: payment.providerTransactionId,
    invoice_ref: text(payment.metadata, 'invoice_ref'),
    description: text(payment.metadata, 'description'),
    customer_name: customerName(payment, customer),
    status: toQuiddpaySessionStatus(payment.status),
    expires_at: slip.expiresAt,
    replayed: options.replayed,
    // A teller can only record a deposit while the session is still payable.
    can_record: !isFinalized(payment.status),
  };
}

/**
 * `PayoutRecipient` — required in full for both account types.
 *
 * Quid marks every field required, including the ones the other account type
 * uses, so a bank recipient still carries `phone` and `network` as empty
 * strings. Reproduced exactly: a client that reads `recipient.network` on a
 * bank recipient gets `""` here and `""` there, rather than a crash here and
 * a working integration there.
 */
export function serializeRecipient(recipient: StoredRecipient): Record<string, unknown> {
  return {
    id: recipient.id,
    account_name: recipient.accountName,
    account_number: recipient.accountNumber,
    bank_name: recipient.bankName,
    bank_id: recipient.bankId,
    account_type: recipient.accountType,
    phone: recipient.phone,
    network: recipient.network,
    network_name: recipient.networkName,
    environment: recipient.environment,
    verified: recipient.verified,
    // "Whether this source requires recipient verification before issue.
    // False does not mean verified." Test payouts are paid "without recipient
    // verification", so a Test source never requires it.
    verification_required: false,
    verification_status: recipient.verificationStatus,
    // Quid: "Always recipient." (It read `payout` before; contract 2026-06 as
    // published on 2026-12-04.)
    purpose: 'recipient',
    status: recipient.status,
    version: recipient.version,
    rejection_reason: recipient.rejectionReason,
    channel_id: recipient.channelId,
    customer_id: recipient.customerId,
  };
}

/**
 * `PayoutRecipientDetail` -- what the recipient endpoints themselves return.
 *
 * A payout embeds the narrower `PayoutRecipient`; the recipient endpoints add
 * the category, the groups and whether the business can use the method.
 * `groups` is the recipient's active groups, "ordered by name". A recipient
 * that came from a CSV import carries the import's `recipient_reference`;
 * any other has `""` ("empty when none").
 */
export function serializeRecipientDetail(
  recipient: StoredRecipient,
  activeGroups: readonly StoredRecipientGroup[],
): Record<string, unknown> {
  const mine = activeGroups
    .filter((group) => (recipient.groupIds ?? []).includes(group.id))
    .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  return {
    ...serializeRecipient(recipient),
    payout_method_enabled: true,
    category: recipient.category ?? 'other',
    groups: mine.map((group) => ({ id: group.id, name: group.name })),
    recipient_reference: recipient.recipientReference ?? '',
  };
}

/** `RecipientGroup`. `member_count` counts the recipients in it now. */
export function serializeGroup(
  group: StoredRecipientGroup,
  memberCount: number,
): Record<string, unknown> {
  return {
    id: group.id,
    name: group.name,
    description: group.description,
    member_count: memberCount,
    created_at: group.createdAt,
    archived_at: group.archivedAt,
  };
}

/** `PayoutQuote` — a preview that reserves nothing and locks no pricing. */
export function serializePayoutQuote(quote: StoredQuote): Record<string, unknown> {
  return {
    quote_id: quote.id,
    recipient_id: quote.recipientId,
    amount_minor: quote.amountMinor,
    fee_minor: quote.feeMinor,
    total_debit_minor: quote.amountMinor + quote.feeMinor,
    currency: quote.currency,
    expires_at: quote.expiresAt,
  };
}

/**
 * When a payout was paid and when it came back, read from the event log by
 * the caller -- a transfer row records neither instant.
 */
export interface PayoutMilestones {
  paidAt: string | null;
  returnedAt: string | null;
}

/**
 * `Payout`.
 *
 * `bank_reference` carries the rail's transaction reference for **either**
 * account type — Quid's guide says so explicitly, and a test payout returns
 * one prefixed `TEST-`. `reconciliation_status` is deliberately separate from
 * `status`, also as documented, and reads `not_required` for a test payout.
 */
export function serializePayout(
  transfer: Transfer,
  recipient: StoredRecipient | null,
  milestones: PayoutMilestones = { paidAt: null, returnedAt: null },
): Record<string, unknown> {
  const status = toQuiddpayPayoutStatus(transfer.status);
  const fee = typeof transfer.metadata.fee_minor === 'number' ? transfer.metadata.fee_minor : 0;
  const returned = status === 'returned';
  return {
    id: transfer.providerTransferId,
    reference: transfer.reference,
    client_reference: text(transfer.metadata, 'client_reference'),
    amount_minor: transfer.amount,
    fee_minor: fee,
    total_debit_minor: transfer.amount + fee,
    currency: transfer.currency,
    environment: ENVIRONMENT,
    status,
    status_label: payoutStatusLabel(status),
    reconciliation_status: 'not_required',
    recipient: recipient ? serializeRecipient(recipient) : null,
    bank_reference: text(transfer.metadata, 'bank_reference'),
    created_at: transfer.createdAt,
    // "When the payout was paid, or null. A return keeps it."
    paid_at: milestones.paidAt,
    // "When the full return was recorded, or null." A part return leaves it null.
    returned_at: returned ? milestones.returnedAt : null,
    // True when GET /payouts/{id}/confirmation returns a PDF: "the payout is
    // paid, partly returned or returned".
    confirmation_available: status === 'paid' || status === 'returned',
    ...returnFields(transfer, fee),
    // Quid: cancellable "while can_cancel is true", and a completed Test
    // payout cannot be cancelled.
    can_cancel: transfer.status === 'pending' || transfer.status === 'processing',
    // An API key cannot approve a payout, whatever the account's settings.
    can_approve: false,
    processing_expectation:
      status === 'paid' ? 'Completed' : 'Test payouts settle immediately on creation',
    exception_reason: transfer.failureReason ?? '',
  };
}

/**
 * What has come back, cumulatively. `return_status` is `ReturnStatusEnum`:
 * `""`, `partial` or `full`. A part return gives back principal only; paybox
 * returns the fee with the full return (docs/quiddpay.md).
 */
export function returnFields(transfer: Transfer, fee: number): Record<string, unknown> {
  const full = transfer.status === 'reversed';
  return {
    returned_principal_minor: full ? transfer.amount : transfer.amountReversed,
    returned_fee_minor: full ? fee : 0,
    return_status: full ? 'full' : transfer.amountReversed > 0 ? 'partial' : '',
  };
}

/**
 * `MerchantWebhookPayout` — the trimmed payout a webhook carries. The return
 * fields and `outcome` are optional in the schema and absent from Quid's
 * example, so they go only on the two return events, where Quid says to
 * "read the event outcome and cumulative returned principal and fees".
 */
export function serializeWebhookPayout(
  transfer: Transfer,
  ret: { outcome: Record<string, unknown> } | null = null,
): Record<string, unknown> {
  const fee = typeof transfer.metadata.fee_minor === 'number' ? transfer.metadata.fee_minor : 0;
  return {
    id: transfer.providerTransferId,
    reference: transfer.reference,
    status: toQuiddpayPayoutStatus(transfer.status),
    amount_minor: transfer.amount,
    fee_minor: fee,
    currency: transfer.currency,
    bank_reference: text(transfer.metadata, 'bank_reference'),
    return_reference: text(transfer.metadata, 'return_reference'),
    reconciliation_status: 'not_required',
    ...(ret ? { ...returnFields(transfer, fee), outcome: ret.outcome } : {}),
  };
}

/** `MerchantWebhookSession` — the trimmed session a webhook carries. */
export function serializeWebhookSession(payment: Payment): Record<string, unknown> {
  return {
    id: payment.providerTransactionId,
    status: toQuiddpaySessionStatus(payment.status),
    amount_minor: payment.amount,
    currency: payment.currency,
    invoice_ref: text(payment.metadata, 'invoice_ref'),
    metadata: publicMetadata(payment.metadata),
  };
}

/**
 * The metadata a merchant gets back.
 *
 * `invoice_ref`, `description` and `customer_name` are promoted to real fields
 * on the session, so echoing them inside `metadata` as well would report keys
 * the merchant never sent. Stripped here, in one place, the way the
 * Flutterwave v4 adapter strips its own version marker.
 */
export function publicMetadata(metadata: Record<string, unknown>): Record<string, unknown> {
  const { invoice_ref, description, customer_name, callback_url, ...rest } = metadata;
  void invoice_ref;
  void description;
  void customer_name;
  void callback_url;
  return rest;
}

/** Bank and network display names, for a recipient built from ids alone. */
export function describeRecipient(input: {
  accountType: 'bank' | 'momo';
  bankId?: string | undefined;
  network?: string | undefined;
}): { bankName: string; networkName: string } {
  return {
    bankName: input.accountType === 'bank' ? bankName(input.bankId ?? '') : '',
    networkName: input.accountType === 'momo' ? networkName(input.network ?? '') : '',
  };
}
