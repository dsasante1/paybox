import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { Readable } from 'node:stream';
import { deflateRawSync } from 'node:zlib';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { PaymentEngine, Storage } from '@paybox/core';
import { PayboxError, minorUnitExponent, type Clock, type IdFactory, type Subaccount, type Transfer } from '@paybox/shared';
import { derivedUuid, numericId, resolveNumeric } from './ids.js';
import { settlementLock, withLock } from './locks.js';
import { toMajor, toMinor } from './money.js';
import { serializeProfile, serializeTransfer } from './serializers.js';

/**
 * The Wise Platform API's 2026Q4 additions, beyond the delivery-update
 * simulation (routes.ts). Shapes from the 2026Q4 bundle
 * (`docs.wise.com/_bundle/api-reference/@latest/index.json`), behaviour from
 * the changelog (1 Oct 2026) and the guides it links, all read 2026-12-04:
 *
 * - account details by id, `getAccountDetails`
 * - business lookup, `lookupBusinessRegistry`
 * - case file upload and list, `caseFileUpload` / `caseFileList`
 * - GPI tracking, `LookupGpiTracking`
 * - settlement allocations (BYO-PSP), with HMAC request signing, the funds
 *   simulation and the `settlement#funds-received` and
 *   `allocations#state-changed` webhooks
 * - SAML single sign-on: metadata, SP-initiated start, and the ACS
 *
 * None has a per-resource `/v1` form, so all are served under Wise's dated
 * global version base, `2026Q4` and later, as the delivery-update simulation
 * is.
 */

const PROVIDER = 'wise' as const;

/** A stand-in for the partner application's client key in BYO-PSP webhooks. */
export const WISE_CLIENT_KEY = 'paybox-local-client';

/** The two canonical events the BYO-PSP flow records (webhook.ts formats them). */
export const SETTLEMENT_FUNDS_EVENT = 'settlement.funds_received';
export const ALLOCATION_STATE_EVENT = 'allocation.state_changed';

export interface Q4Deps {
  engine: PaymentEngine;
  storage: Storage;
  clock: Clock;
  ids: IdFactory;
  baseUrl: string;
  basePath: string;
  hmacSecret: string;
  authenticate: (request: FastifyRequest) => void;
  profiles: () => Promise<Subaccount[]>;
  transfers: () => Promise<Transfer[]>;
  /** paybox's own log (stdout by default, `/api/logs`, the dashboard). Fastify's logger is off. */
  warn?: (event: string, meta?: Record<string, unknown>) => void;
}

const sha256 = (value: Buffer | string) => createHash('sha256').update(value).digest('hex');

/** `2026Q4` and later. Anything else is not a version this route exists in. */
function inVersion(request: FastifyRequest<{ Params: { apiVersion: string } }>): boolean {
  const version = request.params.apiVersion;
  return /^\d{4}Q[1-4]$/.test(version) && version >= '2026Q4';
}

/* ------------------------------- IBAN helpers ------------------------------- */

/** ISO 13616 check digits: the remainder of the rearranged number, mod 97. */
function ibanCheck(country: string, bban: string): string {
  const rearranged = `${bban}${country}00`.replace(/[A-Z]/g, (char) => String(char.charCodeAt(0) - 55));
  let remainder = 0;
  for (const digit of rearranged) remainder = (remainder * 10 + Number(digit)) % 97;
  return String(98 - remainder).padStart(2, '0');
}

function digitsFrom(seed: string, length: number): string {
  let out = '';
  let hex = sha256(seed);
  while (out.length < length) {
    out += BigInt(`0x${hex.slice(0, 15)}`).toString().slice(1);
    hex = sha256(hex);
  }
  return out.slice(0, length);
}

/* ---------------------------- business registry ---------------------------- */

/**
 * The register paybox answers from: the two businesses Wise's own examples
 * use, as published. A real lookup reaches Companies House; paybox reaches
 * nothing, so any other number is `404`.
 */
const REGISTRY: Record<string, Record<string, unknown>> = {
  '13211214': {
    business: {
      businessName: 'Wise Limited',
      registrationNumber: '13211214',
      companyType: 'LIMITED',
      companyFullDescription: 'Activities of financial services holding companies',
      incorporationDate: '2021-02-18',
      address: {
        addressFirstLine: '1st Floor Worship Square 65 Clifton Street',
        city: 'London',
        postCode: 'EC2A 4JE',
        countryCode: 'GBR',
      },
      industryCategories: ['HOLDING_COMPANIES'],
    },
    directors: {
      totalCountIncludingCompanies: 2,
      individuals: [
        { firstName: 'Kristo', lastName: 'KAARMANN', dateOfBirthMonth: 8, dateOfBirthYear: 1980, countryOfResidence: 'GBR' },
        {
          firstName: 'Emmanuel Francois Jean-Claude Laurent',
          lastName: 'THOMASSIN',
          dateOfBirthMonth: 3,
          dateOfBirthYear: 1969,
          countryOfResidence: 'GBR',
        },
      ],
    },
    ubos: { totalCountIncludingCompanies: 1, individuals: [] },
  },
  SC654321: {
    business: {
      businessName: 'Kestrel Lane Consulting Ltd',
      registrationNumber: 'SC654321',
      address: { addressFirstLine: '3 Placeholder Street', city: 'Glasgow', postCode: 'G1 1XX', countryCode: 'GBR' },
    },
    directors: {
      totalCountIncludingCompanies: 1,
      individuals: [
        { firstName: 'RILEY', lastName: 'BROOKS', dateOfBirthMonth: 7, dateOfBirthYear: 1990, countryOfResidence: 'GBR' },
      ],
    },
    // "an omitted list means they couldn't be looked up".
    ubos: {},
  },
};

