import { createHash } from 'node:crypto';
import type { Job, PaymentEngine, Storage } from '@paybox/core';
import { PayboxError, type Clock, type IdFactory, type Subaccount } from '@paybox/shared';
import { toMajor } from './money.js';
import { LOCAL_BUSINESS_ID, walletIdFor } from './serializers.js';

/**
 * WeWire sub-customer onboarding: KYC, Enhanced Due Diligence, beneficial
 * owners and virtual accounts.
 *
 * Sources, all read 2026-12-26 from docs.wewire.com (llms-full.txt, sha256
 * prefix 87326b5587603f25): "Sub-customers", "Individual KYC", "Business
 * KYC", "Upload KYC documents", "Beneficial owners", "Submit business KYC for
 * review", "Get a hosted KYC link", "Issue a virtual account", "Virtual
 * accounts", "Where accounts are available", "Sandbox & testing", "Webhooks"
 * and "KYC rejection labels", plus the OpenAPI reference for every shape.
 *
 * What WeWire leaves to a person is paybox's to decide, and docs/wewire.md
 * says so for each: an individual's KYC and EDD decision ("ask your WeWire
 * contact"), the document groups in the requirements catalogue, and how long
 * an account takes to provision.
 */

const PROVIDER = 'wewire' as const;

/** The job that reviews a business a few seconds after it reaches `IN_REVIEW`. */
export const WEWIRE_KYC_REVIEW_JOB = 'wewire.kyc.review';
/** The job that moves a virtual account through `REQUESTED` → `PENDING` → `ACTIVE`/`DENIED`. */
export const WEWIRE_ACCOUNT_PROVISION_JOB = 'wewire.account.provision';

/** "Reviewed automatically a few seconds after it reaches IN_REVIEW." paybox's figure. */
export const REVIEW_DELAY_MS = 5_000;
/** Each provisioning step. WeWire publishes no figure; paybox's. */
export const PROVISION_STEP_MS = 3_000;

export type OnboardingStatus = 'DRAFT' | 'IN_REVIEW' | 'APPROVED' | 'REJECTED' | 'RESUBMISSION';
export type EnhancedKycStatus =
  | 'NOT_STARTED'
  | 'REQUESTED'
  | 'PENDING'
  | 'ON_HOLD'
  | 'ACTION_REQUIRED'
  | 'APPROVED'
  | 'REJECTED'
  | 'EXEMPT';
export const ENHANCED_KYC_STATUSES: readonly EnhancedKycStatus[] = [
  'NOT_STARTED',
  'REQUESTED',
  'PENDING',
  'ON_HOLD',
  'ACTION_REQUIRED',
  'APPROVED',
  'REJECTED',
  'EXEMPT',
];

export type AccountStatus = 'REQUESTED' | 'PENDING' | 'DENIED' | 'ACTIVE' | 'SUSPENDED' | 'CLOSED';
export type OwnerStatus = 'PENDING' | 'ACTION_REQUIRED' | 'APPROVED' | 'REJECTED';
export type OwnerCategory = 'ubo' | 'director' | 'shareholder' | 'representative';

/** One `feedback` item on `subcustomer.kyc_status_updated`. */
export interface Feedback {
  field: string;
  idType: string | null;
  labels: string[];
  canResubmit: boolean;
  comment: string;
}

export interface StoredDocument {
  fileId: string;
  docType: string;
  mimeType: string;
  createdAt: string;
}

/**
 * Everything a sub-customer has submitted. File contents are never kept: a
 * file is checked (type, size) on the way in and only its MIME type stays,
 * because nothing in the emulator ever reads one back.
 */
export interface KycRecord {
  individual: Record<string, unknown> | null;
  company: Record<string, unknown> | null;
  questionnaire: Record<string, unknown> | null;
  documents: StoredDocument[];
  feedback: Feedback[] | null;
  submittedAt: string | null;
  /** Finished on paybox's hosted page, which stands in for data the API never saw. */
  hosted: boolean;
}

export interface StoredOwner {
  id: string;
  subCustomerId: string;
  categories: OwnerCategory[];
  shareSize: number | null;
  firstName: string;
  lastName: string;
  email: string;
  /** The submitted person, files removed. */
  individual: Record<string, unknown>;
  requiresHostedFlow: boolean;
  status: OwnerStatus;
  createdAt: string;
  updatedAt: string;
}

export interface AccountDetails {
  accountNumber: string | null;
  iban: string | null;
  bic: string | null;
  bankName: string;
  bankAddress: string;
  bankCountry: string;
  bankCode: string | null;
  sortCode: string | null;
  routingNumber: string | null;
  paymentRails: string[];
}

