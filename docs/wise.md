# Wise coverage

This file is a **contract, not marketing**. It says exactly what the emulator
implements, what it does differently, and what it does not do at all. If
something is missing from here, assume it is not implemented.

Every shape below was verified against the **Wise Platform API OpenAPI 3.1.0
document**, version `2026Q3`, sha256 `a571c1f981ef9701a52a9cccfcf11e164196462f`,
fetched from `docs.wise.com/_bundle/api-reference/@latest/index.json` and read
**2026-08-29**. Source comments cite the `operationId`. Webhook details come
from `docs.wise.com/guides/developer/webhooks/event-handling`, read the same
day.

**Re-checked 2026-12-04 against `2026Q4`** (the `@latest` bundle that day,
sha256 `1322837361b57c17…`). Every operation paybox serves is unchanged between
the `2026Q3` and `2026Q4` bundles. Wise edits each version's bundle in place,
so the changelog at `docs.wise.com/changelog` is what dates a change; the ones
after 2026-08-29 that touch this adapter are:

- **1 Oct 2026, 2026Q4:** transfer delivery update simulation, which sends a
  `transfers#delivery-update` webhook. Implemented.
- **23 Nov 2026:** `type` on transfers (`standard`, `third_party`, `charge`)
  and schema `4.1.0` of `transfers#state-change` with `data.type`.
  Implemented; every paybox transfer is `standard`.

