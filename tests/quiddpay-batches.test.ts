import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp, buildContext, loadConfig, type PayboxContext } from '@paybox/api';
import { RecordingTransport } from '@paybox/webhooks';

/**
 * Quid Payments payout batches and CSV imports.
 *
 * Shapes from the `/payout-batches/**` and `/payout-imports/**` operations of
 * Quid's OpenAPI document, behaviour from docs.quiddpayments.com/payouts/,
 * both read 2026-12-04.
 */
let app: FastifyInstance;
let context: PayboxContext;

const API = '/quiddpay/api/v1';
let keyCounter = 0;

beforeEach(async () => {
  process.env.PAYBOX_DATABASE = ':memory:';
  process.env.PAYBOX_FREEZE_CLOCK = '1';
  process.env.PAYBOX_START_AT = '2026-06-14T12:00:00.000Z';
  process.env.PAYBOX_SEED = 'quiddpay-batches';
  const { config } = loadConfig();
  context = await buildContext({ config, transport: new RecordingTransport(), logSink: () => {} });
  app = await buildApp(context);
  await app.ready();
});

afterEach(async () => {
  await app.close();
  await context.shutdown();
});

const auth = () => ({
  authorization: `Bearer ${context.quiddpayKeys.apiKey}`,
  'content-type': 'application/json',
});

/** Every batch and import mutation needs its own Idempotency-Key. */
const post = (url: string, body: unknown = {}, key: string | null = `key-${++keyCounter}`) =>
  app.inject({
    method: 'POST',
    url,
    headers: { ...auth(), ...(key ? { 'idempotency-key': key } : {}) },
    payload: body as object,
  });

const get = (url: string) =>
  app.inject({ method: 'GET', url, headers: { authorization: auth().authorization } });

async function recipient(accountNumber = '1234567890'): Promise<string> {
  const response = await post(`${API}/payouts/recipients`, {
    bank_id: 'gcb-bank',
    account_number: accountNumber,
    account_name: 'Kwame Owusu',
  });
  return response.json().id as string;
}

async function draft(items: unknown[], reference = 'BATCH-1') {
  return post(`${API}/payout-batches`, { client_reference: reference, name: 'June', items });
}

