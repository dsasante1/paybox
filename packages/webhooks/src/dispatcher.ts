import {
  PAYBOX_NOW_HEADER,
  PayboxError,
  type Clock,
  type ClockState,
  type IdFactory,
  type PayboxEvent,
  type ProviderId,
  type Random,
} from '@paybox/shared';
import type {
  EventBus,
  Job,
  JobResult,
  Storage,
  WebhookDelivery,
  WebhookEndpoint,
} from '@paybox/core';
import type {
  AttemptRecord,
  DeliveryTransport,
  ForcedOutcome,
  ResponseClassification,
  RetryPolicy,
  TransportResult,
  WebhookChaos,
  WebhookFormatter,
} from './types.js';
import { createRetryPolicy } from './retry.js';
import { UndiciTransport } from './transport.js';

export const WEBHOOK_DELIVERY_JOB = 'webhook.deliver';

/**
 * Options for re-sending something that was already sent once.
 *
 * Both default to today's behaviour. A provider whose own resend is a single
 * try -- Bachs: "A resend or a replay is a single try. We do not retry it." --
 * passes `maxAttempts: 1` from its adapter; paybox's own retry and replay
 * tooling passes nothing and keeps the full ladder.
 */
export interface ResendOptions {
  /** Cap the new delivery at this many attempts instead of the policy's. */
  maxAttempts?: number;
  /** Re-send only to these endpoints (replayEvent). */
  endpointIds?: string[];
  /**
   * Re-send only these provider event types (replayEvent). One canonical
   * event can be several provider events, and a provider's resend names one
   * of them.
   */
  eventTypes?: string[];
}

export interface DispatcherOptions {
  storage: Storage;
  clock: Clock;
  ids: IdFactory;
  random: Random;
  baseUrl: string;
  transport?: DeliveryTransport;
  retry?: RetryPolicy;
  timeoutMs?: number;
  logger?: { debug(m: string, x?: unknown): void; warn(m: string, x?: unknown): void };
  /**
   * The clock's mode and offset, when the clock can report them. Used only to
   * explain a rejection: a timestamped signature refused while virtual time
   * has left the wall clock is almost always the receiver's clock, not its
   * secret. Absent, no such hint is given.
   */
  clockState?: () => ClockState;
}

/**
 * How far virtual time may sit from the wall clock before a refused
 * timestamped signature earns a hint. Under the five-minute tolerance every
 * verifier here uses, so the hint appears before the failures can, not after.
 */
const CLOCK_DRIFT_HINT_MS = 60_000;

/**
 * The webhook engine (spec §9, §10, §41).
 *
 * Subscribes to the event bus, converts each canonical event into whatever the
 * provider's wire format is, persists one delivery row per matching endpoint,
 * and enqueues a job to actually send it. Nothing is sent inline: every send
 * is a scheduled job, so retries land on virtual time and `paybox time advance`
 * fires them instantly.
 */
export class WebhookDispatcher {
  readonly #storage: Storage;
  readonly #clock: Clock;
  readonly #ids: IdFactory;
  readonly #random: Random;
  readonly #baseUrl: string;
  readonly #transport: DeliveryTransport;
  readonly #retry: RetryPolicy;
  readonly #timeoutMs: number;
  readonly #logger: NonNullable<DispatcherOptions['logger']>;
  readonly #clockState: DispatcherOptions['clockState'];
  readonly #formatters = new Map<ProviderId, WebhookFormatter>();
  #chaos: WebhookChaos = {};

