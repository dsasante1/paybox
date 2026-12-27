import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp, buildContext, loadConfig, type PayboxContext } from '@paybox/api';
import { RecordingTransport } from '@paybox/webhooks';
import { WewireOnboarding, isValidIban, isValidRoutingNumber, onboardingStore, postcodeComplete } from '@paybox/wewire';

/**
 * WeWire sub-customer onboarding: KYC, EDD, beneficial owners, virtual
 * accounts and simulated deposits. Sources read 2026-12-26 from
 * docs.wewire.com (llms-full.txt); paybox's own decisions are listed in
 * docs/wewire.md.
 */
let app: FastifyInstance;
let context: PayboxContext;
let transport: RecordingTransport;

async function boot(autoApprove = false): Promise<void> {
  process.env.PAYBOX_DATABASE = ':memory:';
  process.env.PAYBOX_FREEZE_CLOCK = '1';
  process.env.PAYBOX_START_AT = '2026-05-01T00:00:00.000Z';
  process.env.PAYBOX_SEED = 'wewire-onboarding';
  transport = new RecordingTransport();
  const { config } = loadConfig();
  if (autoApprove) config.providers.wewire = { enabled: true, autoApproveSubCustomers: true };
  context = await buildContext({ config, transport, logSink: () => {} });
  app = await buildApp(context);
  await app.ready();
  const hook = await app.inject({
    method: 'POST',
    url: '/api/webhooks/endpoints',
    payload: {
      url: 'https://example.test/hook',
      provider: 'wewire',
      secret: 'whsec_cGF5Ym94LXdld2lyZS10ZXN0LXNlY3JldA==',
    },
  });
  expect(hook.statusCode).toBe(201);
}

beforeEach(() => boot());

afterEach(async () => {
  await app.close();
  await context.shutdown();
});

const auth = () => ({ 'ww-api-key': context.wewireKeys.secretKey, 'content-type': 'application/json' });
const post = (url: string, body: unknown = {}) =>
  app.inject({ method: 'POST', url: `/wewire${url}`, headers: auth(), payload: body as object });
const patch = (url: string, body: unknown = {}) =>
  app.inject({ method: 'PATCH', url: `/wewire${url}`, headers: auth(), payload: body as object });
const del = (url: string) =>
  app.inject({ method: 'DELETE', url: `/wewire${url}`, headers: { 'ww-api-key': context.wewireKeys.secretKey } });
const get = (url: string) =>
  app.inject({ method: 'GET', url: `/wewire${url}`, headers: { 'ww-api-key': context.wewireKeys.secretKey } });
const advance = (value: string) =>
  app.inject({ method: 'POST', url: '/api/time', payload: { action: 'advance', value } });

/** Each delivered webhook of one type, oldest first. */
const hooks = (eventType: string) =>
  transport.sent
    .map((call) => JSON.parse(call.body) as { eventType: string; data: Record<string, unknown> })
    .filter((body) => body.eventType === eventType);

const JPEG = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQ==';
const PDF = 'data:application/pdf;base64,JVBERi0xLjQK';

async function individual(overrides: Record<string, unknown> = {}): Promise<string> {
  const response = await post('/v1/subcustomers', {
    type: 'INDIVIDUAL',
    firstName: 'Kwame',
    lastName: 'Mensah',
    email: 'kwame@example.com',
    country: 'GHA',
    purpose: ['PAYOUT', 'COLLECTION'],
    ...overrides,
  });
  expect(response.statusCode).toBe(200);
  return response.json().id as string;
}

const individualKyc = (overrides: Record<string, unknown> = {}) => ({
  type: 'INDIVIDUAL',
  data: {
    firstName: 'Kwame',
    lastName: 'Mensah',
    gender: 'M',
    dateOfBirth: '1992-04-17',
    nationality: 'GHA',
    phoneNumber: '+233201234567',
    idType: 'NATIONAL_ID',
    idIssuingCountry: 'GHA',
    idFileFront: JPEG,
    idFileBack: JPEG,
    proofOfAddressFile: PDF,
    address: {
      addressLine1: '15 Independence Avenue',
      city: 'Accra',
      stateProvince: 'Greater Accra',
      postalCode: 'GA-100',
      country: 'GHA',
    },
    ...overrides,
  },
});

const decide = (id: string, body: Record<string, unknown>) => post(`/paybox/subcustomers/${id}/kyc-decision`, body);