/* -------------------------------- allocations -------------------------------- */

type AllocationState =
  | 'NEW'
  | 'MATCHING_FUNDS'
  | 'MATCHED'
  | 'MISMATCHED'
  | 'PARTIALLY_COMPLETED'
  | 'COMPLETED'
  | 'CANCELLED';

interface StoredIntent {
  id: string;
  transactionId: string;
  profileId: string;
  recipientType: 'SELLER' | 'PARTNER_FEE';
  sourceAmount: number;
  sourceCurrency: string;
  targetAmount: number;
  targetCurrency: string;
  allocationType: 'CREDIT' | 'DEBIT';
  paymentReference: string;
  reason: string;
  state: 'NEW' | 'PARTIALLY_LEDGERED' | 'LEDGERED' | 'PARTIALLY_SETTLED' | 'SETTLED' | 'CANCELLED';
  createdAt: string;
  updatedAt: string;
}

interface StoredAllocation {
  id: string;
  paymentReference: string;
  expectedTotalAmount: number;
  currency: string;
  state: AllocationState;
  intents: StoredIntent[];
  createdAt: string;
  updatedAt: string;
}

/** The SAR file's columns (guides/product/send-money/funding/bring-your-own-psp). */
const SAR_COLUMNS = [
  'transactionId',
  'profileId',
  'recipientType',
  'sourceCurrency',
  'sourceAmount',
  'targetCurrency',
  'targetAmount',
  'allocationType',
  'paymentReference',
  'reason',
  'createdAt',
] as const;

/** Each named part's exact bytes, from a raw multipart/form-data body. */
function splitMultipart(raw: Buffer, boundary: string): Map<string, Buffer> {
  const parts = new Map<string, Buffer>();
  const delimiter = Buffer.from(`--${boundary}`);
  let start = raw.indexOf(delimiter);
  while (start !== -1) {
    const next = raw.indexOf(delimiter, start + delimiter.length);
    if (next === -1) break;
    // Between "--boundary\r\n" and the "\r\n" before the next delimiter.
    const part = raw.subarray(start + delimiter.length + 2, next - 2);
    const split = part.indexOf('\r\n\r\n');
    if (split !== -1) {
      const headers = part.subarray(0, split).toString('utf8');
      const name = /name="([^"]+)"/i.exec(headers)?.[1];
      if (name && !parts.has(name)) parts.set(name, part.subarray(split + 4));
    }
    start = next;
  }
  return parts;
}

function parseCsvLine(line: string): string[] {
  const cells: string[] = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < line.length; i += 1) {
    const char = line[i] as string;
    if (quoted) {
      if (char === '"' && line[i + 1] === '"') {
        cell += '"';
        i += 1;
      } else if (char === '"') quoted = false;
      else cell += char;
    } else if (char === '"') quoted = true;
    else if (char === ',') {
      cells.push(cell);
      cell = '';
    } else cell += char;
  }
  cells.push(cell);
  return cells.map((value) => value.trim());
}

