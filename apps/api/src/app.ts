import Fastify, { type FastifyInstance } from 'fastify';
import cors from '@fastify/cors';
import scalarApiReference from '@scalar/fastify-api-reference';
import { stripePlugin } from '@paybox/stripe';
import { flutterwavePlugin, flutterwaveV4Plugin } from '@paybox/flutterwave';
import { koraPlugin } from '@paybox/kora';
import { quiddpayPlugin } from '@paybox/quiddpay';
import { tinggPlugin } from '@paybox/tingg';
import { wewirePlugin } from '@paybox/wewire';
import { wisePlugin } from '@paybox/wise';
import { bachsErrorBody, bachsPlugin } from '@paybox/bachs';
import { paystackPlugin, fail } from '@paybox/paystack';
import { PAYBOX_NOW_HEADER } from '@paybox/shared';
import type { PayboxContext } from './context.js';
import { controlApiPlugin } from './control-api.js';
import { ssePlugin } from './sse.js';
import { idempotencyPlugin } from './idempotency.js';
import { networkPlugin } from './network.js';
import { buildOpenApiDocument } from './openapi.js';
import { renderDashboard } from './dashboard.js';

/**
 * Assembles the HTTP surface.
 *
 * Each provider is registered as an encapsulated Fastify plugin with its own
 * prefix, error handler, idempotency store and network-simulation hooks.
 * Encapsulation is the reason this is Fastify rather than Express: a provider
 * plugin's hooks and error serialiser apply to that provider's routes and
 * nothing else, which is spec §30's isolation requirement enforced by the
 * framework instead of by convention.
 */
