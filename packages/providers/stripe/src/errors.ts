import { PayboxError, type ErrorCode } from '@paybox/shared';

/**
 * Canonical error -> Stripe wire format (spec §30).
 *
 * Stripe answers with `{ error: { type, code, message, param, ... } }`, where
 * `type` is one of four values. Verified against `stripe/openapi`
 * `openapi/spec3.json` schema `api_errors`, read 2026-08-28.
 *
 * Mapping lives here, not in the engine, so the engine never learns what a
 * Stripe error looks like -- the same rule that keeps Paystack's
 * `{status:false,message}` out of core.
 */
export type StripeErrorType =
  | 'api_error'
  | 'card_error'
  | 'idempotency_error'
  | 'invalid_request_error';

interface StripeErrorShape {
  type: StripeErrorType;
  /** Stripe's own `code`, which is not the canonical one. */
  code?: string;
  /** Only on card errors: the issuer's reason. */
  declineCode?: string;
  httpStatus: number;
}

/**
 * How each canonical code surfaces.
 *
 * Card errors are HTTP 402 at Stripe -- not 200 as at Paystack, and not 400.
 * That difference is the whole reason this mapping is per-adapter.
 */
const ERRORS: Partial<Record<ErrorCode, StripeErrorShape>> = {
  authentication_failed: { type: 'invalid_request_error', httpStatus: 401 },
  not_found: { type: 'invalid_request_error', code: 'resource_missing', httpStatus: 404 },
  validation_failed: { type: 'invalid_request_error', code: 'parameter_invalid', httpStatus: 400 },
  invalid_request: { type: 'invalid_request_error', httpStatus: 400 },
  unsupported_currency: {
    type: 'invalid_request_error',
    code: 'currency_not_supported',
    httpStatus: 400,
  },
  duplicate_reference: {
    type: 'invalid_request_error',
    code: 'resource_already_exists',
    httpStatus: 400,
  },
  idempotency_conflict: { type: 'idempotency_error', httpStatus: 400 },
  // No fixed code: which one Stripe uses depends on the object (see
  // stateCodeFor below), and for most objects Stripe documents none.
  invalid_state_transition: { type: 'invalid_request_error', httpStatus: 400 },
  refund_exceeds_amount: {
    type: 'invalid_request_error',
    code: 'charge_already_refunded',
    httpStatus: 400,
  },
  // Card declines are 402 Payment Required, with a decline_code alongside.
  card_declined: {
    type: 'card_error',
    code: 'card_declined',
    declineCode: 'generic_decline',
    httpStatus: 402,
  },
  insufficient_funds: {
    type: 'card_error',
    code: 'card_declined',
    declineCode: 'insufficient_funds',
    httpStatus: 402,
  },
  // The platform's own balance, not a card. Stripe reports this as an
  // invalid_request_error with `balance_insufficient` and HTTP 400 -- a 402
  // here would tell an integration to retry a card that was never involved.
  balance_insufficient: {
    type: 'invalid_request_error',
    code: 'balance_insufficient',
    httpStatus: 400,
  },
  expired_card: { type: 'card_error', code: 'expired_card', httpStatus: 402 },
  authentication_required: {
    type: 'card_error',
    code: 'authentication_required',
    httpStatus: 402,
  },
  authorization_rejected: {
    type: 'card_error',
    code: 'card_declined',
    declineCode: 'transaction_not_allowed',
    httpStatus: 402,
  },
  transaction_timeout: { type: 'api_error', httpStatus: 500 },
  provider_error: { type: 'api_error', httpStatus: 500 },
  network_error: { type: 'api_error', httpStatus: 500 },
  rate_limited: { type: 'invalid_request_error', code: 'rate_limit', httpStatus: 429 },
  unsupported_operation: { type: 'invalid_request_error', httpStatus: 400 },
  safety_violation: { type: 'invalid_request_error', httpStatus: 403 },
};

/**
 * The `code` / `decline_code` pair Stripe reports for a canonical failure.
 *
 * Derived from the canonical code rather than the card number, because a
 * settled payment keeps only masked fragments -- there is deliberately no
 * column that could hold a PAN (spec §29). The same table drives both the
 * error envelope and `last_payment_error` on the intent, so the two can never
 * disagree.
 */
export function stripeFailure(
  canonicalCode: string | null,
): { code: string; declineCode?: string } | null {
  if (!canonicalCode) return null;
  const shape = ERRORS[canonicalCode as ErrorCode];
  if (!shape?.code) return null;
  return shape.declineCode
    ? { code: shape.code, declineCode: shape.declineCode }
    : { code: shape.code };
}

/**
 * A schema rejection, recognised structurally.
 *
 * Detected by shape rather than `instanceof ZodError` because two copies of
 * zod in one dependency tree defeat the prototype check, and the failure mode
 * of getting this wrong is a 500 for what is really a bad request.
 */
export interface SchemaIssue {
  path: (string | number)[];
  code: string;
  message: string;
  /** Set by zod 3; zod 4 reports the absence inside `errors` instead. */
  received?: unknown;
  /** Nested issues, one array per branch of a union. */
  errors?: SchemaIssue[][];
}

