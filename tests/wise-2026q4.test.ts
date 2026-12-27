import { createHash, createHmac } from 'node:crypto';
import { inflateRawSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp, buildContext, loadConfig, type PayboxContext } from '@paybox/api';
import { RecordingTransport } from '@paybox/webhooks';

/**
 * Wise's 2026Q4 additions: account details by id, business lookup, case
 * files, GPI tracking, settlement allocations (HMAC-signed, with their
 * simulation and webhooks), and SAML single sign-on. From the 2026Q4 bundle
 * and the guides it links, read 2026-12-04.
 */
let app: FastifyInstance;
let context: PayboxContext;
let transport: RecordingTransport;

const START = '2026-05-01T00:00:00.000Z';

beforeEach(async () => {
  process.env.PAYBOX_DATABASE = ':memory:';
  process.env.PAYBOX_FREEZE_CLOCK = '1';
  process.env.PAYBOX_START_AT = START;
  process.env.PAYBOX_SEED = 'wise-q4';
  transport = new RecordingTransport();
  const { config } = loadConfig();
  context = await buildContext({ config, transport, logSink: () => {} });
  app = await buildApp(context);
  await app.ready();
});

afterEach(async () => {
  await app.close();
  await context.shutdown();
});

const auth = () => ({ authorization: `Bearer ${context.wiseKeys.apiToken}` });
const get = (url: string) => app.inject({ method: 'GET', url: `/wise${url}`, headers: auth() });
const post = (url: string, body: unknown) =>
  app.inject({
    method: 'POST',
    url: `/wise${url}`,
    headers: { ...auth(), 'content-type': 'application/json' },
    payload: body as object,
  });
const advance = (value: string) =>
  app.inject({ method: 'POST', url: '/api/time', payload: { action: 'advance', value } });

async function profileId(type: 'PERSONAL' | 'BUSINESS' = 'PERSONAL'): Promise<number> {
  return ((await get('/v2/profiles')).json().find((p: { type: string }) => p.type === type).id) as number;
}

/** multipart/form-data from named parts, with the exact bytes given. */
function multipart(parts: Array<{ name: string; bytes: Buffer; filename?: string; type?: string }>) {
  const boundary = '----paybox-q4';
  const chunks: Buffer[] = [];
  for (const part of parts) {
    const disposition = `form-data; name="${part.name}"${part.filename ? `; filename="${part.filename}"` : ''}`;
    chunks.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: ${disposition}\r\n${part.type ? `Content-Type: ${part.type}\r\n` : ''}\r\n`,
      ),
      part.bytes,
      Buffer.from('\r\n'),
    );
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`));
  return { body: Buffer.concat(chunks), contentType: `multipart/form-data; boundary=${boundary}` };
}

const sha256 = (value: Buffer | string) => createHash('sha256').update(value).digest('hex');

/** Wise's signing algorithm, exactly as guides/developer/auth-and-security/hmac states it. */
function sign(secret: string, timestamp: string, command: Buffer, file: Buffer): string {
  return createHmac('sha256', secret)
    .update(`${timestamp}.${sha256(command)}.${sha256(file)}`, 'utf8')
    .digest('hex');
}

describe('version gating', () => {
  it('serves the additions from 2026Q4 only', async () => {
    expect((await get('/2026Q3/business-registry/lookup?country=GB&registrationNumber=13211214')).statusCode).toBe(404);
    expect((await get('/2026Q4/business-registry/lookup?country=GB&registrationNumber=13211214')).statusCode).toBe(200);
  });
});

describe('account details by id', () => {
  it('serves synthetic GB, US and BE details with valid IBANs, and 404 otherwise', async () => {
    const profile = await profileId();
    const listed = (await get(`/paybox/account-details?profileId=${profile}`)).json();
    expect(listed.map((row: { country: string }) => row.country).sort()).toEqual(['BE', 'GB', 'US']);

    const gb = listed.find((row: { country: string }) => row.country === 'GB');
    const fetched = (await get(`/2026Q4/balances/account-details/${gb.id}`)).json();
    expect(fetched).toMatchObject({ profileId: profile, state: 'ACTIVE', country: 'GB' });
    const iban = fetched.accountIdentification.gbAccountIdentification.iban as string;
    // ISO 13616: move the first four characters to the end; mod 97 is 1.
    const numeric = `${iban.slice(4)}${iban.slice(0, 4)}`.replace(/[A-Z]/g, (char) => String(char.charCodeAt(0) - 55));
    expect(BigInt(numeric) % 97n).toBe(1n);

    expect((await get('/2026Q4/balances/account-details/1')).statusCode).toBe(404);
  });
});

