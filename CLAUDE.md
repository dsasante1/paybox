# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

**paybox** is a local payment-infrastructure emulator: a developer points an existing Paystack/Stripe/Flutterwave/Kora integration at localhost and exercises realistic payment flows — pending mobile-money authorization, webhook retries, duplicate deliveries, timeouts, refunds, idempotency — deterministically, with no provider sandbox.

`idea.txt` is the full product spec. It is **kept locally and not committed** — it is a working brief rather than documentation, and the repository is public. Source comments cite it as "spec §N" (e.g. `spec §18` = refunds); `docs/spec-references.md` indexes every section the code cites, for anyone without the file. If you have `idea.txt`, read the relevant section before changing behaviour it describes.

`docs/architecture.md` explains the three decisions everything follows from (virtual time, the job table, the event log). `docs/paystack.md` is the coverage contract. `CONTRIBUTING.md` lists the non-negotiables. `docs/README.md` indexes the user-facing documentation (concepts, providers, control API, configuration, test instruments, lifecycle, time, testing, dashboard, troubleshooting); keep those pages in step when behaviour they describe changes.

## Current state

All packages are implemented and the vertical slice runs end to end: `shared`, `core`, `storage`, `webhooks`, `simulator`, `providers/paystack`, `apps/api`, `apps/cli`. `npm start` serves the API, dashboard and OpenAPI docs; `npm run cli -- …` drives it.

**The published artifact is `paybox-emulator` on npm** (`npx paybox-emulator start`; the installed command is `paybox`) **and `dsasante1/paybox` on Docker Hub** (also pushed to `ghcr.io/dsasante1/paybox`, but Docker Hub is the address the docs use). The workspace packages export TypeScript source and are private, so none of them is installable on its own; `apps/paybox` is the one package that ships. `scripts/build.mjs` bundles the `@paybox/*` code into `apps/paybox/dist/paybox.js` and leaves third-party packages as ordinary dependencies — then fails if `apps/paybox/package.json` and the bundle's actual imports disagree in either direction. `apps/paybox/bin/paybox.js` is the launcher: it refuses Node < 22.5 with a readable message and keeps `node:sqlite`'s ExperimentalWarning off stderr on Node 22. `scripts/smoke-package.mjs` installs the packed tarball into an empty directory and runs it; CI runs both. A `v*` tag runs `.github/workflows/release.yml`; `docs/releasing.md` has the one-time setup. (`paybox` itself on npm is an unrelated 2013 client for the French Paybox gateway, hence the name.)

**All nine providers are implemented**, each partially: Paystack, Stripe, Flutterwave, Kora, Quid Payments, Tingg, WeWire, Wise and Bachs. Flutterwave ships two live APIs — v3 (`FLWSECK_TEST-` keys, `{status:"success",…}`) and v4 (OAuth2, `{status:"failed", error:{…}}`) — with different authentication, envelopes and webhook signatures, so they are **two adapters** at `/flutterwave/v3` and `/flutterwave/v4` rather than one with a flag. Tingg is the mirror image: Checkout 3.0 and Payouts share even less (OAuth+apiKey headers vs credentials in the body; REST vs RPC; snake_case vs camelCase; two envelopes), but a real client points **one** base URL at `api.tingg.africa` and calls both, so they are one adapter at `/tingg` with two route groups. Prefix follows what a client targets, not how different the APIs are.

Coverage for each is documented honestly in `docs/paystack.md`, `docs/stripe.md`, `docs/flutterwave.md`, `docs/kora.md`, `docs/quiddpay.md`, `docs/tingg.md`, `docs/wewire.md`, `docs/wise.md` and `docs/bachs.md` — those files are contracts, not marketing. If something is missing from one, assume it is not implemented.

**The contract is enforced, not just written.** Each adapter declares what it serves in a `coverage.ts` manifest, and `tests/coverage-drift.test.ts` fails if the manifest and the router disagree in either direction, or if an entry has nothing in the provider's docs file. The README's endpoint table — and the landing page's — is generated from the same manifests (`npm run generate`, `scripts/generated-blocks.ts`) and a test fails if either is stale, so the counts on the repo's front page cannot overstate what the emulator serves. That script owns every generated block in a published page, including the version the landing page's title plate prints. `paybox coverage` prints the same figures; `paybox coverage <provider>` breaks one down.

**Adding a route therefore means adding a manifest entry** — the build will tell you if you forget.

`.github/workflows/ci.yml` runs typecheck, lint, the full suite, the package build and the packed-tarball smoke test on every pull request and every push to `main`, across Node 22 and Node 24, and a separate `image` job builds and boots the Docker image. The coverage contract and the determinism rules only protect anything if they actually run.

**`main` is protected**: both `verify` checks and the `image` job are required, administrators included, and force-pushes are refused — the repository is public now, which is what made that available. Two older client-side guards remain, and both are guards rather than gates: `npm run ship -- <pr>` merges only when every check has passed (and refuses a PR with *no* checks), and `.githooks/pre-push` refuses a direct push to `main`. `npm install` wires the hook up via `core.hooksPath`. `docs/ci.md` has the details.

