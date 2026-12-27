import type {
  DisputeResolution,
  DisputeStatus,
  InvoiceStatus,
  PaymentStatus,
  PaymentMethod,
  PlanInterval,
  ProviderId,
  RefundStatus,
  SetupStatus,
  SubscriptionStatus,
  TransferStatus,
} from './status.js';

export type Metadata = Record<string, unknown>;

/**
 * The canonical payment (spec §4).
 *
 * Amounts are always integer minor units. `providerStatus` holds the verbatim
 * provider string so the adapter can echo exactly what the real API would,
 * without the engine having to know that Paystack says "success" where Stripe
 * says "succeeded".
 */
export interface Payment {
  id: string;
  provider: ProviderId;
  /** Developer-supplied or generated reference, unique per provider. */
  reference: string;
  /** The id this provider would have minted (e.g. Paystack's numeric id). */
  providerTransactionId: string;
  amount: number;
  currency: string;
  status: PaymentStatus;
  providerStatus: string;
  paymentMethod: PaymentMethod | null;
  /** Free-form per-method detail: masked card, momo network, bank code. */
  paymentMethodDetails: Metadata;
  customerId: string | null;
  /** Where the developer wants the payer sent after checkout. */
  callbackUrl: string | null;
  amountRefunded: number;
  /** The marketplace participant this payment involves, if any. */
  subaccountId: string | null;
  /**
   * How the money is arranged between the platform and that participant.
   *
   *   direct     The participant took the payment; the platform keeps only its
   *              fee. Stripe's direct charge.
   *   forwarded  The platform took the payment and passes a share on. Stripe's
   *              destination charge; a Paystack split is the same idea.
   *
   * Null for an ordinary payment involving no participant.
   */
  settlementMode: 'direct' | 'forwarded' | null;
  /** The platform's cut, in minor units. Stripe calls it an application fee. */
  platformFee: number;
  platformFeeRefunded: number;
  /** Ties charges and transfers that belong to one piece of business. */
  transferGroup: string | null;
  /** Set once the payment reaches a terminal successful/failed state. */
  failureCode: string | null;
  failureMessage: string | null;
  metadata: Metadata;
  /** Virtual-time ISO strings throughout. */
  createdAt: string;
  updatedAt: string;
  expiresAt: string | null;
  authorizedAt: string | null;
  paidAt: string | null;
}

export interface Refund {
  id: string;
  paymentId: string;
  provider: ProviderId;
  providerRefundId: string;
  amount: number;
  currency: string;
  status: RefundStatus;
  providerStatus: string;
  reason: string | null;
  /**
   * Bank details supplied to recover a `needs_attention` refund.
   *
   * Synthetic, like every account number in the emulator: nothing is ever
   * transmitted anywhere and no money can move through it (spec §29).
   */
  accountDetails: Metadata | null;
  metadata: Metadata;
  createdAt: string;
  updatedAt: string;
}

/**
 * Money leaving a balance.
 *
 * One mechanism for two things a marketplace does, because they are the same
 * shape of problem -- reserve now, settle later, and possibly fail:
 *
 *   destinationSubaccountId set   An internal move between balances. Stripe
 *                                 calls this a Transfer.
 *   destinationSubaccountId null  Money going to a bank. Stripe calls this a
 *                                 Payout; Paystack calls it a transfer.
 *
 * `sourceSubaccountId` is null for the platform's own balance, which is where
 * every non-marketplace payout comes from.
 */
export interface Transfer {
  id: string;
  provider: ProviderId;
  providerTransferId: string;
  reference: string;
  amount: number;
  currency: string;
  status: TransferStatus;
  providerStatus: string;
  recipientName: string | null;
  recipientAccount: string | null;
  recipientBankCode: string | null;
  reason: string | null;
  failureReason: string | null;
  /** Whose balance the money leaves. Null is the platform's own. */
  sourceSubaccountId: string | null;
  /** Whose balance it lands in. Null means it left for a bank. */
  destinationSubaccountId: string | null;
  /** The charge that funded it, where a provider tracks that. */
  sourcePaymentId: string | null;
  /** Ties charges and transfers that belong to one piece of business. */
  transferGroup: string | null;
  /** How much has been sent back. Reversals may be partial. */
  amountReversed: number;
  metadata: Metadata;
  createdAt: string;
  updatedAt: string;
}

