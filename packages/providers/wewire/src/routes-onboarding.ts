import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { PayboxError, escapeHtml, renderHostedPage, type Clock, type IdFactory, type Subaccount } from '@paybox/shared';
import type { Storage } from '@paybox/core';
import { toMinor } from './money.js';
import { serializeSubCustomer } from './serializers.js';
import {
  ACCOUNT_CURRENCIES,
  DOCUMENT_TYPES,
  ENHANCED_KYC_STATUSES,
  EXCLUDED_COUNTRIES,
  IMAGE_TYPES,
  MB,
  MONTHLY_VOLUMES,
  accountDetailsFor,
  acceptedDocTypes,
  assertEditable,
  businessTypeOf,
  checkDataUri,
  enhancedStatusOf,
  kycRequirements,
  kycStage,
  missingForSubmit,
  onboardingStatusOf,
  onboardingStore,
  serializeOwner,
  serializeVirtualAccount,
  typeOf,
  uuidFrom,
  type Feedback,
  type OwnerCategory,
  type StoredOwner,
  type StoredVirtualAccount,
  type WewireOnboarding,
} from './onboarding.js';

/**
 * Sub-customer KYC, beneficial owners and virtual accounts
 * (`/v1/subcustomers/{id}/…`), plus the emulator-only pages and decision
 * route that stand in for what WeWire leaves to a person. Sources and
 * paybox's own decisions are in onboarding.ts and docs/wewire.md.
 */
export interface OnboardingRouteDeps {
  storage: Storage;
  clock: Clock;
  ids: IdFactory;
  baseUrl: string;
  onboarding: WewireOnboarding;
  authenticate: (request: FastifyRequest) => void;
  requireSubCustomer: (id: string) => Promise<Subaccount>;
}

/** Every file field is a base64 data URI; the largest is 10MB, so the body cap is above it. */
const FILE_BODY_LIMIT = 16 * MB;

const alpha3 = z.string().regex(/^[A-Za-z]{3}$/, 'Use an ISO 3166-1 alpha-3 code, e.g. GHA.').toUpperCase();
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use yyyy-MM-dd.');
const idType = z.enum(['PASSPORT', 'NATIONAL_ID', 'DRIVERS_LICENSE', 'VOTERS_ID']);
const gender = z.enum(['M', 'F', 'X']);

const individualKycSchema = z.object({
  type: z.literal('INDIVIDUAL'),
  data: z.object({
    firstName: z.string().min(1),
    lastName: z.string().min(1),
    middleName: z.string().optional(),
    gender,
    dateOfBirth: date,
    address: z.object({
      addressLine1: z.string().min(1),
      addressLine2: z.string().optional(),
      city: z.string().min(1),
      stateProvince: z.string().min(1),
      postalCode: z.string().min(1),
      country: alpha3,
    }),
    nationality: alpha3,
    phoneNumber: z.string().min(1),
    idType,
    idIssuingCountry: alpha3,
    idFileFront: z.string(),
    idFileBack: z.string().optional(),
    proofOfAddressFile: z.string(),
    tin: z.string().optional(),
    taxResidenceCountry: alpha3.optional(),
  }),
});

const companySchema = z.object({
  companyName: z.string().min(1),
  alternativeNames: z.array(z.string()).optional(),
  registrationNumber: z.string().min(1),
  type: z
    .enum([
      'PRIVATE_LIMITED_LIABILITY_COMPANY',
      'PUBLIC_LIMITED_COMPANY',
      'LIMITED_LIABILITY_PARTNERSHIP',
      'GENERAL_PARTNERSHIP',
      'SOLE_PROPRIETORSHIP',
      'TRUST',
      'NON_PROFIT',
      'GOVERNMENT_ENTITY',
      'FREE_ZONE_COMPANY',
      'BRANCH',
      'OTHER',
    ])
    .optional(),
  incorporatedOn: date,
  taxId: z.string().min(1),
  phone: z.string().min(1),
  website: z.string().optional(),
  address: z.object({
    country: alpha3,
    state: z.string().min(1),
    town: z.string().min(1),
    street: z.string().min(1),
    subStreet: z.string().optional(),
    buildingNumber: z.string().optional(),
    postCode: z.string().optional(),
  }),
});

const businessKycSchema = z.object({
  type: z.literal('BUSINESS'),
  data: z.object({
    company: companySchema,
    questionnaire: z
      .object({
        businessDescription: z.string().optional(),
        operatingAddressSameAsBusiness: z.boolean().optional(),
        expectedMonthlyVolume: z.enum(MONTHLY_VOLUMES as [string, ...string[]]).optional(),
        businessBankStatement: z.string().optional(),
        boardResolution: z.string().optional(),
        uboCertificate: z.string().optional(),
        residentialProof: z.array(z.string()).optional(),
        operatingAddressProof: z.string().optional(),
      })
      .strict(),
  }),
});

const documentSchema = z.object({
  docType: z.string().min(1),
  file: z.string(),
  idempotencyKey: z.string().min(1).optional(),
});

const category = z.enum(['ubo', 'director', 'shareholder', 'representative']);
const ownerIndividual = z.object({
  firstName: z.string().min(1),
  lastName: z.string().min(1),
  middleName: z.string().optional(),
  dateOfBirth: date,
  gender,
  nationality: alpha3,
  email: z.string().email(),
  phone: z.string().min(1),
  address: z.object({
    country: alpha3,
    state: z.string().optional(),
    town: z.string().min(1),
    street: z.string().min(1),
    subStreet: z.string().optional(),
    buildingNumber: z.string().optional(),
    postCode: z.string().optional(),
  }),
  tin: z.string().optional(),
  taxResidenceCountry: alpha3.optional(),
  idType,
  idFileFront: z.string(),
  idFileBack: z.string().optional(),
  proofOfAddressFile: z.string().optional(),
});
const ownerSchema = z.object({
  categories: z.array(category).min(1),
  shareSize: z.number().min(0).max(100).optional(),
  individual: ownerIndividual,
  idempotencyKey: z.string().min(1).optional(),
});
const ownerPatchSchema = z.object({
  categories: z.array(category).min(1).optional(),
  shareSize: z.number().min(0).max(100).optional(),
  individual: ownerIndividual.partial().optional(),
});

