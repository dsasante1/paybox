# Architecture

```
   your application
          │
          ▼
  ┌───────────────────────────────────────────────┐
  │  provider adapter   (packages/providers/*)    │  Paystack's wire format
  │  routes · schemas · mappers · signatures      │  lives only here
  └───────────────────────┬───────────────────────┘
                          ▼
  ┌───────────────────────────────────────────────┐
  │  payment engine     (packages/core)           │  knows nothing about
  │  state machine · event log · refund maths     │  any provider
  └───────────────────────┬───────────────────────┘
                          ▼
        ┌─────────────────┴─────────────────┐
        ▼                                   ▼
  ┌───────────┐                     ┌───────────────┐
  │ event bus │────────────────────▶│ webhook engine│
  └─────┬─────┘                     └───────┬───────┘
        ▼                                   ▼
  ┌───────────────────────────────────────────────┐
  │  storage  (SQLite via node:sqlite + Kysely)   │
  │  payments · events · jobs · deliveries        │
  └───────────────────────────────────────────────┘
```

Everything runs in **one process**. There is no Redis, no queue broker, and no
second service.

---

## The three decisions everything else follows from

### 1. Virtual time, enforced by lint

Nothing outside `packages/core/src/time/` may call `Date.now()`, `new Date()`,
`Math.random()`, `setTimeout` or `crypto.randomUUID()`. This is an ESLint error,
not a convention — see `eslint.config.js`.

Every timestamp, every webhook backoff deadline, every payment expiry and every
scenario step reads from an injected `Clock`. That is what makes this work:

```bash
paybox time advance 2h    # runs 2 hours of scheduled jobs, instantly
```

The scheduler executes each due job **at the instant it was scheduled for**, not
at whatever time the clock has since reached (`VirtualClock#at`). Without that,
advancing two hours would fire a retry due at T+4s but stamp it T+2h and compute
its next attempt from there — so a five-attempt ladder would need five separate
advances. With it, the whole ladder collapses into one call and the event log
timestamps are correct.

This cannot be retrofitted. It was the first thing built.

### 2. A durable job table, not a queue broker

Webhook retries, payment expiries and scenario steps are rows in a `jobs` table
with a `run_at` compared against **virtual** time.

BullMQ was the obvious choice and is the wrong one here: its delays live in
Redis on the wall clock, so `time advance` could never fire a retry scheduled
five minutes out. A table also survives a restart, is inspectable in the
dashboard, and needs no infrastructure.

Leasing uses `BEGIN IMMEDIATE` so the select-then-update is atomic, and expired
leases are reclaimed on each tick.

### 3. An append-only event log as the source of truth

`events` is append-only and is the history. The `payments` row is a projection,
updated **in the same transaction** as the event append.

This is not full event sourcing — the mutable row stays, for fast queries. But
it means the §23 timeline, the state history, Paystack's `log.history`, and
webhook replay all come from one mechanism instead of three.

Events reach the bus only *after* the transaction commits. Publishing
mid-transaction would let a webhook describe a state that then rolls back —
exactly the class of bug this tool exists to help people find.

---

## Package layout

| Package | Responsibility | Depends on |
|---|---|---|
| `@paybox/shared` | Canonical model, statuses, currency, seeded `Random`, id factory, error taxonomy, `Clock` port | — |
| `@paybox/core` | Payment engine, state machine, event bus, storage ports, `VirtualClock`, `Scheduler` | shared |
| `@paybox/storage` | SQLite via `node:sqlite`, hand-written migrations, repositories | core |
| `@paybox/webhooks` | Dispatcher, retry policy, transports, chaos | core |
| `@paybox/simulator` | Test instruments, outcome→transition plans, scenario runner | core |
| `@paybox/paystack` | Routes, schemas, mappers, signature, checkout page, error mapper | core, webhooks, simulator |
| `@paybox/tingg` (and six more) | One per provider; same shape | core, webhooks, simulator |
| `@paybox/api` | Fastify assembly, control plane, dashboard, config | all |
| `@paybox/cli` | Thin REST client over the control plane | api |

**Dependencies point one way.** `core` cannot import a provider. A provider
cannot import another provider.

---

## How provider isolation is enforced