export interface Customer {
  id: string;
  provider: ProviderId;
  providerCustomerId: string;
  email: string;
  firstName: string | null;
  lastName: string | null;
  phone: string | null;
  metadata: Metadata;
  /**
   * The connected account whose customer this is, for a provider where each
   * account keeps its own customers (Bachs' `X-Account-Id`). Absent for the
   * platform, which is every other provider's only owner. Emails are unique
   * per owner, not per provider.
   */
  subaccountId?: string | null;
  createdAt: string;
  updatedAt: string;
}

/**
 * A stored authorization: the reusable handle a provider hands back after a
 * successful charge so the merchant can debit the same instrument again
 * without the customer present (spec §5).
 *
 * This is a canonical resource, not a Paystack one -- Stripe's payment method
 * and Flutterwave's card token are the same idea, and the engine must be able
 * to model recurring billing without learning any provider's name for it.
 *
 * `reusable` is the load-bearing flag. Cards are reusable; mobile money is not,
 * because the customer has to approve each prompt on their handset. Charging a
 * non-reusable authorization is refused rather than silently succeeding, which
 * is the failure a developer needs to discover locally rather than in
 * production.
 *
 * Only masked fragments are ever stored: a BIN and a last four. The PAN is
 * discarded at the API boundary and the CVV is never read at all (spec §29).
 */
export interface Authorization {
  id: string;
  provider: ProviderId;
  /** The code the provider would mint, e.g. Paystack's `AUTH_...` suffix. */
  providerAuthorizationCode: string;
  customerId: string | null;
  /** The payment that first produced this authorization, if any. */
  paymentId: string | null;
  channel: PaymentMethod;
  bin: string | null;
  last4: string | null;
  expMonth: string | null;
  expYear: string | null;
  cardType: string | null;
  bank: string | null;
  brand: string | null;
  countryCode: string | null;
  /** Provider-side fingerprint; stable per instrument, used for dedupe. */
  signature: string | null;
  /** False for channels that require the customer at every charge. */
  reusable: boolean;
  /** Cleared by an explicit deactivation; a deactivated code cannot charge. */
  active: boolean;
  /** Set for mobile-money authorizations so the wire format can echo it. */
  accountName: string | null;
  mobileMoneyNumber: string | null;
  metadata: Metadata;
  createdAt: string;
  updatedAt: string;
}

/**
 * Verifying an instrument and storing it, without charging for anything.
 *
 * Card-on-file is the flow behind every "save this card" checkbox, every
 * free trial that later starts billing, and every off-session retry. It is
 * *not* a payment: no money moves, and the money that eventually does move
 * belongs to a separate charge later.
 *
 * Canonical rather than Stripe-specific. Stripe calls it a SetupIntent;
 * Paystack reaches the same place by charging a nominal amount and keeping the
 * `AUTH_` code it hands back. Both end with an [[Authorization]] the merchant
 * can debit while the customer is away, which is the part the engine models.
 *
 * `authorizationId` is the whole point: a setup that succeeds without
 * producing a chargeable instrument has achieved nothing.
 */
export interface InstrumentSetup {
  id: string;
  provider: ProviderId;
  providerSetupId: string;
  customerId: string | null;
  /** The stored instrument this produced. Null until it succeeds. */
  authorizationId: string | null;
  status: SetupStatus;
  providerStatus: string;
  /**
   * Whether the merchant intends to charge this with the customer present.
   *
   * Real providers treat the two differently: an off-session mandate needs
   * stronger consent up front precisely because nobody will be there to
   * approve the charge later.
   */
  usage: 'on_session' | 'off_session';
  channel: PaymentMethod | null;
  /**
   * Masked instrument fragments, exactly as [[Authorization]] stores them.
   * There is deliberately no field here that could hold a PAN or a CVV
   * (spec §29).
   */
  instrument: Metadata;
  failureCode: string | null;
  failureMessage: string | null;
  cancellationReason: string | null;
  metadata: Metadata;
  createdAt: string;
  updatedAt: string;
}

