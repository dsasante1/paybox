import {
  PayboxError,
  TERMINAL_STATUSES,
  type DisputeStatus,
  type InvoiceStatus,
  type PaymentStatus,
  type RefundStatus,
  type SetupStatus,
  type SubscriptionStatus,
  type TransferStatus,
} from '@paybox/shared';

/**
 * Explicit payment state machine (spec §7).
 *
 * Data, not code: the whole legality question is this table, which makes it
 * trivially testable and means an illegal transition is impossible to reach by
 * accident from anywhere in the engine.
 *
 *   created ──> pending ──> processing ──┬─> successful ──> partially_refunded
 *      │           │            │        │                        │
 *      │           ├─> requires_action   └─> failed               └─> refunded
 *      │           │        │
 *      │           └─> authorized ──> processing (capture)
 *      │
 *      └──> cancelled / expired
 */
const PAYMENT_TRANSITIONS: Readonly<Record<PaymentStatus, readonly PaymentStatus[]>> = {
  created: ['pending', 'processing', 'requires_action', 'failed', 'cancelled', 'expired'],
  pending: [
    'processing',
    'requires_action',
    'authorized',
    'successful',
    'failed',
    'cancelled',
    'expired',
  ],
  processing: ['requires_action', 'authorized', 'successful', 'failed', 'expired'],
  requires_action: ['processing', 'authorized', 'successful', 'failed', 'cancelled', 'expired'],
  // authorized -> processing is the capture path; authorized -> cancelled is a void.
  authorized: ['processing', 'successful', 'failed', 'cancelled', 'expired'],
  successful: ['partially_refunded', 'refunded'],
  partially_refunded: ['partially_refunded', 'refunded'],
  // Terminal. `failed -> successful` is reachable only via an explicit
  // provider-reversal simulation, which goes through `forceTransition`.
  failed: [],
  cancelled: [],
  expired: [],
  refunded: [],
};

/**
 * Refund lifecycle.
 *
 *   pending ──> processing ──┬─> successful
 *      │            │        └─> failed
 *      │            └─> needs_attention ──> processing | successful | failed
 *      └─> needs_attention
 *
 * `needs_attention` is recoverable: supplying bank details puts the refund
 * back on the processing path. Modelling it as terminal would make the
 * recovery flow -- the one a merchant actually has to build -- untestable.
 */
const REFUND_TRANSITIONS: Readonly<Record<RefundStatus, readonly RefundStatus[]>> = {
  pending: ['processing', 'needs_attention', 'successful', 'failed'],
  processing: ['needs_attention', 'successful', 'failed'],
  needs_attention: ['processing', 'successful', 'failed'],
  successful: [],
  failed: [],
};

/**
 * Money leaving a balance.
 *
 *   created ──> pending ──> processing ──> successful ──> reversed
 *      │           │            │
 *      └───────────┴──> cancelled | failed
 *
 * `cancelled` is reachable only before the money is on its way: once a payout
 * is `processing` the merchant has missed their chance, which is exactly the
 * race a cancel button has to handle.
 */
const TRANSFER_TRANSITIONS: Readonly<Record<TransferStatus, readonly TransferStatus[]>> = {
  created: ['pending', 'processing', 'failed', 'cancelled'],
  pending: ['processing', 'successful', 'failed', 'cancelled'],
  processing: ['successful', 'failed', 'reversed'],
  successful: ['reversed'],
  failed: [],
  cancelled: [],
  reversed: [],
};

/**
 * Subscription lifecycle.
 *
 *   active ──> non_renewing ──> completed | cancelled
 *      │                            
 *      ├──> attention ──> active (the merchant fixed the instrument)
 *      └──> completed | cancelled
 *
 * `attention` is not terminal: a failed renewal is recoverable, and modelling
 * it as terminal would make the recovery path -- the one a merchant actually
 * has to build -- untestable.
 */
const SUBSCRIPTION_TRANSITIONS: Readonly<
  Record<SubscriptionStatus, readonly SubscriptionStatus[]>
> = {
  // A trial ends by billing (active), or by the customer leaving before it
  // does. It cannot go to `attention`: nothing has been charged to fail.
  trialing: ['active', 'non_renewing', 'paused', 'cancelled', 'completed'],
  active: ['non_renewing', 'attention', 'paused', 'completed', 'cancelled'],
  non_renewing: ['completed', 'cancelled', 'active'],
  attention: ['active', 'non_renewing', 'paused', 'completed', 'cancelled'],
  // A paused subscription bills nothing until it is resumed, or ends. It is
  // deliberately not renewable (`isRenewable`), so a renewal job that comes
  // due while it is paused does nothing.
  paused: ['active', 'cancelled'],
  completed: [],
  cancelled: [],
};