describe('business lookup', () => {
  it('finds Wise’s example businesses in GB, refuses other countries, and 404s the rest', async () => {
    const wiseLtd = (await get('/2026Q4/business-registry/lookup?country=GB&registrationNumber=13211214')).json();
    expect(wiseLtd.business.businessName).toBe('Wise Limited');
    expect(wiseLtd.directors.individuals).toHaveLength(2);

    const kestrel = (await get('/2026Q4/business-registry/lookup?country=GB&registrationNumber=SC654321')).json();
    // "an omitted list means they couldn't be looked up"
    expect(kestrel.ubos).toEqual({});

    expect((await get('/2026Q4/business-registry/lookup?country=DE&registrationNumber=1')).statusCode).toBe(422);
    expect((await get('/2026Q4/business-registry/lookup?country=GB&registrationNumber=')).statusCode).toBe(400);
    expect((await get('/2026Q4/business-registry/lookup?country=GB&registrationNumber=00000000')).statusCode).toBe(404);
  });
});

describe('case files', () => {
  it('uploads a PDF for a profile and lists it', async () => {
    const profile = await profileId();
    const form = multipart([
      { name: 'file', bytes: Buffer.from('%PDF-1.4\n%paybox\n'), filename: 'company-registration.pdf', type: 'application/pdf' },
      { name: 'submissionData', bytes: Buffer.from(JSON.stringify({ profileId: profile, purpose: 'GENERAL' })) },
    ]);
    const created = await app.inject({
      method: 'POST',
      url: '/wise/2026Q4/cases/files',
      headers: { ...auth(), 'content-type': form.contentType },
      payload: form.body,
    });
    expect(created.statusCode, created.body).toBe(201);
    expect(created.json()).toMatchObject({
      profileId: profile,
      fileName: 'company-registration.pdf',
      purpose: 'GENERAL',
      // "ISO 8601 datetime without timezone"
      createdAt: '2026-05-01T00:00:00.000',
    });
    expect(created.json().fileId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4/);

    const listed = (await get(`/2026Q4/cases/files?profileId=${profile}`)).json();
    expect(listed.totalFiles).toBe(1);
    expect(listed.files[0].fileId).toBe(created.json().fileId);
  });
});

describe('GPI tracking', () => {
  it('tracks a sent transfer by id and by UETR, and has nothing for an unsent one', async () => {
    const profile = await profileId();
    const recipient = (
      await post('/v1/accounts', {
        currency: 'GBP',
        type: 'sort_code',
        accountHolderName: 'Jane Doe',
        details: { sortCode: '040075', accountNumber: '37778842' },
      })
    ).json().id;
    const quote = (
      await post(`/v3/profiles/${profile}/quotes`, { sourceCurrency: 'GBP', targetCurrency: 'GBP', sourceAmount: 100 })
    ).json().id;
    const transfer = (
      await post('/v1/transfers', {
        targetAccount: recipient,
        quoteUuid: quote,
        customerTransactionId: 'gpi-1',
        details: { reference: 'gpi' },
      })
    ).json();

    const before = (await post('/2026Q4/gpi-tracking', { identifierType: 'TRANSFER_ID', identifier: String(transfer.id) })).json();
    expect(before.transactions).toEqual([]);

    await post(`/v3/profiles/${profile}/transfers/${transfer.id}/payments`, { type: 'BALANCE' });
    await get(`/v1/simulation/transfers/${transfer.id}/outgoing_payment_sent`);
    const sent = (await post('/2026Q4/gpi-tracking', { identifierType: 'TRANSFER_ID', identifier: String(transfer.id) })).json();
    expect(sent.transactions[0]).toMatchObject({ status: 'ACCC', confirmedAmount: { amount: 100, currency: 'GBP' } });

    const byUetr = (await post('/2026Q4/gpi-tracking', { identifierType: 'UETR', identifier: sent.transactions[0].uetr })).json();
    expect(byUetr.transactions[0].uetr).toBe(sent.transactions[0].uetr);
    expect((await post('/2026Q4/gpi-tracking', { identifierType: 'UETR', identifier: 'not-a-uuid' })).statusCode).toBe(400);
  });
});

