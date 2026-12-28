# Changelog

What each published version of `paybox-emulator` (npm) and `dsasante1/paybox`
(Docker Hub, mirrored to GHCR) shipped, newest first. A release is a tag:
merging to `main` publishes nothing, and everything under **Unreleased** goes
out with the next tag — see [docs/releasing.md](docs/releasing.md).

## Unreleased

Every adapter was re-checked against its provider's documentation as published
on 2026-12-04. Where a provider changed, paybox follows; each provider page in
`docs/` lists what was checked and what is still not implemented.

- **Stripe: Endive.** A request sending `Stripe-Version: 2026-09-30.endive` (or
  any later version) that includes `payment_method_types` on a PaymentIntent
  (create, update, confirm), a SetupIntent (create, update) or a Checkout
  Session is refused with `parameter_unknown`, as Endive does. Without the
  header nothing changes: paybox's account version is still Dahlia. Checkout
  Sessions take and echo `allowed_payment_method_types`. A session's `ui_mode`
  is now `hosted_page`; it was `hosted`, which no version has ever used.
- **Wise: 2026Q4.** Transfers carry `type` (always `standard`).
  `transfers#state-change` now honours the subscription's `delivery.version`
  (`2.0.0`, `4.0.0`, or `4.1.0` with `data.type`), and the subscription
  endpoints report the version that was asked for. New sandbox endpoint
  `POST /{version}/simulation/transfers/{id}/delivery-update` (2026Q4 and
  later) sends a `transfers#delivery-update` webhook.
- **Quid Payments.** Breaking, because Quid's own contract changed:
  - Cash deposit is off by default, as it is at Quid: cash slips and cash
    attempts answer `409 RAIL_UNAVAILABLE`, and `allowed_rails` no longer lists
    `cash`. Set `providers.quiddpay.cashDeposits: true` to keep the old flow.
  - `GET /payouts/{id}/evidence/{evidence_id}` is gone, and so is a payout's
    `evidence` list. Use `GET /payouts/{id}/confirmation` (`/receipt` still
    works) and its `Quid-Confirmation-Number` header.
  - Payouts gain `paid_at`, `returned_at`, `confirmation_available` and the
    `returned_*` / `return_status` fields. Recipients say
    `purpose: "recipient"`, gain `verification_required`, and the recipient
    endpoints add `category`, `groups`, `payout_method_enabled` and
    `recipient_reference`.
  - Deleting a recipient archives it (`status: inactive`) instead of removing
    it; an archived recipient cannot be paid. New: `POST
    /payouts/recipients/{id}/archive` and `PATCH /payouts/recipients/{id}`
    (category only).
  - The public checkout session and `checkout/options` follow the published
    shapes (`line_items`, `theme`, `return_to_merchant_url`, banks with
    branches, and more).
- **WeWire: sub-customers reshaped.** `POST /v1/subcustomers` takes
  `firstName`/`lastName` (individual) or `businessName` and `businessType`
  (business), always requires `purpose`, takes an optional unique
  `referenceId`, and answers `200`. The entity reports `purpose`,
  `onboardingStatus`, `enhancedKycStatus`, `businessId` and `referenceId`
  instead of `kycStatus` and `phone`. A sub-customer can be fetched by id,
  email or `referenceId`, and the list takes every documented filter.
- **Tingg.** `checkout-charge` now requires `customer_email`, `due_date`,
  `invoice_number`, `request_description`, `is_offline` and
  `payment_option_code`, as its reference page does. New sandbox endpoint
  `POST /v3/checkout-api/simulation/request` pays a charged request at once.
- **Kora.** Card and mobile-money charges refuse a `reference` shorter than
  eight characters.
- Paystack and Flutterwave had no change to anything paybox serves.

New features the providers published, now built too:

- **Stripe: pause and resume a subscription.** `POST /v1/subscriptions/{id}/pause`
  (Endive) moves it to `paused`: no invoices, no new periods, and
  `status_details.paused` says when and why. `POST …/resume` takes
  `billing_cycle_anchor` (`now`, the default, bills at once; `unchanged` keeps
  the cycle) and `payment_behavior: resume_on_payment_success`.
  `customer.subscription.paused` and `.resumed` are sent. `paused` is a new
  canonical subscription status in core; no other adapter produces it.