  constructor(options: DispatcherOptions) {
    this.#storage = options.storage;
    this.#clock = options.clock;
    this.#ids = options.ids;
    this.#random = options.random.fork('webhooks');
    this.#baseUrl = options.baseUrl;
    this.#transport = options.transport ?? new UndiciTransport();
    this.#retry =
      options.retry ?? createRetryPolicy({ jitter: () => this.#random.next() });
    this.#timeoutMs = options.timeoutMs ?? 10_000;
    this.#logger = options.logger ?? { debug: () => {}, warn: () => {} };
    this.#clockState = options.clockState;
  }

  register(formatter: WebhookFormatter): void {
    this.#formatters.set(formatter.provider, formatter);
  }

  /**
   * The ladder this provider's deliveries climb.
   *
   * A formatter may declare its own, because a published retry schedule is
   * provider behaviour like any other -- but only while retries are on at all.
   * Letting a formatter's policy survive the global switch would mean
   * `PAYBOX_WEBHOOK_RETRY=0` silently exempted whichever provider declared one.
   */
  #policyFor(provider: ProviderId): RetryPolicy {
    const own = this.#formatters.get(provider)?.retry;
    if (!own || !this.#retry.enabled) return this.#retry;
    return own;
  }

  /**
   * Whether the subscriber actually accepted this delivery.
   *
   * A 2xx is the answer for every provider but Tingg, which reads an
   * acknowledgement code out of the response *body* and retries until it sees
   * one. The formatter is consulted only once the HTTP layer has already
   * succeeded, so no formatter can mark a 500 or a timeout delivered.
   */
  #accepted(provider: ProviderId, result: TransportResult): boolean {
    const httpOk = result.status !== null && result.status >= 200 && result.status < 300;
    if (!httpOk) return false;
    const formatter = this.#formatters.get(provider);
    if (!formatter?.interpretResponse) return true;
    return formatter.interpretResponse({ status: result.status, body: result.body }) === 'delivered';
  }

  /**
   * What this attempt means: delivered, worth another try, or refused.
   *
   * A formatter that declares `classifyResponse` owns the whole decision.
   * Every other formatter gets the reading it always had -- accepted or
   * retried, never stopped -- so `stop` exists only where a provider asked
   * for it.
   */
  #classify(provider: ProviderId, result: TransportResult): ResponseClassification {
    const formatter = this.#formatters.get(provider);
    if (formatter?.classifyResponse) return formatter.classifyResponse(result);
    return this.#accepted(provider, result) ? 'delivered' : 'retry';
  }