/**
 * A dedicated virtual account: a bank account number minted for one customer,
 * so money transferred into it is attributed to them automatically.
 *
 * Canonical rather than Paystack-specific -- Flutterwave and Kora both mint
 * the same thing, and the engine models it as "an inbound rail bound to a
 * customer" without knowing whose product it is.
 *
 * The account number is synthetic and belongs to no bank. Nothing in the
 * emulator can move real money into or out of it (spec §29).
 */
export interface DedicatedAccount {
  id: string;
  provider: ProviderId;
  providerAccountId: string;
  customerId: string;
  accountNumber: string;
  accountName: string;
  bankName: string;
  bankSlug: string;
  currency: string;
  active: boolean;
  assigned: boolean;
  metadata: Metadata;
  createdAt: string;
  updatedAt: string;
}

/**
 * A sellable thing a recurring price belongs to.
 *
 * Stripe separates the Product (what it is) from the Price (what it costs and
 * how often). Paystack folds both into a Plan, so `productId` is optional and
 * a Paystack plan simply has none.
 */
export interface Product {
  id: string;
  provider: ProviderId;
  providerProductId: string;
  name: string;
  description: string | null;
  active: boolean;
  metadata: Metadata;
  createdAt: string;
  updatedAt: string;
}

/** A recurring price. Canonical: Stripe and Flutterwave both have one. */
export interface Plan {
  id: string;
  provider: ProviderId;
  providerPlanCode: string;
  name: string;
  amount: number;
  currency: string;
  interval: PlanInterval;
  /**
   * How many intervals make one billing period.
   *
   * Stripe expresses "every three months" as `interval: month,
   * interval_count: 3`. Paystack has no equivalent and always uses 1.
   */
  intervalCount: number;
  /** The product this price belongs to, where the provider has products. */
  productId: string | null;
  description: string | null;
  /** How many invoices to raise before the subscription completes. 0 = forever. */
  invoiceLimit: number;
  sendInvoices: boolean;
  sendSms: boolean;
  active: boolean;
  metadata: Metadata;
  createdAt: string;
  updatedAt: string;
}

/**
 * A customer's ongoing commitment to a plan.
 *
 * `nextPaymentDate` is the load-bearing field: it is virtual-time ISO, and the
 * scheduler compares it against virtual time, which is what makes
 * `paybox time advance 1y` run a year of billing instantly and in order.
 */
export interface Subscription {
  id: string;
  provider: ProviderId;
  providerSubscriptionCode: string;
  customerId: string;
  /**
   * The plan that sets the billing cadence.
   *
   * A multi-item subscription has several prices but one cycle -- providers
   * require every price on a subscription to share an interval -- so this is
   * the first item's plan and the others are in [[SubscriptionItem]].
   */
  planId: string;
  /** The stored instrument each renewal debits. */
  authorizationId: string;
  status: SubscriptionStatus;
  providerStatus: string;
  /** The first item's quantity, kept for single-item subscriptions. */
  quantity: number;
  /** Sum over the items: each plan's amount times its quantity. */
  amount: number;
  currency: string;
  startDate: string;
  /**
   * When the *current* billing period began.
   *
   * Distinct from `startDate`, which is when the subscription began. Deriving
   * one from the other made `current_period_start` wrong on every renewal
   * after the first, and proration is computed against this window.
   */
  currentPeriodStart: string;
  /** Set while the subscription exists but has not billed yet. */
  trialStart: string | null;
  trialEnd: string | null;
  /** Null once the subscription stops renewing. */
  nextPaymentDate: string | null;
  invoiceLimit: number;
  /** How many invoices have been raised, for the `invoiceLimit` check. */
  invoiceCount: number;
  /** Paystack's token for the customer-facing management link. */
  emailToken: string;
  cancelledAt: string | null;
  metadata: Metadata;
  createdAt: string;
  updatedAt: string;
}

/**
 * One price on a subscription.
 *
 * A subscription with a base plan, a per-seat price and a metered add-on is
 * three of these against one billing cycle -- which is why an amount lives
 * here rather than only on the subscription, and why changing one mid-cycle is
 * what proration exists to settle.
 */
export interface SubscriptionItem {
  id: string;
  provider: ProviderId;
  providerItemId: string;
  subscriptionId: string;
  planId: string;
  quantity: number;
  /** Insertion order; the frozen clock gives every item one timestamp. */
  position: number;
  metadata: Metadata;
  createdAt: string;
  updatedAt: string;
}