/**
 * Invoice lifecycle.
 *
 *   draft ──> pending ──┬─> success
 *     │          │      ├─> failed ──> success | pending
 *     │          │      ├─> void
 *     └─> void   │      └─> uncollectible ──> success
 *
 * Two deliberate non-obvious edges:
 *
 * `failed` is not terminal. A failed payment attempt leaves the invoice still
 * owed, and paying it again with another instrument is the normal recovery --
 * Stripe does not even change the invoice's status for a failed attempt.
 *
 * `uncollectible -> success` is allowed. Writing a debt off is a bookkeeping
 * decision, not a fact about the customer; they can still pay late, and a
 * model that refuses that would make the merchant reconcile by hand.
 *
 * `success` and `void` are terminal. A paid invoice cannot be voided -- that
 * is a refund, which is a different object with different arithmetic.
 */
const INVOICE_TRANSITIONS: Readonly<Record<InvoiceStatus, readonly InvoiceStatus[]>> = {
  draft: ['pending', 'void'],
  pending: ['success', 'failed', 'void', 'uncollectible'],
  failed: ['success', 'pending', 'void', 'uncollectible'],
  uncollectible: ['success', 'void'],
  success: [],
  void: [],
};

/**
 * Instrument setup: verify an instrument, store it, charge nothing.
 *
 *   created ──> pending ──> processing ──┬─> successful
 *      │           │            │        └─> failed
 *      │           └─> requires_action ──┘
 *      └──> cancelled
 *
 * Shaped like the payment machine because it is the same shape of problem --
 * an attempt that may need a step-up and may be declined. `successful` is
 * terminal: a stored instrument is not re-set-up, it is charged.
 */
const SETUP_TRANSITIONS: Readonly<Record<SetupStatus, readonly SetupStatus[]>> = {
  created: ['pending', 'processing', 'requires_action', 'failed', 'cancelled'],
  pending: ['processing', 'requires_action', 'successful', 'failed', 'cancelled'],
  processing: ['requires_action', 'successful', 'failed'],
  requires_action: ['processing', 'successful', 'failed', 'cancelled'],
  successful: [],
  failed: [],
  cancelled: [],
};

/** Where a retried setup may resume from `failed`. */
const RETRY_SETUP_TARGETS: readonly SetupStatus[] = ['pending', 'processing', 'requires_action'];

export function assertSetupTransition(
  from: SetupStatus,
  to: SetupStatus,
  context: TransitionContext = {},
): void {
  if (from !== to && SETUP_TRANSITIONS[from].includes(to)) return;

  // Same escape hatch, for the same reason: Stripe has no terminal failure on
  // a SetupIntent either. A declined setup returns to `requires_payment_method`
  // and is confirmed again with another instrument, so `retry` reopens exactly
  // the in-flight states and nothing else.
  if (context.retry && from === 'failed' && RETRY_SETUP_TARGETS.includes(to)) return;

  throw new PayboxError(
    'invalid_state_transition',
    `Cannot move an instrument setup from ${from} to ${to}. Allowed: ${
      SETUP_TRANSITIONS[from].join(', ') || 'none (terminal)'
    }.`,
    { details: { from, to, allowed: SETUP_TRANSITIONS[from] } },
  );
}

export function assertSubscriptionTransition(
  from: SubscriptionStatus,
  to: SubscriptionStatus,
): void {
  if (from !== to && SUBSCRIPTION_TRANSITIONS[from].includes(to)) return;
  throw new PayboxError(
    'invalid_state_transition',
    `Cannot move a subscription from ${from} to ${to}. Allowed: ${
      SUBSCRIPTION_TRANSITIONS[from].join(', ') || 'none (terminal)'
    }.`,
    { details: { from, to, allowed: SUBSCRIPTION_TRANSITIONS[from] } },
  );
}

export function assertInvoiceTransition(from: InvoiceStatus, to: InvoiceStatus): void {
  if (from !== to && INVOICE_TRANSITIONS[from].includes(to)) return;
  throw new PayboxError(
    'invalid_state_transition',
    `Cannot move an invoice from ${from} to ${to}. Allowed: ${
      INVOICE_TRANSITIONS[from].join(', ') || 'none (terminal)'
    }.`,
    { details: { from, to, allowed: INVOICE_TRANSITIONS[from] } },
  );
}

/**
 * A subscription only renews while it is in one of these states.
 *
 * `trialing` counts: the trial's end *is* its next billing date, and a trial
 * that stopped being scheduled would silently never convert -- which is the
 * one thing a free-trial integration exists to test.
 */
export function isRenewable(status: SubscriptionStatus): boolean {
  return status === 'active' || status === 'attention' || status === 'trialing';
}

/**
 * Dispute lifecycle.
 *
 *   awaiting_merchant_feedback ──> awaiting_bank_feedback ──> resolved
 *              │                            │
 *              └──> pending ────────────────┘
 *
 * `resolved` is terminal: a reopened chargeback is a new dispute at every
 * provider we model, not a revived one.
 */
const DISPUTE_TRANSITIONS: Readonly<Record<DisputeStatus, readonly DisputeStatus[]>> = {
  awaiting_merchant_feedback: ['awaiting_bank_feedback', 'pending', 'resolved'],
  awaiting_bank_feedback: ['pending', 'resolved'],
  pending: ['awaiting_bank_feedback', 'resolved'],
  resolved: [],
};