Each adapter registers as an encapsulated Fastify plugin with its own prefix,
error serialiser, idempotency store and network hooks. Fastify's encapsulation
means those hooks apply to that provider's routes and nothing else — isolation
enforced by the framework rather than by convention.

(That encapsulation has a sharp edge: a plugin registered as a *sibling* does
not share hooks with its siblings. `idempotencyPlugin` and `networkPlugin` are
wrapped in `fastify-plugin` precisely to escape it. Getting this wrong makes the
hooks silently do nothing.)

Provider-specific status vocabulary reaches the engine as an **injected
function** (`ProviderStatusResolver`), not an import. The engine calls it; each
adapter owns its own mapping. That is how the stored `providerStatus` says
`success` for Paystack while the canonical status says `successful`, without
`core` ever learning Paystack exists.

---

## Why no DI container

The injectable surface is five process-wide singletons: `Clock`, `Random`,
`Storage`, `EventBus`, and the delivery transport. They are swapped exactly
once, in test setup. `apps/api/src/context.ts` is the entire wiring story and
you can read it top to bottom.

A container solves combinatorial wiring complexity; five singletons is not
combinatorial. And for the determinism guarantee you actively **do not** want
per-module clock overrides — there must be exactly one clock in the process, or
`time advance` produces nondeterministic results.

## Why Kysely, not an ORM

The two load-bearing queries are an atomic upsert-and-return for event
sequences, and a `BEGIN IMMEDIATE` job lease. Both are raw-SQL-shaped. The
schema is eleven flat tables with almost no relational traversal. And dual
dialect (SQLite now, Postgres later) is a first-class requirement, which Kysely
handles with one codebase.

## Why `node:sqlite`, not better-sqlite3

`npm install -g paybox` has to work on a machine with nothing but Node. A native
addon means node-gyp fallbacks wherever a prebuild is missing, which is the most
common "your tool won't install" report for CLI tools. `node:sqlite` has shipped
since Node 22.5 and needs no compiler. The Kysely dialect for it is ~140 lines
in `packages/storage/src/node-sqlite-dialect.ts`.

**The caveat:** `node:sqlite` is stable from Node 24 and *experimental* on Node
22, where it prints an `ExperimentalWarning` on every start. The API used here
(`DatabaseSync`, `prepare`, `all`, `run`, `exec`) has been stable in practice,
and the dialect is the only place that touches it — so if the API ever moves,
one file changes. The Docker image suppresses that single warning category for
log readability; local runs still show it, which is correct.

---

## Adding a provider

1. Create `packages/providers/<name>/` with `routes`, `schemas`, `mappers`,
   `serializers`, `signature`, `webhook`, `errors`, `status`, `fixtures`.
2. Implement `WebhookFormatter` — the body shape and the signing scheme.
3. Map canonical statuses to the provider's vocabulary and register the mapper
   in `context.ts`.
4. Register the plugin in `app.ts` under its own prefix.
5. Write a `docs/<name>.md` compatibility matrix. **Verify against the live
   documentation — do not write it from memory.**
6. Add fixtures and a compatibility test.

Nothing in `packages/core` should need to change.

## Provider escape hatches on the state machine

The payment state machine is deliberately strict, but two providers can
legitimately do things it forbids. Both are opt-in flags on
`transitionPayment`, refused unless an adapter explicitly asks — so a provider
that has no such behaviour is unaffected by construction.

| Flag | Allows | Why it exists |
|---|---|---|
| `reversal: true` | any terminal state → anything | A provider can overturn a settled decision: a late settlement, a chargeback reversal. |
| `retry: true` | `failed` → `pending` / `processing` / `requires_action` | Some providers have no terminal failure. |

`retry` exists because **Stripe's PaymentIntent never fails terminally**. A
decline returns it to `requires_payment_method` "so that the payment can be
retried" — the same intent is confirmed again with another payment method.
Paystack has no equivalent: a failed charge there is over.

The narrowness is the point. `retry` only resumes the flow; claiming a failed
payment actually succeeded is a *reversal*, a different claim with a different
flag. And it applies only to `failed` — `cancelled`, `expired` and `refunded`
stay terminal, because no provider we model reopens those.