describe('settlement allocations', () => {
  it('signs as Wise’s published test vector says', () => {
    // guides/developer/auth-and-security/hmac, "Verify against a known test vector".
    const command = Buffer.from('{"example":"value"}');
    const file = Buffer.from('id,name\n1,test\n');
    expect(sha256(command)).toBe('3f44b77e86ebb03e62eba2476ea87079e10dd8fe1ed155f4d086cf7aad236393');
    expect(sha256(file)).toBe('7ce6d2a68e9bc3fb7f8b1501e78d8f6567a7d87faa87bfe57e1544a942e84f0d');
    expect(sign('test-secret', '1700000000', command, file)).toBe(
      '1023c8e2a19cc42260968ab2dcf1698e8344a2939ac97f686d21aacb650273e2',
    );
  });

  const SAR = Buffer.from(
    [
      'transactionId,profileId,recipientType,sourceCurrency,sourceAmount,targetCurrency,targetAmount,allocationType,paymentReference,reason,createdAt',
      'tx-1,12345678,SELLER,USD,90,USD,90,CREDIT,REF-1,Order 1,2026-05-01T00:00:00Z',
      'tx-2,12345678,PARTNER_FEE,USD,10,USD,10,CREDIT,REF-2,Fee,2026-05-01T00:00:00Z',
    ].join('\n') + '\n',
  );

  function allocate(reference: string, expected: number, headers: Record<string, string> | 'sign' = 'sign') {
    const command = Buffer.from(JSON.stringify({ paymentReference: reference, expectedTotalAmount: expected, currency: 'USD' }));
    const timestamp = String(Math.floor(Date.parse(START) / 1000));
    const signed =
      headers === 'sign'
        ? {
            'x-signature': sign(context.wiseKeys.hmacSecret, timestamp, command, SAR),
            'x-signature-timestamp': timestamp,
          }
        : headers;
    const form = multipart([
      { name: 'command', bytes: command, type: 'application/json' },
      { name: 'file', bytes: SAR, filename: 'sar.csv', type: 'text/csv' },
    ]);
    return app.inject({
      method: 'POST',
      url: '/wise/2026Q4/settlement/allocations',
      headers: { ...auth(), 'content-type': form.contentType, ...signed },
      payload: form.body,
    });
  }

  it('refuses a request that is not signed, or signed wrongly, with Wise’s own detail', async () => {
    expect((await allocate('BYOPSP_x_1', 100, {})).json()).toEqual({ detail: 'Missing required X-Signature header' });
    expect(
      (await allocate('BYOPSP_x_1', 100, { 'x-signature': 'a'.repeat(64), 'x-signature-timestamp': '12' })).json(),
    ).toEqual({ detail: 'Signature timestamp expired' });
    const now = String(Math.floor(Date.parse(START) / 1000));
    expect(
      (await allocate('BYOPSP_x_1', 100, { 'x-signature': 'A'.repeat(64), 'x-signature-timestamp': now })).json(),
    ).toEqual({ detail: 'Invalid signature encoding' });
    expect(
      (await allocate('BYOPSP_x_1', 100, { 'x-signature': 'a'.repeat(64), 'x-signature-timestamp': now })).json(),
    ).toEqual({ detail: 'Invalid signature' });
  });

  it('waits for funds, then matches, settles and completes, with webhooks for each step', async () => {
    await app.inject({
      method: 'POST',
      url: '/api/webhooks/endpoints',
      payload: {
        url: 'https://partner.example/wise',
        provider: 'wise',
        secret: 'unused',
        eventTypes: ['allocations#state-changed', 'settlement#funds-received'],
      },
    });
    const created = await allocate('BYOPSP_test-client_A1', 100);
    expect(created.statusCode, created.body).toBe(202);
    expect(created.json()).toMatchObject({ state: 'MATCHING_FUNDS', expectedTotalAmount: 100, currency: 'USD' });
    const id = created.json().id as string;

    const withIntents = (await get(`/2026Q4/settlement/allocations/${id}?includePaymentIntents=true`)).json();
    expect(withIntents.paymentIntents).toHaveLength(2);
    expect(withIntents.paymentIntents[0]).toMatchObject({ recipientType: 'SELLER', targetAmount: 90, state: 'NEW' });

    const before = await context.engine.getBalance('wise', 'USD');
    // "Must start with 'BYOPSP_'."
    expect((await post('/2026Q4/simulation/settlement/funds', { amount: 100, currency: 'USD', paymentReference: 'PAY-1' })).statusCode).toBe(400);
    const funds = await post('/2026Q4/simulation/settlement/funds', {
      amount: 100,
      currency: 'USD',
      paymentReference: 'BYOPSP_test-client_A1',
    });
    expect(funds.statusCode).toBe(204);

    const after = (await get(`/2026Q4/settlement/allocations/${id}`)).json();
    expect(after.state).toBe('COMPLETED');
    expect(await context.engine.getBalance('wise', 'USD')).toBe(before + 10_000);
    const intent = withIntents.paymentIntents[0].id as string;
    expect((await get(`/2026Q4/settlement/allocations/${id}/payment-intents/${intent}`)).json().state).toBe('SETTLED');

    await advance('1m');
    const bodies = transport.sent
      .filter((call) => call.url === 'https://partner.example/wise')
      .map((call) => JSON.parse(call.body));
    expect(bodies.map((body) => body.event_type)).toContain('settlement#funds-received');
    const states = bodies
      .filter((body) => body.event_type === 'allocations#state-changed')
      .map((body) => body.data.resource.data.newState);
    expect(states).toEqual(['MATCHING_FUNDS', 'MATCHED', 'COMPLETED']);
    expect(bodies.every((body) => body.schema_version === '4.0.0')).toBe(true);
  });

  it('marks an allocation MISMATCHED when the funds disagree', async () => {
    await post('/2026Q4/simulation/settlement/funds', { amount: 50, currency: 'USD', paymentReference: 'BYOPSP_test-client_B2' });
    const created = await allocate('BYOPSP_test-client_B2', 100);
    expect(created.json().state).toBe('MISMATCHED');
    // The rest arrives: the total now matches.
    await post('/2026Q4/simulation/settlement/funds', { amount: 50, currency: 'USD', paymentReference: 'BYOPSP_test-client_B2' });
    expect((await get(`/2026Q4/settlement/allocations/${created.json().id}`)).json().state).toBe('COMPLETED');
  });

  it('creates one allocation when two arrive on one reference at once', async () => {
    // Hold each create just after its duplicate check.
    const state = context.storage.providerState as unknown as { listByPrefix: (...args: unknown[]) => Promise<unknown> };
    const real = state.listByPrefix.bind(context.storage.providerState);
    state.listByPrefix = async (...args: unknown[]) => {
      const rows = await real(...args);
      if (args[1] === 'allocation:') await new Promise((resolve) => setTimeout(resolve, 25));
      return rows;
    };
    const [a, b] = await Promise.all([allocate('BYOPSP_test-client_D4', 100), allocate('BYOPSP_test-client_D4', 100)]);
    state.listByPrefix = real;
    expect([a.statusCode, b.statusCode].sort()).toEqual([202, 400]);
  });

  it('adds up two arrivals of funds on one reference that land at once', async () => {
    const created = await allocate('BYOPSP_test-client_C3', 100);
    expect(created.json().state).toBe('MATCHING_FUNDS');
    // Hold each arrival between reading the running total and recording it.
    const engine = context.engine as unknown as { recordEvent: (...args: unknown[]) => Promise<unknown> };
    const real = engine.recordEvent.bind(context.engine);
    engine.recordEvent = async (...args: unknown[]) => {
      await new Promise((resolve) => setTimeout(resolve, 25));
      return real(...args);
    };
    const half = { amount: 50, currency: 'USD', paymentReference: 'BYOPSP_test-client_C3' };
    const results = await Promise.all([post('/2026Q4/simulation/settlement/funds', half), post('/2026Q4/simulation/settlement/funds', half)]);
    engine.recordEvent = real;
    expect(results.map((r) => r.statusCode)).toEqual([204, 204]);
    expect((await get(`/2026Q4/settlement/allocations/${created.json().id}`)).json().state).toBe('COMPLETED');
  });
});