The 2026Q4 release also added SAML single sign-on, account details by id,
case file uploads, GPI tracking, settlement allocations (with their own
simulation and two new webhooks) and a business-registry lookup. All are
implemented; see [2026Q4 additions](#2026q4-additions).

Note for anyone re-verifying: `docs.wise.com/api-reference/openapi.json`
returns the documentation site's HTML shell, not a spec. The bundle URL above
is the real thing.

Base path: `/wise`. Wise's production servers are
`https://api.wise.com/2026Q3` and `https://api.wise-sandbox.com/2026Q3`, and
its paths are versioned per resource (`/v1/transfers`, `/v3/quotes`,
`/v4/…/balances`) rather than globally — those per-resource versions are
preserved here, so an existing client changes only its host.

## The flow

Wise is stricter than any other provider in paybox, and the adapter enforces
all of it, because each rule is one a real integration has to satisfy:

```
profile ──> quote ──> recipient ──> transfer ──> fund
```

- A transfer **cannot exist without a quote**. The quote carries the rate.
- A quote can be used **once**: *"You can only create one transfer per one
  quote."*
- A quote **expires** after 30 minutes; its rate after three days.
- Creating a transfer reserves nothing. **Funding** it is a separate call, and
  that is what debits the balance.

## Authentication

`Authorization: Bearer <token>`. Wise accepts a Personal API Token or an OAuth
user access token, both declared in the spec as JWT bearer credentials. paybox
issues a `wise_test_local_…` token and prints it in the startup banner.

The live-credential guard is shaped differently here from the other adapters,
and it is worth being precise about why. Wise tokens carry no `sk_live_`-style
marker, so there is nothing to pattern-match on. What paybox refuses instead is
anything **JWT-shaped** — three base64url segments separated by dots. A real
Wise access token always is; a locally generated one never is. That is the
honest test the format allows, and it is weaker than the guarantee the other
five providers give.

## Endpoints

| Endpoint | Status | Notes |
| --- | --- | --- |
| `GET /v2/profiles` | **Partially compatible** | Two profiles seeded; see below. |
| `GET /v2/profiles/{profileId}` | **Partially compatible** | Personal and business shapes. |
| `GET /v1/rates` | **Partially compatible** | A fixed table, not market data — see below. |
| `POST /v3/profiles/{profileId}/quotes` | **Compatible** | Enforces exactly one of `sourceAmount`/`targetAmount`. |
| `POST /v3/quotes` | **Compatible** | The unauthenticated pre-login quote. |
| `GET /v3/profiles/{profileId}/quotes/{quoteId}` | **Compatible** | |
| `PATCH /v3/profiles/{profileId}/quotes/{quoteId}` | **Compatible** | Attaches a recipient. |
| `POST /v1/accounts` | **Partially compatible** | `details` stored as sent; three routes validated. |
| `GET /v2/accounts` | **Partially compatible** | No seek pagination. |
| `GET /v2/accounts/{accountId}` | **Compatible** | |
| `DELETE /v2/accounts/{accountId}` | **Compatible** | Deactivates, as Wise does. |
| `GET /v1/quotes/{quoteId}/account-requirements` | **Partially compatible** | GBP, EUR, USD, plus a SWIFT fallback. |
| `POST /v1/transfers` | **Compatible** | Quote required, single-use, `customerTransactionId` idempotent. |
| `GET /v1/transfers` | **Compatible** | Bare array, as published. |
| `GET /v1/transfers/{transferId}` | **Compatible** | |
| `PUT /v1/transfers/{transferId}/cancel` | **Compatible** | Refused once sent. |
| `POST /v3/profiles/{p}/transfers/{t}/payments` | **Partially compatible** | Only `type: BALANCE` — see below. |
| `GET /v1/transfers/{transferId}/payments` | **Compatible** | |
| `GET /v4/profiles/{profileId}/balances` | **Compatible** | Folded from the ledger. |
| `GET /v4/profiles/{profileId}/balances/{balanceId}` | **Compatible** | |
| `POST /v4/profiles/{profileId}/balances` | **Partially compatible** | `SAVINGS` accepted, behaves as `STANDARD`. |
| `POST /v2/profiles/{profileId}/balance-movements` | **Compatible** | Conversion between your own balances. |
| `GET /v1/profiles/{profileId}/total-funds/{currency}` | **Compatible** | |
| `GET /v1/simulation/transfers/{id}/{status}` | **Compatible** | **Wise's own** sandbox driver. |
| `POST /v1/simulation/balance/topup` | **Compatible** | **Wise's own** sandbox funding. |
| `POST /2026Q4/simulation/transfers/{id}/delivery-update` | **Compatible** | **Wise's own**, from 2026Q4. Served under the dated version base (`2026Q4` or later), since it has no `/v1` form. |
| `GET /2026Q4/balances/account-details/{id}` | **Partially compatible** | Synthetic GB, US and BE details per profile. |
| `GET /2026Q4/business-registry/lookup` | **Partially compatible** | Wise's two example businesses; GB only. |
| `POST /2026Q4/cases/files`, `GET /2026Q4/cases/files` | **Compatible** | PDF, JPEG or PNG; metadata only is kept. |
| `POST /2026Q4/gpi-tracking` | **Partially compatible** | Derived from the transfer's status. |
| `POST /2026Q4/settlement/allocations` | **Compatible** | HMAC-signed; `202`. |
| `GET /2026Q4/settlement/allocations/{id}` | **Compatible** | `includePaymentIntents`, paged. |
| `GET /2026Q4/settlement/allocations/{id}/payment-intents/{id}` | **Compatible** | |
| `POST /2026Q4/simulation/settlement/funds` | **Compatible** | **Wise's own** sandbox step; `204`. |
| `GET /2026Q4/saml2/metadata` | **Partially compatible** | paybox's SP metadata. |
| `GET /2026Q4/saml2/authenticate/{registrationId}` | **Partially compatible** | Needs a registration; see below. |
| `POST /2026Q4/login/saml2/sso` | **Partially compatible** | Signature **not** verified. |
| `GET /wise/paybox/account-details` | **Emulator-only** | Lists the account-detail ids. |
| `POST /wise/paybox/saml/registrations` | **Emulator-only** | Names an identity provider. |
| `GET /wise/paybox/saml/signed-in` | **Emulator-only** | Where a sign-in lands without a RelayState. |
| `POST`/`GET /v2/profiles/{profileId}/subscriptions` | **Compatible** | Registers against paybox's webhook store. |
| `GET`/`DELETE /v2/profiles/{p}/subscriptions/{id}` | **Compatible** | |
| `GET /wise/paybox/webhook-public-key` | **Emulator-only** | The RSA public key paybox signs with. |
| Cards, spend controls, spend limits, card orders, batch groups, disputes, cases (beyond file upload), KYC review, SCA (OTP, PIN, facemaps, device fingerprints), JOSE, digital wallets, direct debit, the 2026Q3 bank account details API, address, activity, comparison, claim account, payins, bulk settlement, verification, 3DS, third-party transfers, incoming transfers | **Not supported** | |

Wise's published surface is 174 paths across 50 tags. This adapter implements
the payout core. Every tag left out is named in the row above.

## What is faithful, and deliberately so

**RSA webhook signatures — the only asymmetric scheme in paybox.** Every other
adapter shares one secret, so signing and verifying are the same operation.
Wise does not: *"Signatures are generated using an RSA key and SHA256 digest of
the message body. They are transmitted using the `X-Signature-SHA256` request
header and are Base64 encoded."* A subscriber holds no secret at all — it
verifies against a published public key. That is reproduced exactly, which
means the same `crypto.createVerify('RSA-SHA256')` call a developer writes for
production works unchanged against the emulator. `X-Delivery-Id` and
`X-Test-Notification` are sent too.

**Wise's own simulation endpoints.** `GET /simulation/transfers/{id}/{status}`
and `POST /simulation/balance/topup` are Wise's, not paybox's — the company
ships a sandbox state-driver with the same purpose as `paybox simulate`. So
they are implemented as published rather than replaced, and **an existing Wise
sandbox script drives the emulator unchanged**. The five accepted statuses are
the spec's enum verbatim: `processing`, `funds_converted`,
`outgoing_payment_sent`, `bounced_back`, `funds_refunded`. This is also why
Wise needs no emulator-only funding endpoint, unlike WeWire.

**A quote is single-use and expires.** Both are real Wise rules and both are
enforced. Reusing a quote is a 409; using an expired one is a 422. A developer
who has never hit either in production will hit them here, which is the point.

**Funding is a separate call, and a rejection is a `201`.** `POST /…/payments`
returns `{type, status, errorCode, errorMessage, balanceTransactionId}` with
`status: REJECTED` on failure — **not** an HTTP error. That is Wise's design,
and reproducing it matters: a client branching on the HTTP status alone would
read a rejected funding as a success. paybox returns 201 with `REJECTED` for an
already-funded transfer, a wrong-state transfer, an unavailable pay-in type and
an insufficient balance. Note that every balance starts at the opening test
float (`balance.opening`, applied to every provider and currency), so a fresh
emulator funds a small transfer without a top-up; set the float to `0` to
exercise the insufficient-balance rejection from the first transfer.

**Two timestamp formats, because Wise has two.** A quote's `createdTime` is
ISO-8601 with a `Z` (`2019-04-05T13:18:58Z`); a transfer's `created` is
space-separated with no zone (`2017-11-24 10:47:49`); a rate's `time` uses
`+0000`. All three are transcribed as published rather than normalised — a
client parsing one and receiving another is a real Wise integration bug and it
should surface here.

**Mixed id types, because Wise has those too.** Profiles, recipients,
transfers, balances and payments are `int64`; quotes and webhook subscriptions
are UUIDs. Both are reproduced.

**`trigger_on`, not an event name.** Wise sends no past-tense event string. A
subscription declares `trigger_on: transfers#state-change` and each delivery
carries `event_type`, `schema_version` and a `data` block whose
`current_state` is the field a consumer branches on. That is a genuinely
different integration shape from the other five providers and it is preserved.

## What differs, and why

**FX rates are a fixed table.** The reasoning is set out in
`docs/architecture.md` and is the same as WeWire's: a rate that moved between
two runs would make the same inputs produce different output, and determinism
is the property this project will not trade away. The mid rates in
`providers/wise/src/rates.ts` are plausible round numbers, **not market data**.

Unlike the WeWire adapter, there is **no spread**: Wise quotes a single
mid-market rate and charges a visible fee, and `GET /rates` returns one `rate`
per pair with no bid or ask. Adding a spread would misrepresent how Wise
prices.

**The "no FX conversion" invariant still holds.** The rate lives in the
adapter, exactly as Paystack's status vocabulary lives in its own. A quote
stores two integer minor-unit amounts and the rate that produced them; a
balance conversion is two integer ledger entries, a debit and a credit. Core
never converts and `getBalance` still folds per currency.

**Fees are always zero.** Wise's real pricing is a percentage plus a fixed
component that varies by corridor and pay-in method. Inventing a schedule would
produce numbers a developer might build against and that would be wrong
everywhere.

**Numeric ids are hashed, not sequential.** paybox ids are prefixed base32
tokens and Wise's are `int64`, so something has to bridge them. A monotonic
counter would be deterministic but **order-fragile** — insert one transfer at
the head of a test and every later id shifts. A hash is stable under
reordering, which is what lets tests assert literal ids. Ids are therefore not
sequential, which no Wise client should depend on.

**Only `type: BALANCE` can fund a transfer.** Wise supports several pay-in
methods, but every other one requires money to arrive from outside the
emulator. Any other type is rejected with `payment.option-unavailable`.

**Two profiles are seeded, not created.** Wise's flow begins with choosing a
profile, so an emulator with none would strand a developer at step one. paybox
lazily creates one `PERSONAL` and one `BUSINESS` profile on first use — which
keeps `paybox reset` meaningful, since reset really does empty everything and
the next request rebuilds them. Profile creation, KYC, directors, UBOs and
verification documents are not modelled.

**Quotes are stored as idempotency records, not a table.** A quote is
short-lived, immutable except for `targetAccount`, and consumed exactly once —
which is what that store already is. It is written under both its paybox id
and the UUID the client was given, so lookup is O(1) from either direction. A
migration for something with a 30-minute life would have been the wrong trade.

**`funds_converted` has no canonical status.** It is a real Wise milestone —
the FX leg has settled — that does not change whether the money has left.
paybox maps it to canonical `processing` and records a flag on the transfer so
the reported status can still tell the two apart. Inventing a canonical status
for one provider's intermediate step is exactly the leak spec §30 forbids.

**Account requirements cover three routes.** Wise serves required fields
dynamically per currency and has dozens; paybox publishes GBP (`sort_code`),
EUR (`iban`) and USD (`aba`), with a SWIFT fallback for everything else. The
`details` object on `POST /accounts` is stored as sent rather than validated
against a subset, so an account Wise would accept is not rejected here.

**Errors use one envelope of Wise's several.** Wise has accumulated at least
three: `{timestamp, errors:[…]}`, `{error, message, timestamp, path}`, and an
RFC-7807-style `{type, status, code, detail}`. paybox uses the first, because
it is the one the spec documents on these endpoints — `POST /accounts` types
its 400 as exactly that. Worth knowing: **the transfer and quote endpoints
carry no error schema in the spec at all**, so their error shape here is
inferred from the recipient envelope rather than transcribed.

Responses carry a `paybox_code` alongside Wise's code, so a failure can be
traced back to the canonical error without changing how a real client parses
the body.

## Webhooks

| Canonical event | Wise `event_type` | `data.current_state` |
| --- | --- | --- |
| `transfer.processing` | `transfers#state-change` | `processing` or `funds_converted` |
| `transfer.successful` | `transfers#state-change` | `outgoing_payment_sent` |
| `transfer.failed` | `transfers#state-change` | `bounced_back` |
| `transfer.reversed` | `transfers#state-change` | `funds_refunded` |
| `transfer.cancelled` | `transfers#state-change` | `cancelled` |

One trigger, five outcomes — the consumer reads `current_state`. Headers are
`X-Signature-SHA256` and `X-Delivery-Id`.

**Schema versions.** A subscription's `delivery.version` decides the payload it
receives: `2.0.0`, `4.0.0` (the same fields), or `4.1.0`, which adds
`data.type` matching the transfer's `type`. The subscription endpoints report
the version that was asked for. An endpoint registered through paybox's
control API rather than Wise's subscription API names no version and receives
`2.0.0`.

**Delivery updates.** `POST /{version}/simulation/transfers/{id}/delivery-update`
records an observation and sends `transfers#delivery-update` (schema `4.0.0`,
the guide's example) to subscriptions with that `trigger_on`. It never moves the
transfer, and every call is a new `observation_id`, derived from the transfer
and a count so it is deterministic. The validation errors are Wise's
`simulation-error` shapes; the messages Wise publishes are used verbatim, and
the three it does not (duplicates, ordering, a missing `delivery_update`)
follow the same form. paybox never sends a delivery update on its own, which
matches Wise: "Not every payout produces delivery evidence".

**Not emitted:** every other trigger in Wise's catalogue —
`balances#credit`, `balances#update`, `profiles#state-change`,
`cards#transaction-state-change`, `kyc-reviews#state-change`,
`transfers#payout-failure`, `transfers#refund`, `transfers#active-cases`, and
the rest. paybox has no cards, KYC lifecycle, or case management to report on.
Where a provider does not send something, neither does paybox — and where
paybox cannot produce something a provider does send, this file says so.

## 2026Q4 additions

All of these exist only under Wise's dated global versions, so they are served
at `/wise/{version}/…` for `2026Q4` and later; an earlier version is `404`.
Sources: the 2026Q4 bundle and the guides it links, read 2026-12-04.

**Account details by id.** Every profile has receiving details in GBP (`GB`:
sort code, account number, IBAN), USD (`US`: routing and account number) and
EUR (`BE`: IBAN). They are synthetic but well-formed: the IBANs carry real
ISO 13616 check digits. The institution details are those of Wise's own
examples. Wise has no list in 2026Q4 (the 2026Q3 list was removed; partners
get ids at onboarding), so `GET /wise/paybox/account-details?profileId=` lists
them. An id paybox does not hold is `404`, as Wise answers an unsupported
country.

**Business lookup.** GB only: any other country is `422`, a blank number `400`.
paybox reaches no register, so it answers from the two businesses Wise's own
examples use: `13211214` (Wise Limited, with directors and an empty UBO list)
and `SC654321` (Kestrel Lane Consulting Ltd, whose UBOs "couldn't be looked
up", so `ubos` is `{}`). Any other number is `404`.

**Case files.** `multipart/form-data` with `file` (PDF, JPEG or PNG) and
`submissionData` (`{ "profileId", "purpose": "GENERAL" }`, as a field or a JSON
part). The answer is `201` with a UUID `fileId` and `createdAt` "without
timezone", as Wise writes it. Only the metadata is kept: there is no download.
The list pages with `pageNumber`/`pageSize` and filters on `profileId`.

**GPI tracking.** By `TRANSFER_ID` or `UETR` (each transfer has a stable UETR,
derived from its id). paybox's transfers cross no SWIFT network, so the
tracking follows the transfer and the mapping is paybox's: in flight is
`ACSP` (`G000`), `outgoing_payment_sent` is `ACCC` with the confirmed amount,
`bounced_back` and `funds_refunded` are `RJCT` (`AC04`), and a transfer not yet
sent has no tracking (`transactions: []`).

**Settlement allocations (Bring Your Own PSP).** Funds arrive first:
`POST /simulation/settlement/funds` with a `BYOPSP_…` reference records them
and sends `settlement#funds-received`. Then `POST /settlement/allocations`
takes `command` (`paymentReference`, `expectedTotalAmount`, `currency`) and
`file`, a SAR CSV with the guide's columns (`transactionId`, `profileId`,
`recipientType`, `sourceCurrency`, `sourceAmount`, `targetCurrency`,
`targetAmount`, `allocationType`, `paymentReference`, `reason`, `createdAt`).

The request must be **HMAC-signed** exactly as Wise's guide says:
`X-Signature` is the lowercase hex HMAC-SHA256, under the shared secret, of
`{timestamp}.{sha256(command bytes)}.{sha256(file bytes)}`, with the timestamp
in `X-Signature-Timestamp` and a 300-second tolerance either way. Each failure
is `400` with Wise's own `detail`. paybox's secret is `wise_hmac_test_local_…`,
printed in the startup banner beside the API token.

An allocation starts `NEW`. With no funds under its reference it waits in
`MATCHING_FUNDS`; when funds arrive (before or after), equal amounts make it
`MATCHED`, then every intent `SETTLED` and the allocation `COMPLETED`, while
any other amount makes it `MISMATCHED`. `MATCHED`, the money and the intents'
`SETTLED` commit as one, so a settlement is never half applied; one stopped
before `COMPLETED` (or rolled back with its funds already here) is finished
by the next read of the allocation or the next funds on its reference. That
read can therefore send `allocations#state-changed`, which Wise itself would
not do on a read; it happens only after such a cut. A row that moves no money
(a fee of 0) is skipped, and a read always answers, even when finishing the
allocation fails. Each change sends
`allocations#state-changed`. Settling credits each `CREDIT` intent's target
amount, and debits each `DEBIT` one, on paybox's Wise balance, which is one
balance per currency rather than one per profile. Both webhooks go to
endpoints subscribed to them; Wise offers them to application-level
subscriptions only, which paybox does not model, so subscribe with the
control API or a subscription's `trigger_on`. `subscription_id` is `null`, as
on every paybox Wise event. `clientKey` is `paybox-local-client`.

**SAML single sign-on.** Wise sets up an identity provider with your account
team; `POST /wise/paybox/saml/registrations` with `registrationId` and
`idpSsoUrl` stands in for that. `GET /saml2/authenticate/{registrationId}`
then redirects to the IdP with a deflated, base64 `AuthnRequest`, and
`GET /saml2/metadata` gives paybox's SP metadata (no signing certificate:
paybox signs nothing). The ACS reads the `SAMLResponse` status and redirects to
the `RelayState` or to paybox's own landing page. **It does not verify the
response's signature**: paybox holds no IdP certificate and has no dashboard to
sign in to, so never treat it as proof of identity.

## The signing keypair

paybox signs webhooks with an RSA keypair **embedded in
`providers/wise/src/signature.ts`, private key included**. That is deliberate
and worth stating plainly:

- It is **not Wise's key**. Wise's private key is theirs; paybox cannot sign as
  Wise and does not try.
- The private key is published, so a paybox signature proves nothing about
  authenticity. It is not meant to. It exists so a developer's verification
  code can be exercised end to end — the same reasoning as the
  `sk_test_local_` secrets everywhere else in this project.
- It is embedded rather than generated at boot because `generateKeyPairSync`
  cannot be seeded, and a fresh key per run would make signatures differ
  between two runs at the same seed — breaking the guarantee in spec §7.

Fetch the public key from `GET /wise/paybox/webhook-public-key`.

## Not supported

Cards and card orders, spend controls and limits, batch groups, disputes,
support cases (beyond file upload), KYC review flows, all SCA surfaces (OTP, PIN, facemaps, device
fingerprints, sessions, OTT), JOSE, digital wallets, direct-debit accounts,
the 2026Q3 bank account details API, addresses, activity feeds, the comparison
API, claim-account, pay-in deposit details, bulk settlement, verification,
3DS, third-party transfers, incoming transfers, link requests, hold-limit
breaches, excess-money accounts, balance statements, and multi-currency
account configuration.

Wise's dated global versions are served only for the 2026Q4 additions above
(`/2026Q4/transfers` and the other per-resource operations keep their
`/v1`…`/v4` paths, which Wise says "remain available"). Application-level
webhook subscriptions are not modelled.
