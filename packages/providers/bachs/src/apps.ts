import { createHash, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Job, PaymentEngine, Storage } from '@paybox/core';
import { PayboxError, type Clock, type IdFactory } from '@paybox/shared';
import { applyConfiguration } from './accounts.js';
import type { Actor } from './actor.js';
import { appCodeLock, appConnectionLock, appLock, withLock } from './locks.js';
import { alnumId, hexId, signingSecret } from './ids.js';
import type { BachsState, StoredAccount, StoredEndpoint } from './state.js';
import { bachsState } from './state.js';
import {
  detailsOf,
  parseDetails,
  registerAppPublishingRoutes,
  visibilityOf,
  EMPTY_DETAILS,
  type AppDetails,
  type CheckResult,
  type Visibility,
} from './app-publishing.js';
import type { TransportResult } from '@paybox/webhooks';

/**
 * Bachs Apps: another business connects to your app with OAuth, and your app
 * then calls the API as that business with the permissions it approved.
 *
 * Read 2026-12-04: the OpenAPI document (`authorizeConnectApp`,
 * `exchangeConnectAppToken`, `revokeConnectAppToken`,
 * `getConnectAppServerMetadata`) and docs.bachs.io/apps/* (create an app,
 * connect a business, when a connection ends, OAuth endpoints, permissions)
 * and guides/webhooks/events/app-deauthorized.
 *
 * What paybox adds, because Bachs does these in its dashboard: registering an
 * app, the consent page a business approves on, and the business's own
 * "Disconnect". All three are emulator-only and live under `/paybox/` or on
 * the hosted consent page.
 *
 * The connected business is a Bachs account with no parent (`independent`):
 * not one of the platform's connected accounts, so `X-Account-Id` cannot
 * reach it, its events never go to the platform's connect endpoints, and only
 * an access token acts as it.
 */

const PROVIDER = 'bachs' as const;
export const BACHS_APP_EXPIRE_JOB = 'bachs.app.expire';

const REQUEST_TTL_MS = 10 * 60_000;
const CODE_TTL_MS = 10 * 60_000;
const ACCESS_TTL_S = 3600;
const CONNECTION_TTL_MS = 90 * 24 * 60 * 60_000;

/** Every permission, as `api-reference/permissions` lists them. */
const RESOURCES = [
  'payments',
  'customers',
  'payouts',
  'balance',
  'refunds',
  'disputes',
  'webhooks',
  'products',
  'discounts',
  'connected_accounts',
  'transfers',
  'virtual_accounts',
  'subscriptions',
] as const;
export const BACHS_PERMISSIONS: readonly string[] = [
  ...RESOURCES.flatMap((resource) => [`${resource}:read`, `${resource}:write`]),
  // "Quotes (Limited Access): quotes:read" has no write.
  'quotes:read',
];

/**
 * Which permission a route needs. "`resource:read`: Applies to GET requests.
 * `resource:write`: ... POST, PATCH, and DELETE. Write permission
 * automatically includes read." A route no permission covers is refused.
 */
const ROUTE_RESOURCES: ReadonlyArray<readonly [string, string]> = [
  ['/v1/payouts/schedules', 'balance'],
  ['/v1/conversions/quotes', 'quotes'],
  ['/v1/payments', 'payments'],
  ['/v1/checkout-sessions', 'payments'],
  ['/v1/charges', 'payments'],
  ['/v1/payment-methods', 'payments'],
  ['/v1/currencies', 'payments'],
  ['/v1/reference', 'payments'],
  ['/v1/misc', 'payments'],
  ['/v1/customers', 'customers'],
  ['/v1/payouts', 'payouts'],
  ['/v1/balances', 'balance'],
  ['/v1/balance_settings', 'balance'],
  ['/v1/conversions', 'balance'],
  ['/v1/refunds', 'refunds'],
  ['/v1/disputes', 'disputes'],
  ['/v1/utilities', 'disputes'],
  ['/v1/webhooks', 'webhooks'],
  ['/v1/products', 'products'],
  ['/v1/product-groups', 'products'],
  ['/v1/accounts', 'connected_accounts'],
  ['/v1/files', 'connected_accounts'],
  ['/v1/transfers', 'transfers'],
  ['/v1/platform_fees', 'transfers'],
  ['/v1/virtual-accounts', 'virtual_accounts'],
  ['/v1/subscriptions', 'subscriptions'],
];

export function requiredPermission(method: string, path: string): string | null {
  const match = ROUTE_RESOURCES.find(([prefix]) => path === prefix || path.startsWith(`${prefix}/`));
  if (!match) return null;
  return `${match[1]}:${method === 'GET' || method === 'HEAD' ? 'read' : 'write'}`;
}

/** "A `:write` permission includes `:read`." */
export function grants(scopes: readonly string[], needed: string): boolean {
  if (scopes.includes(needed)) return true;
  const [resource, level] = needed.split(':');
  return level === 'read' && scopes.includes(`${resource}:write`);
}

/** "Events need their read permission" (apps/reference/permissions). */
const EVENT_FAMILIES: ReadonlyArray<readonly [string, string]> = [
  ['collection.', 'payments:read'],
  ['checkout.', 'payments:read'],
  ['refund.', 'refunds:read'],
  ['payout_destination.', 'payouts:read'],
  ['payout.', 'payouts:read'],
  ['conversion.', 'balance:read'],
  ['customer.subscription.', 'subscriptions:read'],
  ['customer.', 'customers:read'],
  ['dispute.', 'disputes:read'],
  ['resolution_case.', 'disputes:read'],
  ['invoice.', 'invoices:read'],
  ['payment_method.', 'payment_methods:read'],
  ['account.', 'account:read'],
  ['capability.', 'account:read'],
  ['split_', 'splits:read'],
];