export interface StoredVirtualAccount {
  id: string;
  subCustomerId: string;
  currency: string;
  status: AccountStatus;
  accountName: string;
  accountType: 'CORPORATE' | 'INDIVIDUAL';
  issuanceCountry: 'MT' | 'OTHER' | null;
  /** Fixed at request time and revealed at `ACTIVE`: the details never change. */
  details: AccountDetails;
  /** Why provisioning will end in `DENIED`, decided at request time. */
  denial: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface StoredDeposit {
  id: string;
  accountId: string;
  subCustomerId: string;
  currency: string;
  amount: number;
  reference: string;
  paymentRail: string;
  balanceBefore: number;
  balanceAfter: number;
  createdAt: string;
}

/* --------------------------------- reads -------------------------------- */

export const typeOf = (sub: Subaccount): 'INDIVIDUAL' | 'BUSINESS' =>
  sub.metadata.wewire_type === 'BUSINESS' ? 'BUSINESS' : 'INDIVIDUAL';

export const businessTypeOf = (sub: Subaccount): 'SOLE_PROPRIETORSHIP' | 'GENERAL_BUSINESS' =>
  sub.metadata.wewire_business_type === 'SOLE_PROPRIETORSHIP' ? 'SOLE_PROPRIETORSHIP' : 'GENERAL_BUSINESS';

/**
 * A row written before onboarding existed carries no status and was approved
 * at creation, so it reads `APPROVED`, as it always did.
 */
export function onboardingStatusOf(sub: Subaccount): OnboardingStatus {
  const value =
    (sub.metadata.wewire_onboarding_status as string | undefined) ??
    (sub.metadata.wewire_kyc_status as string | undefined) ??
    'APPROVED';
  return value as OnboardingStatus;
}

/** "Always NOT_STARTED for business subcustomers." */
export function enhancedStatusOf(sub: Subaccount): EnhancedKycStatus {
  if (typeOf(sub) === 'BUSINESS') return 'NOT_STARTED';
  return ((sub.metadata.wewire_enhanced_kyc_status as string | undefined) ?? 'APPROVED') as EnhancedKycStatus;
}

/** "You can only add or change … while the sub-customer is DRAFT or RESUBMISSION." */
export function assertEditable(sub: Subaccount): void {
  const status = onboardingStatusOf(sub);
  if (status !== 'DRAFT' && status !== 'RESUBMISSION') {
    throw new PayboxError(
      'invalid_state_transition',
      `KYC cannot be changed while the sub-customer is ${status}; only DRAFT or RESUBMISSION can be edited.`,
      { details: { wewireCode: 'VALIDATION_FAILED' } },
    );
  }
}

/** `stage` on `GET /kyc-link`. */
export function kycStage(sub: Subaccount): string {
  if (onboardingStatusOf(sub) !== 'APPROVED') return 'ONBOARDING';
  if (typeOf(sub) === 'BUSINESS') return 'COMPLETE';
  switch (enhancedStatusOf(sub)) {
    case 'APPROVED':
    case 'EXEMPT':
      return 'COMPLETE';
    case 'PENDING':
    case 'ON_HOLD':
      return 'ENHANCED_KYC_IN_REVIEW';
    case 'REJECTED':
      return 'ENHANCED_KYC_REJECTED';
    default:
      return 'ENHANCED_KYC';
  }
}

/* ------------------------------ requirements ----------------------------- */

interface DocumentGroup {
  group: string;
  subTypes: string[];
  required: boolean;
}

interface Question {
  key: string;
  type: 'text' | 'boolean' | 'select' | 'file';
  required: boolean;
  options?: string[];
  multiple?: boolean;
  condition?: string;
}

export const MONTHLY_VOLUMES = ['lower-than-100k', '100k-500k', '500k-1m', '1m-5m', 'above-5m'];

/**
 * `GET /kyc-requirements`. The company fields and the questionnaire are
 * transcribed from "Submit business company details"; the owner roles from
 * the "Business types" table. WeWire publishes no group names for documents,
 * only their types (`INCORPORATION_CERT`, `PROOF_OF_ADDRESS`,
 * `STATE_REGISTRY`, `DIRECTORS_REGISTRY`, `SHAREHOLDER_REGISTRY`) and which
 * kinds each business type needs, so the group names are paybox's.
 */
export function kycRequirements(businessType: 'SOLE_PROPRIETORSHIP' | 'GENERAL_BUSINESS') {
  const sole = businessType === 'SOLE_PROPRIETORSHIP';
  const field = (name: string, required: boolean) => ({ name, required });
  const fields = sole
    ? [
        field('companyName', true),
        field('alternativeNames', false),
        field('registrationNumber', true),
        field('incorporatedOn', true),
        field('taxId', true),
        field('phone', true),
        field('website', false),
        field('address.country', true),
        field('address.state', true),
        field('address.town', true),
        field('address.street', true),
        field('address.postCode', false),
        field('address.subStreet', false),
        field('address.buildingNumber', false),
      ]
    : [
        field('companyName', true),
        field('registrationNumber', true),
        field('type', true),
        field('incorporatedOn', true),
        field('taxId', true),
        field('phone', true),
        field('website', false),
        field('address.country', true),
        field('address.state', true),
        field('address.town', true),
        field('address.street', true),
        field('address.postCode', true),
        field('address.subStreet', false),
      ];
  const documents: DocumentGroup[] = sole
    ? [
        { group: 'PROOF_OF_ADDRESS', subTypes: ['PROOF_OF_ADDRESS'], required: true },
        { group: 'INCORPORATION', subTypes: ['INCORPORATION_CERT'], required: true },
        { group: 'LEGAL_PRESENCE', subTypes: ['STATE_REGISTRY'], required: true },
      ]
    : [
        { group: 'PROOF_OF_ADDRESS', subTypes: ['PROOF_OF_ADDRESS'], required: true },
        { group: 'REGISTRY', subTypes: ['STATE_REGISTRY'], required: true },
        { group: 'INCORPORATION', subTypes: ['INCORPORATION_CERT'], required: true },
        { group: 'DIRECTORS_REGISTRY', subTypes: ['DIRECTORS_REGISTRY'], required: true },
        { group: 'SHAREHOLDER_REGISTRY', subTypes: ['SHAREHOLDER_REGISTRY'], required: true },
      ];
  const questionnaire: Question[] = [
    { key: 'businessDescription', type: 'text', required: true },
    { key: 'operatingAddressSameAsBusiness', type: 'boolean', required: true },
    { key: 'expectedMonthlyVolume', type: 'select', required: true, options: MONTHLY_VOLUMES },
    { key: 'businessBankStatement', type: 'file', required: true },
    ...(sole
      ? []
      : [
          { key: 'boardResolution', type: 'file', required: true } as Question,
          { key: 'uboCertificate', type: 'file', required: true } as Question,
          { key: 'residentialProof', type: 'file', required: true, multiple: true } as Question,
        ]),
    {
      key: 'operatingAddressProof',
      type: 'file',
      required: false,
      condition: 'operatingAddressSameAsBusiness == false',
    },
  ];
  const beneficialOwners = sole
    ? [{ category: 'ubo', required: true, requiresHostedFlow: true }]
    : [
        { category: 'ubo', required: true, requiresHostedFlow: false },
        { category: 'director', required: true, requiresHostedFlow: false },
        { category: 'shareholder', required: true, requiresHostedFlow: false },
        { category: 'representative', required: false, requiresHostedFlow: false },
      ];
  return { businessType, company: { fields, documents }, questionnaire, beneficialOwners };
}

/** Every docType a business of this type may upload: its document types and file questions. */
export function acceptedDocTypes(businessType: 'SOLE_PROPRIETORSHIP' | 'GENERAL_BUSINESS'): string[] {
  const requirements = kycRequirements(businessType);
  return [
    ...requirements.company.documents.flatMap((group) => group.subTypes),
    ...requirements.questionnaire.filter((question) => question.type === 'file').map((question) => question.key),
  ];
}

const at = (record: Record<string, unknown> | null, path: string): unknown =>
  path.split('.').reduce<unknown>(
    (value, key) => (value && typeof value === 'object' ? (value as Record<string, unknown>)[key] : undefined),
    record,
  );

const present = (value: unknown): boolean =>
  value !== undefined && value !== null && !(typeof value === 'string' && value.trim() === '') &&
  !(Array.isArray(value) && value.length === 0);

/**
 * What `POST /kyc/submit` would refuse for: "If anything is missing, the
 * call returns 400 and names what to add."
 */
export function missingForSubmit(
  businessType: 'SOLE_PROPRIETORSHIP' | 'GENERAL_BUSINESS',
  record: KycRecord,
  owners: readonly StoredOwner[],
): string[] {
  const requirements = kycRequirements(businessType);
  const missing: string[] = [];
  if (!record.company) missing.push('company details (POST /kyc)');
  else {
    for (const field of requirements.company.fields) {
      if (field.required && !present(at(record.company, field.name))) missing.push(`company.${field.name}`);
    }
  }
  const questionnaire = record.questionnaire ?? {};
  const files = new Set(record.documents.map((document) => document.fileId));
  for (const question of requirements.questionnaire) {
    const answer = questionnaire[question.key];
    const needed =
      question.required ||
      (question.key === 'operatingAddressProof' && questionnaire.operatingAddressSameAsBusiness === false);
    if (needed && !present(answer)) {
      missing.push(`questionnaire.${question.key}`);
      continue;
    }
    if (question.type === 'file' && present(answer)) {
      const ids = Array.isArray(answer) ? answer : [answer];
      for (const id of ids) {
        if (!files.has(String(id))) missing.push(`questionnaire.${question.key} (no uploaded file ${String(id)})`);
      }
    }
  }
  const uploaded = new Set(record.documents.map((document) => document.docType));
  for (const group of requirements.company.documents) {
    if (group.required && !group.subTypes.some((type) => uploaded.has(type))) {
      missing.push(`document group ${group.group} (one of ${group.subTypes.join(', ')})`);
    }
  }
  for (const role of requirements.beneficialOwners) {
    if (role.required && !owners.some((owner) => owner.categories.includes(role.category as OwnerCategory))) {
      missing.push(`beneficial owner with category ${role.category}`);
    }
  }
  return missing;
}

/**
 * The sandbox's automatic business review. "Complete data moves it to
 * APPROVED. An incomplete postcode or a malformed US tax ID moves it to
 * RESUBMISSION." What counts as incomplete and malformed is paybox's
 * reading, stated in docs/wewire.md, as are the labels chosen from WeWire's
 * published list.
 */
export function businessReviewFeedback(record: KycRecord, owners: readonly StoredOwner[]): Feedback[] {
  if (record.hosted) return [];
  const feedback: Feedback[] = [];
  const postCode = String(at(record.company, 'address.postCode') ?? '').trim();
  if (postCode !== '' && !postcodeComplete(postCode)) {
    feedback.push({
      field: 'company.address.postCode',
      idType: null,
      labels: ['ADDITIONAL_DATA_REQUIRED'],
      canResubmit: true,
      comment: `The postcode "${postCode}" is incomplete. Send the full postcode, e.g. "SW1Y 4LE", not "SW1Y".`,
    });
  }
  const country = String(at(record.company, 'address.country') ?? '').toUpperCase();
  const taxId = String(at(record.company, 'taxId') ?? '').trim();
  if (country === 'USA' && !/^\d{2}-?\d{7}$/.test(taxId)) {
    feedback.push({
      field: 'company.taxId',
      idType: null,
      labels: ['INCORRECT_SOCIAL_NUMBER'],
      canResubmit: true,
      comment: 'A US tax ID is an EIN of nine digits, e.g. "12-3456789".',
    });
  }
  const unverified = owners.filter((owner) => owner.status === 'ACTION_REQUIRED');
  if (unverified.length > 0) {
    feedback.push({
      field: 'beneficialOwners',
      idType: null,
      labels: ['COMPANY_NOT_VALIDATED_BENEFICIAL_OWNERS'],
      canResubmit: true,
      comment: `Not all beneficial owners have finished verification: ${unverified.map((owner) => owner.id).join(', ')}.`,
    });
  }
  return feedback;
}

/**
 * "Must be complete for the country, e.g. SW1Y 4LE, not SW1Y." paybox's
 * test: a postcode of four characters or fewer that is only the outward part
 * of a UK-style code, or anything under three characters.
 */
export function postcodeComplete(postCode: string): boolean {
  const compact = postCode.replace(/\s+/g, '');
  if (compact.length < 3) return false;
  // A UK outward code on its own ("SW1Y", "DA1") is the documented example.
  if (/^[A-Z]{1,2}\d[A-Z\d]?$/i.test(compact)) return false;
  return true;
}

/* ------------------------------- documents ------------------------------- */

const MIME: Record<string, string> = {
  'image/jpeg': 'image/jpeg',
  'image/jpg': 'image/jpeg',
  'image/png': 'image/png',
  'application/pdf': 'application/pdf',
};

/**
 * Check a base64 data URI and return its MIME type. Every WeWire file field
 * is one, with a type list and a size cap that differ by field.
 */
export function checkDataUri(
  field: string,
  value: unknown,
  options: { maxBytes: number; types: readonly string[] },
): string {
  const invalid = (message: string) =>
    new PayboxError('validation_failed', `${field}: ${message}`, {
      details: { wewireCode: 'VALIDATION_FAILED', field },
    });
  if (typeof value !== 'string') throw invalid('must be a base64 data URI.');
  const match = /^data:([a-z]+\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=\s]*)$/i.exec(value);
  if (!match) throw invalid('must be a base64 data URI, e.g. data:application/pdf;base64,JVBERi0...');
  const mime = MIME[match[1]!.toLowerCase()];
  if (!mime || !options.types.includes(mime)) {
    throw invalid(`must be one of ${options.types.map((type) => type.split('/')[1]!.toUpperCase()).join(', ')}.`);
  }
  const bytes = Math.floor((match[2]!.replace(/\s+/g, '').length * 3) / 4);
  if (bytes > options.maxBytes) throw invalid(`is larger than ${options.maxBytes / (1024 * 1024)}MB.`);
  return mime;
}