Canonical `failed` therefore means "the last attempt failed", not "this payment
is dead". The attempt history lives in the event log, which already records
every transition — so a payment that failed twice and then succeeded is fully
auditable without a separate attempts table.

## Webhook signatures that cover a timestamp

`WebhookFormatter.sign(rawBody, secret, context)` receives a `SigningContext`
carrying the **virtual-time** instant of the attempt and its attempt number.
It is passed in rather than read inside the formatter so signing stays a pure
function that cannot reach for `Date.now()`.

A formatter that sets `resignsPerAttempt: true` is re-signed on every delivery
attempt instead of replaying its stored headers. Stripe needs this: it signs
`${timestamp}.${payload}`, and its documentation is explicit that a retry gets
a new timestamp and signature. Replaying a stale one would fail any correct
verifier's tolerance window — a failure the emulator would have invented, and
then taught developers to work around.

The default is off. A body-only signature is identical on every attempt, so
Paystack retries stay byte-identical, which is what makes the delivery log
trustworthy. Only the signature headers are recomputed; the payload never
changes.

## One canonical event, several provider events

`WebhookFormatter.format()` may return an array. Each entry becomes its own
delivery: its own event type, its own endpoint match, its own signature, its
own row in the delivery log.

Paystack never needs this — one canonical event is one Paystack webhook. Stripe
does, because it reports one occurrence on several objects: a settled payment
is both `payment_intent.succeeded` (carrying the intent) and `charge.succeeded`
(carrying the charge), and a merchant may subscribe to either.

Matching endpoints **per formatted webhook** rather than once per canonical
event is what makes that work. An endpoint subscribed to only
`charge.succeeded` gets exactly one delivery, not two, and not one of the wrong
type.

Providers that return a single webhook are unaffected: the dispatcher
normalises one or many into the same loop.

## Recurring billing is provider-neutral

`SubscriptionRunner` was written for Paystack and later carried Stripe with two
changes, both of which were Paystack constants that should never have been
constants:

- **The invoice lead time.** Paystack raises `invoice.create` three days before
  the debit; Stripe finalises about an hour after creating one. Hardcoding
  either lands the other provider's webhook at the wrong time, which is exactly
  the timing a dunning integration is built around. It is now injected
  per-provider.
- **`interval_count`.** Stripe writes "every three months" as
  `interval: month, interval_count: 3`. Paystack has no equivalent and always
  means 1, so the canonical `Plan` gained a count that defaults to 1 and
  `addInterval` multiplies by it.

Everything else -- the self-enqueuing cycle, the invoice-limit check, the
`attention` state on a failed renewal, the anchoring on `VirtualClock#at` --
carried across untouched. Both providers now produce twelve monthly invoices
one calendar month apart from a single `time advance 360d`.

Bachs is the exception, and deliberately. Its billing differs from the
runner's in ways that are not constants:

- a failed renewal is retried on the *same* invoice on days 1, 4 and 9, then
  cancelled or left `unpaid`;
- a scheduled cancellation ends at the period's close;
- customer credit is applied to an invoice before the card is charged;
- a plan change is prorated to the cent.

Teaching the shared runner all of that would have meant changing the renewal
code Paystack and Stripe run on. So Bachs registers two jobs of its own,
`bachs.subscription.renew` and `bachs.subscription.retry`, the same way it
already owned its checkout expiry. They follow the same rules as the runner:
each enqueues its successor, there is no new scheduler primitive, and each
runs under `VirtualClock#at`. They also still write core plans,
subscriptions, invoices, authorizations and payments, so the dashboard, CLI
and event log see Bachs billing like any other. The runner is never started
for a Bachs subscription. See `providers/bachs/src/billing.ts`.

## FX without the engine ever converting

WeWire and Wise are payout providers built around a rate: you quote a pair,
then move money across it. `CLAUDE.md` states a non-negotiable that appears to
be in the way — *"No FX conversion ever happens; `formatAmount` is
display-only."* It is worth being precise about what that rule protects,
because the answer determines whether an FX provider can be modelled at all.

It protects two things: the engine must never **invent** a rate, and money must
never lose precision by round-tripping through a float. Neither requires the
engine to refuse cross-currency movement outright.