export async function buildApp(context: PayboxContext): Promise<FastifyInstance> {
  const app = Fastify({
    logger: false,
    // Provider SDKs send bodies we must read byte-exactly for signatures, and
    // some send form-encoded checkout posts.
    bodyLimit: 2 * 1024 * 1024,
    trustProxy: false,
  });

  // Expose the clock header to a browser app; CORS hides custom headers
  // from scripts otherwise.
  await app.register(cors, { origin: true, exposedHeaders: [PAYBOX_NOW_HEADER] });

  // Every response says what time the emulator thinks it is, so a test can
  // keep the app's clock in step with a frozen or advanced one without a
  // second request (docs/time.md, "Your app's clock"). Added at the root, so
  // it reaches every provider scope and the control plane alike.
  app.addHook('onSend', async (_request, reply, payload) => {
    reply.header(PAYBOX_NOW_HEADER, context.clock.nowISO());
    // Opt-in: Node stamps `Date` from the wall clock, so after an advance a
    // response's body and its own Date header disagree by however far you
    // advanced. Off by default because it is a wall-clock header on a real
    // provider too, and some clients use it to estimate skew.
    if (context.config.http.virtualDate) {
      reply.header('date', new Date(context.clock.now()).toUTCString());
    }
    return payload;
  });

  // Tolerate a bodyless POST that still declares JSON. curl users and several
  // provider SDKs do this, and Fastify's default parser rejects it outright.
  app.addContentTypeParser(
    'application/json',
    { parseAs: 'string' },
    (_request, body, done) => {
      const text = (body as string).trim();
      if (text.length === 0) return done(null, {});
      try {
        done(null, JSON.parse(text));
      } catch (error) {
        done(error as Error);
      }
    },
  );

  app.addContentTypeParser(
    'application/x-www-form-urlencoded',
    { parseAs: 'string' },
    (_request, body, done) => {
      try {
        done(null, Object.fromEntries(new URLSearchParams(body as string)));
      } catch (error) {
        done(error as Error);
      }
    },
  );

  /* ------------------------- control plane ------------------------- */

  await app.register(controlApiPlugin, { context, prefix: '/api' });
  await app.register(ssePlugin, { context, prefix: '/api' });

  /* --------------------------- providers --------------------------- */

  if (context.config.providers.paystack?.enabled !== false) {
    await app.register(
      async (scope) => {
        await scope.register(networkPlugin, {
          simulator: context.network,
          errorBody: (status) =>
            fail(
              status === 429
                ? 'Too many requests'
                : 'The provider is temporarily unavailable (simulated by paybox).',
            ),
        });
        await scope.register(idempotencyPlugin, {
          storage: context.storage,
          clock: context.clock,
          provider: 'paystack',
        });
        await scope.register(paystackPlugin, {
          engine: context.engine,
          simulator: context.simulator,
          subscriptions: context.subscriptions,
          transferFee: context.config.balance.transferFee,
          storage: context.storage,
          clock: context.clock,
          ids: context.ids,
          baseUrl: context.baseUrl,
          basePath: '/paystack',
          allowAnyKey: context.config.security.allowAnyKey,
          autoAdvance: context.config.simulation.autoAdvance,
          autoAdvanceDelayMs: context.config.simulation.autoAdvanceDelayMs,
        });
      },
      { prefix: '/paystack' },
    );
  }

  if (context.config.providers.stripe?.enabled !== false) {
    await app.register(
      async (scope) => {
        await scope.register(networkPlugin, {
          simulator: context.network,
          // Stripe's envelope, not Paystack's. Answering a Stripe client in
          // the wrong shape is exactly the confusion encapsulation prevents.
          errorBody: (status) => ({
            error: {
              type: status === 429 ? 'invalid_request_error' : 'api_error',
              message:
                status === 429
                  ? 'Too many requests'
                  : 'The provider is temporarily unavailable (simulated by paybox).',
              ...(status === 429 ? { code: 'rate_limit' } : {}),
            },
          }),
        });
        await scope.register(idempotencyPlugin, {
          storage: context.storage,
          clock: context.clock,
          provider: 'stripe',
        });
        await scope.register(stripePlugin, {
          engine: context.engine,
          simulator: context.simulator,
          subscriptions: context.subscriptions,
          storage: context.storage,
          clock: context.clock,
          ids: context.ids,
          baseUrl: context.baseUrl,
          basePath: '/stripe',
          allowAnyKey: context.config.security.allowAnyKey,
          autoAdvance: context.config.simulation.autoAdvance,
          autoAdvanceDelayMs: context.config.simulation.autoAdvanceDelayMs,
        });
      },
      { prefix: '/stripe' },
    );
  }

  if (context.config.providers.flutterwave?.enabled !== false) {
    await app.register(
      async (scope) => {
        await scope.register(networkPlugin, {
          simulator: context.network,
          // Flutterwave's envelope, not another provider's. Answering a
          // Flutterwave client in the wrong shape is exactly the confusion
          // this encapsulation prevents.
          errorBody: (status) => ({
            status: 'error',
            message:
              status === 429
                ? 'Too many requests'
                : 'The provider is temporarily unavailable (simulated by paybox).',
            data: null,
          }),
        });
        await scope.register(idempotencyPlugin, {
          storage: context.storage,
          clock: context.clock,
          provider: 'flutterwave',
        });
        await scope.register(flutterwavePlugin, {
          engine: context.engine,
          simulator: context.simulator,
          subscriptions: context.subscriptions,
          storage: context.storage,
          clock: context.clock,
          ids: context.ids,
          baseUrl: context.baseUrl,
          basePath: '/flutterwave',
          encryptionKey: context.flutterwaveKeys.encryptionKey,
          allowAnyKey: context.config.security.allowAnyKey,
          autoAdvance: context.config.simulation.autoAdvance,
          autoAdvanceDelayMs: context.config.simulation.autoAdvanceDelayMs,
        });
      },
      { prefix: '/flutterwave' },
    );
  }

  if (context.config.providers.flutterwave?.enabled !== false) {
    // v4 is a second, genuinely different API from the same provider, so it
    // gets its own encapsulated scope: OAuth instead of API keys, a different
    // error envelope, and its own not-found handler.
    await app.register(
      async (scope) => {
        await scope.register(networkPlugin, {
          simulator: context.network,
          errorBody: (status) => ({
            status: 'failed',
            error: {
              type: status === 429 ? 'TOO_MANY_REQUESTS' : 'SERVER_ERROR',
              code: status === 429 ? '10429' : '10500',
              message:
                status === 429
                  ? 'Too many requests'
                  : 'The provider is temporarily unavailable (simulated by paybox).',
            },
          }),
        });
        await scope.register(idempotencyPlugin, {
          storage: context.storage,
          clock: context.clock,
          provider: 'flutterwave',
        });
        await scope.register(flutterwaveV4Plugin, {
          engine: context.engine,
          simulator: context.simulator,
          storage: context.storage,
          clock: context.clock,
          ids: context.ids,
          baseUrl: context.baseUrl,
          basePath: '/flutterwave/v4',
          credentials: context.flutterwaveV4,
          allowAnyKey: context.config.security.allowAnyKey,
        });
      },
      { prefix: '/flutterwave/v4' },
    );
  }

  if (context.config.providers.kora?.enabled !== false) {
    await app.register(
      async (scope) => {
        await scope.register(networkPlugin, {
          simulator: context.network,
          // Kora's envelope: a boolean status, unlike Flutterwave's string.
          errorBody: (status) => ({
            status: false,
            message:
              status === 429
                ? 'Too many requests'
                : 'The provider is temporarily unavailable (simulated by paybox).',
            data: null,
          }),
        });
        await scope.register(idempotencyPlugin, {
          storage: context.storage,
          clock: context.clock,
          provider: 'kora',
        });
        await scope.register(koraPlugin, {
          engine: context.engine,
          simulator: context.simulator,
          storage: context.storage,
          clock: context.clock,
          ids: context.ids,
          baseUrl: context.baseUrl,
          basePath: '/kora',
          secretKey: context.koraKeys.secretKey,
          allowAnyKey: context.config.security.allowAnyKey,
          autoAdvance: context.config.simulation.autoAdvance,
          autoAdvanceDelayMs: context.config.simulation.autoAdvanceDelayMs,
        });
      },
      { prefix: '/kora' },
    );
  }

  if (context.config.providers.quiddpay?.enabled !== false) {
    await app.register(
      async (scope) => {
        await scope.register(networkPlugin, {
          simulator: context.network,
          // Quid's coded envelope. `error.code` is the field its documentation
          // tells clients to branch on, and `RATE_LIMITED` and
          // `PROVIDER_RAIL_UNAVAILABLE` are both members of the published
          // `MerchantErrorCode` list — so a simulated outage stays inside the
          // contract rather than inventing a code beside it.
          errorBody: (status) => ({
            error: {
              code: status === 429 ? 'RATE_LIMITED' : 'PROVIDER_RAIL_UNAVAILABLE',
              message:
                status === 429
                  ? 'Too many requests'
                  : 'The provider is temporarily unavailable (simulated by paybox).',
            },
          }),
        });
        await scope.register(idempotencyPlugin, {
          storage: context.storage,
          clock: context.clock,
          provider: 'quiddpay',
        });
        await scope.register(quiddpayPlugin, {
          engine: context.engine,
          simulator: context.simulator,
          storage: context.storage,
          clock: context.clock,
          ids: context.ids,
          baseUrl: context.baseUrl,
          basePath: '/quiddpay',
          allowAnyKey: context.config.security.allowAnyKey,
          cashDeposits: context.config.providers.quiddpay?.cashDeposits === true,
        });
      },
      { prefix: '/quiddpay' },
    );
  }

  if (context.config.providers.tingg?.enabled !== false) {
    await app.register(
      async (scope) => {
        await scope.register(networkPlugin, {
          simulator: context.network,
          // Tingg's checkout envelope. `status.status_code` is the field its
          // own samples branch on, and 500 is its published code for a
          // platform-side failure -- so a simulated outage stays inside the
          // documented list rather than inventing a code beside it.
          errorBody: (status) => ({
            status: {
              status_code: 500,
              status_description:
                status === 429
                  ? 'Too many requests'
                  : 'The provider is temporarily unavailable (simulated by paybox).',
            },
          }),
        });
        // No `idempotencyPlugin`: Tingg publishes no idempotency header. Its
        // replay protection is `merchant_transaction_id` on checkout and
        // `payerTransactionID` on a payout, both unique by contract, and the
        // adapter enforces each itself. Same reasoning as WeWire and Wise.
        await scope.register(tinggPlugin, {
          engine: context.engine,
          simulator: context.simulator,
          storage: context.storage,
          clock: context.clock,
          ids: context.ids,
          baseUrl: context.baseUrl,
          basePath: '/tingg',
          credentials: context.tinggKeys,
          allowAnyKey: context.config.security.allowAnyKey,
          autoAdvance: context.config.simulation.autoAdvance,
          autoAdvanceDelayMs: context.config.simulation.autoAdvanceDelayMs,
          transferFee: context.config.balance.transferFee,
        });
      },
      { prefix: '/tingg' },
    );
  }

  if (context.config.providers.wewire?.enabled !== false) {
    await app.register(
      async (scope) => {
        await scope.register(networkPlugin, {
          simulator: context.network,
          // WeWire's structured envelope. `success: false` is the field its
          // own docs tell clients to branch on, so a simulated outage has to
          // carry it or the client would read the failure as a success.
          errorBody: (status) => ({
            success: false,
            error: {
              code: status === 429 ? 'RATE_LIMIT_EXCEEDED' : 'INTEGRATION_UNAVAILABLE',
              message:
                status === 429
                  ? 'Too many requests'
                  : 'The provider is temporarily unavailable (simulated by paybox).',
              statusCode: status,
            },
          }),
        });
        // No `idempotencyPlugin` here on purpose: WeWire takes its
        // idempotency key as a **body field** on three endpoints rather than
        // as a header on all of them, so the adapter handles it itself. See
        // the note in providers/wewire/src/routes.ts.
        await scope.register(wewirePlugin, {
          engine: context.engine,
          simulator: context.simulator,
          storage: context.storage,
          clock: context.clock,
          ids: context.ids,
          random: context.random,
          baseUrl: context.baseUrl,
          basePath: '/wewire',
          allowAnyKey: context.config.security.allowAnyKey,
          autoAdvance: context.config.simulation.autoAdvance,
          autoAdvanceDelayMs: context.config.simulation.autoAdvanceDelayMs,
          autoApproveSubCustomers: context.config.providers.wewire?.autoApproveSubCustomers === true,
        });
      },
      { prefix: '/wewire' },
    );
  }

  if (context.config.providers.wise?.enabled !== false) {
    await app.register(
      async (scope) => {
        await scope.register(networkPlugin, {
          simulator: context.network,
          // Wise's envelope: a timestamp and an array of coded errors.
          errorBody: (status) => ({
            timestamp: context.clock.nowISO(),
            errors: [
              {
                code: status === 429 ? 'TOO_MANY_REQUESTS' : 'unexpected.error',
                message:
                  status === 429
                    ? 'Too many requests'
                    : 'The provider is temporarily unavailable (simulated by paybox).',
              },
            ],
          }),
        });
        // No `idempotencyPlugin`: Wise's idempotency key is
        // `customerTransactionId`, a body field on `POST /transfers` alone,
        // so the adapter handles it. Same reasoning as WeWire.
        await scope.register(wisePlugin, {
          engine: context.engine,
          storage: context.storage,
          clock: context.clock,
          ids: context.ids,
          baseUrl: context.baseUrl,
          basePath: '/wise',
          hmacSecret: context.wiseKeys.hmacSecret,
          warn: (event, meta) => context.logger.warn(event, meta),
          allowAnyKey: context.config.security.allowAnyKey,
          autoAdvance: context.config.simulation.autoAdvance,
          autoAdvanceDelayMs: context.config.simulation.autoAdvanceDelayMs,
        });
      },
      { prefix: '/wise' },
    );
  }

  if (context.config.providers.bachs?.enabled !== false) {
    await app.register(
      async (scope) => {
        await scope.register(networkPlugin, {
          simulator: context.network,
          // Bachs' flat error object; a simulated rate limit is its own
          // TOO_MANY_REQUESTS, which is what a client branches on.
          errorBody: (status) =>
            status === 429
              ? bachsErrorBody('TOO_MANY_REQUESTS', 'Rate limit exceeded. Retry after the time in Retry-After.')
              : bachsErrorBody(
                  'SERVICE_UNAVAILABLE',
                  'The service is temporarily unavailable (simulated by paybox).',
                ),
        });
        // No `idempotencyPlugin`: Bachs' Idempotency-Key covers POST and
        // PATCH only, expires after 24 hours and has an in-flight state, so
        // the adapter implements it. See providers/bachs/src/http.ts.
        await scope.register(bachsPlugin, {
          engine: context.engine,
          simulator: context.simulator,
          storage: context.storage,
          clock: context.clock,
          ids: context.ids,
          dispatcher: context.dispatcher,
          organizationId: context.bachsKeys.organizationId,
          baseUrl: context.baseUrl,
          basePath: '/bachs',
          allowAnyKey: context.config.security.allowAnyKey,
          subscriptionRecovery: context.config.bachs.subscriptionRecovery,
        });
      },
      { prefix: '/bachs' },
    );
  }

  /* --------------------------- docs & UI --------------------------- */

  app.get('/openapi.json', async () => buildOpenApiDocument(context));

  // The interactive reference (spec §44). The plugin ships Scalar's viewer
  // inside its own package and serves it from `/docs/js/scalar.js`, so
  // nothing loads from a CDN and the page works offline, like the dashboard.
  // It is handed the document above directly rather than a URL to fetch, so
  // it also renders under `app.inject()`, where nothing is listening.
  //
  // Declared as a dependency from the first commit and never registered:
  // until this, `/docs` served a pretty-printed JSON dump of the document.
  await app.register(scalarApiReference, {
    routePrefix: '/docs',
    configuration: {
      pageTitle: 'paybox API reference',
      content: () => buildOpenApiDocument(context),
    },
  });

  app.get('/dashboard', async (_request, reply) =>
    reply.type('text/html').send(renderDashboard(context)),
  );

  app.get('/', async (_request, reply) => reply.redirect('/dashboard'));

  return app;
}