const INDIVIDUAL_FUNDS = [
  'company_funds', 'ecommerce_reseller', 'gambling_proceeds', 'gifts', 'government_benefits', 'inheritance',
  'investments_loans', 'pension_retirement', 'salary', 'sale_of_assets_real_estate', 'savings', 'someone_elses_funds',
];
const BUSINESS_FUNDS = [
  'business_loans', 'grants', 'inter_company_funds', 'investment_proceeds', 'legal_settlement', 'owners_capital',
  'pension_retirement', 'sale_of_assets', 'sales_of_goods_and_services', 'third_party_funds', 'treasury_reserves',
];

const accountRequestSchema = z
  .object({
    currency: z.string().min(1),
    issuanceCountry: z.enum(['MT', 'OTHER']).optional(),
    sourceOfFunds: z.string().optional(),
    occupation: z.string().optional(),
    employment_status: z.enum(['employed', 'homemaker', 'retired', 'self_employed', 'student', 'unemployed']).optional(),
    account_purpose: z.string().optional(),
    account_purpose_other: z.string().optional(),
    expected_monthly_payments_usd: z.union([z.string(), z.number()]).optional(),
    acting_as_intermediary: z.boolean().optional(),
    estimated_annual_revenue_usd: z
      .enum(['0_99999', '100000_999999', '1000000_9999999', '10000000_49999999', '50000000_249999999', '250000000_plus'])
      .optional(),
    business_description: z.string().optional(),
    industry_code: z.string().optional(),
    monthly_transaction_count: z
      .enum(['0_to_10', '10_to_20', '20_to_50', '50_to_100', '100_to_250', '250_to_500', '500_plus'])
      .optional(),
    has_bearer_shares: z.boolean().optional(),
    owned_by_foundation: z.boolean().optional(),
    agreements_accepted_at: z.string().optional(),
    source_of_funds_document: z.object({ type: z.string().optional(), file: z.string() }).optional(),
    owner_proofs_of_address: z
      .array(z.object({ owner_id: z.string(), type: z.enum(['utility_bill', 'bank_statement', 'other']), file: z.string() }))
      .optional(),
    idNumber: z.string().optional(),
    gpsAddress: z.string().optional(),
    tin: z.string().optional(),
    taxResidenceCountry: z.string().optional(),
    beneficialOwnerTins: z
      .array(z.object({ ownerId: z.string(), tin: z.string(), taxResidenceCountry: z.string().optional() }))
      .optional(),
  })
  // "An optional field sent as an empty string ("") is treated as if you left it out."
  .transform((body) =>
    Object.fromEntries(Object.entries(body).filter(([, value]) => value !== '')) as typeof body,
  );

const depositSchema = z.object({ amount: z.number().positive(), currency: z.enum(['EUR', 'GBP', 'USD']) });

const feedbackSchema = z.object({
  field: z.string(),
  idType: z.string().nullable().default(null),
  labels: z.array(z.string()).min(1),
  canResubmit: z.boolean().default(true),
  comment: z.string(),
});
const decisionSchema = z
  .object({
    onboardingStatus: z.enum(['APPROVED', 'REJECTED', 'RESUBMISSION']).optional(),
    feedback: z.array(feedbackSchema).optional(),
    enhancedKycStatus: z.enum(ENHANCED_KYC_STATUSES as unknown as [string, ...string[]]).optional(),
  })
  .refine((body) => body.onboardingStatus || body.enhancedKycStatus, {
    message: 'Send onboardingStatus, enhancedKycStatus, or both.',
  });

const invalid = (field: string, message: string) =>
  new PayboxError('validation_failed', message, { details: { wewireCode: 'VALIDATION_FAILED', field } });

/** "Required for every idType except PASSPORT and NATIONAL_ID with idIssuingCountry NGA." */
const needsBack = (type: string, country: string) =>
  !(type === 'PASSPORT' || (type === 'NATIONAL_ID' && country === 'NGA'));