- **Quid Payments: recipient groups, payout pricing, payout batches and CSV
  imports.** Groups organise recipients (`group_ids` on a recipient now
  works). `GET /payouts/pricing` describes the fee the quote charges. A batch
  is a draft of up to 500 items, quoted (`terms_hash`, five minutes) and
  submitted whole or not at all; versions, cancel, replacement, items and a
  masked CSV export are there. CSV imports preview recipients or payouts row by
  row; accepting one is a dashboard action at Quid, so paybox adds
  `POST /quiddpay/paybox/payout-imports/{id}/accept`.
- **Bachs: apps (OAuth), seller access, account closure and compliance files.**
  An app registered with `POST /bachs/paybox/apps` runs Bachs' whole OAuth
  flow: an approval page, PKCE S256, one-hour access tokens scoped to the
  approved permissions, rotating refresh tokens (a reused one ends the
  connection), revocation, and `app.deauthorized` for every way a connection
  ends. Accounts take `dashboard` modes, login links and invites;
  `closure-check` and `DELETE /v1/accounts/{id}` close one soft; and
  `POST /v1/files` uploads private compliance files.
- **Wise: the rest of 2026Q4.** Account details by id, the GB business lookup,
  case file uploads, GPI tracking, SAML single sign-on, and Bring Your Own PSP
  settlement allocations, HMAC-signed exactly as Wise publishes (its test
  vector is pinned in the suite), with the funds simulation and the
  `settlement#funds-received` and `allocations#state-changed` webhooks. The
  HMAC secret is printed in the startup banner.
- **Kora: every step-up.** Kora's published test cards now follow their own
  paths: no authentication, `PIN`, `PIN` then `OTP`, 3-D Secure (on paybox's
  secure page), `AVS` and Verve `CARD_ENROLL`, plus the insufficient-funds
  card. A wrong PIN, OTP or address keeps the step with `attempts_left`; the
  third fails it with Kora's message. Kora's mobile-money numbers follow its
  table (OTP first for GHS, XOF and TZS; straight to the STK prompt for KES,
  XAF and EGP), and a number ending `0004` reaches the `REDIRECT` step on
  paybox's telco page. Any other card or number behaves as before.
- **WeWire: sub-customer KYC and virtual accounts.** Breaking: a new
  sub-customer starts `DRAFT`, as at WeWire, and cannot pay out
  (`400 BUSINESS_KYC_INCOMPLETE`) until it is `APPROVED`. Set
  `providers.wewire.autoApproveSubCustomers: true` to keep the old
  approved-at-creation behaviour; sub-customers created by 0.6.0 stay
  approved. Individual KYC, business KYC (company details, documents,
  beneficial owners, submission), hosted KYC links, Enhanced Due Diligence,
  and the sandbox's automatic business review (a postcode like `SW1Y` or a
  malformed US EIN comes back `RESUBMISSION` with `feedback`) are all served.
  Virtual accounts in USD, EUR, GBP and GHS run `REQUESTED → PENDING →
  ACTIVE` (or `DENIED` in an excluded location), can be suspended and
  reactivated, and take WeWire's `simulate-deposit`, which credits the
  sub-customer's wallet and appears in `GET /v1/transactions`. New webhooks:
  `subcustomer.kyc_status_updated`, `subcustomer.enhanced_kyc_status_updated`,
  `subcustomer.beneficial_owner.status_updated`,
  `virtual_account.status_updated` and `transaction.pay_in`. An individual is
  decided with the emulator-only `POST
  /wewire/paybox/subcustomers/{id}/kyc-decision`, because WeWire leaves that
  to "your WeWire contact".