describe('payout batches', () => {
  it('saves a draft, quotes it and pays it whole on submit', async () => {
    const first = await recipient();
    const second = await recipient('9876543210');
    const created = await draft([
      { client_reference: 'B1-A', recipient_id: first, amount_minor: 5_000 },
      { client_reference: 'B1-B', recipient_id: second, amount_minor: 7_000 },
    ]);
    expect(created.statusCode).toBe(201);
    const batch = created.json();
    expect(batch).toMatchObject({
      client_reference: 'BATCH-1',
      name: 'June',
      version: 1,
      state: 'draft',
      approval_status: 'not_required',
      payouts: [],
      totals: { amount_minor: 12_000, fee_minor: 500, total_debit_minor: 12_500 },
    });

    const quote = (await get(`${API}/payout-batches/${batch.id}/quote`)).json();
    expect(quote.version).toBe(1);
    expect(quote.terms_hash).toMatch(/^[0-9a-f]{64}$/);
    // "Quotes expire after 5 minutes."
    expect(quote.expires_at).toBe('2026-06-14T12:05:00.000Z');

    const submitted = await post(`${API}/payout-batches/${batch.id}/submit`, {
      expected_version: 1,
      expected_quote_hash: quote.terms_hash,
      max_total_debit_minor: 12_500,
    });
    expect(submitted.statusCode).toBe(200);
    const done = submitted.json();
    expect(done.state).toBe('completed');
    expect(done.payouts).toHaveLength(2);
    // "Test batches finish as simulated paid payouts."
    expect(done.payouts.map((payout: { status: string }) => payout.status)).toEqual(['paid', 'paid']);
    expect(done.payouts[0].batch).toEqual({
      id: batch.id,
      client_reference: 'BATCH-1',
      version: 1,
      state: 'completed',
    });

    // The payouts are ordinary payouts too.
    expect((await get(`${API}/payouts?reference=B1-A`)).json().total).toBe(1);

    const items = (await get(`${API}/payout-batches/${batch.id}/items`)).json();
    expect(items.results.map((item: { client_reference: string }) => item.client_reference)).toEqual([
      'B1-A',
      'B1-B',
    ]);
    expect(items.next_cursor).toBeNull();
  });

  it('requires an Idempotency-Key on every mutation', async () => {
    const response = await post(
      `${API}/payout-batches`,
      { client_reference: 'NO-KEY', items: [] },
      null,
    );
    expect(response.statusCode).toBe(400);
    expect(response.json().error.code).toBe('INVALID_ARGUMENT');
  });

  it('keeps an incomplete draft but will not submit it', async () => {
    const batch = (await draft([{ client_reference: 'B2-A' }])).json();
    expect(batch.items[0]).toMatchObject({ recipient_id: null, amount_minor: 0 });

    const submitted = await post(`${API}/payout-batches/${batch.id}/submit`, { expected_version: 1 });
    expect(submitted.statusCode).toBe(400);
    expect((await get(`${API}/payout-batches/${batch.id}`)).json().state).toBe('draft');
  });

  it('versions a draft and refuses a stale version', async () => {
    const first = await recipient();
    const batch = (await draft([{ client_reference: 'B3-A' }])).json();

    const next = await post(`${API}/payout-batches/${batch.id}/versions`, {
      expected_version: 1,
      items: [{ client_reference: 'B3-A', recipient_id: first, amount_minor: 1_000 }],
    });
    expect(next.json().version).toBe(2);

    const stale = await post(`${API}/payout-batches/${batch.id}/versions`, {
      expected_version: 1,
      items: [],
    });
    expect(stale.statusCode).toBe(409);
  });

  it('refuses a quote that no longer matches, and a debit over the cap', async () => {
    const first = await recipient();
    const batch = (
      await draft([{ client_reference: 'B4-A', recipient_id: first, amount_minor: 1_000 }])
    ).json();
    const quote = (await get(`${API}/payout-batches/${batch.id}/quote`)).json();

    await post(`${API}/payout-batches/${batch.id}/versions`, {
      expected_version: 1,
      items: [{ client_reference: 'B4-A', recipient_id: first, amount_minor: 2_000 }],
    });
    const changed = await post(`${API}/payout-batches/${batch.id}/submit`, {
      expected_version: 2,
      expected_quote_hash: quote.terms_hash,
    });
    expect(changed.statusCode).toBe(400);
    expect(changed.json().error.code).toBe('FEE_QUOTE_INVALID');

    const capped = await post(`${API}/payout-batches/${batch.id}/submit`, {
      expected_version: 2,
      max_total_debit_minor: 2_000,
    });
    expect(capped.json().error.code).toBe('FEE_LIMIT_EXCEEDED');
    // Nothing was paid.
    expect((await get(`${API}/payouts`)).json().total).toBe(0);
  });

  it('pays nothing when the balance cannot cover the whole batch', async () => {
    const first = await recipient();
    const batch = (
      await draft([
        { client_reference: 'B5-A', recipient_id: first, amount_minor: 1_000 },
        { client_reference: 'B5-B', recipient_id: first, amount_minor: 900_000_000 },
      ])
    ).json();
    const submitted = await post(`${API}/payout-batches/${batch.id}/submit`, { expected_version: 1 });
    expect(submitted.statusCode).toBe(409);
    expect(submitted.json().error.code).toBe('INSUFFICIENT_FUNDS');
    expect((await get(`${API}/payouts`)).json().total).toBe(0);
  });

  it('pays a batch whole or not at all while a single payout races it for the balance', async () => {
    const first = await recipient();
    const second = await recipient('9876543210');
    const available = await context.engine.getBalance('quiddpay', 'GHS');
    // Each item costs amount + 250 fee; the race payout leaves too little for both.
    const item = Math.floor((available - 500) / 4);
    const batch = (
      await draft([
        { client_reference: 'B9-A', recipient_id: first, amount_minor: item },
        { client_reference: 'B9-B', recipient_id: second, amount_minor: item },
      ])
    ).json();
    // Hold every payout inside the engine so the single payout lands between
    // the batch's items: the window the lock closes.
    const engine = context.engine as unknown as { createTransfer: (...args: unknown[]) => Promise<unknown> };
    const real = engine.createTransfer.bind(context.engine);
    engine.createTransfer = async (...args: unknown[]) => {
      await new Promise((resolve) => setTimeout(resolve, 25));
      return real(...args);
    };
    const [submitted, single] = await Promise.all([
      post(`${API}/payout-batches/${batch.id}/submit`, { expected_version: 1 }),
      post(`${API}/payouts`, { recipient_id: first, amount_minor: available - 2 * item - 250, client_reference: 'B9-SINGLE' }),
    ]);
    const batchPayouts = (await context.storage.transfers.list({ limit: 100 })).items.filter(
      (row) => row.metadata.batch_id === batch.id,
    );
    const state = (await get(`${API}/payout-batches/${batch.id}`)).json().state;
    if (submitted.statusCode === 200) {
      expect(state).toBe('completed');
      expect(batchPayouts).toHaveLength(2);
      expect(single.statusCode).toBeGreaterThanOrEqual(400);
    } else {
      expect(state).toBe('draft');
      expect(batchPayouts).toHaveLength(0);
      expect(single.statusCode).toBe(201);
    }
  });

  it('does not report a batch cancelled that a racing submit paid', async () => {
    const first = await recipient();
    const batch = (
      await draft([
        { client_reference: 'B10-A', recipient_id: first, amount_minor: 1_000 },
        { client_reference: 'B10-B', recipient_id: first, amount_minor: 1_000 },
      ])
    ).json();
    const engine = context.engine as unknown as { createTransfer: (...args: unknown[]) => Promise<unknown> };
    const real = engine.createTransfer.bind(context.engine);
    let reached!: () => void;
    const paying = new Promise<void>((resolve) => (reached = resolve));
    engine.createTransfer = async (...args: unknown[]) => {
      reached();
      await new Promise((resolve) => setTimeout(resolve, 25));
      return real(...args);
    };
    const submitting = post(`${API}/payout-batches/${batch.id}/submit`, { expected_version: 1 });
    await paying;
    const cancelled = await post(`${API}/payout-batches/${batch.id}/cancel`, { expected_version: 1, reason: 'Too late' });
    const submitted = await submitting;
    engine.createTransfer = real;
    expect(submitted.statusCode).toBe(200);
    // The cancel ran after the submit, against a completed batch.
    expect(cancelled.statusCode).toBeGreaterThanOrEqual(400);
    expect((await get(`${API}/payout-batches/${batch.id}`)).json().state).toBe('completed');
  });

  it('keeps one batch per client_reference when two creates arrive at once', async () => {
    // Hold each create between its reference check and its write.
    const state = context.storage.providerState as unknown as { listByPrefix: (...args: unknown[]) => Promise<unknown> };
    const real = state.listByPrefix.bind(context.storage.providerState);
    state.listByPrefix = async (...args: unknown[]) => {
      const rows = await real(...args);
      await new Promise((resolve) => setTimeout(resolve, 25));
      return rows;
    };
    const [a, b] = await Promise.all([draft([], 'B11-SAME'), draft([], 'B11-SAME')]);
    state.listByPrefix = real;
    expect([a.statusCode, b.statusCode].sort()).toEqual([201, 409]);
  });

  it('cancels a draft, and replaces another under a new reference', async () => {
    const cancelled = (await draft([], 'B6-CANCEL')).json();
    const result = await post(`${API}/payout-batches/${cancelled.id}/cancel`, { reason: 'Wrong month' });
    expect(result.json().state).toBe('cancelled');
    expect((await post(`${API}/payout-batches/${cancelled.id}/cancel`)).json().state).toBe('cancelled');

    const first = await recipient();
    const original = (await draft([], 'B6-OLD')).json();
    const replacement = await post(`${API}/payout-batches/${original.id}/replacement`, {
      client_reference: 'B6-NEW',
      expected_version: 1,
      items: [
        {
          client_reference: 'B6-A',
          recipient_id: first,
          amount_minor: 1_000,
          replaces_payout_id: '00000000-0000-4000-8000-000000000001',
        },
      ],
    });
    expect(replacement.json()).toMatchObject({
      client_reference: 'B6-NEW',
      replaced_batch_id: original.id,
      state: 'draft',
    });
    expect((await get(`${API}/payout-batches/${original.id}`)).json().state).toBe('replaced');
  });

  it('exports a masked, formula-neutralised CSV', async () => {
    const first = await recipient();
    const batch = (
      await draft([
        { client_reference: 'B7-A', recipient_id: first, amount_minor: 1_000, notes: '=SUM(A1)' },
      ])
    ).json();
    const exported = await get(`${API}/payout-batches/${batch.id}/export`);
    expect(exported.headers['content-type']).toContain('text/csv');
    expect(exported.body).toContain('******7890');
    expect(exported.body).not.toContain('1234567890');
    expect(exported.body).toContain("'=SUM(A1)");
  });

  it('has no decision operations for an API key to recover', async () => {
    const response = await get(
      `${API}/payout-batches/decision-operations/00000000-0000-4000-8000-000000000001`,
    );
    expect(response.statusCode).toBe(404);
  });
});

