# Quid Payments coverage

This file is a **contract, not marketing**. It says exactly what the emulator
implements, what it does differently, and what it does not do at all. If
something is missing from here, assume it is not implemented.

Every shape below was verified against Quid Payments' **published OpenAPI
document** (`docs.quiddpayments.com/openapi.json`, public contract `2026-06`),
the merchant guide (`/merchant-api.md`), and the payouts, webhooks and testing
pages — all read **2026-09-15**, and re-checked against the document as
published on **2026-12-04** (sha256 `81618726…5c9841ce77`; Quid still labels
the contract `2026-06`). Where the document types something loosely, this file
says so rather than inventing a shape.

**What changed on 2026-12-04.** Quid's document moved a long way while keeping
its contract label, and paybox followed it:

- Cash deposit is **off** ("Cash deposit is not available. Cash listed with
  another rail is dropped. A request for cash only returns RAIL_UNAVAILABLE").
  See [Cash deposit](#cash-deposit-is-off-by-default).
- The per-file evidence download was dropped. A payout's confirmation is
  `GET /payouts/{id}/confirmation`, and `/receipt` is "the older path for the
  same file".
- `Payout` gained `paid_at`, `returned_at`, `confirmation_available`,
  `returned_principal_minor`, `returned_fee_minor` and `return_status`, and lost
  `evidence`.
- Recipients say `purpose: "recipient"` (it was `payout`) and carry
  `verification_required`; the recipient endpoints answer with
  `PayoutRecipientDetail`, which adds `category`, `groups`,
  `payout_method_enabled` and `recipient_reference`.
- Deleting a recipient archives it. `POST …/archive` and `PATCH` are new.
- `PublicCheckoutSession`, `PublicCheckoutOptions` and `CashDepositSlipResponse`
  gained required fields, and three codes joined `MerchantErrorCode`
  (`RAIL_UNAVAILABLE`, `NO_PAYMENT_METHODS`, `PROVIDER_PAYMENT_OUTCOME_UNKNOWN`).

Base path: `/quiddpay/api/v1` — the `api/v1` segment is part of Quid's own
published URLs, so an existing client's paths work unchanged.

Quid Payments is a **hosted-checkout** product: the merchant creates a session,
redirects the payer to `checkout_url`, and waits for a signed webhook. Its
guide is explicit that a merchant backend "does not start payment-method
calls". The emulator therefore serves both halves — the merchant API *and* the
public checkout API the hosted page itself calls — so the whole documented
integration can be exercised locally.

## Endpoints

### Checkout sessions and service codes

| Endpoint | Status | Notes |
| --- | --- | --- |
| `POST /sessions` | **Compatible** | Returns a `checkout_url`. `201`. |
| `GET /sessions/{reference}` | **Compatible** | The backend fallback confirmation path. |
| `POST /invoice-lines` | **Compatible** | Honours `Idempotency-Key`. |
| `GET /invoice-lines` | **Partially compatible** | `invoice_ref` required; no paging. |
| `POST /revenue-lines` | **Compatible** | Bulk sync with `deactivate_missing`. |
| `GET /revenue-lines` | **Partially compatible** | No paging or filtering. |

### Public checkout (what the hosted page calls)

| Endpoint | Status | Notes |
| --- | --- | --- |
| `GET /checkout/options` | **Partially compatible** | Fixed bank list; branches and cash choices only when cash is on. |
| `GET /checkout/sessions/{reference}` | **Partially compatible** | The payer-facing view; some required fields are neutral — see below. |
| `GET /checkout/sessions/{reference}/quote` | **Partially compatible** | No surcharges; see below. |
| `GET /checkout/sessions/{reference}/bank-transfer-banks` | **Partially compatible** | paybox's bank list. |
| `POST /checkout/sessions/{reference}/momo-account-verification` | **Partially compatible** | Never resolves a real wallet. |
| `POST /checkout/sessions/{reference}/provider-attempts` | **Compatible** | Mobile money and bank transfer; cash only when switched on. `replayed` honoured. |
| `GET /checkout/sessions/{reference}/provider-attempts/{ref}` | **Compatible** | Carries `finalized`. |
| `POST …/provider-attempts/{ref}/authorize` | **Compatible** | The wallet PIN. Mobile money only. |
| `POST …/provider-attempts/{ref}/resend` | **Partially compatible** | Echoes the attempt; no new prompt. |
| `POST …/provider-attempts/{ref}/payment-declarations` | **Compatible** | Records the claim; does not confirm it. |
| `GET /checkout/sessions/{reference}/receipt` | **Compatible** | After the session is paid. |
| `PUT /checkout/sessions/{reference}/receipt-email` | **Partially compatible** | No mail is sent. |
| `POST /checkout/cash-slips` | **Compatible** | `409 RAIL_UNAVAILABLE` while cash is off (the default). When on: one slip per session; re-request replays. |

### Test mode

| Endpoint | Status | Notes |
| --- | --- | --- |
| `POST /test/payment-attempts/{reference}/simulate` | **Compatible** | Quid's own endpoint. All eight outcomes. |

### Payouts

| Endpoint | Status | Notes |
| --- | --- | --- |
| `GET /payouts/capabilities` | **Partially compatible** | Fixed channels and fees. |
| `GET /payouts/balance` | **Compatible** | Folded from the ledger. |
| `POST /payouts/recipients` | **Compatible** | `201`, `pending_verification`, not idempotent. |
| `GET /payouts/recipients` | **Compatible** | Paged. |
| `GET /payouts/recipients/{recipient_id}` | **Compatible** | |
| `PATCH /payouts/recipients/{recipient_id}` | **Compatible** | `category` and `group_ids` only; `group_ids` replaces the active groups. |
| `GET /payouts/recipient-groups` | **Compatible** | Active groups, by name, not paginated. |
| `POST /payouts/recipient-groups` | **Compatible** | Names unique among active groups, ignoring case. |
| `PATCH /payouts/recipient-groups/{group_id}` | **Compatible** | Name or description; `409` once archived. |
| `POST /payouts/recipient-groups/{group_id}/archive` | **Compatible** | Repeating returns the archived group. |
| `GET /payouts/pricing` | **Partially compatible** | paybox's flat schedule, the one the quote charges. |
| `DELETE /payouts/recipients/{recipient_id}` | **Compatible** | Archives (`status: inactive`); `204`, also on repeat. `409 RECIPIENT_HAS_OPEN_PAYOUTS` while a payout is in flight. |
| `POST /payouts/recipients/{recipient_id}/archive` | **Compatible** | The same, as a POST; answers `200` with the recipient. |
| `POST /payouts/recipients/{recipient_id}/verify` | **Partially compatible** | Resolves immediately. |
| `POST /payouts/quote` | **Partially compatible** | paybox's fee schedule; see below. |
| `POST /payouts` | **Compatible** | Idempotent on `client_reference`. |
| `GET /payouts` | **Compatible** | `page`, `limit`, `reference`. |
| `GET /payouts/{payout_id}` | **Compatible** | |
| `POST /payouts/{payout_id}/cancel` | **Compatible** | `409` once it can no longer be cancelled. |
| `GET /payouts/{payout_id}/confirmation` | **Partially compatible** | A generated PDF with no branding; `409 PAYOUT_CONFIRMATION_UNAVAILABLE` before it is paid. |
| `GET /payouts/{payout_id}/receipt` | **Partially compatible** | "The older path for the same file". |

### Payout batches and CSV imports

| Endpoint | Status | Notes |
| --- | --- | --- |
| `GET /payout-batches` | **Compatible** | Newest first; `next_cursor` is always null. |
| `POST /payout-batches` | **Compatible** | A draft; `Idempotency-Key` required. |
| `GET /payout-batches/{batch_id}` | **Compatible** | |
| `POST /payout-batches/{batch_id}/versions` | **Compatible** | `expected_version` must match. |
| `GET /payout-batches/{batch_id}/quote` | **Compatible** | `terms_hash` and totals; expires in 5 minutes. |
| `POST /payout-batches/{batch_id}/submit` | **Partially compatible** | Test only: every item is paid at once. No approvals. |
| `POST /payout-batches/{batch_id}/cancel` | **Compatible** | A draft only; repeating returns the cancelled batch. |
| `POST /payout-batches/{batch_id}/replacement` | **Compatible** | A new draft that names the old one. |
| `GET /payout-batches/{batch_id}/items` | **Compatible** | The submitted items and their payouts. |
| `GET /payout-batches/{batch_id}/export` | **Partially compatible** | Masked, formula-neutralised CSV; paybox's columns. |
| `GET /payout-batches/decision-operations/{operation_id}` | **Partially compatible** | Always `404`: an API key cannot decide a batch. |
| `GET /payout-imports` | **Compatible** | Newest first. |
| `POST /payout-imports` | **Partially compatible** | paybox's CSV columns; see below. |
| `GET /payout-imports/{import_id}` | **Compatible** | |
| `POST /payout-imports/{import_id}/selection` | **Compatible** | Confirms the `preview_hash` it saw. |
| `GET /payout-imports/templates/{kind}` | **Partially compatible** | paybox's columns. |

### Emulator-only

| Endpoint | Status | Notes |
| --- | --- | --- |
| `POST /quiddpay/paybox/payout-imports/{import_id}/accept` | **Emulator-only** | Accepts an import, standing in for the second person in Quid's dashboard. |
| `POST /quiddpay/paybox/payouts/{payout_id}/return` | **Emulator-only** | The rail returns a paid payout, in part or in full. |
| `GET /quiddpay/checkout/{reference}` | **Emulator-only** | The hosted page `checkout_url` points at. |
| `POST /quiddpay/checkout/{reference}/pay` | **Emulator-only** | That page's own form. Not Quid surface. |

Not implemented: branch collections, merchant-dashboard actions (creating
integrations, API keys and webhook endpoints are dashboard operations with no
API), live mode, and anything to do with settlement to a merchant's own bank.

Also not implemented, all published by 2026-12-04:

- **Three payout events that Quid sends only in Live**:
  `payout.approval_required`, `payout.reconciled` and
  `payout.reconciliation_exception`. Quid's payouts page (read 2026-12-26)
  says a Test payout needs "no recipient verification or approval step", and
  that reconciliation is "unreconciled, matched or exception for Live
  payouts. Test payouts return not_required". paybox emulates Test, so
  sending any of the three would describe something Quid's Test environment
  never does. `payout.partially_returned` is sent (see below).

## What is faithful, and deliberately so

**There are no card payments.** Quid states plainly that "Card payments are not
supported. Merchants must not submit card data." So neither does paybox: there
is no card rail, no card schema and nothing that would accept a PAN. Where a
provider does not do something, neither does the emulator.

**A session is not a charge.** Quid's model is a session you can attempt to pay
more than once — a declined mobile-money prompt, then a bank transfer, against
the same invoice. Attempts are therefore plural and addressed by their own
`attempt_reference`, and the session outlives them. `paybox` stores the session
as the canonical payment and the attempts beside it.

**`open` and `pending` are different things, and both are preserved.** `open`
means payable and untried; `pending` means an attempt is in flight and the
merchant must not fulfil. Quid's own guidance — "order remains pending while
`finalized` is false" — is built on that distinction, so collapsing the two
would erase the state a merchant integration most needs to be tested against.

**`finalized` describes the session, not the attempt.** A failed attempt on a
session that is still payable is not a final answer. The attempt-status
endpoint reports both, exactly as Quid does.

**Only final checkout events are sent.** `checkout.session.completed`,
`.failed` and `.expired` — there is no pending event, because Quid does not
send one. A merchant who could subscribe to one here would be building against
something that never arrives in production.

**Payout events cover the whole lifecycle, unlike checkout events.** All of
`payout.requested`, `.processing`, `.paid`, `.failed`, `.cancelled`,
`.partially_returned` and `.returned` are emitted, and a paid payout really can
later be returned, which Quid warns about explicitly.

**Returns, in part or in full.** A return is the rail's doing, with no Quid
API, so the emulator-only `POST /quiddpay/paybox/payouts/{payout_id}/return`
stands in for it. `amount_minor` is the principal returned now (the rest, by
default) and `return_reference` the economic reference. As Quid describes:
a part return sends `payout.partially_returned`, the payout "stays paid until
its full principal is returned", and the one that completes it sends
`payout.returned` and sets `returned_at`. "A repeated economic reference
creates no second credit": a repeated `return_reference` answers the payout
and moves nothing. The payout and both events carry the cumulative
`returned_principal_minor` and `returned_fee_minor`, and `return_status`
reads `partial` or `full` (Quid's `ReturnStatusEnum`). **paybox's choices,
where Quid is silent:** a part return gives back principal only, and the fee
comes back with the full return; the events' `outcome` (an open object at
Quid, with no example) is `{type, returned_principal_minor,
returned_fee_minor, return_reference}` for that one return. A full return
through `paybox simulate` or the control API sends `payout.returned` the same
way.

**A declaration is a claim, not a confirmation.** `POST
/payment-declarations` records *when* the payer said they had sent a bank
transfer and leaves the session pending. A merchant that fulfils on a
declaration has a bug, and this is where they should find it.

**A cash deposit stays pending until a teller confirms it** (once cash is
switched on; it is off by default, as at Quid). There is no teller here, which
is exactly why Quid ships a test simulator — see below. A bank transfer has the
same property and needs no switch.

**Payout creation is idempotent on `client_reference`, not on a header.** An
unchanged repeat returns the original payout with `200`; a changed request
under the same reference is `409 REFERENCE_CONFLICT`. Quid's guide says not to
send `Idempotency-Key` to a payout endpoint for exactly this reason. (paybox's
shared idempotency hook would still honour the header if you sent one, which
Quid does not promise — see *Differences* below.)

**`max_fee_minor` creates neither a payout nor a hold when it is exceeded.**
`409 FEE_LIMIT_EXCEEDED`, and the balance is untouched.

**Test payouts settle immediately.** "Valid Test payouts return `paid`
immediately, without recipient verification or approval," with a `TEST-`
transaction reference and `reconciliation_status=not_required`. So creating one
queues `payout.requested` and `payout.paid`, and it can no longer be cancelled.

**The webhook signature covers a timestamp.**
`X-Payment-Platform-Signature: t=<unix>,v1=<hex>` over `<t>.<raw body>`, with
Quid's documented 300-second tolerance. The signature is recomputed on **every
retry**, so a delivery replayed after `paybox time advance 10m` carries a fresh
timestamp — which is what makes your tolerance check worth testing rather than
something the emulator quietly sidesteps. `X-Payment-Platform-Event-Id` is
stable across retries, so your deduplication really is exercised.

**Amounts never convert.** Quid speaks `amount_minor` in pesewas and paybox
speaks integer minor units. The two agree, so nothing in the adapter multiplies
or divides — unlike the Flutterwave and Kora adapters, which convert at the
boundary.

## Differences from Quid Payments

**The fee schedule is paybox's, not Quid's.** Quid never publishes payout fee
figures — its guide says to read the fee from `POST /payouts/quote`. There is
nothing to transcribe, so paybox uses a fixed table (250 pesewas for a bank
payout, 100 for a wallet) in `providers/quiddpay/src/rates`. A fixed table
rather than a moving rate, because a varying fee would break determinism. What
*is* faithful is the shape around it: the quote reserves nothing, locks no
pricing, and `max_fee_minor` caps what you will accept.

**The bank and branch directories are paybox's.** Quid publishes only one
worked example of a bank id (`gcb-bank`). The list here uses real Ghanaian
institutions under ids of that form so a payload copied from your own code
works unchanged, but nothing is ever resolved against a real institution and no
account number here belongs to anyone.

**Three test outcomes do not finalise the session.** `pending`,
`manual_review` and `amount_mismatch` move the attempt and leave the session
payable, because none of them is a decision. As a consequence **no
`checkout.session.*` webhook follows them** — there is no final state to
report. The attempt-status endpoint reflects them immediately.

**`reversed` settles the session `failed`.** `CheckoutSessionStatusEnum` has
five members and none of them describes a reversal, so there is no faithful
session status to use. The money did not stay, so the session fails and the
attempt carries `reversed` as its status and `REVERSED` as its `raw_status`.

**Mobile-money outcomes are selected by the phone number.** Quid publishes no
magic test values. paybox's shared last-four convention applies instead:
`…0000` succeeds, `…0001` is declined, `…0002` has insufficient funds, `…0006`
times out, `…0008` is rejected by the customer. See
[test-instruments.md](test-instruments.md). The **PIN is not** what decides the
outcome — it proves the payer is present, and the wallet decides whether the
money moves, which is the same split as an OTP on a card.

**`test.payment.*` events fire only for the test simulator.** They are emitted
beside the checkout event when an outcome came from `POST
/test/payment-attempts/{ref}/simulate`, never for an ordinary hosted checkout —
which would otherwise double-fire for every payer.

**A session that fails is terminal.** paybox's canonical payment state machine
makes `failed` terminal, so a failed session cannot be retried on another rail.
Quid finalises a failed session too, but does so per-attempt, so a real
integration may see a retry path this emulator does not offer.

**`Idempotency-Key` is honoured everywhere, including payouts.** paybox's
shared idempotency hook is registered for the whole adapter. Quid documents the
header for checkout and invoice-line writes and says not to use it for payouts;
sending it to a payout endpoint here replays rather than erroring, which Quid
does not promise either way. Use `client_reference`, which is implemented as
documented.

**No mail is sent.** `PUT /receipt-email` records the address and reports
`receipt_email_available: true`; a receipt's `email_status` rests at `pending`
rather than ever claiming `sent`.

**No surcharges.** `GET /checkout/sessions/{reference}/quote` returns an empty
`surcharges` map. paybox charges the payer nothing beyond the session amount,
and an invented per-rail fee table would disagree with the amount actually
collected.

### Cash deposit is off by default

Quid's platform has cash turned off, and so does paybox: a cash slip or a cash
attempt answers `409` with `{"error":{"code":"RAIL_UNAVAILABLE","message":"Cash
payments are not available."}}`, `allowed_rails` is `["momo","bank_transfer"]`,
and `checkout/options` lists no cash choices or branches. To exercise the slip
flow anyway, set `providers.quiddpay.cashDeposits: true` in the config file
([configuration.md](configuration.md)); everything below about cash then
applies.

### Payout batches

A batch follows Quid's guide: save a draft of up to 500 items (each a distinct
`client_reference`; "a draft can be incomplete"), read
`GET /payout-batches/{id}/quote`, then submit with the `expected_version`, and
optionally the `expected_quote_hash` and `max_total_debit_minor`, you saw.
`terms_hash` covers the version, every line, every fee and every recipient's
version, so a changed price or recipient means a fresh quote. Every mutation
needs an `Idempotency-Key`, which the shared hook then honours.

Submission checks everything first: completeness, unused client references,
active recipients, the quote, the cap, and the balance. Then it issues every
item as an ordinary payout, so **a batch is paid whole or not at all**. If a
submission is cut short part-way (a crash), the batch still reads `draft` but
can no longer be changed or replaced; submitting it again pays only the items
not yet paid and completes it. If that is no longer possible (an unpaid item's
reference has since been used, or its recipient archived), cancelling it closes
it: what was paid stays paid and is listed on the batch, and the rest is not
paid. Its `totals` still cover every item, as they did when it was submitted;
the payouts listed are what actually left the balance. Each
payout in a batch response carries `batch: { id, client_reference, version,
state }`. Live approval is a merchant administrator's job and paybox is Test
only, so `approval_status` is `not_required`, `approval` reads zeroes, and
`decision-operations/{id}` is always `404`. Wallets and schedules are not
modelled: `schedule` is `{ "id": "", "name": "" }` and `pay_date` is null.

**State names are paybox's**, since Quid publishes none: `draft`, `completed`,
`cancelled`, and `replaced` for a draft a replacement superseded.

### CSV imports

`POST /payout-imports` takes UTF-8 CSV text (5 MiB, 500 rows) and a unique
`client_reference`; the same file under the same reference replays. Every row
is validated and reported with `status`, `issues` (`RECIPIENT_NOT_FOUND`,
`RECIPIENT_UNAVAILABLE`, `INVALID_AMOUNT`, `INVALID_FIELD`,
`DUPLICATE_REFERENCE`, `GROUP_NOT_FOUND`) and masked `data`. "All rows start
selected"; `selection` changes them against the `preview_hash` it read.

Acceptance is "a different person" in Quid's dashboard, so it has no API.
`POST /quiddpay/paybox/payout-imports/{id}/accept`, with the same
`preview_hash` and exact `rows`, stands in for it: a recipient import creates
unverified recipients (with their `recipient_reference` and group), and a
payout import creates a draft batch. An import's `state` is `previewed` or
`accepted`, paybox's names. Everything an accept creates commits with the
import marked `accepted`, so an accept cut short creates nothing and can be
repeated; a batch replacement commits the new batch and the old one's
`replaced` together, the same way.

The draft batch's `client_reference` is paybox's: `import-<client_reference>`
when that fits in 80 characters; a longer one is shortened and ends in eight
characters of a hash of the whole reference, so two references that differ
only near the end stay apart; and if a batch you created already holds that
name, `import-<import id>` instead, then `import-<import id>-2`, `-3` and so on
if that is taken too. The accept never fails on the name.

**The CSV columns are paybox's.** Quid's templates are downloads behind a key
and their columns are not published. `GET /payout-imports/templates/{kind}`
returns the ones paybox reads:

| Kind | Columns |
| --- | --- |
| `recipient` | `recipient_reference`, `account_type`, `account_name`, `bank_id`, `account_number`, `network`, `phone`, `category`, `group` |
| `payout` | `client_reference`, `recipient_id`, `recipient_reference`, `amount_minor`, `notes` |

A payout row names its recipient by `recipient_id`, or by the
`recipient_reference` a recipient import gave it, as Quid's schema describes.

### Required fields with no published meaning

`PublicCheckoutSession` marks some fields required that none of Quid's examples
carry. paybox sends the neutral value each one's type allows rather than
inventing a meaning: `momo_attempt`, `momo_max_amount_minor`,
`bank_collection` and `bank_collection_amounts` are `null`,
`bank_transfer_methods` is `[]`, and `theme` is one fixed paybox theme
(`layout: "minimal"`, system font, no logo) that `brand_hue` and
`checkout_layout` mirror, as Quid says they do. `line_items` is a single line
for the session amount, as in Quid's example. A payout's `return_status` is
`""`, `partial` or `full`, Quid's `ReturnStatusEnum`. (Up to 0.6.0 paybox
sent `returned`, which is not one of them.)
`verification_required` is `false`, since Test payouts need no verification.
The `Quid-Confirmation-Number` format is paybox's.

**Receipts and confirmations are generated PDFs.** Real one-page PDFs with correct
cross-reference tables, so code that checks the content type or writes the
bytes somewhere works — but with no branding and no layout.

**Everything is test mode.** `environment` is always `test` and `livemode` is
always `false`. An `ak_live_` key is refused outright (spec §29), and a key
that is neither `ak_test_` nor `ak_live_` is refused unless
`PAYBOX_ALLOW_ANY_KEY=1`.

## Safety

No credential here is real, nothing reaches `api.quiddpayments.com`, and the
emulator cannot move money. The merchant API key and webhook signing secret are
generated locally and labelled as such — `paybox status` prints both. Quid's
API key format is published (`ak_test_…`); its webhook signing-secret format is
not, so paybox gives that one an obviously-local shape rather than inventing a
prefix that would read as authoritative.

Card data is impossible by construction: Quid accepts none, so the adapter has
no field that could carry a PAN and no CVV appears anywhere in this package.
