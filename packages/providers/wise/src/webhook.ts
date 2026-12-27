import { createHash } from 'node:crypto';
import type { PayboxEvent, Transfer } from '@paybox/shared';
import type {
  FormattedWebhook,
  FormatterContext,
  SigningContext,
  WebhookFormatter,
} from '@paybox/webhooks';
import { signWisePayload, WISE_DELIVERY_HEADER, WISE_SIGNATURE_HEADER } from './signature.js';
import { numericId } from './ids.js';
import { LOCAL_USER_ID, serializeTransfer } from './serializers.js';
import {
  DEFAULT_STATE_CHANGE_VERSION,
  DELIVERY_UPDATE_VERSION,
  STATE_CHANGE_VERSIONS,
  subscriptionVersion,
} from './webhook-versions.js';

import { ALLOCATION_STATE_EVENT, SETTLEMENT_FUNDS_EVENT } from './q4.js';

/** The canonical event the delivery-update simulation records. */
export const DELIVERY_UPDATE_EVENT = 'transfer.delivery_update';

/**
 * Canonical event -> Wise webhook.
 *
 * Verified against the Wise Platform API OpenAPI 3.1.0 document, version
 * `2026Q3`, and the event catalogue at
 * docs.wise.com/guides/developer/webhooks/event-handling (read 2026-08-29).
 *
 * Wise's event envelope is unlike the four before it. There is no top-level
 * `event` or `eventType` string naming what happened in the past tense.
 * Instead the subscription declares a `trigger_on` (`transfers#state-change`)
 * and every delivery carries `event_type`, a `schema_version`, and a `data`
 * block whose contents depend on the trigger. A consumer branches on
 * `data.current_state`, not on the event name — which is a genuinely
 * different integration shape and worth preserving.
 */
const TRANSFER_EVENTS = new Set([
  'transfer.processing',
  'transfer.successful',
  'transfer.failed',
  'transfer.reversed',
  'transfer.cancelled',
]);

export class WiseWebhookFormatter implements WebhookFormatter {
  readonly provider = 'wise' as const;

  /**
   * The signature covers the body alone — no timestamp, no delivery id — so
   * it is identical on every attempt and a retry can replay stored headers.
   *
   * That is true despite the signature being RSA rather than HMAC: what makes
   * a signature attempt-dependent is what it covers, not how it is computed.
   */
  readonly resignsPerAttempt = false;

  async format(
    event: PayboxEvent,
    context: FormatterContext,
  ): Promise<FormattedWebhook | FormattedWebhook[] | null> {
    if (event.resourceType === 'settlement_allocation') return this.#settlement(event);
    if (event.resourceType !== 'transfer') return null;
    const isDeliveryUpdate = event.type === DELIVERY_UPDATE_EVENT;
    if (!isDeliveryUpdate && !TRANSFER_EVENTS.has(event.type)) return null;

    const transfer = await context.storage.transfers.byId(event.resourceId);
    if (!transfer || transfer.provider !== this.provider) return null;

    if (isDeliveryUpdate) {
      return {
        eventType: 'transfers#delivery-update',
        body: this.#deliveryUpdate(transfer, event),
      };
    }

    // Each subscription receives the schema version it asked for, so the
    // endpoints are grouped by version and each group gets its own body.
    const endpoints = await context.storage.webhooks.endpointsFor(
      this.provider,
      'transfers#state-change',
    );
    const groups = new Map<string, string[]>();
    for (const endpoint of endpoints) {
      const stored = await subscriptionVersion(context.storage, endpoint.id);
      const version = (STATE_CHANGE_VERSIONS as readonly string[]).includes(stored ?? '')
        ? (stored as string)
        : DEFAULT_STATE_CHANGE_VERSION;
      groups.set(version, [...(groups.get(version) ?? []), endpoint.id]);
    }
    if (groups.size <= 1) {
      const [version] = groups.keys();
      return {
        // Wise's trigger name, which is also the subscription's `trigger_on`.
        eventType: 'transfers#state-change',
        body: this.#stateChange(transfer, event, version ?? DEFAULT_STATE_CHANGE_VERSION),
      };
    }
    return [...groups.entries()].map(([version, endpointIds]) => ({
      eventType: 'transfers#state-change',
      body: this.#stateChange(transfer, event, version),
      endpointIds,
    }));
  }