/**
 * A bill.
 *
 * Usually one billing period of a subscription, linked to the payment that
 * settled it -- but `subscriptionId` is nullable because an invoice can also
 * be assembled by hand from [[InvoiceItem]]s and sent to a customer who has no
 * subscription at all.
 */
export interface Invoice {
  id: string;
  provider: ProviderId;
  providerInvoiceCode: string;
  /** Null for a standalone invoice raised against a customer directly. */
  subscriptionId: string | null;
  customerId: string;
  /** Null until the charge is attempted. */
  paymentId: string | null;
  amount: number;
  currency: string;
  status: InvoiceStatus;
  providerStatus: string;
  /** Why this invoice exists: a renewal, a manual bill, a plan change. */
  billingReason: string;
  /** How many times payment has been attempted. */
  attemptCount: number;
  /** Assigned at finalisation, as providers do. A draft has none. */
  number: string | null;
  periodStart: string;
  periodEnd: string;
  dueAt: string;
  paidAt: string | null;
  metadata: Metadata;
  createdAt: string;
  updatedAt: string;
}

/**
 * One line on an invoice.
 *
 * Needed the moment an invoice can be built by hand, and again the moment a
 * subscription can carry more than one price.
 *
 * `amount` is deliberately signed. A credit for unused time on a plan the
 * customer downgraded away from is a negative line, which is exactly how
 * proration arithmetic is supposed to work -- forcing it positive and
 * subtracting elsewhere is how that arithmetic goes wrong.
 *
 * `invoiceId` is null while the item is *pending*: raised by a mid-cycle
 * change and waiting to be swept onto whichever invoice comes next.
 */
export interface InvoiceItem {
  id: string;
  provider: ProviderId;
  providerItemId: string;
  customerId: string;
  /** Null while pending, waiting for the next invoice to sweep it up. */
  invoiceId: string | null;
  subscriptionId: string | null;
  planId: string | null;
  description: string | null;
  /** Signed total for this line. Negative is a credit. */
  amount: number;
  currency: string;
  quantity: number;
  unitAmount: number;
  periodStart: string;
  periodEnd: string;
  /** True for a line created by a mid-cycle change rather than a full period. */
  proration: boolean;
  /**
   * Insertion order, monotonic across all items.
   *
   * `createdAt` cannot carry it: under the frozen clock every line on an
   * invoice shares one timestamp, and an id tiebreak would render the lines
   * shuffled.
   */
  position: number;
  metadata: Metadata;
  createdAt: string;
  updatedAt: string;
}

/**
 * A marketplace participant that receives a share of transactions.
 *
 * Canonical: Stripe calls it a connected account, Flutterwave a subaccount.
 * The bank details are synthetic and nothing is ever settled to them for real.
 *
 * The onboarding fields exist because at Stripe an account is **not usable the
 * moment it is created**. It has to submit details first, and until it does,
 * `chargesEnabled` is false and `requirements` says what is missing. That gap
 * is the single most common thing a Connect integration gets wrong in
 * production, so the emulator models it rather than handing back an account
 * that works immediately. Paystack has no such lifecycle, and its adapter
 * creates subaccounts already enabled.
 */
export interface Subaccount {
  id: string;
  provider: ProviderId;
  providerSubaccountCode: string;
  businessName: string;
  settlementBank: string;
  accountNumber: string;
  /** Percentage of each transaction this subaccount keeps. */
  percentageCharge: number;
  description: string | null;
  primaryContactEmail: string | null;
  primaryContactName: string | null;
  primaryContactPhone: string | null;
  currency: string;
  active: boolean;
  /** How much of the relationship the platform owns. Null where unmodelled. */
  accountType: string | null;
  countryCode: string;
  /** False until onboarding completes: the account cannot accept payments. */
  chargesEnabled: boolean;
  /** False until onboarding completes: money cannot leave for a bank. */
  payoutsEnabled: boolean;
  detailsSubmitted: boolean;
  /** What the account still owes before it can transact. */
  requirements: Metadata;
  /** Which capabilities are active, e.g. `card_payments`, `transfers`. */
  capabilities: Metadata;
  metadata: Metadata;
  createdAt: string;
  updatedAt: string;
}