- **Quid Payments: part returns.** The emulator-only `POST
  /quiddpay/paybox/payouts/{id}/return` has the rail return a paid payout in
  part (`payout.partially_returned`; the payout stays `paid`) or in full
  (`payout.returned`). A repeated `return_reference` credits nothing twice.
  Payouts report cumulative `returned_principal_minor`/`returned_fee_minor`,
  and `return_status` now reads `partial` or `full`, Quid's enum; it read
  `returned`, which Quid never sends. `payout.approval_required`,
  `payout.reconciled` and `payout.reconciliation_exception` stay unsent: Quid
  sends them only in Live, and paybox emulates Test.
- **Stripe: the rest of Endive that paybox's objects touch.** On an Endive
  request every PaymentIntent carries `payment_record: null`: Stripe fills it
  only for an account with Orchestration, which paybox's account has not.
  Checkout Session create now reads `ui_mode`. `hosted_page` works as before.
  `form`, `elements` and `embedded_page` are refused with `param: ui_mode`,
  because Stripe.js draws them on your site and paybox does not emulate it.
  Before, `ui_mode` was ignored and a hosted page served whatever was asked.
- **Bachs: app distribution and publishing.** Apps take their details
  (icon, description, links, support email, install URL, a reason per
  permission) and start private. The emulator-only `POST
  /bachs/paybox/apps/{id}/publish` runs Bachs' eight checks, including a
  signed `app.webhook_test` your webhook must answer with a 2xx, and makes the
  app unlisted or public. A published app is checked again before an edit
  saves. `GET /bachs/paybox/app-directory` lists public apps, and the approval
  page shows Bachs' warning for a private app and **Verified business** for a
  published one. paybox never loads your links and has no live payments, so
  the money-permission check always fails (docs/bachs.md).
- **Rules the review of this release settled.** A `Stripe-Version` that is not
  a dated version (`latest`, a typo) runs under the account version rather
  than Endive; real Stripe would answer `400`. A Bachs subscription that
  paybox's control API pauses charges nothing: renewals pass unbilled, plan
  changes are refused, and recovery retries wait for the resume. The control
  API's `POST /api/subscriptions/{id}/disable` now accepts only
  `non_renewing`, `cancelled` or `paused`; any other status is a `400`.
  Quid returns, payouts and batch submissions are serialised, so two identical
  returns credit once and a batch is paid whole or not at all. A Bachs OAuth
  code submitted twice at once makes one connection, and the second use ends
  it, as a reuse does; a refresh token sent twice at once does the same. A
  deleted or suspended Bachs app's tokens stop at once, whatever was in
  flight. A `Stripe-Version` carrying a beta flag (`…endive; foo_beta=v1`) is
  read as the version before the `;`.