/** An individual all the way to EDD-approved. */
async function approvedIndividual(overrides: Record<string, unknown> = {}, kyc: Record<string, unknown> = {}) {
  const id = await individual(overrides);
  expect((await post(`/v1/subcustomers/${id}/kyc`, individualKyc(kyc))).statusCode).toBe(200);
  expect((await decide(id, { onboardingStatus: 'APPROVED', enhancedKycStatus: 'APPROVED' })).statusCode).toBe(200);
  return id;
}

async function business(businessType: 'GENERAL_BUSINESS' | 'SOLE_PROPRIETORSHIP' = 'GENERAL_BUSINESS') {
  const response = await post('/v1/subcustomers', {
    type: 'BUSINESS',
    businessName: 'Northwind Trading Ltd',
    businessType,
    email: 'ops@northwind.example',
    country: 'GBR',
    purpose: ['PAYOUT'],
  });
  expect(response.statusCode).toBe(200);
  return response.json().id as string;
}

const owner = (email: string, categories: string[], extra: Record<string, unknown> = {}) => ({
  categories,
  shareSize: 50,
  individual: {
    firstName: 'Grace',
    lastName: 'Hopper',
    dateOfBirth: '1980-12-09',
    gender: 'F',
    nationality: 'GBR',
    email,
    phone: '+447700900123',
    address: { country: 'GBR', town: 'London', street: '1 High Street', postCode: 'SW1Y 4LE' },
    idType: 'PASSPORT',
    idFileFront: JPEG,
    proofOfAddressFile: PDF,
    ...extra,
  },
});

/** A general business with everything its submission needs. */
async function completeGeneralBusiness(company: Record<string, unknown> = {}): Promise<string> {
  const id = await business();
  const upload = async (docType: string) => {
    const response = await post(`/v1/subcustomers/${id}/documents`, { docType, file: PDF });
    expect(response.statusCode).toBe(200);
    return response.json().fileId as string;
  };
  for (const docType of ['PROOF_OF_ADDRESS', 'STATE_REGISTRY', 'INCORPORATION_CERT', 'DIRECTORS_REGISTRY', 'SHAREHOLDER_REGISTRY']) {
    await upload(docType);
  }
  const questionnaire = {
    businessDescription: 'Wholesale trading of cocoa and shea.',
    operatingAddressSameAsBusiness: true,
    expectedMonthlyVolume: '100k-500k',
    businessBankStatement: await upload('businessBankStatement'),
    boardResolution: await upload('boardResolution'),
    uboCertificate: await upload('uboCertificate'),
    residentialProof: [await upload('residentialProof')],
  };
  const details = await post(`/v1/subcustomers/${id}/kyc`, {
    type: 'BUSINESS',
    data: {
      company: {
        companyName: 'Northwind Trading Ltd',
        registrationNumber: '12345678',
        type: 'PRIVATE_LIMITED_LIABILITY_COMPANY',
        incorporatedOn: '2019-03-01',
        taxId: 'GB123456789',
        phone: '+442071234567',
        address: { country: 'GBR', state: 'England', town: 'London', street: '1 High Street', postCode: 'SW1Y 4LE' },
        ...company,
      },
      questionnaire,
    },
  });
  expect(details.statusCode).toBe(200);
  expect((await post(`/v1/subcustomers/${id}/beneficial-owners`, owner('ubo@northwind.example', ['ubo', 'shareholder']))).statusCode).toBe(200);
  expect((await post(`/v1/subcustomers/${id}/beneficial-owners`, owner('director@northwind.example', ['director']))).statusCode).toBe(200);
  return id;
}

