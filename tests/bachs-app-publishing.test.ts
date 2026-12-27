import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { BACHS_SIGNATURE_V2_HEADER } from '@paybox/bachs';
import { client, startBachs, type BachsBilling } from './bachs-billing-helpers.js';

/**
 * Bachs app distribution and publishing (docs.bachs.io/apps/create-an-app,
 * /apps/distribution, /apps/publish, /apps/reference/permissions, read
 * 2026-12-26). Publishing is a dashboard action at Bachs, so the routes are
 * emulator-only; the signed `app.webhook_test` and the approval page's marks
 * are what a developer's own systems see.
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

const HOOK = 'https://deskly.example/bachs/hooks';
// A 1x1 PNG: square.
const ICON =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

const COMPLETE = {
  name: 'Deskly',
  redirect_uris: ['https://deskly.example/bachs/callback'],
  scopes: ['payments:read', 'customers:read'],
  webhook_url: HOOK,
  webhook_events: ['collection.succeeded'],
  icon: ICON,
  description: 'Helpdesk for teams that sell on Bachs.',
  website_url: 'https://deskly.example',
  privacy_url: 'https://deskly.example/privacy',
  terms_url: 'https://deskly.example/terms',
  support_email: 'help@deskly.example',
  install_url: 'https://deskly.example/install',
  permission_reasons: {
    'payments:read': "So you can see each customer's orders in your helpdesk",
    'customers:read': 'So tickets show who the customer is',
  },
};

async function register(overrides: Record<string, unknown> = {}) {
  const response = await api.post('/paybox/apps', { ...COMPLETE, ...overrides });
  expect(response.statusCode, response.body).toBe(201);
  return response.json() as { client_id: string };
}

const publish = (clientId: string, visibility = 'public') =>
  api.post(`/paybox/apps/${clientId}/publish`, { visibility });

const failed = (body: { checks: { check: string; passed: boolean }[] }) =>
  body.checks.filter((check) => !check.passed).map((check) => check.check);

describe('publishing', () => {
  it('starts private, passes the eight checks, and lists a public app in the directory', async () => {
    const app = await register();
    expect((await api.get(`/paybox/apps/${app.client_id}`)).json()).toMatchObject({ visibility: 'private', checks: null });
    expect((await api.get('/paybox/app-directory')).json().data).toEqual([]);

    const published = await publish(app.client_id);
    expect(published.statusCode).toBe(200);
    const body = published.json();
    expect(body.published).toBe(true);
    expect(body.visibility).toBe('public');
    expect(body.checks.map((check: { check: string }) => check.check)).toEqual([
      'owner',
      'details',
      'links',
      'name',
      'addresses',
      'webhook',
      'money_permissions',
      'permission_reasons',
    ]);

    const directory = (await api.get('/paybox/app-directory')).json().data;
    expect(directory).toEqual([
      expect.objectContaining({ client_id: app.client_id, name: 'Deskly', install_url: 'https://deskly.example/install' }),
    ]);

    // Make private takes effect at once.
    expect((await api.post(`/paybox/apps/${app.client_id}/make-private`)).json().visibility).toBe('private');
    expect((await api.get('/paybox/app-directory')).json().data).toEqual([]);
  });

  it('sends the webhook a signed app.webhook_test, and fails without a 2xx', async () => {
    const app = await register();
    await publish(app.client_id, 'unlisted');
    const probe = env.transport.sent.find((call) => JSON.parse(call.body).type === 'app.webhook_test');
    expect(probe?.url).toBe(HOOK);
    expect(JSON.parse(probe!.body)).toMatchObject({ type: 'app.webhook_test', data: { app_id: app.client_id } });
    expect(probe!.headers[BACHS_SIGNATURE_V2_HEADER]).toMatch(/^t=\d+,v1=[0-9a-f]{64}$/);

    const other = await register({ name: 'Deskly Two' });
    env.transport.respondWith(() => ({ status: 500, body: 'no', durationMs: 1, error: null }));
    const refused = (await publish(other.client_id)).json();
    expect(refused.published).toBe(false);
    expect(refused.visibility).toBe('private');
    expect(failed(refused)).toEqual(['webhook']);
    // "Keeps showing it after a reload."
    expect(failed((await api.get(`/paybox/apps/${other.client_id}`)).json())).toEqual(['webhook']);
  });

  it('names every failing check', async () => {
    const app = await register({
      name: 'Stripe Helper',
      redirect_uris: ['http://localhost:3000/callback'],
      scopes: ['payments:read', 'refunds:write'],
      webhook_url: null,
      webhook_events: [],
      icon: null,
      privacy_url: 'http://deskly.example/privacy',
      install_url: null,
      permission_reasons: { 'payments:read': 'payments:read' },
    });
    const body = (await publish(app.client_id)).json();
    expect(body.published).toBe(false);
    expect(failed(body)).toEqual(['details', 'links', 'name', 'addresses', 'money_permissions', 'permission_reasons']);
  });

  it('refuses another published app’s name, and reasons that repeat', async () => {
    const first = await register();
    expect((await publish(first.client_id)).json().published).toBe(true);
    const second = await register({
      permission_reasons: { 'payments:read': 'So tickets show orders', 'customers:read': 'So tickets show orders' },
    });
    expect(failed((await publish(second.client_id)).json())).toEqual(['name', 'permission_reasons']);
  });

  it('checks a published app again before saving a change, but never for a removal', async () => {
    const app = await register();
    await publish(app.client_id);

    const bad = await api.patch(`/paybox/apps/${app.client_id}`, { redirect_uris: ['http://127.0.0.1/cb'] });
    expect(bad.statusCode).toBe(400);
    expect((await api.get(`/paybox/apps/${app.client_id}`)).json().redirect_uris).toEqual([
      'https://deskly.example/bachs/callback',
    ]);

    // Removing a permission never needs the checks, even with a webhook that
    // would now fail its test.
    env.transport.respondWith(() => ({ status: 500, body: 'no', durationMs: 1, error: null }));
    const removed = await api.patch(`/paybox/apps/${app.client_id}`, { scopes: ['payments:read'] });
    expect(removed.statusCode).toBe(200);
    expect(removed.json().scopes).toEqual(['payments:read']);

    const desc = await api.patch(`/paybox/apps/${app.client_id}`, { description: 'Now with more help.' });
    expect(desc.json().description).toBe('Now with more help.');
  });

  it('refuses an icon that is not square, PNG or SVG', async () => {
    const response = await api.post('/paybox/apps', { ...COMPLETE, icon: 'data:image/jpeg;base64,/9j/4AAQ' });
    expect(response.statusCode).toBe(400);
  });
});

describe('the approval page', () => {
  async function page(clientId: string) {
    const query = new URLSearchParams({
      client_id: clientId,
      response_type: 'code',
      redirect_uri: 'https://deskly.example/bachs/callback',
      state: 'st-1',
      code_challenge: 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
      code_challenge_method: 'S256',
    });
    const response = await env.app.inject({ method: 'GET', url: `/bachs/connect/oauth/authorize?${query}` });
    expect(response.statusCode).toBe(200);
    return response.body;
  }

  it('warns about a private app and marks a published one as a verified business', async () => {
    const app = await register();
    const before = await page(app.client_id);
    expect(before).toContain('This app is not published');
    expect(before).toContain("So you can see each customer&#39;s orders in your helpdesk");

    await publish(app.client_id, 'unlisted');
    const after = await page(app.client_id);
    expect(after).toContain('Verified business');
    expect(after).not.toContain('This app is not published');
  });
});

describe('review regressions', () => {
  it('treats only IPv6 literals as private, not hostnames starting fc or fd', async () => {
    const { isPublicHttps } = await import('../packages/providers/bachs/src/app-publishing.js');
    expect(isPublicHttps('https://fdic.example/privacy')).toBe(true);
    expect(isPublicHttps('https://fcbank.example/terms')).toBe(true);
    expect(isPublicHttps('https://[fd00::1]/x')).toBe(false);
    expect(isPublicHttps('https://[::1]/x')).toBe(false);
  });

  it('treats mapped, unspecified and site-local IPv6, and a trailing-dot localhost, as private', async () => {
    const { isPublicHttps } = await import('../packages/providers/bachs/src/app-publishing.js');
    for (const host of ['[::ffff:127.0.0.1]', '[::ffff:10.0.0.1]', '[::]', '[fec0::1]', '[fe90::1]', 'localhost.']) {
      expect(isPublicHttps(`https://${host}/x`), host).toBe(false);
    }
    expect(isPublicHttps('https://[::ffff:8.8.8.8]/x')).toBe(true);
    expect(isPublicHttps('https://[2001:db8::1]/x')).toBe(true);
  });

  it('does not refuse Visa or Verve as everyday words in a name', async () => {
    for (const name of ['Visa Appointment Planner', 'Verve Fitness']) {
      const app = await register({ name });
      const body = (await publish(app.client_id)).json();
      expect(body.checks.find((check: { check: string }) => check.check === 'name').passed, name).toBe(true);
    }
  });

  it('does not refuse an everyday word that is also a brand', async () => {
    const app = await register({ name: 'Paper Chase' });
    const body = (await publish(app.client_id)).json();
    expect(body.checks.find((check: { check: string }) => check.check === 'name').passed).toBe(true);
  });

  it('does not bring back an app deleted while its publish was probing the webhook', async () => {
    const app = await register();
    // Hold the publish inside its webhook probe, as a slow receiver would, and
    // delete the app while it waits there.
    const realSend = env.transport.send.bind(env.transport);
    let probing!: () => void;
    const inProbe = new Promise<void>((resolve) => (probing = resolve));
    env.transport.send = async (request) => {
      probing();
      await new Promise((resolve) => setTimeout(resolve, 25));
      return realSend(request);
    };
    const publishing = publish(app.client_id);
    await inProbe;
    const deleted = await api.del(`/paybox/apps/${app.client_id}`);
    const published = await publishing;
    expect(published.statusCode).toBe(200);
    expect(deleted.statusCode).toBe(204);
    const raw = await env.context.storage.providerState.get('bachs', `app:${app.client_id}`);
    expect(JSON.parse(raw!).status).toBe('deleted');
    expect((await api.get('/paybox/app-directory')).json().data).toEqual([]);
  });
});