describe('CSV imports', () => {
  it('serves paybox’s templates', async () => {
    const template = await get(`${API}/payout-imports/templates/payout`);
    expect(template.body.trim()).toBe(
      'client_reference,recipient_id,recipient_reference,amount_minor,notes',
    );
    expect((await get(`${API}/payout-imports/templates/nope`)).statusCode).toBe(404);
  });

  it('previews recipients, keeps the invalid rows visible, and accepts the selection', async () => {
    await post(`${API}/payouts/recipient-groups`, { name: 'Suppliers' });
    const csv = [
      'recipient_reference,account_type,account_name,bank_id,account_number,network,phone,category,group',
      'SUP-1,bank,Kwame Owusu,gcb-bank,1234567890,,,supplier,Suppliers',
      'SUP-2,bank,No Bank,nowhere,1234567890,,,,',
      'SUP-3,momo,Ama Mensah,,,mtn,0241234567,,',
    ].join('\n');
    const created = await post(`${API}/payout-imports`, {
      client_reference: 'IMP-1',
      kind: 'recipient',
      csv,
    });
    expect(created.statusCode).toBe(201);
    const preview = created.json();
    expect(preview.state).toBe('previewed');
    // "All rows start selected."
    expect(preview.selected_rows).toEqual([1, 2, 3]);
    expect(preview.rows[0]).toMatchObject({ status: 'valid', account: '******7890', group: 'Suppliers' });
    expect(preview.rows[0].data.account_number).toBe('******7890');
    expect(preview.rows[1]).toMatchObject({ status: 'invalid', data: {} });
    expect(preview.rows[1].error.code).toBe('INVALID_FIELD');

    // An invalid row cannot stay selected.
    const withInvalid = await post(`${API}/payout-imports/${preview.id}/selection`, {
      preview_hash: preview.preview_hash,
      rows: [1, 2, 3],
    });
    expect(withInvalid.statusCode).toBe(400);

    const selected = (
      await post(`${API}/payout-imports/${preview.id}/selection`, {
        preview_hash: preview.preview_hash,
        rows: [1, 3],
      })
    ).json();
    expect(selected.selected_rows).toEqual([1, 3]);
    expect(selected.preview_hash).not.toBe(preview.preview_hash);

    // The same file under the same reference replays.
    const replay = await post(`${API}/payout-imports`, { client_reference: 'IMP-1', kind: 'recipient', csv });
    expect(replay.json().replayed).toBe(true);

    const accepted = await post(`/quiddpay/paybox/payout-imports/${preview.id}/accept`, {
      preview_hash: selected.preview_hash,
      rows: [1, 3],
    });
    expect(accepted.statusCode).toBe(200);
    expect(accepted.json().state).toBe('accepted');
    const ids = accepted.json().result.recipient_ids as string[];
    expect(ids).toHaveLength(2);

    const kwame = (await get(`${API}/payouts/recipients/${ids[0]}`)).json();
    expect(kwame).toMatchObject({
      verification_status: 'pending_verification',
      category: 'supplier',
      recipient_reference: 'SUP-1',
    });
    expect(kwame.groups.map((group: { name: string }) => group.name)).toEqual(['Suppliers']);
  });

  it('turns an accepted payout import into a draft batch', async () => {
    const first = await recipient();
    const csv = [
      'client_reference,recipient_id,recipient_reference,amount_minor,notes',
      `P-1,${first},,2500,June`,
      `P-2,missing,,2500,`,
    ].join('\n');
    const preview = (
      await post(`${API}/payout-imports`, { client_reference: 'IMP-2', kind: 'payout', csv })
    ).json();
    expect(preview.rows[1].issues[0].code).toBe('RECIPIENT_NOT_FOUND');

    const selected = (
      await post(`${API}/payout-imports/${preview.id}/selection`, {
        preview_hash: preview.preview_hash,
        rows: [1],
      })
    ).json();
    const accepted = (
      await post(`/quiddpay/paybox/payout-imports/${preview.id}/accept`, {
        preview_hash: selected.preview_hash,
        rows: [1],
      })
    ).json();
    const batch = (await get(`${API}/payout-batches/${accepted.result.batch_id}`)).json();
    expect(batch.state).toBe('draft');
    expect(batch.items).toEqual([
      { client_reference: 'P-1', recipient_id: first, amount_minor: 2500, currency: 'GHS', notes: 'June' },
    ]);
  });

  /** Hold every adapter-state read briefly, to open check-then-write windows. */
  function slowReads(): () => void {
    const state = context.storage.providerState as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
    const realList = state.listByPrefix!.bind(context.storage.providerState);
    const realGet = state.get!.bind(context.storage.providerState);
    const pause = () => new Promise((resolve) => setTimeout(resolve, 10));
    state.listByPrefix = async (...args: unknown[]) => {
      const rows = await realList(...args);
      await pause();
      return rows;
    };
    state.get = async (...args: unknown[]) => {
      const row = await realGet(...args);
      await pause();
      return row;
    };
    return () => {
      state.listByPrefix = realList;
      state.get = realGet;
    };
  }

  it('keeps one import per client_reference when two creates arrive at once', async () => {
    const first = await recipient();
    const csv = ['client_reference,recipient_id,recipient_reference,amount_minor,notes', `P-9,${first},,2500,`].join('\n');
    const restore = slowReads();
    const [a, b] = await Promise.all([
      post(`${API}/payout-imports`, { client_reference: 'IMP-RACE', kind: 'payout', csv }),
      post(`${API}/payout-imports`, { client_reference: 'IMP-RACE', kind: 'payout', csv: `${csv}\n` }),
    ]);
    restore();
    expect([a.statusCode, b.statusCode].sort()).toEqual([201, 409]);
  });

  it('makes one batch from an import accepted twice at once', async () => {
    const first = await recipient();
    const csv = ['client_reference,recipient_id,recipient_reference,amount_minor,notes', `P-8,${first},,2500,`].join('\n');
    const preview = (await post(`${API}/payout-imports`, { client_reference: 'IMP-ACC', kind: 'payout', csv })).json();
    const body = { preview_hash: preview.preview_hash, rows: [1] };
    const restore = slowReads();
    const results = await Promise.all([
      post(`/quiddpay/paybox/payout-imports/${preview.id}/accept`, body),
      post(`/quiddpay/paybox/payout-imports/${preview.id}/accept`, body),
    ]);
    restore();
    // One accepts; the other replays the same result (the route's own replay).
    expect(results.map((r) => r.statusCode)).toEqual([200, 200]);
    expect(new Set(results.map((r) => r.json().result.batch_id)).size).toBe(1);
    const batches = (await get(`${API}/payout-batches`)).json().results.filter(
      (batch: { client_reference: string }) => batch.client_reference.startsWith('import-IMP-ACC'),
    );
    expect(batches).toHaveLength(1);
  });


  /** Make one adapter-state write fail, wherever it is made from: a crash at that point. */
  function failWrite(matches: (key: string) => boolean): () => void {
    let armed = true;
    const patch = (target: Record<string, unknown>) => {
      const state = target.providerState as { put: (...args: unknown[]) => Promise<unknown> } & { hooked?: boolean };
      if (state.hooked) return;
      const real = state.put.bind(state);
      state.put = async (...args: unknown[]) => {
        if (armed && matches(String(args[1]))) {
          armed = false;
          throw new Error('simulated crash');
        }
        return real(...args);
      };
      state.hooked = true;
    };
    const storage = context.storage as unknown as Record<string, unknown> & { transaction: (fn: (tx: unknown) => Promise<unknown>) => Promise<unknown> };
    patch(storage);
    const realTransaction = storage.transaction.bind(storage);
    storage.transaction = (fn) =>
      realTransaction(async (tx) => {
        patch(tx as Record<string, unknown>);
        return fn(tx);
      });
    return () => {
      storage.transaction = realTransaction;
      armed = false;
    };
  }

  it('creates each recipient once when an import accept is cut short and accepted again', async () => {
    const csv = [
      'recipient_reference,account_type,account_name,bank_id,account_number,network,phone,category,group',
      'CR-1,bank,Kwame Owusu,gcb-bank,1234567890,,,supplier,',
      'CR-2,momo,Ama Mensah,,,mtn,0241234567,,',
    ].join('\n');
    const preview = (await post(`${API}/payout-imports`, { client_reference: 'IMP-CRASH', kind: 'recipient', csv })).json();
    const body = { preview_hash: preview.preview_hash, rows: [1, 2] };
    // The second recipient's write fails: the first was already written.
    let seen = 0;
    const restore = failWrite((key) => key.startsWith('recipient:') && ++seen === 2);
    const first = await post(`/quiddpay/paybox/payout-imports/${preview.id}/accept`, body);
    restore();
    expect(first.statusCode).toBeGreaterThanOrEqual(500);
    const again = await post(`/quiddpay/paybox/payout-imports/${preview.id}/accept`, body);
    expect(again.statusCode).toBe(200);
    const recipients = (await context.storage.providerState.listByPrefix('quiddpay', 'recipient:')).filter(
      (row) => ['CR-1', 'CR-2'].includes((JSON.parse(row.value) as { recipientReference?: string }).recipientReference ?? ''),
    );
    expect(recipients).toHaveLength(2);
  });

  it('leaves one draft when a batch replacement is cut short', async () => {
    const first = await recipient();
    const original = (await draft([{ client_reference: 'RP-1', recipient_id: first, amount_minor: 1_000 }], 'B12-OLD')).json();
    // Marking the old batch replaced fails, after the new one was written.
    const restore = failWrite((key) => key === `batch:${original.id}`);
    const replaced = await post(`${API}/payout-batches/${original.id}/replacement`, {
      client_reference: 'B12-NEW',
      expected_version: 1,
      items: [{ client_reference: 'RP-2', recipient_id: first, amount_minor: 1_000, replaces_payout_id: '00000000-0000-4000-8000-000000000002' }],
    });
    restore();
    expect(replaced.statusCode, replaced.body).toBeGreaterThanOrEqual(500);
    const drafts = (await get(`${API}/payout-batches`)).json().results.filter((batch: { state: string }) => batch.state === 'draft');
    expect(drafts.map((batch: { client_reference: string }) => batch.client_reference)).toEqual(['B12-OLD']);
  });

  it('accepts two long import references that differ only at the end, as two batches', async () => {
    const first = await recipient();
    const stem = 'R'.repeat(78);
    const ids: string[] = [];
    for (const [i, end] of ['A', 'B'].entries()) {
      const csv = ['client_reference,recipient_id,recipient_reference,amount_minor,notes', `LR-${i},${first},,2500,`].join('\n');
      const preview = (await post(`${API}/payout-imports`, { client_reference: `${stem}${end}`, kind: 'payout', csv })).json();
      const accepted = await post(`/quiddpay/paybox/payout-imports/${preview.id}/accept`, { preview_hash: preview.preview_hash, rows: [1] });
      expect(accepted.statusCode, accepted.body).toBe(200);
      ids.push(accepted.json().result.batch_id);
    }
    const references = await Promise.all(ids.map(async (id) => (await get(`${API}/payout-batches/${id}`)).json().client_reference as string));
    expect(new Set(references).size).toBe(2);
    expect(references.every((reference) => reference.length <= 80)).toBe(true);
  });

  it('accepts an import whose batch name a hand-made batch already holds', async () => {
    const first = await recipient();
    await draft([], 'import-IMP-TAKEN');
    const csv = ['client_reference,recipient_id,recipient_reference,amount_minor,notes', `TK-1,${first},,2500,`].join('\n');
    const preview = (await post(`${API}/payout-imports`, { client_reference: 'IMP-TAKEN', kind: 'payout', csv })).json();
    const accepted = await post(`/quiddpay/paybox/payout-imports/${preview.id}/accept`, { preview_hash: preview.preview_hash, rows: [1] });
    expect(accepted.statusCode, accepted.body).toBe(200);
    const batch = (await get(`${API}/payout-batches/${accepted.json().result.batch_id}`)).json();
    expect(batch.client_reference).toBe(`import-${preview.id}`);
  });

  it('finishes a batch submission cut short, paying nobody twice, and refuses to replace it meanwhile', async () => {
    const first = await recipient();
    const second = await recipient('9876543210');
    const batch = (
      await draft(
        [
          { client_reference: 'CS-A', recipient_id: first, amount_minor: 1_000 },
          { client_reference: 'CS-B', recipient_id: second, amount_minor: 2_000 },
        ],
        'B13-CUT',
      )
    ).json();
    const before = await context.engine.getBalance('quiddpay', 'GHS');
    // The second payout is created, then the process dies before it is paid.
    const engine = context.engine as unknown as { transitionTransfer: (...args: unknown[]) => Promise<unknown> };
    const real = engine.transitionTransfer.bind(context.engine);
    let calls = 0;
    engine.transitionTransfer = async (...args: unknown[]) => {
      calls += 1;
      if (calls === 2) throw new Error('simulated crash before the second payout was paid');
      return real(...args);
    };
    const cut = await post(`${API}/payout-batches/${batch.id}/submit`, { expected_version: 1 });
    engine.transitionTransfer = real;
    expect(cut.statusCode).toBeGreaterThanOrEqual(500);
    // Meanwhile it cannot be replaced, so nobody can be paid again by a replacement.
    const replaced = await post(`${API}/payout-batches/${batch.id}/replacement`, {
      client_reference: 'B13-NEW',
      expected_version: 1,
      items: [{ client_reference: 'CS-C', recipient_id: first, amount_minor: 1_000, replaces_payout_id: '00000000-0000-4000-8000-000000000003' }],
    });
    expect(replaced.statusCode).toBe(409);
    // Submitting again finishes it.
    const finished = await post(`${API}/payout-batches/${batch.id}/submit`, { expected_version: 1 });
    expect(finished.statusCode, finished.body).toBe(200);
    expect(finished.json().state).toBe('completed');
    expect(finished.json().payouts.map((payout: { status: string }) => payout.status)).toEqual(['paid', 'paid']);
    const ours = (await context.storage.transfers.list({ limit: 100 })).items.filter((row) => row.metadata.batch_id === batch.id);
    expect(ours).toHaveLength(2);
    // Each paid once: 3,000 plus two 250 fees.
    expect(before - (await context.engine.getBalance('quiddpay', 'GHS'))).toBe(3_500);
  });

  it('accepts an import even when its name and its id-based name are both taken', async () => {
    const first = await recipient();
    const csv = ['client_reference,recipient_id,recipient_reference,amount_minor,notes', `TT-1,${first},,2500,`].join('\n');
    const preview = (await post(`${API}/payout-imports`, { client_reference: 'IMP-BOTH', kind: 'payout', csv })).json();
    await draft([], 'import-IMP-BOTH');
    await draft([], `import-${preview.id}`);
    const accepted = await post(`/quiddpay/paybox/payout-imports/${preview.id}/accept`, { preview_hash: preview.preview_hash, rows: [1] });
    expect(accepted.statusCode, accepted.body).toBe(200);
    const batch = (await get(`${API}/payout-batches/${accepted.json().result.batch_id}`)).json();
    expect(batch.client_reference).toBe(`import-${preview.id}-2`);
  });

  it('can cancel a submission cut short whose remaining item can no longer be paid', async () => {
    const first = await recipient();
    const second = await recipient('9876543210');
    const batch = (
      await draft(
        [
          { client_reference: 'SK-A', recipient_id: first, amount_minor: 1_000 },
          { client_reference: 'SK-B', recipient_id: second, amount_minor: 2_000 },
        ],
        'B14-STUCK',
      )
    ).json();
    // Cut short after the first payout was made.
    const engine = context.engine as unknown as { createTransfer: (...args: unknown[]) => Promise<unknown> };
    const real = engine.createTransfer.bind(context.engine);
    let calls = 0;
    engine.createTransfer = async (...args: unknown[]) => {
      calls += 1;
      if (calls === 2) throw new Error('simulated crash before the second payout');
      return real(...args);
    };
    expect((await post(`${API}/payout-batches/${batch.id}/submit`, { expected_version: 1 })).statusCode).toBeGreaterThanOrEqual(500);
    engine.createTransfer = real;
    // The unpaid item's reference is then used by an ordinary payout, so the
    // batch can never be resumed.
    expect((await post(`${API}/payouts`, { recipient_id: second, amount_minor: 500, client_reference: 'SK-B' })).statusCode).toBe(201);
    expect((await post(`${API}/payout-batches/${batch.id}/submit`, { expected_version: 1 })).statusCode).toBe(409);
    // Cancelling closes it, with what was already paid listed on it.
    const cancelled = await post(`${API}/payout-batches/${batch.id}/cancel`, { expected_version: 1, reason: 'Cut short' });
    expect(cancelled.statusCode, cancelled.body).toBe(200);
    expect(cancelled.json().state).toBe('cancelled');
    expect(cancelled.json().payouts.map((payout: { client_reference: string; status: string }) => [payout.client_reference, payout.status])).toEqual([['SK-A', 'paid']]);
  });
});
