# Kora coverage

This file is a **contract, not marketing**. It says exactly what the emulator
implements, what it does differently, and what it does not do at all. If
something is missing from here, assume it is not implemented.

Every shape below was verified against the **Kora Public APIs** Postman
collection (`docs.korapay.com`, collection `303979/SVzxXeSM`) and the guides at
`developers.korapay.com/docs`, both read **2026-08-29**.

**Re-checked 2026-12-04.** Kora publishes no changelog, but each guide's
Markdown form (`developers.korapay.com/docs/<page>.md`) carries an
`updatedAt`. Of the pages behind what paybox serves, the card, mobile-money,
webhooks, checkout-redirect and USD/GHS/TZS virtual-account guides changed
after 2026-08-29. Against the adapter:

- Card and mobile-money charges require a `reference` of **at least eight
  characters**. Implemented.
- Webhook events, the signature over `data`, and the 72-hour retry window are
  as before.
- The card guide describes five step-ups (`PIN`, `OTP`, `3DS`, `AVS`, and
  `CARD_ENROLL` for Verve), and the mobile-money guide adds a `REDIRECT` step
  after the OTP. **All are implemented since 2026-12-26**, driven by the test
  instruments Kora published on "Testing your Integration" (updated
  2026-12-11). See [Step-ups](#step-ups).

Base path: `/kora/merchant/api/v1` — the `merchant/api/v1` segment is part of
Kora's own published URLs, so an existing client's paths work unchanged.

## Endpoints

| Endpoint | Status | Notes |
| --- | --- | --- |
| `POST /charges/initialize` | **Compatible** | Returns a `checkout_url`. |
| `POST /charges/card` | **Partially compatible** | Encrypted or plain; see below. |
| `POST /charges/card/authorize` | **Compatible** | |
| `POST /charges/card/resend-otp` | **Partially compatible** | Echoes the charge; no new token is generated. |
| `POST /charges/bank-transfer` | **Compatible** | Mints a synthetic virtual account that expires. |
| `POST /charges/mobile-money` | **Compatible** | Three-call flow: charge, OTP, STK prompt. |
| `POST /charges/mobile-money/authorize` | **Compatible** | |
| `POST /charges/mobile-money/sandbox/authorize-stk` | **Compatible** | Kora's own sandbox endpoint. |
| `GET /charges/{reference}` | **Compatible** | Merchant reference or `KPY-CA-…`. |
| `POST /refunds/initiate` | **Compatible** | Full and partial. |
| `GET /refunds/{reference}`, `GET /refunds` | **Partially compatible** | No cursor paging. |
| `POST /transactions/disburse` | **Compatible** | Bank account and mobile money. |
| `GET /transactions/{reference}` | **Compatible** | |
| `POST /virtual-bank-account` | **Partially compatible** | No KYC or account-holder flow. |
| `GET /virtual-bank-account/{reference}` | **Compatible** | |
| `POST /virtual-bank-account/sandbox/credit` | **Compatible** | Kora's own sandbox endpoint. |
| `POST /misc/banks/resolve` | **Partially compatible** | Always resolves to a synthetic test account. |
| `GET /pay-ins`, `GET /payouts` | **Compatible** | Cursor-paged; see below. |
| `GET /balances` | **Partially compatible** | `pending_balance` always 0; see below. |
| `GET /balances/history` | **Compatible** | Folded from the ledger. |
| `POST /transactions/disburse/bulk` | **Compatible** | Each entry is a real transfer. |
| `GET /transactions/bulk/{ref}`, `GET /transactions/bulk/{ref}/payout` | **Compatible** | |
| `GET /misc/banks`, `GET /misc/mobile-money` | **Partially compatible** | Fixed lists for NG, GH, KE. |
| `GET /kora/checkout/{reference}` | **Emulator-only** | The hosted page. |
| Remittance, pool accounts, direct debit, vouchers, stablecoins, pay-with-bank, account holders, conversions | **Not supported** | |
| `GET`/`POST /kora/charge-card/3ds/{ref}` | **Emulator-only** | The 3-D Secure page a `3DS` card is sent to. |
| `GET`/`POST /kora/mobile-money/redirect/{ref}` | **Emulator-only** | The telco page a `REDIRECT` charge is sent to. |
| Flexible card operations (pre-authorisation, capture, void); chargebacks; split payments; identity; card issuing | **Not supported** | In the guides as read 2026-12-26. |

## Step-ups

From the card and mobile-money guides and "Testing your Integration", read
2026-12-26. A charge answers `processing` with an `auth_model`, and
`/charges/card/authorize` (or `/charges/mobile-money/authorize`) answers it.

**Cards.** Kora's published test cards (expiry `09/30`, CVV `123`) need
Kora's own answers:

| Card | Path | Answers |
| --- | --- | --- |
| `4084 1278 8317 2787` | `NO_AUTH`: charged in one call | |
| `5188 5136 1855 2975` | `PIN` | `authorization.pin` `1234` |
| `5442 0561 0607 2595` | `PIN`, then `OTP` | `1234`, then `authorization.otp` `123456` |
| `4562 5437 5547 4674` | `3DS` | OTP `1234` on the page at `authorization.redirect_url` |
| `5384 0639 2893 2071` | `PIN`, then `AVS` | `1234`, then `authorization.avs`: Lekki, Osapa, Lekki, Lagos, Nigeria, 101010 |
| `5061 4604 1012 0223 210` | `PIN`, `CARD_ENROLL`, then `OTP` | `1234`, `authorization.phone` (any), then `123456` |
| `5060 6650 6066 5060 67` | fails at once | "Card could not be charged due to insufficient funds" |

A PIN sent inside the charge's `card` answers the PIN step there and then:
"you may choose to pass your user's PIN or not". A wrong PIN, OTP or address
keeps the charge at the same step with `attempts_left`. The third wrong answer
fails it with Kora's message ("Pin tries exceeded", "Otp attempts exceeded").
Three tries is the number Kora's mobile-money guide shows (`attempts_left: 2`
after the first); the card guide names the "exceeded" failures but not the
count. The AVS and card-enrol prompts, and their wrong-answer messages, are
paybox's words: Kora publishes none. The 3-D Secure page is paybox's
(`/kora/charge-card/3ds/{ref}`). It sends the payer to the charge's
`redirect_url` with `?reference=`, as Kora does, and asking the API to answer
a 3DS step is `400 Authorization is not required for this transaction`.

