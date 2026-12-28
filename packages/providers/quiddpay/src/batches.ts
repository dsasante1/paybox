import { createHash } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { PaymentEngine } from '@paybox/core';
import { PayboxError, type Clock, type IdFactory, type Transfer } from '@paybox/shared';
import { fail } from './errors.js';
import { PAYOUTS_LOCK, withLock } from './locks.js';
import { optionUuid, payoutFee, isKnownBank, normalisePhone } from './rails.js';
import { RECIPIENT_CATEGORIES, batchCancelSchema, batchCreateSchema, batchReplacementSchema, batchSubmitSchema, batchVersionSchema, importCreateSchema, importReviewSchema } from './schemas.js';
import { ENVIRONMENT, describeRecipient } from './serializers.js';
import type {
  QuiddpayState,
  StoredBatch,
  StoredBatchItem,
  StoredImport,
  StoredImportRow,
  StoredRecipient,
  StoredRecipientGroup,
} from './state.js';

/**
 * Quid payout batches and CSV imports.
 *
 * Shapes from Quid's OpenAPI document (`/payout-batches/**`,
 * `/payout-imports/**`) and the behaviour from its payouts guide
 * (docs.quiddpayments.com/payouts/), both read 2026-12-04:
 *
 * - "Save up to 500 items ... A draft can be incomplete." Submission confirms
 *   "the displayed version, expected_quote_hash and max_total_debit_minor",
 *   and "Quotes expire after 5 minutes".
 * - "Send an Idempotency-Key on every mutation."
 * - "Test batches finish as simulated paid payouts." Live approvals need "a
 *   different current merchant administrator"; an API key can never decide,
 *   and paybox is Test only, so no batch ever waits for approval.
 * - Imports: UTF-8 CSV, "5 MiB and 500 rows", "All rows start selected",
 *   a selection change adds a contributor, and "A different person accepts
 *   the displayed preview hash and exact selected row numbers". That
 *   acceptance is a dashboard action with no API, so paybox offers it as an
 *   emulator-only route under `/paybox/`.
 *
 * Quid publishes no names for a batch's or an import's `state`, and its CSV
 * templates are downloads behind a key. The state names and template columns
 * here are therefore paybox's, and docs/quiddpay.md lists them.
 */

const QUOTE_TTL_MS = 5 * 60_000;
const MAX_ITEMS = 500;
const MAX_CSV_BYTES = 5 * 1024 * 1024;

/** paybox's CSV columns. Quid's templates are not public; see docs/quiddpay.md. */
export const IMPORT_TEMPLATES = {
  recipient: [
    'recipient_reference',
    'account_type',
    'account_name',
    'bank_id',
    'account_number',
    'network',
    'phone',
    'category',
    'group',
  ],
  payout: ['client_reference', 'recipient_id', 'recipient_reference', 'amount_minor', 'notes'],
} as const;

export interface BatchDeps {
  engine: PaymentEngine;
  state: QuiddpayState;
  /**
   * Run `fn` in one storage transaction, with a state bound to it. For a
   * change that writes more than one record (an import accepted into a batch
   * or recipients, a batch replaced), so a crash cannot leave half of it.
   */
  inTransaction: <T>(fn: (state: QuiddpayState) => Promise<T>) => Promise<T>;
  clock: Clock;
  ids: IdFactory;
  api: string;
  currency: string;
  authenticate: (request: FastifyRequest) => void;
  loadRecipient: (id: string) => Promise<StoredRecipient>;
  listPayouts: () => Promise<Transfer[]>;
  activeGroups: () => Promise<StoredRecipientGroup[]>;
  issuePayout: (input: {
    recipient: StoredRecipient;
    amountMinor: number;
    clientReference: string;
    notes: string | null;
    metadata?: Record<string, unknown>;
  }) => Promise<Transfer>;
  payoutBody: (transfer: Transfer, recipient: StoredRecipient | null) => Promise<Record<string, unknown>>;
}

/** The person every API-key action is attributed to. */
const API_KEY_PERSON = { id: 0, name: 'API key' } as const;
const API_KEY_CONTRIBUTOR = 'api_key';

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

/** Mask all but the last four characters, as Quid does for account numbers. */
export function mask(value: string): string {
  if (value.length <= 4) return value;
  return `${'*'.repeat(value.length - 4)}${value.slice(-4)}`;
}

/** A CSV cell that a spreadsheet would run as a formula is neutralised. */
function neutralise(cell: string): string {
  return /^[=+\-@\t\r]/.test(cell) ? `'${cell}` : cell;
}

function csvLine(cells: readonly (string | number)[]): string {
  return cells
    .map((cell) => {
      const text = neutralise(String(cell));
      return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
    })
    .join(',');
}

/** RFC 4180: quoted fields, doubled quotes, CRLF or LF. */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i] as string;
    if (quoted) {
      if (char === '"' && text[i + 1] === '"') {
        cell += '"';
        i += 1;
      } else if (char === '"') {
        quoted = false;
      } else {
        cell += char;
      }
    } else if (char === '"') {
      quoted = true;
    } else if (char === ',') {
      row.push(cell);
      cell = '';
    } else if (char === '\n' || char === '\r') {
      if (char === '\r' && text[i + 1] === '\n') i += 1;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else {
      cell += char;
    }
  }
  if (cell.length > 0 || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }
  return rows.filter((cells) => cells.some((value) => value.trim().length > 0));
}

