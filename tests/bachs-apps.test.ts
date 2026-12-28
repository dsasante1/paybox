import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { BachsApps } from '@paybox/bachs';
import { client, sent, startBachs, type BachsBilling } from './bachs-billing-helpers.js';

/**
 * Bachs Apps (OAuth), seller access, account closure and compliance files.
 *
 * Read 2026-12-04: docs.bachs.io/apps/* (create an app, connect a business,
 * when a connection ends, OAuth endpoints, permissions),
 * guides/webhooks/events/app-deauthorized, connect/seller-dashboard,
 * connect/guides/remove-an-account, and the OpenAPI document's operations.
 */
let env: BachsBilling;
let api: ReturnType<typeof client>;

beforeEach(async () => {
  env = await startBachs();
  api = client(env);
});

afterEach(async () => {
  await env.close();
});

const CALLBACK = 'https://deskly.example/bachs/callback';
const HOOK = 'https://deskly.example/bachs/hooks';
const VERIFIER = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';
const CHALLENGE = createHash('sha256').update(VERIFIER).digest('base64url');

const advance = (value: string) =>
  env.app.inject({ method: 'POST', url: '/api/time', payload: { action: 'advance', value } });

async function registerApp(overrides: Record<string, unknown> = {}) {
  const response = await api.post('/paybox/apps', {
    name: 'Deskly',
    redirect_uris: [CALLBACK],
    scopes: ['payments:read', 'refunds:write'],
    webhook_url: HOOK,
    webhook_events: ['collection.succeeded', 'refund.succeeded'],
    ...overrides,
  });
  expect(response.statusCode, response.body).toBe(201);
  return response.json() as { client_id: string; client_secret: string };
}

function basic(app: { client_id: string; client_secret: string }) {
  return `Basic ${Buffer.from(`${app.client_id}:${app.client_secret}`).toString('base64')}`;
}

/** Start authorizing, then Allow on the approval page. Returns the callback's code. */
async function approve(
  app: { client_id: string },
  extra: Record<string, string> = {},
  business = 'new',
) {
  const query = new URLSearchParams({
    client_id: app.client_id,
    response_type: 'code',
    redirect_uri: CALLBACK,
    state: 'st-1',
    code_challenge: CHALLENGE,
    code_challenge_method: 'S256',
    ...extra,
  });
  const page = await env.app.inject({ method: 'GET', url: `/bachs/connect/oauth/authorize?${query}` });
  expect(page.statusCode, page.body).toBe(200);
  const action = /action="([^"]+)"/.exec(page.body)![1]!;
  const decision = await env.app.inject({
    method: 'POST',
    url: action,
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    payload: new URLSearchParams({ decision: 'allow', business, business_name: 'Ada Stores' }).toString(),
  });
  expect(decision.statusCode).toBe(302);
  const location = new URL(decision.headers.location as string);
  expect(location.searchParams.get('state')).toBe('st-1');
  return location.searchParams.get('code')!;
}

const token = (app: { client_id: string; client_secret: string }, body: Record<string, string>) =>
  env.app.inject({
    method: 'POST',
    url: '/bachs/v1/connect/oauth/token',
    headers: { authorization: basic(app), 'content-type': 'application/json' },
    payload: { client_id: app.client_id, ...body },
  });

async function connect(app: { client_id: string; client_secret: string }) {
  const code = await approve(app);
  const response = await token(app, {
    grant_type: 'authorization_code',
    code,
    code_verifier: VERIFIER,
    redirect_uri: CALLBACK,
  });
  expect(response.statusCode, response.body).toBe(200);
  return response.json() as Record<string, any>;
}

const asApp = (accessToken: string, method: 'GET' | 'POST', url: string, body?: unknown) =>
  env.app.inject({
    method,
    url: `/bachs${url}`,
    headers: { authorization: `Bearer ${accessToken}`, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { payload: body as object }),
  });

/** Every stored app connection, as the adapter keeps them. */
const storedConnections = async () =>
  (await env.context.storage.providerState.listByPrefix('bachs', 'app-conn:')).map(
    (row) => JSON.parse(row.value) as { id: string; endedAt: string | null; endReason: string | null },
  );

