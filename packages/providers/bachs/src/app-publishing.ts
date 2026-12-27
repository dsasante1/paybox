import type { FastifyInstance, FastifyRequest } from 'fastify';
import { PayboxError, type Clock, type IdFactory } from '@paybox/shared';
import type { TransportResult } from '@paybox/webhooks';
import type { BachsApps, StoredApp } from './apps.js';
import { hexId, signingSecret } from './ids.js';
import { appLock, withLock } from './locks.js';
import { bachsSignatureHeaders } from './signature.js';
import { envelopeTime } from './serializers.js';

/**
 * Bachs app distribution and publishing: details, visibility, the eight
 * publishing checks and the app directory.
 *
 * Sources: docs.bachs.io/apps/create-an-app, /apps/distribution, /apps/publish
 * and /apps/reference/permissions, read 2026-12-26.
 *
 * All of it is dashboard work at Bachs (**Details**, **OAuth**,
 * **Distribution**, **Apps → Browse**), with no API, so every route here is
 * emulator-only. What a developer's own systems see is kept faithful: the
 * signed `app.webhook_test` event their webhook must answer with a 2xx, and
 * the marks on the approval page. What paybox cannot do is said so in
 * docs/bachs.md: it never loads a link (Bachs checks the pages load), and it
 * has no live payments, so the money-permission check always fails.
 */

export type Visibility = 'private' | 'unlisted' | 'public';

export interface AppDetails {
  /** The icon's type and size; the bytes are not kept. */
  icon: { mimeType: string; bytes: number } | null;
  description: string | null;
  websiteUrl: string | null;
  privacyUrl: string | null;
  termsUrl: string | null;
  supportEmail: string | null;
  installUrl: string | null;
  /** One reason per permission, "written for the business". */
  permissionReasons: Record<string, string>;
}

export interface CheckResult {
  check: 'owner' | 'details' | 'links' | 'name' | 'addresses' | 'webhook' | 'money_permissions' | 'permission_reasons';
  passed: boolean;
  message: string;
}

export const EMPTY_DETAILS: AppDetails = {
  icon: null,
  description: null,
  websiteUrl: null,
  privacyUrl: null,
  termsUrl: null,
  supportEmail: null,
  installUrl: null,
  permissionReasons: {},
};

/** "payouts:write, refunds:write, transfers:write and balance:write let an app move a business's money." */
export const MONEY_PERMISSIONS = ['payouts:write', 'refunds:write', 'transfers:write', 'balance:write'];

/**
 * "Not a well-known payment or bank brand." Bachs publishes no list, so
 * this one is paybox's, and docs/bachs.md says so.
 */
export const PROTECTED_BRANDS = [
  'stripe', 'paystack', 'flutterwave', 'paypal', 'mastercard', 'american express', 'amex',
  'interswitch', 'opay', 'palmpay', 'moniepoint', 'kuda', 'access bank', 'gtbank', 'zenith bank',
  // Brands that are also everyday words (Square, Chase, Wise, Visa, Verve)
  // are left out: they would refuse names like "Paper Chase" or "Visa
  // Appointment Planner" for the wrong reason.
  'first bank', 'uba', 'barclays', 'hsbc', 'revolut', 'monzo', 'adyen', 'klarna',
];

export const visibilityOf = (app: StoredApp): Visibility => app.visibility ?? 'private';
export const detailsOf = (app: StoredApp): AppDetails => ({ ...EMPTY_DETAILS, ...(app.details ?? {}) });

/** A URL on HTTPS whose host is not loopback, private or link-local. */
export function isPublicHttps(value: string | null): boolean {
  if (!value) return false;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol !== 'https:') return false;
  // A trailing dot names the same host (`localhost.` is localhost).
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase().replace(/\.$/, '');
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) return false;
  // IPv6 literals only: a hostname such as fdic.gov is not a private address.
  if (host.includes(':')) {
    // IPv4-mapped (`::ffff:127.0.0.1`, which URL writes as `::ffff:7f00:1`)
    // is judged as the IPv4 address it carries.
    const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(host);
    if (mapped) {
      const high = parseInt(mapped[1]!, 16);
      const low = parseInt(mapped[2]!, 16);
      return !isPrivateIPv4(`${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`);
    }
    // Loopback, unspecified, unique-local (fc00::/7), link-local (fe80::/10)
    // and the deprecated site-local (fec0::/10).
    return !(host === '::1' || host === '::' || /^f[cd]/.test(host) || /^fe[89a-f]/.test(host));
  }
  if (isPrivateIPv4(host)) return false;
  return host.includes('.');
}