  /**
   * `transfers#delivery-update`: positive evidence about a payout's delivery,
   * which "does not include new transfer states" (docs.wise.com/guides/
   * product/send-money/tracking/delivery-statuses, read 2026-12-04). The
   * observation travels on the event, recorded by the simulation endpoint.
   */
  #deliveryUpdate(transfer: Transfer, event: PayboxEvent): Record<string, unknown> {
    const serialized = serializeTransfer(transfer);
    const data = event.data as Record<string, unknown>;
    return {
      schema_version: DELIVERY_UPDATE_VERSION,
      subscription_id: (transfer.metadata.subscription_id as string | undefined) ?? null,
      event_type: 'transfers#delivery-update',
      sent_at: event.createdAt,
      data: {
        resource: {
          type: 'transfer',
          id: numericId(transfer.id),
          profile_id: (transfer.metadata.profile_id as number | undefined) ?? LOCAL_USER_ID,
          account_id: serialized.targetAccount,
        },
        observation_id: data.observation_id,
        occurred_at: data.occurred_at,
        // "included only when Wise can identify the route authoritatively".
        ...(typeof data.scheme === 'string' ? { scheme: data.scheme } : {}),
        delivery_update_path: data.delivery_update_path,
        delivery_update: data.delivery_update,
        estimated_delivery_at: data.estimated_delivery_at ?? null,
      },
    };
  }

  /**
   * BYO-PSP: `settlement#funds-received` and `allocations#state-changed`, both
   * schema 4.0.0, the only version the 2026Q4 bundle publishes. q4.ts records
   * the event with everything the body needs.
   */
  #settlement(event: PayboxEvent): FormattedWebhook | null {
    const data = event.data as Record<string, unknown>;
    const envelope = (eventType: string, resource: Record<string, unknown>) => ({
      eventType,
      body: {
        schema_version: '4.0.0',
        subscription_id: null,
        event_type: eventType,
        sent_at: event.createdAt,
        data: { resource },
      },
    });
    if (event.type === SETTLEMENT_FUNDS_EVENT) {
      return envelope('settlement#funds-received', {
        id: data.notification,
        occurred_at: data.occurred_at,
        data: {
          amount: data.amount,
          currency: data.currency,
          clientKey: data.clientKey,
          paymentReference: data.paymentReference,
        },
      });
    }
    if (event.type === ALLOCATION_STATE_EVENT) {
      return envelope('allocations#state-changed', {
        id: data.notification,
        event_type: 'funds-allocation-state-change',
        occurred_at: data.occurred_at,
        data: {
          id: data.id,
          paymentReference: data.paymentReference,
          previousState: data.previousState,
          newState: data.newState,
          clientKey: data.clientKey,
        },
      });
    }
    return null;
  }

  #stateChange(transfer: Transfer, event: PayboxEvent, version: string): Record<string, unknown> {
    const serialized = serializeTransfer(transfer);
    const profileId = (transfer.metadata.profile_id as number | undefined) ?? LOCAL_USER_ID;

    return {
      data: {
        resource: {
          type: 'transfer',
          id: numericId(transfer.id),
          profile_id: profileId,
          account_id: serialized.targetAccount,
        },
        // The field a consumer is meant to branch on. Wise sends no past-tense
        // event name, so this is the only thing that says what happened.
        current_state: serialized.status,
        previous_state: previousState(event),
        occurred_at: transfer.updatedAt,
        // 4.1.0 "includes all 4.0.0 fields and adds data.type, which matches
        // type on the transfer" (docs.wise.com changelog, 2026-11-23).
        ...(version === '4.1.0' ? { type: serialized.type } : {}),
      },
      subscription_id: (transfer.metadata.subscription_id as string | undefined) ?? null,
      event_type: 'transfers#state-change',
      // The version the subscription asked for. 2.0.0 and 4.0.0 carry the
      // same fields; 4.1.0 adds `data.type`.
      schema_version: version,
      sent_at: transfer.updatedAt,
    };
  }

  /**
   * Wise's RSA signature.
   *
   * `X-Signature-SHA256` is a base64 RSA-SHA256 signature over the raw body,
   * and `X-Delivery-Id` a unique delivery UUID. Both confirmed at
   * docs.wise.com/guides/developer/webhooks/event-handling.
   *
   * The `secret` argument is ignored, and that is the point: Wise holds a
   * private key rather than sharing one, so there is nothing for the
   * subscriber to keep. `signature.ts` explains why paybox's keypair is
   * published rather than generated.
   */
  sign(rawBody: string, _secret: string, context: SigningContext): Record<string, string> {
    return {
      [WISE_SIGNATURE_HEADER]: signWisePayload(rawBody),
      // Derived from the body and the attempt so a retry of the same message
      // is distinguishable from the original -- which is what Wise's own
      // "view retry events" tooling assumes.
      [WISE_DELIVERY_HEADER]: deliveryId(rawBody, context.attempt),
    };
  }
}

function previousState(event: PayboxEvent): string | null {
  const from = (event.data as { from?: unknown } | undefined)?.from;
  return typeof from === 'string' ? from : null;
}

function deliveryId(rawBody: string, attempt: number): string {
  // Reuses the UUID derivation so the value is a well-formed v4-shaped UUID
  // and stable for the same body and attempt.
  return derivedDeliveryUuid(`${rawBody}:${attempt}`);
}

function derivedDeliveryUuid(input: string): string {
  // Kept local rather than in ids.ts, which is about resource ids.
  const hex = createHash('sha256').update(input).digest('hex');
  const version = `4${hex.slice(13, 16)}`;
  const variant = `${'89ab'[parseInt(hex[16] as string, 16) % 4]}${hex.slice(17, 20)}`;
  return [hex.slice(0, 8), hex.slice(8, 12), version, variant, hex.slice(20, 32)].join('-');
}