**Mobile money.** Kora's published numbers follow its table. Where it lists an
OTP (GHS, XOF, TZS: `123456`), the charge asks for it first; where it says
"N/A" (KES, XAF, EGP) the charge goes straight to the STK prompt. A wrong OTP
answers "The OTP you provided is invalid" with `attempts_left`. Kora's
"Failed Payment" numbers are declined at the prompt. After an OTP the next
step is `STK_PROMPT`, or `REDIRECT` to a telco page. Kora never says which
numbers redirect, so **paybox's own trigger** is a number ending `0004`
(not one of Kora's): it gets `authorization.redirect_url`, paybox's page at
`/kora/mobile-money/redirect/{ref}`, where Approve settles the charge and
Decline fails it. Any other unpublished number takes any OTP, then the STK
prompt, as before.

## What is faithful, and deliberately so

**Each step-up is a real call.** A card charge parks at `processing` with an
`auth_model` until it is answered, and mobile money steps up once or twice:
an OTP, then an STK prompt or a telco page. Each is a real state transition,
so the timeline shows what actually happened. See [Step-ups](#step-ups).

**`charge.success` and `charge.failed` are separate events.** Unlike
Flutterwave, which sends `charge.completed` for both and makes you read
`data.status`, Kora lets an integration branch on the event name. That
difference between two providers in the same market is preserved rather than
smoothed over.

**The webhook signature covers only the `data` object.**
`x-korapay-signature` is a hex HMAC-SHA256 of `JSON.stringify(data)` under the
secret key — not of the whole body. This has a consequence worth knowing: the
`event` field is **not covered by the signature**, so a valid `data` object
replayed under a different event name still verifies. paybox reproduces the
scheme exactly, and a test pins that property, because a developer who
discovers it here has learned something true about their production
integration.

**Amounts cross the boundary in major units.** Kora sends numbers and returns
fixed-2 strings; the engine only ever sees integer minor units. Conversion
happens once, at the adapter boundary, and is **rounded** rather than
truncated so upstream floating-point arithmetic cannot silently shave a minor
unit off every charge.

**Two of the sandbox endpoints are Kora's, not paybox's.**
`/charges/mobile-money/sandbox/authorize-stk` and
`/virtual-bank-account/sandbox/credit` are in Kora's published collection,
because an STK prompt appears on a real handset and money into a virtual
account originates with the payer's bank. Neither is an emulator invention.

## Differences from Kora

1. **`charge_data` may be sent unencrypted.** Kora requires card payloads
   AES-encrypted; paybox accepts that *and* the plain shape, so a developer
   exploring with curl need not hand-encrypt. An emulator convenience, not Kora
   behaviour. The encrypted path is the tested one, and a bad payload is
   refused with Kora's own wording.
2. **Encryption is AES-256-GCM as `iv:ciphertext:authTag`, all hex**, matching
   the colon-delimited shape of the collection's sample payloads. The key is
   the secret key, as Kora documents.
3. **Kora's published test cards and numbers drive their own paths**
   ([Step-ups](#step-ups)). Any other instrument follows paybox's shared
   last-four convention: `…0000` succeeds, `…0001` is declined, `…0002` has
   insufficient funds, and a card always steps up through one OTP that any
   code answers.
4. **`fee` and `vat` are always 0.** paybox does not model Kora's pricing, so
   `amount_expected` equals `amount` and `merchant_bears_cost` is echoed rather
   than acted on.
5. **Cursor pagination is implemented on `/pay-ins` and `/payouts`**, by
   `pointer` and `starting_after` as Kora does — the pointer is derived from
   the row's canonical id, so a client that stores one and comes back later
   finds the same place, and a stale pointer degrades to the first page rather
   than breaking a sync loop. `GET /refunds` still reports `has_more: false`
   and is not paged.
6. **`pending_balance` is always 0.** paybox settles instantly, so there is no
   window in which money is collected but unavailable. Inventing a figure here
   would invite a developer to build a "wait for funds" flow around a wait that
   does not exist.
7. **A bulk payout is not atomic.** Each entry becomes a real transfer that
   reserves against the balance and can fail on its own, which is how Kora
   behaves — the batch summary reports the mix, and only reads `complete` once
   nothing is still in flight.
8. **`/misc/banks/resolve` always succeeds** and returns a synthetic name. The
   emulator resolves no real account at any real bank (spec §29).
9. **Refund status is `success`, not `completed`.** That is Kora's own
   vocabulary — it differs from Flutterwave's, and the difference is preserved.

## Safety

No live key is ever accepted: `sk_live_…` and `pk_live_…` are refused with HTTP
403 and that is not configurable.

Every API call takes the **secret** key (`Authorization: Bearer sk_test_…`), as
in Kora's card guide. A test public key (`pk_test_…`) is for Kora's client-side
checkout and is refused with `401`, so a server that sends the wrong key fails
here rather than in production. Kora documents no error for this case; the
message is paybox's. `PAYBOX_ALLOW_ANY_KEY=1` lifts it, as it lifts the
`sk_test_` prefix check. Card numbers are masked to a BIN and a last
four at the API boundary and the PAN is discarded; the CVV is never read into
the domain model at all. Every account number the emulator mints is synthetic
and belongs to no bank (spec §29).
