# WeWire coverage

This file is a **contract, not marketing**. It says exactly what the emulator
implements, what it does differently, and what it does not do at all. If
something is missing from here, assume it is not implemented.

Every shape below was verified against the published documentation at
`docs.wewire.com`, read **2026-08-29**, via the site's own `llms-full.txt`
export. Where WeWire publishes an example response, the adapter reproduces it
field for field; where it does not, this file says so rather than letting a
guess pass as transcription.

**Re-checked 2026-12-04** against `llms-full.txt` as published that day
(sha256 `609b5b45…3b6dc90`), whose per-endpoint OpenAPI fragments now type the
sub-customer API. That API had been reshaped, and paybox follows it: see
[Sub-customers](#sub-customers). Every other endpoint paybox serves is still
documented as before.

Two differences from the fragments remain, both outside the sub-customer API:
the fragments type `POST /v1/beneficiaries` and `POST /v1/beneficiaries/{id}/accounts`
as answering `200` where paybox answers `201`, and they type
`GET /v1/beneficiaries/{id}/accounts` and `GET /v1/subcustomers/{id}/wallets`
as bare arrays where paybox wraps them in the pagination envelope. The prose
does not settle either way, so neither was changed.

**Onboarding added 2026-12-26**, from `llms-full.txt` as published that day
(sha256 `87326b55…`): sub-customer KYC (individual and business), beneficial
owners, documents, hosted KYC links, Enhanced Due Diligence, and virtual
accounts with simulated deposits. See [Sub-customer KYC](#sub-customer-kyc)
and [Virtual accounts](#virtual-accounts).

Base path: `/wewire` — WeWire's own paths already begin `/v1/...`, so an
existing client only changes its host.

## Authentication

WeWire does **not** use a bearer token. The key goes in a `ww-api-key` header,
verbatim, with no prefix. That is reproduced exactly rather than also
accepting `Authorization: Bearer` out of politeness — a client sending the
wrong header should find out here, where the fix is one line.

Keys are `sk_test_` for sandbox and `sk_live_` for production. paybox
generates an `sk_test_local_…` key on first start and prints it in the
startup banner. **A key beginning `sk_live_` is refused with HTTP 403 and this
is not configurable** (spec §29).

## Endpoints

| Endpoint | Status | Notes |
| --- | --- | --- |
| `POST /v1/transactions/initiate-payout` | **Partially compatible** | Full request validation; `supportingDocuments` counted, not stored. Fee is always 0. |
| `GET /v1/transactions` | **Compatible** | All eight filters, `createdAt` descending, WeWire's pagination envelope. |
| `GET /v1/transactions/{transactionId}` | **Compatible** | Resolves payouts, collections and reversals. |
| `GET /v1/wallets` | **Partially compatible** | Shape inferred — see below. |
| `GET /v1/subcustomers/{id}/wallets` | **Partially compatible** | Same caveat. |
| `GET /v1/rates` | **Partially compatible** | A fixed table, not market data — see below. |
| `GET /v1/rates/{pair}` | **Partially compatible** | Accepts `USD-GHS`, or `USD/GHS` with the slash URL-encoded (`USD%2FGHS`). |
| `POST /v1/rates/conversion/preview` | **Partially compatible** | `fee` is always 0. |
| `POST /v1/beneficiaries` | **Compatible** | Real IBAN, BIC, sort-code and ABA checksums. |
| `GET /v1/beneficiaries`, `GET /v1/beneficiaries/{id}` | **Compatible** | |
| `PATCH /v1/beneficiaries/{id}` | **Compatible** | |
| `DELETE /v1/beneficiaries/{id}` | **Partially compatible** | Soft — see below. |
| `GET`/`POST /v1/beneficiaries/{id}/accounts` | **Compatible** | |
| `GET /v1/beneficiaries/{id}/accounts/{accountId}` | **Compatible** | |
| `POST /v1/subcustomers` | **Compatible** | `200`. Created `DRAFT`, as at WeWire; `providers.wewire.autoApproveSubCustomers` approves at creation. |
| `GET /v1/subcustomers` | **Compatible** | Every documented filter. |
| `GET /v1/subcustomers/{id}` | **Compatible** | By id, email or `referenceId`. |
| `PATCH /v1/subcustomers/{id}/archive` | **Compatible** | |
| `POST /v1/subcustomers/{id}/kyc` | **Partially compatible** | Individual: submits for review. Business: saves company details. Files are checked and not kept. |
| `GET /v1/subcustomers/{id}/kyc-link` | **Partially compatible** | Opens paybox's page, not WeWire's capture flow. |
| `GET /v1/subcustomers/{id}/kyc-requirements` | **Partially compatible** | Document group names are paybox's. |
| `POST /v1/subcustomers/{id}/documents` | **Compatible** | `idempotencyKey` honoured. |
| `POST /v1/subcustomers/{id}/kyc/submit` | **Compatible** | `400 BUSINESS_KYC_INCOMPLETE` names what is missing. |
| `POST`/`GET /v1/subcustomers/{id}/beneficial-owners` | **Compatible** | `idempotencyKey` honoured; email unique per sub-customer. |
| `GET`/`PATCH`/`DELETE /v1/subcustomers/{id}/beneficial-owners/{ownerId}` | **Compatible** | |
| `POST /v1/subcustomers/{id}/accounts/request` | **Partially compatible** | USD, EUR, GBP, GHS. See [Virtual accounts](#virtual-accounts) for what is enforced. |
| `GET /v1/subcustomers/{id}/accounts`, `…/accounts/{accountId}` | **Compatible** | |
| `PATCH …/accounts/{accountId}/suspend`, `…/reactivate` | **Compatible** | See the contradiction under [Virtual accounts](#virtual-accounts). |
| `POST …/accounts/{accountId}/simulate-deposit` | **Partially compatible** | WeWire's own sandbox endpoint; its response body is unpublished. |
| `POST /v1/collections` | **Compatible** | Ghana mobile money, `202 Accepted`, published sandbox numbers. |
| `POST /v1/disbursements` | **Compatible** | Ghana mobile money and bank, `202 Accepted`. |
| `GET /v1/account-lookup` | **Partially compatible** | Name is derived, not looked up — see below. |
| `POST /wewire/paybox/wallets/credit` | **Emulator-only** | Fund a wallet. Not WeWire surface. |
| `GET /wewire/paybox/ghana-codes` | **Emulator-only** | WeWire publishes these as a reference page. |
| `POST /wewire/paybox/subcustomers/{id}/kyc-decision` | **Emulator-only** | Decides a review, as "your WeWire contact" does in the sandbox. |
| `GET`/`POST /wewire/paybox/kyc/{id}` | **Emulator-only** | The hosted KYC page `kyc-link` opens. |
| `GET`/`POST /wewire/paybox/beneficial-owners/{ownerId}/verify` | **Emulator-only** | A sole proprietor's hosted verification step. |
| Crypto wallets, sweeping, sub-customer money movement, auto-sweep, supported assets | **Not supported** | |
| `PATCH`/`DELETE` on beneficiary accounts | **Not supported** | Listed in the 2026-12-04 docs. |

## What is faithful, and deliberately so

**The Standard Webhooks specification, including its sharp edge.** WeWire is
the first provider in paybox that does not roll its own signature scheme. It
sends `webhook-id`, `webhook-timestamp` and `webhook-signature: v1,<base64>`,
signs `{id}.{timestamp}.{body}`, and — the part that trips people up — uses
**the base64-decoded portion after `whsec_`** as the HMAC key, not the literal
secret string. All of that is reproduced, along with the five-minute replay
tolerance and multiple space-separated signatures during rotation. Because the
signature covers a timestamp, it is recomputed on every delivery attempt, so a
retry after `paybox time advance 10m` carries a fresh timestamp and a fresh
signature — which is exactly what a consumer's tolerance check needs in order
to be worth testing.

**Per-rail reference validation.** The `reference` on a payout travels to the
receiving bank, so the payment network sets the rules. WeWire publishes both
patterns and the adapter enforces them: SEPA allows 1–140 characters from a
generous set with no leading or trailing space; Faster Payments allows 1–18
characters from a much smaller one. A reference that is fine on EUR and
rejected on GBP is exactly the failure a developer would otherwise discover in
production.

**Real bank-detail checksums.** Beneficiary accounts are validated at write
time, as WeWire documents: IBAN mod-97, BIC format, six-digit sort code with an
eight-digit account number, and the ABA routing number's weighted 3-7-1
checksum. A transposed digit fails here, not at payout time.

**WeWire's published sandbox numbers.** Six Ghana mobile-money numbers drive
deterministic outcomes (`0240000001` succeeds, `0240000002` fails, and so on).
These take priority over paybox's own conventions, because a developer's
existing WeWire sandbox suite then drives the emulator with no changes at all.
The `accountCode` must match the number's network, so a typo cannot silently
inherit a deterministic outcome.

**Two different shapes for the same money.** WeWire's wallet transaction types
`amount` as a JSON number (`2500.00`); its Africa collection and disbursement
objects type it as a string (`"100.00"`). Its API object has `id`,
`settledAt` and `channel: "AUTOMATED_PAYOUT"`; its webhook payload for the
same transaction has `transactionId`, no `settledAt`, `channel: "PAYOUT"`, and
extra `walletId` / `businessId` / `quoteId` / `memo` fields. Both are
transcribed as published. Unifying them would be tidier and wrong — a handler
reading `data.id` needs to find out here that WeWire sends `transactionId`.

**Idempotency is a body field on three endpoints, not a header on all of
them.** WeWire's docs say it supports idempotency on
`POST /v1/transactions/initiate-payout` only, with `idempotencyKey` in the
body; the two Africa endpoints document the same replay semantics on their own
pages. The adapter implements exactly those three. Replaying a key with a
different body is a `409 RESOURCE_ALREADY_EXISTS`, not a cache hit. paybox's
shared idempotency hook reads a header, so it is deliberately **not**
registered for WeWire — the quirk stays in the adapter that has it. Two
requests with one key take turns, so the second replays the first when the
first succeeded (a first request that failed recorded nothing, and the second
runs as new). A request
that died after making its payout or collection but before recording the
response is answered, on retry, with the one it made, and a retry with another
body, or on the other payout endpoint (`initiate-payout` and `disbursements`
share their keys), is the same `409` a recorded key gives. The field order of
a body does not matter to a key recorded by this version; a key recorded by
paybox 0.6.0 replays only for the body in the order it was first sent. The replayed response shows the row's status now,
which may have moved on. A collection and a payout are not checked against
each other: reusing one key for both after a crash makes the second. A payout's
settle job is queued in the same transaction as the payout.

**`balanceBefore` and `balanceAfter` are folded, not stored.** Every wallet
transaction carries them, and they come from the same append-only ledger that
answers `GET /v1/wallets`. The two can therefore never disagree.

**The corridor decides the event name.** The same canonical
`transfer.successful` becomes `disbursement.completed` for a Ghana payout and
`transaction.status_updated` for an offshore one, because those are two
different products with two different payload shapes. The corridor is recorded
on the transfer at creation, so the formatter reads it rather than guessing
from the currency.

## What differs, and why

**FX rates are a fixed table.** WeWire refreshes rates on a 30-minute cycle
from its liquidity providers. paybox cannot: a rate that moved between two runs
would make the same inputs produce different output, and determinism is the one
property this project will not trade away. The mid rates in
`providers/wewire/src/rates.ts` are plausible round numbers, **not market
data**, and the 0.5% spread is a documented stand-in rather than a claim about
WeWire's pricing. Do not use these figures for anything but testing that your
code reads a rate.

**About the "no FX conversion" invariant.** `CLAUDE.md` states that no FX
conversion ever happens in the engine. That still holds. The rate lives in the
adapter, exactly like Paystack's status vocabulary; a cross-currency payout is
recorded as an integer minor-unit amount in the source currency, with the
destination amount and the rate that produced it stored as metadata. The ledger
stays integers end to end and `getBalance` still folds per currency. The
adapter quotes; core only records what was quoted.

**Fees are always zero.** paybox models no pricing for any provider. WeWire's
example responses show a non-zero `fee`, and the adapter returns `0` rather
than inventing a schedule that would be wrong in a way a developer might build
against.

**`GET /v1/wallets` has an inferred shape.** WeWire documents that the endpoint
"returns your business wallets" and that there is one wallet per currency per
holder, but publishes no example body. The fields returned here are the minimum
that statement implies. Treat the shape as unverified.

**`pendingBalance` is always 0.** paybox settles instantly, so there is no
window in which money is collected but unavailable. Reporting a plausible
non-zero figure would invite a "wait for funds" flow that could never complete.

**Account lookup derives the name.** There is no operator to ask, so
`GET /v1/account-lookup` returns a name generated deterministically from the
account number — the same number always resolves to the same name, which is
what makes a test assertable. It is not a real lookup, and a number that WeWire
would reject as non-existent will resolve here.

**A `reference` must be unique per provider.** paybox enforces one payment per
reference for every adapter, so a second collection reusing a reference is a
`409 RESOURCE_ALREADY_EXISTS`. WeWire does not document such a rule — its
`reference` is described as yours, for reconciliation. Send distinct
references, or omit the field and take the generated 16-digit id.

**Deleting a beneficiary is soft.** The accounts survive so that a historical
payout still resolves the destination it was sent to. Rewriting the past is
something an append-only system should never do.

**Sub-customers start `DRAFT` and must pass KYC.** Up to 0.6.0 paybox created
them `APPROVED`, with no KYC lifecycle. They now follow WeWire's
([Sub-customer KYC](#sub-customer-kyc)). A test that only exercises the money
can set `providers.wewire.autoApproveSubCustomers: true`.

**A sub-customer is stored as a canonical subaccount, and a beneficiary as a
canonical customer** whose accounts are transfer recipients. Both are honest
fits for models that already existed — a sub-customer is a party whose balance
the platform holds and settles on its behalf, which is what a subaccount is —
which is why this adapter needed no migration.

**The payout lifecycle diagrams disagree with each other.** WeWire's payout
page shows `PENDING → SUCCESSFUL | FAILED | REVERSED | CANCELLED`; its webhook
page shows `PENDING → PROCESSING → SUCCESSFUL | FAILED | REVERSED`. paybox
follows the webhook version, since it is the one attached to the event a client
actually receives, and passes through `PROCESSING`. Both are recorded here
because the discrepancy is WeWire's, not a paybox choice.

**`POST /v1/transactions/initiate-payout` returns 200.** WeWire's docs show the
response body but never state the status code, unlike the Africa endpoints
which say `202 Accepted` explicitly. 200 is a guess; treat it as unverified.

## Webhooks

| Canonical event | WeWire event | Payload |
| --- | --- | --- |
| `payment.successful` | `collection.completed` | Africa object + `reason: null`, `occurredAt` |
| `payment.failed`, `payment.expired` | `collection.failed` | Africa object + non-null `reason` |
| `transfer.processing` (GH) | `disbursement.initiated` | Africa object |
| `transfer.successful` (GH) | `disbursement.completed` | Africa object |
| `transfer.failed`, `transfer.reversed` (GH) | `disbursement.failed` | Africa object + `reason` |
| `transfer.*` (offshore) | `transaction.status_updated` | Wallet-transaction webhook object |

Onboarding events are recorded under WeWire's own names, with the payloads
WeWire publishes:

| WeWire event | Fires when | Payload |
| --- | --- | --- |
| `subcustomer.kyc_status_updated` | `onboardingStatus` changes | As published, with `feedback` on `RESUBMISSION` |
| `subcustomer.enhanced_kyc_status_updated` | an individual's `enhancedKycStatus` changes | As published, with `previousEnhancedKycStatus` |
| `subcustomer.beneficial_owner.status_updated` | an owner's `status` changes | **paybox's shape**: WeWire publishes none, only that other events carry "resource fields in data". So the owner as the REST API returns it, plus `subCustomerId`, `previousStatus` and `updatedAt`. |
| `virtual_account.status_updated` | every account transition | As published: the account with `accountId` |
| `transaction.pay_in` | a simulated deposit is credited | As published. `senderInfo` is a fixed test sender; `quoteId` is null. |

`transaction.pay_in` fires only for a virtual-account deposit. A Ghana
collection is `collection.completed`, as WeWire sends it.

**Not emitted:** the crypto-wallet, sweep, conversion and
sub-customer-payout events (`subcustomer.wallet.*`, `subcustomer.address.*`,
`subcustomer.deal.*`), because paybox serves none of those resources.

Where a provider does not send something, neither does paybox.

## Errors

WeWire's envelope is `{ success: false, error: { code, message, statusCode } }`,
with a `details` array naming each offending field on a validation failure.
Its docs are explicit that `success` is the single source of truth: *"If
`success` is missing or `true`, treat the response as a success regardless of
status."* Simulated network failures carry the same envelope for that reason.

Responses also carry a `paybox_code` alongside WeWire's own code, so a failure
can be traced back to the canonical error without changing how a real client
parses the body.

## Emulator-only endpoints

These endpoints exist here and not at WeWire. All are namespaced under
`/paybox/` so they can never be mistaken for provider surface:

- **`POST /wewire/paybox/wallets/credit`** — put money in a wallet. WeWire funds
  a wallet by someone paying into a virtual account, which cannot happen
  locally. A fresh emulator starts every wallet at the opening test float
  (`balance.opening`, which applies to every provider and currency — set it to
  `0` to start empty and reach `INSUFFICIENT_BALANCE` from the first payout);
  this endpoint is how a test stages a specific balance on top of that.
- **`GET /wewire/paybox/ghana-codes`** — the mobile-money and GhIPSS bank code
  tables. WeWire publishes these as a documentation page, not an endpoint.
- **`POST /wewire/paybox/subcustomers/{id}/kyc-decision`** — decide a review.
  WeWire's sandbox says "to approve or reject a test individual sub-customer,
  including Enhanced Due Diligence, ask your WeWire contact". This is that
  contact. Body: `onboardingStatus` (`APPROVED`, `REJECTED` or
  `RESUBMISSION`, only from `IN_REVIEW`), optional `feedback` items, and/or
  `enhancedKycStatus` (any of the eight, individuals only). Answers the
  sub-customer.
- **`/wewire/paybox/kyc/{id}`** and
  **`/wewire/paybox/beneficial-owners/{ownerId}/verify`** — the pages a KYC
  link and a sole proprietor's `kycLink` open. One button each stands in for
  WeWire's ID capture, liveness, selfie, phone and proof-of-address steps.

## Not supported

Crypto wallets and deposit addresses, sub-customer money movement (convert,
collect, disburse, sweep in/out, transfer between sub-customers), auto-sweep
configuration, supported-asset listings, `GET /v1/wallets/supported-assets`,
and `PATCH`/`DELETE` on beneficiary accounts. Within virtual accounts, the
extra questions an EUR or GBP account issued `OTHER` asks of a sub-customer in
a "higher-risk jurisdiction" (WeWire links a country list paybox does not
hold), and the beneficial-owner TIN check those accounts can make, are not
enforced; `tin`, `beneficialOwnerTins` and the rest are accepted.

## Sub-customers

Re-verified 2026-12-04. `POST /v1/subcustomers` takes `type`, `email`,
`country` and `purpose` (one or more of `PAYOUT`, `COLLECTION`), always; then
`firstName` and `lastName` for an `INDIVIDUAL`, or `businessName` and
`businessType` (`SOLE_PROPRIETORSHIP` or `GENERAL_BUSINESS`) for a `BUSINESS`;
and an optional `referenceId`, unique within the business. Each conditional is
enforced. It answers `200`, as the published operation does.

The entity carries `id`, `name`, `email`, `country`, `status`, `type`,
`purpose`, `onboardingStatus`, `enhancedKycStatus`, `businessId`, and
`referenceId` when one was given. It no longer carries the `kycStatus` and
`phone` it did before.

A new sub-customer starts at `onboardingStatus: DRAFT`, and an individual's
`enhancedKycStatus` at `NOT_STARTED` (a business's is always `NOT_STARTED`, as
published). `businessId` is always `paybox-local-business`. A row written by
paybox 0.6.0 or earlier has no stored status and reads `APPROVED` for both, as
it did then.

## Sub-customer KYC

From "Sub-customers", "Individual KYC", "Business KYC", "Upload KYC
documents", "Beneficial owners", "Submit business KYC for review", "Get a
hosted KYC link", "Sandbox & testing" and the OpenAPI reference, read
2026-12-26.

**The lifecycle is WeWire's.** `DRAFT → IN_REVIEW → APPROVED | REJECTED |
RESUBMISSION`, and `RESUBMISSION → IN_REVIEW`. Company details, documents and
owners can change only in `DRAFT` or `RESUBMISSION`. Every transition fires
`subcustomer.kyc_status_updated`. Until a sub-customer is `APPROVED`, a payout
naming it (`initiate-payout` with `subCustomerId`) answers
`400 BUSINESS_KYC_INCOMPLETE`, WeWire's code for "calling restricted endpoints
before submitting full KYC". `POST /wewire/paybox/wallets/credit` still credits
it: that route is paybox's test tool, not a WeWire flow.

**Individuals** submit in one call (`POST /kyc` with `type: INDIVIDUAL`),
which answers `{"message": "KYC submitted for subcustomer"}` and moves them to
`IN_REVIEW`. Every published rule on the body is enforced: the required
fields, `gender` `M`/`F`/`X`, `yyyy-MM-dd` dates, alpha-3 countries, JPEG or
PNG ID images up to 5MB, a PDF, JPEG or PNG proof of address, and `idFileBack`
for every `idType` except `PASSPORT` and a Nigerian (`NGA`) `NATIONAL_ID`.
WeWire's sandbox decides an individual through "your WeWire contact", so paybox
decides one only through the emulator-only
[decision route](#emulator-only-endpoints). It does not approve on its own.
`RESUBMISSION` without your own `feedback` carries WeWire's example item (a
blurry `idFileFront`, label `UNSATISFACTORY_PHOTOS`).

**Businesses** are assembled in parts while `DRAFT`: company details and the
questionnaire (`POST /kyc` with `type: BUSINESS`, which saves and does not
submit), documents (`POST /documents`, returning a `fileId`), and beneficial
owners. `POST /kyc/submit` then checks every required company field, every
required question, that each file answer names an uploaded `fileId`, one
document per required group, and one owner per required role. It answers
`400 BUSINESS_KYC_INCOMPLETE` listing everything missing, or
`{onboardingStatus: "IN_REVIEW", submittedAt}`. The field and question tables
are WeWire's: a general business needs `type`, `postCode`, `boardResolution`,
`uboCertificate` and `residentialProof`; a sole proprietorship needs none of
these. `operatingAddressProof` is required only when
`operatingAddressSameAsBusiness` is `false`.

**The automatic business review** runs five virtual seconds after
`IN_REVIEW` (WeWire: "a few seconds"). Complete data is `APPROVED`. WeWire
names two triggers for `RESUBMISSION`, "an incomplete postcode or a malformed
US tax ID", and does not define them. **paybox's reading:**

- A postcode is incomplete when it is under three characters, or is only the
  outward part of a UK-style code (`SW1Y`, `DA1`), which is WeWire's own
  example. Feedback: `company.address.postCode`, label
  `ADDITIONAL_DATA_REQUIRED`.
- A US tax ID (company `address.country` `USA`) is malformed unless it is an
  EIN of nine digits (`12-3456789` or `123456789`). Feedback: `company.taxId`,
  label `INCORRECT_SOCIAL_NUMBER`.
- A sole proprietor whose owner has not finished the hosted step is sent back
  too, with label `COMPANY_NOT_VALIDATED_BENEFICIAL_OWNERS`. WeWire does not
  say what happens then.

The labels come from WeWire's "KYC rejection labels" list; which label goes
with which finding is paybox's choice. A review that has been overtaken (the
sub-customer was decided by hand, or resubmitted) does nothing.

**`GET /kyc-requirements`** reproduces WeWire's response shape. The company
fields, the questionnaire and the owner roles are transcribed from WeWire's
tables. WeWire names the document types (`INCORPORATION_CERT`,
`PROOF_OF_ADDRESS`, `STATE_REGISTRY`, `DIRECTORS_REGISTRY`,
`SHAREHOLDER_REGISTRY`) and which kinds each business type needs, but not the
group names, so those are paybox's: `PROOF_OF_ADDRESS`, `REGISTRY`,
`INCORPORATION`, `DIRECTORS_REGISTRY` and `SHAREHOLDER_REGISTRY` for a general
business; `PROOF_OF_ADDRESS`, `INCORPORATION` and `LEGAL_PRESENCE` for a sole
proprietorship. `POST /documents` accepts those types and the file questions'
keys, up to 10MB of PDF, JPEG or PNG. **File contents are never stored**: each
is checked and only its MIME type is kept.

**Beneficial owners** take WeWire's body. The email is unique per
sub-customer (`409`), a general business's owners need `proofOfAddressFile`,
and a sole proprietorship takes one owner, who must be a `ubo`. A general
business's owners are `PENDING` and become `APPROVED` with the business. A
sole proprietor comes back `ACTION_REQUIRED` with a `kycLink`, as WeWire
documents, and finishing that page makes them `PENDING`. Each change fires
`subcustomer.beneficial_owner.status_updated`.

**`GET /kyc-link`** answers `{url, stage}`, and only by the sub-customer's
UUID, as published. `stage` follows WeWire's table: `ENHANCED_KYC`,
`ENHANCED_KYC_IN_REVIEW` (`PENDING` or `ON_HOLD`), `ENHANCED_KYC_REJECTED`
and `COMPLETE` for an approved sub-customer. WeWire does not say what a
sub-customer who is not yet approved gets; paybox answers `ONBOARDING`.
Finishing the page in `DRAFT` or `RESUBMISSION` moves the sub-customer to
`IN_REVIEW` ("completion transitions the sub-customer's onboardingStatus to
IN_REVIEW"), and a business finished there is then approved by the automatic
review.

**Enhanced Due Diligence** is separate from `onboardingStatus` and only for
individuals. Generating the link at stage `ENHANCED_KYC` creates the check
(`NOT_STARTED → REQUESTED`: "the check has been created and is waiting for
the sub-customer to complete it"). Finishing the page makes it `PENDING`. The
decision route sets any of the eight statuses. Each change fires
`subcustomer.enhanced_kyc_status_updated`.

## Virtual accounts

From "Issue a virtual account", "Virtual accounts", "Where accounts are
available" and the OpenAPI reference, read 2026-12-26.

**Requesting one** (`POST /accounts/request`) runs WeWire's checks in the
order of its error table. A sub-customer that is archived, or not `APPROVED`,
gets `400` (`BUSINESS_KYC_INCOMPLETE` for KYC). An individual whose EDD is not
`APPROVED` or `EXEMPT` gets `403 SUBCUSTOMER_ENHANCED_KYC_REQUIRED`. Then:
`400` while another request is still provisioning, and `409` if an `ACTIVE` or
`SUSPENDED` account already exists in that currency. Currencies are `USD`,
`EUR`, `GBP` and `GHS`, the four the guide supports. The reference's enum also
lists `NGN` and `CAD`, which answer `400 CURRENCY_NOT_SUPPORTED`.

What each account needs is enforced as published, with every missing field
named in one `400`:

- **USD, individual:** `sourceOfFunds`, `employment_status`,
  `agreements_accepted_at`, and, for a US resident, a `tin` sent with KYC.
- **USD, business:** `sourceOfFunds`, a 5 or 6-digit `industry_code`, a
  `business_description` of 200 characters or more,
  `estimated_annual_revenue_usd`, a positive whole
  `expected_monthly_payments_usd`, `monthly_transaction_count`, the three
  booleans, `agreements_accepted_at`, `source_of_funds_document`, and an
  `owner_proofs_of_address` entry for every director, `ubo` and 25%-or-more
  owner.
- **USD, either:** the refused `sourceOfFunds` values (`company_funds` and
  `someone_elses_funds` for an individual, `legal_settlement` and
  `pension_retirement` for a business) and `account_purpose: other`.
- **GHS:** a sub-customer in Ghana; an individual also sends a Ghana Card
  `idNumber` (`GHA-XXXXXXXXX-X`) and a GhanaPostGPS `gpsAddress`
  (`XX-DDD-DDDD`), each `400 VALIDATION_FAILED` when malformed.
- **EUR or GBP:** `issuanceCountry` `MT` (the default) or `OTHER`; `OTHER`
  needs `sourceOfFunds`.

An empty string counts as absent, as WeWire says.

**Provisioning** runs WeWire's lifecycle, `REQUESTED → PENDING → ACTIVE`,
three virtual seconds a step (WeWire publishes no figure). Bank details are
null until `ACTIVE`, as published. An account is `DENIED` instead when the
sub-customer is somewhere WeWire excludes for USD, and for EUR or GBP issued
`OTHER`: Algeria, Burundi, China, Japan, Tunisia or South Korea, or New York
for an individual, or a business operating from its New York address. Every
transition fires `virtual_account.status_updated`.

**The details are generated, and say so.** The bank is "paybox Test Bank
(LOCAL, not a real bank)", the BICs use the institution code `PAYB`, which no
bank holds, and the account numbers, IBANs (GB; MT for `MT` and LT for
`OTHER`) and ABA routing numbers carry valid check digits, so a client-side
validator passes. Rails are `ACH`/`WIRE` for USD, `FPS`/`SEPA`/`SWIFT` for GBP
(WeWire's own example), `SEPA`/`SWIFT` for EUR and `GHIPSS` for GHS.

**Suspend and reactivate** move `ACTIVE ↔ SUSPENDED`. WeWire's "Virtual
accounts" page says "there is no public endpoint to deactivate or reactivate
an account directly", while its API reference publishes both. The reference
wins for REST surface, so both are served. That contradiction is WeWire's.

**`simulate-deposit`** is WeWire's own sandbox endpoint: `amount` and a
`currency` of `EUR`, `GBP` or `USD`, which must be the account's own. The
account must be `ACTIVE`. The amount is credited to the sub-customer's wallet,
appears in `GET /v1/transactions` as a `CREDIT` with channel
`AUTOMATED_DEPOSIT`, and fires `transaction.pay_in`. The balance window, the
ledger entry and the event commit together. WeWire documents the response
only as "Deposit processed successfully", so paybox's body is
`{message: "Deposit processed successfully", transactionId}`. A GHS account
cannot be simulated, as at WeWire.