/**
 * Wrap a storage repository method wherever it is called from: the outer
 * storage, and every transaction's handle (writes made inside a transaction
 * go through the handle, not the outer object).
 */
function hookStorage(repo: 'providerState' | 'webhooks', method: string, wrap: (real: (...args: unknown[]) => Promise<unknown>) => (...args: unknown[]) => Promise<unknown>) {
  const patch = (target: Record<string, unknown>) => {
    const holder = target[repo] as Record<string, (...args: unknown[]) => Promise<unknown>>;
    if ((holder[method] as { hooked?: boolean }).hooked) return;
    const real = holder[method]!.bind(holder);
    const wrapped = wrap(real) as ((...args: unknown[]) => Promise<unknown>) & { hooked?: boolean };
    wrapped.hooked = true;
    holder[method] = wrapped;
  };
  const storage = env.context.storage as unknown as Record<string, unknown> & { transaction: (fn: (tx: unknown) => Promise<unknown>) => Promise<unknown> };
  patch(storage);
  const realTransaction = storage.transaction.bind(storage);
  storage.transaction = (fn) => realTransaction(async (tx) => {
    patch(tx as Record<string, unknown>);
    return fn(tx);
  });
}

describe('OAuth discovery and authorization', () => {
  it('publishes the endpoints in RFC 8414 form', async () => {
    const response = await env.app.inject({
      method: 'GET',
      url: '/bachs/connect/oauth/.well-known/oauth-authorization-server',
    });
    expect(response.json()).toMatchObject({
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['client_secret_basic', 'client_secret_post'],
    });
    expect(response.json().token_endpoint).toMatch(/\/bachs\/v1\/connect\/oauth\/token$/);
  });

  it('refuses an unknown client or callback without redirecting', async () => {
    const app = await registerApp();
    const unknown = await env.app.inject({
      method: 'GET',
      url: `/bachs/connect/oauth/authorize?client_id=app_nope&redirect_uri=${encodeURIComponent(CALLBACK)}`,
    });
    expect(unknown.statusCode).toBe(400);
    expect(unknown.json().error).toBe('invalid_client');

    const callback = await env.app.inject({
      method: 'GET',
      url: `/bachs/connect/oauth/authorize?client_id=${app.client_id}&redirect_uri=https://evil.example/cb`,
    });
    expect(callback.json().error).toBe('invalid_redirect_uri');
  });

  it('sends a permission outside the app back to the callback as invalid_scope', async () => {
    const app = await registerApp();
    const query = new URLSearchParams({
      client_id: app.client_id,
      response_type: 'code',
      redirect_uri: CALLBACK,
      state: 's',
      code_challenge: CHALLENGE,
      code_challenge_method: 'S256',
      scope: 'payouts:write',
    });
    const response = await env.app.inject({ method: 'GET', url: `/bachs/connect/oauth/authorize?${query}` });
    expect(response.statusCode).toBe(302);
    expect(new URL(response.headers.location as string).searchParams.get('error')).toBe('invalid_scope');
  });

  it('answers Cancel with access_denied', async () => {
    const app = await registerApp();
    const query = new URLSearchParams({
      client_id: app.client_id,
      response_type: 'code',
      redirect_uri: CALLBACK,
      state: 's2',
      code_challenge: CHALLENGE,
      code_challenge_method: 'S256',
    });
    const page = await env.app.inject({ method: 'GET', url: `/bachs/connect/oauth/authorize?${query}` });
    const action = /action="([^"]+)"/.exec(page.body)![1]!;
    const decision = await env.app.inject({
      method: 'POST',
      url: action,
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      payload: 'decision=cancel',
    });
    const location = new URL(decision.headers.location as string);
    expect(location.searchParams.get('error')).toBe('access_denied');
    expect(location.searchParams.get('state')).toBe('s2');
  });
});

