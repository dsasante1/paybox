import type { CoverageManifest } from '@paybox/shared';

/**
 * What the Quid Payments adapter actually serves (spec §31).
 *
 * Generated from the routes the plugin registers and kept in step by
 * `tests/coverage-drift.test.ts`, which fails if this list and the router
 * disagree in either direction. That is what makes the coverage table in
 * `docs/quiddpay.md` a contract rather than a promise: a route added without an
 * entry here, or an entry left behind after a route is removed, breaks the
 * build.
 *
 * The *prose* in that file -- why something is partial, what differs from the
 * real provider -- stays in Markdown, where it belongs.
 */
export const QUIDDPAY_COVERAGE: CoverageManifest = {
  id: 'quiddpay',
  label: 'Quid Payments',
  basePath: '/quiddpay',
  docs: 'docs/quiddpay.md',
  entries: [
    { method: 'POST', path: '/api/v1/sessions', status: 'compatible' },
    { method: 'GET', path: '/api/v1/sessions/:reference', status: 'compatible' },
    { method: 'POST', path: '/api/v1/invoice-lines', status: 'compatible' },
    { method: 'GET', path: '/api/v1/invoice-lines', status: 'partial', note: 'Requires invoice_ref; no paging.' },
    { method: 'POST', path: '/api/v1/revenue-lines', status: 'compatible' },
    { method: 'GET', path: '/api/v1/revenue-lines', status: 'partial', note: 'No paging or filtering.' },
    { method: 'GET', path: '/api/v1/checkout/options', status: 'partial' },
    { method: 'GET', path: '/api/v1/checkout/sessions/:reference', status: 'compatible' },
    { method: 'GET', path: '/api/v1/checkout/sessions/:reference/quote', status: 'partial', note: 'No surcharges.' },
    { method: 'GET', path: '/api/v1/checkout/sessions/:reference/bank-transfer-banks', status: 'partial' },
    { method: 'POST', path: '/api/v1/checkout/sessions/:reference/momo-account-verification', status: 'partial' },
    { method: 'POST', path: '/api/v1/checkout/sessions/:reference/provider-attempts', status: 'compatible' },
    {
      method: 'GET',
      path: '/api/v1/checkout/sessions/:reference/provider-attempts/:attemptReference',
      status: 'compatible',
    },
    {
      method: 'POST',
      path: '/api/v1/checkout/sessions/:reference/provider-attempts/:attemptReference/authorize',
      status: 'compatible',
    },
    {
      method: 'POST',
      path: '/api/v1/checkout/sessions/:reference/provider-attempts/:attemptReference/resend',
      status: 'partial',
      note: 'Echoes the attempt; no new prompt is generated.',
    },
    {
      method: 'POST',
      path: '/api/v1/checkout/sessions/:reference/provider-attempts/:attemptReference/payment-declarations',
      status: 'compatible',
    },
    { method: 'GET', path: '/api/v1/checkout/sessions/:reference/receipt', status: 'compatible' },
    { method: 'PUT', path: '/api/v1/checkout/sessions/:reference/receipt-email', status: 'partial', note: 'No mail is sent.' },
    { method: 'POST', path: '/api/v1/checkout/cash-slips', status: 'compatible' },
    { method: 'POST', path: '/api/v1/test/payment-attempts/:reference/simulate', status: 'compatible' },
    { method: 'GET', path: '/api/v1/payouts/capabilities', status: 'partial' },
    { method: 'GET', path: '/api/v1/payouts/balance', status: 'compatible' },
    { method: 'POST', path: '/api/v1/payouts/recipients', status: 'compatible' },
    { method: 'GET', path: '/api/v1/payouts/recipients', status: 'compatible' },
    { method: 'GET', path: '/api/v1/payouts/recipients/:recipientId', status: 'compatible' },
    { method: 'DELETE', path: '/api/v1/payouts/recipients/:recipientId', status: 'compatible' },
    { method: 'PATCH', path: '/api/v1/payouts/recipients/:recipientId', status: 'compatible' },
    { method: 'GET', path: '/api/v1/payouts/recipient-groups', status: 'compatible' },
    { method: 'POST', path: '/api/v1/payouts/recipient-groups', status: 'compatible' },
    { method: 'PATCH', path: '/api/v1/payouts/recipient-groups/:groupId', status: 'compatible' },
    { method: 'POST', path: '/api/v1/payouts/recipient-groups/:groupId/archive', status: 'compatible' },
    { method: 'GET', path: '/api/v1/payouts/pricing', status: 'partial', note: "paybox's flat test schedule; Quid publishes no prices." },
    { method: 'GET', path: '/api/v1/payout-batches', status: 'compatible' },
    { method: 'POST', path: '/api/v1/payout-batches', status: 'compatible' },
    { method: 'GET', path: '/api/v1/payout-batches/:batchId', status: 'compatible' },
    { method: 'POST', path: '/api/v1/payout-batches/:batchId/versions', status: 'compatible' },
    { method: 'GET', path: '/api/v1/payout-batches/:batchId/quote', status: 'compatible' },
    { method: 'POST', path: '/api/v1/payout-batches/:batchId/submit', status: 'partial', note: 'Test only: a submitted batch is paid at once; no approvals.' },
    { method: 'POST', path: '/api/v1/payout-batches/:batchId/cancel', status: 'compatible' },
    { method: 'POST', path: '/api/v1/payout-batches/:batchId/replacement', status: 'compatible' },
    { method: 'GET', path: '/api/v1/payout-batches/:batchId/items', status: 'compatible' },
    { method: 'GET', path: '/api/v1/payout-batches/:batchId/export', status: 'partial', note: "paybox's columns." },
    { method: 'GET', path: '/api/v1/payout-batches/decision-operations/:operationId', status: 'partial', note: 'Always 404: an API key cannot decide a batch.' },
    { method: 'GET', path: '/api/v1/payout-imports', status: 'compatible' },
    { method: 'POST', path: '/api/v1/payout-imports', status: 'partial', note: "paybox's CSV columns; Quid's templates are not public." },
    { method: 'GET', path: '/api/v1/payout-imports/:importId', status: 'compatible' },
    { method: 'POST', path: '/api/v1/payout-imports/:importId/selection', status: 'compatible' },
    { method: 'GET', path: '/api/v1/payout-imports/templates/:kind', status: 'partial', note: "paybox's columns." },
    {
      method: 'POST',
      path: '/paybox/payout-imports/:importId/accept',
      status: 'emulator-only',
      note: "Stands in for the second person's acceptance in Quid's dashboard.",
    },
    {
      method: 'POST',
      path: '/paybox/payouts/:payoutId/return',
      status: 'emulator-only',
      note: 'The rail returns a paid payout, in part or in full. Quid has no API for it.',
    },
    { method: 'POST', path: '/api/v1/payouts/recipients/:recipientId/archive', status: 'compatible' },
    { method: 'POST', path: '/api/v1/payouts/recipients/:recipientId/verify', status: 'partial', note: 'Resolves immediately.' },
    { method: 'POST', path: '/api/v1/payouts/quote', status: 'partial', note: 'paybox’s own fee schedule; Quid publishes none.' },
    { method: 'POST', path: '/api/v1/payouts', status: 'compatible' },
    { method: 'GET', path: '/api/v1/payouts', status: 'compatible' },
    { method: 'GET', path: '/api/v1/payouts/:payoutId', status: 'compatible' },
    { method: 'POST', path: '/api/v1/payouts/:payoutId/cancel', status: 'compatible' },
    { method: 'GET', path: '/api/v1/payouts/:payoutId/receipt', status: 'partial', note: 'A generated PDF with no branding.' },
    { method: 'GET', path: '/api/v1/payouts/:payoutId/confirmation', status: 'partial', note: 'A generated PDF with no branding.' },
    { method: 'GET', path: '/checkout/:ref', status: 'emulator-only' },
    {
      method: 'POST',
      path: '/checkout/:ref/pay',
      status: 'emulator-only',
      note: 'The hosted page’s own form. Not provider surface.',
    },
  ],
};