export function registerOnboardingRoutes(fastify: FastifyInstance, deps: OnboardingRouteDeps): void {
  const { storage, clock, ids, baseUrl, onboarding, authenticate, requireSubCustomer } = deps;
  const store = () => onboardingStore(storage, clock);

  async function requireBusiness(id: string): Promise<Subaccount> {
    const sub = await requireSubCustomer(id);
    if (typeOf(sub) !== 'BUSINESS') {
      throw invalid('subCustomerId', 'This endpoint is for business sub-customers.');
    }
    return sub;
  }

  async function requireOwner(sub: Subaccount, ownerId: string): Promise<StoredOwner> {
    const owner = await store().owner(sub.id, ownerId);
    if (!owner) throw new PayboxError('not_found', `No beneficial owner "${ownerId}".`);
    return owner;
  }

  async function requireAccount(sub: Subaccount, accountId: string): Promise<StoredVirtualAccount> {
    const account = await store().account(sub.id, accountId);
    if (!account) throw new PayboxError('not_found', `No account "${accountId}".`);
    return account;
  }

  /* ---------------------------------- KYC ---------------------------------- */

  /**
   * `POST /v1/subcustomers/{id}/kyc`. An individual is submitted for review
   * in one call; a business only saves its company details and stays where
   * it is until `/kyc/submit`.
   */
  fastify.post<{ Params: { subCustomerId: string } }>(
    '/v1/subcustomers/:subCustomerId/kyc',
    { bodyLimit: FILE_BODY_LIMIT },
    async (request, reply) => {
      authenticate(request);
      const sub = await requireSubCustomer(request.params.subCustomerId);
      const kind = (request.body as { type?: unknown } | null)?.type;
      if (kind !== typeOf(sub)) {
        throw invalid('type', `This sub-customer is ${typeOf(sub)}; send type "${typeOf(sub)}".`);
      }
      assertEditable(sub);
      const record = await store().kyc(sub.id);

      if (kind === 'INDIVIDUAL') {
        const { data } = individualKycSchema.parse(request.body);
        checkDataUri('data.idFileFront', data.idFileFront, { maxBytes: 5 * MB, types: IMAGE_TYPES });
        if (needsBack(data.idType, data.idIssuingCountry)) {
          if (!data.idFileBack) throw invalid('data.idFileBack', `idFileBack is required for ${data.idType}.`);
          checkDataUri('data.idFileBack', data.idFileBack, { maxBytes: 5 * MB, types: IMAGE_TYPES });
        }
        checkDataUri('data.proofOfAddressFile', data.proofOfAddressFile, { maxBytes: 5 * MB, types: DOCUMENT_TYPES });
        const { idFileFront: _front, idFileBack: _back, proofOfAddressFile: _proof, ...person } = data;
        await onboarding.setOnboarding(sub.id, 'IN_REVIEW', {
          from: ['DRAFT', 'RESUBMISSION'],
          submittedAt: clock.nowISO(),
          record: { individual: person, hosted: false },
        });
        return reply.send({ message: 'KYC submitted for subcustomer' });
      }

      const { data } = businessKycSchema.parse(request.body);
      const sole = businessTypeOf(sub) === 'SOLE_PROPRIETORSHIP';
      if (!sole && !data.company.type) throw invalid('data.company.type', 'company.type is required for a general business.');
      if (!sole && !data.company.address.postCode) {
        throw invalid('data.company.address.postCode', 'company.address.postCode is required for a general business.');
      }
      if (!sole && (data.company.alternativeNames || data.company.address.buildingNumber)) {
        // "Not collected" for a general business.
        const { alternativeNames: _names, ...company } = data.company;
        const { buildingNumber: _building, ...address } = company.address;
        data.company = { ...company, address };
      }
      if (sole) {
        const { type: _type, ...company } = data.company;
        data.company = company;
        for (const key of ['boardResolution', 'uboCertificate', 'residentialProof'] as const) {
          if (data.questionnaire[key] !== undefined) {
            throw invalid(`data.questionnaire.${key}`, `${key} is not asked of a sole proprietorship.`);
          }
        }
      }
      await store().putKyc(sub.id, { ...record, company: data.company, questionnaire: data.questionnaire });
      return reply.send({ message: 'Company details saved for subcustomer' });
    },
  );

  /** `GET /v1/subcustomers/{id}/kyc-requirements`. */
  fastify.get<{ Params: { subCustomerId: string } }>('/v1/subcustomers/:subCustomerId/kyc-requirements', async (request, reply) => {
    authenticate(request);
    const sub = await requireBusiness(request.params.subCustomerId);
    return reply.send(kycRequirements(businessTypeOf(sub)));
  });

  /**
   * `GET /v1/subcustomers/{id}/kyc-link`. The same call returns the
   * onboarding link or the EDD link, and generating the EDD link is what
   * creates the check (`REQUESTED`: "the check has been created and is
   * waiting for the sub-customer to complete it").
   */
  fastify.get<{ Params: { subCustomerId: string } }>('/v1/subcustomers/:subCustomerId/kyc-link', async (request, reply) => {
    authenticate(request);
    // "Email and reference-ID lookups are not accepted here."
    let sub = await requireSubCustomer(request.params.subCustomerId);
    if (kycStage(sub) === 'ENHANCED_KYC' && enhancedStatusOf(sub) === 'NOT_STARTED') {
      sub = (await onboarding.setEnhanced(sub.id, 'REQUESTED', ['NOT_STARTED'])) ?? sub;
    }
    return reply.send({ url: `${baseUrl}/wewire/paybox/kyc/${sub.id}`, stage: kycStage(sub) });
  });

  /** `POST /v1/subcustomers/{id}/documents`. Max 10MB; PDF, JPEG or PNG. */
  fastify.post<{ Params: { subCustomerId: string } }>(
    '/v1/subcustomers/:subCustomerId/documents',
    { bodyLimit: FILE_BODY_LIMIT },
    async (request, reply) => {
      authenticate(request);
      const sub = await requireBusiness(request.params.subCustomerId);
      const body = documentSchema.parse(request.body);
      const s = store();
      if (body.idempotencyKey) {
        const fileId = await s.keyed('document', sub.id, body.idempotencyKey);
        const existing = fileId ? (await s.kyc(sub.id)).documents.find((doc) => doc.fileId === fileId) : null;
        if (existing) return reply.send({ fileId: existing.fileId, docType: existing.docType, mimeType: existing.mimeType });
      }
      assertEditable(sub);
      const accepted = acceptedDocTypes(businessTypeOf(sub));
      if (!accepted.includes(body.docType)) {
        throw invalid('docType', `docType must be one of ${accepted.join(', ')}.`);
      }
      const mimeType = checkDataUri('file', body.file, { maxBytes: 10 * MB, types: DOCUMENT_TYPES });
      const document = { fileId: uuidFrom(ids), docType: body.docType, mimeType, createdAt: clock.nowISO() };
      await storage.transaction(async (tx) => {
        const t = onboardingStore(tx, clock);
        const record = await t.kyc(sub.id);
        await t.putKyc(sub.id, { ...record, documents: [...record.documents, document] });
        if (body.idempotencyKey) await t.putKeyed('document', sub.id, body.idempotencyKey, document.fileId);
      });
      return reply.send({ fileId: document.fileId, docType: document.docType, mimeType });
    },
  );

  /** `POST /v1/subcustomers/{id}/kyc/submit`. No body. */
  fastify.post<{ Params: { subCustomerId: string } }>('/v1/subcustomers/:subCustomerId/kyc/submit', async (request, reply) => {
    authenticate(request);
    const sub = await requireBusiness(request.params.subCustomerId);
    assertEditable(sub);
    const record = await store().kyc(sub.id);
    const missing = missingForSubmit(businessTypeOf(sub), record, await store().owners(sub.id));
    if (missing.length > 0) {
      throw new PayboxError('validation_failed', `The submission is incomplete. Add: ${missing.join('; ')}.`, {
        details: { wewireCode: 'BUSINESS_KYC_INCOMPLETE' },
      });
    }
    const submittedAt = clock.nowISO();
    await onboarding.setOnboarding(sub.id, 'IN_REVIEW', { from: ['DRAFT', 'RESUBMISSION'], submittedAt });
    await onboarding.scheduleReview(sub.id, submittedAt);
    return reply.send({ onboardingStatus: 'IN_REVIEW', submittedAt });
  });

  /* ---------------------------- beneficial owners ---------------------------- */

  fastify.post<{ Params: { subCustomerId: string } }>(
    '/v1/subcustomers/:subCustomerId/beneficial-owners',
    { bodyLimit: FILE_BODY_LIMIT },
    async (request, reply) => {
      authenticate(request);
      const sub = await requireBusiness(request.params.subCustomerId);
      const body = ownerSchema.parse(request.body);
      const s = store();
      if (body.idempotencyKey) {
        const ownerId = await s.keyed('owner', sub.id, body.idempotencyKey);
        const existing = ownerId ? await s.owner(sub.id, ownerId) : null;
        if (existing) return reply.send(serializeOwner(existing, baseUrl));
      }
      assertEditable(sub);
      const sole = businessTypeOf(sub) === 'SOLE_PROPRIETORSHIP';
      const owners = await s.owners(sub.id);
      if (sole && owners.length > 0) {
        throw invalid('categories', 'A sole proprietorship has a single beneficial owner (the proprietor).');
      }
      if (sole && !body.categories.includes('ubo')) {
        throw invalid('categories', 'The proprietor is the ultimate beneficial owner: include "ubo".');
      }
      const person = checkOwnerFiles(body.individual, sole);
      if (owners.some((owner) => owner.email.toLowerCase() === body.individual.email.toLowerCase())) {
        throw new PayboxError(
          'duplicate_reference',
          `An owner with email "${body.individual.email}" already exists for this sub-customer.`,
          { details: { wewireCode: 'RESOURCE_ALREADY_EXISTS' } },
        );
      }
      const now = clock.nowISO();
      const owner: StoredOwner = {
        id: uuidFrom(ids),
        subCustomerId: sub.id,
        categories: [...new Set(body.categories)] as OwnerCategory[],
        shareSize: body.shareSize ?? null,
        firstName: body.individual.firstName,
        lastName: body.individual.lastName,
        email: body.individual.email,
        individual: person,
        // "The owner finishes a hosted verification step (a kycLink we return)."
        requiresHostedFlow: sole,
        status: sole ? 'ACTION_REQUIRED' : 'PENDING',
        createdAt: now,
        updatedAt: now,
      };
      await storage.transaction(async (tx) => {
        const t = onboardingStore(tx, clock);
        await t.putOwner(owner);
        if (body.idempotencyKey) await t.putKeyed('owner', sub.id, body.idempotencyKey, owner.id);
      });
      return reply.send(serializeOwner(owner, baseUrl));
    },
  );

  fastify.get<{ Params: { subCustomerId: string } }>('/v1/subcustomers/:subCustomerId/beneficial-owners', async (request, reply) => {
    authenticate(request);
    const sub = await requireBusiness(request.params.subCustomerId);
    return reply.send((await store().owners(sub.id)).map((owner) => serializeOwner(owner, baseUrl)));
  });

  fastify.get<{ Params: { subCustomerId: string; ownerId: string } }>(
    '/v1/subcustomers/:subCustomerId/beneficial-owners/:ownerId',
    async (request, reply) => {
      authenticate(request);
      const sub = await requireBusiness(request.params.subCustomerId);
      return reply.send(serializeOwner(await requireOwner(sub, request.params.ownerId), baseUrl));
    },
  );

  fastify.patch<{ Params: { subCustomerId: string; ownerId: string } }>(
    '/v1/subcustomers/:subCustomerId/beneficial-owners/:ownerId',
    { bodyLimit: FILE_BODY_LIMIT },
    async (request, reply) => {
      authenticate(request);
      const sub = await requireBusiness(request.params.subCustomerId);
      const owner = await requireOwner(sub, request.params.ownerId);
      assertEditable(sub);
      const body = ownerPatchSchema.parse(request.body ?? {});
      const files = body.individual ?? {};
      if (files.idFileFront !== undefined) {
        checkDataUri('individual.idFileFront', files.idFileFront, { maxBytes: 5 * MB, types: IMAGE_TYPES });
      }
      if (files.idFileBack !== undefined) {
        checkDataUri('individual.idFileBack', files.idFileBack, { maxBytes: 5 * MB, types: IMAGE_TYPES });
      }
      if (files.proofOfAddressFile !== undefined) {
        checkDataUri('individual.proofOfAddressFile', files.proofOfAddressFile, { maxBytes: 5 * MB, types: DOCUMENT_TYPES });
      }
      const { idFileFront: _f, idFileBack: _b, proofOfAddressFile: _p, ...changes } = files;
      const person: Record<string, unknown> = { ...owner.individual, ...changes };
      const email = String(person.email ?? owner.email);
      if (
        email.toLowerCase() !== owner.email.toLowerCase() &&
        (await store().owners(sub.id)).some((other) => other.email.toLowerCase() === email.toLowerCase())
      ) {
        throw new PayboxError('duplicate_reference', `An owner with email "${email}" already exists.`, {
          details: { wewireCode: 'RESOURCE_ALREADY_EXISTS' },
        });
      }
      const updated: StoredOwner = {
        ...owner,
        categories: body.categories ? ([...new Set(body.categories)] as OwnerCategory[]) : owner.categories,
        shareSize: body.shareSize ?? owner.shareSize,
        firstName: String(person.firstName ?? owner.firstName),
        lastName: String(person.lastName ?? owner.lastName),
        email,
        individual: person,
        updatedAt: clock.nowISO(),
      };
      await store().putOwner(updated);
      return reply.send(serializeOwner(updated, baseUrl));
    },
  );

  fastify.delete<{ Params: { subCustomerId: string; ownerId: string } }>(
    '/v1/subcustomers/:subCustomerId/beneficial-owners/:ownerId',
    async (request, reply) => {
      authenticate(request);
      const sub = await requireBusiness(request.params.subCustomerId);
      const owner = await requireOwner(sub, request.params.ownerId);
      assertEditable(sub);
      await store().deleteOwner(owner);
      return reply.send({ message: 'Beneficial owner removed' });
    },
  );

  /* -------------------------------- accounts -------------------------------- */

  /**
   * `POST /v1/subcustomers/{id}/accounts/request`. Checks run in the order
   * the guide's error table gives them, and a request that passes is
   * recorded at `REQUESTED`; provisioning is a job (onboarding.ts).
   */
  fastify.post<{ Params: { subCustomerId: string } }>(
    '/v1/subcustomers/:subCustomerId/accounts/request',
    { bodyLimit: FILE_BODY_LIMIT },
    async (request, reply) => {
      authenticate(request);
      const sub = await requireSubCustomer(request.params.subCustomerId);
      const body = accountRequestSchema.parse(request.body);
      const currency = body.currency.toUpperCase();
      const individual = typeOf(sub) === 'INDIVIDUAL';

      if (!sub.active) throw invalid('subCustomerId', 'The sub-customer is not active.');
      if (onboardingStatusOf(sub) !== 'APPROVED') {
        throw new PayboxError(
          'validation_failed',
          `The sub-customer has not completed KYC (onboardingStatus is ${onboardingStatusOf(sub)}).`,
          { details: { wewireCode: 'BUSINESS_KYC_INCOMPLETE' } },
        );
      }
      if (individual && !['APPROVED', 'EXEMPT'].includes(enhancedStatusOf(sub))) {
        throw new PayboxError(
          'safety_violation',
          'The sub-customer must complete Enhanced Due Diligence first. Send them to their hosted KYC link.',
          { details: { wewireCode: 'SUBCUSTOMER_ENHANCED_KYC_REQUIRED' } },
        );
      }
      if (!(ACCOUNT_CURRENCIES as readonly string[]).includes(currency)) {
        throw new PayboxError(
          'unsupported_currency',
          `Sub-customer accounts are issued in ${ACCOUNT_CURRENCIES.join(', ')}, not ${currency}.`,
          { details: { wewireCode: 'CURRENCY_NOT_SUPPORTED' } },
        );
      }

      const existing = await store().accounts(sub.id);
      if (existing.some((account) => account.status === 'REQUESTED' || account.status === 'PENDING')) {
        throw invalid('subCustomerId', 'Another account request for this sub-customer is still being processed.');
      }
      if (existing.some((account) => account.currency === currency && ['ACTIVE', 'SUSPENDED'].includes(account.status))) {
        throw new PayboxError('duplicate_reference', `An account in ${currency} already exists for this sub-customer.`, {
          details: { wewireCode: 'RESOURCE_ALREADY_EXISTS' },
        });
      }

      const record = await store().kyc(sub.id);
      const owners = individual ? [] : await store().owners(sub.id);
      const issuance = currency === 'EUR' || currency === 'GBP' ? (body.issuanceCountry ?? 'MT') : null;
      if (body.issuanceCountry && issuance === null) {
        throw invalid('issuanceCountry', 'issuanceCountry applies to EUR and GBP accounts only.');
      }
      const missing = accountFieldsMissing(currency, issuance, individual, body, record, owners, sub);
      if (missing.length > 0) {
        throw new PayboxError('validation_failed', `Send every field this account needs: ${missing.join('; ')}.`, {
          details: { wewireCode: 'VALIDATION_FAILED', fields: missing },
        });
      }

      const now = clock.nowISO();
      const id = uuidFrom(ids);
      const account: StoredVirtualAccount = {
        id,
        subCustomerId: sub.id,
        currency,
        status: 'REQUESTED',
        accountName: sub.businessName,
        accountType: individual ? 'INDIVIDUAL' : 'CORPORATE',
        issuanceCountry: issuance,
        details: accountDetailsFor(id, currency, issuance),
        denial: denialFor(currency, issuance, individual, sub, record),
        createdAt: now,
        updatedAt: now,
      };
      await onboarding.requestAccount(account);
      return reply.send(serializeVirtualAccount(account));
    },
  );

  fastify.get<{ Params: { subCustomerId: string } }>('/v1/subcustomers/:subCustomerId/accounts', async (request, reply) => {
    authenticate(request);
    const sub = await requireSubCustomer(request.params.subCustomerId);
    return reply.send((await store().accounts(sub.id)).map(serializeVirtualAccount));
  });

  fastify.get<{ Params: { subCustomerId: string; accountId: string } }>(
    '/v1/subcustomers/:subCustomerId/accounts/:accountId',
    async (request, reply) => {
      authenticate(request);
      const sub = await requireSubCustomer(request.params.subCustomerId);
      return reply.send(serializeVirtualAccount(await requireAccount(sub, request.params.accountId)));
    },
  );

  /**
   * Suspend and reactivate are in WeWire's API reference, though its
   * "Virtual accounts" page says there is no public endpoint for either. The
   * reference wins for REST surface; docs/wewire.md records the contradiction.
   */
  fastify.patch<{ Params: { subCustomerId: string; accountId: string } }>(
    '/v1/subcustomers/:subCustomerId/accounts/:accountId/suspend',
    async (request, reply) => {
      authenticate(request);
      const sub = await requireSubCustomer(request.params.subCustomerId);
      const account = await requireAccount(sub, request.params.accountId);
      return reply.send(serializeVirtualAccount(await onboarding.setAccountStatus(account, 'SUSPENDED', ['ACTIVE'])));
    },
  );

  fastify.patch<{ Params: { subCustomerId: string; accountId: string } }>(
    '/v1/subcustomers/:subCustomerId/accounts/:accountId/reactivate',
    async (request, reply) => {
      authenticate(request);
      const sub = await requireSubCustomer(request.params.subCustomerId);
      const account = await requireAccount(sub, request.params.accountId);
      return reply.send(serializeVirtualAccount(await onboarding.setAccountStatus(account, 'ACTIVE', ['SUSPENDED'])));
    },
  );

  /**
   * `POST …/simulate-deposit`, WeWire's own sandbox endpoint. "Use the
   * account's own currency. The deposit runs through the same flow as a real
   * one, including the webhook." WeWire documents the response only as
   * "Deposit processed successfully"; the body is paybox's.
   */
  fastify.post<{ Params: { subCustomerId: string; accountId: string } }>(
    '/v1/subcustomers/:subCustomerId/accounts/:accountId/simulate-deposit',
    async (request, reply) => {
      authenticate(request);
      const sub = await requireSubCustomer(request.params.subCustomerId);
      const account = await requireAccount(sub, request.params.accountId);
      const body = depositSchema.parse(request.body);
      if (account.status !== 'ACTIVE') {
        throw invalid('accountId', `The account is ${account.status}; only an ACTIVE account receives deposits.`);
      }
      if (body.currency !== account.currency) {
        throw invalid('currency', `The account is in ${account.currency}; deposit in the account's own currency.`);
      }
      const deposit = await onboarding.deposit(account, toMinor(body.amount, account.currency));
      return reply.send({ message: 'Deposit processed successfully', transactionId: deposit.id });
    },
  );

  /* ----------------------------- emulator-only ----------------------------- */

  /**
   * Emulator-only: decide a review the way "your WeWire contact" would.
   * WeWire's sandbox has no API for it ("to approve or reject a test
   * individual sub-customer, including Enhanced Due Diligence, ask your
   * WeWire contact"), so without this an individual could never be approved
   * locally. Works for a business too, ahead of its automatic review.
   */
  fastify.post<{ Params: { subCustomerId: string } }>('/paybox/subcustomers/:subCustomerId/kyc-decision', async (request, reply) => {
    authenticate(request);
    let sub = await requireSubCustomer(request.params.subCustomerId);
    const body = decisionSchema.parse(request.body);
    if (body.onboardingStatus) {
      if (onboardingStatusOf(sub) !== 'IN_REVIEW') {
        throw new PayboxError(
          'invalid_state_transition',
          `Only a sub-customer IN_REVIEW can be decided; this one is ${onboardingStatusOf(sub)}.`,
          { details: { wewireCode: 'VALIDATION_FAILED' } },
        );
      }
      const record = await store().kyc(sub.id);
      const feedback: Feedback[] | null =
        body.onboardingStatus === 'RESUBMISSION'
          ? (body.feedback as Feedback[] | undefined) ?? [defaultFeedback(sub, record.individual)]
          : null;
      sub =
        (await onboarding.setOnboarding(sub.id, body.onboardingStatus, { from: ['IN_REVIEW'], feedback })) ?? sub;
    }
    if (body.enhancedKycStatus) {
      if (typeOf(sub) === 'BUSINESS') {
        throw invalid('enhancedKycStatus', 'Business sub-customers do not go through Enhanced Due Diligence.');
      }
      sub = (await onboarding.setEnhanced(sub.id, body.enhancedKycStatus as never)) ?? sub;
    }
    return reply.send(serializeSubCustomer(sub));
  });

  /** The hosted KYC page `kyc-link` sends a sub-customer to. */
  fastify.get<{ Params: { subCustomerId: string } }>('/paybox/kyc/:subCustomerId', async (request, reply) => {
    const sub = await storage.subaccounts.byId(request.params.subCustomerId);
    if (!sub || sub.provider !== 'wewire') return reply.status(404).type('text/html').send(page('Not found', '<p>No such sub-customer.</p>'));
    return reply.type('text/html').send(kycPage(sub));
  });

  fastify.post<{ Params: { subCustomerId: string } }>('/paybox/kyc/:subCustomerId', async (request, reply) => {
    let sub = await storage.subaccounts.byId(request.params.subCustomerId);
    if (!sub || sub.provider !== 'wewire') return reply.status(404).type('text/html').send(page('Not found', '<p>No such sub-customer.</p>'));
    const stage = kycStage(sub);
    const status = onboardingStatusOf(sub);
    if (stage === 'ONBOARDING' && (status === 'DRAFT' || status === 'RESUBMISSION')) {
      // "Completion transitions the sub-customer's onboardingStatus to IN_REVIEW."
      const submittedAt = clock.nowISO();
      sub =
        (await onboarding.setOnboarding(sub.id, 'IN_REVIEW', {
          from: ['DRAFT', 'RESUBMISSION'],
          submittedAt,
          record: { hosted: true },
        })) ?? sub;
      if (typeOf(sub) === 'BUSINESS') await onboarding.scheduleReview(sub.id, submittedAt);
    } else if (stage === 'ENHANCED_KYC') {
      // Only while EDD is outstanding: the statuses kycStage reads as
      // ENHANCED_KYC (onboarding.ts), ACTION_REQUIRED included -- a resubmission.
      sub = (await onboarding.setEnhanced(sub.id, 'PENDING', ['NOT_STARTED', 'REQUESTED', 'ACTION_REQUIRED'])) ?? sub;
    }
    return reply.type('text/html').send(kycPage(sub));
  });

  /** The hosted step a sole proprietor's owner finishes (liveness, phone). */
  fastify.get<{ Params: { ownerId: string } }>('/paybox/beneficial-owners/:ownerId/verify', async (request, reply) => {
    const owner = await store().ownerById(request.params.ownerId);
    if (!owner) return reply.status(404).type('text/html').send(page('Not found', '<p>No such owner.</p>'));
    return reply.type('text/html').send(ownerPage(owner));
  });

  fastify.post<{ Params: { ownerId: string } }>('/paybox/beneficial-owners/:ownerId/verify', async (request, reply) => {
    let owner = await store().ownerById(request.params.ownerId);
    if (!owner) return reply.status(404).type('text/html').send(page('Not found', '<p>No such owner.</p>'));
    if (owner.status === 'ACTION_REQUIRED') owner = await onboarding.setOwnerStatus(owner, 'PENDING');
    return reply.type('text/html').send(ownerPage(owner));
  });
}