Adding Tingg was the test of the *webhook* layer, and it also needed three seams rather than a rewrite: `WebhookFormatter.interpretResponse` (a 2xx is not an acknowledgement at Tingg), a per-formatter `retry` policy (a flat 30-second ladder, not exponential), and `FormattedWebhook.deliverTo` (Tingg's callback address arrives per request, not from a dashboard). All three are opt-in, so the seven other adapters are unaffected by construction. See `docs/architecture.md`.

Adding Bachs was the first time a webhook *failure* mattered as much as a success, and it needed more seams than any earlier adapter. All of them are opt-in, and `docs/architecture.md` ("Seams Bachs needed") explains each.
- **`classifyResponse`**: Bachs stops on most `4xx` and every `3xx`, recorded as the delivery status `failed`, which nothing set before.
- **`SigningContext.secrets` with `WebhookEndpoint.previousSecrets`** (migration 0021): a 24-hour rotation overlap.
- **`followsEndpointChanges`**: queued retries obey a disabled endpoint or a changed URL.
- **`afterAttempt`**: per-attempt history and auto-disable.
- **`ResendOptions`**: single-try resends.
- **Engine `recordEvent`**: events for a resource with no payment.
- **`updateCustomer(…, { event: true })`**: an opt-in `customer.updated`.

Adding Stripe was the test of the injection design, and it needed three new seams rather than a rewrite: a `retry` transition flag (Stripe's PaymentIntent has no terminal failure), a clock-aware webhook signature with per-attempt re-signing, and webhook fan-out (one canonical event can be several provider events). All three are in `docs/architecture.md`.

Paystack coverage is now broad: transactions, all five documented `/charge` channels, stored authorizations (`charge_authorization`, the PIN/OTP loop), plans/subscriptions/invoices, subaccounts and splits, a balance ledger, disputes, dedicated virtual accounts, and reporting endpoints. **The authoritative source is Paystack's official OpenAPI spec** — `PaystackOSS/openapi`, `dist/paystack.yaml`, pinned at blob `efa5c8d25611a60f01fd8ce59352fb38b7edfbfb` — because `paystack.com/docs` returns HTTP 403 to automated fetches. Cite the `operationId` and that SHA next to anything derived from it. Where the spec types a response generically (every `/charge` envelope; all of `/settlement`), `docs/paystack.md` says so rather than inventing a shape.

Three endpoints are **emulator-only** and must never be presented as Paystack surface: `POST /paystack/dispute` (a chargeback originates with the payer's bank), `POST /api/dedicated-accounts/:number/credit`, and `POST /api/balance/credit`. Each exists because the flow would otherwise be untestable locally.

The dashboard is a single self-contained HTML document served from `apps/api/src/dashboard.ts`, not a React/Vite app. That was a deliberate trade to keep `npm install -g` free of build artifacts; a React dashboard is the intended upgrade.

Not built yet: transport interception for SDKs with a hardcoded host, the Postgres dialect, `paybox stop` (start runs in the foreground), and settlements — the OpenAPI spec gives `/settlement` no response schema at all, so there is nothing to emulate faithfully.

Provider-specific facts worth knowing before touching an adapter:

- **Flutterwave v3's webhook "signature" is not one.** `verif-hash` is the merchant's secret sent verbatim; the body is not signed and tampering is undetectable. Reproduced faithfully rather than improved on — see `packages/providers/flutterwave/src/signature.ts`.
- **Flutterwave v4 webhooks follow the resource, not the formatter.** Everything the v4 API creates is marked `paybox_api_version: 'v4'` in metadata (`providers/flutterwave/src/v4/version.ts`); the single Flutterwave formatter reads the marker, builds v4's `{webhook_id, timestamp, type, data}` envelope (`v4/webhook.ts`, transcribed from Flutterwave's reference schemas) and returns `variant: 'v4'`, which the dispatcher hands back to `sign()` so those deliveries carry `flutterwave-signature`. `FormattedWebhook.variant` is the general seam for any provider with two wire formats. `publicMeta` strips the marker and the `v4_*` scenario keys from every `meta` the v4 API echoes.
- **Kora signs only the `data` object**, so the `event` name sits outside the signature. Also reproduced deliberately, with a test pinning it.
- **Flutterwave sends `charge.completed` for failures too**; Kora has separate `charge.success` / `charge.failed`. The difference between two providers in one market is preserved, not smoothed over.
- **v4's `X-Scenario-Key`** is Flutterwave's own outcome-simulation header (`scenario:auth_pin&issuer:insufficient_funds`). All four card scenarios, 45 issuer responses and five transfer scenarios are honoured.
- Card payloads arrive encrypted: Flutterwave v3 uses **3DES-ECB** in `client`, Kora uses **AES-256-GCM** in `charge_data`. Both are decrypted at the boundary so a developer's existing client works unmodified.
- **WeWire is the only adapter that does not roll its own webhook scheme**: it implements [Standard Webhooks](https://www.standardwebhooks.com) — three headers, `{id}.{timestamp}.{body}` signed, and the HMAC key is the *base64-decoded* portion after `whsec_`, not the literal secret. It is also the only one whose event *name* depends on the corridor rather than the resource: one canonical `transfer.successful` is `disbursement.completed` on the Ghana rail and `transaction.status_updated` offshore.
- **WeWire takes its idempotency key as a body field**, on three endpoints only, so the shared `idempotencyPlugin` (which reads a header) is deliberately not registered for it. The quirk stays in the adapter that has it.
- **Wise signs webhooks with RSA, not HMAC** -- the only asymmetric scheme here. It holds a private key and publishes the public one, so a subscriber verifies without holding any secret. paybox's keypair is embedded in `providers/wise/src/signature.ts`, **private key included and deliberately so**: it is published, proves nothing, and exists only so a developer's verifier can be exercised. It is embedded rather than generated because `generateKeyPairSync` cannot be seeded.
- **Wise's flow is the strictest here**: profile → quote → recipient → transfer → fund. A transfer needs a quote, a quote is single-use and expires in 30 minutes, and creating a transfer reserves nothing -- a separate funding call debits the balance. A funding *rejection* is a `201` with `status: REJECTED`, not an HTTP error.
- **Wise ships its own sandbox simulation endpoints** (`GET /simulation/transfers/{id}/{status}`, `POST /simulation/balance/topup`), which is the same idea as `paybox simulate`. They are implemented as published, so an existing Wise sandbox script drives the emulator unchanged -- and Wise needs no emulator-only funding endpoint, unlike WeWire.
- **Quid Payments is a hosted-checkout product, and the adapter serves both halves.** Its guide says a merchant backend "does not start payment-method calls": you create a session, redirect to `checkout_url`, and wait. So `/quiddpay/api/v1/checkout/**` is **unauthenticated** — a payer's browser holds no API key — and answers with a narrower view of the session than the merchant endpoints do. The emulator's own hosted page drives those same public endpoints rather than a second implementation beside them.
- **A Quid session is not a charge.** It is an invitation to pay, and an *attempt* is the thing on a rail; a payer can fail a mobile-money prompt and then pay by bank transfer against the same invoice. Attempts live in `storage.providerState` (the seam Wise added), never as an engine resource. `open` vs `pending` is load-bearing and deliberately preserved: `open` means payable and untried, `pending` means an attempt is in flight.
- **Quid has no card rail at all**, and says so ("Merchants must not submit card data"), so the adapter has no card schema and no field that could carry a PAN. Mobile-money outcomes are selected by the **phone number**; the PIN only proves the payer is present.
- **Quid ships its own test endpoint** (`POST /api/v1/test/payment-attempts/{ref}/simulate`), the same idea as `paybox simulate` and Wise's simulation routes. It is the only way to settle a bank transfer or a cash deposit locally — there is no teller. Three of its eight outcomes (`pending`, `manual_review`, `amount_mismatch`) deliberately do **not** finalise the session, so no `checkout.session.*` webhook follows them.
- **Quid has cash deposit switched off**, and so does paybox by default: cash slips and cash attempts answer `409 RAIL_UNAVAILABLE`. `providers.quiddpay.cashDeposits: true` turns the rail back on; tests that exercise cash rebuild the app with it.
- **Stripe requests can name a newer API version.** paybox's account version stays `2026-08-26.dahlia`, but a `Stripe-Version` header on Endive or later gets Endive's rules (`providers/stripe/src/version.ts`), starting with `payment_method_types` refused as `parameter_unknown`.
- **`paused` is a canonical subscription status**, reached through Stripe's `POST /v1/subscriptions/{id}/pause` or the control API's `disable` (which accepts only `non_renewing`, `cancelled` and `paused`). It stops renewals like `non_renewing` does (`isRenewable` excludes it; the engine clears `nextPaymentDate`), and resuming sets a new due date. Pause details live in Stripe's providerState, never on the row, whose metadata is echoed as the merchant's `metadata`. Bachs never describes pausing, so its rule is paybox's own: nothing is charged while paused (renewals skipped, plan changes refused, recovery retries deferred a day at a time with the ladder shifted), and an owed invoice, not the raw status, gates renewals and card-change retries.
- **Quid payout batches submit whole or not at all**: every check (references, recipients, quote, cap, balance) runs before the first payout, and each item goes through the same `issuePayout` as `POST /payouts` (`providers/quiddpay/src/batches.ts`). Import acceptance is emulator-only, because Quid makes it a second person's dashboard action.
- **A Bachs app's access token acts as an *independent* business**: a `StoredAccount` with no parent, so `X-Account-Id` cannot reach it and the platform's `connect` endpoints never see its events (`providers/bachs/src/apps.ts`). A preHandler enforces the token's scopes before any route runs. **Never delete an `app-access:` key**: app tokens are `sk_sandbox_`-shaped, so a forgotten one would pass the ordinary key check as the platform. Ended and rotated tokens stay known and answer `401`.
- **Wise's 2026Q4 additions live under the dated version base** (`/wise/{2026Q4+}/…`, `providers/wise/src/q4.ts`); everything older keeps its per-resource `/v1`…`/v4` paths. Settlement allocations are HMAC-signed over the parts' **raw bytes**: `@fastify/multipart` JSON-parses an `application/json` field and loses its text, so that route buffers the body in `preParsing` and splits it itself. `recordEvent`'s `apply` must write through its `tx` argument: the outer storage deadlocks on the transaction the engine holds.
- **Quid sends only *final* checkout events** (`completed`/`failed`/`expired`) but the *whole* payout lifecycle (all six `payout.*`). That asymmetry is the provider's, and is preserved. `test.payment.*` events fan out beside the checkout event, gated on a metadata marker so an ordinary checkout does not double-fire.
- **Tingg signs nothing, and a 2xx is not an acknowledgement.** No HMAC, no signature header, no secret — and the Payouts callback authenticates by echoing the merchant's own username and password *inside the body*. Reproduced deliberately (`providers/tingg/src/signature.ts` explains at length). Tingg re-posts an unacknowledged IPN every 30 seconds for 24 hours until the response **body** carries `status_code` 183, 180 or 188; paybox runs the same interval and caps at 20 attempts, with both figures stated in `docs/tingg.md`.
- **Tingg carries two country vocabularies that disagree**: Checkout sends `KEN`, Payouts sends `KE`. Preserved, not normalised. Amounts are **major units** on the wire, converted in the zod schema like Flutterwave's. Its status vocabulary is numeric (130 pending, 183 successful, 180 rejected), and `status_code` is not consistently an HTTP status — express checkout answers 200, `checkout-charge` answers 1.
- **Tingg's card rail is deliberately absent.** Direct Card's `source_Of_funds` is documented only as an "encrypted string"; the scheme is published nowhere readable, and `dev-portal.tingg.africa` 403s automated fetches the way `paystack.com/docs` does. Blocked on documentation, not effort — do not guess at it.
- **Wise's `reference` is statement text, not an identifier.** Two payouts to the same vendor routinely share one, so the adapter stores `customerTransactionId` (unique by contract) as paybox's `Transfer.reference` and keeps the display reference on metadata.
- **WeWire is FX-centric, and the "no FX conversion" invariant still holds.** The rate lives in `providers/wewire/src/rates.ts` — a fixed table, because a moving rate would break determinism — and a cross-currency payout is stored as integer minor units in the source currency with the destination amount and rate as metadata. The adapter quotes; core only records what was quoted, and `getBalance` still folds per currency.
- **Bachs is checkout-first, and its charge appears only when the payer starts paying.** "The `charge` field is `null` while the session is `OPEN`", so the engine payment is created at the first attempt on the hosted page, not with the session. A free checkout never has one: its `checkout.completed`, and an unattempted session's `checkout.expired`, are recorded with `engine.recordEvent`.
- **A Bachs checkout's status is a projection of its payment**, never stored once a payment exists. Generic tooling such as `paybox simulate`, scenarios and the dashboard moves the payment directly.
- **Bachs owns its expiry** through one job, `bachs.checkout.expire`, registered in `apps/api/src/context.ts`. It covers a session with no payment, an attempt in flight, and a last attempt that failed. The failed case lapses to `expired` through the state machine's `reversal` hatch, so `checkout.expired` still fires.
- **Bachs reports a payment in four vocabularies that disagree.** The payment object says `succeeded`, webhooks `SUCCEEDED`, the checkout `completed` with `payment_status: succeeded`, and refunds say `success` over REST but `paid` in webhooks. All are kept. The source rule: the pinned OpenAPI spec wins for REST shapes, the event pages win for webhook payloads, and every contradiction is listed in `docs/bachs.md`.
- **Bachs' non-card test controls are paybox's.** Bachs says the sandbox page has controls to "succeed, fail, or arrive underpaid" and never describes them, so the hosted page's controls are labelled as paybox's own. Cards use Bachs' published numbers and settle one virtual second later.
- **Bachs owns its billing.** Subscriptions are core rows, but renewals and recovery are the adapter's own jobs (`bachs.subscription.renew`, `bachs.subscription.retry`, registered in `apps/api/src/context.ts`), never the shared `SubscriptionRunner`. Bachs retries a failed renewal on the same invoice on days 1, 4 and 9, then cancels or leaves it `unpaid` (`bachs.subscriptionRecovery`). It also ends a scheduled cancellation at the period end, applies customer credit before charging, and prorates to the cent. Teaching the runner all that would have changed Paystack's and Stripe's renewals. Each job re-reads state under `subscription:<id>` and does nothing when superseded, which is what makes paybox's generic tooling safe to use on a Bachs subscription.
- **A Bachs checkout's completion work follows the payment's own success event.** `bus.on('payment.successful')` in `context.ts` saves the card and starts the subscription, whoever settled the payment. Specific-type handlers run before the dispatcher's catch-all, so `checkout.completed` names the subscription. It takes `fulfil:<checkout>`, never the checkout lock, because the event can be published by a caller that already holds that lock. The lock order is checkout, fulfil, customer, subscription, credit, charge (`providers/bachs/src/locks.ts`); `credit:<customer>:<currency>` serialises spending a customer's credit across their subscriptions.
- **Bachs saved cards are core Authorizations whose code is the `pm_` id.** They are created only when a checkout asks, so Bachs is deliberately absent from the payment-path `mintAuthorization`. Lookups are always customer-scoped in the adapter, because core's `resolveAuthorization` is not. Test card `4000000000000341` saves and then declines every later charge. Every Bachs exchange rate is a constant in `providers/bachs/src/rates.ts` (1 USD = 1,500 NGN and one figure per other currency).
- **Bachs holds money in USD and NGN only.** The engine credits a payment, and debits its refund, in the payment's own currency on every path. So `BachsTreasury` (`providers/bachs/src/treasury.ts`) sweeps any other currency's net into USD as one atomic pair (`engine.exchangeBalance`, the opt-in seam this needed). The sweep runs on `payment.successful`/`refund.successful` and before every payout, conversion or refund check. Balance reads project anything not yet swept without writing, so a crash between a charge and its sweep loses nothing. All currency movements serialise on one `treasury` lock.
- **A Bachs payout is a core transfer in its source currency** (USD or NGN), so the reservation, the fee and the release on failure all stay in that currency. The destination currency, amount and rate are on `metadata.bachs_payout`. It advances through Bachs' own `bachs.payout.advance` job, and its outcome is fixed at creation by Bachs' test destinations. Schedules run as `bachs.payout.schedule`, re-enqueued per run. Transfers wait for Connect.
- **Bachs disputes are core Dispute rows with Bachs' status in `providerStatus`** (`needs_response`, `under_review`, `won`, `lost`, `closed`, `prevented`), set through the opt-in `providerStatus`/`resolution` options on `engine.createDispute`/`transitionDispute`. The money (the $15 fee, the amount set aside, its release) is not moved by the routes. `BachsTreasury` works it out from the dispute rows on every sweep, so `paybox dispute` and the control API move a Bachs balance correctly too. A refund that succeeds while a dispute is undecided makes it `prevented`. Opening and ruling are emulator-only (`POST /v1/disputes`, `/network`). Uploads are multipart (`@fastify/multipart`, registered in Bachs' scope only). Their bytes live in providerState and are served at `/bachs/files/…`.
- **Bachs Connect: every Bachs resource has an owner.** `X-Account-Id` (`providers/bachs/src/actor.ts`, `ctx.actor(request)`) runs a request as a connected account after a direct-parent check: any other id is a `403`. A Bachs record carries its owner as `account` (absent means the platform). Core rows carry it as a pot: a direct charge's `subaccountId`, a payout's `sourceSubaccountId`, a customer's `subaccountId` (migration 0024), a ledger entry's `subaccountId`. Another owner's resource is a `404`. A connected account is a core Subaccount plus `StoredAccount`. `BachsTreasury` settles, reads and spends per pot. Webhook routing follows the event's origin through `FormattedWebhook.endpointIds`, and endpoints registered with the control API still receive everything. Requirements use paybox's own catalogue (`accounts.ts`), because Bachs publishes none. The onboarding page and the review controls are emulator-only. **Split payments:** a checkout created as an account is a direct charge (engine `settlementMode: 'direct'`, its `platform_fee` as `platformFee`). `transfer_data` makes it a destination charge (`'forwarded'`). The engine forwards the seller's share as a `destination_charge` transfer, which is Bachs' `kind: payout`. Platform fees are read off settled fee-first splits, never stored. Manual transfers are core transfers between pots (`createTransfer({ destinationPlatform })` for an account's money sent back). `fee_paid_by` is read from the ledger's `processing_fee` posting. **Checkout settings** are per owner (`settings.ts`). `customer_pays` adds the fee on top: the payment's amount is the total, and `paymentMethodDetails.customer_fee` holds the fee struck on the base, which `feeOf` returns.
- **Bachs' rate limit is reported, not enforced**: a frozen clock never rolls the minute over. A real `429` comes from paybox's network simulation.
- **Bachs app publishing is emulator-only** (`providers/bachs/src/app-publishing.ts`): Bachs publishes from its dashboard. The eight checks run as published, but paybox never loads an app's links and has no live payments, so the money-permission check always fails. The webhook check sends a signed `app.webhook_test` through `WebhookDispatcher.probe`, a one-off request that is not a delivery: not stored, not retried, no chaos.
- **Kora's published test cards and mobile-money numbers follow Kora's own step-ups** (`providers/kora/src/flows.ts`): `PIN`, `OTP`, `3DS` (on paybox's page), `AVS`, `CARD_ENROLL`, with three tries before failing. Each flow is kept in providerState as `flow:<paymentId>`. Any other instrument keeps the generic one-OTP path. `REDIRECT` is reached only through paybox's own trigger, a number ending `0004`, because Kora names none.
- **WeWire sub-customers start `DRAFT`** and cannot pay out (`400 BUSINESS_KYC_INCOMPLETE`) until `APPROVED`. `providers.wewire.autoApproveSubCustomers` restores approval at creation. Rows with no stored status (written by 0.6.0) read `APPROVED`. Onboarding lives in `providers/wewire/src/onboarding.ts`: KYC records, owners, virtual accounts and deposits are in providerState, never engine rows. Its events are recorded under WeWire's own names with the payload built (`engine.recordEvent`), and the formatter passes them through. Two jobs, `wewire.kyc.review` (business, five seconds) and `wewire.account.provision` (three seconds a step), are registered in `apps/api/src/context.ts`. An individual is decided only through `POST /wewire/paybox/subcustomers/{id}/kyc-decision`, because WeWire leaves that decision to a person. File contents are never stored.
- **Quid part returns use an opt-in core seam**: `engine.reverseTransfer(id, amount, { returnedByRail: true })` returns part of a paid external payout and leaves it `successful`. A full return is still `transitionTransfer(id, 'reversed')`, which releases what is left (the reservation release already subtracts `amountReversed`). The Quid formatter tells them apart by `event.currentStatus`. A return's `return_reference` is written through the transfer methods' opt-in `apply(tx)`, inside the engine's transaction, so a crash cannot credit a repeated reference twice. Quid's `payout.approval_required`, `.reconciled` and `.reconciliation_exception` are Live-only, so paybox (Test) never sends them.
- **Stripe `payment_record` is always `null`**, added by a `preSerialization` hook on Endive requests only: Stripe fills it only for accounts with Orchestration. `ui_mode` other than `hosted_page` is refused, because Stripe.js draws those modes.

The default branch is `main`. `feat/paystack-coverage` carries the six-phase Paystack build-out described above.

## Commands

```bash
npm test                          # vitest run
npm run test:watch
npx vitest run tests/engine.test.ts          # a single file
npx vitest run -t 'enforces total_refunded'  # a single test by name
npm run typecheck                 # tsc -b across all project references
npm run build                     # bundle the publishable package (apps/paybox/dist)
npm run smoke:package             # pack it, install it somewhere empty, run it
```

Node **≥ 22.5** is required — storage uses the built-in `node:sqlite`.

`npm run lint` works and the determinism rules genuinely fire — `typescript-eslint`'s parser is wired in `eslint.config.js`. (It was previously broken: no parser meant every `.ts` file failed with `Parsing error` and the rules silently enforced nothing. If you touch the ESLint config, re-verify by adding a temporary `Date.now()` and confirming it errors.)

## Architecture

Dependency direction is strict and one-way:

```
shared ──> core ──> (storage, webhooks, simulator) ──> providers/* ──> apps/api ──> apps/cli

providers/ now holds nine packages and ten adapters (Flutterwave serves two
API versions; Tingg serves two APIs from one prefix). Anything a provider needs
from core reaches it as an injected
function -- ProviderStatusResolver, AuthorizationMinter, InstrumentResolver,
SetupAuthorizationMinter -- never an import. Adding Stripe was the first test
of that and needed three new seams; Flutterwave, Kora and WeWire needed none
at all. Wise needed two, both narrow and both general: a `reserve` flag on
createTransfer (a Wise transfer commits nothing until a separate funding
call) and a provider-scoped key/value store for short-lived state the engine
has no concept of. Tingg needed three, all in @paybox/webhooks rather than
core. See docs/architecture.md.
```

- **`packages/shared`** — types and pure helpers with no runtime deps: canonical statuses, the domain model, seeded `Random`, `IdFactory`, the `Clock` *port* (interface only), currency, and the `PayboxError` taxonomy.
- **`packages/core`** — `PaymentEngine`, the state machine, `EventBus`, `VirtualClock`, `Scheduler`, and `ports.ts` (the `Storage` interface and all repository interfaces).
- **`packages/storage`** — the only implementation of the `Storage` port: SQLite via a hand-written Kysely dialect over `node:sqlite`.
- **`packages/testing`** — the client-side helpers published as **`paybox-emulator/testing`** (`connectClock`, `nowFromHeaders`, `getTime`). It sits outside the dependency chain: it talks to the emulator over HTTP only and **must import nothing**, not even `@paybox/shared`, because `scripts/build.mjs` bundles it on its own and emits its `.d.ts` with `ts.transpileDeclaration`. The build fails if it gains an import. It duplicates `PAYBOX_NOW_HEADER`, and `tests/app-clock.test.ts` checks that the two agree.

### Invariants that hold the design together

**The engine knows nothing about providers.** `provider` is just a discriminator on a row. Adapters translate provider wire format → engine calls → provider wire format. Provider-specific logic must never leak into `core` (spec §30).

**Two statuses are always stored.** `status` is canonical and drives the state machine; `providerStatus` is the verbatim provider string ("success" vs "succeeded" vs "successful") so an adapter can echo exactly what the real API would return.

**The event log is the source of truth; the payment row is a projection.** `events` is append-only — there is deliberately no UPDATE path. Every state change appends an event and updates the row *inside one transaction* (`PaymentEngine.#appendEvent`). This is what makes the timeline, webhook replay, and audit free rather than three separate mechanisms.

**Events reach the `EventBus` only after commit.** Publishing mid-transaction would let a webhook describe a state that then rolls back.

**All payment mutation goes through `PaymentEngine.transitionPayment`.** CLI, dashboard, adapters, scenario steps, and expiry jobs all funnel there, so the state machine cannot be sidestepped.

**The state machine is a table, not code** (`core/src/state-machine.ts`). Terminal states have empty transition lists; `failed → successful` is reachable only via an explicit `reversal: true` simulation.

**Amounts are integer minor units, always.** No FX conversion ever happens; `formatAmount` is display-only.

**The balance is a fold over an append-only ledger** (with an explicit `sequence`, migration 0020 — a *running* balance is order-sensitive and a frozen clock ties every `created_at`) (`balance_ledger`), never a stored mutable number — the same reasoning as the event log. A transfer *reserves* its amount when queued, not when it settles, so two queued payouts cannot spend the same money; a failed or reversed transfer credits the reservation back. The opening test float is a config value, deliberately **not** a ledger row, so `paybox reset` cannot wipe it.

**Recurring billing uses no new scheduler primitive.** A `subscription.charge` handler enqueues its own next occurrence, exactly the way a failed webhook schedules its retry. This is the single most load-bearing consequence of `VirtualClock#at`: because the scheduler runs each job at the instant it was *due*, one `time advance 1y` on a monthly plan yields twelve renewals with twelve correct dates. Billing periods use **calendar arithmetic** with day-of-month clamping (`core/src/time/recurrence.ts`), never a fixed 30 days.

**Provider-specific behaviour reaches the engine as an injected function, never an import.** `ProviderStatusResolver` (`core/src/engine.ts`) is how the stored `providerStatus` reads `success` for Paystack while the canonical status reads `successful` — without `core` learning that Paystack exists. `AuthorizationMinter` follows the same pattern: which channels mint a reusable handle is provider knowledge. Follow it for anything else core needs from an adapter.

**Canonical vocabularies are snake_case; adapters do the punctuation.** Paystack writes `non-renewing` and `awaiting-merchant-feedback`; the canonical statuses are `non_renewing` and `awaiting_merchant_feedback`, mapped in `providers/paystack/src/status.ts`.

**Never invent provider behaviour.** Read the live docs, cite the URL and date in a comment, and record anything unverifiable in `docs/<provider>.md`. Where a provider does *not* do something, neither do we — see the deliberate absence of `charge.failed` in `providers/paystack/src/webhook.ts`, which Paystack does not send.

### Time and determinism

The core promise is that the same inputs plus the same seed produce byte-identical output, and that advancing virtual time fires everything scheduled in that window *instantly*.

- `VirtualClock` (`core/src/time/clock.ts`) has `system` and `frozen` modes; `advance`/`freeze`/`set` move virtual time. It refuses to move backwards.
- `Scheduler` (`core/src/time/scheduler.ts`) is a durable job queue in the `jobs` table, comparing `runAt` against *virtual* time. It subscribes to `clock.onChange`, so an advance triggers `drain()` immediately. This is why there is no Redis/BullMQ: BullMQ delays live on the wall clock and could never fire under a time advance. `drain()` loops because draining enqueues newly-due work (a failed webhook schedules its own retry).
- `Random` (`shared/src/random.ts`) is xoshiro128**. `fork(label)` is load-bearing: each subsystem takes its own labelled stream so an extra webhook retry cannot shift the id stream and break unrelated tests.

Nothing outside `core/src/time/`, `core/src/random.ts`, `shared/src/ids.ts`, and `*.test.ts` may use `Date.now()`, zero-arg `new Date()`, `Math.random()`, `setTimeout`/`setInterval`, or `crypto.randomUUID()`. Inject a `Clock` and call `clock.now()`; draw from an injected `Random`. (`new Date(clock.now() + delta).toISOString()` is fine — only the zero-arg form is banned.) `eslint.config.js` documents the rationale, and its exemption list is the authoritative one.

`PAYBOX_SEED` is wired through `apps/api/src/config.ts`, along with `PAYBOX_FREEZE_CLOCK` and `PAYBOX_START_AT`. A frozen clock plus a fixed seed makes ids, timestamps and retry jitter reproducible, which is what the integration suite relies on.

**Virtual time survives a restart** on a database file. The clock is recorded on every change (migration 0022, `storage.clock`), and `buildContext` resumes from it unless `PAYBOX_START_AT` differs from the value recorded at the last start, in which case the new value wins: that is the documented way to move to an earlier date. A fresh database and `:memory:` start as before, and `paybox reset` leaves the clock alone. Resuming happens inside `VirtualClock` (its `resume` option), the one place allowed to read the wall clock.

**Ids continue across a restart, too.** The id stream is seeded, so each start used to replay it and mint ids already stored ("UNIQUE constraint failed"). The database counts its starts (migration 0023, `storage.idState`, kept by reset). A start after the first mints from `random.fork('boot-<n>')`, while local credentials always come from the seed's own `ids` stream (`keyIds` in `buildContext`): Tingg's and Flutterwave v4's are matched exactly. A fresh database and `:memory:` are byte-identical to before. A database that holds rows in any table but no count (written by an older paybox) counts as already started. `context.random` is that per-start stream too (WeWire's fallback references draw from it); only streams that decide delays and chances (`network`, `webhooks`, jitter) stay on the root, because they store nothing.

**The app's clock is the other half.** paybox's time reaches the developer's app through `x-paybox-now` (`PAYBOX_NOW_HEADER` in `shared/src/clock.ts`). It is on every HTTP response (a root `onSend` hook in `app.ts`) and every webhook attempt (`WebhookDispatcher#headersFor`). On webhooks it is computed per attempt and **never stored** in `delivery.headers`: stored headers are replayed byte-for-byte, so a stored value would be stale on the first retry. The same method applies chaos `signatureSkewMs` to the signing timestamp only, never to secret rotation. The dispatcher's `clockState` option feeds the stale-signature hint in `#rejectionMessage`, which only fires for `resignsPerAttempt` formatters. `PAYBOX_START_AT` also accepts the preset names in `apps/api/src/start-presets.ts`, resolved in `loadConfig` so the restart-resume comparison sees an ISO instant.

**`VirtualClock#at` is load-bearing.** The scheduler runs each due job at the instant it was *scheduled for*, not at the time the clock has since reached. Without it, `time advance 2h` would fire a retry due at T+4s but stamp it T+2h and compute the next attempt from there — so a five-attempt ladder would need five separate advances, and event-log timestamps would be wrong.

### Storage conventions

- Rows are `snake_case` (`storage/src/schema.ts`); the domain model is `camelCase` (`shared/src/model.ts`). `storage/src/mappers.ts` is the **only** place the two meet, and the only place JSON columns are parsed/serialized. JSON reads are deliberately tolerant of hand-edited databases.
- Migrations in `storage/src/migrations.ts` are hand-written, forward-only, and applied at boot by `openStorage`. **Never edit an applied migration — append a new one.** There is no migration CLI.
- `Storage.transaction()` is reentrant: nested calls join the outer transaction, because the engine composes operations that each open one and SQLite has no true nesting.
- Repositories are plain objects closing over a Kysely handle, so identical code runs against a connection or a transaction.
- `event_sequences` is bumped by an upsert-and-return in the same transaction as the append, keeping per-resource sequences gapless.
- **Every list query sorts on a second, unique column.** `created_at` is not unique and cannot be: the clock is frozen in tests and under `PAYBOX_FREEZE_CLOCK`, so every row written in one operation shares a timestamp to the millisecond, and `ORDER BY created_at` alone lets SQLite return tied rows in any order it likes. That breaks determinism for anything that reads a list, and breaks `LIMIT`/`OFFSET` paging outright once a tie spans a page boundary. The tiebreaker is `sequence` for `events`, `jobs` and `balance_ledger` — the order rows were actually appended in — and `id` everywhere else. **A new list query needs one too.**
- The custom dialect exists to avoid `better-sqlite3` — a native addon would break `npm install -g` on machines without a matching prebuild. `node:sqlite` is synchronous, so one connection serves everything and the driver serializes access with a queue.

### Fastify encapsulation

Each provider registers as an encapsulated plugin with its own prefix, error serialiser and hooks — that isolation is why this is Fastify rather than Express.

The sharp edge: a plugin registered as a **sibling** does not share hooks with its siblings. `idempotencyPlugin` and `networkPlugin` are wrapped in `fastify-plugin` specifically to escape encapsulation and reach the provider routes beside them. Getting this wrong makes the hooks silently do nothing — idempotency appeared to work and was a no-op until this was found.

Network latency is applied on the **response** (`onSend`), not the request. That is deliberate: it is what lets a webhook reach the developer's app before the API call that created it returns (spec §41).

### Errors

The engine only raises `PayboxError` with a code from the `ERROR_CODES` list. Each adapter owns the mapping to its provider's wire format (Paystack's `{status:false,message}`, Stripe's `{error:{type,code}}`). Note that decline-style codes default to HTTP 200: the request succeeded, the payment did not.

## Testing

82 suites, 1527 tests. The load-bearing one is in `tests/paystack-subscriptions.test.ts`: a monthly subscription plus a single `advance` must yield twelve invoices one calendar month apart, each payment stamped at its own period start. If that breaks, `VirtualClock#at` has broken.

`tests/helpers.ts` exposes `createHarness()` — in-memory SQLite, clock frozen at a fixed instant, fixed seed. Assertions can therefore be exact (literal ids, exact timestamps, gapless sequence numbers) rather than approximate. Prefer it over ad-hoc setup.

Vitest picks up `packages/**/*.test.ts`, `apps/**/*.test.ts`, and `tests/**/*.test.ts`.

## Adding a package

1. `packages/<name>/package.json` with `"exports": { ".": "./src/index.ts" }` — packages publish **TypeScript source**, not build output. `tsx` and Vitest resolve it directly; there is no build step in the dev loop.
2. `tsconfig.json` extending `../../tsconfig.base.json` with `composite`, `rootDir: src`, `outDir: dist`, and a `references` entry per dependency.
3. Add a `references` entry in the root `tsconfig.json`.
4. Workspace globs are `packages/*`, `packages/providers/*`, `apps/*`.
5. A **third-party runtime dependency** added to any workspace must also be added to `apps/paybox/package.json`, because that is what the published package installs. `npm run build` fails if the two disagree in either direction, so this cannot be forgotten silently.

`tsconfig.base.json` sets `verbatimModuleSyntax` (type-only imports must say `import type`), `NodeNext` resolution (relative imports need the `.js` extension even from `.ts`), and `noUncheckedIndexedAccess` (indexing yields `T | undefined`).

`packages/*/dist/` is gitignored build output from `tsc -b`; it is never what runs.

## Safety rules (spec §29)

Never make the emulator capable of reaching a real provider or charging a real card. No real credentials, no real card data, never store a CVV. Generated credentials are labelled TEST/LOCAL. Bind to `127.0.0.1` by default and warn on `0.0.0.0`.