import type { FastifyInstance, FastifyPluginAsync, FastifyRequest } from 'fastify';
import {
  PayboxError,
  isSupportedCurrency,
  type Clock,
  type IdFactory,
  type Payment,
  type PaymentMethod,
} from '@paybox/shared';
import type { PaymentEngine, Storage } from '@paybox/core';
import { maskInstrument, resolveInstrument, type PaymentSimulator } from '@paybox/simulator';
import { assertKoraCredentials } from './auth.js';
import { toKoraError } from './errors.js';
import { decryptChargeData } from './encryption.js';
import {
  ATTEMPTS,
  KORA_TEST_CARDS,
  KORA_TEST_NUMBERS,
  STEP_MESSAGES,
  WRONG,
  addressMatches,
  currentStep,
  digitsOf,
  flowStore,
  type Flow,
  type Step,
} from './flows.js';
import { renderKoraCheckout, renderKoraResult } from './checkout.js';
import {
  koraRef,
  majorString,
  ok,
  serializeCharge,
  serializePayout,
  serializeRefund,
  serializeVirtualAccount,
} from './serializers.js';
import {
  authorizeChargeSchema,
  bankTransferSchema,
  bulkDisburseSchema,
  koraListQuerySchema,
  cardChargeSchema,
  checkoutPaySchema,
  creditVirtualAccountSchema,
  disburseSchema,
  encryptedChargeSchema,
  initializeSchema,
  mobileMoneySchema,
  refundSchema,
  resolveBankSchema,
  virtualAccountSchema,
} from './schemas.js';

export interface KoraPluginOptions {
  engine: PaymentEngine;
  simulator: PaymentSimulator;
  storage: Storage;
  clock: Clock;
  ids: IdFactory;
  baseUrl: string;
  basePath: string;
  /** Card payloads are AES-encrypted under the secret key. */
  secretKey: string;
  allowAnyKey?: boolean;
  autoAdvance?: boolean;
  autoAdvanceDelayMs?: number;
}

const PROVIDER = 'kora' as const;
/** Kora's API lives under this prefix, which is part of its published URLs. */
const API = '/merchant/api/v1';

/**
 * Kora-compatible HTTP surface (spec §13, §33).
 *
 * Registered as its own encapsulated plugin with its own error serialiser, so
 * a Kora request can never be answered in another provider's envelope. Every
 * route translates a request into engine calls and translates the result back;
 * no payment behaviour lives here (spec §30).
 *
 * Shapes verified against the Kora Public APIs Postman collection
 * (docs.korapay.com, collection 303979/SVzxXeSM, read 2026-08-29). Coverage is
 * documented honestly in docs/kora.md.
 */
