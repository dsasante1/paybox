import type { PaymentEngine, Storage } from '@paybox/core';
import type { PayboxEvent } from '@paybox/shared';

/**
 * When and why a Stripe subscription was paused.
 *
 * `status_details.paused` reports both (2026-09-30.endive,
 * `subscriptions_resource_paused_status_details_public`). They are kept in
 * Stripe's own key/value state rather than on the subscription row, because
 * the row's metadata is the merchant's `metadata` and is echoed verbatim.
 */
export interface PauseRecord {
  at: string;
  /** `subscriptions_resource_paused_status_details_subscription.type`. */
  reason:
    | 'pause_requested'
    | 'first_payment_failure'
    | 'final_payment_failure'
    | 'trial_end_without_payment_method'
    | 'system';
}

const key = (subscriptionId: string) => `subscription-pause:${subscriptionId}`;

export async function readPause(storage: Storage, subscriptionId: string): Promise<PauseRecord | null> {
  const raw = await storage.providerState.get('stripe', key(subscriptionId));
  if (!raw) return null;
  try {
    return JSON.parse(raw) as PauseRecord;
  } catch {
    return null;
  }
}

export async function recordPause(
  storage: Storage,
  subscriptionId: string,
  record: PauseRecord,
): Promise<void> {
  await storage.providerState.put('stripe', key(subscriptionId), JSON.stringify(record), record.at);
}

export async function clearPause(storage: Storage, subscriptionId: string): Promise<void> {
  await storage.providerState.delete('stripe', key(subscriptionId));
}

/**
 * `payment_behavior: resume_on_payment_success`: the subscription stays paused
 * unless the resumption invoice is paid. paybox resumes and then, if that
 * first charge fails, pauses it again (`onResumeChargeFailed`). The marker
 * says which subscriptions are waiting on that first charge.
 */
const resumeKey = (subscriptionId: string) => `subscription-resume-on-success:${subscriptionId}`;

export async function markResumeOnSuccess(
  storage: Storage,
  subscriptionId: string,
  now: string,
): Promise<void> {
  await storage.providerState.put('stripe', resumeKey(subscriptionId), now, now);
}

export async function takeResumeOnSuccess(storage: Storage, subscriptionId: string): Promise<boolean> {
  const found = await storage.providerState.get('stripe', resumeKey(subscriptionId));
  if (found === null) return false;
  await storage.providerState.delete('stripe', resumeKey(subscriptionId));
  return true;
}

/**
 * Bus handlers that finish `resume_on_payment_success`, wired in
 * apps/api/src/context.ts. A failed first charge moves the subscription to
 * `attention`; for a subscription that resumed on success, that means it
 * goes back to `paused` instead. A paid invoice simply clears the marker.
 */
export class StripeResumeWatcher {
  readonly #storage: Storage;
  readonly #engine: PaymentEngine;
  readonly #now: () => string;

  constructor(deps: { storage: Storage; engine: PaymentEngine; now: () => string }) {
    this.#storage = deps.storage;
    this.#engine = deps.engine;
    this.#now = deps.now;
  }

  onSubscriptionAttention = async (event: PayboxEvent): Promise<void> => {
    if (event.provider !== 'stripe' || event.resourceType !== 'subscription') return;
    if (!(await takeResumeOnSuccess(this.#storage, event.resourceId))) return;
    await recordPause(this.#storage, event.resourceId, { at: this.#now(), reason: 'pause_requested' });
    await this.#engine.transitionSubscription(event.resourceId, 'paused');
  };

  onInvoicePaid = async (event: PayboxEvent): Promise<void> => {
    if (event.provider !== 'stripe' || event.resourceType !== 'invoice') return;
    const invoice = await this.#storage.invoices.byId(event.resourceId);
    if (invoice?.subscriptionId) await takeResumeOnSuccess(this.#storage, invoice.subscriptionId);
  };
}