So the WeWire adapter follows the same shape as every other provider-specific
fact:

- **The rate lives in the adapter.** `providers/wewire/src/rates.ts` is a fixed
  table with a fixed spread, exactly as Paystack's status vocabulary and
  Stripe's fee schedule live in theirs. Core never sees it, never asks for one,
  and has no code path that could produce one.
- **A conversion is two integer amounts and a recorded rate.** The payout is
  stored in minor units of the source currency; the destination amount and the
  rate that produced it go on the transfer's metadata. The float exists for one
  multiplication inside `convertMinor` and is rounded away before anything is
  written.
- **`getBalance` still folds per currency.** There is no cross-currency
  arithmetic anywhere in `packages/core`, and a wallet is still one balance per
  currency per holder.

The engine still never converts. The adapter quotes, and the ledger records
what was quoted — which is the same injection pattern as `ProviderStatusResolver`,
applied to a number instead of a string.

The rates are **fixed rather than live** for the usual reason: a rate that moved
between two runs would make the same inputs produce different output. WeWire
refreshes on a 30-minute cycle and paybox cannot follow it without giving up the
one property the whole project rests on. `docs/wewire.md` says so plainly, so
nobody mistakes the table for market data.

## One canonical event, several provider *names*

Stripe forced webhook fan-out: one settlement is both
`payment_intent.succeeded` and `charge.succeeded`. WeWire forced the
neighbouring case — one canonical event that is a *different single event*
depending on which product produced the resource.

`transfer.successful` on the Ghana corridor is `disbursement.completed`,
carrying WeWire's flat Africa object. The same canonical event offshore is
`transaction.status_updated`, carrying a wallet-transaction object with
different field names (`transactionId`, not `id`), a different channel string
(`PAYOUT`, not `AUTOMATED_PAYOUT`) and extra `walletId` / `businessId` fields.

This needed no new seam. The formatter already receives the resource, and the
corridor is recorded on the transfer's metadata when it is created — so the
adapter reads a fact it wrote rather than inferring one from the currency. The
lesson is the same one the `InvoiceLeadTimes` injection taught: when two
providers disagree, the disagreement belongs on the resource, not in a
conditional in `core`.

## One provider, two wire formats

Flutterwave forced the third case: a provider whose two live APIs differ in
**both** the envelope and the signature scheme, served under one provider id.
The dispatcher keeps one formatter per provider, and `sign()` is a pure
function of bytes and secret with no view of the resource — so a formatter
that had built a v4 body had no way to sign it as v4, and for a while every
Flutterwave delivery went out as v3.

The fix is two small things, and both are general:

- **The version is recorded on the resource.** `v4/version.ts` marks
  everything the v4 API creates with `paybox_api_version: 'v4'` in its
  metadata, the way the WeWire adapter records a payout's corridor. The
  formatter reads the marker back; nothing in `packages/core` learns that an
  API version exists, and `publicMeta` strips the marker from every `meta`
  the v4 API echoes.
- **`format()` names the format it built.** `FormattedWebhook.variant` is
  handed back to `sign()` as `SigningContext.variant`, so the two halves of
  one wire format agree without shared state. A provider with one format
  omits it and nothing changes.

The variant is not persisted on the delivery row: a stored delivery re-signed
per attempt (`resignsPerAttempt`) gets none. Neither Flutterwave signature
changes between attempts, and no provider needs both today; one that did
would have to persist it, and this is where.

## A `transfer.settle` job, and why transfers needed one

Until WeWire, transfers had no scheduled settlement path — they were moved by
the control API, the CLI, or an adapter transitioning them inline. WeWire
cannot work that way: it returns `PENDING` and settles asynchronously, and its
own sandbox documents the outcome arriving "within seconds".

`transfer.settle` is registered in `context.ts` beside `payment.simulate` and
`refund.settle`, and follows the same rule as both: **the outcome is decided
when the job is enqueued, never when it runs.** The adapter reads WeWire's
published sandbox number at request time and writes the answer into the job
payload. A `paybox time advance` therefore delivers a result that was already
determined, which is what keeps the whole thing reproducible under a fixed
seed.

## Two seams Wise needed, and why they are general