export function registerQ4Routes(fastify: FastifyInstance, deps: Q4Deps): void {
  const { engine, storage, clock, ids } = deps;
  const origin = `${deps.baseUrl}${deps.basePath}`;

  const getJson = async <T>(key: string): Promise<T | null> => {
    const raw = await storage.providerState.get(PROVIDER, key);
    return raw ? (JSON.parse(raw) as T) : null;
  };
  const putJson = (key: string, value: unknown) =>
    storage.providerState.put(PROVIDER, key, JSON.stringify(value), clock.nowISO());

  const notFound = (message: string) => new PayboxError('not_found', message);
  const invalid = (message: string, field?: string) =>
    new PayboxError('validation_failed', message, { details: { wiseCode: 'NOT_VALID', ...(field ? { field } : {}) } });

  /* ------------------------------ account details ------------------------------ */

  const ACCOUNT_DETAIL_CURRENCIES = { GBP: 'GB', USD: 'US', EUR: 'BE' } as const;

  /** Every profile's receiving details, one per supported currency. */
  async function accountDetails(): Promise<Array<Record<string, unknown>>> {
    const rows: Array<Record<string, unknown>> = [];
    for (const profile of await deps.profiles()) {
      const serialized = serializeProfile(profile) as Record<string, unknown>;
      const holder =
        typeof serialized.name === 'string'
          ? serialized.name
          : [serialized.firstName, serialized.lastName].filter(Boolean).join(' ');
      for (const [currency, country] of Object.entries(ACCOUNT_DETAIL_CURRENCIES)) {
        const seed = `account-details:${profile.id}:${currency}`;
        rows.push({
          id: numericId(seed),
          profileId: numericId(profile.id),
          state: 'ACTIVE',
          accountHolderName: holder,
          country,
          accountIdentification: identification(country, seed),
        });
      }
    }
    return rows;
  }

  /**
   * Synthetic but well-formed: the IBAN check digits are real ISO 13616 ones,
   * so a client that validates an IBAN accepts these. The institution
   * details are those of Wise's own examples.
   */
  function identification(country: 'GB' | 'US' | 'BE', seed: string): Record<string, unknown> {
    if (country === 'GB') {
      const sortCode = '230801';
      const accountNumber = digitsFrom(seed, 8);
      const bban = `TRWI${sortCode}${accountNumber}`;
      return {
        gbAccountIdentification: {
          bic: 'TRWIGB2L',
          iban: `GB${ibanCheck('GB', bban)}${bban}`,
          sortCode,
          accountNumber,
          institutionName: 'Wise Payments Ltd',
          institutionAddress: {
            streetName: 'Worship Street',
            buildingNumber: '56',
            townName: 'London',
            postCode: 'EC2A 2BE',
            country: 'GB',
            addressLines: [],
          },
        },
      };
    }
    if (country === 'US') {
      return {
        usAccountIdentification: {
          bic: 'TRWIUS35XXX',
          routingNumber: '101019628',
          accountNumber: digitsFrom(seed, 10),
          institutionName: 'Wise',
          institutionAddress: {
            streetName: 'West 26th Street',
            buildingNumber: '30',
            townName: 'New York',
            postCode: '10010',
            countrySubDivision: 'NY',
            country: 'US',
            addressLines: [],
          },
        },
      };
    }
    // Belgian BBAN: bank code, account, and a mod-97 national check.
    const body = `967${digitsFrom(seed, 7)}`;
    const national = String(Number(BigInt(body) % 97n) || 97).padStart(2, '0');
    const bban = `${body}${national}`;
    return {
      beAccountIdentification: {
        bic: 'TRWIBEB1',
        iban: `BE${ibanCheck('BE', bban)}${bban}`,
        institutionName: 'Wise',
        institutionAddress: {
          streetName: 'Avenue Louise',
          buildingNumber: '54',
          townName: 'Brussels',
          postCode: '1050',
          country: 'BE',
          addressLines: [],
        },
      },
    };
  }

  fastify.get<{ Params: { apiVersion: string; id: string } }>(
    '/:apiVersion/balances/account-details/:id',
    async (request, reply) => {
      if (!inVersion(request)) return reply.callNotFound();
      deps.authenticate(request);
      const found = (await accountDetails()).find((row) => String(row.id) === request.params.id);
      if (!found) throw notFound(`No account details "${request.params.id}".`);
      return reply.send(found);
    },
  );

  /**
   * Emulator-only: list the account details paybox holds. Wise has no list in
   * 2026Q4 (the 2026Q3 list was removed); its ids reach a partner through
   * onboarding, which paybox does not have.
   */
  fastify.get<{ Querystring: { profileId?: string } }>('/paybox/account-details', async (request, reply) => {
    deps.authenticate(request);
    const rows = await accountDetails();
    const wanted = request.query.profileId;
    return reply.send(wanted ? rows.filter((row) => String(row.profileId) === wanted) : rows);
  });

  /* ------------------------------ business lookup ------------------------------ */

  fastify.get<{ Params: { apiVersion: string }; Querystring: { country?: string; registrationNumber?: string } }>(
    '/:apiVersion/business-registry/lookup',
    async (request, reply) => {
      if (!inVersion(request)) return reply.callNotFound();
      deps.authenticate(request);
      const country = (request.query.country ?? '').toUpperCase();
      const number = (request.query.registrationNumber ?? '').trim();
      if (!/^[A-Z]{2}$/.test(country)) throw invalid('country must be an ISO 3166-1 alpha-2 code.', 'country');
      if (!number) throw invalid('registrationNumber must not be blank.', 'registrationNumber');
      // "Business lookup is currently only available for businesses registered
      // in the United Kingdom (GB)." Anything else is 422.
      if (country !== 'GB') {
        return reply.status(422).send({
          errors: [{ code: 'NOT_AVAILABLE', message: 'Business lookup is not available for the country.' }],
        });
      }
      const found = REGISTRY[number];
      if (!found) throw notFound(`No business with registration number "${number}" was found for GB.`);
      return reply.send(found);
    },
  );

  /* --------------------------------- case files --------------------------------- */

  interface StoredCaseFile {
    seq: number;
    profileId: number;
    fileId: string;
    fileName: string;
    createdAt: string;
    purpose: 'GENERAL';
  }

  /** "ISO 8601 datetime without timezone (server timezone is UTC)". */
  const localTime = (iso: string) => iso.replace(/Z$/, '');

  fastify.post<{ Params: { apiVersion: string } }>('/:apiVersion/cases/files', async (request, reply) => {
    if (!inVersion(request)) return reply.callNotFound();
    deps.authenticate(request);
    if (!request.isMultipart()) throw invalid('Send multipart/form-data with file and submissionData.');
    let file: { name: string; type: string; bytes: Buffer } | null = null;
    let submission: { profileId?: unknown; purpose?: unknown } | null = null;
    for await (const part of request.parts()) {
      if (part.type === 'file' && part.fieldname === 'file') {
        file = { name: part.filename, type: part.mimetype, bytes: await part.toBuffer() };
      } else if (part.type === 'file' && part.fieldname === 'submissionData') {
        submission = JSON.parse((await part.toBuffer()).toString('utf8'));
      } else if (part.type === 'field' && part.fieldname === 'submissionData') {
        submission = JSON.parse(String(part.value));
      }
    }
    if (!file) throw invalid('file is required.', 'file');
    if (!['application/pdf', 'image/jpeg', 'image/png'].includes(file.type)) {
      throw invalid('file must be application/pdf, image/jpeg or image/png.', 'file');
    }
    if (!submission) throw invalid('submissionData is required.', 'submissionData');
    if (submission.purpose !== 'GENERAL') throw invalid('purpose must be GENERAL.', 'purpose');
    const profile = resolveNumeric(await deps.profiles(), String(submission.profileId ?? ''));
    if (!profile) throw invalid(`No profile "${String(submission.profileId)}".`, 'profileId');

    const existing = await storage.providerState.listByPrefix(PROVIDER, 'case-file:');
    const stored: StoredCaseFile = {
      seq: existing.length + 1,
      profileId: numericId(profile.id),
      fileId: derivedUuid(`case-file:${ids.token(16)}`, 'case-file'),
      fileName: file.name,
      createdAt: localTime(clock.nowISO()),
      purpose: 'GENERAL',
    };
    await putJson(`case-file:${stored.fileId}`, stored);
    const { seq: _seq, ...body } = stored;
    return reply.status(201).send(body);
  });

  fastify.get<{ Params: { apiVersion: string }; Querystring: { pageNumber?: string; pageSize?: string; profileId?: string } }>(
    '/:apiVersion/cases/files',
    async (request, reply) => {
      if (!inVersion(request)) return reply.callNotFound();
      deps.authenticate(request);
      const pageNumber = Math.max(1, Number(request.query.pageNumber ?? 1) || 1);
      const pageSize = Math.min(100, Math.max(1, Number(request.query.pageSize ?? 100) || 100));
      const all = (await storage.providerState.listByPrefix(PROVIDER, 'case-file:'))
        .map((row) => JSON.parse(row.value) as StoredCaseFile)
        .filter((row) => !request.query.profileId || String(row.profileId) === request.query.profileId)
        .sort((a, b) => b.seq - a.seq);
      return reply.send({
        files: all
          .slice((pageNumber - 1) * pageSize, pageNumber * pageSize)
          .map(({ seq: _seq, ...row }) => row),
        totalFiles: all.length,
      });
    },
  );

  /* -------------------------------- GPI tracking -------------------------------- */

  /**
   * SWIFT gpi tracking for a transfer, by its id or its UETR. paybox's
   * transfers reach no network, so the tracking is derived from the
   * transfer's own status, and the mapping is paybox's:
   * `outgoing_payment_sent` is `ACCC`, a transfer in flight is `ACSP`
   * (`G000`), and a bounced or refunded one is `RJCT`. A transfer not yet
   * sent has no tracking: `transactions` is empty.
   */
  fastify.post<{ Params: { apiVersion: string }; Body: { identifierType?: string; identifier?: string } }>(
    '/:apiVersion/gpi-tracking',
    async (request, reply) => {
      if (!inVersion(request)) return reply.callNotFound();
      deps.authenticate(request);
      const body = request.body ?? {};
      const type = body.identifierType;
      const identifier = String(body.identifier ?? '');
      if (type !== 'UETR' && type !== 'TRANSFER_ID') throw invalid('identifierType must be UETR or TRANSFER_ID.', 'identifierType');
      if (type === 'UETR' && !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(identifier)) {
        throw invalid('identifier must be a UUID when identifierType is UETR.', 'identifier');
      }
      const transfers = await deps.transfers();
      const transfer =
        type === 'TRANSFER_ID'
          ? resolveNumeric(transfers, identifier)
          : transfers.find((row) => derivedUuid(row.id, 'uetr') === identifier);
      if (!transfer) throw notFound('No transfer found for that identifier.');

      const status = String(serializeTransfer(transfer).status);
      const uetr = derivedUuid(transfer.id, 'uetr');
      const at = transfer.updatedAt;
      const amount = { amount: toMajor(transfer.amount, transfer.currency), currency: transfer.currency };
      const tracked =
        status === 'outgoing_payment_sent'
          ? { status: 'ACCC', confirmedAt: at, confirmedAmount: amount, completedAt: at }
          : status === 'processing' || status === 'funds_converted'
            ? { status: 'ACSP', statusReason: { code: 'G000' }, statusTime: at }
            : status === 'bounced_back' || status === 'funds_refunded'
              ? { status: 'RJCT', statusTime: at, rejectionReason: 'AC04', returnReason: 'AC04', completedAt: at }
              : null;
      if (!tracked) return reply.send({ transactions: [] });
      return reply.send({
        transactions: [
          {
            uetr,
            ...tracked,
            initiatedAt: transfer.createdAt,
            lastUpdatedAt: at,
            events: [{ ...tracked, eventType: 'CREDIT_TRANSFER_STATUS', eventTarget: 'CREDIT_TRANSFER', eventCreationTime: at, amountInconsistency: false }],
          },
        ],
      });
    },
  );

  /* ---------------------------- settlement allocations ---------------------------- */

  /**
   * HMAC request signing (guides/developer/auth-and-security/hmac): the
   * canonical string `{timestamp}.{sha256(json part)}.{sha256(file part)}`,
   * HMAC-SHA256 under the shared secret, lowercase hex, with a 300-second
   * symmetric tolerance. Each failure answers 400 with the `detail` Wise
   * publishes for it.
   */
  function verifySignature(request: FastifyRequest, command: Buffer, file: Buffer): string | null {
    const signature = request.headers['x-signature'];
    const timestamp = request.headers['x-signature-timestamp'];
    if (typeof signature !== 'string' || !signature.trim()) return 'Missing required X-Signature header';
    if (typeof timestamp !== 'string' || !timestamp.trim()) return 'Missing required X-Signature-Timestamp header';
    if (!/^[0-9]+$/.test(timestamp)) return 'Invalid timestamp format';
    if (Math.abs(Math.floor(clock.now() / 1000) - Number(timestamp)) > 300) return 'Signature timestamp expired';
    if (!/^[0-9a-f]{64}$/.test(signature)) return 'Invalid signature encoding';
    const canonical = `${timestamp}.${sha256(command)}.${sha256(file)}`;
    const expected = createHmac('sha256', deps.hmacSecret).update(canonical, 'utf8').digest('hex');
    return timingSafeEqual(Buffer.from(expected), Buffer.from(signature)) ? null : 'Invalid signature';
  }

  const allocationKey = (id: string) => `allocation:${id}`;
  const fundsKey = (reference: string) => `settlement-funds:${reference}`;

  function intentBody(allocation: StoredAllocation, intent: StoredIntent) {
    return {
      id: intent.id,
      allocationId: allocation.id,
      partnerEntityId: WISE_CLIENT_KEY,
      profileId: intent.profileId,
      recipientType: intent.recipientType,
      sourceAmount: intent.sourceAmount,
      sourceCurrency: intent.sourceCurrency,
      targetAmount: intent.targetAmount,
      targetCurrency: intent.targetCurrency,
      allocationType: intent.allocationType,
      paymentReference: intent.paymentReference,
      reason: intent.reason,
      state: intent.state,
      fundingSource: 'WISE_COLLECTION_ACCOUNT',
      createdAt: intent.createdAt,
      updatedAt: intent.updatedAt,
    };
  }

  function allocationBody(allocation: StoredAllocation) {
    return {
      id: allocation.id,
      expectedTotalAmount: allocation.expectedTotalAmount,
      currency: allocation.currency,
      state: allocation.state,
      paymentReference: allocation.paymentReference,
      createdAt: allocation.createdAt,
      updatedAt: allocation.updatedAt,
    };
  }

  /** Move an allocation and tell `allocations#state-changed` subscribers. */
  async function moveAllocation(
    allocation: StoredAllocation,
    next: AllocationState,
    /** Writes that must commit with the move (opt-in), through its `tx`. */
    alsoApply?: (tx: Storage) => Promise<void>,
  ): Promise<StoredAllocation> {
    const moved: StoredAllocation = { ...allocation, state: next, updatedAt: clock.nowISO() };
    await engine.recordEvent({
      provider: PROVIDER,
      type: ALLOCATION_STATE_EVENT,
      resourceType: 'settlement_allocation',
      resourceId: allocation.id,
      data: {
        notification: derivedUuid(`${allocation.id}:${next}`, 'allocation-notification'),
        occurred_at: moved.updatedAt,
        id: allocation.id,
        paymentReference: allocation.paymentReference,
        previousState: allocation.state,
        newState: next,
        clientKey: WISE_CLIENT_KEY,
      },
      // Written inside the event's own transaction, through its handle: the
      // outer storage would wait on the transaction the engine already holds.
      apply: async (tx) => {
        await alsoApply?.(tx);
        await tx.providerState.put(PROVIDER, allocationKey(moved.id), JSON.stringify(moved), clock.nowISO());
      },
    });
    return moved;
  }

  /**
   * Match an allocation against the funds received under its reference. Equal
   * amounts match and settle every intent; anything else is MISMATCHED and
   * waits. Settling credits paybox's Wise balance with each CREDIT intent's
   * target amount and debits each DEBIT one: paybox holds one Wise balance per
   * currency, not one per profile (docs/wise.md).
   */
  async function evaluate(allocation: StoredAllocation): Promise<StoredAllocation> {
    // Matched and settled, but stopped before COMPLETED (a crash between the
    // two moves): the money has moved, so only the last move is left. A
    // MATCHED row whose intents are not all SETTLED was written by an older
    // paybox that could stop part-way through the money; which part moved
    // cannot be told from here, so it is left as it is, visible, rather than
    // completed unsettled or settled twice.
    if (allocation.state === 'MATCHED') {
      return allocation.intents.every((intent) => intent.state === 'SETTLED')
        ? moveAllocation(allocation, 'COMPLETED')
        : allocation;
    }
    const funds = await getJson<{ amount: number; currency: string }>(fundsKey(allocation.paymentReference));
    let current = allocation;
    if (!funds) {
      return current.state === 'MATCHING_FUNDS' ? current : moveAllocation(current, 'MATCHING_FUNDS');
    }
    if (current.state === 'NEW') current = await moveAllocation(current, 'MATCHING_FUNDS');
    const matches =
      funds.currency === current.currency &&
      toMinor(funds.amount, funds.currency) === toMinor(current.expectedTotalAmount, current.currency);
    if (!matches) return current.state === 'MISMATCHED' ? current : moveAllocation(current, 'MISMATCHED');

    // MATCHED, every intent's money and the intents' SETTLED state commit as
    // one: a crash can no longer leave half a settlement applied. What can
    // still be cut short is the COMPLETED move after it, which the next
    // evaluation finishes (above) without moving any money again.
    const now = clock.nowISO();
    const settled: StoredAllocation = {
      ...current,
      intents: current.intents.map((intent) => ({ ...intent, state: 'SETTLED' as const, updatedAt: now })),
    };
    current = await moveAllocation(settled, 'MATCHED', async (tx) => {
      for (const intent of settled.intents) {
        // A zero row (a fee of 0, or an amount that rounds to nothing) moves
        // no money. It is skipped before conversion: toMinor refuses zero, and
        // refusing here would roll the whole settlement back, every time.
        const amount = Math.round(intent.targetAmount * 10 ** minorUnitExponent(intent.targetCurrency));
        if (!(amount > 0)) continue;
        const input = {
          provider: PROVIDER,
          currency: intent.targetCurrency,
          amount,
          reason: `wise.settlement.${intent.allocationType.toLowerCase()}`,
        };
        if (intent.allocationType === 'CREDIT') await engine.creditBalance(input, tx);
        else await engine.debitBalance(input, tx);
      }
    });
    return moveAllocation(current, 'COMPLETED');
  }

  /**
   * "Wise hashes the bytes of each part as they arrive on the wire." The
   * multipart parser JSON-parses an `application/json` field and drops its
   * text, so this route keeps the raw body (preParsing) and reads both parts
   * from those bytes.
   */
  const rawBodies = new WeakMap<FastifyRequest, Buffer>();
  fastify.post<{ Params: { apiVersion: string } }>(
    '/:apiVersion/settlement/allocations',
    {
      preParsing: async (request, _reply, payload) => {
        const chunks: Buffer[] = [];
        for await (const chunk of payload) chunks.push(Buffer.from(chunk as Buffer));
        const raw = Buffer.concat(chunks);
        rawBodies.set(request, raw);
        return Readable.from([raw]);
      },
    },
    async (request, reply) => {
    if (!inVersion(request)) return reply.callNotFound();
    deps.authenticate(request);
    const boundary = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(String(request.headers['content-type'] ?? ''));
    const raw = rawBodies.get(request);
    if (!boundary || !raw) throw invalid('Send multipart/form-data with command and file.');
    const parts = splitMultipart(raw, (boundary[1] ?? boundary[2] ?? '').trim());
    const command = parts.get('command') ?? null;
    const file = parts.get('file') ?? null;
    if (!command || !file) throw invalid('command and file are both required.');
    const signatureProblem = verifySignature(request, command, file);
    if (signatureProblem) return reply.status(400).send({ detail: signatureProblem });

    let parsed: { paymentReference?: unknown; expectedTotalAmount?: unknown; currency?: unknown };
    try {
      parsed = JSON.parse(command.toString('utf8'));
    } catch {
      throw invalid('command is not valid JSON.', 'command');
    }
    const reference = typeof parsed.paymentReference === 'string' ? parsed.paymentReference : '';
    const expected = Number(parsed.expectedTotalAmount);
    const currency = typeof parsed.currency === 'string' ? parsed.currency.toUpperCase() : '';
    if (!reference) throw invalid('paymentReference is required.', 'paymentReference');
    if (!Number.isFinite(expected) || expected <= 0) throw invalid('expectedTotalAmount must be positive.', 'expectedTotalAmount');
    if (!/^[A-Z]{3}$/.test(currency)) throw invalid('currency must be an ISO 4217 code.', 'currency');
    // Refused before anything is stored: an amount that rounds to no minor
    // unit could never be matched, and the allocation would be stuck.
    if (!(Math.round(expected * 10 ** minorUnitExponent(currency)) > 0)) {
      throw invalid('expectedTotalAmount is smaller than the currency allows.', 'expectedTotalAmount');
    }
    // The duplicate check, the write and the first evaluation run under the
    // reference's lock, as funds arriving on it do: otherwise two creates
    // both pass the check, or a create and an arrival both settle one match.
    return withLock(settlementLock(reference), async () => {
      const existing = (await storage.providerState.listByPrefix(PROVIDER, 'allocation:')).some(
        (row) => (JSON.parse(row.value) as StoredAllocation).paymentReference === reference,
      );
      if (existing) throw invalid(`An allocation for paymentReference "${reference}" already exists.`, 'paymentReference');

      const lines = file.toString('utf8').replace(/^﻿/, '').split(/\r?\n/).filter((line) => line.trim());
      const header = parseCsvLine(lines[0] ?? '');
      const missing = SAR_COLUMNS.filter((column) => !header.includes(column));
      if (missing.length > 0 || lines.length < 2) {
        throw invalid(`The SAR file needs a header with ${SAR_COLUMNS.join(', ')} and at least one row.`, 'file');
      }
      const id = derivedUuid(`allocation:${ids.token(16)}`, 'allocation');
      const now = clock.nowISO();
      const intents: StoredIntent[] = lines.slice(1).map((line, index) => {
        const cells = parseCsvLine(line);
        const value = (column: (typeof SAR_COLUMNS)[number]) => cells[header.indexOf(column)] ?? '';
        const recipientType = value('recipientType');
        const allocationType = value('allocationType');
        if (recipientType !== 'SELLER' && recipientType !== 'PARTNER_FEE') {
          throw invalid(`Row ${index + 1}: recipientType must be SELLER or PARTNER_FEE.`, 'file');
        }
        if (allocationType !== 'CREDIT' && allocationType !== 'DEBIT') {
          throw invalid(`Row ${index + 1}: allocationType must be CREDIT or DEBIT.`, 'file');
        }
        const numbers = [value('sourceAmount'), value('targetAmount')].map(Number);
        if (numbers.some((number) => !Number.isFinite(number) || number < 0)) {
          throw invalid(`Row ${index + 1}: amounts must be non-negative numbers.`, 'file');
        }
        return {
          id: derivedUuid(`${id}:${value('transactionId')}:${index}`, 'payment-intent'),
          transactionId: value('transactionId'),
          profileId: value('profileId'),
          recipientType,
          sourceAmount: numbers[0] as number,
          sourceCurrency: value('sourceCurrency').toUpperCase(),
          targetAmount: numbers[1] as number,
          targetCurrency: value('targetCurrency').toUpperCase(),
          allocationType,
          paymentReference: value('paymentReference'),
          reason: value('reason'),
          state: 'NEW',
          createdAt: now,
          updatedAt: now,
        };
      });
      const allocation: StoredAllocation = {
        id,
        paymentReference: reference,
        expectedTotalAmount: expected,
        currency,
        state: 'NEW',
        intents,
        createdAt: now,
        updatedAt: now,
      };
      await putJson(allocationKey(id), allocation);
      return reply.status(202).send(allocationBody(await evaluate(allocation)));
    });
    },
  );

  async function loadAllocation(id: string): Promise<StoredAllocation> {
    const found = await getJson<StoredAllocation>(allocationKey(id));
    if (!found) throw notFound(`No settlement allocation "${id}".`);
    // A settlement cut short is finished by whoever reads it next, so it
    // never sits half-done for good: MATCHED (settled, not yet COMPLETED),
    // or MATCHING_FUNDS after a settlement that rolled back with its funds
    // already here. Only the GET routes call this, and they hold no lock, so
    // taking the reference's lock is safe.
    const unfinished = (allocation: StoredAllocation) =>
      allocation.state === 'NEW' || allocation.state === 'MATCHED' || allocation.state === 'MATCHING_FUNDS';
    if (!unfinished(found)) return found;
    return withLock(settlementLock(found.paymentReference), async () => {
      const current = await getJson<StoredAllocation>(allocationKey(id));
      if (!current || !unfinished(current)) return current ?? found;
      // A read never fails because finishing the allocation did: the
      // allocation is returned as it is stored, and the next read or funds
      // arrival tries again.
      try {
        return await evaluate(current);
      } catch (error) {
        // Logged, not hidden: the allocation stays as stored and visible, and
        // the operator can see why it did not move.
        // A log sink that fails must not turn the read into an error.
        try {
          deps.warn?.('wise.allocation.finish_failed', {
            allocation: id,
            error: error instanceof Error ? error.message : String(error),
          });
        } catch {
          // The read answers regardless; there is nowhere left to report it.
        }
        return (await getJson<StoredAllocation>(allocationKey(id))) ?? current;
      }
    });
  }

  fastify.get<{
    Params: { apiVersion: string; allocationId: string };
    Querystring: { includePaymentIntents?: string; pageToken?: string; pageSize?: string };
  }>('/:apiVersion/settlement/allocations/:allocationId', async (request, reply) => {
    if (!inVersion(request)) return reply.callNotFound();
    deps.authenticate(request);
    const allocation = await loadAllocation(request.params.allocationId);
    if (request.query.includePaymentIntents !== 'true') return reply.send(allocationBody(allocation));
    const size = Math.min(50, Math.max(1, Number(request.query.pageSize ?? 20) || 20));
    const start = Number(request.query.pageToken ?? 0) || 0;
    const page = allocation.intents.slice(start, start + size);
    return reply.send({
      ...allocationBody(allocation),
      paymentIntents: page.map((intent) => intentBody(allocation, intent)),
      // "Null if no more pages." The token is paybox's: an offset.
      nextPageToken: start + size < allocation.intents.length ? String(start + size) : null,
    });
  });

  fastify.get<{ Params: { apiVersion: string; allocationId: string; paymentIntentId: string } }>(
    '/:apiVersion/settlement/allocations/:allocationId/payment-intents/:paymentIntentId',
    async (request, reply) => {
      if (!inVersion(request)) return reply.callNotFound();
      deps.authenticate(request);
      const allocation = await loadAllocation(request.params.allocationId);
      const intent = allocation.intents.find((row) => row.id === request.params.paymentIntentId);
      if (!intent) throw notFound(`No payment intent "${request.params.paymentIntentId}".`);
      return reply.send(intentBody(allocation, intent));
    },
  );

  /**
   * `SimulateSettlementAllocationsFunds`: funds arrive from the PSP under a
   * `BYOPSP_` reference. Sends `settlement#funds-received`, then matches any
   * allocation already waiting on that reference. `204`.
   */
  fastify.post<{ Params: { apiVersion: string }; Body: { amount?: unknown; currency?: unknown; paymentReference?: unknown } }>(
    '/:apiVersion/simulation/settlement/funds',
    async (request, reply) => {
      if (!inVersion(request)) return reply.callNotFound();
      deps.authenticate(request);
      const body = request.body ?? {};
      const amount = Number(body.amount);
      const currency = typeof body.currency === 'string' ? body.currency.toUpperCase() : '';
      const reference = typeof body.paymentReference === 'string' ? body.paymentReference : '';
      if (!Number.isFinite(amount) || amount <= 0) throw invalid('amount must be positive.', 'amount');
      if (!/^[A-Z]{3}$/.test(currency)) throw invalid('currency must be an ISO 4217 code.', 'currency');
      if (!(Math.round(amount * 10 ** minorUnitExponent(currency)) > 0)) {
        throw invalid('amount is smaller than the currency allows.', 'amount');
      }
      // "Must start with 'BYOPSP_'."
      if (!reference.startsWith('BYOPSP_')) throw invalid("paymentReference must start with 'BYOPSP_'.", 'paymentReference');

      // Two arrivals on one reference must add up, and settle what they match
      // once: the total is read, recorded and evaluated under one lock.
      return withLock(settlementLock(reference), async () => {
        const previous = await getJson<{ amount: number; currency: string }>(fundsKey(reference));
        const total = { amount: (previous?.amount ?? 0) + amount, currency };
        const notification = derivedUuid(`${reference}:${total.amount}`, 'funds-received');
        await engine.recordEvent({
          provider: PROVIDER,
          type: SETTLEMENT_FUNDS_EVENT,
          resourceType: 'settlement_allocation',
          resourceId: notification,
          data: {
            notification,
            occurred_at: clock.nowISO(),
            amount,
            currency,
            clientKey: WISE_CLIENT_KEY,
            paymentReference: reference,
          },
          apply: async (tx) => {
            await tx.providerState.put(PROVIDER, fundsKey(reference), JSON.stringify(total), clock.nowISO());
          },
        });
        for (const row of await storage.providerState.listByPrefix(PROVIDER, 'allocation:')) {
          const allocation = JSON.parse(row.value) as StoredAllocation;
          if (
          allocation.paymentReference === reference &&
          (allocation.state === 'NEW' ||
            allocation.state === 'MATCHING_FUNDS' ||
            allocation.state === 'MISMATCHED' ||
            allocation.state === 'MATCHED')
        ) {
            await evaluate(allocation);
          }
        }
        return reply.status(204).send();
      });
    },
  );

  /* ------------------------------------ SAML ------------------------------------ */

  /**
   * Service-provider metadata. The entity id and the ACS address are paybox's
   * own; there is no signing certificate, because paybox signs no SAML.
   */
  fastify.get<{ Params: { apiVersion: string } }>('/:apiVersion/saml2/metadata', async (request, reply) => {
    if (!inVersion(request)) return reply.callNotFound();
    const xml =
      '<?xml version="1.0" encoding="UTF-8"?>\n' +
      `<md:EntityDescriptor xmlns:md="urn:oasis:names:tc:SAML:2.0:metadata" entityID="${origin}/saml/sp/login">\n` +
      '  <md:SPSSODescriptor protocolSupportEnumeration="urn:oasis:names:tc:SAML:2.0:protocol">\n' +
      `    <md:AssertionConsumerService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST" Location="${origin}/${request.params.apiVersion}/login/saml2/sso" index="1"/>\n` +
      '  </md:SPSSODescriptor>\n' +
      '</md:EntityDescriptor>\n';
    return reply.type('application/samlmetadata+xml').send(xml);
  });

  interface StoredRegistration {
    registrationId: string;
    idpSsoUrl: string;
  }

  /**
   * Emulator-only: name an identity provider. At Wise a registration is set
   * up with the account team; paybox takes its id and the IdP's single
   * sign-on URL.
   */
  fastify.post<{ Body: { registrationId?: unknown; idpSsoUrl?: unknown } }>(
    '/paybox/saml/registrations',
    async (request, reply) => {
      deps.authenticate(request);
      const registrationId = typeof request.body?.registrationId === 'string' ? request.body.registrationId : '';
      const idpSsoUrl = typeof request.body?.idpSsoUrl === 'string' ? request.body.idpSsoUrl : '';
      if (!registrationId || !/^https?:\/\//.test(idpSsoUrl)) {
        throw invalid('registrationId and an http(s) idpSsoUrl are required.');
      }
      await putJson(`saml-registration:${registrationId}`, { registrationId, idpSsoUrl } satisfies StoredRegistration);
      return reply.status(201).send({ registrationId, idpSsoUrl });
    },
  );

  /** SP-initiated: redirect to the IdP with a deflated, base64 AuthnRequest. */
  fastify.get<{ Params: { apiVersion: string; registrationId: string }; Querystring: { RelayState?: string } }>(
    '/:apiVersion/saml2/authenticate/:registrationId',
    async (request, reply: FastifyReply) => {
      if (!inVersion(request)) return reply.callNotFound();
      const registration = await getJson<StoredRegistration>(`saml-registration:${request.params.registrationId}`);
      if (!registration) throw notFound(`No SAML registration "${request.params.registrationId}".`);
      const requestId = `_${sha256(`${registration.registrationId}:${ids.token(16)}`).slice(0, 40)}`;
      const authn =
        `<samlp:AuthnRequest xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" ` +
        `ID="${requestId}" Version="2.0" IssueInstant="${clock.nowISO()}" Destination="${registration.idpSsoUrl}" ` +
        `AssertionConsumerServiceURL="${origin}/${request.params.apiVersion}/login/saml2/sso" ` +
        `ProtocolBinding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST">` +
        `<saml:Issuer>${origin}/saml/sp/login</saml:Issuer></samlp:AuthnRequest>`;
      const target = new URL(registration.idpSsoUrl);
      target.searchParams.set('SAMLRequest', deflateRawSync(Buffer.from(authn, 'utf8')).toString('base64'));
      if (request.query.RelayState) target.searchParams.set('RelayState', request.query.RelayState);
      return reply.redirect(target.toString(), 302);
    },
  );

  /**
   * The Assertion Consumer Service. paybox has no Wise dashboard to sign in
   * to and holds no IdP certificate, so it does **not** verify the
   * response's signature: it reads the status, and redirects. Never use it as
   * proof of anyone's identity.
   */
  fastify.post<{ Params: { apiVersion: string }; Body: { SAMLResponse?: string; RelayState?: string } }>(
    '/:apiVersion/login/saml2/sso',
    async (request, reply) => {
      if (!inVersion(request)) return reply.callNotFound();
      const raw = request.body?.SAMLResponse ?? '';
      const xml = raw ? Buffer.from(raw, 'base64').toString('utf8') : '';
      const success = /<(\w+:)?Response[\s>]/.test(xml) && /StatusCode[^>]*Value="urn:oasis:names:tc:SAML:2\.0:status:Success"/.test(xml);
      const relay = request.body?.RelayState ?? '';
      const target = /^https?:\/\//.test(relay)
        ? relay
        : `${origin}/paybox/saml/signed-in${success ? '' : '?error=saml_response_rejected'}`;
      return reply.redirect(target, 302);
    },
  );

  /** Emulator-only: where a sign-in lands when no RelayState names a page. */
  fastify.get<{ Querystring: { error?: string } }>('/paybox/saml/signed-in', async (request, reply) =>
    reply
      .type('text/html')
      .send(
        request.query.error
          ? '<!doctype html><title>Sign-in failed</title><h1>The SAML response was not a success.</h1><p>paybox reads the status only; it does not verify signatures.</p>'
          : '<!doctype html><title>Signed in</title><h1>Signed in (paybox)</h1><p>Wise would open its dashboard here. paybox has none.</p>',
      ),
  );
}