/** How a transaction is divided between subaccounts. */
export interface Split {
  id: string;
  provider: ProviderId;
  providerSplitCode: string;
  name: string;
  type: 'percentage' | 'flat';
  currency: string;
  /** Who absorbs the processing fee. */
  bearerType: 'subaccount' | 'account' | 'all-proportional' | 'all';
  bearerSubaccountId: string | null;
  active: boolean;
  entries: SplitEntry[];
  createdAt: string;
  updatedAt: string;
}

/** One subaccount's stake in a split. `share` is a percent or a flat amount. */
export interface SplitEntry {
  subaccountId: string;
  subaccountCode: string;
  share: number;
}

/**
 * One movement in the merchant's balance.
 *
 * Append-only, and the balance is a fold over it -- never a stored mutable
 * number. Same reasoning as the event log: a running total you can only
 * recompute is a total you can always audit, and one you cannot silently
 * corrupt with a missed update.
 */
export interface LedgerEntry {
  id: string;
  provider: ProviderId;
  currency: string;
  direction: 'credit' | 'debit';
  amount: number;
  reason: string;
  /** The payment, refund or transfer that caused the movement. */
  resourceId: string | null;
  /**
   * Whose money this is. Null means the platform's own balance.
   *
   * A marketplace is several pots, not one: the platform's, and one per
   * connected account. Every movement between them is two entries -- a debit
   * from one owner and a credit to another -- so the pair can always be
   * reconciled and neither can go missing on its own.
   */
  subaccountId: string | null;
  createdAt: string;
}

/**
 * A chargeback raised against a payment.
 *
 * The merchant has a deadline to respond; missing it is itself an outcome, so
 * `dueAt` is virtual-time ISO and a reminder is a scheduled job -- which makes
 * "what happens if nobody answers in time" a `time advance` away.
 */
export interface Dispute {
  id: string;
  provider: ProviderId;
  providerDisputeId: string;
  paymentId: string;
  customerId: string | null;
  /** What the payer is disputing, e.g. `fraud` or `chargeback`. */
  category: string;
  status: DisputeStatus;
  providerStatus: string;
  resolution: DisputeResolution | null;
  /** Amount under dispute; the refund raised on a merchant-accepted outcome. */
  refundAmount: number;
  currency: string;
  dueAt: string;
  resolvedAt: string | null;
  /** Merchant-supplied rebuttal, shaped by `DisputeEvidence`. */
  evidence: Metadata | null;
  message: string | null;
  metadata: Metadata;
  createdAt: string;
  updatedAt: string;
}

/**
 * An entry in the append-only event log (spec §8).
 *
 * The event log -- not the payment row -- is the source of truth for history.
 * The payment row is a projection updated in the same transaction as the
 * append, which is what makes the §23 timeline and webhook replay free rather
 * than three separate audit mechanisms.
 */
export interface PayboxEvent {
  id: string;
  type: string;
  provider: ProviderId;
  /** Canonical id of the subject (payment, refund, transfer...). */
  resourceId: string;
  resourceType:
    | 'payment'
    | 'refund'
    | 'transfer'
    | 'customer'
    | 'authorization'
    | 'setup'
    | 'subscription'
    | 'invoice'
    | 'dispute'
    | 'subaccount'
    | 'dedicated_account'
    /**
     * A provider's own resource that the engine has no model for, recorded
     * through `PaymentEngine.recordEvent` so its lifecycle still reaches the
     * event log and the webhook dispatcher. Bachs' checkout session is one: a
     * free checkout completes, and an unpaid one expires, with no payment
     * behind it at all.
     */
    | 'checkout'
    /** A Bachs currency conversion: a ledger movement with a lifecycle of its own. */
    | 'conversion'
    /** A business's connection to a Bachs app (OAuth), which can end. */
    | 'app_authorization'
    /** A Wise BYO-PSP settlement: funds received, and their allocation. */
    | 'settlement_allocation'
    /** A WeWire sub-customer's virtual account, and the deposits it receives. */
    | 'virtual_account';
  /** Monotonic per-resource, so replay ordering is total and stable. */
  sequence: number;
  data: Metadata;
  /** Populated for state transitions; null for informational events. */
  previousStatus: string | null;
  currentStatus: string | null;
  createdAt: string;
}