export function eventPermission(eventType: string): string | null {
  return EVENT_FAMILIES.find(([prefix]) => eventType.startsWith(prefix))?.[1] ?? null;
}

export interface StoredApp {
  clientId: string;
  name: string;
  secrets: string[];
  redirectUris: string[];
  scopes: string[];
  webhookUrl: string | null;
  webhookEvents: string[];
  status: 'active' | 'deleted' | 'suspended';
  createdAt: string;
  /** Absent on apps made before distribution existed: private. */
  visibility?: Visibility;
  details?: AppDetails;
  /** The last publishing checks, which "keep showing after a reload". */
  checks?: CheckResult[];
}

interface StoredAuthRequest {
  id: string;
  clientId: string;
  redirectUri: string;
  state: string;
  scopes: string[];
  challenge: string;
  expiresAt: string;
  decided: boolean;
}

interface StoredCode {
  clientId: string;
  account: string;
  scopes: string[];
  redirectUri: string;
  challenge: string;
  expiresAt: string;
  usedAt: string | null;
  connectionId: string | null;
}

export interface StoredConnection {
  id: string;
  clientId: string;
  account: string;
  scopes: string[];
  accessHash: string;
  accessExpiresAt: string;
  refreshHash: string;
  endpointId: string | null;
  endsAt: string;
  endedAt: string | null;
  endReason: string | null;
  createdAt: string;
}

const hash = (token: string) => createHash('sha256').update(token).digest('hex');

/** RFC 7636 S256: the unpadded base64url SHA-256 of the verifier. */
export function pkceChallenge(verifier: string): string {
  return createHash('sha256').update(verifier).digest('base64url');
}

class OAuthError extends Error {
  constructor(
    readonly status: number,
    readonly error: string,
    readonly description: string,
  ) {
    super(description);
  }
}

export class BachsApps {
  readonly #engine: PaymentEngine;
  readonly #storage: Storage;
  readonly #clock: Clock;
  readonly #ids: IdFactory;

  constructor(deps: { engine: PaymentEngine; storage: Storage; clock: Clock; ids: IdFactory }) {
    this.#engine = deps.engine;
    this.#storage = deps.storage;
    this.#clock = deps.clock;
    this.#ids = deps.ids;
  }

  /* ------------------------------- records ------------------------------- */