export function schemaIssues(error: unknown): SchemaIssue[] | null {
  if (typeof error !== 'object' || error === null) return null;
  const candidate = error as { name?: unknown; issues?: unknown };
  if (candidate.name !== 'ZodError' || !Array.isArray(candidate.issues)) return null;
  return candidate.issues as SchemaIssue[];
}

/** Dotted path of the field a schema issue is about, e.g. `items.0.price`. */
export function issueParam(issue: SchemaIssue | undefined): string | null {
  const path = issue?.path ?? [];
  return path.length > 0 ? path.join('.') : null;
}

/**
 * Whether the field was absent rather than merely wrong.
 *
 * Best-effort, and deliberately checked two ways: zod 3 puts `received` on the
 * issue, while zod 4 reports the absence only inside the per-branch `errors`
 * of a union -- which is exactly the shape a coerced field like `amount`
 * produces. Getting it wrong costs a slightly less precise error code, never
 * the wrong status.
 */
export function issueIsMissing(issue: SchemaIssue | undefined): boolean {
  if (!issue) return false;
  if (issue.received === 'undefined') return true;
  const nested = (issue.errors ?? []).flat();
  return [issue, ...nested].some((entry) => /received undefined/i.test(entry.message ?? ''));
}

export interface StripeErrorResponse {
  status: number;
  body: { error: Record<string, unknown> };
}

/**
 * Stripe's `code` for a request refused because of the object's state.
 *
 * Stripe documents an "unexpected state" code for three objects only
 * (docs.stripe.com/error-codes, read 2026-12-27): `payment_intent_`,
 * `setup_intent_` and `payment_method_unexpected_state`, plus
 * `invoice_not_editable` for editing an invoice's lines once it is no
 * longer a draft. For subscriptions, paying, voiding or finalizing an
 * invoice, Checkout Sessions, payouts and the rest it documents none, and
 * says that only "some API errors include a code", so those refusals carry
 * no `code` rather than one paybox made up. The object is read from the
 * request path, because some of these refusals come from the state machine
 * rather than from a route that could name the code itself.
 */
export function stateCodeFor(path: string | undefined): string | undefined {
  const resource = /^\/(?:stripe\/)?v1\/([a-z_]+)/.exec(path ?? '')?.[1];
  switch (resource) {
    case 'payment_intents':
      return 'payment_intent_unexpected_state';
    case 'setup_intents':
      return 'setup_intent_unexpected_state';
    case 'payment_methods':
      return 'payment_method_unexpected_state';
    // Adding or removing a line on an invoice that is no longer a draft:
    // "The specified invoice can no longer be edited."
    case 'invoiceitems':
      return 'invoice_not_editable';
    default:
      return undefined;
  }
}

export function toStripeError(error: unknown, path?: string): StripeErrorResponse {
  // A malformed request is the client's fault, not the emulator's. Falling
  // through to the 500 below would tell a developer the server broke when
  // their form body was simply wrong -- and send them debugging paybox
  // instead of their own request.
  const issues = schemaIssues(error);
  if (issues) {
    const first = issues[0];
    const param = issueParam(first);
    const missing = issueIsMissing(first);
    return {
      status: 400,
      body: {
        error: {
          type: 'invalid_request_error',
          code: missing ? 'parameter_missing' : 'parameter_invalid',
          message: param
            ? `${missing ? 'Missing required param' : 'Invalid param'}: ${param}.` +
              (first && !missing ? ` ${first.message}` : '')
            : (first?.message ?? 'Invalid request.'),
          ...(param ? { param } : {}),
          paybox_code: 'validation_failed',
        },
      },
    };
  }

  if (error instanceof PayboxError) {
    const found = ERRORS[error.code] ?? {
      type: 'invalid_request_error' as const,
      httpStatus: 400,
    };
    const stateCode = error.code === 'invalid_state_transition' ? stateCodeFor(path) : undefined;
    const shape: StripeErrorShape = stateCode ? { ...found, code: stateCode } : found;
    return {
      status: shape.httpStatus,
      body: {
        error: {
          type: shape.type,
          message: error.message,
          // A route can name Stripe's own code and param where the canonical
          // mapping is too coarse (`parameter_unknown`, version.ts).
          ...(typeof error.details.stripeCode === 'string'
            ? { code: error.details.stripeCode }
            : shape.code
              ? { code: shape.code }
              : {}),
          ...(typeof error.details.stripeParam === 'string'
            ? { param: error.details.stripeParam }
            : {}),
          ...(shape.declineCode ? { decline_code: shape.declineCode } : {}),
          // Stripe puts the charge that failed on the error itself, so an
          // integration can look up the attempt without parsing the message.
          ...(typeof error.details.stripeCharge === 'string'
            ? { charge: error.details.stripeCharge }
            : {}),
          ...(typeof error.details.stripePaymentIntent === 'string'
            ? { payment_intent: error.details.stripePaymentIntent }
            : {}),
          // The canonical code, so an emulator-specific rejection is
          // distinguishable from a genuine Stripe-shaped one.
          paybox_code: error.code,
          ...(Object.keys(error.details).length > 0 ? { paybox_details: error.details } : {}),
        },
      },
    };
  }

  const message = error instanceof Error ? error.message : 'Unexpected error';
  return { status: 500, body: { error: { type: 'api_error', message } } };
}