describe('sub-customer KYC (individual)', () => {
  it('starts DRAFT, cannot pay out, and moves to IN_REVIEW on submission', async () => {
    const id = await individual();
    expect((await get(`/v1/subcustomers/${id}`)).json()).toMatchObject({
      onboardingStatus: 'DRAFT',
      enhancedKycStatus: 'NOT_STARTED',
    });

    const payout = await post('/v1/transactions/initiate-payout', {
      idempotencyKey: 'blocked-1',
      from: 'USD',
      to: 'USD',
      amount: 10,
      beneficiaryAccountId: 'ben_missing',
      description: 'x',
      purposeCode: 'SUPPLIER_PAYMENT',
      subCustomerId: id,
    });
    expect(payout.statusCode).toBe(400);

    const submitted = await post(`/v1/subcustomers/${id}/kyc`, individualKyc());
    expect(submitted.statusCode).toBe(200);
    expect(submitted.json()).toEqual({ message: 'KYC submitted for subcustomer' });
    expect((await get(`/v1/subcustomers/${id}`)).json().onboardingStatus).toBe('IN_REVIEW');

    // Locked while in review.
    expect((await post(`/v1/subcustomers/${id}/kyc`, individualKyc())).statusCode).toBe(400);

    await advance('1h');
    const [event] = hooks('subcustomer.kyc_status_updated');
    expect(event!.data).toMatchObject({
      subCustomerId: id,
      type: 'INDIVIDUAL',
      onboardingStatus: 'IN_REVIEW',
      name: 'Kwame Mensah',
      status: 'ACTIVE',
      feedback: null,
    });
    // An individual is decided by a person, never on a timer.
    expect((await get(`/v1/subcustomers/${id}`)).json().onboardingStatus).toBe('IN_REVIEW');
  });

  it('enforces the published file rules', async () => {
    const id = await individual();
    // idFileBack is required for a non-Nigerian national ID…
    const noBack = await post(`/v1/subcustomers/${id}/kyc`, individualKyc({ idFileBack: undefined }));
    expect(noBack.statusCode).toBe(400);
    expect(noBack.json().error.code).toBe('VALIDATION_FAILED');
    // …and an ID image must be JPEG or PNG.
    expect((await post(`/v1/subcustomers/${id}/kyc`, individualKyc({ idFileFront: PDF }))).statusCode).toBe(400);
    // A passport has no back.
    const passport = await post(`/v1/subcustomers/${id}/kyc`, individualKyc({ idType: 'PASSPORT', idFileBack: undefined }));
    expect(passport.statusCode).toBe(200);
  });

  it('takes a resubmission with WeWire’s feedback, then approval', async () => {
    const id = await individual();
    await post(`/v1/subcustomers/${id}/kyc`, individualKyc());
    const resubmit = await decide(id, { onboardingStatus: 'RESUBMISSION' });
    expect(resubmit.json().onboardingStatus).toBe('RESUBMISSION');
    await advance('1s');
    const sent = hooks('subcustomer.kyc_status_updated').at(-1)!;
    expect(sent.data).toMatchObject({
      onboardingStatus: 'RESUBMISSION',
      feedback: [{ field: 'idFileFront', idType: 'NATIONAL_ID', labels: ['UNSATISFACTORY_PHOTOS'], canResubmit: true }],
    });

    expect((await post(`/v1/subcustomers/${id}/kyc`, individualKyc())).statusCode).toBe(200);
    expect((await decide(id, { onboardingStatus: 'APPROVED' })).json()).toMatchObject({
      onboardingStatus: 'APPROVED',
      enhancedKycStatus: 'NOT_STARTED',
    });
    // Only IN_REVIEW can be decided.
    expect((await decide(id, { onboardingStatus: 'REJECTED' })).statusCode).toBe(400);
  });

  it('walks the hosted link through EDD', async () => {
    const id = await individual();
    const first = (await get(`/v1/subcustomers/${id}/kyc-link`)).json();
    expect(first.stage).toBe('ONBOARDING');
    const page = new URL(first.url).pathname;
    expect((await app.inject({ method: 'GET', url: page })).statusCode).toBe(200);
    await app.inject({ method: 'POST', url: page });
    expect((await get(`/v1/subcustomers/${id}`)).json().onboardingStatus).toBe('IN_REVIEW');
    await decide(id, { onboardingStatus: 'APPROVED' });

    // Generating the EDD link creates the check.
    expect((await get(`/v1/subcustomers/${id}/kyc-link`)).json().stage).toBe('ENHANCED_KYC');
    expect((await get(`/v1/subcustomers/${id}`)).json().enhancedKycStatus).toBe('REQUESTED');
    await app.inject({ method: 'POST', url: page });
    expect((await get(`/v1/subcustomers/${id}/kyc-link`)).json().stage).toBe('ENHANCED_KYC_IN_REVIEW');
    await decide(id, { enhancedKycStatus: 'APPROVED' });
    expect((await get(`/v1/subcustomers/${id}/kyc-link`)).json().stage).toBe('COMPLETE');

    await advance('1s');
    const edd = hooks('subcustomer.enhanced_kyc_status_updated').map((event) => [
      event.data.previousEnhancedKycStatus,
      event.data.enhancedKycStatus,
    ]);
    expect(edd).toEqual([
      ['NOT_STARTED', 'REQUESTED'],
      ['REQUESTED', 'PENDING'],
      ['PENDING', 'APPROVED'],
    ]);
  });

  it('moves ACTION_REQUIRED back to PENDING when the hosted EDD page is finished again', async () => {
    const id = await individual();
    await post(`/v1/subcustomers/${id}/kyc`, individualKyc());
    await decide(id, { onboardingStatus: 'APPROVED' });
    const page = new URL((await get(`/v1/subcustomers/${id}/kyc-link`)).json().url).pathname;
    await app.inject({ method: 'POST', url: page });
    await decide(id, { enhancedKycStatus: 'ACTION_REQUIRED' });
    expect((await get(`/v1/subcustomers/${id}/kyc-link`)).json().stage).toBe('ENHANCED_KYC');
    // "Finishing the page makes it PENDING" (docs/wewire.md).
    await app.inject({ method: 'POST', url: page });
    expect((await get(`/v1/subcustomers/${id}`)).json().enhancedKycStatus).toBe('PENDING');
  });

  it('can be approved at creation with the config switch', async () => {
    await app.close();
    await context.shutdown();
    await boot(true);
    const id = await individual();
    expect((await get(`/v1/subcustomers/${id}`)).json()).toMatchObject({
      onboardingStatus: 'APPROVED',
      enhancedKycStatus: 'APPROVED',
    });
  });
});