export function assertDisputeTransition(from: DisputeStatus, to: DisputeStatus): void {
  if (from !== to && DISPUTE_TRANSITIONS[from].includes(to)) return;
  throw new PayboxError(
    'invalid_state_transition',
    `Cannot move a dispute from ${from} to ${to}. Allowed: ${
      DISPUTE_TRANSITIONS[from].join(', ') || 'none (terminal)'
    }.`,
    { details: { from, to, allowed: DISPUTE_TRANSITIONS[from] } },
  );
}

export function canTransitionPayment(from: PaymentStatus, to: PaymentStatus): boolean {
  return PAYMENT_TRANSITIONS[from].includes(to);
}

export function nextPaymentStates(from: PaymentStatus): readonly PaymentStatus[] {
  return PAYMENT_TRANSITIONS[from];
}

export function isTerminalPayment(status: PaymentStatus): boolean {
  return TERMINAL_STATUSES.has(status);
}

export interface TransitionContext {
  /** Set only by an explicitly simulated provider reversal (spec §7). */
  reversal?: boolean;
  /**
   * Set when a provider lets a failed payment be attempted again on the same
   * resource.
   *
   * Stripe's PaymentIntent has no terminal failure: a decline returns it to
   * `requires_payment_method` "so that the payment can be retried"
   * (docs.stripe.com/payments/paymentintents/lifecycle, read 2026-08-28), and
   * the same intent is confirmed again with another payment method. Paystack
   * has no equivalent -- a failed charge there is over -- so this is opt-in per
   * adapter rather than a change to what `failed` means for everyone.
   *
   * Only resumes the flow. Jumping straight from `failed` to `successful` is a
   * *reversal*, which is a different claim and has its own flag.
   */
  retry?: boolean;
}

/** Where a retried payment may resume from `failed`. */
const RETRY_TARGETS: readonly PaymentStatus[] = ['pending', 'processing', 'requires_action'];

export function assertPaymentTransition(
  from: PaymentStatus,
  to: PaymentStatus,
  context: TransitionContext = {},
): void {
  if (from === to) {
    throw new PayboxError(
      'invalid_state_transition',
      `Payment is already ${from}.`,
      { details: { from, to } },
    );
  }
  if (canTransitionPayment(from, to)) return;

  // The one documented escape hatch. A real provider can reverse a decision
  // (late settlement, chargeback reversal), so we model it -- but only when a
  // caller has explicitly asked to simulate that, never as ordinary flow.
  if (context.reversal && isTerminalPayment(from)) return;

  // A retry resumes a failed attempt on the same payment, for providers whose
  // failures are not final. Deliberately narrower than a reversal: only from
  // `failed`, and only back into the in-flight states.
  if (context.retry && from === 'failed' && RETRY_TARGETS.includes(to)) return;

  throw new PayboxError(
    'invalid_state_transition',
    `Cannot move a payment from ${from} to ${to}.` +
      (PAYMENT_TRANSITIONS[from].length === 0
        ? ` ${from} is terminal; use a reversal simulation to override` +
          (from === 'failed' ? ', or a retry to attempt it again.' : '.')
        : ` Allowed: ${PAYMENT_TRANSITIONS[from].join(', ')}.`),
    { details: { from, to, allowed: PAYMENT_TRANSITIONS[from] } },
  );
}

export function assertRefundTransition(from: RefundStatus, to: RefundStatus): void {
  if (from !== to && REFUND_TRANSITIONS[from].includes(to)) return;
  throw new PayboxError(
    'invalid_state_transition',
    `Cannot move a refund from ${from} to ${to}. Allowed: ${
      REFUND_TRANSITIONS[from].join(', ') || 'none (terminal)'
    }.`,
    { details: { from, to, allowed: REFUND_TRANSITIONS[from] } },
  );
}

export function assertTransferTransition(from: TransferStatus, to: TransferStatus): void {
  if (from !== to && TRANSFER_TRANSITIONS[from].includes(to)) return;
  throw new PayboxError(
    'invalid_state_transition',
    `Cannot move a transfer from ${from} to ${to}. Allowed: ${
      TRANSFER_TRANSITIONS[from].join(', ') || 'none (terminal)'
    }.`,
    { details: { from, to, allowed: TRANSFER_TRANSITIONS[from] } },
  );
}

/**
 * Refund arithmetic (spec §18). Enforces total_refunded <= original_amount.
 */
export function assertRefundable(
  paymentAmount: number,
  alreadyRefunded: number,
  requested: number,
): void {
  if (requested <= 0) {
    throw new PayboxError('validation_failed', 'Refund amount must be greater than zero.', {
      details: { requested },
    });
  }
  const remaining = paymentAmount - alreadyRefunded;
  if (requested > remaining) {
    throw new PayboxError(
      'refund_exceeds_amount',
      `Refund of ${requested} exceeds the ${remaining} still refundable on this payment.`,
      { details: { paymentAmount, alreadyRefunded, requested, remaining } },
    );
  }
}

/** Which status a payment lands in once a refund of `refunded` total settles. */
export function refundedStatus(
  paymentAmount: number,
  totalRefunded: number,
): Extract<PaymentStatus, 'refunded' | 'partially_refunded'> {
  return totalRefunded >= paymentAmount ? 'refunded' : 'partially_refunded';
}