Flutterwave, Kora and WeWire each slotted into the existing design without
changing `packages/core` at all. Wise did not, and the two things it needed are
worth recording because both turned out to be general rather than
Wise-specific.

### `createTransfer({ reserve: false })`

paybox reserves a transfer's amount when the transfer is **created**, not when
it settles. That is deliberate and documented: a queued payout has already
committed the funds, and waiting would let two queued payouts spend the same
money.

Wise does not work that way. `POST /transfers` produces an intent — it commits
nothing — and a separate `POST /…/payments` call is what debits the balance.
Reserving at creation would make an unfunded Wise transfer hold money a real
one does not, which is exactly the sort of quiet infidelity this project is
supposed to catch rather than commit.

So `reserve` is an option on `createTransfer`, defaulting to true. It does
three things, all in core:

- skips the balance check at creation,
- skips the ledger debit at creation,
- records `paybox_reserved: false` on the transfer, so the release-on-failure
  path knows not to credit back money that was never given up.

The Wise adapter passes `false` and calls `debitBalance` at funding, flipping
the flag as it goes. Nothing about Wise reached the engine: the flag describes
*when money is committed*, which is a property several providers could
plausibly differ on.

### `provider_state` (migration 0019)

A Wise quote lives 30 minutes, is consumed exactly once, carries the rate a
transfer is built from, and has no counterpart in `shared/src/model.ts`. It
needed somewhere to live, and two obvious homes both failed for instructive
reasons:

- **The idempotency store.** `IdempotencyRepository.put` is an insert, not an
  upsert — correctly, because a genuine replay must never overwrite the
  response it returns. A quote is mutable (`PATCH` attaches a recipient;
  creating a transfer marks it consumed), so it needs an upsert. Making the
  idempotency store upsert to accommodate it would have broken idempotency for
  every other provider.
- **A canonical `Quote` model.** The engine would gain a concept it never uses.
  New canonical resources earn their place by being shared across providers and
  driven by engine logic; a Wise quote is neither.

So `provider_state` is a provider-scoped key/value table with an upsert, read
by nothing in `packages/core`. An adapter owning its own short-lived state is
the same principle as an adapter owning its own status vocabulary.

## Three seams Tingg needed, and why they are general

Tingg's subscriber protocol is unlike the other seven, and it took three
additions to the webhook layer. All three are opt-in, so a formatter that
declares none behaves exactly as before — which is what made it safe to change
a file seven adapters depend on.

### `WebhookFormatter.interpretResponse`

Every other provider ends a delivery on any 2xx, and the dispatcher encoded
that directly:

```ts
const ok = result.status !== null && result.status >= 200 && result.status < 300;
```

Tingg does not accept an HTTP status as an answer. It reads a `status_code` out
of the response **body** — `183` accepted, `180` rejected, `188` acknowledged
later — and re-posts until it sees one. A bare `200 OK` is not an
acknowledgement.

So a formatter may now say what a delivery means. The hook is consulted **only
after the HTTP layer already succeeded**, which is the property that keeps it
safe: no formatter can mark a 500 or a timeout delivered, however its body
parses. Absent, the rule above is unchanged.

This is the most valuable thing the Tingg adapter offers. An integration that
answers `200 OK` is correct against all seven other providers and gets
re-posted for twenty-four hours in production — a bug that a provider sandbox
makes very hard to find and that this makes trivial.

### `WebhookFormatter.retry`

`DispatcherOptions.retry` is one policy for the whole emulator, which was right
while every provider backed off exponentially. Paystack's fixed ten-attempt
ladder already stretched it: the composition root has to override `maxAttempts`
and `backoff` together, globally, to run it.

Tingg's ladder is a flat 30-second interval bounded by *elapsed time* rather
than attempt count. Averaging that into an exponential curve would produce a
schedule that is neither, so a formatter may now carry its own.

The global switch still wins. `#policyFor` falls back to the dispatcher's
policy whenever retries are disabled, or `PAYBOX_WEBHOOK_RETRY=0` would
silently exempt whichever provider declared one — the opposite of what the flag
says.

### `FormattedWebhook.deliverTo`