describe('sub-customer KYC (business)', () => {
  it('publishes its requirements', async () => {
    const general = (await get(`/v1/subcustomers/${await business()}/kyc-requirements`)).json();
    expect(general.businessType).toBe('GENERAL_BUSINESS');
    expect(general.beneficialOwners.filter((role: { required: boolean }) => role.required).map((role: { category: string }) => role.category)).toEqual([
      'ubo',
      'director',
      'shareholder',
    ]);
    expect(general.questionnaire.map((question: { key: string }) => question.key)).toContain('uboCertificate');
    // Individuals have no requirements endpoint.
    expect((await get(`/v1/subcustomers/${await individual()}/kyc-requirements`)).statusCode).toBe(400);
  });

  it('refuses an incomplete submission and names what is missing', async () => {
    const id = await business();
    const response = await post(`/v1/subcustomers/${id}/kyc/submit`);
    expect(response.statusCode).toBe(400);
    expect(response.json().error.code).toBe('BUSINESS_KYC_INCOMPLETE');
    expect(response.json().error.message).toContain('beneficial owner with category director');
  });

  it('is approved automatically a few seconds after IN_REVIEW, owners with it', async () => {
    const id = await completeGeneralBusiness();
    const submitted = await post(`/v1/subcustomers/${id}/kyc/submit`);
    expect(submitted.json()).toEqual({ onboardingStatus: 'IN_REVIEW', submittedAt: '2026-05-01T00:00:00.000Z' });
    // Locked while in review.
    expect((await post(`/v1/subcustomers/${id}/documents`, { docType: 'PROOF_OF_ADDRESS', file: PDF })).statusCode).toBe(400);

    await advance('10s');
    expect((await get(`/v1/subcustomers/${id}`)).json()).toMatchObject({
      onboardingStatus: 'APPROVED',
      enhancedKycStatus: 'NOT_STARTED',
    });
    const owners = (await get(`/v1/subcustomers/${id}/beneficial-owners`)).json();
    expect(owners.map((row: { status: string }) => row.status)).toEqual(['APPROVED', 'APPROVED']);
    expect(hooks('subcustomer.beneficial_owner.status_updated')).toHaveLength(2);
    expect(hooks('subcustomer.kyc_status_updated').map((event) => event.data.onboardingStatus)).toEqual([
      'IN_REVIEW',
      'APPROVED',
    ]);
  });

  it('sends an incomplete postcode back for resubmission, then approves the fix', async () => {
    const id = await completeGeneralBusiness({
      address: { country: 'GBR', state: 'England', town: 'London', street: '1 High Street', postCode: 'SW1Y' },
    });
    await post(`/v1/subcustomers/${id}/kyc/submit`);
    await advance('10s');
    expect((await get(`/v1/subcustomers/${id}`)).json().onboardingStatus).toBe('RESUBMISSION');
    const [, back] = hooks('subcustomer.kyc_status_updated');
    expect(back!.data.feedback).toEqual([
      expect.objectContaining({ field: 'company.address.postCode', labels: ['ADDITIONAL_DATA_REQUIRED'], canResubmit: true }),
    ]);

    const company = await post(`/v1/subcustomers/${id}/kyc`, {
      type: 'BUSINESS',
      data: {
        company: {
          companyName: 'Northwind Trading Ltd',
          registrationNumber: '12345678',
          type: 'PRIVATE_LIMITED_LIABILITY_COMPANY',
          incorporatedOn: '2019-03-01',
          taxId: 'GB123456789',
          phone: '+442071234567',
          address: { country: 'GBR', state: 'England', town: 'London', street: '1 High Street', postCode: 'SW1Y 4LE' },
        },
        questionnaire: (await context.storage.providerState.get('wewire', `kyc:${id}`))
          ? JSON.parse((await context.storage.providerState.get('wewire', `kyc:${id}`))!).questionnaire
          : {},
      },
    });
    expect(company.statusCode).toBe(200);
    await post(`/v1/subcustomers/${id}/kyc/submit`);
    await advance('10s');
    expect((await get(`/v1/subcustomers/${id}`)).json().onboardingStatus).toBe('APPROVED');
  });

  it('flags a malformed US tax ID', async () => {
    const id = await completeGeneralBusiness({
      taxId: '12345',
      address: { country: 'USA', state: 'California', town: 'San Jose', street: '1 First St', postCode: '95113' },
    });
    await post(`/v1/subcustomers/${id}/kyc/submit`);
    await advance('10s');
    const last = hooks('subcustomer.kyc_status_updated').at(-1)!;
    expect(last.data.onboardingStatus).toBe('RESUBMISSION');
    expect(last.data.feedback).toEqual([expect.objectContaining({ field: 'company.taxId', labels: ['INCORRECT_SOCIAL_NUMBER'] })]);
  });

  it('honours idempotency keys and unique owner emails', async () => {
    const id = await business();
    const first = await post(`/v1/subcustomers/${id}/documents`, { docType: 'PROOF_OF_ADDRESS', file: PDF, idempotencyKey: 'poa-1' });
    const again = await post(`/v1/subcustomers/${id}/documents`, { docType: 'PROOF_OF_ADDRESS', file: PDF, idempotencyKey: 'poa-1' });
    expect(again.json()).toEqual(first.json());
    expect(first.json()).toMatchObject({ docType: 'PROOF_OF_ADDRESS', mimeType: 'application/pdf' });
    expect((await post(`/v1/subcustomers/${id}/documents`, { docType: 'SELFIE', file: PDF })).statusCode).toBe(400);

    const added = await post(`/v1/subcustomers/${id}/beneficial-owners`, { ...owner('a@x.example', ['ubo']), idempotencyKey: 'o-1' });
    const replay = await post(`/v1/subcustomers/${id}/beneficial-owners`, { ...owner('a@x.example', ['ubo']), idempotencyKey: 'o-1' });
    expect(replay.json().id).toBe(added.json().id);
    expect((await post(`/v1/subcustomers/${id}/beneficial-owners`, owner('a@x.example', ['director']))).statusCode).toBe(409);
    // A general business's owners need a proof of address.
    expect(
      (await post(`/v1/subcustomers/${id}/beneficial-owners`, owner('b@x.example', ['director'], { proofOfAddressFile: undefined }))).statusCode,
    ).toBe(400);

    const ownerId = added.json().id as string;
    const changed = await patch(`/v1/subcustomers/${id}/beneficial-owners/${ownerId}`, { shareSize: 75 });
    expect(changed.json()).toMatchObject({ id: ownerId, shareSize: 75, status: 'PENDING', requiresHostedFlow: false });
    expect((await del(`/v1/subcustomers/${id}/beneficial-owners/${ownerId}`)).statusCode).toBe(200);
    expect((await get(`/v1/subcustomers/${id}/beneficial-owners/${ownerId}`)).statusCode).toBe(404);
  });

  it('sends a sole proprietor through the hosted owner step', async () => {
    const id = await business('SOLE_PROPRIETORSHIP');
    const added = await post(`/v1/subcustomers/${id}/beneficial-owners`, owner('sole@x.example', ['ubo'], { proofOfAddressFile: undefined }));
    expect(added.json()).toMatchObject({ requiresHostedFlow: true, status: 'ACTION_REQUIRED' });
    const link = new URL(added.json().kycLink as string).pathname;
    expect((await post(`/v1/subcustomers/${id}/beneficial-owners`, owner('two@x.example', ['ubo']))).statusCode).toBe(400);

    await app.inject({ method: 'POST', url: link });
    expect((await get(`/v1/subcustomers/${id}/beneficial-owners/${added.json().id}`)).json()).toMatchObject({
      status: 'PENDING',
    });
    expect((await get(`/v1/subcustomers/${id}/beneficial-owners/${added.json().id}`)).json().kycLink).toBeUndefined();
  });
});