/* --------------------------------- helpers -------------------------------- */

/** Check an owner's files and return the person without them. */
function checkOwnerFiles(individual: z.infer<typeof ownerIndividual>, sole: boolean): Record<string, unknown> {
  checkDataUri('individual.idFileFront', individual.idFileFront, { maxBytes: 5 * MB, types: IMAGE_TYPES });
  if (needsBack(individual.idType, individual.nationality)) {
    if (!individual.idFileBack) {
      throw invalid('individual.idFileBack', `idFileBack is required for ${individual.idType}.`);
    }
    checkDataUri('individual.idFileBack', individual.idFileBack, { maxBytes: 5 * MB, types: IMAGE_TYPES });
  }
  // "Required for every owner of a general business."
  if (!sole && !individual.proofOfAddressFile) {
    throw invalid('individual.proofOfAddressFile', 'proofOfAddressFile is required for every owner of a general business.');
  }
  if (individual.proofOfAddressFile) {
    checkDataUri('individual.proofOfAddressFile', individual.proofOfAddressFile, { maxBytes: 5 * MB, types: DOCUMENT_TYPES });
  }
  const { idFileFront: _f, idFileBack: _b, proofOfAddressFile: _p, ...person } = individual;
  return person;
}

/** WeWire's own resubmission example: a blurry ID photo. */
function defaultFeedback(sub: Subaccount, individual: Record<string, unknown> | null): Feedback {
  return typeOf(sub) === 'INDIVIDUAL'
    ? {
        field: 'idFileFront',
        idType: typeof individual?.idType === 'string' ? individual.idType : null,
        labels: ['UNSATISFACTORY_PHOTOS'],
        canResubmit: true,
        comment: 'Document image is blurry. Please re-upload a clear photo.',
      }
    : {
        field: 'company',
        idType: null,
        labels: ['COMPANY_INCORRECT_DATA'],
        canResubmit: true,
        comment: 'Provided company attributes do not match the documents.',
      };
}