export const IMAGE_TYPES = ['image/jpeg', 'image/png'] as const;
export const DOCUMENT_TYPES = ['application/pdf', 'image/jpeg', 'image/png'] as const;
export const MB = 1024 * 1024;

/* -------------------------------- accounts ------------------------------- */

export const ACCOUNT_CURRENCIES = ['USD', 'EUR', 'GBP', 'GHS'] as const;

/**
 * "Sub-customers based in the following countries cannot get these
 * accounts: Algeria, Burundi, China, Japan, Tunisia", and South Korea is not
 * being onboarded. Applies to USD, and to EUR/GBP issued with `OTHER`.
 */
export const EXCLUDED_COUNTRIES = ['DZA', 'BDI', 'CHN', 'JPN', 'TUN', 'KOR'];

/** A deterministic UUID, so ids replay byte-for-byte under a fixed seed. */
export function uuidFrom(ids: IdFactory): string {
  const hex = createHash('sha256').update(ids.token(16)).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-${((Number.parseInt(hex[16]!, 16) & 3) | 8).toString(16)}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

function digitsFrom(seed: string, count: number): string {
  let out = '';
  let round = 0;
  while (out.length < count) {
    out += createHash('sha256').update(`${seed}:${round++}`).digest('hex').replace(/[a-f]/g, '');
  }
  return out.slice(0, count);
}

function ibanFor(country: string, bban: string): string {
  const rearranged = `${bban}${country}00`;
  let remainder = 0;
  for (const character of rearranged) {
    const code = character.charCodeAt(0);
    const chunk = code >= 65 ? String(code - 55) : character;
    for (const digit of chunk) remainder = (remainder * 10 + Number(digit)) % 97;
  }
  return `${country}${String(98 - remainder).padStart(2, '0')}${bban}`;
}

/** An ABA routing number with a valid check digit: 3(d1+d4+d7) + 7(d2+d5+d8) + (d3+d6+d9) ≡ 0 mod 10. */
function routingFor(seed: string): string {
  const body = `0${digitsFrom(seed, 7)}`;
  const d = [...body].map(Number);
  const sum = 3 * (d[0]! + d[3]! + d[6]!) + 7 * (d[1]! + d[4]! + d[7]!) + (d[2]! + d[5]!);
  return `${body}${(10 - (sum % 10)) % 10}`;
}

/**
 * The bank details an account is issued with. Never a real bank: the names
 * say so, the BICs use the `PAYB` institution code no bank holds, and every
 * IBAN and routing number is generated (with valid check digits, so a
 * client-side validator passes). Rails follow WeWire's published example
 * for GBP (`FPS`, `SEPA`, `SWIFT`) and its rail tables for the rest.
 */
export function accountDetailsFor(
  seed: string,
  currency: string,
  issuanceCountry: 'MT' | 'OTHER' | null,
): AccountDetails {
  const bank = {
    bankName: 'paybox Test Bank (LOCAL, not a real bank)',
    bankAddress: 'paybox emulator, 127.0.0.1',
  };
  switch (currency) {
    case 'USD': {
      return {
        ...bank,
        bankCountry: 'US',
        accountNumber: digitsFrom(`${seed}:acct`, 12),
        routingNumber: routingFor(seed),
        iban: null,
        bic: 'PAYBUS33',
        bankCode: null,
        sortCode: null,
        paymentRails: ['ACH', 'WIRE'],
      };
    }
    case 'GBP': {
      const sortCode = digitsFrom(`${seed}:sort`, 6);
      const accountNumber = digitsFrom(`${seed}:acct`, 8);
      return {
        ...bank,
        bankCountry: 'GB',
        accountNumber,
        sortCode,
        iban: ibanFor('GB', `PAYB${sortCode}${accountNumber}`),
        bic: 'PAYBGB2L',
        bankCode: null,
        routingNumber: null,
        paymentRails: ['FPS', 'SEPA', 'SWIFT'],
      };
    }
    case 'EUR': {
      // Malta's IBAN is bank code (4 letters), branch (5 digits), account (18).
      // `OTHER` is assigned by WeWire; paybox assigns Lithuania.
      const malta = issuanceCountry !== 'OTHER';
      const accountNumber = digitsFrom(`${seed}:acct`, malta ? 18 : 11);
      return {
        ...bank,
        bankCountry: malta ? 'MT' : 'LT',
        accountNumber,
        iban: malta
          ? ibanFor('MT', `PAYB${digitsFrom(`${seed}:branch`, 5)}${accountNumber}`)
          : ibanFor('LT', `${digitsFrom(`${seed}:bank`, 5)}${accountNumber}`),
        bic: malta ? 'PAYBMTMT' : 'PAYBLT2X',
        bankCode: null,
        sortCode: null,
        routingNumber: null,
        paymentRails: ['SEPA', 'SWIFT'],
      };
    }
    default: {
      // GHS: a Ghanaian bank account on GhIPSS.
      return {
        ...bank,
        bankCountry: 'GH',
        accountNumber: digitsFrom(`${seed}:acct`, 13),
        iban: null,
        bic: null,
        bankCode: '300399',
        sortCode: null,
        routingNumber: null,
        paymentRails: ['GHIPSS'],
      };
    }
  }
}

/** `SubCustomerAccountEntity`. Bank details are absent until `ACTIVE`. */
export function serializeVirtualAccount(account: StoredVirtualAccount): Record<string, unknown> {
  const live = account.status === 'ACTIVE' || account.status === 'SUSPENDED' || account.status === 'CLOSED';
  const d = account.details;
  return {
    id: account.id,
    accountName: account.accountName,
    accountNumber: live ? d.accountNumber : null,
    bankName: live ? d.bankName : null,
    accountType: account.accountType,
    iban: live ? d.iban : null,
    bic: live ? d.bic : null,
    bankAddress: live ? d.bankAddress : null,
    bankCountry: live ? d.bankCountry : null,
    bankCode: live ? d.bankCode : null,
    paymentRails: live ? d.paymentRails : [],
    routingNumber: live ? d.routingNumber : null,
    sortCode: live ? d.sortCode : null,
    currency: account.currency,
    status: account.status,
    businessId: LOCAL_BUSINESS_ID,
    subCustomerId: account.subCustomerId,
    createdAt: account.createdAt,
    updatedAt: account.updatedAt,
  };
}

/** `virtual_account.status_updated` data: the account, with `id` as `accountId`. */
export function virtualAccountEventData(account: StoredVirtualAccount): Record<string, unknown> {
  const { id, ...rest } = serializeVirtualAccount(account);
  return { accountId: id, ...rest };
}

/** The `BeneficialOwner` response. `kycLink` only while a hosted step remains. */
export function serializeOwner(owner: StoredOwner, baseUrl: string): Record<string, unknown> {
  return {
    id: owner.id,
    categories: owner.categories,
    requiresHostedFlow: owner.requiresHostedFlow,
    status: owner.status,
    ...(owner.requiresHostedFlow && owner.status === 'ACTION_REQUIRED'
      ? { kycLink: `${baseUrl}/wewire/paybox/beneficial-owners/${owner.id}/verify` }
      : {}),
    ...(owner.shareSize !== null ? { shareSize: owner.shareSize } : {}),
    firstName: owner.firstName,
    lastName: owner.lastName,
    email: owner.email,
    createdAt: owner.createdAt,
  };
}

/** A deposit as a `WalletTransaction` (`GET /v1/transactions`). */
export function serializeDepositTransaction(deposit: StoredDeposit): Record<string, unknown> {
  return {
    id: deposit.id,
    amount: toMajor(deposit.amount, deposit.currency),
    fee: 0,
    balanceBefore: toMajor(deposit.balanceBefore, deposit.currency),
    balanceAfter: toMajor(deposit.balanceAfter, deposit.currency),
    reference: deposit.reference,
    type: 'CREDIT',
    channel: 'AUTOMATED_DEPOSIT',
    currency: deposit.currency,
    idempotencyKey: null,
    subCustomerId: deposit.subCustomerId,
    status: 'SUCCESSFUL',
    description: 'Credit transaction',
    purpose: null,
    createdAt: deposit.createdAt,
    updatedAt: deposit.createdAt,
    settledAt: deposit.createdAt,
  };
}

/** The test sender every simulated deposit comes from. Any field may be null at WeWire. */
export const SIMULATED_SENDER = {
  accountName: 'paybox Test Sender',
  bankName: 'paybox Test Bank (LOCAL, not a real bank)',
  accountNumber: null,
  iban: null,
  bic: null,
  sortCode: null,
  address: null,
  description: 'Simulated deposit',
};

/** `transaction.pay_in` data, as published. */
export function payInEventData(deposit: StoredDeposit): Record<string, unknown> {
  return {
    transactionId: deposit.id,
    amount: toMajor(deposit.amount, deposit.currency),
    balanceBefore: toMajor(deposit.balanceBefore, deposit.currency),
    balanceAfter: toMajor(deposit.balanceAfter, deposit.currency),
    fee: 0,
    reference: deposit.reference,
    memo: 'Deposit',
    currency: deposit.currency,
    status: 'SUCCESSFUL',
    type: 'CREDIT',
    channel: 'AUTOMATED_DEPOSIT',
    paymentRail: deposit.paymentRail,
    // paybox models no FX quote for a same-currency deposit.
    quoteId: null,
    walletId: walletIdFor(deposit.subCustomerId, deposit.currency),
    description: 'Credit transaction',
    purpose: 'PAYMENT',
    businessId: LOCAL_BUSINESS_ID,
    senderInfo: SIMULATED_SENDER,
    subCustomerId: deposit.subCustomerId,
    createdAt: deposit.createdAt,
    updatedAt: deposit.createdAt,
  };
}

/** The rail a simulated deposit arrives by: the first the account lists. */
export const DEPOSIT_RAIL: Record<string, string> = { USD: 'ACH', GBP: 'FPS', EUR: 'SEPA' };

/* --------------------------------- store --------------------------------- */

const parse = <T>(raw: string | null): T | null => (raw ? (JSON.parse(raw) as T) : null);

/** WeWire's onboarding state, in its provider state. Every write goes through a given storage. */
export function onboardingStore(storage: Storage, clock: Clock) {
  const put = (key: string, value: unknown) =>
    storage.providerState.put(PROVIDER, key, JSON.stringify(value), clock.nowISO());
  return {
    async kyc(subId: string): Promise<KycRecord> {
      return (
        parse<KycRecord>(await storage.providerState.get(PROVIDER, `kyc:${subId}`)) ?? {
          individual: null,
          company: null,
          questionnaire: null,
          documents: [],
          feedback: null,
          submittedAt: null,
          hosted: false,
        }
      );
    },
    putKyc: (subId: string, record: KycRecord) => put(`kyc:${subId}`, record),

    async owners(subId: string): Promise<StoredOwner[]> {
      const rows = await storage.providerState.listByPrefix(PROVIDER, `owner:${subId}:`);
      return rows.map((row) => JSON.parse(row.value) as StoredOwner);
    },
    async owner(subId: string, ownerId: string): Promise<StoredOwner | null> {
      return parse(await storage.providerState.get(PROVIDER, `owner:${subId}:${ownerId}`));
    },
    async ownerById(ownerId: string): Promise<StoredOwner | null> {
      const subId = await storage.providerState.get(PROVIDER, `owner-of:${ownerId}`);
      return subId ? this.owner(subId, ownerId) : null;
    },
    async putOwner(owner: StoredOwner): Promise<void> {
      await put(`owner:${owner.subCustomerId}:${owner.id}`, owner);
      await storage.providerState.put(PROVIDER, `owner-of:${owner.id}`, owner.subCustomerId, clock.nowISO());
    },
    async deleteOwner(owner: StoredOwner): Promise<void> {
      await storage.providerState.delete(PROVIDER, `owner:${owner.subCustomerId}:${owner.id}`);
      await storage.providerState.delete(PROVIDER, `owner-of:${owner.id}`);
    },

    async accounts(subId: string): Promise<StoredVirtualAccount[]> {
      const rows = await storage.providerState.listByPrefix(PROVIDER, `va:${subId}:`);
      return rows.map((row) => JSON.parse(row.value) as StoredVirtualAccount);
    },
    async account(subId: string, accountId: string): Promise<StoredVirtualAccount | null> {
      return parse(await storage.providerState.get(PROVIDER, `va:${subId}:${accountId}`));
    },
    putAccount: (account: StoredVirtualAccount) => put(`va:${account.subCustomerId}:${account.id}`, account),

    async deposits(): Promise<StoredDeposit[]> {
      const rows = await storage.providerState.listByPrefix(PROVIDER, 'deposit:');
      return rows.map((row) => JSON.parse(row.value) as StoredDeposit);
    },
    async deposit(id: string): Promise<StoredDeposit | null> {
      return parse(await storage.providerState.get(PROVIDER, `deposit:${id}`));
    },
    putDeposit: (deposit: StoredDeposit) => put(`deposit:${deposit.id}`, deposit),

    /** A per-sub-customer idempotency key for uploads and owners. */
    async keyed(scope: string, subId: string, key: string): Promise<string | null> {
      return storage.providerState.get(PROVIDER, `key:${scope}:${subId}:${key}`);
    },
    putKeyed: (scope: string, subId: string, key: string, id: string) =>
      storage.providerState.put(PROVIDER, `key:${scope}:${subId}:${key}`, id, clock.nowISO()),
  };
}

/* ------------------------------ the lifecycle ----------------------------- */

export interface OnboardingDeps {
  engine: PaymentEngine;
  storage: Storage;
  clock: Clock;
  ids: IdFactory;
}

/**
 * The parts of onboarding that change state and announce it: one place, so
 * the routes, the hosted pages and the jobs cannot announce a change
 * differently. Each write and its event commit together
 * (`engine.recordEvent`), and each re-reads the row inside that transaction.
 */
export class WewireOnboarding {
  readonly #engine: PaymentEngine;
  readonly #storage: Storage;
  readonly #clock: Clock;
  readonly #ids: IdFactory;

  constructor(deps: OnboardingDeps) {
    this.#engine = deps.engine;
    this.#storage = deps.storage;
    this.#clock = deps.clock;
    this.#ids = deps.ids;
  }

  /**
   * Move `onboardingStatus` and fire `subcustomer.kyc_status_updated`.
   * `from` guards a superseded caller: the move happens only if the status is
   * still one of them.
   */
  async setOnboarding(
    subId: string,
    to: OnboardingStatus,
    options: {
      from?: readonly OnboardingStatus[];
      feedback?: Feedback[] | null;
      submittedAt?: string;
      /** Written to the KYC record in the same transaction. */
      record?: Partial<KycRecord>;
    } = {},
  ): Promise<Subaccount | null> {
    const sub = await this.#storage.subaccounts.byId(subId);
    if (!sub) return null;
    const current = onboardingStatusOf(sub);
    if (options.from && !options.from.includes(current)) return null;

    const feedback = to === 'RESUBMISSION' ? (options.feedback ?? null) : null;
    const now = this.#clock.nowISO();
    const updated: Subaccount = { ...sub, metadata: { ...sub.metadata, ...statusPatch(sub, to) }, updatedAt: now };
    const owners = to === 'APPROVED' ? await onboardingStore(this.#storage, this.#clock).owners(subId) : [];

    await this.#engine.recordEvent({
      provider: PROVIDER,
      type: 'subcustomer.kyc_status_updated',
      resourceType: 'subaccount',
      resourceId: subId,
      data: kycEventData(updated, feedback),
      apply: async (tx) => {
        const fresh = await tx.subaccounts.byId(subId);
        if (!fresh || (options.from && !options.from.includes(onboardingStatusOf(fresh)))) {
          throw new PayboxError('invalid_state_transition', 'The sub-customer changed while its review ran.');
        }
        // Merged into the row as it is now, not as it was read before the
        // transaction: a concurrent EDD change must not be overwritten.
        await tx.subaccounts.update(subId, {
          metadata: { ...fresh.metadata, ...statusPatch(fresh, to) },
          updatedAt: now,
        });
        const store = onboardingStore(tx, this.#clock);
        const record = await store.kyc(subId);
        await store.putKyc(subId, {
          ...record,
          ...(options.record ?? {}),
          feedback,
          ...(options.submittedAt ? { submittedAt: options.submittedAt } : {}),
        });
      },
    });

    // Approval verifies the people the business named. Hosted-flow owners
    // still at ACTION_REQUIRED never reach here: the review sends those back.
    for (const owner of owners) {
      if (owner.status === 'PENDING') await this.setOwnerStatus(owner, 'APPROVED');
    }
    return updated;
  }

  /**
   * Move `enhancedKycStatus` and fire `subcustomer.enhanced_kyc_status_updated`.
   * `from`, when given, lists the statuses the move is allowed from; it holds
   * on the retry after a lost race too, so a move that was only meant from
   * `NOT_STARTED` cannot undo a decision that landed first.
   */
  async setEnhanced(
    subId: string,
    to: EnhancedKycStatus,
    from?: readonly EnhancedKycStatus[],
  ): Promise<Subaccount | null> {
    const sub = await this.#storage.subaccounts.byId(subId);
    if (!sub || typeOf(sub) === 'BUSINESS') return null;
    const previous = enhancedStatusOf(sub);
    if (previous === to) return sub;
    if (from && !from.includes(previous)) return sub;
    const now = this.#clock.nowISO();
    const updated: Subaccount = { ...sub, metadata: { ...sub.metadata, wewire_enhanced_kyc_status: to }, updatedAt: now };
    const outcome = await this.#engine.recordEvent({
      provider: PROVIDER,
      type: 'subcustomer.enhanced_kyc_status_updated',
      resourceType: 'subaccount',
      resourceId: subId,
      data: {
        subCustomerId: sub.id,
        referenceId: (sub.metadata.wewire_reference_id as string | undefined) ?? null,
        type: 'INDIVIDUAL',
        name: sub.businessName,
        email: sub.primaryContactEmail,
        enhancedKycStatus: to,
        previousEnhancedKycStatus: previous,
        updatedAt: now,
      },
      apply: async (tx) => {
        const fresh = await tx.subaccounts.byId(subId);
        if (!fresh) throw new PayboxError('not_found', `No sub-customer "${subId}".`);
        // The event names `previous`, read before this transaction: if another
        // decision moved it meanwhile, this one is no longer the change the
        // event describes.
        if (enhancedStatusOf(fresh) !== previous) throw new Superseded();
        await tx.subaccounts.update(subId, {
          metadata: { ...fresh.metadata, wewire_enhanced_kyc_status: to },
          updatedAt: now,
        });
      },
    }).catch((error: unknown) => {
      if (!(error instanceof Superseded)) throw error;
      return 'superseded' as const;
    });
    // Decided again from the row as it is now: an identical decision that
    // lost the race is then a no-op, and a different one announces itself
    // against the status that actually preceded it.
    if (outcome === 'superseded') return this.setEnhanced(subId, to, from);
    return updated;
  }

  /** Move an owner and fire `subcustomer.beneficial_owner.status_updated`. */
  async setOwnerStatus(owner: StoredOwner, to: OwnerStatus): Promise<StoredOwner> {
    if (owner.status === to) return owner;
    const updated: StoredOwner = { ...owner, status: to, updatedAt: this.#clock.nowISO() };
    const outcome = await this.#engine.recordEvent({
      provider: PROVIDER,
      type: 'subcustomer.beneficial_owner.status_updated',
      resourceType: 'subaccount',
      resourceId: owner.subCustomerId,
      // WeWire publishes no payload for this event, only that "every other
      // event uses the same envelope, with resource fields in data": so the
      // owner as the REST API returns it, with its sub-customer.
      data: {
        ...serializeOwner(updated, ''),
        kycLink: undefined,
        subCustomerId: owner.subCustomerId,
        previousStatus: owner.status,
        updatedAt: updated.updatedAt,
      },
      apply: async (tx) => {
        const store = onboardingStore(tx, this.#clock);
        // The caller's copy may be stale (approval reads the owners before its
        // own transaction): move only an owner still in the status it was
        // read in, and keep any edit made since.
        const fresh = await store.owner(owner.subCustomerId, owner.id);
        if (!fresh || fresh.status !== owner.status) throw new Superseded();
        await store.putOwner({ ...fresh, status: to, updatedAt: updated.updatedAt });
      },
    }).catch((error: unknown) => {
      if (!(error instanceof Superseded)) throw error;
      return 'superseded' as const;
    });
    if (outcome === 'superseded') {
      return (await onboardingStore(this.#storage, this.#clock).owner(owner.subCustomerId, owner.id)) ?? owner;
    }
    return updated;
  }

  /**
   * Move an account and fire `virtual_account.status_updated`. `from` lists
   * the statuses the move is allowed from; it is checked again inside the
   * transaction, so a superseded job or a racing request cannot move it twice.
   */
  async setAccountStatus(
    account: StoredVirtualAccount,
    to: AccountStatus,
    from: readonly AccountStatus[],
    afterWrite?: (tx: Storage) => Promise<void>,
  ): Promise<StoredVirtualAccount> {
    const wrongState = (status: string) =>
      new PayboxError('invalid_state_transition', `The account is ${status}, so it cannot become ${to}.`, {
        details: { wewireCode: 'VALIDATION_FAILED' },
      });
    if (!from.includes(account.status)) throw wrongState(account.status);
    const updated: StoredVirtualAccount = { ...account, status: to, updatedAt: this.#clock.nowISO() };
    await this.#engine.recordEvent({
      provider: PROVIDER,
      type: 'virtual_account.status_updated',
      resourceType: 'virtual_account',
      resourceId: account.id,
      data: virtualAccountEventData(updated),
      apply: async (tx) => {
        const store = onboardingStore(tx, this.#clock);
        const fresh = await store.account(account.subCustomerId, account.id);
        if (!fresh || !from.includes(fresh.status)) throw wrongState(fresh?.status ?? 'gone');
        await store.putAccount(updated);
        await afterWrite?.(tx);
      },
    });
    return updated;
  }

  /** Record a new account at `REQUESTED` and queue its provisioning. */
  async requestAccount(account: StoredVirtualAccount): Promise<void> {
    await this.#engine.recordEvent({
      provider: PROVIDER,
      type: 'virtual_account.status_updated',
      resourceType: 'virtual_account',
      resourceId: account.id,
      data: virtualAccountEventData(account),
      apply: async (tx) => {
        // The route checked these already; checked again here, where two
        // requests racing each other cannot both pass.
        const store = onboardingStore(tx, this.#clock);
        const existing = await store.accounts(account.subCustomerId);
        if (existing.some((other) => other.status === 'REQUESTED' || other.status === 'PENDING')) {
          throw new PayboxError(
            'validation_failed',
            'Another account request for this sub-customer is still being processed.',
            { details: { wewireCode: 'VALIDATION_FAILED' } },
          );
        }
        if (existing.some((other) => other.currency === account.currency && ['ACTIVE', 'SUSPENDED'].includes(other.status))) {
          throw new PayboxError(
            'duplicate_reference',
            `An account in ${account.currency} already exists for this sub-customer.`,
            { details: { wewireCode: 'RESOURCE_ALREADY_EXISTS' } },
          );
        }
        await store.putAccount(account);
        // Queued in the same transaction: an account at REQUESTED with no job
        // to move it would block every later request for this sub-customer.
        await this.#enqueue(
          WEWIRE_ACCOUNT_PROVISION_JOB,
          { subCustomerId: account.subCustomerId, accountId: account.id },
          PROVISION_STEP_MS,
          `wewire-account:${account.id}`,
          tx,
        );
      },
    });
  }

  /** Queue the sandbox's automatic business review. */
  async scheduleReview(subId: string, submittedAt: string): Promise<void> {
    await this.#enqueue(
      WEWIRE_KYC_REVIEW_JOB,
      { subCustomerId: subId, submittedAt },
      REVIEW_DELAY_MS,
      `wewire-kyc:${subId}`,
    );
  }

  /**
   * Credit a deposit to the sub-customer's wallet and fire
   * `transaction.pay_in`. The ledger entry, the stored deposit and the event
   * commit together. The event carries the balance window, which is read
   * before the transaction and checked again inside it: if another movement
   * landed in between, the attempt rolls back and is recomputed, so two
   * deposits can never report the same `balanceBefore`.
   */
  async deposit(account: StoredVirtualAccount, amount: number): Promise<StoredDeposit> {
    const id = uuidFrom(this.#ids);
    const ledgerId = this.#ids.next('led');
    const reference = `PAYIN-${id.slice(0, 8).toUpperCase()}`;
    for (let attempt = 0; ; attempt++) {
      const createdAt = this.#clock.nowISO();
      const before = await this.#storage.ledger.net(PROVIDER, account.currency, account.subCustomerId);
      const deposit: StoredDeposit = {
        id,
        accountId: account.id,
        subCustomerId: account.subCustomerId,
        currency: account.currency,
        amount,
        reference,
        paymentRail: DEPOSIT_RAIL[account.currency] ?? account.details.paymentRails[0] ?? 'ACH',
        balanceBefore: before,
        balanceAfter: before + amount,
        createdAt,
      };
      try {
        await this.#engine.recordEvent({
          provider: PROVIDER,
          type: 'transaction.pay_in',
          resourceType: 'virtual_account',
          resourceId: account.id,
          data: payInEventData(deposit),
          apply: async (tx) => {
            if ((await tx.ledger.net(PROVIDER, account.currency, account.subCustomerId)) !== before) {
              throw new BalanceMoved();
            }
            await tx.ledger.append({
              id: ledgerId,
              provider: PROVIDER,
              currency: account.currency,
              direction: 'credit',
              amount,
              reason: 'wewire.pay_in',
              resourceId: id,
              subaccountId: account.subCustomerId,
              createdAt,
            });
            await onboardingStore(tx, this.#clock).putDeposit(deposit);
          },
        });
        return deposit;
      } catch (error) {
        if (!(error instanceof BalanceMoved) || attempt >= 4) throw error;
      }
    }
  }

  handleReviewJob = async (job: Job): Promise<void> => {
    const subId = String(job.payload.subCustomerId ?? '');
    const sub = await this.#storage.subaccounts.byId(subId);
    if (!sub || onboardingStatusOf(sub) !== 'IN_REVIEW') return;
    const store = onboardingStore(this.#storage, this.#clock);
    const record = await store.kyc(subId);
    // A later submission owns its own review.
    if (record.submittedAt !== job.payload.submittedAt) return;
    const feedback = businessReviewFeedback(record, await store.owners(subId));
    await this.setOnboarding(subId, feedback.length > 0 ? 'RESUBMISSION' : 'APPROVED', {
      from: ['IN_REVIEW'],
      feedback,
    });
  };

  handleProvisionJob = async (job: Job): Promise<void> => {
    const store = onboardingStore(this.#storage, this.#clock);
    const account = await store.account(String(job.payload.subCustomerId ?? ''), String(job.payload.accountId ?? ''));
    if (!account) return;
    // Anything else means the account moved on without this job.
    if (account.status === 'REQUESTED') {
      // The next step is queued with the move, for the same reason.
      await this.setAccountStatus(account, 'PENDING', ['REQUESTED'], (tx) =>
        this.#enqueue(
          WEWIRE_ACCOUNT_PROVISION_JOB,
          { subCustomerId: account.subCustomerId, accountId: account.id },
          PROVISION_STEP_MS,
          `wewire-account:${account.id}`,
          tx,
        ),
      );
    } else if (account.status === 'PENDING') {
      await this.setAccountStatus(account, account.denial ? 'DENIED' : 'ACTIVE', ['PENDING']);
    }
  };

  async #enqueue(
    kind: string,
    payload: Record<string, string>,
    delayMs: number,
    groupKey: string,
    storage: Storage = this.#storage,
  ): Promise<void> {
    await storage.jobs.enqueue({
      id: this.#ids.next('job'),
      kind,
      payload,
      status: 'ready',
      runAt: new Date(this.#clock.now() + delayMs).toISOString(),
      attempt: 0,
      maxAttempts: 1,
      leaseExpiresAt: null,
      lastError: null,
      groupKey,
      createdAt: this.#clock.nowISO(),
      updatedAt: this.#clock.nowISO(),
    });
  }
}

/** The metadata a move to `to` writes, given the row it is merged into. */
function statusPatch(sub: Subaccount, to: OnboardingStatus): Record<string, unknown> {
  return {
    wewire_onboarding_status: to,
    ...(to === 'APPROVED' && typeOf(sub) === 'INDIVIDUAL' && !sub.metadata.wewire_enhanced_kyc_status
      ? { wewire_enhanced_kyc_status: 'NOT_STARTED' }
      : {}),
  };
}

/** A deposit attempt whose balance window went stale before it committed. */
class BalanceMoved extends Error {}
/** Another write moved the row between the read and this transaction. */
class Superseded extends Error {}

/** `subcustomer.kyc_status_updated` data, as published. */
export function kycEventData(sub: Subaccount, feedback: Feedback[] | null): Record<string, unknown> {
  return {
    subCustomerId: sub.id,
    referenceId: (sub.metadata.wewire_reference_id as string | undefined) ?? null,
    type: typeOf(sub),
    onboardingStatus: onboardingStatusOf(sub),
    name: sub.businessName,
    email: sub.primaryContactEmail,
    status: sub.active ? 'ACTIVE' : 'ARCHIVED',
    createdAt: sub.createdAt,
    updatedAt: sub.updatedAt,
    feedback,
  };
}