describe('SAML single sign-on', () => {
  it('publishes SP metadata, starts at a registered IdP, and lands after the ACS', async () => {
    const metadata = await app.inject({ method: 'GET', url: '/wise/2026Q4/saml2/metadata' });
    expect(metadata.headers['content-type']).toContain('application/samlmetadata+xml');
    expect(metadata.body).toContain('/wise/2026Q4/login/saml2/sso');

    expect((await app.inject({ method: 'GET', url: '/wise/2026Q4/saml2/authenticate/acme' })).statusCode).toBe(404);
    await post('/paybox/saml/registrations', { registrationId: 'acme', idpSsoUrl: 'https://idp.example/sso' });
    const start = await app.inject({ method: 'GET', url: '/wise/2026Q4/saml2/authenticate/acme?RelayState=r1' });
    expect(start.statusCode).toBe(302);
    const location = new URL(start.headers.location as string);
    expect(location.origin + location.pathname).toBe('https://idp.example/sso');
    expect(location.searchParams.get('RelayState')).toBe('r1');
    const authn = inflateRawSync(Buffer.from(location.searchParams.get('SAMLRequest')!, 'base64')).toString('utf8');
    expect(authn).toContain('<samlp:AuthnRequest');

    const response = Buffer.from(
      '<samlp:Response xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol"><samlp:Status><samlp:StatusCode Value="urn:oasis:names:tc:SAML:2.0:status:Success"/></samlp:Status></samlp:Response>',
    ).toString('base64');
    const acs = await app.inject({
      method: 'POST',
      url: '/wise/2026Q4/login/saml2/sso',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      payload: new URLSearchParams({ SAMLResponse: response, RelayState: 'https://app.example/after' }).toString(),
    });
    expect(acs.statusCode).toBe(302);
    expect(acs.headers.location).toBe('https://app.example/after');
  });
});
