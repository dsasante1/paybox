import type { Storage } from '@paybox/core';

/**
 * Which schema version each Wise subscription asked for.
 *
 * A Wise subscription names `delivery.version`, and Wise then sends that
 * version of the event's payload. `transfers#state-change` publishes three:
 * `2.0.0`, `4.0.0`, and `4.1.0`, which adds `data.type` (docs.wise.com
 * changelog, 2026-11-23; the `eventTransfersStateChange` discriminator in the
 * 2026Q4 bundle, read 2026-12-04).
 *
 * The version lives in the provider's own key/value store, keyed by endpoint,
 * rather than on the endpoint row: it is Wise vocabulary, and an endpoint
 * registered through paybox's control API has none, in which case it keeps
 * receiving `2.0.0` exactly as it always has.
 */
export const DEFAULT_STATE_CHANGE_VERSION = '2.0.0';
export const STATE_CHANGE_VERSIONS = ['2.0.0', '4.0.0', '4.1.0'] as const;

/** `transfers#delivery-update` publishes one schema, per the guide's example. */
export const DELIVERY_UPDATE_VERSION = '4.0.0';

const key = (endpointId: string) => `subscription-version:${endpointId}`;

export async function recordSubscriptionVersion(
  storage: Storage,
  endpointId: string,
  version: string,
  now: string,
): Promise<void> {
  await storage.providerState.put('wise', key(endpointId), version, now);
}

export async function subscriptionVersion(storage: Storage, endpointId: string): Promise<string | null> {
  return storage.providerState.get('wise', key(endpointId));
}

export async function forgetSubscriptionVersion(storage: Storage, endpointId: string): Promise<void> {
  await storage.providerState.delete('wise', key(endpointId));
}