const NEW_YORK = new Set(['NY', 'NEW YORK']);

/**
 * "The account request is declined and the account moves to DENIED" for a
 * sub-customer in an excluded location ("Where accounts are available").
 * Applies to USD, and to EUR/GBP issued with OTHER.
 */
function denialFor(
  currency: string,
  issuance: 'MT' | 'OTHER' | null,
  individual: boolean,
  sub: Subaccount,
  record: { individual: Record<string, unknown> | null; company: Record<string, unknown> | null; questionnaire: Record<string, unknown> | null },
): string | null {
  if (!(currency === 'USD' || issuance === 'OTHER')) return null;
  const address = (individual ? record.individual?.address : record.company?.address) as
    | Record<string, unknown>
    | undefined;
  const country = String(address?.country ?? sub.countryCode ?? '').toUpperCase();
  if (EXCLUDED_COUNTRIES.includes(country)) return `Accounts are not available to sub-customers in ${country}.`;
  const state = String((individual ? address?.stateProvince : address?.state) ?? '').toUpperCase();
  // A business counts where it operates; paybox knows only the registered
  // address, so one that says it operates elsewhere is not denied on it.
  const operatesThere = individual || record.questionnaire?.operatingAddressSameAsBusiness !== false;
  if (country === 'USA' && NEW_YORK.has(state) && operatesThere) {
    return 'Accounts are not available to sub-customers in New York.';
  }
  return null;
}

