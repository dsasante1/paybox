import type { CoverageManifest } from '@paybox/shared';

/**
 * What the WeWire adapter actually serves (spec §31).
 *
 * Kept in step with the router by `tests/coverage-drift.test.ts`, which fails
 * if this list and the registered routes disagree in either direction. The
 * prose -- why something is partial, what differs from the real provider --
 * lives in `docs/wewire.md`.
 */
export const WEWIRE_COVERAGE: CoverageManifest = {
  id: 'wewire',
  label: 'WeWire',
  basePath: '/wewire',
  docs: 'docs/wewire.md',
  entries: [
    /* transactions */
    {
      method: 'POST',
      path: '/v1/transactions/initiate-payout',
      status: 'partial',
      note: 'Supporting documents are counted, not stored. Fees are zero.',
    },
    { method: 'GET', path: '/v1/transactions', status: 'compatible' },
    { method: 'GET', path: '/v1/transactions/:transactionId', status: 'compatible' },

    /* wallets */
    {
      method: 'GET',
      path: '/v1/wallets',
      status: 'partial',
      note: 'WeWire publishes no example body for this endpoint; the shape is inferred.',
    },
    { method: 'GET', path: '/v1/subcustomers/:subCustomerId/wallets', status: 'partial' },

    /* rates */
    {
      method: 'GET',
      path: '/v1/rates',
      status: 'partial',
      note: 'A fixed table, not market data. Determinism forbids a moving rate.',
    },
    { method: 'GET', path: '/v1/rates/:pair', status: 'partial' },
    {
      method: 'POST',
      path: '/v1/rates/conversion/preview',
      status: 'partial',
      note: 'Fee is always zero: paybox models no pricing.',
    },

    /* beneficiaries */
    { method: 'POST', path: '/v1/beneficiaries', status: 'compatible' },
    { method: 'GET', path: '/v1/beneficiaries', status: 'compatible' },
    { method: 'GET', path: '/v1/beneficiaries/:beneficiaryId', status: 'compatible' },
    { method: 'PATCH', path: '/v1/beneficiaries/:beneficiaryId', status: 'compatible' },
    {
      method: 'DELETE',
      path: '/v1/beneficiaries/:beneficiaryId',
      status: 'partial',
      note: 'Soft delete: accounts survive so historical payouts still resolve.',
    },
    { method: 'GET', path: '/v1/beneficiaries/:beneficiaryId/accounts', status: 'compatible' },
    { method: 'POST', path: '/v1/beneficiaries/:beneficiaryId/accounts', status: 'compatible' },
    {
      method: 'GET',
      path: '/v1/beneficiaries/:beneficiaryId/accounts/:accountId',
      status: 'compatible',
    },

    /* sub-customers */
    {
      method: 'POST',
      path: '/v1/subcustomers',
      status: 'compatible',
      note: 'Created DRAFT, as at WeWire. providers.wewire.autoApproveSubCustomers approves at creation.',
    },
    { method: 'GET', path: '/v1/subcustomers', status: 'compatible' },
    { method: 'GET', path: '/v1/subcustomers/:subCustomerId', status: 'compatible' },
    { method: 'PATCH', path: '/v1/subcustomers/:subCustomerId/archive', status: 'compatible' },

    /* sub-customer KYC */
    {
      method: 'POST',
      path: '/v1/subcustomers/:subCustomerId/kyc',
      status: 'partial',
      note: 'Files are checked (type, size) and not kept. An individual is decided with the emulator-only decision route, as WeWire leaves it to a person.',
    },
    {
      method: 'GET',
      path: '/v1/subcustomers/:subCustomerId/kyc-link',
      status: 'partial',
      note: "The link opens paybox's page, which stands in for ID capture, liveness and EDD.",
    },
    {
      method: 'GET',
      path: '/v1/subcustomers/:subCustomerId/kyc-requirements',
      status: 'partial',
      note: "Document group names are paybox's; WeWire publishes the types, not the groups.",
    },
    { method: 'POST', path: '/v1/subcustomers/:subCustomerId/documents', status: 'compatible' },
    { method: 'POST', path: '/v1/subcustomers/:subCustomerId/kyc/submit', status: 'compatible' },
    { method: 'POST', path: '/v1/subcustomers/:subCustomerId/beneficial-owners', status: 'compatible' },
    { method: 'GET', path: '/v1/subcustomers/:subCustomerId/beneficial-owners', status: 'compatible' },
    {
      method: 'GET',
      path: '/v1/subcustomers/:subCustomerId/beneficial-owners/:ownerId',
      status: 'compatible',
    },
    {
      method: 'PATCH',
      path: '/v1/subcustomers/:subCustomerId/beneficial-owners/:ownerId',
      status: 'compatible',
    },
    {
      method: 'DELETE',
      path: '/v1/subcustomers/:subCustomerId/beneficial-owners/:ownerId',
      status: 'compatible',
    },

    /* virtual accounts */
    {
      method: 'POST',
      path: '/v1/subcustomers/:subCustomerId/accounts/request',
      status: 'partial',
      note: 'USD, GHS and the location rules are enforced; the higher-risk-jurisdiction extras for EUR/GBP issued OTHER are not.',
    },
    { method: 'GET', path: '/v1/subcustomers/:subCustomerId/accounts', status: 'compatible' },
    { method: 'GET', path: '/v1/subcustomers/:subCustomerId/accounts/:accountId', status: 'compatible' },
    {
      method: 'PATCH',
      path: '/v1/subcustomers/:subCustomerId/accounts/:accountId/suspend',
      status: 'compatible',
    },
    {
      method: 'PATCH',
      path: '/v1/subcustomers/:subCustomerId/accounts/:accountId/reactivate',
      status: 'compatible',
    },
    {
      method: 'POST',
      path: '/v1/subcustomers/:subCustomerId/accounts/:accountId/simulate-deposit',
      status: 'partial',
      note: "WeWire's own sandbox endpoint. Its response body is unpublished; paybox's carries the transactionId.",
    },

    /* africa (ghana corridor) */
    { method: 'POST', path: '/v1/collections', status: 'compatible' },
    { method: 'POST', path: '/v1/disbursements', status: 'compatible' },
    {
      method: 'GET',
      path: '/v1/account-lookup',
      status: 'partial',
      note: 'The name is derived from the number, not looked up at an operator.',
    },

    /* emulator-only */
    {
      method: 'POST',
      path: '/paybox/wallets/credit',
      status: 'emulator-only',
      note: 'WeWire funds a wallet by someone paying into a virtual account. Without this a fresh emulator has no balance and every payout fails.',
    },
    {
      method: 'POST',
      path: '/paybox/subcustomers/:subCustomerId/kyc-decision',
      status: 'emulator-only',
      note: 'Decides a review (and an individual\'s EDD) the way "your WeWire contact" does in the sandbox.',
    },
    {
      method: 'GET',
      path: '/paybox/kyc/:subCustomerId',
      status: 'emulator-only',
      note: 'The hosted KYC page kyc-link opens.',
    },
    { method: 'POST', path: '/paybox/kyc/:subCustomerId', status: 'emulator-only' },
    {
      method: 'GET',
      path: '/paybox/beneficial-owners/:ownerId/verify',
      status: 'emulator-only',
      note: "A sole proprietor's hosted verification step.",
    },
    { method: 'POST', path: '/paybox/beneficial-owners/:ownerId/verify', status: 'emulator-only' },
    {
      method: 'GET',
      path: '/paybox/ghana-codes',
      status: 'emulator-only',
      note: 'WeWire publishes these as a reference page, not an endpoint.',
    },
  ],
};