function isPrivateIPv4(host: string): boolean {
  return (
    /^127\./.test(host) ||
    /^10\./.test(host) ||
    /^192\.168\./.test(host) ||
    /^169\.254\./.test(host) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(host) ||
    /^0\./.test(host)
  );
}

/**
 * Read and check the details fields of a create or update body. Only the
 * keys that are present change.
 */
export function parseDetails(body: Record<string, unknown>, current: AppDetails): AppDetails {
  const bad = (message: string) =>
    new PayboxError('validation_failed', message, { details: { bachsCode: 'VALIDATION_ERROR' } });
  const text = (key: string, max?: number): string | null | undefined => {
    if (!(key in body)) return undefined;
    const value = body[key];
    if (value === null || value === '') return null;
    if (typeof value !== 'string') throw bad(`${key} must be a string.`);
    if (max !== undefined && value.length > max) throw bad(`${key}: up to ${max} characters.`);
    return value.trim();
  };
  const next: AppDetails = { ...current, permissionReasons: { ...current.permissionReasons } };
  const description = text('description', 300);
  if (description !== undefined) next.description = description;
  for (const [key, field] of [
    ['website_url', 'websiteUrl'],
    ['privacy_url', 'privacyUrl'],
    ['terms_url', 'termsUrl'],
    ['install_url', 'installUrl'],
  ] as const) {
    const value = text(key);
    if (value === undefined) continue;
    if (value !== null) {
      try {
        new URL(value);
      } catch {
        throw bad(`${key} must be a URL.`);
      }
    }
    next[field] = value;
  }
  const email = text('support_email');
  if (email !== undefined) {
    if (email !== null && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw bad('support_email must be an email address.');
    next.supportEmail = email;
  }
  if ('icon' in body) next.icon = body.icon === null ? null : checkIcon(body.icon);
  if ('permission_reasons' in body) {
    const reasons = body.permission_reasons;
    if (typeof reasons !== 'object' || reasons === null || Array.isArray(reasons)) {
      throw bad('permission_reasons must map each permission to its reason.');
    }
    for (const [scope, reason] of Object.entries(reasons)) {
      if (typeof reason !== 'string') throw bad(`permission_reasons.${scope} must be a string.`);
      next.permissionReasons[scope] = reason;
    }
  }
  return next;
}

/**
 * "An icon: a square PNG or SVG of 512 KB or less." A PNG's squareness is
 * read from its header; an SVG's is not checked.
 */
function checkIcon(value: unknown): { mimeType: string; bytes: number } {
  const bad = (message: string) =>
    new PayboxError('validation_failed', `icon: ${message}`, { details: { bachsCode: 'VALIDATION_ERROR' } });
  if (typeof value !== 'string') throw bad('send a base64 data URI.');
  const match = /^data:(image\/png|image\/svg\+xml);base64,([A-Za-z0-9+/=]+)$/.exec(value);
  if (!match) throw bad('a PNG or SVG as a base64 data URI.');
  const bytes = Buffer.from(match[2]!, 'base64');
  if (bytes.length > 512 * 1024) throw bad('512 KB or less.');
  if (match[1] === 'image/png') {
    if (bytes.length < 24 || bytes.readUInt32BE(12) !== 0x49484452) throw bad('not a PNG.');
    if (bytes.readUInt32BE(16) !== bytes.readUInt32BE(20)) throw bad('it must be square.');
  }
  return { mimeType: match[1]!, bytes: bytes.length };
}

export interface CheckDeps {
  others: readonly StoredApp[];
  /** Send the signed test event; the dispatcher's one-off probe. */
  probe: (request: { url: string; body: string; headers: Record<string, string> }) => Promise<TransportResult>;
  clock: Clock;
  ids: IdFactory;
  organizationId: string;
}

/** The eight checks, in Bachs' order. */
export async function runChecks(app: StoredApp, deps: CheckDeps): Promise<CheckResult[]> {
  const d = detailsOf(app);
  const result = (check: CheckResult['check'], passed: boolean, message: string): CheckResult => ({
    check,
    passed,
    message,
  });
  const checks: CheckResult[] = [];

  // Owner: "Your business is verified, and not suspended." The local
  // platform business always is.
  checks.push(result('owner', true, 'Your business is verified.'));

  const missing = [
    !d.icon && 'icon',
    !d.description && 'description',
    !d.supportEmail && 'support email',
    !d.privacyUrl && 'privacy link',
    !d.termsUrl && 'terms link',
  ].filter(Boolean);
  checks.push(
    result('details', missing.length === 0, missing.length === 0 ? 'Details are set.' : `Set the ${missing.join(', ')}.`),
  );

  // Bachs loads each page; paybox never makes that request, so only the
  // address is checked.
  const links = { website: d.websiteUrl, privacy: d.privacyUrl, terms: d.termsUrl };
  const badLinks = Object.entries(links).filter(([, url]) => !isPublicHttps(url)).map(([name]) => name);
  checks.push(
    result(
      'links',
      badLinks.length === 0,
      badLinks.length === 0
        ? 'Links use HTTPS on public addresses (paybox does not load them).'
        : `These links need HTTPS on a public address: ${badLinks.join(', ')}.`,
    ),
  );

  const lower = app.name.toLowerCase();
  const taken = deps.others.some(
    (other) =>
      other.clientId !== app.clientId &&
      other.status === 'active' &&
      visibilityOf(other) !== 'private' &&
      other.name.toLowerCase() === lower,
  );
  const brand = PROTECTED_BRANDS.find((name) => new RegExp(`\\b${name.replace(/ /g, '\\s+')}\\b`, 'i').test(app.name));
  checks.push(
    result(
      'name',
      !/bachs/i.test(app.name) && !taken && !brand,
      /bachs/i.test(app.name)
        ? 'The name cannot contain "Bachs".'
        : taken
          ? 'Another published app has this name.'
          : brand
            ? `The name uses a well-known payment or bank brand ("${brand}").`
            : 'The name is available.',
    ),
  );

  const badAddresses = [...app.redirectUris, d.installUrl ?? '(no install URL)'].filter((url) => !isPublicHttps(url));
  checks.push(
    result(
      'addresses',
      badAddresses.length === 0,
      badAddresses.length === 0
        ? 'Callback addresses and the install URL use HTTPS on public addresses.'
        : `These need HTTPS on a public address: ${badAddresses.join(', ')}.`,
    ),
  );

  checks.push(await webhookCheck(app, deps));

  const money = app.scopes.filter((scope) => MONEY_PERMISSIONS.includes(scope));
  checks.push(
    result(
      'money_permissions',
      money.length === 0,
      money.length === 0
        ? 'No money permissions.'
        : `${money.join(', ')} need a business that took its first live payment at least 90 days ago. paybox has no live payments, so this always fails; a private app keeps them.`,
    ),
  );

  const reasons = app.scopes.map((scope) => [scope, (d.permissionReasons[scope] ?? '').trim()] as const);
  const seen = new Set<string>();
  const reasonProblems: string[] = [];
  for (const [scope, reason] of reasons) {
    if (reason.length < 10 || reason.length > 200) reasonProblems.push(`${scope}: a reason of 10 to 200 characters`);
    else if (reason.toLowerCase() === scope.toLowerCase()) reasonProblems.push(`${scope}: the reason is just the permission's name`);
    else if (seen.has(reason.toLowerCase())) reasonProblems.push(`${scope}: the same reason as another permission`);
    seen.add(reason.toLowerCase());
  }
  checks.push(
    result(
      'permission_reasons',
      reasonProblems.length === 0,
      reasonProblems.length === 0 ? 'Every permission has its own reason.' : reasonProblems.join('; '),
    ),
  );
  return checks;
}

/**
 * "If you have one, it answers a signed test event (app.webhook_test) with a
 * 2xx." Signed "like a normal event, but with a secret used only once". The
 * envelope is Bachs' (`id`, `type`, `created_at`, `organization_id`,
 * `data`); Bachs publishes no `data` for this event, so `{app_id}` is paybox's.
 */
async function webhookCheck(app: StoredApp, deps: CheckDeps): Promise<CheckResult> {
  if (!app.webhookUrl) return { check: 'webhook', passed: true, message: 'No webhook.' };
  const body = JSON.stringify({
    id: hexId(deps.ids, 'evt', 24),
    type: 'app.webhook_test',
    created_at: envelopeTime(deps.clock.nowISO()),
    organization_id: deps.organizationId,
    data: { app_id: app.clientId },
  });
  const secret = signingSecret(deps.ids);
  const answer = await deps.probe({
    url: app.webhookUrl,
    body,
    headers: bachsSignatureHeaders(body, [secret], deps.clock.now()),
  });
  const ok = answer.status !== null && answer.status >= 200 && answer.status < 300;
  return {
    check: 'webhook',
    passed: ok,
    message: ok
      ? 'The webhook answered app.webhook_test with a 2xx.'
      : `The webhook answered app.webhook_test with ${answer.status ?? answer.error ?? 'nothing'}; it needs a 2xx. Do not refuse it for its signature: the secret is used only once.`,
  };
}

/** What the routes and the approval page show of an app. */
export function serializeAppView(app: StoredApp): Record<string, unknown> {
  const d = detailsOf(app);
  return {
    client_id: app.clientId,
    name: app.name,
    status: app.status,
    visibility: visibilityOf(app),
    redirect_uris: app.redirectUris,
    scopes: app.scopes,
    webhook_url: app.webhookUrl,
    webhook_events: app.webhookEvents,
    icon: d.icon ? { type: d.icon.mimeType, bytes: d.icon.bytes } : null,
    description: d.description,
    website_url: d.websiteUrl,
    privacy_url: d.privacyUrl,
    terms_url: d.termsUrl,
    support_email: d.supportEmail,
    install_url: d.installUrl,
    permission_reasons: d.permissionReasons,
    // "Keeps showing it after a reload."
    checks: app.checks ?? null,
  };
}

export interface PublishingDeps {
  apps: BachsApps;
  clock: Clock;
  ids: IdFactory;
  organizationId: string;
  probe: CheckDeps['probe'];
  authenticate: (request: FastifyRequest) => string;
  /** The create route's own validation of name, callbacks, scopes and events. */
  validateCore: (candidate: Pick<StoredApp, 'name' | 'redirectUris' | 'scopes' | 'webhookUrl' | 'webhookEvents'>) => void;
}

export function registerAppPublishingRoutes(fastify: FastifyInstance, deps: PublishingDeps): void {
  const { apps } = deps;
  const notFound = (id: string) =>
    new PayboxError('not_found', `No app "${id}".`, { details: { bachsCode: 'NOT_FOUND' } });

  async function load(clientId: string): Promise<StoredApp> {
    const app = await apps.app(clientId);
    if (!app || app.status === 'deleted') throw notFound(clientId);
    return app;
  }

  const checkDeps = async (): Promise<CheckDeps> => ({
    others: await apps.allApps(),
    probe: deps.probe,
    clock: deps.clock,
    ids: deps.ids,
    organizationId: deps.organizationId,
  });

  fastify.get<{ Params: { clientId: string } }>('/paybox/apps/:clientId', async (request, reply) => {
    deps.authenticate(request);
    return reply.send(serializeAppView(await load(request.params.clientId)));
  });

  /**
   * Edit an app (**Details**, **OAuth**, **Webhooks**). "A change to the
   * name, links, callback addresses, permissions or webhook of an unlisted or
   * public app runs the checks again before it saves. A change that fails is
   * refused, and the app stays as it was. Removing a permission or an event
   * never needs the checks."
   */
  fastify.patch<{ Params: { clientId: string }; Body: Record<string, unknown> }>(
    '/paybox/apps/:clientId',
    async (request, reply) => {
      deps.authenticate(request);
      return withLock(appLock(request.params.clientId), async () => {
        const app = await load(request.params.clientId);
        const body = (request.body ?? {}) as Record<string, unknown>;
        const list = (key: string, current: string[]) => (Array.isArray(body[key]) ? (body[key] as unknown[]).map(String) : current);
        const candidate: StoredApp = {
          ...app,
          name: typeof body.name === 'string' ? body.name.trim() : app.name,
          redirectUris: list('redirect_uris', app.redirectUris),
          scopes: list('scopes', app.scopes),
          webhookUrl: 'webhook_url' in body ? (typeof body.webhook_url === 'string' ? body.webhook_url : null) : app.webhookUrl,
          webhookEvents: list('webhook_events', app.webhookEvents),
          details: parseDetails(body, detailsOf(app)),
        };
        deps.validateCore(candidate);

        const published = visibilityOf(app) !== 'private';
        if (published && needsChecks(app, candidate)) {
          const checks = await runChecks(candidate, await checkDeps());
          if (checks.some((check) => !check.passed)) {
            throw new PayboxError(
              'validation_failed',
              `The change fails the publishing checks, so it was not saved: ${checks
                .filter((check) => !check.passed)
                .map((check) => `${check.check} (${check.message})`)
                .join('; ')}`,
              { details: { bachsCode: 'VALIDATION_ERROR' } },
            );
          }
          candidate.checks = checks;
        }
        await apps.saveApp(candidate);
        return reply.send(serializeAppView(candidate));
      });
    },
  );

  /** **Publish as unlisted** / **Publish as public**: the checks run first. */
  fastify.post<{ Params: { clientId: string }; Body: Record<string, unknown> }>(
    '/paybox/apps/:clientId/publish',
    async (request, reply) => {
      deps.authenticate(request);
      return withLock(appLock(request.params.clientId), async () => {
        const app = await load(request.params.clientId);
        const visibility = (request.body ?? {}).visibility;
        if (visibility !== 'unlisted' && visibility !== 'public') {
          throw new PayboxError('validation_failed', 'visibility must be unlisted or public.', {
            details: { bachsCode: 'VALIDATION_ERROR' },
          });
        }
        if (app.status !== 'active') {
          throw new PayboxError('invalid_state_transition', `A ${app.status} app cannot be published.`, {
            details: { bachsCode: 'CONFLICT' },
          });
        }
        const checks = await runChecks(app, await checkDeps());
        const passed = checks.every((check) => check.passed);
        const saved: StoredApp = { ...app, checks, ...(passed ? { visibility } : {}) };
        await apps.saveApp(saved);
        return reply.send({ ...serializeAppView(saved), published: passed });
      });
    },
  );

  /** **Make private** "takes effect at once". */
  fastify.post<{ Params: { clientId: string } }>('/paybox/apps/:clientId/make-private', async (request, reply) => {
    deps.authenticate(request);
    return withLock(appLock(request.params.clientId), async () => {
      const app = await load(request.params.clientId);
      const saved: StoredApp = { ...app, visibility: 'private' };
      await apps.saveApp(saved);
      return reply.send(serializeAppView(saved));
    });
  });

  /** The app directory (**Apps → Browse**): public apps, each with its install URL. */
  fastify.get('/paybox/app-directory', async (request, reply) => {
    deps.authenticate(request);
    const listed = (await apps.allApps())
      .filter((app) => app.status === 'active' && visibilityOf(app) === 'public')
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.clientId < b.clientId ? -1 : 1));
    return reply.send({
      data: listed.map((app) => {
        const d = detailsOf(app);
        return {
          client_id: app.clientId,
          name: app.name,
          description: d.description,
          install_url: d.installUrl,
          verified_business: true,
        };
      }),
    });
  });
}

/** Does this edit touch what the checks cover? Removals alone never do. */
function needsChecks(before: StoredApp, after: StoredApp): boolean {
  const a = detailsOf(before);
  const b = detailsOf(after);
  const added = (from: string[], to: string[]) => to.some((item) => !from.includes(item));
  return (
    before.name !== after.name ||
    a.websiteUrl !== b.websiteUrl ||
    a.privacyUrl !== b.privacyUrl ||
    a.termsUrl !== b.termsUrl ||
    a.installUrl !== b.installUrl ||
    added(before.redirectUris, after.redirectUris) ||
    added(before.scopes, after.scopes) ||
    added(before.webhookEvents, after.webhookEvents) ||
    before.webhookUrl !== after.webhookUrl
  );
}