  async #get<T>(key: string): Promise<T | null> {
    const raw = await this.#storage.providerState.get(PROVIDER, key);
    return raw ? (JSON.parse(raw) as T) : null;
  }

  async #put(key: string, value: unknown, store: Storage = this.#storage): Promise<void> {
    await store.providerState.put(PROVIDER, key, JSON.stringify(value), this.#clock.nowISO());
  }

  async app(clientId: string): Promise<StoredApp | null> {
    return this.#get<StoredApp>(`app:${clientId}`);
  }

  async saveApp(app: StoredApp): Promise<void> {
    await this.#put(`app:${app.clientId}`, app);
  }

  /** Every app, deleted ones included. */
  async allApps(): Promise<StoredApp[]> {
    const rows = await this.#storage.providerState.listByPrefix(PROVIDER, 'app:');
    return rows.map((row) => JSON.parse(row.value) as StoredApp);
  }

  async connection(id: string): Promise<StoredConnection | null> {
    return this.#get<StoredConnection>(`app-conn:${id}`);
  }

  async connections(): Promise<StoredConnection[]> {
    const rows = await this.#storage.providerState.listByPrefix(PROVIDER, 'app-conn:');
    return rows.map((row) => JSON.parse(row.value) as StoredConnection);
  }

  async #saveConnection(connection: StoredConnection, store: Storage = this.#storage): Promise<void> {
    await this.#put(`app-conn:${connection.id}`, connection, store);
  }

  async saveRequest(request: StoredAuthRequest): Promise<void> {
    await this.#put(`app-request:${request.id}`, request);
  }

  async request(id: string): Promise<StoredAuthRequest | null> {
    return this.#get<StoredAuthRequest>(`app-request:${id}`);
  }

  async mintCode(input: Omit<StoredCode, 'usedAt' | 'connectionId' | 'expiresAt'>): Promise<string> {
    const code = this.#ids.token(43);
    await this.#put(`app-code:${hash(code)}`, {
      ...input,
      expiresAt: new Date(this.#clock.now() + CODE_TTL_MS).toISOString(),
      usedAt: null,
      connectionId: null,
    } satisfies StoredCode);
    return code;
  }

  /** An access token's live connection, or null if the token is not an app's. */
  async connectionForAccess(token: string): Promise<{ connection: StoredConnection | null; isAppToken: boolean }> {
    const id = await this.#storage.providerState.get(PROVIDER, `app-access:${hash(token)}`);
    if (id === null) return { connection: null, isAppToken: false };
    const connection = await this.connection(id);
    const live =
      connection &&
      connection.endedAt === null &&
      connection.accessHash === hash(token) &&
      this.#clock.nowISO() < connection.accessExpiresAt &&
      // A deleted or suspended app's tokens stop, whatever raced the end.
      (await this.app(connection.clientId))?.status === 'active';
    return { connection: live ? connection : null, isAppToken: true };
  }

  /* -------------------------- client authentication -------------------------- */

  /**
   * "HTTP Basic with client_id and the secret, or client_secret in the body.
   * Never both." Apps moved from Connect with Bachs may also use the owner's
   * secret key (`sk_sandbox_…`) "until their first call with a client secret".
   */
  async authenticateClient(
    request: FastifyRequest,
    body: Record<string, unknown>,
    allowOwnerKey: boolean,
  ): Promise<StoredApp> {
    const header = request.headers.authorization ?? '';
    const basic = /^Basic\s+(.+)$/i.exec(header);
    const bodySecret = typeof body.client_secret === 'string' ? body.client_secret : null;
    if (basic && bodySecret !== null) {
      throw new OAuthError(400, 'invalid_request', 'Send the client secret once: HTTP Basic or client_secret, not both.');
    }
    let clientId = typeof body.client_id === 'string' ? body.client_id : null;
    let secret = bodySecret;
    if (basic) {
      const decoded = Buffer.from(basic[1]!, 'base64').toString('utf8');
      const colon = decoded.indexOf(':');
      if (colon === -1) throw new OAuthError(401, 'invalid_client', 'The client could not be authenticated.');
      clientId = decodeURIComponent(decoded.slice(0, colon));
      secret = decodeURIComponent(decoded.slice(colon + 1));
    }
    const app = clientId ? await this.app(clientId) : null;
    if (!app || app.status !== 'active') {
      throw new OAuthError(401, 'invalid_client', 'The client could not be authenticated.');
    }
    if (secret !== null) {
      const ok = app.secrets.some(
        (candidate) =>
          candidate.length === secret.length && timingSafeEqual(Buffer.from(candidate), Buffer.from(secret)),
      );
      if (!ok) throw new OAuthError(401, 'invalid_client', 'The client could not be authenticated.');
      return app;
    }
    if (allowOwnerKey && /^Bearer\s+sk_sandbox_/i.test(header)) return app;
    throw new OAuthError(401, 'invalid_client', 'The client could not be authenticated.');
  }

  /* ------------------------------- the tokens ------------------------------- */

  #expiresIn(endsAt: string): number {
    const remaining = Math.floor((Date.parse(endsAt) - this.#clock.now()) / 1000);
    return Math.max(0, Math.min(ACCESS_TTL_S, remaining));
  }

  /**
   * New tokens for a connection, and its expiry rescheduled, as one write:
   * a crash can no longer leave tokens issued with no job to end the
   * connection after 90 days. `store` is the transaction this runs in.
   */
  async #issueAndSchedule(
    connection: StoredConnection,
    extraWrites?: (tx: Storage) => Promise<void>,
  ): Promise<{ access: string; refresh: string; connection: StoredConnection }> {
    return this.#storage.transaction(async (tx) => {
      await extraWrites?.(tx);
      const issued = await this.#issue(connection, tx);
      await this.#scheduleExpiry(issued.connection, tx);
      return issued;
    });
  }

  async #issue(
    connection: StoredConnection,
    store: Storage,
  ): Promise<{ access: string; refresh: string; connection: StoredConnection }> {
    const access = `sk_sandbox_${this.#ids.token(8)}_${this.#ids.token(43)}`;
    const refresh = this.#ids.token(43);
    const updated: StoredConnection = {
      ...connection,
      accessHash: hash(access),
      accessExpiresAt: new Date(this.#clock.now() + this.#expiresIn(connection.endsAt) * 1000).toISOString(),
      refreshHash: hash(refresh),
    };
    // The old access token's key is kept on purpose. An app's access token is
    // `sk_sandbox_`-shaped, so a token paybox forgot would pass the ordinary
    // key check and run as the platform. Kept, it is recognised and refused.
    if (connection.refreshHash) {
      // "Never send an old refresh token again. Bachs takes that as a stolen
      // token and ends the connection." Marked spent before it stops being
      // current, so a lookup in between always finds it one way or the other.
      await store.providerState.put(PROVIDER, `app-refresh-old:${connection.refreshHash}`, connection.id, this.#clock.nowISO());
      await store.providerState.delete(PROVIDER, `app-refresh:${connection.refreshHash}`);
    }
    await store.providerState.put(PROVIDER, `app-access:${updated.accessHash}`, updated.id, this.#clock.nowISO());
    await store.providerState.put(PROVIDER, `app-refresh:${updated.refreshHash}`, updated.id, this.#clock.nowISO());
    await this.#saveConnection(updated, store);
    return { access, refresh, connection: updated };
  }

  #tokenBody(issued: { access: string; refresh: string; connection: StoredConnection }) {
    return {
      account_id: issued.connection.account,
      livemode: false,
      token_type: 'Bearer',
      access_token: issued.access,
      refresh_token: issued.refresh,
      expires_in: this.#expiresIn(issued.connection.endsAt),
      scope: issued.connection.scopes.join(' '),
    };
  }

  async #scheduleExpiry(connection: StoredConnection, store: Storage): Promise<void> {
    const group = `bachs-app-connection:${connection.id}`;
    await store.jobs.cancelGroup(group);
    const now = this.#clock.nowISO();
    await store.jobs.enqueue({
      id: this.#ids.next('job'),
      kind: BACHS_APP_EXPIRE_JOB,
      payload: { connectionId: connection.id, endsAt: connection.endsAt },
      status: 'ready',
      runAt: connection.endsAt,
      attempt: 0,
      maxAttempts: 1,
      leaseExpiresAt: null,
      lastError: null,
      groupKey: group,
      createdAt: now,
      updatedAt: now,
    });
  }

  /** "A connection you do not refresh for 90 days ends." Superseded runs do nothing. */
  handleExpireJob = async (job: Job): Promise<void> => {
    const connection = await this.connection(String(job.payload.connectionId ?? ''));
    if (!connection || connection.endedAt !== null || connection.endsAt !== job.payload.endsAt) return;
    await this.end(connection, 'expired', String(job.payload.endsAt));
  };

  async exchangeCode(
    app: StoredApp,
    body: Record<string, unknown>,
    setUpWebhook: (app: StoredApp, account: string, scopes: string[]) => Promise<PreparedWebhook | null>,
  ): Promise<Record<string, unknown>> {
    const code = typeof body.code === 'string' ? body.code : '';
    const verifier = typeof body.code_verifier === 'string' ? body.code_verifier : '';
    const redirectUri = typeof body.redirect_uri === 'string' ? body.redirect_uri : '';
    if (!code || !verifier || !redirectUri) {
      throw new OAuthError(400, 'invalid_request', 'code, code_verifier and redirect_uri are required.');
    }
    // Held for the whole exchange: a double-submitted code must see the first
    // use, so the second "ends the connection" rather than making another.
    // The app's lock first (lock order: app -> app-code -> app-connection), so
    // a delete or suspend cannot land between the checks and the new
    // connection and miss it.
    return withLock(appLock(app.clientId), async () => {
      const current = await this.app(app.clientId);
      if (!current || current.status !== 'active') {
        throw new OAuthError(401, 'invalid_client', 'The client could not be authenticated.');
      }
      return withLock(appCodeLock(hash(code)), () => this.#exchange(current, code, verifier, redirectUri, setUpWebhook));
    });
  }

  async #exchange(
    app: StoredApp,
    code: string,
    verifier: string,
    redirectUri: string,
    setUpWebhook: (app: StoredApp, account: string, scopes: string[]) => Promise<PreparedWebhook | null>,
  ): Promise<Record<string, unknown>> {
    const key = `app-code:${hash(code)}`;
    const stored = await this.#get<StoredCode>(key);
    const invalid = () => new OAuthError(400, 'invalid_grant', 'The authorization code is not valid.');
    if (!stored || stored.clientId !== app.clientId) throw invalid();
    // "A code works once. Using it again ends the connection."
    if (stored.usedAt !== null) {
      const made = stored.connectionId ? await this.connection(stored.connectionId) : null;
      if (made) await this.end(made, 'app');
      throw invalid();
    }
    if (this.#clock.nowISO() >= stored.expiresAt) throw invalid();
    if (stored.redirectUri !== redirectUri || pkceChallenge(verifier) !== stored.challenge) throw invalid();

    // "A new approval for the same app and business replaces the old
    // connection and its webhook" -- the business re-approved, so `merchant`.
    for (const existing of await this.connections()) {
      if (existing.clientId === app.clientId && existing.account === stored.account && existing.endedAt === null) {
        await this.end(existing, 'merchant');
      }
    }

    // Prepared here (ids, secret, sequence), written inside the transaction
    // below with the connection, so a crash cannot leave an endpoint behind
    // that receives the business's events with no connection to own it.
    const webhook = await setUpWebhook(app, stored.account, stored.scopes);
    const now = this.#clock.nowISO();
    const connection: StoredConnection = {
      id: alnumId(this.#ids, 'cag', 24),
      clientId: app.clientId,
      account: stored.account,
      scopes: stored.scopes,
      accessHash: '',
      accessExpiresAt: now,
      refreshHash: '',
      endpointId: webhook?.id ?? null,
      endsAt: new Date(this.#clock.now() + CONNECTION_TTL_MS).toISOString(),
      endedAt: null,
      endReason: null,
      createdAt: now,
    };
    // The code marked used, the tokens and the 90-day expiry job commit
    // together: a crash between them can no longer leave a connection that
    // never ends, or a spent code with nothing to show for it.
    const issued = await this.#issueAndSchedule(connection, async (tx) => {
      await webhook?.write(tx);
      await this.#put(key, { ...stored, usedAt: now, connectionId: connection.id } satisfies StoredCode, tx);
    });
    return {
      ...this.#tokenBody(issued),
      // "The webhook fields come only when your app has a webhook URL, and
      // only in this response."
      ...(webhook ? { webhook_endpoint_id: webhook.id, webhook_signing_secret: webhook.secret } : {}),
    };
  }

  async refresh(app: StoredApp, body: Record<string, unknown>): Promise<Record<string, unknown>> {
    const token = typeof body.refresh_token === 'string' ? body.refresh_token : '';
    if (!token) throw new OAuthError(400, 'invalid_request', 'refresh_token is required.');
    const invalid = () => new OAuthError(400, 'invalid_grant', 'The refresh token is not valid.');
    const key = hash(token);
    const id =
      (await this.#storage.providerState.get(PROVIDER, `app-refresh:${key}`)) ??
      (await this.#storage.providerState.get(PROVIDER, `app-refresh-old:${key}`));
    if (id === null) throw invalid();
    // Checked and issued under the connection's lock, against the row as it
    // is now: a second refresh with the same token then finds it already
    // spent (and ends the connection, as a reused token does), and an end
    // that raced it is not overwritten by a stale copy.
    const outcome = await withLock(appConnectionLock(id), async () => {
      if ((await this.#storage.providerState.get(PROVIDER, `app-refresh-old:${key}`)) !== null) return 'reused' as const;
      const connection = await this.connection(id);
      if (
        !connection ||
        connection.clientId !== app.clientId ||
        connection.endedAt !== null ||
        connection.refreshHash !== key
      ) {
        throw invalid();
      }
      // "Each refresh moves the connection's end to 90 days from now."
      const extended = { ...connection, endsAt: new Date(this.#clock.now() + CONNECTION_TTL_MS).toISOString() };
      const issued = await this.#issueAndSchedule(extended);
      return this.#tokenBody(issued);
    });
    if (outcome === 'reused') {
      // "Never send an old refresh token again. Bachs takes that as a stolen
      // token and ends the connection." Outside the lock: end takes it.
      const connection = await this.connection(id);
      if (connection && connection.clientId === app.clientId) await this.end(connection, 'app');
      throw invalid();
    }
    return outcome;
  }

  /** "Answers 200 even when the token is unknown, already revoked, or belongs to another app." */
  async revoke(app: StoredApp, token: string): Promise<void> {
    const ids = [
      await this.#storage.providerState.get(PROVIDER, `app-refresh:${hash(token)}`),
      await this.#storage.providerState.get(PROVIDER, `app-access:${hash(token)}`),
    ];
    for (const id of ids) {
      const connection = id ? await this.connection(id) : null;
      if (connection && connection.clientId === app.clientId) await this.end(connection, 'app');
    }
  }

  /**
   * End a connection. "Each time, your webhook receives app.deauthorized
   * first. Then the access and refresh tokens and your webhook for that
   * business stop." The endpoint is narrowed to `app.deauthorized` rather
   * than removed, so that last event and its retries still go out.
   */
  async end(
    connection: StoredConnection,
    reason: 'merchant' | 'app' | 'expired' | 'deleted' | 'suspended',
    /**
     * The end date the caller decided on (the expiry job's). Re-checked under
     * the lock: a refresh that moved the end meanwhile wins, and the
     * connection it just extended is not ended.
     */
    ifEndsAt?: string,
  ): Promise<void> {
    return withLock(appConnectionLock(connection.id), () => this.#end(connection.id, reason, ifEndsAt));
  }

  async #end(
    connectionId: string,
    reason: 'merchant' | 'app' | 'expired' | 'deleted' | 'suspended',
    ifEndsAt?: string,
  ): Promise<void> {
    const current = await this.connection(connectionId);
    if (!current || current.endedAt !== null) return;
    if (ifEndsAt !== undefined && current.endsAt !== ifEndsAt) return;
    // The event, the refresh key, the expiry job, the endpoint narrowing and
    // the connection's end commit as one: a crash part-way can no longer leave
    // a live connection with no expiry, or send app.deauthorized for a
    // connection that keeps working. The event still goes out after commit.
    await this.#engine.recordEvent({
      provider: PROVIDER,
      type: 'app.deauthorized',
      resourceType: 'app_authorization',
      resourceId: current.id,
      data: {
        connection: current.id,
        account: current.account,
        app: current.clientId,
        reason,
        endpoint: current.endpointId,
      },
      apply: async (tx) => {
        // The access token's key stays, for the reason in #issue: an ended
        // token must still be known as an app's, or it would pass as a
        // platform key.
        await tx.providerState.delete(PROVIDER, `app-refresh:${current.refreshHash}`);
        await tx.jobs.cancelGroup(`bachs-app-connection:${current.id}`);
        if (current.endpointId) {
          await tx.webhooks.updateEndpoint(current.endpointId, {
            eventTypes: ['app.deauthorized'],
            updatedAt: this.#clock.nowISO(),
          });
        }
        await this.#saveConnection({ ...current, endedAt: this.#clock.nowISO(), endReason: reason }, tx);
      },
    });
  }

  /** The actor an access token runs as: the business it was approved for. */
  async actorFor(connection: StoredConnection, state: BachsState): Promise<Actor> {
    const account = await state.accounts.get(connection.account);
    if (!account) throw new PayboxError('authentication_failed', 'Invalid API key', { details: { bachsCode: 'UNAUTHORIZED' } });
    return { account, id: account.id, pot: account.engineId };
  }
}

/**
 * An app's webhook endpoint, decided but not yet written: the code exchange
 * writes it inside the transaction that creates the connection.
 */
export interface PreparedWebhook {
  id: string;
  secret: string;
  write: (tx: Storage) => Promise<void>;
}

/* ----------------------------------- routes ----------------------------------- */

export interface AppRouteDeps {
  apps: BachsApps;
  engine: PaymentEngine;
  storage: Storage;
  state: BachsState;
  clock: Clock;
  ids: IdFactory;
  baseUrl: string;
  basePath: string;
  /** The platform's own key check: emulator-only app management needs it. */
  authenticate: (request: FastifyRequest) => string;
  /** The platform's organization id, for the publishing test event. */
  organizationId: string;
  /** A one-off signed request to a webhook URL (the dispatcher's probe). */
  probe: (request: { url: string; body: string; headers: Record<string, string> }) => Promise<TransportResult>;
}

function sendOAuthError(reply: FastifyReply, error: unknown): FastifyReply {
  if (error instanceof OAuthError) {
    return reply.status(error.status).send({ error: error.error, error_description: error.description });
  }
  throw error;
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
}

function page(title: string, body: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title><style>body{font:16px system-ui,sans-serif;max-width:34rem;margin:2rem auto;padding:0 1rem}label{display:block;margin:.75rem 0}input,select{display:block;width:100%;padding:.4rem;margin-top:.25rem}button{margin:1rem .5rem 0 0;padding:.5rem 1rem}.paybox{font-size:.8rem;color:#666}code{font-size:.9em}</style></head><body><h1>${title}</h1>${body}<p class="paybox">paybox's approval page. Bachs shows its own after the business signs in.</p></body></html>`;
}

/** A redirect to the app's callback, carrying `code` or `error`, and `state`. */
function callback(redirectUri: string, params: Record<string, string>): string {
  const url = new URL(redirectUri);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  return url.toString();
}

/**
 * What every app must satisfy, created or edited: "a name of 3 to 40
 * characters. It cannot contain 'Bachs'", up to ten callback addresses,
 * known permissions, and each webhook event's read permission.
 */
function validateCore(candidate: Pick<StoredApp, 'name' | 'redirectUris' | 'scopes' | 'webhookUrl' | 'webhookEvents'>): void {
  const { name, redirectUris, scopes, webhookUrl, webhookEvents } = candidate;
  const problem =
    name.length < 3 || name.length > 40 || /bachs/i.test(name)
      ? 'name: 3 to 40 characters, without "Bachs".'
      : redirectUris.length === 0 || redirectUris.length > 10
        ? 'redirect_uris: 1 to 10 callback addresses.'
        : scopes.length === 0 || !scopes.every((scope) => BACHS_PERMISSIONS.includes(scope))
          ? `scopes: one or more of ${BACHS_PERMISSIONS.join(', ')}.`
          : webhookEvents.length > 0 && !webhookUrl
            ? 'webhook_events needs webhook_url.'
            : webhookEvents.find((event) => {
                  const needed = eventPermission(event);
                  return needed !== null && !grants(scopes, needed);
                })
              ? 'webhook_events: each event needs its read permission among scopes.'
              : null;
  if (problem) {
    throw new PayboxError('validation_failed', problem, { details: { bachsCode: 'VALIDATION_ERROR' } });
  }
}

export function registerAppRoutes(fastify: FastifyInstance, deps: AppRouteDeps): void {
  const { apps, engine, storage, state, clock, ids } = deps;
  const origin = `${deps.baseUrl}${deps.basePath}`;

  /** Discovery (RFC 8414). No authentication. */
  fastify.get('/connect/oauth/.well-known/oauth-authorization-server', async (_request, reply) =>
    reply.send({
      issuer: `${origin}/connect/oauth`,
      authorization_endpoint: `${origin}/connect/oauth/authorize`,
      token_endpoint: `${origin}/v1/connect/oauth/token`,
      revocation_endpoint: `${origin}/v1/connect/oauth/revoke`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['client_secret_basic', 'client_secret_post'],
      scopes_supported: BACHS_PERMISSIONS,
    }),
  );

  /**
   * The business's browser starts here. "An unknown client_id or an
   * unregistered redirect_uri is refused without a redirect"; anything else
   * wrong goes back to the callback as an OAuth error.
   */
  fastify.get<{ Querystring: Record<string, string> }>('/connect/oauth/authorize', async (request, reply) => {
    const query = request.query ?? {};
    const app = query.client_id ? await apps.app(query.client_id) : null;
    if (!app || app.status !== 'active') {
      return reply.status(400).send({ error: 'invalid_client', error_description: 'The client is not valid.' });
    }
    if (!query.redirect_uri || !app.redirectUris.includes(query.redirect_uri)) {
      return reply
        .status(400)
        .send({ error: 'invalid_redirect_uri', error_description: 'The callback address is not registered.' });
    }
    const back = (error: string) =>
      reply.redirect(callback(query.redirect_uri!, { error, ...(query.state ? { state: query.state } : {}) }), 302);
    if (
      query.response_type !== 'code' ||
      !query.state ||
      !query.code_challenge ||
      query.code_challenge_method !== 'S256'
    ) {
      return back('invalid_request');
    }
    // "Leave out scope to ask for all your app's permissions."
    const scopes = query.scope ? query.scope.split(/\s+/).filter(Boolean) : app.scopes;
    if (!scopes.every((scope) => app.scopes.includes(scope))) return back('invalid_scope');
    if (query.webhook_url !== undefined && query.webhook_url !== app.webhookUrl) return back('invalid_request');

    const pending: StoredAuthRequest = {
      id: alnumId(ids, 'oar', 20),
      clientId: app.clientId,
      redirectUri: query.redirect_uri,
      state: query.state,
      scopes,
      challenge: query.code_challenge,
      expiresAt: new Date(clock.now() + REQUEST_TTL_MS).toISOString(),
      decided: false,
    };
    await apps.saveRequest(pending);

    const businesses = (await state.accounts.all()).filter((account) => account.independent && !account.closedAt);
    const options = [
      ...businesses.map(
        (account) =>
          `<option value="${escapeHtml(account.id)}">${escapeHtml(account.displayName ?? account.id)}</option>`,
      ),
      '<option value="new">A new sandbox business</option>',
    ].join('');
    const reasons = detailsOf(app).permissionReasons;
    const permissions = scopes
      .map(
        (scope) =>
          `<li><code>${escapeHtml(scope)}</code>${reasons[scope] ? ` <span>${escapeHtml(reasons[scope]!)}</span>` : ''}</li>`,
      )
      .join('');
    // "Unlisted and public apps show your business with a Verified business
    // mark"; a private one shows "This app is not published. Only install it
    // if you trust" the business that made it.
    const mark =
      visibilityOf(app) === 'private'
        ? `<p class="warning">This app is not published. Only install it if you trust the business that made it.</p>`
        : `<p class="verified">Verified business</p>`;
    const description = detailsOf(app).description;
    return reply.type('text/html').send(
      page(
        `Connect ${escapeHtml(app.name)}`,
        mark +
          (description ? `<p>${escapeHtml(description)}</p>` : '') +
          `<p>${escapeHtml(app.name)} asks to:</p><ul>${permissions}</ul>` +
          `<form method="post" action="${escapeHtml(`${deps.basePath}/connect/oauth/authorize/${pending.id}`)}">` +
          `<label>Business<select name="business">${options}</select></label>` +
          `<label>Name for a new business<input name="business_name" value="Sandbox business"></label>` +
          `<button name="decision" value="allow">Allow</button><button name="decision" value="cancel">Cancel</button></form>`,
      ),
    );
  });

  /** The approval page's own form. "Allow" sends a code; "Cancel" sends access_denied. */
  fastify.post<{ Params: { requestId: string }; Body: Record<string, string> }>(
    '/connect/oauth/authorize/:requestId',
    async (request, reply) => {
      const pending = await apps.request(request.params.requestId);
      if (!pending || pending.decided || clock.nowISO() >= pending.expiresAt) {
        return reply.status(400).type('text/html').send(page('This request has expired. Start again from the app.', ''));
      }
      await apps.saveRequest({ ...pending, decided: true });
      const body = request.body ?? {};
      if (body.decision !== 'allow') {
        return reply.redirect(callback(pending.redirectUri, { error: 'access_denied', state: pending.state }), 302);
      }
      let business = body.business && body.business !== 'new' ? await state.accounts.get(body.business) : null;
      if (business && !business.independent) business = null;
      if (!business) business = await createBusiness(body.business_name?.trim() || 'Sandbox business');
      const code = await apps.mintCode({
        clientId: pending.clientId,
        account: business.id,
        scopes: pending.scopes,
        redirectUri: pending.redirectUri,
        challenge: pending.challenge,
      });
      return reply.redirect(callback(pending.redirectUri, { code, state: pending.state }), 302);
    },
  );

  /** A business of its own on Bachs: no parent platform, ready to collect. */
  async function createBusiness(name: string): Promise<StoredAccount> {
    const id = alnumId(ids, 'acct', 16);
    const now = clock.nowISO();
    const email = `owner+${id.toLowerCase()}@sandbox.paybox.local`;
    const account: StoredAccount = {
      seq: await state.nextSeq(),
      id,
      engineId: '',
      parent: '',
      ownerUserId: hexId(ids, 'usr', 12),
      contactEmail: email,
      displayName: name,
      firstName: null,
      lastName: null,
      country: 'NG',
      entityType: 'company',
      phoneNumber: null,
      companyName: name,
      personas: [],
      capabilities: {},
      collector: 'bachs',
      balanceCurrencies: [],
      values: {},
      isActive: true,
      dashboard: 'full',
      dashboardFeatures: {},
      dashboardAccess: 'active',
      closedAt: null,
      closedReason: null,
      independent: true,
      createdAt: now,
      updatedAt: now,
    };
    applyConfiguration(account, { merchant: {}, recipient: {} }, 'create');
    const pot = await engine.createSubaccount({
      provider: PROVIDER,
      providerSubaccountCode: id,
      businessName: name,
      settlementBank: '',
      accountNumber: '',
      percentageCharge: 0,
      currency: 'USD',
      countryCode: account.country,
      primaryContactEmail: email,
      onboarded: true,
    });
    const stored = { ...account, engineId: pot.id };
    await state.accounts.put(stored);
    return stored;
  }

  /**
   * "When a business connects, Bachs sets up a signed webhook for that
   * business with these events", limited to what it approved: "its webhook
   * only gets the events those permissions allow". `app.deauthorized` always
   * comes.
   */
  async function setUpWebhook(app: StoredApp, account: string, scopes: string[]) {
    if (!app.webhookUrl) return null;
    const events = app.webhookEvents.filter((event) => {
      const needed = eventPermission(event);
      return needed === null || grants(scopes, needed);
    });
    const now = clock.nowISO();
    const endpoint = {
      id: hexId(ids, 'whe', 16),
      provider: PROVIDER,
      url: app.webhookUrl,
      secret: signingSecret(ids),
      enabled: true,
      eventTypes: [...events, 'app.deauthorized'],
      description: `${app.name} (app)`,
      previousSecrets: [],
      createdAt: now,
      updatedAt: now,
    };
    // The sequence number comes from the outer state's counter, before any
    // transaction: a counter built on the transaction's handle would start
    // from the stored value and could hand out a number twice.
    const stored: StoredEndpoint = {
      account,
      id: endpoint.id,
      seq: await state.nextSeq(),
      name: `${app.name} (app)`,
      eventSource: 'account',
      disabledAt: null,
      disabledReason: null,
    };
    return {
      id: endpoint.id,
      secret: endpoint.secret,
      write: async (tx: Storage) => {
        await tx.webhooks.createEndpoint(endpoint);
        await bachsState(tx, () => clock.nowISO()).endpoints.put(stored);
      },
    };
  }

  fastify.post<{ Body: Record<string, unknown> }>('/v1/connect/oauth/token', async (request, reply) => {
    const body = (request.body ?? {}) as Record<string, unknown>;
    try {
      const app = await apps.authenticateClient(request, body, true);
      if (typeof body.client_id === 'string' && body.client_id !== app.clientId) {
        throw new OAuthError(400, 'invalid_request', 'client_id does not match the authenticated client.');
      }
      if (body.grant_type === 'authorization_code') return reply.send(await apps.exchangeCode(app, body, setUpWebhook));
      if (body.grant_type === 'refresh_token') return reply.send(await apps.refresh(app, body));
      throw new OAuthError(400, 'invalid_request', 'grant_type must be authorization_code or refresh_token.');
    } catch (error) {
      return sendOAuthError(reply, error);
    }
  });

  fastify.post<{ Body: Record<string, unknown> }>('/v1/connect/oauth/revoke', async (request, reply) => {
    const body = (request.body ?? {}) as Record<string, unknown>;
    try {
      const app = await apps.authenticateClient(request, body, false);
      const token = typeof body.token === 'string' ? body.token : '';
      if (!token) throw new OAuthError(400, 'invalid_request', 'Send the token to revoke.');
      await apps.revoke(app, token);
      return reply.status(200).send();
    } catch (error) {
      return sendOAuthError(reply, error);
    }
  });

  /* --------------------------- emulator-only controls --------------------------- */

  /**
   * Register an app, as **Developer Portal → Apps → Create app** does. Not
   * Bachs surface. Body: `name`, `redirect_uris`, `scopes`, and optionally
   * `webhook_url` and `webhook_events`. The client secret is shown once.
   */
  fastify.post<{ Body: Record<string, unknown> }>('/paybox/apps', async (request, reply) => {
    deps.authenticate(request);
    const body = (request.body ?? {}) as Record<string, unknown>;
    const candidate = {
      name: typeof body.name === 'string' ? body.name.trim() : '',
      redirectUris: Array.isArray(body.redirect_uris) ? body.redirect_uris.map(String) : [],
      scopes: Array.isArray(body.scopes) ? body.scopes.map(String) : [],
      webhookUrl: typeof body.webhook_url === 'string' ? body.webhook_url : null,
      webhookEvents: Array.isArray(body.webhook_events) ? body.webhook_events.map(String) : [],
    };
    validateCore(candidate);
    const { name, redirectUris, scopes, webhookUrl, webhookEvents } = candidate;
    const details = parseDetails(body, EMPTY_DETAILS);
    const app: StoredApp = {
      clientId: alnumId(ids, 'app', 24),
      name,
      secrets: [`appsk_test_${ids.token(32)}`],
      redirectUris,
      scopes,
      webhookUrl,
      webhookEvents,
      status: 'active',
      createdAt: clock.nowISO(),
      // "A new live app is private."
      visibility: 'private',
      details,
    };
    await apps.saveApp(app);
    return reply.status(201).send({
      client_id: app.clientId,
      client_secret: app.secrets[0],
      name: app.name,
      redirect_uris: app.redirectUris,
      scopes: app.scopes,
      webhook_url: app.webhookUrl,
      webhook_events: app.webhookEvents,
      visibility: 'private',
    });
  });

  registerAppPublishingRoutes(fastify, {
    apps,
    clock,
    ids,
    organizationId: deps.organizationId,
    probe: deps.probe,
    authenticate: deps.authenticate,
    validateCore,
  });

  async function endAll(clientId: string, reason: 'deleted' | 'suspended') {
    for (const connection of await apps.connections()) {
      if (connection.clientId === clientId) await apps.end(connection, reason);
    }
  }

  /** Delete an app: "your webhook receives app.deauthorized with reason deleted for each one first." */
  fastify.delete<{ Params: { clientId: string } }>('/paybox/apps/:clientId', async (request, reply) => {
    deps.authenticate(request);
    return withLock(appLock(request.params.clientId), async () => {
      const app = await apps.app(request.params.clientId);
      if (!app) throw new PayboxError('not_found', `No app "${request.params.clientId}".`, { details: { bachsCode: 'NOT_FOUND' } });
      await endAll(app.clientId, 'deleted');
      await apps.saveApp({ ...app, status: 'deleted' });
      return reply.status(204).send();
    });
  });

  /** Suspend an app, as Bachs would: every connection ends with reason `suspended`. */
  fastify.post<{ Params: { clientId: string } }>('/paybox/apps/:clientId/suspend', async (request, reply) => {
    deps.authenticate(request);
    return withLock(appLock(request.params.clientId), async () => {
      const app = await apps.app(request.params.clientId);
      if (!app) throw new PayboxError('not_found', `No app "${request.params.clientId}".`, { details: { bachsCode: 'NOT_FOUND' } });
      await endAll(app.clientId, 'suspended');
      await apps.saveApp({ ...app, status: 'suspended' });
      return reply.status(204).send();
    });
  });

  /** The business clicks **Disconnect** in **Connected apps**: reason `merchant`. */
  fastify.post<{ Params: { connectionId: string } }>(
    '/paybox/app-connections/:connectionId/disconnect',
    async (request, reply) => {
      deps.authenticate(request);
      const connection = await apps.connection(request.params.connectionId);
      if (!connection) {
        throw new PayboxError('not_found', `No app connection "${request.params.connectionId}".`, {
          details: { bachsCode: 'NOT_FOUND' },
        });
      }
      await apps.end(connection, 'merchant');
      return reply.status(204).send();
    },
  );
}