describe('virtual accounts', () => {
  it('refuses an individual without EDD, then issues a GBP account through its lifecycle', async () => {
    const id = await individual();
    await post(`/v1/subcustomers/${id}/kyc`, individualKyc());
    expect((await post(`/v1/subcustomers/${id}/accounts/request`, { currency: 'GBP' })).json().error.code).toBe(
      'BUSINESS_KYC_INCOMPLETE',
    );
    await decide(id, { onboardingStatus: 'APPROVED' });
    const edd = await post(`/v1/subcustomers/${id}/accounts/request`, { currency: 'GBP' });
    expect(edd.statusCode).toBe(403);
    expect(edd.json().error.code).toBe('SUBCUSTOMER_ENHANCED_KYC_REQUIRED');
    await decide(id, { enhancedKycStatus: 'APPROVED' });

    const requested = await post(`/v1/subcustomers/${id}/accounts/request`, { currency: 'GBP' });
    expect(requested.statusCode).toBe(200);
    const account = requested.json();
    expect(account).toMatchObject({
      status: 'REQUESTED',
      currency: 'GBP',
      accountType: 'INDIVIDUAL',
      accountNumber: null,
      paymentRails: [],
      subCustomerId: id,
    });
    // One request at a time.
    expect((await post(`/v1/subcustomers/${id}/accounts/request`, { currency: 'EUR' })).statusCode).toBe(400);

    await advance('10s');
    const active = (await get(`/v1/subcustomers/${id}/accounts/${account.id}`)).json();
    expect(active.status).toBe('ACTIVE');
    expect(isValidIban(active.iban)).toBe(true);
    expect(active.paymentRails).toEqual(['FPS', 'SEPA', 'SWIFT']);
    expect(active.bankName).toContain('not a real bank');
    expect(hooks('virtual_account.status_updated').map((event) => event.data.status)).toEqual([
      'REQUESTED',
      'PENDING',
      'ACTIVE',
    ]);
    expect(hooks('virtual_account.status_updated').at(-1)!.data.accountId).toBe(account.id);

    expect((await post(`/v1/subcustomers/${id}/accounts/request`, { currency: 'GBP' })).statusCode).toBe(409);
    expect((await get(`/v1/subcustomers/${id}/accounts`)).json()).toHaveLength(1);
  });

  it('simulates a deposit into the sub-customer’s wallet and fires transaction.pay_in', async () => {
    const id = await approvedIndividual();
    const account = (await post(`/v1/subcustomers/${id}/accounts/request`, { currency: 'EUR' })).json();
    // Not before it is ACTIVE.
    expect((await post(`/v1/subcustomers/${id}/accounts/${account.id}/simulate-deposit`, { amount: 10, currency: 'EUR' })).statusCode).toBe(400);
    await advance('10s');
    expect((await post(`/v1/subcustomers/${id}/accounts/${account.id}/simulate-deposit`, { amount: 10, currency: 'GBP' })).statusCode).toBe(400);

    const first = await post(`/v1/subcustomers/${id}/accounts/${account.id}/simulate-deposit`, { amount: 250.5, currency: 'EUR' });
    expect(first.statusCode).toBe(200);
    expect(first.json().message).toBe('Deposit processed successfully');
    await post(`/v1/subcustomers/${id}/accounts/${account.id}/simulate-deposit`, { amount: 100, currency: 'EUR' });

    const wallets = (await get(`/v1/subcustomers/${id}/wallets`)).json().data;
    expect(wallets.find((wallet: { currency: string }) => wallet.currency === 'EUR').balance).toBe(350.5);

    await advance('1s');
    const payIns = hooks('transaction.pay_in').map((event) => event.data);
    expect(payIns).toHaveLength(2);
    expect(payIns[0]).toMatchObject({
      transactionId: first.json().transactionId,
      amount: 250.5,
      balanceBefore: 0,
      balanceAfter: 250.5,
      currency: 'EUR',
      status: 'SUCCESSFUL',
      type: 'CREDIT',
      channel: 'AUTOMATED_DEPOSIT',
      paymentRail: 'SEPA',
      subCustomerId: id,
    });
    expect(payIns[1]).toMatchObject({ balanceBefore: 250.5, balanceAfter: 350.5 });

    const listed = (await get(`/v1/transactions?subCustomerId=${id}&type=CREDIT`)).json();
    expect(listed.data.map((row: { channel: string }) => row.channel)).toEqual(['AUTOMATED_DEPOSIT', 'AUTOMATED_DEPOSIT']);
    expect((await get(`/v1/transactions/${first.json().transactionId}`)).json().amount).toBe(250.5);
  });

  it('suspends and reactivates, and a suspended account takes no deposit', async () => {
    const id = await approvedIndividual();
    const account = (await post(`/v1/subcustomers/${id}/accounts/request`, { currency: 'GBP' })).json();
    expect((await patch(`/v1/subcustomers/${id}/accounts/${account.id}/suspend`)).statusCode).toBe(400);
    await advance('10s');
    expect((await patch(`/v1/subcustomers/${id}/accounts/${account.id}/suspend`)).json().status).toBe('SUSPENDED');
    expect((await post(`/v1/subcustomers/${id}/accounts/${account.id}/simulate-deposit`, { amount: 1, currency: 'GBP' })).statusCode).toBe(400);
    expect((await patch(`/v1/subcustomers/${id}/accounts/${account.id}/reactivate`)).json().status).toBe('ACTIVE');
  });

  it('enforces the USD questions and denies an excluded location', async () => {
    const id = await approvedIndividual(
      { email: 'ny@example.com', country: 'USA' },
      { address: { addressLine1: '1 Main St', city: 'New York', stateProvince: 'NY', postalCode: '10001', country: 'USA' }, tin: '123456789' },
    );
    const missing = await post(`/v1/subcustomers/${id}/accounts/request`, { currency: 'USD', sourceOfFunds: 'company_funds' });
    expect(missing.statusCode).toBe(400);
    expect(missing.json().error.message).toContain('employment_status');
    expect(missing.json().error.message).toContain('company_funds cannot be used');

    const requested = await post(`/v1/subcustomers/${id}/accounts/request`, {
      currency: 'USD',
      sourceOfFunds: 'salary',
      employment_status: 'employed',
      agreements_accepted_at: '2026-04-30T09:30:00Z',
    });
    expect(requested.statusCode).toBe(200);
    await advance('10s');
    expect((await get(`/v1/subcustomers/${id}/accounts/${requested.json().id}`)).json().status).toBe('DENIED');
  });

  it('issues a USD account with a valid routing number', async () => {
    const id = await approvedIndividual({ email: 'ca@example.com', country: 'GHA' });
    const requested = await post(`/v1/subcustomers/${id}/accounts/request`, {
      currency: 'USD',
      sourceOfFunds: 'salary',
      employment_status: 'employed',
      agreements_accepted_at: '2026-04-30T09:30:00Z',
    });
    await advance('10s');
    const active = (await get(`/v1/subcustomers/${id}/accounts/${requested.json().id}`)).json();
    expect(active.status).toBe('ACTIVE');
    expect(isValidRoutingNumber(active.routingNumber)).toBe(true);
    expect(active.paymentRails).toEqual(['ACH', 'WIRE']);
  });

  it('validates the Ghana Card and GhanaPostGPS formats for GHS', async () => {
    const id = await approvedIndividual();
    const bad = await post(`/v1/subcustomers/${id}/accounts/request`, { currency: 'GHS', idNumber: 'GHA-1', gpsAddress: 'GA-184-2451' });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error.code).toBe('VALIDATION_FAILED');
    const good = await post(`/v1/subcustomers/${id}/accounts/request`, {
      currency: 'GHS',
      idNumber: 'GHA-100675902-9',
      gpsAddress: 'GA-184-2451',
    });
    expect(good.statusCode).toBe(200);
    expect((await post(`/v1/subcustomers/${id}/accounts/request`, { currency: 'NGN' })).statusCode).toBe(400);
  });
});