describe('tokens', () => {
  it('swaps a code for business-scoped tokens and a signed webhook', async () => {
    const app = await registerApp();
    const tokens = await connect(app);
    expect(tokens).toMatchObject({
      account_id: expect.stringMatching(/^acct_/),
      livemode: false,
      token_type: 'Bearer',
      access_token: expect.stringMatching(/^sk_sandbox_/),
      expires_in: 3600,
      scope: 'payments:read refunds:write',
      webhook_endpoint_id: expect.stringMatching(/^whe_/),
      webhook_signing_secret: expect.stringMatching(/^whsec_/),
    });

    // "It acts as the business that approved".
    const me = await asApp(tokens.access_token, 'GET', '/v1/payments?limit=1');
    expect(me.statusCode, me.body).toBe(200);
    // "A call that needs a permission the business did not approve gets 403."
    const customers = await asApp(tokens.access_token, 'GET', '/v1/customers');
    expect(customers.statusCode).toBe(403);
    expect(customers.json().error_code).toBe('FORBIDDEN');

    // The business is not one of the platform's connected accounts.
    const accounts = (await api.get('/v1/accounts')).json();
    expect(accounts.items.map((row: { id: string }) => row.id)).not.toContain(tokens.account_id);
    const header = await api.get('/v1/accounts/me');
    expect(header.statusCode).toBe(200);
  });

  it('refuses a wrong verifier, and a code used twice ends the connection', async () => {
    const app = await registerApp();
    const code = await approve(app);
    const wrong = await token(app, {
      grant_type: 'authorization_code',
      code,
      code_verifier: 'not-the-verifier-not-the-verifier-not-the-v',
      redirect_uri: CALLBACK,
    });
    expect(wrong.statusCode).toBe(400);
    expect(wrong.json().error).toBe('invalid_grant');

    const first = await token(app, { grant_type: 'authorization_code', code, code_verifier: VERIFIER, redirect_uri: CALLBACK });
    expect(first.statusCode).toBe(200);
    const again = await token(app, { grant_type: 'authorization_code', code, code_verifier: VERIFIER, redirect_uri: CALLBACK });
    expect(again.json().error).toBe('invalid_grant');
    // "Using it again ends the connection."
    const call = await asApp(first.json().access_token, 'GET', '/v1/payments');
    expect(call.statusCode).toBe(401);
    expect((await sent(env, 'app.deauthorized')).map((event) => event.data.reason)).toEqual(['app']);
  });

  it('makes one connection, not two, from a code submitted twice at once', async () => {
    const app = await registerApp();
    const code = await approve(app);
    // Hold each exchange just after it reads the code: the window between
    // checking the code and marking it used.
    hookStorage('providerState', 'get', (real) => async (...args: unknown[]) => {
      const value = await real(...args);
      if (String(args[1]).startsWith('app-code:')) await new Promise((resolve) => setTimeout(resolve, 25));
      return value;
    });
    const body = { grant_type: 'authorization_code', code, code_verifier: VERIFIER, redirect_uri: CALLBACK };
    const [a, b] = await Promise.all([token(app, body), token(app, body)]);
    expect([a.statusCode, b.statusCode].sort()).toEqual([200, 400]);
    const winner = a.statusCode === 200 ? a : b;
    // The second use ended the connection the first made, as a reuse does.
    expect((await asApp(winner.json().access_token, 'GET', '/v1/payments')).statusCode).toBe(401);
  });

  it('lets one of two refreshes sent at once win, and treats the other as a reused token', async () => {
    const app = await registerApp();
    const tokens = await connect(app);
    const body = { grant_type: 'refresh_token', refresh_token: tokens.refresh_token };
    // Hold each refresh after it has read the connection, before it issues.
    hookStorage('providerState', 'get', (real) => async (...args: unknown[]) => {
      const value = await real(...args);
      if (String(args[1]).startsWith('app-conn:')) await new Promise((resolve) => setTimeout(resolve, 25));
      return value;
    });
    const [a, b] = await Promise.all([token(app, body), token(app, body)]);
    expect([a.statusCode, b.statusCode].sort()).toEqual([200, 400]);
    const winner = a.statusCode === 200 ? a : b;
    // No second live refresh chain: the loser ended the connection.
    expect((await token(app, { grant_type: 'refresh_token', refresh_token: winner.json().refresh_token })).statusCode).toBe(400);
  });

  it('does not bring back a connection whose app was deleted while it refreshed', async () => {
    const app = await registerApp();
    const tokens = await connect(app);
    let reached!: () => void;
    const inRefresh = new Promise<void>((resolve) => (reached = resolve));
    let armed = true;
    hookStorage('providerState', 'delete', (real) => async (...args: unknown[]) => {
      if (armed && String(args[1]).startsWith('app-refresh:')) {
        armed = false;
        reached();
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      return real(...args);
    });
    const refreshing = token(app, { grant_type: 'refresh_token', refresh_token: tokens.refresh_token });
    await inRefresh;
    expect((await api.del(`/paybox/apps/${app.client_id}`)).statusCode).toBe(204);
    const refreshed = await refreshing;
    if (refreshed.statusCode === 200) {
      expect((await asApp(refreshed.json().access_token, 'GET', '/v1/payments')).statusCode).toBe(401);
    }
    expect((await asApp(tokens.access_token, 'GET', '/v1/payments')).statusCode).toBe(401);
    // Ended for real, not only refused at the door: a revived row would keep
    // its webhook endpoint receiving the business's events.
    expect((await storedConnections()).map((row) => [row.endedAt !== null, row.endReason])).toEqual([[true, 'deleted']]);
  });

  it('does not leave a live connection for an app deleted during the code exchange', async () => {
    const app = await registerApp();
    const code = await approve(app);
    let reached!: () => void;
    const inExchange = new Promise<void>((resolve) => (reached = resolve));
    hookStorage('webhooks', 'createEndpoint', (real) => async (...args: unknown[]) => {
      reached();
      await new Promise((resolve) => setTimeout(resolve, 25));
      return real(...args);
    });
    const exchanging = token(app, { grant_type: 'authorization_code', code, code_verifier: VERIFIER, redirect_uri: CALLBACK });
    await inExchange;
    const deleting = api.del(`/paybox/apps/${app.client_id}`);
    const exchanged = await exchanging;
    expect((await deleting).statusCode).toBe(204);
    expect(exchanged.statusCode).toBe(200);
    expect((await asApp(exchanged.json().access_token, 'GET', '/v1/payments')).statusCode).toBe(401);
    // The connection the exchange made was ended by the delete, not left live
    // behind a refused token.
    expect((await storedConnections()).map((row) => [row.endedAt !== null, row.endReason])).toEqual([[true, 'deleted']]);
  });

  it('still expires a connection whose refresh failed while rescheduling its expiry', async () => {
    const app = await registerApp();
    const tokens = await connect(app);
    // The expiry job cannot be queued once: a crash at that point.
    let armed = true;
    const patchJobs = (target: Record<string, unknown>) => {
      const jobs = target.jobs as { enqueue: (...args: unknown[]) => Promise<unknown> } & { hooked?: boolean };
      if (jobs.hooked) return;
      const real = jobs.enqueue.bind(jobs);
      jobs.enqueue = async (...args: unknown[]) => {
        if (armed) {
          armed = false;
          throw new Error('simulated crash before the expiry was queued');
        }
        return real(...args);
      };
      jobs.hooked = true;
    };
    const storage = env.context.storage as unknown as Record<string, unknown> & { transaction: (fn: (tx: unknown) => Promise<unknown>) => Promise<unknown> };
    patchJobs(storage);
    const realTransaction = storage.transaction.bind(storage);
    storage.transaction = (fn) => realTransaction(async (tx) => {
      patchJobs(tx as Record<string, unknown>);
      return fn(tx);
    });
    const failed = await token(app, { grant_type: 'refresh_token', refresh_token: tokens.refresh_token });
    storage.transaction = realTransaction;
    expect(failed.statusCode).toBeGreaterThanOrEqual(500);
    await advance('91d');
    // "A connection you do not refresh for 90 days ends": it still does.
    expect((await storedConnections()).map((row) => row.endReason)).toEqual(['expired']);
  });

  it('ends a connection whole or not at all when the end is cut short', async () => {
    const app = await registerApp();
    const tokens = await connect(app);
    const [{ id }] = await storedConnections();
    // Saving the ended connection fails once: a crash at that point.
    let armed = true;
    hookStorage('providerState', 'put', (real) => async (...args: unknown[]) => {
      if (armed && String(args[1]).startsWith('app-conn:')) {
        armed = false;
        throw new Error('simulated crash before the end was saved');
      }
      return real(...args);
    });
    const failed = await api.post(`/paybox/app-connections/${id}/disconnect`);
    expect(failed.statusCode).toBeGreaterThanOrEqual(500);
    // Nothing of it happened: no app.deauthorized, the connection still works.
    expect(await sent(env, 'app.deauthorized')).toHaveLength(0);
    expect((await asApp(tokens.access_token, 'GET', '/v1/payments')).statusCode).toBe(200);
    // And its expiry job survived, so it still ends after 90 days.
    await advance('91d');
    expect((await storedConnections()).map((row) => row.endReason)).toEqual(['expired']);
    expect((await sent(env, 'app.deauthorized')).map((event) => event.data.reason)).toEqual(['expired']);
  });

  it('does not end a connection that a refresh extended while its expiry job ran', async () => {
    const app = await registerApp();
    const tokens = await connect(app);
    const [connection] = await storedConnections();
    const stored = JSON.parse((await env.context.storage.providerState.get('bachs', `app-conn:${connection!.id}`))!) as { endsAt: string };
    const apps = new BachsApps({ engine: env.context.engine, storage: env.context.storage, clock: env.context.clock, ids: env.context.ids });
    // A day on, so the refresh below really moves the end date (the clock is frozen).
    await advance('1d');
    // The job reads the connection, then a refresh lands before it ends it.
    let reached!: () => void;
    const jobRead = new Promise<void>((resolve) => (reached = resolve));
    let armed = true;
    hookStorage('providerState', 'get', (real) => async (...args: unknown[]) => {
      const value = await real(...args);
      if (armed && String(args[1]).startsWith('app-conn:')) {
        armed = false;
        reached();
        await new Promise((resolve) => setTimeout(resolve, 40));
      }
      return value;
    });
    const job = apps.handleExpireJob({ payload: { connectionId: connection!.id, endsAt: stored.endsAt } } as never);
    await jobRead;
    const refreshed = await token(app, { grant_type: 'refresh_token', refresh_token: tokens.refresh_token });
    expect(refreshed.statusCode).toBe(200);
    await job;
    expect((await asApp(refreshed.json().access_token, 'GET', '/v1/payments')).statusCode).toBe(200);
    expect(await sent(env, 'app.deauthorized')).toHaveLength(0);
  });

  it('refuses a wrong secret, or the secret sent twice', async () => {
    const app = await registerApp();
    const wrong = await env.app.inject({
      method: 'POST',
      url: '/bachs/v1/connect/oauth/token',
      headers: { authorization: basic({ ...app, client_secret: 'appsk_test_wrong' }), 'content-type': 'application/json' },
      payload: { grant_type: 'refresh_token', client_id: app.client_id, refresh_token: 'x' },
    });
    expect(wrong.statusCode).toBe(401);
    expect(wrong.json().error).toBe('invalid_client');

    const twice = await env.app.inject({
      method: 'POST',
      url: '/bachs/v1/connect/oauth/token',
      headers: { authorization: basic(app), 'content-type': 'application/json' },
      payload: { grant_type: 'refresh_token', client_id: app.client_id, client_secret: app.client_secret, refresh_token: 'x' },
    });
    expect(twice.json().error).toBe('invalid_request');
  });

  it('rotates on refresh, and treats an old refresh token as stolen', async () => {
    const app = await registerApp();
    const tokens = await connect(app);
    await advance('2h');
    // Access tokens last one hour.
    expect((await asApp(tokens.access_token, 'GET', '/v1/payments')).statusCode).toBe(401);

    const refreshed = await token(app, { grant_type: 'refresh_token', refresh_token: tokens.refresh_token });
    expect(refreshed.statusCode, refreshed.body).toBe(200);
    expect(refreshed.json().refresh_token).not.toBe(tokens.refresh_token);
    expect((await asApp(refreshed.json().access_token, 'GET', '/v1/payments')).statusCode).toBe(200);

    // "Never send an old refresh token again."
    const reused = await token(app, { grant_type: 'refresh_token', refresh_token: tokens.refresh_token });
    expect(reused.json().error).toBe('invalid_grant');
    expect((await asApp(refreshed.json().access_token, 'GET', '/v1/payments')).statusCode).toBe(401);
  });

  it('refuses X-Account-Id alongside an access token', async () => {
    const app = await registerApp();
    const tokens = await connect(app);
    const response = await env.app.inject({
      method: 'GET',
      url: '/bachs/v1/payments',
      headers: { authorization: `Bearer ${tokens.access_token}`, 'x-account-id': tokens.account_id },
    });
    expect(response.statusCode).toBe(403);
  });
});

describe('when a connection ends', () => {
  it('sends app.deauthorized to the app’s webhook only, then the tokens stop', async () => {
    const app = await registerApp();
    const tokens = await connect(app);

    const revoke = await env.app.inject({
      method: 'POST',
      url: '/bachs/v1/connect/oauth/revoke',
      headers: { authorization: basic(app), 'content-type': 'application/x-www-form-urlencoded' },
      payload: `token=${tokens.refresh_token}`,
    });
    expect(revoke.statusCode).toBe(200);
    expect(revoke.body).toBe('');
    // "Answers 200 even when the token is unknown."
    const unknown = await env.app.inject({
      method: 'POST',
      url: '/bachs/v1/connect/oauth/revoke',
      headers: { authorization: basic(app), 'content-type': 'application/json' },
      payload: { token: 'nope' },
    });
    expect(unknown.statusCode).toBe(200);

    const [event] = await sent(env, 'app.deauthorized');
    expect(event).toMatchObject({
      type: 'app.deauthorized',
      organization_id: tokens.account_id,
      data: { object: 'app_authorization', account_id: tokens.account_id, app_id: app.client_id, reason: 'app' },
    });
    expect(event).not.toHaveProperty('account');
    expect((await asApp(tokens.access_token, 'GET', '/v1/payments')).statusCode).toBe(401);

    await advance('1m');
    const deliveries = env.transport.sent.filter((call) => call.url === HOOK);
    expect(deliveries.map((call) => JSON.parse(call.body).type)).toEqual(['app.deauthorized']);
  });

  const reasons = async () => (await sent(env, 'app.deauthorized')).map((event) => event.data.reason);

  it('ends with merchant when the same business approves again', async () => {
    const app = await registerApp();
    const first = await connect(app);
    // "A new approval for the same app and business replaces the old connection."
    const code = await approve(app, {}, first.account_id);
    const second = await token(app, {
      grant_type: 'authorization_code',
      code,
      code_verifier: VERIFIER,
      redirect_uri: CALLBACK,
    });
    expect(second.json().account_id).toBe(first.account_id);
    expect(await reasons()).toEqual(['merchant']);
    expect((await asApp(first.access_token, 'GET', '/v1/payments')).statusCode).toBe(401);
    expect((await asApp(second.json().access_token, 'GET', '/v1/payments')).statusCode).toBe(200);
  });

  it('ends with expired when nobody refreshes for 90 days, but not before', async () => {
    const app = await registerApp();
    const tokens = await connect(app);
    await advance('89d');
    expect(await reasons()).toEqual([]);
    // A refresh moves the end to 90 days from now.
    const refreshed = await token(app, { grant_type: 'refresh_token', refresh_token: tokens.refresh_token });
    expect(refreshed.statusCode).toBe(200);
    await advance('89d');
    expect(await reasons()).toEqual([]);
    await advance('2d');
    expect(await reasons()).toEqual(['expired']);
  });

  it('ends with deleted or suspended when the app goes', async () => {
    const deletable = await registerApp({ name: 'Remover' });
    await connect(deletable);
    expect((await api.del(`/paybox/apps/${deletable.client_id}`)).statusCode).toBe(204);

    const suspendable = await registerApp({ name: 'Pausey' });
    await connect(suspendable);
    expect((await api.post(`/paybox/apps/${suspendable.client_id}/suspend`)).statusCode).toBe(204);

    expect(await reasons()).toEqual(['deleted', 'suspended']);
    // A deleted or suspended app cannot start a new connection.
    const again = await env.app.inject({
      method: 'GET',
      url: `/bachs/connect/oauth/authorize?client_id=${deletable.client_id}&redirect_uri=${encodeURIComponent(CALLBACK)}`,
    });
    expect(again.json().error).toBe('invalid_client');
  });

  it('ends with merchant when the business disconnects', async () => {
    const app = await registerApp();
    await connect(app);
    const connections = await env.context.storage.providerState.listByPrefix('bachs', 'app-conn:');
    const id = (JSON.parse(connections[0]!.value) as { id: string }).id;
    expect((await api.post(`/paybox/app-connections/${id}/disconnect`)).statusCode).toBe(204);
    expect((await sent(env, 'app.deauthorized')).map((event) => event.data.reason)).toEqual(['merchant']);
  });
});

describe('seller access', () => {
  async function account(dashboard?: string) {
    const response = await api.post('/v1/accounts', {
      contact_email: 'seller@example.com',
      display_name: 'Ada Stores',
      configuration: { recipient: {} },
      ...(dashboard ? { dashboard, dashboard_features: { payout_schedule: true } } : {}),
    });
    expect(response.statusCode, response.body).toBe(201);
    return response.json() as Record<string, any>;
  }

  it('reports the mode and its switches, and never lowers it', async () => {
    const none = await account();
    expect(none.dashboard).toBe('none');
    expect(none.dashboard_features).toEqual({
      view_payments: false,
      payout_schedule: false,
      manual_payouts: false,
      change_payout_destination: false,
      refunds: false,
    });

    const light = await account('light');
    expect(light.dashboard_features.view_payments).toBe(true);
    expect(light.dashboard_features.payout_schedule).toBe(true);
    const lowered = await api.post(`/v1/accounts/${light.id}`, { dashboard: 'none' });
    expect(lowered.statusCode).toBe(400);
    expect(lowered.json().error_code).toBe('dashboard_cannot_be_lowered');
    const raised = await api.post(`/v1/accounts/${light.id}`, { dashboard: 'full' });
    expect(raised.json().dashboard).toBe('full');
  });

  it('makes a single-use login link for a light account only', async () => {
    const none = await account();
    const refused = await api.post(`/v1/accounts/${none.id}/login_links`);
    expect(refused.json().error_code).toBe('login_links_need_light');

    const light = await account('light');
    const link = (await api.post(`/v1/accounts/${light.id}/login_links`)).json();
    expect(link.expires_at).toBe('2026-06-14T12:05:00.000Z');
    const path = new URL(link.url).pathname;
    expect((await env.app.inject({ method: 'GET', url: path })).statusCode).toBe(200);
    expect((await env.app.inject({ method: 'GET', url: path })).statusCode).toBe(410);
  });

  it('invites a full account only', async () => {
    const light = await account('light');
    expect((await api.post(`/v1/accounts/${light.id}/dashboard_invite`)).json().error_code).toBe(
      'dashboard_invite_needs_full',
    );
    const full = await account('full');
    expect((await api.post(`/v1/accounts/${full.id}/dashboard_invite`)).json()).toEqual({
      dashboard: 'full',
      dashboard_access: 'invited',
    });
    expect((await api.get(`/v1/accounts/${full.id}`)).json().dashboard_access).toBe('invited');
  });
});

describe('closing an account', () => {
  it('checks, closes once, and then refuses to act as it', async () => {
    const created = (
      await api.post('/v1/accounts', {
        contact_email: 'seller@example.com',
        display_name: 'Ada Stores',
        configuration: { recipient: {} },
      })
    ).json();
    const check = (await api.get(`/v1/accounts/${created.id}/closure-check`)).json();
    expect(check).toEqual({ organization_id: created.id, can_close: true, closed_at: null, blockers: [] });

    const wrongName = await api.del(`/v1/accounts/${created.id}`, { confirm_name: 'Someone Else' });
    expect(wrongName.statusCode).toBe(400);

    const closed = await api.del(`/v1/accounts/${created.id}`, { confirm_name: 'Ada Stores', reason: 'Moved on.' });
    expect(closed.statusCode).toBe(200);
    expect(closed.json()).toMatchObject({ organization_id: created.id, reason: 'Moved on.', personal_data_erasure_scheduled: false });
    // "Returns 200 with the closure, including on retries."
    expect((await api.del(`/v1/accounts/${created.id}`)).json().closed_at).toBe(closed.json().closed_at);
    expect((await api.get(`/v1/accounts/${created.id}`)).json().is_active).toBe(false);

    const acting = await env.app.inject({
      method: 'GET',
      url: '/bachs/v1/accounts/me',
      headers: { authorization: `Bearer ${env.context.bachsKeys.secretKey}`, 'x-account-id': created.id },
    });
    expect(acting.statusCode).toBe(403);
  });

  it('lists a nonzero balance as a blocker and will not close', async () => {
    const created = (
      await api.post('/v1/accounts', {
        contact_email: 'seller@example.com',
        configuration: { recipient: {} },
      })
    ).json();
    const pot = (await env.context.storage.subaccounts.byCode('bachs', created.id))!.id;
    await env.context.engine.creditBalance({
      provider: 'bachs',
      currency: 'USD',
      amount: 1_000,
      reason: 'test',
      subaccountId: pot,
    });
    const check = (await api.get(`/v1/accounts/${created.id}/closure-check`)).json();
    expect(check.can_close).toBe(false);
    expect(check.blockers[0].kind).toBe('balance');
    const blocked = await api.del(`/v1/accounts/${created.id}`);
    expect(blocked.statusCode).toBe(409);
    expect((await api.get(`/v1/accounts/${created.id}`)).json().is_active).toBe(true);
  });
});

describe('compliance files', () => {
  const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');

  function upload(purpose: string, accountId?: string) {
    const boundary = '----paybox';
    const body = Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="purpose"\r\n\r\n${purpose}\r\n`),
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="id.png"\r\nContent-Type: image/png\r\n\r\n`),
      PNG,
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]);
    return env.app.inject({
      method: 'POST',
      url: '/bachs/v1/files',
      headers: {
        authorization: `Bearer ${env.context.bachsKeys.secretKey}`,
        'content-type': `multipart/form-data; boundary=${boundary}`,
        ...(accountId ? { 'x-account-id': accountId } : {}),
      },
      payload: body,
    });
  }

  it('stores a private file for its owner, attachable only where its purpose fits', async () => {
    const created = (
      await api.post('/v1/accounts', { contact_email: 'seller@example.com', configuration: { recipient: {} } })
    ).json();

    const platformFile = await upload('account_requirement');
    expect(platformFile.statusCode, platformFile.body).toBe(201);
    expect(platformFile.json()).toMatchObject({ purpose: 'account_requirement', mime_type: 'image/png', file_name: 'id.png' });
    expect(platformFile.json()).not.toHaveProperty('url');

    // Uploaded without X-Account-Id: it belongs to the platform.
    const foreign = await api.post(`/v1/accounts/${created.id}/documents`, {
      document: 'certificate_of_incorporation',
      file: platformFile.json().id,
    });
    expect(foreign.statusCode).toBe(400);

    const identity = (await upload('identity_document', created.id)).json();
    const misfiled = await api.post(`/v1/accounts/${created.id}/documents`, {
      document: 'certificate_of_incorporation',
      file: identity.id,
    });
    expect(misfiled.statusCode).toBe(400);

    expect((await upload('selfie')).statusCode).toBe(400);
  });
});