`endpointsFor(provider, eventType)` resolves endpoints registered up front,
which is how every other provider works: a subscriber is configured in a
dashboard and receives what it subscribed to.

Tingg has no dashboard-registered address. `callback_url` arrives on the
checkout payload and `extraData.callbackUrl` on a payout packet, so the set of
subscribers is discovered as requests come in, and two concurrent checkouts can
legitimately name two different URLs. Fanning one payment's IPN out to the
other's address would be wrong.

The adapter records each address as it sees it and names it on the formatted
webhook; the dispatcher narrows its fan-out to that one endpoint. Absent, the
fan-out is unchanged.

Note the division of labour, which is the part that generalises: the adapter
decides *which* address, because that is provider knowledge, and the dispatcher
only filters. The alternative considered — having the dispatcher create
endpoints on demand — would have put resource lifecycle in the component whose
whole job is delivery.

## RSA webhook signatures

Wise is the only provider here that signs asymmetrically. Every other adapter
shares one secret with the subscriber, so signing and verifying are the same
operation with the same input. Wise holds a private key, publishes the public
one, and the subscriber holds nothing secret at all.

That needed no new seam — `WebhookFormatter.sign` already receives the raw body
and returns headers, and what it does in between was never constrained. But it
did surface a distinction worth naming: `resignsPerAttempt` is about **what a
signature covers**, not how it is computed. Wise's RSA signature covers the
body alone, so it is identical on every retry and stored headers can be
replayed. WeWire's HMAC covers a timestamp, so it must be recomputed. The
asymmetric one is the *less* attempt-dependent of the two.

paybox's Wise keypair is embedded in the adapter with its private key in plain
sight. That is not an oversight:

- It is not Wise's key. paybox cannot sign as Wise and does not try.
- Because the private key is published, a paybox signature proves nothing —
  which is the same bargain as every `sk_test_local_` secret in the project.
- It is embedded rather than generated at boot because `generateKeyPairSync`
  cannot be seeded, and a fresh key per run would make signatures differ
  between two runs at the same seed.

The public key is served from `GET /wise/paybox/webhook-public-key`, and a
signature from the emulator verifies under plain `openssl dgst -verify`.

## The ledger needed a sequence too

Migration 0018 gave `jobs` an explicit `sequence` because ordering by `run_at`
alone was nondeterministic under a frozen clock. Migration 0020 does the same
for `balance_ledger`, for the same reason and with a sharper symptom.

`ledger.list` ordered by `created_at` then `id`. Under a frozen clock every
entry written in one request shares a `created_at`, so the tie fell to `id` — a
token from the seeded random stream, deterministic but unrelated to insertion
order.

For a **balance** that is invisible: a sum does not care about order. For a
**running** balance it is not. WeWire puts `balanceBefore` and `balanceAfter`
on every wallet transaction, and those are a fold — so a payout could report
the balance from before the top-up that funded it. `tests/ledger-ordering.test.ts`
pins it, and fails if the tiebreak is removed.

The general lesson, now twice learned: in an append-only table under a frozen
clock, a timestamp is not an ordering and an id is not a sequence.

## Seams Bachs needed, and why they are general

Bachs was the first provider whose webhook layer cares *what* failed, not only
*whether* something failed. It took five additions to `@paybox/webhooks` and
two to the engine. Every one is opt-in, so a formatter or a caller that
declares none behaves exactly as before. The other eight adapters are
untouched, and `tests/webhook-classification.test.ts` pins that.

### `WebhookFormatter.classifyResponse` — a delivery can be refused