/** Every field an account of this kind needs that the request left out. */
function accountFieldsMissing(
  currency: string,
  issuance: 'MT' | 'OTHER' | null,
  individual: boolean,
  body: z.infer<typeof accountRequestSchema>,
  record: { individual: Record<string, unknown> | null },
  owners: readonly StoredOwner[],
  sub: Subaccount,
): string[] {
  const missing: string[] = [];
  const need = (field: keyof typeof body) => {
    if (body[field] === undefined) missing.push(field);
  };
  const funds = individual ? INDIVIDUAL_FUNDS : BUSINESS_FUNDS;
  if (body.sourceOfFunds !== undefined && !funds.includes(body.sourceOfFunds)) {
    missing.push(`sourceOfFunds (one of ${funds.join(', ')})`);
  }
  if (body.account_purpose === 'other' && !body.account_purpose_other) missing.push('account_purpose_other');

  if (currency === 'USD') {
    need('sourceOfFunds');
    need('agreements_accepted_at');
    // "USD accounts do not accept company_funds or someone_elses_funds for an
    // individual, or legal_settlement or pension_retirement for a business."
    const refused = individual ? ['company_funds', 'someone_elses_funds'] : ['legal_settlement', 'pension_retirement'];
    if (body.sourceOfFunds && refused.includes(body.sourceOfFunds)) {
      missing.push(`sourceOfFunds (${body.sourceOfFunds} cannot be used for a USD account)`);
    }
    if (body.account_purpose === 'other') missing.push('account_purpose (USD accounts do not use "other")');
    if (individual) {
      need('employment_status');
      // "For a US resident, include their Social Security Number as tin when you submit KYC."
      const address = record.individual?.address as Record<string, unknown> | undefined;
      if (String(address?.country ?? sub.countryCode).toUpperCase() === 'USA' && !record.individual?.tin) {
        missing.push('tin (a US resident’s Social Security Number, sent with KYC)');
      }
    } else {
      need('industry_code');
      need('business_description');
      need('estimated_annual_revenue_usd');
      need('expected_monthly_payments_usd');
      need('monthly_transaction_count');
      need('acting_as_intermediary');
      need('has_bearer_shares');
      need('owned_by_foundation');
      need('source_of_funds_document');
      need('owner_proofs_of_address');
      if (body.industry_code !== undefined && !/^\d{5,6}$/.test(body.industry_code)) {
        missing.push('industry_code (a 5 or 6-digit NAICS code)');
      }
      if (body.business_description !== undefined && body.business_description.length < 200) {
        missing.push('business_description (at least 200 characters)');
      }
      if (
        body.expected_monthly_payments_usd !== undefined &&
        !(typeof body.expected_monthly_payments_usd === 'number' && body.expected_monthly_payments_usd > 0)
      ) {
        missing.push('expected_monthly_payments_usd (a whole USD amount greater than 0)');
      }
      if (body.source_of_funds_document) {
        checkDataUri('source_of_funds_document.file', toDataUri(body.source_of_funds_document.file), {
          maxBytes: 3 * MB,
          types: DOCUMENT_TYPES,
        });
      }
      // "One entry for each owner who controls the business or holds 25% or
      // more of it, and for each director … If one is missing, the error
      // names the owner."
      const proofs = new Set((body.owner_proofs_of_address ?? []).map((proof) => proof.owner_id));
      for (const proof of body.owner_proofs_of_address ?? []) {
        checkDataUri(`owner_proofs_of_address[${proof.owner_id}].file`, toDataUri(proof.file), {
          maxBytes: 3 * MB,
          types: DOCUMENT_TYPES,
        });
      }
      if (body.owner_proofs_of_address) {
        for (const owner of owners) {
          const controls =
            owner.categories.includes('director') ||
            owner.categories.includes('ubo') ||
            (owner.shareSize ?? 0) >= 25;
          if (controls && !proofs.has(owner.id)) missing.push(`owner_proofs_of_address for owner ${owner.id}`);
        }
      }
    }
  }

  if (currency === 'GHS') {
    // "It is available to sub-customers who reside in Ghana."
    if (sub.countryCode.toUpperCase() !== 'GHA') missing.push('a Ghana residence (GHS accounts are for sub-customers in Ghana)');
    if (individual) {
      need('idNumber');
      need('gpsAddress');
      if (body.idNumber !== undefined && !/^GHA-\d{9}-\d$/.test(body.idNumber)) {
        throw invalid('idNumber', 'idNumber must be a Ghana Card number, GHA-XXXXXXXXX-X.');
      }
      if (body.gpsAddress !== undefined && !/^[A-Z]{2}-\d{3}-\d{4}$/.test(body.gpsAddress)) {
        throw invalid('gpsAddress', 'gpsAddress must be a GhanaPostGPS address, XX-DDD-DDDD.');
      }
    }
  }

  if (issuance === 'OTHER') need('sourceOfFunds');
  return missing;
}