describe('postcode completeness (paybox’s reading)', () => {
  it('treats an outward code alone as incomplete', () => {
    expect(postcodeComplete('SW1Y')).toBe(false);
    expect(postcodeComplete('DA1')).toBe(false);
    expect(postcodeComplete('SW1Y 4LE')).toBe(true);
    expect(postcodeComplete('95113')).toBe(true);
    expect(postcodeComplete('GA-100')).toBe(true);
  });
});

describe('review regressions', () => {
  it('issues one account when two requests race', async () => {
    const id = await approvedIndividual();
    const results = await Promise.all([
      post(`/v1/subcustomers/${id}/accounts/request`, { currency: 'GBP' }),
      post(`/v1/subcustomers/${id}/accounts/request`, { currency: 'EUR' }),
    ]);
    expect(results.map((r) => r.statusCode).sort()).toEqual([200, 400]);
    expect((await get(`/v1/subcustomers/${id}/accounts`)).json()).toHaveLength(1);
  });

  it('announces one EDD change when the same decision arrives twice at once', async () => {
    const id = await individual();
    await post(`/v1/subcustomers/${id}/kyc`, individualKyc());
    // Hold each decision between its read and its transaction.
    const engine = context.engine as unknown as { recordEvent: (...args: unknown[]) => Promise<unknown> };
    const real = engine.recordEvent.bind(context.engine);
    engine.recordEvent = async (...args: unknown[]) => {
      await new Promise((resolve) => setTimeout(resolve, 25));
      return real(...args);
    };
    await Promise.all([decide(id, { enhancedKycStatus: 'APPROVED' }), decide(id, { enhancedKycStatus: 'APPROVED' })]);
    engine.recordEvent = real;
    await advance('1s');
    expect(hooks('subcustomer.enhanced_kyc_status_updated')).toHaveLength(1);
  });

  it('does not move or re-announce an owner from a stale copy', async () => {
    const id = await completeGeneralBusiness();
    const store = onboardingStore(context.storage, context.clock);
    const [stale] = await store.owners(id);
    const onboarding = new WewireOnboarding({ engine: context.engine, storage: context.storage, clock: context.clock, ids: context.ids });
    await onboarding.setOwnerStatus(stale!, 'APPROVED');
    // The copy still says PENDING; the owner is APPROVED now.
    await onboarding.setOwnerStatus(stale!, 'ACTION_REQUIRED');
    expect((await store.owner(id, stale!.id))!.status).toBe('APPROVED');
    await advance('1s');
    expect(hooks('subcustomer.beneficial_owner.status_updated')).toHaveLength(1);
  });

  it('leaves no account behind when its provisioning job cannot be queued', async () => {
    const id = await approvedIndividual();
    // Fail the first job enqueued, wherever it is written from.
    let armed = true;
    const fail = (jobs: { enqueue: (...args: unknown[]) => Promise<unknown> }) => {
      const real = jobs.enqueue.bind(jobs);
      jobs.enqueue = async (...args: unknown[]) => {
        if (armed) {
          armed = false;
          throw new Error('simulated crash before the job was queued');
        }
        return real(...args);
      };
    };
    fail(context.storage.jobs as never);
    const storage = context.storage as unknown as { transaction: (fn: (tx: unknown) => Promise<unknown>) => Promise<unknown> };
    const realTransaction = storage.transaction.bind(context.storage);
    storage.transaction = (fn) =>
      realTransaction(async (tx) => {
        fail((tx as { jobs: never }).jobs);
        return fn(tx);
      });
    const failed = await post(`/v1/subcustomers/${id}/accounts/request`, { currency: 'GBP' });
    expect(failed.statusCode).toBeGreaterThanOrEqual(500);
    // Nothing stuck at REQUESTED, so the retry is not refused as in flight.
    const retried = await post(`/v1/subcustomers/${id}/accounts/request`, { currency: 'GBP' });
    expect(retried.statusCode, retried.body).toBe(200);
  });

  it('does not let a kyc-link that lost the race undo an EDD decision', async () => {
    const id = await individual();
    await post(`/v1/subcustomers/${id}/kyc`, individualKyc());
    expect((await decide(id, { onboardingStatus: 'APPROVED' })).statusCode).toBe(200);
    // Hold the link's move (to REQUESTED) so the decision commits first.
    const engine = context.engine as unknown as { recordEvent: (...args: { data?: { enhancedKycStatus?: string } }[]) => Promise<unknown> };
    const real = engine.recordEvent.bind(context.engine);
    engine.recordEvent = async (...args) => {
      if (args[0]?.data?.enhancedKycStatus === 'REQUESTED') await new Promise((resolve) => setTimeout(resolve, 25));
      return real(...args);
    };
    await Promise.all([get(`/v1/subcustomers/${id}/kyc-link`), decide(id, { enhancedKycStatus: 'APPROVED' })]);
    engine.recordEvent = real;
    expect((await get(`/v1/subcustomers/${id}`)).json().enhancedKycStatus).toBe('APPROVED');
  });

  it('keeps both statuses when onboarding and EDD are decided at once', async () => {
    const id = await individual();
    await post(`/v1/subcustomers/${id}/kyc`, individualKyc());
    await Promise.all([decide(id, { onboardingStatus: 'APPROVED' }), decide(id, { enhancedKycStatus: 'APPROVED' })]);
    expect((await get(`/v1/subcustomers/${id}`)).json()).toMatchObject({
      onboardingStatus: 'APPROVED',
      enhancedKycStatus: 'APPROVED',
    });
  });
});