Until Bachs, every non-2xx was retried until the ladder ran out. Bachs retries
a timeout, a `5xx`, a `408` and a `429`, but **stops** on any other `4xx` ("we
treat it as a refusal, so trying again would not help") and on every `3xx`
("we do not follow redirects"). Retrying a `401` five times would teach a
developer that a broken signature check is merely slow.

A formatter may now classify every attempt as `delivered`, `retry` or `stop`.
`stop` is recorded as `failed`, a status that existed in `DeliveryStatus`
but that nothing set until now. It is kept distinct from `exhausted`, so the
log tells "refused" from "gave up". This is where an existing rule moved: the
dispatcher no longer owns the retry decision for a formatter that opts in.
Moving it exposed a latent gap, now closed. `deliver()` used to treat only
`succeeded` and `exhausted` as final, so a job left queued before a refusal
would have sent the delivery again.

### `SigningContext.secrets` and `WebhookEndpoint.previousSecrets` — rotation overlap

Bachs keeps a rotated-out secret valid for 24 hours and signs each delivery
with both, with one `v1=` per secret in `X-Bachs-Signature-V2`. The secrets
live on the endpoint (migration 0021) rather than in adapter state, because the
dispatcher needs them at signing time. They are filtered by the attempt's own
virtual timestamp, so a retry after the overlap carries one signature.

### `followsEndpointChanges` — a queued retry answers to the endpoint now

At Bachs, a disabled endpoint receives "not even retries that were already
queued", and a changed URL takes the queued retries with it. By default paybox
keeps a delivery's URL from creation and sends regardless, which is right for
every other provider. With the flag set, each attempt re-reads the endpoint.

### `afterAttempt` — attempt-level history

paybox keeps one row per delivery. Bachs lists every attempt with its own
`wha_` id, HTTP status and response snippet, and turns an endpoint off after 72
hours of unbroken failure. The hook hands each recorded attempt to the
formatter, which keeps that history in `provider_state`. A throw in the hook is
logged and never undoes the attempt.

### `ResendOptions` — a resend is a single try

"A resend or a replay is a single try." `replay` and `replayEvent` accept
`maxAttempts`, and `replayEvent` accepts `endpointIds` and `eventTypes`, because
one canonical event can be two Bachs events and a resend names one of them.
paybox's own control-API retry and replay pass nothing and keep the full
ladder. That tooling is the emulator's, not a provider's.

### `PaymentEngine.recordEvent` — events without a payment

A free Bachs checkout completes, and an unattempted one expires, with **no
payment behind it**: Bachs creates no charge. No payment transition could
carry `checkout.completed` or `checkout.expired`. `recordEvent` appends an
informational event about a provider-owned resource (`resourceType:
'checkout'`), and runs the adapter's projection write in the same transaction,
so the event-log invariant holds for it too.

### `updateCustomer(…, { event: true })`

Bachs sends `customer.updated`. Every other provider here does not, and an
extra event would shift every later sequence number in their logs, so the
event is opt-in per call.

### `PaymentEngine.exchangeBalance` — two currencies, one movement

Bachs holds USD and NGN only, and the engine credits every payment in its own
currency. The adapter sweeps a GHS or KES net into USD at its fixed rate.
`exchangeBalance` writes the debit and the credit as one transaction, at
amounts the adapter quoted, so a crash cannot leave money in neither currency
or in both. The engine still converts nothing: it records what it was told.

### `FormattedWebhook.endpointIds` — routing by more than event type

Bachs routes a connected account's event to that account's endpoints and to
its platform's endpoints that asked for connected accounts' events
(`event_source`). Who that is depends on the adapter's state, which the
formatter can read and the dispatcher cannot, so the formatter names the
endpoints and the dispatcher narrows its fan-out to them. Event-type matching
and disabled endpoints work as before. `deliverTo`, Tingg's per-request URL,
is the same idea one level coarser.

### Customers per owner (migration 0024)

A Bachs connected account keeps its own customers, and one email can belong
to the platform and to each account. `Customer.subaccountId` names the owning
pot (absent for the platform), the unique index is on provider, owner and
email, and `byEmail` takes the owner, defaulting to the platform. Every other
provider has one owner, so nothing changes for them. `exchangeBalance` takes an
owner pot the same way.

### `createTransfer({ destinationPlatform })` and the ledger's `resourceId` filter

A Bachs account sends money back to its platform (`destination: "self"`). A
null `destinationSubaccountId` means the money left for a bank, with nothing
credited. `destinationPlatform` is an internal move into the platform's own
pot instead, for a transfer created already settled. The ledger list takes a
`resourceId`, so a charge's fee posting can be read back (`fee_paid_by`)
without scanning every entry.

### Dispute `providerStatus` and `resolution` options

Bachs has six dispute statuses where the canonical vocabulary has four, and
`won`, `lost`, `closed` and `prevented` are all `resolved`. Its loss is also not
a refund: the amount set aside at the start simply stays gone.
`createDispute` and `transitionDispute` therefore take an optional
`providerStatus` (and `transitionDispute` a `resolution`), so the adapter
stores its own word without `resolveDispute` raising a refund. Dispute events
carry `provider_status` in their data, so a webhook built later still knows
which of the four a `resolved` was. Callers that pass nothing get exactly the
old behaviour.

### What the adapter keeps for itself

- **Billing.** As described under
  [Recurring billing](#recurring-billing-is-provider-neutral), the adapter
  owns subscriptions and their recovery. Each job re-reads the subscription
  under that subscription's lock. A job that finds it ended, or finds its own
  due date superseded, does nothing. That is what stops paybox's generic
  tooling, which can cancel a subscription without the adapter, from leaving
  a job acting on stale state.
- **Checkout completion.** Saving a card and starting a subscription follow a
  payment's own `payment.successful` event, whoever settled the payment.
  Handlers for a specific event type run before the dispatcher's catch-all, so
  `checkout.completed` is built after the subscription it names exists. That
  handler takes a lock of its own (`fulfil:<checkout>`), not the checkout's,
  because the event can be published by a caller already holding the
  checkout lock. Lock order is checkout, then fulfil, then customer, then
  subscription, then credit, then charge (`providers/bachs/src/locks.ts`).

- **Checkout state.** A checkout's status is never stored once a payment
  exists. It is computed from the payment on every read, because a dozen
  generic writers (`paybox simulate`, scenarios, the dashboard, the jobs) can
  move a payment without the adapter knowing.
- **Bachs' one-refund-per-charge rule.** It is narrower than the engine's
  total-refunded guard. The check and the create are two engine calls that
  cannot share a transaction, so the adapter serialises them with a per-charge
  lock. That is sufficient in one process on one SQLite connection.
- **Ordering.** `engine.createCustomer` and `engine.createRefund` publish their
  events from inside the call, so the adapter writes its own record first,
  keyed by an id it minted. The webhook must already be able to read the name
  or reference the merchant just sent.

## Seams added in December 2026

All are opt-in. Nothing that existed before calls them, so no other adapter
is affected.

### `reverseTransfer(…, { returnedByRail: true })`: part of a payout comes back

`reverseTransfer` used to work only between balances, where the destination
pot gives the money back. Quid can return part of a payout already paid to a
bank or wallet ("the payout stays paid until its full principal is
returned"). With `returnedByRail`, the part is credited to the source,
`amountReversed` grows, and the transfer stays `successful`. An amount that
would reach the full principal is refused. A full return is still the
`reversed` transition, whose release already subtracts `amountReversed`, so
part returns and the full one never credit the same money twice.

### `WebhookDispatcher.probe`: one request that is not a delivery

Bachs checks that an app's webhook answers a signed `app.webhook_test` before
the app is published. That request must reach the developer's server the way
deliveries do, through the same transport and with `x-paybox-now`, so a test's
recording transport sees it. It must not be a delivery: nothing is stored,
nothing is retried, and chaos settings do not apply. `probe` sends exactly
one request and returns the transport's result.

### `apply` on `createTransfer`, `transitionTransfer`, `reverseTransfer` and `createRefund`, and `tx` on `creditBalance`/`debitBalance`: an adapter's writes commit with the money

An adapter sometimes has to record something in the same breath as a money
movement, or a crash between the two leaves them disagreeing. Quid records a
return's reference and label so a repeated reference credits nothing; Wise
marks an allocation's intents settled as their money moves; WeWire queues a
payout's settle job with the payout; Bachs holds a refund's money, records the
refund and queues its settlement with the refund. `createTransfer`,
`transitionTransfer`, `reverseTransfer` and `createRefund` take an optional
`apply(tx)` (the two create methods also pass the new row), run inside their
own transaction after the write and before its event, exactly like
`recordEvent`'s. `creditBalance` and `debitBalance` take an optional `tx`, so a
ledger entry made inside a `recordEvent` `apply` commits with that event. As
with `recordEvent`, writes inside go through `tx`: the outer storage would
wait on the transaction the engine already holds.