- **Kora: server calls take the secret key.** A test public key
  (`pk_test_…`) on any Kora API call is now a `401` that says to use the
  secret key, as Kora's card guide does; the public key is for Kora's
  client-side checkout. `PAYBOX_ALLOW_ANY_KEY=1` lifts it (#59).
- **Security:** fastify 5.12.10 (four high advisories, including
  CVE-2026-147697) and semver 7.8.6 (a medium ReDoS reached through fastify),
  both lockfile-only (#58).
- **No half-done work after a crash.** A Quid return's reference is recorded
  in the same transaction as its credit, so a repeated reference never
  credits twice. A Wise settlement's money, its intents and `MATCHED` commit
  together, and one cut short is finished by the next read or funds. A Bachs
  connection's tokens, its webhook endpoint and its 90-day expiry are written
  together. A Quid import accept, or a batch replacement, commits whole.
  A Bachs connection's end commits whole, and its expiry job no longer ends a
  connection a refresh just extended. A Bachs refund's hold, record and
  settlement commit with the refund. A WeWire payout's settle job commits with
  the payout, two requests with one `idempotencyKey` make one payout, and a
  retry after a crash answers with the payout already made (a changed body is
  a `409`). The field order of a WeWire request body no longer matters to a
  key recorded from now on; a key recorded by 0.6.0 still replays when its
  request is sent again in its original order. A Quid batch submission cut
  short can be finished by submitting again, or closed by cancelling it,
  which keeps what was already paid. A Wise row of 0 no longer blocks its
  settlement, and an amount smaller than one minor unit
  is refused before anything is stored. Engine seams: `apply(tx)` on
  `createTransfer`, `transitionTransfer`, `reverseTransfer` and `createRefund`,
  `tx` on `creditBalance`/`debitBalance` (docs/architecture.md). For the same
  seed, ids now differ from 0.6.0 for a Wise settlement, a WeWire payout or
  disbursement, a Bachs refund and a Bachs app code exchange, because the
  adapter's writes now draw their ids inside the engine's transaction, before
  its event id. Runs of this version are still identical to each other.
- **Stripe state errors carry Stripe's own code**, or none: a refusal on a
  PaymentIntent, SetupIntent or PaymentMethod names that object's
  `*_unexpected_state`, a charge captured twice is `charge_already_captured`,
  adding a line to a finalized invoice is `invoice_not_editable`, and
  subscriptions, paying/voiding/finalizing invoices, Checkout Sessions,
  payouts and refunds carry no `code`, as Stripe documents none for them.
  Before, every one said `payment_intent_unexpected_state`, including a refund
  refused because its PaymentIntent had not succeeded.
- **Quid import batches are always created.** A long import reference no
  longer truncates into another import's batch name, and a batch already
  holding the name no longer blocks the accept (docs/quiddpay.md).

## 0.6.0 — 2026-12-04

- **Your app's clock** ([time.md](docs/time.md#your-apps-clock)). Most flaky
  payment tests come from time, not the provider: the app reads the wall
  clock while paybox's is frozen or advanced. paybox now helps keep the two
  together.
  - **`x-paybox-now`** on every provider API response and every webhook
    attempt: the virtual instant of that response or attempt. A retry carries
    its own instant. The header is computed per attempt and never stored, and
    CORS exposes it to browser apps.
  - **`paybox-emulator/testing`**, a new dependency-free entry point.
    `connectClock(url)` follows the emulator's clock over the event stream,
    and `clock.advance('2h')` returns only once paybox has run every due job
    and the local clock has moved too. Pass `{ timers: vi }` (or `jest`, or
    a Sinon clock) to move fake timers with it, for apps that call
    `Date.now()` directly. Also `nowFromHeaders(headers)` and `getTime(url)`.
  - **`PAYBOX_VIRTUAL_DATE=1`** (`http.virtualDate`) stamps the HTTP `Date`
    header with virtual time. Off by default.
- **Signature-skew chaos** ([time.md](docs/time.md#testing-your-verifiers-tolerance)).
  `paybox webhook chaos --signature-skew -6m` (or `signatureSkew` on
  `POST /api/webhooks/chaos`) dates every timestamped signature that far from
  the attempt, for Stripe, WeWire, Bachs and Quid Payments. This tests that a
  verifier both enforces its tolerance and accepts a signature inside it.
- **A hint when a refusal is really a clock problem.** A timestamped signature
  refused with a 400, 401 or 403 while the clock is frozen, more than a minute
  off the wall clock, or skewed by chaos now records why in the delivery's
  `errorMessage`. `paybox webhook list` prints the hint under its table.
- **Start-at presets** ([time.md](docs/time.md#starting-at-a-boundary)).
  `PAYBOX_START_AT` and the new `paybox start --start-at` accept
  `month-end`, `leap-day`, `year-end`, `dst-london`, `dst-new-york` and
  `lagos-midnight`. Each is a fixed instant just before its boundary.
- `docs/time.md` now lists all four providers that re-sign per attempt. It
  used to name only Stripe and WeWire.
- `npm run smoke:package` reads `npm pack --json` output from npm 12 as well
  as earlier versions, and now imports `paybox-emulator/testing` from the
  installed tarball.
- **Security:** dependencies with known advisories updated: undici 8.14.1
  (four critical, including CVE-2026-109383; undici sends every webhook),
  fastify 5.12.8, @fastify/multipart 10.1.9 and fast-uri, plus express 5.3.0
  in `examples/express-paystack`.

## 0.5.0 — 2026-10-11

- **Bachs: Connect, part three**
  ([contract](docs/bachs.md#checkout-settings)).
  - **Checkout settings:** `/v1/accounts/checkout/settings`, per owner. These
    set which methods a checkout offers, and `fee_preference`.
    `customer_pays` adds the processing fee on top: a `29.00` charge on a USD
    card is `30.85`, and the merchant settles `29.00`.
  - **Listings:** `/v1/payment-methods`, `/v1/payment-methods/rails` and
    `/v1/currencies/supported`.
  - `POST /v1/charges` is now fully compatible.

- **Bachs: Connect, part two**
  ([contract](docs/bachs.md#split-payments)).
  - **Split payments:** a direct charge with a `platform_fee`, and destination
    charges (`transfer_data`), fee-first or share-first. The seller's share is
    sent as a `kind: payout` transfer when the sale settles.
  - **Platform fees:** `/v1/platform_fees`, readable by either party.
  - **Transfers:** `/v1/transfers` between a platform and its accounts,
    including `destination: "self"` for an account sending money back.
  - **Fees:** `fee_paid_by` and `settlement_amount` follow who actually paid
    the processing fee.
  - **New webhook:** `transfer.created`, on the account involved.

- **Bachs: Connect, part one**
  ([contract](docs/bachs.md#how-connect-behaves)).
  - **Accounts:** connected accounts, persons, company and person documents,
    capabilities, requirements, and onboarding links with paybox's onboarding
    page. paybox's review controls stand in for Bachs' reviewers.
  - **`X-Account-Id`:** runs any request as a connected account. Everything an
    owner creates (products, customers, checkouts, payments, refunds,
    disputes, payouts, destinations, schedules, conversions, the virtual
    account, uploads, webhook endpoints) is its own, and its balance is too.
  - **Direct charges:** a checkout created as an account is a direct charge,
    paid into the account's balance.
  - **Webhooks:** `account.updated` and `capability.updated` are new. An
    account's events carry it as `organization_id` and `account`, and reach
    the platform's `event_source: connect` endpoints.
  - Split payments, platform fees and transfers come next.
- **Customers are unique per owner, not per provider** (migration 0024). This
  changes nothing for providers without connected accounts.

- **Bachs: disputes**, the fourth phase of its API
  ([contract](docs/bachs.md#how-disputes-behave)).
  - **Disputes:** list, get, save evidence (`409 DISPUTE_NOT_EDITABLE`,
    `410 DEADLINE_PASSED`) and submit.
  - **Money:** the $15 fee is taken when a dispute opens, and the disputed amount
    is set aside until the ruling. A loss keeps it and can take the balance
    negative, which blocks payouts. A refund before the ruling prevents the
    dispute.
  - **Early dispute warnings:** a $29 fee, once per payment.
  - **Uploads:** dispute documents and general uploads (`multipart/form-data`),
    and product `media`, which `PATCH /v1/products` now honours.
  - **Test controls:** paybox's own, to open a dispute and to give the
    network's ruling, since Bachs' sandbox has no trigger for either.
  - **New webhooks:** `dispute.created`, `dispute.updated`.
  - **Generic tooling:** a dispute opened with `paybox dispute` or the control
    API on a Bachs payment is a Bachs dispute.
- **Fix:** storage silently dropped a change to a dispute's `dueAt` or
  `category`.

- **Bachs: money out**, the third phase of its API
  ([contract](docs/bachs.md#how-money-out-behaves)).
  - **Payouts:** payout destinations (bank, mobile money, crypto wallet),
    payouts, and cross-currency payout quotes (30 seconds, single use).
    Bachs' test destinations decide the outcome: 999/0001112223 completes,
    998/0001112224 fails.
  - **Schedules:** payout schedules (`/v1/balance_settings`): daily, weekly,
    monthly or instant, run on paybox's clock.
  - **Conversions:** USD <-> NGN.
  - **Virtual account:** the account's NGN virtual account, with a paybox test
    control to deposit into it, since Bachs has no way to simulate one.
  - **Reference lists:** payout currencies, banks, mobile-money providers,
    bank-account resolve.
  - **New webhooks:** `payout.created`, `payout.paid`, `payout.failed`,
    `conversion.completed`.
  - Transfers come with Connect, since they move money only to connected
    accounts.
- **Behaviour change: Bachs balances are USD and NGN only.**
  `GET /bachs/v1/balances` used to show one balance per collected currency.
  - A GHS mobile-money collection showed as a GHS balance. Bachs holds only
    USD and NGN and converts the rest when it settles, so paybox now does too.
  - The rates are fixed, and listed in docs/bachs.md.
  - `total_balance_usd` now counts NGN at that rate.
  - **Balances are net of Bachs' processing fee**, as `settlement_amount`
    always said; the fee comes off when a collection settles.
  - Both USD and NGN are always listed.
  - **If your tests read a non-USD/NGN Bachs balance:** read the USD balance
    instead.

- **Bachs: subscriptions and saved cards**, the second phase of its API
  ([contract](docs/bachs.md#how-billing-behaves)).
  - **Subscriptions.** A recurring product in a checkout starts a subscription
    (it used to answer `501`), with trials. There are
    `GET`/`PATCH`/`DELETE /v1/subscriptions`: plan changes prorated to the
    cent, trial moves, card changes, metadata, and cancelling now or at the
    period's end.
  - **Renewals on paybox's clock.** Bachs' sandbox cannot advance time, so
    paybox is where renewals and recovery are testable. A failed renewal goes
    `past_due` and is retried on days 1, 4 and 9, then cancelled. With
    `bachs.subscriptionRecovery: unpaid` it is left `unpaid` instead.
    Downgrades become customer credit, applied to the next invoice.
  - **Saved cards.** `save_payment_method`, with or without a charge.
    `POST /v1/charges` charges a saved card off-session, at a fixed
    1 USD = 1,500 NGN when the currencies differ. Bachs' test card
    `4000000000000341` saves and then declines.
  - **Also:** product groups, and the customer portal (`portal-sessions` and
    paybox's portal page).
  - **New webhooks:** `customer.subscription.*`, `invoice.*` and
    `payment_method.saved`.
  - No other provider's billing changed: Bachs runs its own renewal jobs
    rather than the shared runner.
- **Fixed: ids repeated after a restart.** On a database file, every start
  began the seeded id stream again. The first ids after a restart were ones
  already stored, and the write failed with `UNIQUE constraint failed`. Inside
  a job, that failure killed the job: a webhook retry, a payment expiry, a
  renewal.
  - A database now counts its starts (migration 0023), and each start after
    the first mints ids, and generated references such as WeWire's, from a
    stream of its own.
  - Local credentials are unchanged, and so are a fresh database and
    `:memory:`.
  - The same seed with the same restarts still mints the same ids.
  - A database from an earlier version is recognised as already started.

## 0.4.0 — 2026-10-11

- **Behaviour change: virtual time survives a restart.** With a database
  file, a restart used to rewind the clock to `PAYBOX_START_AT`, or to the wall
  clock if it was unset. That could put the clock earlier than events and jobs
  already in the database, so jobs that had been due stopped being due, and any
  `time advance` was lost.
  - The clock is now recorded on every change (migration 0022), and a restart
    resumes it: frozen at its instant, or flowing with its offset.
  - **If you relied on a restart to go back to `PAYBOX_START_AT`:** change the
    value, or start from a fresh database. A changed `PAYBOX_START_AT` is still
    honoured, so the documented way to reach an earlier date works as before.
  - `:memory:` (the usual choice for test suites) is unaffected.
  - An older paybox opening the same database ignores the recorded clock and
    rewinds as it always did. Upgrading again then resumes from the last
    clock this version recorded, which may be earlier than what the older one
    wrote. Change `PAYBOX_START_AT` (or start fresh) after a downgrade.
- **The API reference at `/docs` lists Quid Payments and Tingg.** Their routes
  were missing from `/openapi.json` since each was added: the document
  iterated a hand-kept copy of the provider list that nobody updated. Every
  place that enumerates the served surface — the OpenAPI document, `paybox
  coverage`, the generated README block — now reads one list
  (`@paybox/api/coverage`), and a test fails if a provider is missing from it.
- **A manual webhook retry records the attempt it grants.** `paybox webhook
  retry`, the dashboard's Retry button and `POST /api/webhooks/deliveries/:id/retry`
  always sent one more attempt, but the delivery row kept its old
  `maxAttempts`, so the log read "attempt 3 of 2". The row now says what was
  allowed.
- **A ninth provider: Bachs** — `/bachs`, the first phase of its API:
  [contract](docs/bachs.md).
  - **Endpoints.** Checkout sessions with paybox's hosted page, payments,
    products, customers, refunds, balances, and Bachs' full webhook-endpoint
    API (events, attempts, resend, replay, metrics, secret rotation).
  - **Collection.** All five rails: card, NGN bank transfer, nine mobile-money
    corridors, and crypto with under- and overpayment.
  - **Pricing.** Fixed, free and pay-what-you-want checkouts.
  - **Not yet.** Subscriptions, saved cards, payouts, disputes and Connect
    are later phases and answer `501`.
- **Webhook delivery can now stop early, for providers that ask.** The new
  delivery status `failed` means the provider treats the response as a
  refusal: Bachs stops on most `4xx` and every `3xx`. `exhausted` still means
  the retries ran out. A stopped delivery is never sent again by a stale job.
  For every other provider, delivery is unchanged.
- **Signing-secret rotation overlap.** An endpoint can sign with a rotated-out
  secret until it expires (migration 0021).
- **Six more currencies**: TZS, UGX, XAF, RWF, MWK and ZMW, for Bachs'
  mobile-money corridors.

- **Tingg is named wherever the other providers are.** It was in the generated
  endpoint tables but not in the hand-written prose beside them: the landing
  page's description, notice and docs index, the README's introduction and
  contract links, the npm description and keywords, and the Docker Hub short
  description. The documentation pages that enumerate providers — the control
  API's `provider` filter and `GET /api/providers` example, the `providers:`
  config block, the getting-started `.env`, the surfaces diagram, the transfer
  and vocabulary notes in the payment lifecycle, and the key-shape list in
  troubleshooting — now list Quid Payments and Tingg too. Nothing served
  changes.

## 0.3.0 — 2026-09-21

- **An eighth provider: Tingg** (Cellulant) — `/tingg`, 11 endpoints,
  [contract](docs/tingg.md). Two APIs served from one prefix: Checkout 3.0
  (OAuth2 bearer *plus* an `apiKey` header, REST, `snake_case`) and Payouts
  (BEEP — credentials in the request body, RPC on a `function` field,
  `camelCase`). They share almost nothing, but a real client points one base
  URL at `api.tingg.africa` and calls both, so prefix follows what a client
  targets rather than how different the APIs are. Express and custom checkout,
  the mobile-money prompt, query, acknowledgement, refunds, and five BEEP
  functions including a float balance folded from the same ledger a payout
  reserves against. No card rail: Tingg documents `source_Of_funds` only as an
  "encrypted string", and guessing the scheme would mean inventing the one
  thing a developer's encryption code has to match exactly.
- **A 2xx is no longer assumed to mean "delivered".**
  `WebhookFormatter.interpretResponse` lets an adapter decide what a
  subscriber's response actually meant. Tingg reads a `status_code` out of the
  response **body** — 183, 180 or 188 — and re-posts until it sees one, so an
  integration answering a bare `200 OK` is correct against every other
  provider here and gets re-posted for twenty-four hours in production. The
  hook is consulted only after the HTTP layer already succeeded, so no
  formatter can mark a 500 or a timeout delivered. Absent, behaviour is
  unchanged.
- **A formatter can carry its own retry ladder** (`WebhookFormatter.retry`).
  Tingg's is a flat 30 seconds bounded by elapsed time rather than attempt
  count; paybox runs the same interval and caps at 20 attempts instead of
  2,880, with both figures stated in its contract. The global switch still
  wins, so turning retries off turns them off everywhere.
- **A webhook can name its own destination** (`FormattedWebhook.deliverTo`).
  Tingg has no dashboard-registered callback address — it arrives per request —
  so two concurrent checkouts can legitimately name two URLs, and neither may
  receive the other's notification.
- **A seventh provider: Quid Payments** (`/quiddpay`, 36 endpoints,
  [contract](docs/quiddpay.md)). The first hosted-checkout adapter here: a
  merchant creates a session, redirects the payer to `checkout_url` and waits
  for a signed webhook, so the emulator serves the **public checkout API** the
  hosted page itself calls as well as the merchant one. Mobile money, bank
  transfer and cash deposit slips; invoice lines and service codes; payouts
  with recipients, quotes, a ledger-folded balance and PDF receipts; and
  Quid's own published test endpoint for settling a rail no teller can
  confirm locally. There are no card payments, because Quid has none.
  Transcribed from Quid's published OpenAPI document (contract `2026-06`).
- `PaymentMethod` gains **`cash`**. A payer handing notes to a teller against
  a deposit slip debits no account of theirs, so none of the existing members
  described it.
- **Every list query now sorts on a second, unique column.** `created_at` is
  not unique under a frozen clock — every row written in one operation shares a
  timestamp to the millisecond — so twenty-eight queries were leaving SQLite
  free to return tied rows in any order it liked. That broke determinism for
  anything reading a list, and broke `LIMIT`/`OFFSET` paging outright once a
  tie spanned a page boundary. Tiebreaker is `sequence` for `events`, `jobs`
  and `balance_ledger`, `id` elsewhere.
- **Wise's seeded profiles are ordered explicitly**, so `GET /v2/profiles`
  answers the same way whether the pair was just created or read back from
  storage. The two paths previously agreed only by coincidence.

## 0.2.1 — 2026-08-31

- The `/docs` API reference lists **every route the emulator serves**,
  generated from the coverage manifests the test suite enforces against the
  router — grouped per adapter, each entry carrying its coverage status and a
  pointer to its contract. Schemas remain hand-transcribed only (#31).

## 0.2.0 — 2026-08-31

- **Flutterwave v4 webhooks** are delivered in v4's
  `{webhook_id, timestamp, type, data}` envelope, signed with
  `flutterwave-signature`, chosen per the resource that created them;
  v3-created resources keep `verif-hash`. Emulator-internal keys no longer
  leak into echoed `meta` (#25, #28).
- **Webhook endpoint secrets default per provider** — `whsec_…` for Stripe
  and WeWire, the provider's own local key otherwise — instead of the
  Paystack key for every provider, and an unknown provider is refused with
  400. The dashboard's endpoint form asks which provider and which secret,
  with click-to-copy (#24, #27).
- **`/docs` renders the Scalar API reference** — self-hosted, works offline —
  instead of a pretty-printed JSON dump; three declared-but-unused
  dependencies removed (#26, #27).
- **Ctrl+C announces shutdown, and a second Ctrl+C force-quits** instead of
  waiting out a blocked close (#29).
- Fixes from an end-to-end pass: reset atomicity, the clock's refusal to
  rewind, scenario-step edge cases, transfer-reference uniqueness, and
  adapter-contract gaps (#22).
- The user documentation set: concepts, configuration, control-API reference,
  test instruments, payment lifecycle, time control, per-provider integration
  guide, testing/CI guide, dashboard, troubleshooting (#23).

## 0.1.2 — 2026-08-30

- One version number is stamped into the API as well as the CLI, so
  `/api/health` and `paybox --version` agree (#19).

## 0.1.1 — 2026-08-30

- The first complete release: the `paybox-emulator` npm package (bundled
  launcher, Node ≥ 22.5, no native addons) and the `dsasante1/paybox` image
  (amd64 + arm64, also pushed to GHCR), published from a `v*` tag by one
  workflow (#17, #18).

## 0.1.0 — 2026-08-29

- Published to npm, but its release run did not complete: there is no 0.1.0
  image and no GitHub Release. Superseded by 0.1.1 within hours; recorded
  here because npm versions are immutable and it remains installable.