export function registerPayoutBatches(fastify: FastifyInstance, deps: BatchDeps): void {
  const { state, clock, ids, api } = deps;

  /** "Mutations require an Idempotency-Key." The shared hook then replays. */
  function requireIdempotencyKey(request: FastifyRequest): void {
    const key = request.headers['idempotency-key'];
    if (typeof key !== 'string' || key.trim().length === 0) {
      throw fail('validation_failed', 'INVALID_ARGUMENT', 'Idempotency-Key header is required.');
    }
  }

  async function loadBatch(id: string): Promise<StoredBatch> {
    const batch = await state.batches.get(id);
    if (!batch) throw new PayboxError('not_found', `No payout batch found for "${id}".`);
    return batch;
  }

  function assertVersion(batch: StoredBatch, expected: number | undefined): void {
    if (expected !== undefined && expected !== batch.version) {
      throw fail(
        'invalid_state_transition',
        'MANUAL_PAYOUT_CONFLICT',
        `The batch is at version ${batch.version}, not ${expected}. Read it again.`,
      );
    }
  }

  function assertDraft(batch: StoredBatch): void {
    if (batch.state === 'draft' && batch.submitting) {
      throw fail(
        'invalid_state_transition',
        'MANUAL_PAYOUT_CONFLICT',
        'The batch is being submitted and can no longer change. Submit it again to finish, or cancel it.',
      );
    }
    if (batch.state !== 'draft') {
      throw fail(
        'invalid_state_transition',
        'MANUAL_PAYOUT_CONFLICT',
        `The batch is ${batch.state} and can no longer change.`,
      );
    }
  }

  function toItems(
    items: readonly {
      client_reference: string;
      recipient_id?: string | null | undefined;
      amount_minor?: number | undefined;
      currency?: string | undefined;
      notes?: string | undefined;
      replaces_payout_id?: string | undefined;
    }[],
  ): StoredBatchItem[] {
    if (items.length > MAX_ITEMS) {
      throw fail('validation_failed', 'INVALID_ARGUMENT', `A batch holds at most ${MAX_ITEMS} items.`);
    }
    const seen = new Set<string>();
    for (const item of items) {
      // "Each item has a distinct client reference."
      if (seen.has(item.client_reference)) {
        throw fail(
          'validation_failed',
          'INVALID_ARGUMENT',
          `client_reference "${item.client_reference}" appears twice in the batch.`,
        );
      }
      seen.add(item.client_reference);
    }
    return items.map((item) => ({
      clientReference: item.client_reference,
      recipientId: item.recipient_id ?? null,
      amountMinor: item.amount_minor ?? 0,
      currency: item.currency ?? deps.currency,
      notes: item.notes ?? '',
      ...(item.replaces_payout_id ? { replacesPayoutId: item.replaces_payout_id } : {}),
    }));
  }

  async function itemFees(batch: StoredBatch): Promise<number[]> {
    return Promise.all(
      batch.items.map(async (item) => {
        if (!item.recipientId) return 0;
        const recipient = await state.recipients.get(item.recipientId);
        return recipient ? payoutFee(recipient.accountType) : 0;
      }),
    );
  }

  async function totals(batch: StoredBatch) {
    const fees = await itemFees(batch);
    const amount = batch.items.reduce((sum, item) => sum + item.amountMinor, 0);
    const fee = fees.reduce((sum, value) => sum + value, 0);
    return { amount_minor: amount, fee_minor: fee, total_debit_minor: amount + fee };
  }

  /**
   * The terms a submission confirms: the version, each line, each fee and
   * each recipient's version ("Submission freezes server prices and recipient
   * versions"). A changed recipient or price changes the hash.
   */
  async function termsHash(batch: StoredBatch): Promise<string> {
    const fees = await itemFees(batch);
    const lines = await Promise.all(
      batch.items.map(async (item, index) => {
        const recipient = item.recipientId ? await state.recipients.get(item.recipientId) : null;
        return [
          item.clientReference,
          item.recipientId ?? '',
          recipient?.version ?? 0,
          item.amountMinor,
          item.currency,
          fees[index] ?? 0,
        ];
      }),
    );
    return sha256(JSON.stringify({ version: batch.version, lines }));
  }

  async function batchBody(batch: StoredBatch): Promise<Record<string, unknown>> {
    const payouts = await Promise.all(
      batch.payoutIds.map(async (id) => {
        const transfer = (await deps.listPayouts()).find((row) => row.id === id);
        if (!transfer) return null;
        const recipient = await state.recipients.get(String(transfer.metadata.recipient_id ?? ''));
        return {
          ...(await deps.payoutBody(transfer, recipient)),
          batch: batchIdentity(batch),
        };
      }),
    );
    return {
      wallet: { id: batch.walletId, name: batch.walletId ? 'Wallet' : 'Main wallet' },
      id: batch.id,
      client_reference: batch.clientReference,
      name: batch.name,
      // Schedules are not modelled, so no batch is a schedule run.
      schedule: { id: '', name: '' },
      pay_date: null,
      created_by: API_KEY_PERSON,
      created_at: batch.createdAt,
      environment: ENVIRONMENT,
      version: batch.version,
      state: batch.state,
      // Test batches need no approval; an API key could not give one anyway.
      approval_status: 'not_required',
      invalidation_reason: '',
      is_recoverable: false,
      replaced_batch_id: batch.replacedBatchId,
      contributors: [API_KEY_CONTRIBUTOR],
      approval: { required: 0, received: 0, rules_version: 0 },
      release_at: null,
      items: batch.items.map((item) => ({
        client_reference: item.clientReference,
        recipient_id: item.recipientId,
        amount_minor: item.amountMinor,
        currency: item.currency,
        notes: item.notes,
        ...(item.replacesPayoutId ? { replaces_payout_id: item.replacesPayoutId } : {}),
      })),
      payouts: payouts.filter((payout) => payout !== null),
      totals: await totals(batch),
      decisions: [],
      replayed: false,
    };
  }

  function batchIdentity(batch: StoredBatch) {
    return {
      id: batch.id,
      client_reference: batch.clientReference,
      version: batch.version,
      state: batch.state,
    };
  }

  async function assertNewBatchReference(clientReference: string, st: QuiddpayState = state): Promise<void> {
    if ((await st.batches.all()).some((batch) => batch.clientReference === clientReference)) {
      throw fail(
        'duplicate_reference',
        'REFERENCE_CONFLICT',
        `A payout batch with client_reference "${clientReference}" already exists.`,
      );
    }
  }

  async function newBatch(
    input: {
      clientReference: string;
      name: string;
      walletId: string | null;
      items: StoredBatchItem[];
      replacedBatchId: string | null;
    },
    st: QuiddpayState = state,
  ): Promise<StoredBatch> {
    await assertNewBatchReference(input.clientReference, st);
    const batch: StoredBatch = {
      id: optionUuid(`batch:${ids.token(16)}`),
      clientReference: input.clientReference,
      name: input.name,
      walletId: input.walletId,
      version: 1,
      state: 'draft',
      items: input.items,
      payoutIds: [],
      replacedBatchId: input.replacedBatchId,
      cancelReason: '',
      quote: null,
      createdAt: clock.nowISO(),
    };
    await st.batches.put(batch);
    return batch;
  }

  /**
   * The draft batch an accepted payout import becomes is named after the
   * import: `import-<client_reference>` while that fits Quid's 80 characters.
   * A longer reference is shortened with a hash of the whole of it, so two
   * references that differ only near the end cannot collapse into one name;
   * and if a batch someone created already holds the name, the import's own
   * id is used, which nothing else can hold. Either way the accept succeeds.
   */
  async function importBatchReference(found: StoredImport, st: QuiddpayState): Promise<string> {
    const plain = `import-${found.clientReference}`;
    const name =
      plain.length <= 80
        ? plain
        : `${plain.slice(0, 71)}-${createHash('sha256').update(found.clientReference).digest('hex').slice(0, 8)}`;
    const taken = new Set((await st.batches.all()).map((batch) => batch.clientReference));
    if (!taken.has(name)) return name;
    // The import id is unique, but public: a batch could be named after it on
    // purpose. Then a counter, until a name is free.
    const fallback = `import-${found.id}`;
    let candidate = fallback;
    for (let n = 2; taken.has(candidate); n += 1) candidate = `${fallback}-${n}`;
    return candidate;
  }

  /* ------------------------------- batches ------------------------------- */

  fastify.get(`${api}/payout-batches`, async (request, reply) => {
    deps.authenticate(request);
    const batches = (await state.batches.all()).sort(
      (a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id),
    );
    return reply.send({
      results: await Promise.all(batches.map(batchBody)),
      next_cursor: null,
    });
  });

  fastify.post(`${api}/payout-batches`, async (request, reply) => withLock(PAYOUTS_LOCK, async () => {
    deps.authenticate(request);
    requireIdempotencyKey(request);
    const body = batchCreateSchema.parse(request.body ?? {});
    // Under the lock: newBatch's reference check and write span awaits.
    const batch = await newBatch({
      clientReference: body.client_reference,
      name: (body.name ?? '').trim(),
      walletId: body.wallet_id ?? null,
      items: toItems(body.items),
      replacedBatchId: null,
    });
    return reply.status(201).send(await batchBody(batch));
  }));

  fastify.get<{ Params: { batchId: string } }>(
    `${api}/payout-batches/:batchId`,
    async (request, reply) => {
      deps.authenticate(request);
      return reply.send(await batchBody(await loadBatch(request.params.batchId)));
    },
  );

  /** A new version of a draft. "Confirm with the displayed version." */
  fastify.post<{ Params: { batchId: string } }>(
    `${api}/payout-batches/:batchId/versions`,
    async (request, reply) => withLock(PAYOUTS_LOCK, async () => {
      deps.authenticate(request);
      requireIdempotencyKey(request);
      const body = batchVersionSchema.parse(request.body ?? {});
      const batch = await loadBatch(request.params.batchId);
      assertDraft(batch);
      assertVersion(batch, body.expected_version);
      const next: StoredBatch = {
        ...batch,
        version: batch.version + 1,
        items: toItems(body.items),
        walletId: body.wallet_id !== undefined ? body.wallet_id : batch.walletId,
        quote: null,
      };
      await state.batches.put(next);
      return reply.send(await batchBody(next));
    }),
  );

  /** "Read GET .../quote to see the server fee and total debit." */
  fastify.get<{ Params: { batchId: string } }>(
    `${api}/payout-batches/:batchId/quote`,
    async (request, reply) => withLock(PAYOUTS_LOCK, async () => {
      deps.authenticate(request);
      const batch = await loadBatch(request.params.batchId);
      const quote = {
        version: batch.version,
        hash: await termsHash(batch),
        expiresAt: new Date(clock.now() + QUOTE_TTL_MS).toISOString(),
      };
      await state.batches.put({ ...batch, quote });
      return reply.send({
        version: quote.version,
        terms_hash: quote.hash,
        totals: await totals(batch),
        expires_at: quote.expiresAt,
      });
    }),
  );

  /**
   * Submit. Everything is checked before any payout exists, so a batch is
   * paid whole or not at all: completeness, the version, the quote it
   * confirms, the debit cap and the balance.
   */
  fastify.post<{ Params: { batchId: string } }>(
    `${api}/payout-batches/:batchId/submit`,
    async (request, reply) => withLock(PAYOUTS_LOCK, async () => {
      deps.authenticate(request);
      requireIdempotencyKey(request);
      const body = batchSubmitSchema.parse(request.body ?? {});
      const batch = await loadBatch(request.params.batchId);
      // A submission cut short (a crash part-way through its payouts) is
      // finished by submitting again: the checks already passed and some
      // money has moved, so only the payouts not yet made are made.
      const resuming = batch.state === 'draft' && batch.submitting === true;
      if (!resuming) assertDraft(batch);
      assertVersion(batch, body.expected_version);
      // This batch's own payouts, by reference: on a resumed submission they
      // are not a reference conflict, they are the work already done.
      const ours = new Map(
        (await deps.listPayouts())
          .filter((row) => row.metadata.batch_id === batch.id)
          .map((row) => [String(row.metadata.client_reference), row] as const),
      );

      if (batch.items.length === 0) {
        throw fail('validation_failed', 'INVALID_ARGUMENT', 'An empty batch cannot be submitted.');
      }
      const used = new Set(
        (await deps.listPayouts())
          .filter((row) => row.metadata.batch_id !== batch.id)
          .map((row) => row.metadata.client_reference),
      );
      const recipients: StoredRecipient[] = [];
      for (const item of batch.items) {
        if (!item.recipientId || item.amountMinor <= 0) {
          throw fail(
            'validation_failed',
            'INVALID_ARGUMENT',
            `Item "${item.clientReference}" needs a saved recipient and a positive amount.`,
          );
        }
        if (used.has(item.clientReference)) {
          throw fail(
            'duplicate_reference',
            'REFERENCE_CONFLICT',
            `client_reference "${item.clientReference}" was already used for a payout.`,
          );
        }
        const recipient = await deps.loadRecipient(item.recipientId);
        // Already paid by this batch: whatever happened to the recipient since
        // does not undo that payout.
        if (recipient.status === 'inactive' && !ours.has(item.clientReference)) {
          throw fail(
            'invalid_state_transition',
            'RECIPIENT_UNAVAILABLE',
            `Recipient ${recipient.id} is archived and cannot be paid.`,
          );
        }
        recipients.push(recipient);
      }

      const currentHash = await termsHash(batch);
      if (!resuming && body.expected_quote_hash !== undefined) {
        if (!batch.quote || batch.quote.hash !== body.expected_quote_hash || body.expected_quote_hash !== currentHash) {
          throw fail(
            'validation_failed',
            'FEE_QUOTE_INVALID',
            'The quote no longer matches the batch. Review a fresh quote.',
          );
        }
        if (batch.quote.expiresAt <= clock.nowISO()) {
          throw fail('invalid_state_transition', 'QUOTE_EXPIRED', 'The quote has expired. Review a fresh quote.');
        }
      }
      const sums = await totals(batch);
      if (!resuming && body.max_total_debit_minor !== undefined && sums.total_debit_minor > body.max_total_debit_minor) {
        throw fail(
          'validation_failed',
          'FEE_LIMIT_EXCEEDED',
          `The total debit of ${sums.total_debit_minor} exceeds max_total_debit_minor of ${body.max_total_debit_minor}.`,
        );
      }
      const available = await deps.engine.getBalance('quiddpay', deps.currency);
      if (!resuming && sums.total_debit_minor > available) {
        throw fail(
          'insufficient_funds',
          'INSUFFICIENT_FUNDS',
          `The batch needs ${sums.total_debit_minor} and ${available} is available.`,
        );
      }

      // Marked before the first payout, so a crash part-way leaves a batch
      // that can be finished and cannot be edited, cancelled or replaced
      // (a replacement could pay the same recipients again).
      if (!resuming) await state.batches.put({ ...batch, submitting: true });
      const payoutIds: string[] = [];
      for (const [index, item] of batch.items.entries()) {
        const already = ours.get(item.clientReference);
        if (already) {
          // Made before the cut; a payout left `pending` between its two
          // commits is paid now, as a Test payout always is.
          const settled =
            already.status === 'pending' ? await deps.engine.transitionTransfer(already.id, 'successful') : already;
          payoutIds.push(settled.id);
          continue;
        }
        const paid = await deps.issuePayout({
          recipient: recipients[index] as StoredRecipient,
          amountMinor: item.amountMinor,
          clientReference: item.clientReference,
          notes: item.notes || null,
          metadata: {
            batch_id: batch.id,
            ...(item.replacesPayoutId ? { replaces_payout_id: item.replacesPayoutId } : {}),
          },
        });
        payoutIds.push(paid.id);
      }
      // "Test batches finish as simulated paid payouts."
      const { submitting: _submitting, ...rest } = batch;
      const done: StoredBatch = { ...rest, state: 'completed', payoutIds };
      await state.batches.put(done);
      return reply.send(await batchBody(done));
    }),
  );

  fastify.post<{ Params: { batchId: string } }>(
    `${api}/payout-batches/:batchId/cancel`,
    async (request, reply) => withLock(PAYOUTS_LOCK, async () => {
      deps.authenticate(request);
      requireIdempotencyKey(request);
      const body = batchCancelSchema.parse(request.body ?? {});
      const batch = await loadBatch(request.params.batchId);
      if (batch.state === 'cancelled') return reply.send(await batchBody(batch));
      assertVersion(batch, body.expected_version);
      if (batch.state === 'draft' && batch.submitting) {
        // A submission cut short whose remaining items can no longer be paid
        // (a reference since used elsewhere, a recipient archived) would
        // otherwise be stuck for good. Cancelling closes it: what was already
        // paid stays paid and stays listed on the batch (a payout left pending
        // between its two commits is paid, as a Test payout always is), and
        // the rest is not paid.
        const made = new Map(
          (await deps.listPayouts())
            .filter((row) => row.metadata.batch_id === batch.id)
            .map((row) => [String(row.metadata.client_reference), row] as const),
        );
        // In item order, as a completed batch lists them.
        const payoutIds: string[] = [];
        for (const item of batch.items) {
          const row = made.get(item.clientReference);
          if (!row) continue;
          const settled = row.status === 'pending' ? await deps.engine.transitionTransfer(row.id, 'successful') : row;
          payoutIds.push(settled.id);
        }
        const { submitting: _submitting, ...rest } = batch;
        const closed: StoredBatch = { ...rest, state: 'cancelled', cancelReason: body.reason ?? '', payoutIds };
        await state.batches.put(closed);
        return reply.send(await batchBody(closed));
      }
      assertDraft(batch);
      const cancelled: StoredBatch = { ...batch, state: 'cancelled', cancelReason: body.reason ?? '' };
      await state.batches.put(cancelled);
      return reply.send(await batchBody(cancelled));
    }),
  );

  /**
   * Replace a draft with a new batch under a new reference. The old one is
   * kept, marked replaced, and the new one names it in `replaced_batch_id`.
   */
  fastify.post<{ Params: { batchId: string } }>(
    `${api}/payout-batches/:batchId/replacement`,
    async (request, reply) => withLock(PAYOUTS_LOCK, async () => {
      deps.authenticate(request);
      requireIdempotencyKey(request);
      const body = batchReplacementSchema.parse(request.body ?? {});
      const batch = await loadBatch(request.params.batchId);
      assertDraft(batch);
      assertVersion(batch, body.expected_version);
      // The new batch and the old one marked replaced commit together: a
      // crash between them would leave two drafts that could both be paid.
      const replacement = await deps.inTransaction(async (st) => {
        const created = await newBatch(
          {
            clientReference: body.client_reference,
            name: (body.name ?? batch.name).trim(),
            walletId: body.wallet_id !== undefined ? body.wallet_id : batch.walletId,
            items: toItems(body.items),
            replacedBatchId: batch.id,
          },
          st,
        );
        await st.batches.put({ ...batch, state: 'replaced' });
        return created;
      });
      return reply.send(await batchBody(replacement));
    }),
  );

  fastify.get<{ Params: { batchId: string } }>(
    `${api}/payout-batches/:batchId/items`,
    async (request, reply) => {
      deps.authenticate(request);
      const batch = await loadBatch(request.params.batchId);
      const body = await batchBody(batch);
      const payouts = body.payouts as Record<string, unknown>[];
      return reply.send({
        results: payouts.map((payout) => ({
          id: optionUuid(`batch-item:${batch.id}:${String(payout.client_reference)}`),
          client_reference: payout.client_reference,
          payout,
        })),
        next_cursor: null,
      });
    },
  );

  /** "Masked, formula-neutralized CSV." */
  fastify.get<{ Params: { batchId: string } }>(
    `${api}/payout-batches/:batchId/export`,
    async (request, reply) => {
      deps.authenticate(request);
      const batch = await loadBatch(request.params.batchId);
      const fees = await itemFees(batch);
      const lines = [
        csvLine(['client_reference', 'recipient_id', 'account_name', 'account', 'amount_minor', 'fee_minor', 'currency', 'notes']),
      ];
      for (const [index, item] of batch.items.entries()) {
        const recipient = item.recipientId ? await state.recipients.get(item.recipientId) : null;
        const account = recipient
          ? mask(recipient.accountType === 'bank' ? recipient.accountNumber : recipient.phone)
          : '';
        lines.push(
          csvLine([
            item.clientReference,
            item.recipientId ?? '',
            recipient?.accountName ?? '',
            account,
            item.amountMinor,
            fees[index] ?? 0,
            item.currency,
            item.notes,
          ]),
        );
      }
      return reply
        .type('text/csv; charset=utf-8')
        .header('content-disposition', `attachment; filename="${batch.clientReference}.csv"`)
        .send(`${lines.join('\r\n')}\r\n`);
    },
  );

  /**
   * Live batch decisions belong to a merchant administrator, never an API key,
   * and paybox is Test only, so no decision operation ever exists to recover.
   */
  fastify.get<{ Params: { operationId: string } }>(
    `${api}/payout-batches/decision-operations/:operationId`,
    async (request) => {
      deps.authenticate(request);
      throw new PayboxError(
        'not_found',
        `No decision operation found for "${request.params.operationId}". API keys cannot decide batches.`,
      );
    },
  );

  /* ------------------------------- imports ------------------------------- */

  async function loadImport(id: string): Promise<StoredImport> {
    const found = await state.imports.get(id);
    if (!found) throw new PayboxError('not_found', `No payout import found for "${id}".`);
    return found;
  }

  function previewHash(row: StoredImport): string {
    return sha256(
      JSON.stringify({
        checksum: row.checksum,
        selected: row.selectedRows,
        rows: row.rows.map((item) => [item.row, item.status]),
      }),
    );
  }

  function importBody(row: StoredImport, replayed = false): Record<string, unknown> {
    return {
      id: row.id,
      kind: row.kind,
      state: row.state,
      checksum: row.checksum,
      preview_hash: previewHash(row),
      selected_rows: row.selectedRows,
      contributors: row.contributors,
      rows: row.rows.map((item) => ({
        row: item.row,
        client_reference: item.clientReference,
        // "Masked normalized values; empty for invalid rows."
        data:
          item.status === 'valid'
            ? Object.fromEntries(
                Object.entries(item.values).map(([key, value]) => [
                  key,
                  key === 'account_number' || key === 'phone' ? mask(value) : value,
                ]),
              )
            : {},
        errors: item.issues.map((issue) => issue.message),
        status: item.status,
        error: item.issues[0] ?? null,
        issues: item.issues,
        name: item.name,
        account: item.account,
        category: item.category,
        group: item.group,
      })),
      result: row.result,
      replayed,
    };
  }

  async function validateRows(
    kind: 'recipient' | 'payout',
    header: string[],
    body: string[][],
  ): Promise<StoredImportRow[]> {
    const groups = await deps.activeGroups();
    const recipients = await state.recipients.all();
    const used = new Set((await deps.listPayouts()).map((row) => String(row.metadata.client_reference)));
    const seen = new Set<string>();
    return body.map((cells, index) => {
      const values: Record<string, string> = {};
      header.forEach((column, position) => {
        values[column] = (cells[position] ?? '').trim();
      });
      const issues: StoredImportRow['issues'] = [];
      const issue = (code: string, field: string, message: string) =>
        issues.push({ code, field, message });

      let name = '';
      let account = '';
      let clientReference = '';
      if (kind === 'recipient') {
        clientReference = values.recipient_reference ?? '';
        const type = values.account_type || 'bank';
        name = values.account_name ?? '';
        if (!name) issue('INVALID_FIELD', 'account_name', 'account_name is required.');
        if (type === 'bank') {
          if (!isKnownBank(values.bank_id ?? '')) issue('INVALID_FIELD', 'bank_id', `Unknown bank "${values.bank_id ?? ''}".`);
          if (!/^[0-9]{4,34}$/.test(values.account_number ?? '')) {
            issue('INVALID_FIELD', 'account_number', 'Account number must be 4-34 digits.');
          }
          account = mask(values.account_number ?? '');
        } else if (type === 'momo') {
          if (!['mtn', 'telecel', 'at'].includes(values.network ?? '')) {
            issue('INVALID_FIELD', 'network', 'network must be mtn, telecel or at.');
          }
          if (!values.phone) issue('INVALID_FIELD', 'phone', 'phone is required.');
          account = mask(values.phone ?? '');
        } else {
          issue('INVALID_FIELD', 'account_type', 'account_type must be bank or momo.');
        }
        if (values.category && !(RECIPIENT_CATEGORIES as readonly string[]).includes(values.category)) {
          issue('INVALID_FIELD', 'category', `Unknown category "${values.category}".`);
        }
        if (values.group && !groups.some((group) => group.name.toLowerCase() === values.group?.toLowerCase())) {
          issue('GROUP_NOT_FOUND', 'group', `No active group named "${values.group}".`);
        }
      } else {
        clientReference = values.client_reference ?? '';
        if (!/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,79}$/.test(clientReference)) {
          issue('INVALID_FIELD', 'client_reference', 'client_reference is missing or malformed.');
        } else if (used.has(clientReference) || seen.has(clientReference)) {
          issue('DUPLICATE_REFERENCE', 'client_reference', `client_reference "${clientReference}" is already used.`);
        }
        const recipient = recipients.find(
          (candidate) =>
            (values.recipient_id && candidate.id === values.recipient_id) ||
            (!values.recipient_id &&
              values.recipient_reference &&
              candidate.recipientReference === values.recipient_reference),
        );
        if (!recipient) {
          issue('RECIPIENT_NOT_FOUND', values.recipient_id ? 'recipient_id' : 'recipient_reference', 'No saved recipient matches this row.');
        } else if (recipient.status === 'inactive') {
          issue('RECIPIENT_UNAVAILABLE', 'recipient_id', 'This recipient is archived.');
        } else {
          name = recipient.accountName;
          account = mask(recipient.accountType === 'bank' ? recipient.accountNumber : recipient.phone);
          values.recipient_id = recipient.id;
        }
        if (!/^[0-9]+$/.test(values.amount_minor ?? '') || Number(values.amount_minor) <= 0) {
          issue('INVALID_AMOUNT', 'amount_minor', 'amount_minor must be a positive whole number of pesewas.');
        }
      }
      if (clientReference) seen.add(clientReference);
      return {
        row: index + 1,
        clientReference,
        status: issues.length === 0 ? 'valid' : 'invalid',
        issues,
        values,
        name,
        account,
        category: values.category ?? '',
        group: values.group ?? '',
      };
    });
  }

  fastify.get(`${api}/payout-imports`, async (request, reply) => {
    deps.authenticate(request);
    const rows = (await state.imports.all()).sort(
      (a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id),
    );
    return reply.send({ results: rows.map((row) => importBody(row)), next_cursor: null });
  });

  fastify.post(`${api}/payout-imports`, async (request, reply) => withLock(PAYOUTS_LOCK, async () => {
    deps.authenticate(request);
    requireIdempotencyKey(request);
    const body = importCreateSchema.parse(request.body ?? {});
    if (Buffer.byteLength(body.csv, 'utf8') > MAX_CSV_BYTES) {
      throw fail('validation_failed', 'INVALID_ARGUMENT', 'The CSV is larger than 5 MiB.');
    }
    const checksum = sha256(body.csv);

    // "Upload ... with a unique import reference." The same file again under
    // the same reference replays; anything else is a conflict.
    const existing = (await state.imports.all()).find(
      (row) => row.clientReference === body.client_reference,
    );
    if (existing) {
      if (existing.checksum === checksum && existing.kind === body.kind) {
        return reply.send(importBody(existing, true));
      }
      throw fail(
        'duplicate_reference',
        'REFERENCE_CONFLICT',
        `An import with client_reference "${body.client_reference}" already exists.`,
      );
    }

    const parsed = parseCsv(body.csv.replace(/^﻿/, ''));
    const [header, ...rows] = parsed;
    const expected = IMPORT_TEMPLATES[body.kind];
    const columns = (header ?? []).map((cell) => cell.trim());
    const missing = expected.filter((column) => !columns.includes(column));
    if (!header || missing.length > 0) {
      throw fail(
        'validation_failed',
        'INVALID_ARGUMENT',
        `The CSV header must include: ${missing.join(', ') || expected.join(', ')}.`,
      );
    }
    if (rows.length === 0 || rows.length > MAX_ITEMS) {
      throw fail('validation_failed', 'INVALID_ARGUMENT', `An import holds 1 to ${MAX_ITEMS} rows.`);
    }

    const validated = await validateRows(body.kind, columns, rows);
    const created: StoredImport = {
      id: optionUuid(`import:${ids.token(16)}`),
      clientReference: body.client_reference,
      kind: body.kind,
      state: 'previewed',
      checksum,
      rows: validated,
      // "All rows start selected."
      selectedRows: validated.map((row) => row.row),
      contributors: [API_KEY_CONTRIBUTOR],
      result: {},
      createdAt: clock.nowISO(),
    };
    await state.imports.put(created);
    return reply.status(201).send(importBody(created));
  }));

  fastify.get<{ Params: { importId: string } }>(
    `${api}/payout-imports/:importId`,
    async (request, reply) => {
      deps.authenticate(request);
      return reply.send(importBody(await loadImport(request.params.importId)));
    },
  );

  /**
   * "Correct or explicitly exclude invalid rows. A selection change adds
   * that editor as a contributor." The caller confirms the preview it saw.
   */
  fastify.post<{ Params: { importId: string } }>(
    `${api}/payout-imports/:importId/selection`,
    async (request, reply) => withLock(PAYOUTS_LOCK, async () => {
      deps.authenticate(request);
      requireIdempotencyKey(request);
      const body = importReviewSchema.parse(request.body ?? {});
      const found = await loadImport(request.params.importId);
      if (found.state !== 'previewed') {
        throw fail('invalid_state_transition', 'MANUAL_PAYOUT_CONFLICT', 'This import was already accepted.');
      }
      if (body.preview_hash !== previewHash(found)) {
        throw fail(
          'invalid_state_transition',
          'MANUAL_PAYOUT_CONFLICT',
          'The preview changed since it was read. Read the import again.',
        );
      }
      const selected = [...new Set(body.rows)].sort((a, b) => a - b);
      for (const number of selected) {
        const row = found.rows.find((item) => item.row === number);
        if (!row) throw fail('validation_failed', 'INVALID_ARGUMENT', `There is no row ${number}.`);
        if (row.status === 'invalid') {
          throw fail('validation_failed', 'INVALID_ARGUMENT', `Row ${number} is invalid and cannot be selected.`);
        }
      }
      const updated: StoredImport = {
        ...found,
        selectedRows: selected,
        contributors: [...new Set([...found.contributors, API_KEY_CONTRIBUTOR])],
      };
      await state.imports.put(updated);
      return reply.send(importBody(updated));
    }),
  );

  fastify.get<{ Params: { kind: string } }>(
    `${api}/payout-imports/templates/:kind`,
    async (request, reply) => {
      deps.authenticate(request);
      const kind = request.params.kind;
      if (kind !== 'recipient' && kind !== 'payout') {
        throw new PayboxError('not_found', `No CSV template "${kind}". Use recipient or payout.`);
      }
      return reply
        .type('text/csv; charset=utf-8')
        .header('content-disposition', `attachment; filename="quid-${kind}-template.csv"`)
        .send(`${csvLine(IMPORT_TEMPLATES[kind])}\r\n`);
    },
  );

  /**
   * Emulator-only: accept an import, as the second person in Quid's dashboard
   * would. "Recipient acceptance creates unverified recipients. Payout
   * acceptance creates a draft." Body: `{ preview_hash, rows }`, the same
   * confirmation the dashboard asks for. Not Quid surface.
   */
  fastify.post<{ Params: { importId: string } }>(
    '/paybox/payout-imports/:importId/accept',
    async (request, reply) => withLock(PAYOUTS_LOCK, async () => {
      deps.authenticate(request);
      const body = importReviewSchema.parse(request.body ?? {});
      const found = await loadImport(request.params.importId);
      if (found.state !== 'previewed') return reply.send(importBody(found, true));
      const selected = [...new Set(body.rows)].sort((a, b) => a - b);
      if (
        body.preview_hash !== previewHash(found) ||
        JSON.stringify(selected) !== JSON.stringify(found.selectedRows)
      ) {
        throw fail(
          'invalid_state_transition',
          'MANUAL_PAYOUT_CONFLICT',
          'Accept the displayed preview hash and the exact selected rows.',
        );
      }
      const rows = found.rows.filter((row) => found.selectedRows.includes(row.row));
      // Read outside the transaction: it goes through the outer storage.
      const groups = found.kind === 'recipient' ? await deps.activeGroups() : [];
      // Everything the accept creates, and the import marked accepted, commit
      // together: a crash part-way cannot leave recipients created twice on a
      // re-accept, or a batch with its import still `previewed`.
      const accepted = await deps.inTransaction(async (st) => {
        let result: Record<string, unknown>;
        if (found.kind === 'recipient') {
          const created: string[] = [];
          for (const row of rows) {
            const type = (row.values.account_type || 'bank') as 'bank' | 'momo';
            const described = describeRecipient({
              accountType: type,
              ...(type === 'bank' ? { bankId: row.values.bank_id ?? '' } : { network: row.values.network ?? '' }),
            });
            const group = groups.find((item) => item.name.toLowerCase() === row.values.group?.toLowerCase());
            const recipient: StoredRecipient = {
              id: `rcp_${ids.token(24)}`,
              accountType: type,
              accountName: row.values.account_name ?? '',
              accountNumber: type === 'bank' ? (row.values.account_number ?? '') : '',
              bankId: type === 'bank' ? (row.values.bank_id ?? '') : '',
              bankName: described.bankName,
              phone: type === 'momo' ? normalisePhone(row.values.phone ?? '') : '',
              network: type === 'momo' ? (row.values.network ?? '') : '',
              networkName: described.networkName,
              environment: ENVIRONMENT,
              verified: false,
              verificationStatus: 'pending_verification',
              status: 'pending_verification',
              version: 1,
              rejectionReason: '',
              channelId: type === 'momo' ? 'ch_momo_ghs' : 'ch_bank_ghs',
              customerId: '',
              category: row.values.category || 'other',
              groupIds: group ? [group.id] : [],
              ...(row.values.recipient_reference ? { recipientReference: row.values.recipient_reference } : {}),
              createdAt: clock.nowISO(),
            };
            await st.recipients.put(recipient);
            created.push(recipient.id);
          }
          result = { recipient_ids: created };
        } else {
          const batch = await newBatch(
            {
              clientReference: await importBatchReference(found, st),
              name: `Import ${found.clientReference}`.slice(0, 80),
              walletId: null,
              items: rows.map((row) => ({
                clientReference: row.clientReference,
                recipientId: row.values.recipient_id ?? null,
                amountMinor: Number(row.values.amount_minor),
                currency: deps.currency,
                notes: row.values.notes ?? '',
              })),
              replacedBatchId: null,
            },
            st,
          );
          result = { batch_id: batch.id };
        }
        const done: StoredImport = { ...found, state: 'accepted', result };
        await st.imports.put(done);
        return done;
      });
      return reply.send(importBody(accepted));
    }),
  );
}