export const koraPlugin: FastifyPluginAsync<KoraPluginOptions> = async (fastify, options) => {
  const { engine, simulator, storage, clock, ids } = options;
  const autoAdvance = options.autoAdvance ?? true;
  const autoAdvanceDelayMs = options.autoAdvanceDelayMs ?? 3_000;

  fastify.setErrorHandler((error, _request, reply) => {
    const mapped = toKoraError(error);
    return reply.status(mapped.status).send(mapped.body);
  });

  fastify.setNotFoundHandler((request, reply) =>
    reply.status(404).send({
      status: false,
      message: `Unknown endpoint (${request.method} ${request.url}).`,
      data: null,
    }),
  );

  const authenticate = (request: FastifyRequest): void => {
    assertKoraCredentials(request.headers.authorization, {
      allowAnyKey: options.allowAnyKey ?? false,
    });
  };

  /* ------------------------------ lookups ------------------------------ */

  /** A charge is addressable by the merchant's reference or Kora's own. */
  async function loadPayment(handle: string): Promise<Payment> {
    const direct = await storage.payments.byReference(PROVIDER, handle);
    if (direct) return direct;

    const { items } = await storage.payments.list({ provider: PROVIDER, limit: 1000 });
    const match = items.find(
      (payment) => koraRef('CA', payment.id) === handle || payment.id === handle,
    );
    if (match) return match;
    throw new PayboxError('not_found', `No charge found for "${handle}".`);
  }

  const flows = flowStore(storage, clock);

  async function decorate(payment: Payment, extra: Parameters<typeof serializeCharge>[1] = {}) {
    const flow = await flows.get(payment.id);
    return serializeCharge(payment, {
      customer: payment.customerId ? await storage.customers.byId(payment.customerId) : null,
      ...(flow?.failureMessage ? { responseMessage: flow.failureMessage } : {}),
      ...extra,
    });
  }

  /** Where the payer completes a 3-D Secure or telco step: paybox's own pages. */
  const stepUrl = (step: Step, payment: Payment) =>
    step === '3DS'
      ? `${options.baseUrl}${options.basePath}/charge-card/3ds/${koraRef('CA', payment.id)}`
      : `${options.baseUrl}${options.basePath}/mobile-money/redirect/${koraRef('CA', payment.id)}`;

  /** The response for a charge parked at its current step. */
  async function atStep(payment: Payment, flow: Flow, extra: { message?: string; attemptsLeft?: number } = {}) {
    const step = currentStep(flow) as Step;
    const authorization =
      step === 'PIN'
        ? { required_fields: ['pin'] }
        : step === '3DS' || step === 'REDIRECT'
          ? { redirect_url: stepUrl(step, payment) }
          : undefined;
    return decorate(payment, {
      authModel: step,
      message: extra.message ?? STEP_MESSAGES[step],
      ...(authorization ? { authorization } : {}),
      ...(extra.attemptsLeft !== undefined ? { attemptsLeft: extra.attemptsLeft } : {}),
    });
  }

  /** Settle a flow's charge with the outcome its instrument decides. */
  async function finish(payment: Payment, flow: Flow): Promise<Payment> {
    const outcome = flow.outcome === 'insufficient_funds' ? 'insufficient_funds' : flow.outcome === 'declined' ? 'declined' : 'success';
    // Kora's own wording for its insufficient-funds test card ("Failed
    // Transaction Messages", card guide).
    if (outcome === 'insufficient_funds') {
      await flows.put(payment.id, { ...flow, failureMessage: 'Card could not be charged due to insufficient funds' });
    }
    return simulator.apply(payment.id, outcome);
  }

  /**
   * Answer the current step. A right answer moves on (or settles the charge
   * on the last step); a wrong one costs a try, and the last try fails it
   * with Kora's own message.
   */
  async function answer(payment: Payment, flow: Flow, correct: boolean) {
    const step = currentStep(flow) as Step;
    if (!correct) {
      const left = flow.attemptsLeft - 1;
      const wrong = WRONG[step];
      if (left <= 0) {
        const failed = await simulator.apply(payment.id, 'authentication_failed');
        await flows.put(payment.id, { ...flow, attemptsLeft: 0, failureMessage: wrong?.exhausted ?? 'Transaction failed' });
        return { message: 'Charge failed', data: await decorate(failed, { authModel: step }) };
      }
      await flows.put(payment.id, { ...flow, attemptsLeft: left });
      return {
        message: 'Authorization required',
        data: await atStep(payment, { ...flow, attemptsLeft: left }, {
          message: wrong?.retry ?? 'Authorization failed',
          attemptsLeft: left,
        }),
      };
    }
    const next: Flow = { ...flow, index: flow.index + 1, attemptsLeft: ATTEMPTS };
    await flows.put(payment.id, next);
    if (currentStep(next) === null) {
      const settled = await finish(payment, next);
      return {
        message: settled.status === 'successful' ? 'Charge completed' : 'Charge failed',
        data: await decorate(settled),
      };
    }
    return { message: 'Charge in progress', data: await atStep(payment, next) };
  }

  async function upsertCustomer(input: { email: string; name?: string | undefined }) {
    const existing = await storage.customers.byEmail(PROVIDER, input.email);
    if (existing) return existing;
    const [firstName, ...rest] = (input.name ?? '').split(' ');
    return engine.createCustomer({
      provider: PROVIDER,
      email: input.email,
      firstName: firstName || null,
      lastName: rest.join(' ') || null,
      phone: null,
    });
  }

  function assertCurrency(code: string): string {
    const currency = code.toUpperCase();
    if (!isSupportedCurrency(currency)) {
      throw new PayboxError('unsupported_currency', `The currency ${code} is not supported.`);
    }
    return currency;
  }

  async function assertUniqueReference(reference: string): Promise<void> {
    if (await storage.payments.byReference(PROVIDER, reference)) {
      throw new PayboxError(
        'duplicate_reference',
        `Reference "${reference}" has already been used.`,
      );
    }
  }

  async function scheduleOutcome(payment: Payment, identifier: string | null): Promise<void> {
    if (!autoAdvance) return;
    const { outcome } = resolveInstrument(identifier, payment.paymentMethod);
    await storage.jobs.enqueue({
      id: ids.next('job'),
      kind: 'payment.simulate',
      payload: { paymentId: payment.id, outcome },
      status: 'ready',
      runAt: new Date(clock.now() + autoAdvanceDelayMs).toISOString(),
      attempt: 0,
      maxAttempts: 1,
      leaseExpiresAt: null,
      lastError: null,
      groupKey: `payment:${payment.id}`,
      createdAt: clock.nowISO(),
      updatedAt: clock.nowISO(),
    });
  }

  /** A synthetic account number. Belongs to no bank; nothing can pay into it. */
  function syntheticAccountNumber(): string {
    return ids.token(10).replace(/\D/g, '').padEnd(10, '0').slice(0, 10);
  }

  /* --------------------------- checkout redirect --------------------------- */

  fastify.post(`${API}/charges/initialize`, async (request, reply) => {
    authenticate(request);
    const body = initializeSchema.parse(request.body);
    const currency = assertCurrency(body.currency ?? 'NGN');
    await assertUniqueReference(body.reference);

    const customer = await upsertCustomer({
      email: body.customer.email,
      name: body.customer.name,
    });

    const payment = await engine.createPayment({
      provider: PROVIDER,
      amount: body.amount,
      currency,
      reference: body.reference,
      customerId: customer.id,
      callbackUrl: body.redirect_url ?? null,
      metadata: {
        ...(body.metadata ?? {}),
        email: body.customer.email,
        ...(body.customer.name ? { customer_name: body.customer.name } : {}),
        ...(body.narration ? { narration: body.narration } : {}),
        ...(body.merchant_bears_cost !== undefined
          ? { merchant_bears_cost: body.merchant_bears_cost }
          : {}),
      },
      status: 'pending',
    });

    return reply.send(
      ok('Charge created successfully', {
        reference: payment.reference,
        checkout_url: `${options.baseUrl}${options.basePath}/checkout/${encodeURIComponent(
          payment.reference,
        )}`,
      }),
    );
  });

  /* ------------------------------- card -------------------------------- */

  fastify.post(`${API}/charges/card`, async (request, reply) => {
    authenticate(request);
    const envelope = encryptedChargeSchema.parse(request.body ?? {});
    // Kora requires the payload encrypted. paybox also accepts the plain shape
    // so a developer exploring with curl need not hand-encrypt; docs/kora.md
    // records that as an emulator convenience, not Kora behaviour.
    const payload = envelope.charge_data
      ? decryptChargeData(options.secretKey, envelope.charge_data)
      : ((request.body ?? {}) as Record<string, unknown>);

    const body = cardChargeSchema.parse(payload);
    const currency = assertCurrency(body.currency ?? 'NGN');
    await assertUniqueReference(body.reference);

    const customer = await upsertCustomer({
      email: body.customer.email,
      name: body.customer.name,
    });
    const masked = maskInstrument(body.card.number);

    const payment = await engine.createPayment({
      provider: PROVIDER,
      amount: body.amount,
      currency,
      reference: body.reference,
      customerId: customer.id,
      callbackUrl: body.redirect_url ?? null,
      paymentMethod: 'card',
      paymentMethodDetails: {
        ...masked,
        exp_month: body.card.expiry_month != null ? String(body.card.expiry_month) : null,
        exp_year: body.card.expiry_year != null ? String(body.card.expiry_year) : null,
      },
      metadata: {
        ...(body.metadata ?? {}),
        email: body.customer.email,
        ...(body.customer.name ? { customer_name: body.customer.name } : {}),
      },
      status: 'pending',
    });

    // Kora's published test cards follow their own path (flows.ts): no
    // authentication, PIN, OTP, 3-D Secure, AVS or card enrolment. Any other
    // card keeps paybox's earlier flow, below: an OTP, then the outcome its
    // last four digits give.
    const testCard = KORA_TEST_CARDS[digitsOf(body.card.number)];
    if (testCard) {
      let flow: Flow = {
        steps: testCard.steps,
        index: 0,
        attemptsLeft: ATTEMPTS,
        outcome: testCard.outcome,
        ...(testCard.pin ? { pin: testCard.pin } : {}),
        ...(testCard.otp ? { otp: testCard.otp } : {}),
        ...(testCard.threeDsOtp ? { threeDsOtp: testCard.threeDsOtp } : {}),
      };
      // "you may choose to pass your user's PIN or not": a PIN sent with the
      // charge answers the PIN step there and then.
      if (currentStep(flow) === 'PIN' && body.card.pin !== undefined) {
        if (body.card.pin === flow.pin) flow = { ...flow, index: 1 };
        else flow = { ...flow, attemptsLeft: ATTEMPTS - 1 };
      }
      await flows.put(payment.id, flow);
      if (currentStep(flow) === null) {
        const settled = await finish(payment, flow);
        return reply.send(
          ok(
            settled.status === 'successful' ? 'Card charged successfully' : 'Card charge failed',
            await decorate(settled, { authModel: 'NO_AUTH' }),
          ),
        );
      }
      const parkedTest = await engine.transitionPayment(payment.id, 'requires_action');
      const wrongPin = flow.attemptsLeft < ATTEMPTS;
      return reply.send(
        ok(
          'Charge in progress',
          await atStep(parkedTest, flow, wrongPin ? { message: 'Incorrect card PIN', attemptsLeft: flow.attemptsLeft } : {}),
        ),
      );
    }

    // paybox's own flow for any other card: always one OTP.
    const parked = await engine.transitionPayment(payment.id, 'requires_action');
    return reply.send(
      ok(
        'Charge in progress',
        await decorate(parked, {
          authModel: 'OTP',
          message:
            'Please enter the OTP sent to your mobile number and email address.',
        }),
      ),
    );
  });

  fastify.post(`${API}/charges/card/authorize`, async (request, reply) => {
    authenticate(request);
    const body = authorizeChargeSchema.parse(request.body ?? {});
    const handle = body.transaction_reference ?? body.reference;
    if (!handle) {
      throw new PayboxError(
        'validation_failed',
        'One of `transaction_reference` or `reference` is required.',
      );
    }

    const payment = await loadPayment(handle);
    if (payment.status !== 'requires_action') {
      throw new PayboxError(
        'invalid_state_transition',
        `This charge is not awaiting authorization; it is ${payment.status}.`,
      );
    }

    const flow = await flows.get(payment.id);
    if (flow) {
      const step = currentStep(flow);
      // 3-D Secure is answered on the secure page, not through the API.
      if (step === '3DS' || step === null) {
        throw new PayboxError('invalid_request', 'Authorization is not required for this transaction');
      }
      const given = body.authorization ?? {};
      const correct =
        step === 'PIN'
          ? (given.pin ?? body.pin) === flow.pin
          : step === 'OTP'
            ? (given.otp ?? body.token) === flow.otp
            : step === 'AVS'
              ? addressMatches(given.avs)
              : step === 'CARD_ENROLL'
                ? typeof given.phone === 'string' && given.phone.trim().length > 0
                : false;
      const result = await answer(payment, flow, correct);
      return reply.send(ok(result.message, result.data));
    }

    // The outcome is decided by the instrument, not the OTP: the OTP proves
    // the customer is present, and the card decides whether the money moves.
    const last4 = payment.paymentMethodDetails.last4;
    const { outcome } = resolveInstrument(
      typeof last4 === 'string' ? last4 : null,
      payment.paymentMethod,
    );
    const settled = await simulator.apply(
      payment.id,
      outcome === 'authentication_required' ? 'success' : outcome,
    );
    return reply.send(ok('Charge completed', await decorate(settled)));
  });

  fastify.post(`${API}/charges/card/resend-otp`, async (request, reply) => {
    authenticate(request);
    const body = authorizeChargeSchema.parse(request.body ?? {});
    const payment = await loadPayment(body.transaction_reference ?? body.reference ?? '');
    return reply.send(
      ok('OTP resent successfully', await decorate(payment, { authModel: 'OTP' })),
    );
  });

  /* --------------------------- bank transfer --------------------------- */

  fastify.post(`${API}/charges/bank-transfer`, async (request, reply) => {
    authenticate(request);
    const body = bankTransferSchema.parse(request.body);
    const currency = assertCurrency(body.currency ?? 'NGN');
    await assertUniqueReference(body.reference);

    const customer = await upsertCustomer({
      email: body.customer.email,
      name: body.customer.name,
    });

    // Kora mints a short-lived virtual account for the payer to send to. The
    // charge stays pending until the money arrives, which is the whole point
    // of the rail: the merchant does not control when that happens.
    const payment = await engine.createPayment({
      provider: PROVIDER,
      amount: body.amount,
      currency,
      reference: body.reference,
      customerId: customer.id,
      paymentMethod: 'bank_transfer',
      paymentMethodDetails: {
        account_name: body.account_name ?? 'PAYBOX TEST ACCOUNT',
        account_number: syntheticAccountNumber(),
        bank_name: 'PAYBOX TEST BANK',
        bank_code: '000',
      },
      metadata: {
        email: body.customer.email,
        ...(body.narration ? { narration: body.narration } : {}),
      },
      status: 'pending',
      // Kora's transfer accounts expire; modelling it is the point (spec §39).
      expiresInMs: 30 * 60_000,
    });

    const processing = await engine.transitionPayment(payment.id, 'processing');
    return reply.send(
      ok('Bank transfer initiated successfully', await decorate(processing)),
    );
  });

  /* ---------------------------- mobile money ---------------------------- */

  fastify.post(`${API}/charges/mobile-money`, async (request, reply) => {
    authenticate(request);
    const body = mobileMoneySchema.parse(request.body);
    const currency = assertCurrency(body.currency ?? 'GHS');
    await assertUniqueReference(body.reference);

    const customer = await upsertCustomer({
      email: body.customer.email,
      name: body.customer.name,
    });

    const payment = await engine.createPayment({
      provider: PROVIDER,
      amount: body.amount,
      currency,
      reference: body.reference,
      customerId: customer.id,
      callbackUrl: body.redirect_url ?? null,
      paymentMethod: 'mobile_money',
      paymentMethodDetails: { phone_number: body.mobile_money.number },
      metadata: {
        email: body.customer.email,
        ...(body.description ? { description: body.description } : {}),
      },
      status: 'pending',
    });

    const parked = await engine.transitionPayment(payment.id, 'requires_action');

    // Kora's published numbers (flows.ts): where its table gives no OTP the
    // charge goes straight to the STK prompt, otherwise to an OTP first.
    // Any other number takes an OTP first. After the OTP, a number ending
    // 0004 goes to a telco page (REDIRECT) -- paybox's own trigger, because
    // Kora names none -- and every other number to the STK prompt.
    const digits = digitsOf(body.mobile_money.number);
    const published = KORA_TEST_NUMBERS[digits];
    const afterOtp: Step = !published && digits.endsWith('0004') ? 'REDIRECT' : 'STK_PROMPT';
    const steps: Step[] = published && published.otp === null ? ['STK_PROMPT'] : ['OTP', afterOtp];
    const flow: Flow = {
      steps,
      index: 0,
      attemptsLeft: ATTEMPTS,
      outcome: published ? published.outcome : 'success',
      ...(published?.otp ? { otp: published.otp } : {}),
    };
    await flows.put(payment.id, flow);
    if (steps[0] === 'STK_PROMPT') {
      return reply.send(ok('Authorization required', await atStep(parked, flow)));
    }
    return reply.send(
      ok(
        'Authorization required',
        await decorate(parked, {
          authModel: 'OTP',
          message: 'Token generated and sent out successfully',
        }),
      ),
    );
  });

  fastify.post(`${API}/charges/mobile-money/authorize`, async (request, reply) => {
    authenticate(request);
    const body = authorizeChargeSchema.parse(request.body ?? {});
    const payment = await loadPayment(body.reference ?? body.transaction_reference ?? '');
    if (payment.status !== 'requires_action') {
      throw new PayboxError(
        'invalid_state_transition',
        `This charge is not awaiting authorization; it is ${payment.status}.`,
      );
    }

    const flow = await flows.get(payment.id);
    if (flow && currentStep(flow) !== 'OTP') {
      throw new PayboxError('invalid_request', 'Authorization is not required for this transaction');
    }
    // A published number needs its published OTP; "The OTP you provided is
    // invalid" keeps the charge at OTP with `attempts_left`. Any other number
    // accepts any OTP. Then the next step: the STK prompt or the telco page.
    if (flow) {
      const otp = body.token ?? body.authorization?.otp;
      const correct = flow.otp === undefined ? Boolean(otp) : otp === flow.otp;
      if (!correct) {
        const left = flow.attemptsLeft - 1;
        if (left <= 0) {
          const failed = await simulator.apply(payment.id, 'authentication_failed');
          await flows.put(payment.id, { ...flow, attemptsLeft: 0, failureMessage: 'Otp attempts exceeded' });
          return reply.send(ok('Charge failed', await decorate(failed, { authModel: 'OTP' })));
        }
        await flows.put(payment.id, { ...flow, attemptsLeft: left });
        return reply.send(
          ok(
            'Authorization required',
            await decorate(payment, {
              authModel: 'OTP',
              message: 'The OTP you provided is invalid',
              attemptsLeft: left,
            }),
          ),
        );
      }
      const next: Flow = { ...flow, index: flow.index + 1, attemptsLeft: ATTEMPTS };
      await flows.put(payment.id, next);
      return reply.send(ok('Authorization required', await atStep(payment, next)));
    }

    // A charge made before step-ups were recorded: the OTP leads to the STK
    // prompt, as it always did.
    return reply.send(
      ok(
        'Authorization required',
        await decorate(payment, {
          authModel: 'STK_PROMPT',
          message: STEP_MESSAGES.STK_PROMPT,
        }),
      ),
    );
  });

  /**
   * Kora's own sandbox endpoint for approving the STK prompt.
   *
   * Not an emulator invention: `/charges/mobile-money/sandbox/authorize-stk`
   * is in Kora's published collection, because there is no other way to
   * approve a prompt that would otherwise appear on a real handset.
   */
  fastify.post(`${API}/charges/mobile-money/sandbox/authorize-stk`, async (request, reply) => {
    authenticate(request);
    const body = authorizeChargeSchema.parse(request.body ?? {});
    const payment = await loadPayment(body.reference ?? body.transaction_reference ?? '');
    const flow = await flows.get(payment.id);
    if (flow && currentStep(flow) !== 'STK_PROMPT') {
      throw new PayboxError('invalid_request', 'Authorization is not required for this transaction');
    }

    const phone = payment.paymentMethodDetails.phone_number;
    const published = KORA_TEST_NUMBERS[digitsOf(typeof phone === 'string' ? phone : '')];
    const { outcome } = resolveInstrument(
      typeof phone === 'string' ? phone : null,
      payment.paymentMethod,
    );
    const settled = await simulator.apply(
      payment.id,
      published ? published.outcome : outcome === 'authentication_required' ? 'success' : outcome,
    );
    if (flow) await flows.put(payment.id, { ...flow, index: flow.index + 1 });

    return reply.send(
      ok(
        'Approved by financial institution',
        await decorate(settled, { authModel: 'STK_PROMPT' }),
      ),
    );
  });

  /* ------------------------------- query ------------------------------- */

  fastify.get<{ Params: { reference: string } }>(
    `${API}/charges/:reference`,
    async (request, reply) => {
      authenticate(request);
      const payment = await loadPayment(request.params.reference);
      return reply.send(ok('Charge retrieved successfully', await decorate(payment)));
    },
  );

  /* ------------------------------ refunds ------------------------------ */

  fastify.post(`${API}/refunds/initiate`, async (request, reply) => {
    authenticate(request);
    const body = refundSchema.parse(request.body);
    const payment = await loadPayment(body.payment_reference);

    const refund = await engine.createRefund({
      paymentId: payment.id,
      ...(body.amount !== undefined ? { amount: body.amount } : {}),
      reason: body.reason ?? null,
      ...(body.reference ? { metadata: { reference: body.reference } } : {}),
    });
    const settled = await engine.transitionRefund(refund.id, 'successful');
    return reply.send(ok('Refund successfully initiated', serializeRefund(settled, payment)));
  });

  fastify.get<{ Params: { reference: string } }>(
    `${API}/refunds/:reference`,
    async (request, reply) => {
      authenticate(request);
      const { items } = await storage.refunds.list({ limit: 500 });
      const refund = items.find(
        (row) =>
          row.provider === PROVIDER &&
          (row.providerRefundId === request.params.reference || row.id === request.params.reference),
      );
      if (!refund) {
        throw new PayboxError('not_found', `No refund found for "${request.params.reference}".`);
      }
      return reply.send(
        ok(
          'Refund details retrieved successfully',
          serializeRefund(refund, await storage.payments.byId(refund.paymentId)),
        ),
      );
    },
  );

  fastify.get(`${API}/refunds`, async (request, reply) => {
    authenticate(request);
    const { items } = await storage.refunds.list({ limit: 100 });
    const refunds = await Promise.all(
      items
        .filter((row) => row.provider === PROVIDER)
        .map(async (row) => serializeRefund(row, await storage.payments.byId(row.paymentId))),
    );
    return reply.send(ok('Refunds retrieved successfully', { has_more: false, refunds }));
  });

  /* ------------------------------ payouts ------------------------------ */

  fastify.post(`${API}/transactions/disburse`, async (request, reply) => {
    authenticate(request);
    const body = disburseSchema.parse(request.body);
    const destination = body.destination;
    const currency = assertCurrency(destination.currency ?? 'NGN');

    const isBank = destination.type === 'bank_account';
    const account = isBank
      ? (destination.bank_account?.account_number ?? destination.bank_account?.account ?? null)
      : (destination.mobile_money?.mobile_number ?? null);
    const bank = isBank
      ? (destination.bank_account?.bank_code ?? destination.bank_account?.bank ?? null)
      : (destination.mobile_money?.operator ?? null);

    const transfer = await engine.createTransfer({
      provider: PROVIDER,
      amount: destination.amount,
      currency,
      reference: body.reference,
      recipientAccount: account,
      recipientBankCode: bank,
      recipientName: destination.customer?.name ?? null,
      reason: destination.narration ?? null,
      status: 'processing',
      metadata: {
        type: destination.type,
        ...(destination.customer?.email ? { email: destination.customer.email } : {}),
      },
    });

    return reply.send(ok('transfer initiated successfully', serializePayout(transfer)));
  });

  fastify.get<{ Params: { reference: string } }>(
    `${API}/transactions/:reference`,
    async (request, reply) => {
      authenticate(request);
      const { items } = await storage.transfers.list({ limit: 500 });
      const transfer = items.find(
        (row) => row.provider === PROVIDER && row.reference === request.params.reference,
      );
      if (!transfer) {
        throw new PayboxError(
          'not_found',
          `No transaction found for "${request.params.reference}".`,
        );
      }
      return reply.send(ok('Transaction retrieved successfully', serializePayout(transfer)));
    },
  );

  /* -------------------------- virtual accounts -------------------------- */

  fastify.post(`${API}/virtual-bank-account`, async (request, reply) => {
    authenticate(request);
    const body = virtualAccountSchema.parse(request.body);
    const customer = await upsertCustomer({
      email: body.customer.email,
      name: body.customer.name,
    });

    const account = await engine.createDedicatedAccount({
      provider: PROVIDER,
      customerId: customer.id,
      accountNumber: syntheticAccountNumber(),
      accountName: body.account_name,
      bankName: 'PAYBOX TEST BANK',
      bankSlug: 'paybox-test-bank',
      currency: 'NGN',
      metadata: { account_reference: body.account_reference },
    });

    return reply.send(
      ok(
        'Virtual bank account created successfully',
        serializeVirtualAccount({
          accountReference: body.account_reference,
          accountNumber: account.accountNumber,
          accountName: account.accountName,
          bankName: account.bankName,
          bankCode: '000',
          currency: account.currency,
          customer: { name: body.customer.name ?? null, email: body.customer.email },
          createdAt: account.createdAt,
        }),
      ),
    );
  });

  fastify.get<{ Params: { reference: string } }>(
    `${API}/virtual-bank-account/:reference`,
    async (request, reply) => {
      authenticate(request);
      const { items } = await storage.dedicatedAccounts.list({ provider: PROVIDER, limit: 500 });
      const account = items.find(
        (row) =>
          row.metadata.account_reference === request.params.reference ||
          row.accountNumber === request.params.reference,
      );
      if (!account) {
        throw new PayboxError(
          'not_found',
          `No virtual account found for "${request.params.reference}".`,
        );
      }
      const customer = await storage.customers.byId(account.customerId);
      return reply.send(
        ok(
          'Virtual bank account retrieved successfully',
          serializeVirtualAccount({
            accountReference: String(account.metadata.account_reference ?? account.accountNumber),
            accountNumber: account.accountNumber,
            accountName: account.accountName,
            bankName: account.bankName,
            bankCode: '000',
            currency: account.currency,
            customer: {
              name: [customer?.firstName, customer?.lastName].filter(Boolean).join(' ') || null,
              email: customer?.email ?? null,
            },
            createdAt: account.createdAt,
          }),
        ),
      );
    },
  );

  /**
   * Kora's own sandbox endpoint for funding a virtual account.
   *
   * `/virtual-bank-account/sandbox/credit` is in Kora's published collection:
   * money arriving in a virtual account originates with the payer's bank, so
   * there is no other way to test the inbound rail.
   */
  fastify.post(`${API}/virtual-bank-account/sandbox/credit`, async (request, reply) => {
    authenticate(request);
    const body = creditVirtualAccountSchema.parse(request.body);
    const currency = assertCurrency(body.currency ?? 'NGN');

    const account = await storage.dedicatedAccounts.byAccountNumber(
      PROVIDER,
      body.account_number,
    );
    if (!account) {
      throw new PayboxError('not_found', `No virtual account ${body.account_number}.`);
    }

    const payment = await engine.createPayment({
      provider: PROVIDER,
      amount: body.amount,
      currency,
      customerId: account.customerId,
      paymentMethod: 'bank_transfer',
      paymentMethodDetails: {
        account_number: account.accountNumber,
        account_name: account.accountName,
        bank_name: account.bankName,
      },
      metadata: { virtual_account: account.accountNumber },
      status: 'processing',
    });
    const settled = await simulator.apply(payment.id, 'success');

    return reply.send(ok('Virtual bank account credited', await decorate(settled)));
  });

  /* ---------------------------- verification ---------------------------- */

  fastify.post(`${API}/misc/banks/resolve`, async (request, reply) => {
    authenticate(request);
    const body = resolveBankSchema.parse(request.body);
    // Synthetic: the emulator resolves no real account at any real bank.
    return reply.send(
      ok('Account resolved successfully', {
        account_number: body.account,
        account_name: 'PAYBOX TEST ACCOUNT',
        bank_code: body.bank,
        bank_name: 'PAYBOX TEST BANK',
      }),
    );
  });

  /* ---------------------------------------------------------------- *
   * Cursor pagination
   *
   * Kora pages by an opaque `pointer` on each row rather than by offset:
   * `starting_after` names the row to resume from. Implementing it properly
   * matters because a client that stores a pointer and comes back later must
   * find the same place -- so the pointer is derived from the row's canonical
   * id, not from its position.
   * ---------------------------------------------------------------- */

  /** A stable, opaque cursor for one row. */
  function pointerFor(id: string): string {
    return koraRef('PTR', id).replace('KPY-PTR-', 'cur_');
  }

  function paginate<T extends { id: string }>(
    rows: readonly T[],
    query: { limit: number; starting_after?: string | undefined },
  ): { page: T[]; hasMore: boolean } {
    let start = 0;
    if (query.starting_after) {
      const at = rows.findIndex((row) => pointerFor(row.id) === query.starting_after);
      // An unknown pointer starts from the beginning rather than erroring: a
      // stale cursor should degrade, not break a client's sync loop.
      if (at >= 0) start = at + 1;
    }
    const window = rows.slice(start);
    return { page: window.slice(0, query.limit), hasMore: window.length > query.limit };
  }

  /* ------------------------------ listing ------------------------------ */

  fastify.get<{ Querystring: Record<string, string> }>(`${API}/pay-ins`, async (request, reply) => {
    authenticate(request);
    const query = koraListQuerySchema.parse(request.query);
    const { items } = await storage.payments.list({ provider: PROVIDER, limit: 1000 });
    const { page, hasMore } = paginate(items, query);

    const payins = await Promise.all(
      page.map(async (payment) => ({
        pointer: pointerFor(payment.id),
        ...(await decorate(payment)),
        date_created: payment.createdAt,
      })),
    );
    return reply.send(ok('Transactions retrieved successfully', { has_more: hasMore, payins }));
  });

  fastify.get<{ Querystring: Record<string, string> }>(`${API}/payouts`, async (request, reply) => {
    authenticate(request);
    const query = koraListQuerySchema.parse(request.query);
    const { items } = await storage.transfers.list({ limit: 1000 });
    const mine = items.filter((row) => row.provider === PROVIDER);
    const { page, hasMore } = paginate(mine, query);

    return reply.send(
      ok('Transactions retrieved successfully', {
        has_more: hasMore,
        payouts: page.map((transfer) => ({
          pointer: pointerFor(transfer.id),
          ...serializePayout(transfer),
          payment_destination: String(transfer.metadata.type ?? 'bank_account'),
          customer_name: transfer.recipientName,
        })),
      }),
    );
  });

  /* ------------------------------ balances ------------------------------ */

  /**
   * Balances per currency.
   *
   * `pending_balance` is always 0: paybox settles instantly, so there is no
   * window in which money is collected but unavailable. docs/kora.md says so
   * rather than inventing a plausible pending figure a developer might build
   * a "wait for funds" flow around.
   */
  fastify.get(`${API}/balances`, async (request, reply) => {
    authenticate(request);
    const currencies = await storage.ledger.currencies(PROVIDER, null);
    const seen = currencies.length > 0 ? currencies : ['NGN'];

    const data: Record<string, { pending_balance: number; available_balance: number }> = {};
    for (const currency of [...new Set(seen)].sort()) {
      data[currency] = {
        pending_balance: 0,
        available_balance: Number(
          ((await engine.getBalance(PROVIDER, currency, null)) / 100).toFixed(2),
        ),
      };
    }
    return reply.send(ok('success', data));
  });

  /**
   * Balance history.
   *
   * The append-only ledger, in Kora's shape. `balance_before` and
   * `balance_after` are computed by folding forward from the opening float --
   * the same fold the balance itself is, which is why the two can never
   * disagree.
   */
  fastify.get<{ Querystring: Record<string, string> }>(
    `${API}/balances/history`,
    async (request, reply) => {
      authenticate(request);
      const query = koraListQuerySchema.parse(request.query);
      const { items } = await storage.ledger.list({ provider: PROVIDER, limit: 1000 });

      // The repository returns newest first; the running balance has to be
      // computed oldest first, so it is folded and then reversed back.
      const oldestFirst = [...items].reverse();
      const opening = (await engine.getBalance(PROVIDER, 'NGN', null)) -
        oldestFirst.reduce(
          (sum, entry) => sum + (entry.direction === 'credit' ? entry.amount : -entry.amount),
          0,
        );

      let running = opening;
      const withBalances = oldestFirst.map((entry) => {
        const before = running;
        running += entry.direction === 'credit' ? entry.amount : -entry.amount;
        return {
          id: entry.id,
          pointer: pointerFor(entry.id),
          amount: majorString(entry.amount),
          currency: entry.currency,
          balance_before: majorString(before),
          balance_after: majorString(running),
          date: entry.createdAt,
          description: entry.reason,
          direction: entry.direction,
          source: entry.reason,
          source_reference: entry.resourceId,
        };
      });

      const { page, hasMore } = paginate(withBalances.reverse(), query);
      return reply.send(
        ok('Balance history retrieved successfully', { has_more: hasMore, history: page }),
      );
    },
  );

  /* ---------------------------- bulk payouts ---------------------------- */

  /**
   * A batch of payouts under one reference.
   *
   * Each entry becomes a real transfer, so each reserves against the balance
   * individually and each can fail on its own -- which is the behaviour a
   * merchant has to handle. A batch is not an atomic unit at Kora and is not
   * one here.
   */
  fastify.post(`${API}/transactions/disburse/bulk`, async (request, reply) => {
    authenticate(request);
    const body = bulkDisburseSchema.parse(request.body);
    const currency = assertCurrency(body.currency ?? 'NGN');

    let total = 0;
    for (const payout of body.payouts) {
      const isBank = payout.type === 'bank_account';
      await engine.createTransfer({
        provider: PROVIDER,
        amount: payout.amount,
        currency,
        reference: payout.reference,
        recipientAccount: isBank
          ? (payout.bank_account?.account_number ?? payout.bank_account?.account ?? null)
          : (payout.mobile_money?.mobile_number ?? null),
        recipientBankCode: isBank
          ? (payout.bank_account?.bank_code ?? payout.bank_account?.bank ?? null)
          : (payout.mobile_money?.operator ?? null),
        recipientName: payout.customer?.name ?? null,
        reason: payout.narration ?? null,
        status: 'processing',
        metadata: {
          type: payout.type,
          batch_reference: body.batch_reference,
          ...(payout.customer?.email ? { email: payout.customer.email } : {}),
        },
      });
      total += payout.amount;
    }

    return reply.send(
      ok('Bulk payout initiated successfully', {
        status: 'pending',
        total_chargeable_amount: Number((total / 100).toFixed(2)),
        merchant_bears_cost: body.merchant_bears_cost ?? false,
        currency,
        reference: body.batch_reference,
        description: body.description ?? null,
        created_at: clock.nowISO(),
      }),
    );
  });

  async function batchTransfers(batchReference: string) {
    const { items } = await storage.transfers.list({ limit: 1000 });
    const batch = items.filter(
      (row) => row.provider === PROVIDER && row.metadata.batch_reference === batchReference,
    );
    if (batch.length === 0) {
      throw new PayboxError('not_found', `No bulk payout batch "${batchReference}".`);
    }
    return batch;
  }

  fastify.get<{ Params: { reference: string } }>(
    `${API}/transactions/bulk/:reference/payout`,
    async (request, reply) => {
      authenticate(request);
      const batch = await batchTransfers(request.params.reference);
      return reply.send(
        ok('Payouts retrieved successfully', {
          data: batch.map((transfer) => ({
            ...serializePayout(transfer),
            batch_reference: request.params.reference,
            type: String(transfer.metadata.type ?? 'bank_account'),
          })),
        }),
      );
    },
  );

  fastify.get<{ Params: { reference: string } }>(
    `${API}/transactions/bulk/:reference`,
    async (request, reply) => {
      authenticate(request);
      const batch = await batchTransfers(request.params.reference);
      const count = (predicate: (status: string) => boolean) =>
        batch.filter((transfer) => predicate(transfer.status)).length;

      const failed = count((status) => status === 'failed' || status === 'cancelled');
      const successful = count((status) => status === 'successful');
      const processing = count((status) => status === 'processing');
      const pending = batch.length - failed - successful - processing;

      return reply.send(
        ok('Bulk transaction retrieved successfully', {
          amount: majorString(batch.reduce((sum, transfer) => sum + transfer.amount, 0)),
          currency: batch[0]!.currency,
          reference: request.params.reference,
          // `complete` only once nothing is still in flight.
          status: processing + pending === 0 ? 'complete' : 'pending',
          failed_transactions: failed,
          successful_transactions: successful,
          pending_transactions: pending,
          processing_transactions: processing,
        }),
      );
    },
  );

  /* ------------------------------- misc ------------------------------- */

  /**
   * Bank and mobile-money-operator lists.
   *
   * Real codes, so a payout payload copied from a developer's own code works
   * here unchanged. Nothing is resolved against a real institution (spec §29).
   */
  const BANKS: Record<string, { name: string; slug: string; code: string; country: string }[]> = {
    NG: [
      { name: 'Access Bank', slug: 'access', code: '044', country: 'NG' },
      { name: 'Guaranty Trust Bank', slug: 'gtb', code: '058', country: 'NG' },
      { name: 'Zenith Bank', slug: 'zenith', code: '057', country: 'NG' },
      { name: 'United Bank for Africa', slug: 'uba', code: '033', country: 'NG' },
    ],
    GH: [
      { name: 'Ghana Commercial Bank', slug: 'gcb', code: 'GH010100', country: 'GH' },
      { name: 'Absa Bank Ghana', slug: 'absa-gh', code: 'GH020100', country: 'GH' },
    ],
    KE: [{ name: 'Kenya Commercial Bank', slug: 'kcb', code: '01', country: 'KE' }],
  };

  const OPERATORS: Record<string, { name: string; slug: string; country: string; code: string; min: number; max: number }[]> = {
    GH: [
      { name: 'MTN', slug: 'mtn-gh', country: 'GH', code: '0003', min: 1, max: 1_000_000 },
      { name: 'VODAFONE', slug: 'vodafone-gh', country: 'GH', code: '0004', min: 1, max: 1_000_000 },
    ],
    KE: [
      { name: 'SAFARICOM', slug: 'safaricom-ke', country: 'KE', code: '0001', min: 10, max: 70_000 },
      { name: 'AIRTEL', slug: 'airtel-ke', country: 'KE', code: '0002', min: 10, max: 1_000_000 },
    ],
  };

  fastify.get<{ Querystring: { countryCode?: string } }>(
    `${API}/misc/banks`,
    async (request, reply) => {
      authenticate(request);
      const country = (request.query.countryCode ?? 'NG').toUpperCase();
      const banks = BANKS[country];
      if (!banks) {
        throw new PayboxError(
          'not_found',
          `paybox has no bank list for "${country}". Available: ${Object.keys(BANKS).join(', ')}.`,
        );
      }
      return reply.send(ok('Successful', banks));
    },
  );

  fastify.get<{ Querystring: { countryCode?: string } }>(
    `${API}/misc/mobile-money`,
    async (request, reply) => {
      authenticate(request);
      const country = (request.query.countryCode ?? 'GH').toUpperCase();
      const operators = OPERATORS[country];
      if (!operators) {
        throw new PayboxError(
          'not_found',
          `paybox has no mobile-money operators for "${country}". ` +
            `Available: ${Object.keys(OPERATORS).join(', ')}.`,
        );
      }
      return reply.send(ok('Successful', operators));
    },
  );

  /* --------------------------- the hosted page --------------------------- */

  /**
   * Emulator-only: the pages a payer is sent to for a 3-D Secure card or a
   * telco-hosted mobile-money step. Kora's own are at checkout.korapay.com
   * and on the telco's site. The 3-D Secure page takes Kora's published OTP
   * (1234); the telco page approves or declines. Both then send the payer to
   * the charge's `redirect_url`, as Kora does, or show the outcome.
   */
  const stepPage = (title: string, body: string) =>
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${title}</title><style>body{font:16px system-ui,sans-serif;max-width:28rem;margin:2rem auto;padding:0 1rem}input{display:block;width:100%;padding:.4rem;margin:.5rem 0}button{margin:.5rem .5rem 0 0;padding:.5rem 1rem}.paybox{font-size:.8rem;color:#666}</style></head><body><h1>${title}</h1>${body}<p class="paybox">paybox's test page. No card or wallet is charged.</p></body></html>`;

  async function stepCharge(ref: string, step: Step) {
    const payment = await loadPayment(ref);
    const flow = await flows.get(payment.id);
    if (!flow || currentStep(flow) !== step || payment.status !== 'requires_action') return null;
    return { payment, flow };
  }

  async function leave(reply: import('fastify').FastifyReply, payment: Payment) {
    const settled = (await storage.payments.byId(payment.id)) ?? payment;
    if (settled.callbackUrl) {
      const target = new URL(settled.callbackUrl);
      target.searchParams.set('reference', settled.reference);
      return reply.redirect(target.toString(), 302);
    }
    return reply
      .type('text/html')
      .send(stepPage(settled.status === 'successful' ? 'Payment complete' : 'Payment failed', ''));
  }

  fastify.get<{ Params: { ref: string } }>('/charge-card/3ds/:ref', async (request, reply) => {
    const found = await stepCharge(request.params.ref, '3DS');
    if (!found) return reply.status(410).type('text/html').send(stepPage('This step is no longer open.', ''));
    return reply
      .type('text/html')
      .send(
        stepPage(
          'Verify your card',
          `<form method="post"><label>OTP<input name="otp" autocomplete="one-time-code"></label><button>Submit</button></form>`,
        ),
      );
  });

  fastify.post<{ Params: { ref: string }; Body: { otp?: string } }>(
    '/charge-card/3ds/:ref',
    async (request, reply) => {
      const found = await stepCharge(request.params.ref, '3DS');
      if (!found) return reply.status(410).type('text/html').send(stepPage('This step is no longer open.', ''));
      const result = await answer(found.payment, found.flow, (request.body?.otp ?? '') === found.flow.threeDsOtp);
      const settled = (await storage.payments.byId(found.payment.id)) ?? found.payment;
      if (settled.status === 'requires_action') {
        return reply
          .type('text/html')
          .send(
            stepPage(
              'Verify your card',
              `<p>${String((result.data as { message?: string }).message ?? 'Try again.')}</p><form method="post"><label>OTP<input name="otp"></label><button>Submit</button></form>`,
            ),
          );
      }
      return leave(reply, settled);
    },
  );

  fastify.get<{ Params: { ref: string } }>('/mobile-money/redirect/:ref', async (request, reply) => {
    const found = await stepCharge(request.params.ref, 'REDIRECT');
    if (!found) return reply.status(410).type('text/html').send(stepPage('This step is no longer open.', ''));
    return reply
      .type('text/html')
      .send(
        stepPage(
          'Approve on your network',
          `<form method="post"><button name="decision" value="approve">Approve</button><button name="decision" value="decline">Decline</button></form>`,
        ),
      );
  });

  fastify.post<{ Params: { ref: string }; Body: { decision?: string } }>(
    '/mobile-money/redirect/:ref',
    async (request, reply) => {
      const found = await stepCharge(request.params.ref, 'REDIRECT');
      if (!found) return reply.status(410).type('text/html').send(stepPage('This step is no longer open.', ''));
      const settled =
        request.body?.decision === 'approve'
          ? await finish(found.payment, found.flow)
          : await simulator.apply(found.payment.id, 'customer_rejected');
      await flows.put(found.payment.id, { ...found.flow, index: found.flow.index + 1 });
      return leave(reply, settled);
    },
  );

  fastify.get<{ Params: { ref: string } }>('/checkout/:ref', async (request, reply) => {
    const payment = await loadPayment(request.params.ref);
    if (payment.status !== 'pending' && payment.status !== 'created') {
      return reply.type('text/html').send(
        renderKoraResult({
          payment,
          redirectUrl: payment.callbackUrl,
          message: 'This payment has already been submitted.',
        }),
      );
    }
    return reply.type('text/html').send(
      renderKoraCheckout({
        payment,
        reference: payment.reference,
        basePath: options.basePath,
      }),
    );
  });

  fastify.post<{ Params: { ref: string } }>('/checkout/:ref/pay', async (request, reply) => {
    const payment = await loadPayment(request.params.ref);
    const body = checkoutPaySchema.parse(request.body ?? {});
    const masked = maskInstrument(body.card_number);

    const started = await engine.transitionPayment(payment.id, 'processing', {
      paymentMethod: 'card',
      paymentMethodDetails: {
        ...masked,
        exp_month: body.exp_month ?? null,
        exp_year: body.exp_year ?? null,
      },
    });
    await scheduleOutcome(started, body.card_number);

    return reply.type('text/html').send(
      renderKoraResult({
        payment: started,
        redirectUrl: started.callbackUrl,
        message: 'Your payment is being processed.',
      }),
    );
  });

};

/** Convenience for tests that want the plugin on a bare Fastify. */
export async function registerKora(
  fastify: FastifyInstance,
  options: KoraPluginOptions,
): Promise<void> {
  await fastify.register(koraPlugin, { ...options, prefix: options.basePath });
}