/** WeWire's USD documents are bare base64; accept a data URI too. */
function toDataUri(file: string): string {
  if (file.startsWith('data:')) return file;
  const head = file.slice(0, 8);
  const mime = head.startsWith('JVBER') ? 'application/pdf' : head.startsWith('iVBOR') ? 'image/png' : 'image/jpeg';
  return `data:${mime};base64,${file}`;
}

function page(title: string, body: string): string {
  return renderHostedPage({ title, body: `<h1>${escapeHtml(title)}</h1>${body}` });
}

function kycPage(sub: Subaccount): string {
  const stage = kycStage(sub);
  const status = onboardingStatusOf(sub);
  const actionable =
    (stage === 'ONBOARDING' && (status === 'DRAFT' || status === 'RESUBMISSION')) || stage === 'ENHANCED_KYC';
  const label = stage === 'ENHANCED_KYC' ? 'Complete Enhanced Due Diligence' : 'Complete verification';
  return page(
    'WeWire verification (paybox)',
    `<p>${escapeHtml(sub.businessName)}</p>
<p>Stage: <strong>${escapeHtml(stage)}</strong> · onboardingStatus: <strong>${escapeHtml(status)}</strong>${
      typeOf(sub) === 'INDIVIDUAL'
        ? ` · enhancedKycStatus: <strong>${escapeHtml(enhancedStatusOf(sub))}</strong>`
        : ''
    }</p>
${
  actionable
    ? `<p class="muted">WeWire's page captures ID, liveness and proof of address. paybox's stands in for all of it.</p>
<form method="POST"><button class="pay" type="submit">${escapeHtml(label)}</button></form>`
    : '<p class="muted">Nothing is outstanding here. A review is decided with POST /wewire/paybox/subcustomers/{id}/kyc-decision.</p>'
}`,
  );
}

function ownerPage(owner: StoredOwner): string {
  return page(
    'Owner verification (paybox)',
    `<p>${escapeHtml(owner.firstName)} ${escapeHtml(owner.lastName)}</p><p>Status: <strong>${escapeHtml(owner.status)}</strong></p>${
      owner.status === 'ACTION_REQUIRED'
        ? `<p class="muted">Stands in for WeWire's liveness check and phone verification.</p><form method="POST"><button class="pay" type="submit">Complete verification</button></form>`
        : ''
    }`,
  );
}