  /**
   * Every secret that signs a delivery to this endpoint at `at`, the current
   * one first. Rotated-out secrets count until they expire, which is what
   * lets a provider sign with old and new together during an overlap.
   */
  #secretsFor(endpoint: WebhookEndpoint, at: number): string[] {
    const previous = (endpoint.previousSecrets ?? [])
      .filter((entry) => Date.parse(entry.expiresAt) > at)
      .map((entry) => entry.secret);
    return [endpoint.secret, ...previous];
  }

  attachTo(bus: EventBus): void {
    bus.onAny(async (event) => {
      await this.onEvent(event);
    });
  }

  setChaos(chaos: WebhookChaos): WebhookChaos {
    this.#chaos = { ...this.#chaos, ...chaos };
    return this.#chaos;
  }

  getChaos(): WebhookChaos {
    return { ...this.#chaos };
  }

  /**
   * Turn every chaos setting off.
   *
   * `setChaos` merges, which is right for adjusting one knob but gives no way
   * to get back to a clean slate. Without this, clearing meant knowing to send
   * each field back as null -- and a forced-failure setting left on by mistake
   * makes every later webhook fail for no visible reason.
   */
  resetChaos(): WebhookChaos {
    this.#chaos = {};
    return { ...this.#chaos };
  }

  /* ---------------------------------------------------------------- *
   * Fan-out
   * ---------------------------------------------------------------- */

  async onEvent(event: PayboxEvent, options: ResendOptions = {}): Promise<WebhookDelivery[]> {
    const formatter = this.#formatters.get(event.provider);
    if (!formatter) return [];

    const formatted = await formatter.format(event, {
      storage: this.#storage,
      baseUrl: this.#baseUrl,
    });
    // A null here is normal: not every canonical event maps to a provider
    // webhook. Paystack has no "payment.processing" webhook, for instance.
    if (!formatted) return [];

    // One canonical event can be several provider events. Each is matched
    // against endpoints and signed on its own, because they have different
    // event types and a subscriber may want only one of them.
    const webhooks = Array.isArray(formatted) ? formatted : [formatted];

    const created: WebhookDelivery[] = [];
    for (const webhook of webhooks) {
      if (options.eventTypes && !options.eventTypes.includes(webhook.eventType)) continue;
      const matched = await this.#storage.webhooks.endpointsFor(
        event.provider,
        webhook.eventType,
      );
      // A provider that takes its callback address per request narrows the
      // fan-out to the one URL this resource named. The adapter registers the
      // endpoint when it takes the request, so an empty result here means the
      // developer's URL was never recorded -- worth saying out loud, because
      // the symptom is a webhook that simply never arrives.
      const byUrl = webhook.deliverTo
        ? matched.filter((endpoint) => endpoint.url === webhook.deliverTo)
        : matched;
      const narrowed = webhook.endpointIds
        ? byUrl.filter((endpoint) => webhook.endpointIds?.includes(endpoint.id))
        : byUrl;
      const endpoints = options.endpointIds
        ? narrowed.filter((endpoint) => options.endpointIds?.includes(endpoint.id))
        : narrowed;
      if (endpoints.length === 0) {
        this.#logger.debug('No webhook endpoint matched', {
          provider: event.provider,
          eventType: webhook.eventType,
          ...(webhook.deliverTo ? { deliverTo: webhook.deliverTo } : {}),
        });
        continue;
      }

      // Serialise once per webhook. Everything downstream -- the signature,
      // the stored payload, the bytes on the wire, a later replay -- uses this
      // exact string.
      const rawBody = JSON.stringify(webhook.body);

      for (const endpoint of endpoints) {
        const copies = this.#chaos.duplicate ? 2 : 1;
        for (let copy = 0; copy < copies; copy++) {
          const timestamp = this.#clock.now();
          created.push(
            await this.#createAndSchedule(
              endpoint,
              event,
              webhook.eventType,
              rawBody,
              {
                ...(webhook.headers ?? {}),
                ...formatter.sign(rawBody, endpoint.secret, {
                  timestamp,
                  attempt: 0,
                  secrets: this.#secretsFor(endpoint, timestamp),
                  ...(webhook.variant !== undefined ? { variant: webhook.variant } : {}),
                }),
              },
              null,
              options.maxAttempts,
            ),
          );
        }
      }
    }
    return created;
  }

  async #createAndSchedule(
    endpoint: WebhookEndpoint,
    event: PayboxEvent,
    eventType: string,
    rawBody: string,
    headers: Record<string, string>,
    replayOf: string | null = null,
    maxAttemptsOverride?: number,
  ): Promise<WebhookDelivery> {
    const now = this.#clock.nowISO();
    const delivery: WebhookDelivery = {
      id: this.#ids.next('whd'),
      endpointId: endpoint.id,
      eventId: event.id,
      provider: endpoint.provider,
      eventType,
      url: endpoint.url,
      payload: rawBody,
      headers: {
        'content-type': 'application/json',
        'user-agent': 'paybox-emulator/0.1',
        ...headers,
      },
      status: 'pending',
      attempt: 0,
      maxAttempts: (() => {
        const policy = this.#policyFor(endpoint.provider);
        const ladder = policy.enabled ? policy.maxAttempts : 1;
        return maxAttemptsOverride !== undefined ? Math.min(ladder, maxAttemptsOverride) : ladder;
      })(),
      responseStatus: null,
      responseBody: null,
      errorMessage: null,
      durationMs: null,
      nextRetryAt: null,
      replayOfDeliveryId: replayOf,
      createdAt: now,
      updatedAt: now,
    };
    await this.#storage.webhooks.createDelivery(delivery);
    await this.#enqueue(delivery.id, this.#initialDelayMs());
    return delivery;
  }

  /**
   * Delay before the first attempt.
   *
   * Ordinarily just the configured latency. With `outOfOrder` on, each delivery
   * gets an independent random delay inside a window, which is what actually
   * reproduces the symptom developers need to handle: webhooks for a single
   * payment arriving in a different order than the events that produced them.
   */
  #initialDelayMs(): number {
    const base = this.#chaos.latencyMs ?? 0;
    if (!this.#chaos.outOfOrder) return base;
    return base + this.#random.int(0, 5_000);
  }

  async #enqueue(deliveryId: string, delayMs: number): Promise<Job> {
    const now = this.#clock.now();
    return this.#storage.jobs.enqueue({
      id: this.#ids.next('job'),
      kind: WEBHOOK_DELIVERY_JOB,
      payload: { deliveryId },
      status: 'ready',
      runAt: new Date(now + Math.max(0, delayMs)).toISOString(),
      attempt: 0,
      // The dispatcher owns the retry loop, not the scheduler: it needs to
      // record the attempt on the delivery row so the dashboard can show it.
      maxAttempts: 1,
      leaseExpiresAt: null,
      lastError: null,
      groupKey: `webhook:${deliveryId}`,
      createdAt: this.#clock.nowISO(),
      updatedAt: this.#clock.nowISO(),
    });
  }

  /* ---------------------------------------------------------------- *
   * Delivery
   * ---------------------------------------------------------------- */

  /** Scheduler handler for `webhook.deliver`. */
  handleJob = async (job: Job): Promise<JobResult> => {
    const deliveryId = String(job.payload.deliveryId ?? '');
    if (!deliveryId) return;
    await this.deliver(deliveryId);
  };

  async deliver(deliveryId: string): Promise<WebhookDelivery> {
    const delivery = await this.#storage.webhooks.deliveryById(deliveryId);
    if (!delivery) throw new PayboxError('not_found', `No webhook delivery ${deliveryId}.`);
    // All three are final. `failed` -- a provider refused the delivery -- has
    // to be here as much as `exhausted`: a job left in the queue from before
    // the refusal must not send it again.
    if (
      delivery.status === 'succeeded' ||
      delivery.status === 'exhausted' ||
      delivery.status === 'failed'
    ) {
      return delivery;
    }

    const formatter = this.#formatters.get(delivery.provider);
    let url = delivery.url;
    if (formatter?.followsEndpointChanges) {
      const endpoint = await this.#storage.webhooks.endpointById(delivery.endpointId);
      if (!endpoint || !endpoint.enabled) {
        return this.#storage.webhooks.updateDelivery(deliveryId, {
          status: 'failed',
          errorMessage: endpoint
            ? 'Endpoint is disabled; queued delivery stopped without sending.'
            : 'Endpoint was deleted; queued delivery stopped without sending.',
          nextRetryAt: null,
          updatedAt: this.#clock.nowISO(),
        });
      }
      url = endpoint.url;
    }

    await this.#storage.webhooks.updateDelivery(deliveryId, {
      status: 'delivering',
      // The row records where the request actually went.
      ...(url !== delivery.url ? { url } : {}),
      updatedAt: this.#clock.nowISO(),
    });

    const at = this.#clock.nowISO();
    const result = await this.#attempt({ ...delivery, url });
    const attempt = delivery.attempt + 1;
    const policy = this.#policyFor(delivery.provider);
    const verdict = this.#classify(delivery.provider, result);
    const updated = await this.#record(deliveryId, delivery, policy, verdict, result, attempt);
    await this.#afterAttempt(formatter, {
      delivery: updated,
      attemptNo: attempt,
      result,
      classification: verdict,
      at,
      url,
    });
    return updated;
  }

  /** Write the outcome of one attempt to the delivery row, scheduling a retry if one is due. */
  async #record(
    deliveryId: string,
    delivery: WebhookDelivery,
    policy: RetryPolicy,
    verdict: ResponseClassification,
    result: TransportResult,
    attempt: number,
  ): Promise<WebhookDelivery> {
    if (verdict === 'delivered') {
      return this.#storage.webhooks.updateDelivery(deliveryId, {
        status: 'succeeded',
        attempt,
        responseStatus: result.status,
        responseBody: result.body,
        errorMessage: null,
        durationMs: result.durationMs,
        nextRetryAt: null,
        updatedAt: this.#clock.nowISO(),
      });
    }

    // A refusal ends the delivery whatever is left of the ladder, and is told
    // apart from running out of attempts.
    if (verdict === 'stop') {
      return this.#storage.webhooks.updateDelivery(deliveryId, {
        status: 'failed',
        attempt,
        responseStatus: result.status,
        responseBody: result.body,
        errorMessage: result.error ?? this.#rejectionMessage(result, delivery.provider),
        durationMs: result.durationMs,
        nextRetryAt: null,
        updatedAt: this.#clock.nowISO(),
      });
    }

    const canRetry = policy.enabled && attempt < delivery.maxAttempts;
    if (!canRetry) {
      return this.#storage.webhooks.updateDelivery(deliveryId, {
        status: 'exhausted',
        attempt,
        responseStatus: result.status,
        responseBody: result.body,
        errorMessage: result.error ?? this.#rejectionMessage(result, delivery.provider),
        durationMs: result.durationMs,
        nextRetryAt: null,
        updatedAt: this.#clock.nowISO(),
      });
    }

    const delayMs = policy.backoff(attempt - 1);
    const nextRetryAt = new Date(this.#clock.now() + delayMs).toISOString();
    const updated = await this.#storage.webhooks.updateDelivery(deliveryId, {
      status: 'pending',
      attempt,
      responseStatus: result.status,
      responseBody: result.body,
      errorMessage: result.error ?? this.#rejectionMessage(result, delivery.provider),
      durationMs: result.durationMs,
      nextRetryAt,
      updatedAt: this.#clock.nowISO(),
    });
    await this.#enqueue(deliveryId, delayMs);
    return updated;
  }

  async #afterAttempt(
    formatter: WebhookFormatter | undefined,
    attempt: AttemptRecord,
  ): Promise<void> {
    if (!formatter?.afterAttempt) return;
    try {
      await formatter.afterAttempt(attempt, { storage: this.#storage, baseUrl: this.#baseUrl });
    } catch (error) {
      // The attempt already happened and is recorded; bookkeeping that fails
      // afterwards must not turn it into an error the scheduler retries.
      this.#logger.warn('afterAttempt hook failed', {
        deliveryId: attempt.delivery.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /**
   * Why a delivery was not accepted.
   *
   * "Endpoint responded 200" reads as a contradiction on a provider whose
   * acknowledgement lives in the body, and that is precisely the case a
   * developer needs the delivery log to explain.
   */
  #rejectionMessage(result: TransportResult, provider: ProviderId): string {
    const httpOk = result.status !== null && result.status >= 200 && result.status < 300;
    if (httpOk) {
      return `Endpoint responded ${result.status} but did not acknowledge the webhook.`;
    }
    const hint = this.#staleSignatureHint(result, provider);
    return `Endpoint responded ${result.status}.${hint ? ` ${hint}` : ''}`;
  }

  /**
   * Name the likely cause when a timestamped signature is refused under
   * shifted time.
   *
   * A receiver that checks signature freshness against its own wall clock
   * rejects a perfectly good signature once the emulator's clock is frozen or
   * advanced, and the 401 that follows reads like a wrong secret. Naming the
   * clock here is what keeps a developer from blaming the provider -- or
   * paybox -- for a bug in their own test setup.
   */
  #staleSignatureHint(result: TransportResult, provider: ProviderId): string | null {
    if (result.status === null || ![400, 401, 403].includes(result.status)) return null;
    if (!this.#formatters.get(provider)?.resignsPerAttempt) return null;

    const skew = this.#chaos.signatureSkewMs ?? 0;
    if (skew !== 0) {
      return (
        `Hint: webhook chaos is dating signatures ${skew < 0 ? 'in the past' : 'in the future'} ` +
        `(signatureSkewMs ${skew}); a refusal is the expected answer outside your tolerance.`
      );
    }
    const state = this.#clockState?.();
    if (!state) return null;
    const shifted = state.mode === 'frozen' || Math.abs(state.offsetMs) > CLOCK_DRIFT_HINT_MS;
    if (!shifted) return null;
    return (
      `Hint: this signature carries a timestamp and the emulator's clock is ` +
      `${state.mode === 'frozen' ? 'frozen' : 'advanced'}; a verifier that reads the wall ` +
      `clock will reject it as stale. Use the ${PAYBOX_NOW_HEADER} header as "now" in tests ` +
      `(docs/time.md, "Your app's clock").`
    );
  }

  /**
   * One request to a webhook URL that is not a delivery: not stored, not
   * retried, not subject to chaos. For a provider's check that a URL answers
   * (Bachs' `app.webhook_test` when an app is published). Goes through the
   * same transport, so a test's recording transport sees it, and carries the
   * same `x-paybox-now` as every delivery.
   */
  async probe(request: { url: string; body: string; headers: Record<string, string> }): Promise<TransportResult> {
    return this.#transport.send({
      url: request.url,
      body: request.body,
      headers: { 'content-type': 'application/json', ...request.headers, [PAYBOX_NOW_HEADER]: this.#clock.nowISO() },
      timeoutMs: this.#timeoutMs,
    });
  }

  async #attempt(delivery: WebhookDelivery): Promise<TransportResult> {
    const forced = this.#pickForcedOutcome();
    if (forced) return simulateOutcome(forced);

    return this.#transport.send({
      url: delivery.url,
      body: delivery.payload,
      headers: await this.#headersFor(delivery),
      timeoutMs: this.#timeoutMs,
    });
  }

  /**
   * The headers for one attempt.
   *
   * Stored headers are replayed as-is by default, which is what keeps a retry
   * byte-identical and the delivery log trustworthy. A formatter whose
   * signature covers a timestamp has to re-sign instead: Stripe generates a
   * fresh signature per attempt, and replaying a stale one would fail the
   * receiver's tolerance window -- a failure the emulator would have invented.
   *
   * Only the signature headers are recomputed; the payload and everything else
   * are untouched, so what the developer's app receives still matches what the
   * dashboard shows it was sent.
   */
  async #headersFor(delivery: WebhookDelivery): Promise<Record<string, string>> {
    // The emulator's notion of "now" travels with every attempt, so a test
    // can drive the receiving app's clock from the request it is handling
    // instead of reading the wall clock (docs/time.md). Computed per attempt
    // and never stored: a stored value would go stale on the first retry.
    const now = { [PAYBOX_NOW_HEADER]: this.#clock.nowISO() };

    const formatter = this.#formatters.get(delivery.provider);
    if (!formatter?.resignsPerAttempt) return { ...delivery.headers, ...now };

    const endpoint = await this.#storage.webhooks.endpointById(delivery.endpointId);
    // The endpoint can be deleted mid-flight; the stored headers are then the
    // best we have, and failing the attempt outright would be worse.
    if (!endpoint) return { ...delivery.headers, ...now };

    const timestamp = this.#clock.now();
    return {
      ...delivery.headers,
      ...now,
      ...formatter.sign(delivery.payload, endpoint.secret, {
        // `signatureSkewMs` dates the signature away from the attempt, to
        // exercise the receiver's tolerance window. Secret rotation still
        // follows the real instant: the skew is a fault in the signature,
        // not in which secrets are valid.
        timestamp: timestamp + (this.#chaos.signatureSkewMs ?? 0),
        attempt: delivery.attempt,
        secrets: this.#secretsFor(endpoint, timestamp),
      }),
    };
  }

  #pickForcedOutcome(): ForcedOutcome | null {
    if (this.#chaos.forceOutcome) return this.#chaos.forceOutcome;
    const rate = this.#chaos.failureRate ?? 0;
    if (rate > 0 && this.#random.chance(rate)) return 'http_500';
    return null;
  }

  /* ---------------------------------------------------------------- *
   * Manual control (spec §10)
   * ---------------------------------------------------------------- */

  /** Re-run an existing delivery in place: same row, one more attempt. */
  async retryNow(deliveryId: string): Promise<WebhookDelivery> {
    const delivery = await this.#storage.webhooks.deliveryById(deliveryId);
    if (!delivery) throw new PayboxError('not_found', `No webhook delivery ${deliveryId}.`);
    // A manual retry re-opens a finished delivery -- exhausted, or refused by
    // a provider that stops on some responses -- and grants one more attempt,
    // which is what a developer means by "try that again". This is paybox's
    // own tooling, so it does not follow any provider's resend rules.
    await this.#storage.webhooks.updateDelivery(deliveryId, {
      status: 'pending',
      maxAttempts: Math.max(delivery.maxAttempts, delivery.attempt + 1),
      nextRetryAt: this.#clock.nowISO(),
      updatedAt: this.#clock.nowISO(),
    });
    return this.deliver(deliveryId);
  }

  /**
   * Replay: a brand-new delivery carrying the identical signed payload.
   *
   * Distinct from retry because the developer's app should see it as a fresh
   * POST -- same body, new delivery row -- which is exactly what a provider's
   * "resend event" button does, and the thing that exposes missing idempotency
   * handling on their side.
   *
   * The signature is reused too, unless the provider's covers a timestamp, in
   * which case it is regenerated at send time like any other attempt.
   */
  async replay(deliveryId: string, options: ResendOptions = {}): Promise<WebhookDelivery> {
    const original = await this.#storage.webhooks.deliveryById(deliveryId);
    if (!original) throw new PayboxError('not_found', `No webhook delivery ${deliveryId}.`);
    const endpoint = await this.#storage.webhooks.endpointById(original.endpointId);
    if (!endpoint) {
      throw new PayboxError(
        'not_found',
        `Webhook endpoint ${original.endpointId} no longer exists.`,
      );
    }

    const now = this.#clock.nowISO();
    const replayDelivery: WebhookDelivery = {
      ...original,
      id: this.#ids.next('whd'),
      status: 'pending',
      attempt: 0,
      responseStatus: null,
      responseBody: null,
      errorMessage: null,
      durationMs: null,
      nextRetryAt: null,
      ...(options.maxAttempts !== undefined
        ? { maxAttempts: Math.min(original.maxAttempts, options.maxAttempts) }
        : {}),
      replayOfDeliveryId: original.id,
      createdAt: now,
      updatedAt: now,
    };
    await this.#storage.webhooks.createDelivery(replayDelivery);
    await this.#enqueue(replayDelivery.id, this.#chaos.latencyMs ?? 0);
    return replayDelivery;
  }

  /** Send the event again from scratch, re-formatting and re-signing it. */
  async replayEvent(eventId: string, options: ResendOptions = {}): Promise<WebhookDelivery[]> {
    const event = await this.#storage.events.byId(eventId);
    if (!event) throw new PayboxError('not_found', `No event ${eventId}.`);
    return this.onEvent(event, options);
  }
}

function simulateOutcome(outcome: ForcedOutcome): TransportResult {
  switch (outcome) {
    case 'http_500':
      return { status: 500, body: 'Internal Server Error', durationMs: 5, error: null };
    case 'http_400':
      return { status: 400, body: 'Bad Request', durationMs: 5, error: null };
    case 'http_429':
      return { status: 429, body: 'Too Many Requests', durationMs: 5, error: null };
    case 'timeout':
      return { status: null, body: null, durationMs: 10_000, error: 'Request timed out.' };
    case 'connection_refused':
      return { status: null, body: null, durationMs: 1, error: 'Connection refused.' };
    case 'malformed_response':
      return { status: 200, body: '<<not json>>', durationMs: 5, error: null };
  }
}
