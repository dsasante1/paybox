# Time control

Everything that would take time at a real provider is a job on a **virtual**
clock you control. This page is the complete account of what that means in
practice.

```bash
paybox time freeze
paybox time advance 30s
paybox time advance 2h
paybox time advance 1.5d
paybox time unfreeze
paybox status                  # shows "clock frozen" or "system"
```

Durations: a number and a unit — `ms`, `s`, `m`, `h`, `d` — decimals allowed.
The same values work in scenario files and in `POST /api/time`.

## Two modes

| Mode | Virtual time… | `advance` does |
|---|---|---|
| `system` (default) | tracks the wall clock plus an offset | shifts the offset; time keeps flowing from the new point |
| `frozen` | is pinned | moves the pin |

Start frozen with `paybox start --freeze` or `PAYBOX_FREEZE_CLOCK=1`; pick the
starting instant with `PAYBOX_START_AT=2026-01-01T00:00:00Z`. `freeze` at
runtime pins the clock at now (or at a later instant you pass to the API);
`unfreeze` resumes from the frozen instant, so time never appears to jump
back.

**Virtual time only moves forward.** `set` or `freeze` to an earlier instant is
refused with HTTP 400. If you need an earlier date, restart with a **different**
`PAYBOX_START_AT`.

**Virtual time survives a restart.** With a database file (the default), the
clock is recorded on every change, and a restart resumes where it was. A
frozen clock resumes at its instant. A flowing clock keeps its offset, so time
that passed while the server was down has passed virtually too. Three
exceptions:

- **`PAYBOX_START_AT` changed since the last start:** the new value is used, as
  above. Restarting with the *same* value resumes; it no longer rewinds.
- **A fresh database, or `:memory:`:** the clock starts at `PAYBOX_START_AT`
  (or now), as it always has. To start over at the same instant, use a fresh
  database.
- **`paybox reset`:** empties the data but leaves the clock where it is, now
  and after a restart.

Whether the clock is frozen or flowing always follows `PAYBOX_FREEZE_CLOCK` at
start. Releases up to 0.3.0 rewound to `PAYBOX_START_AT` on every restart, which could
put the clock earlier than events and jobs already in the database, so jobs
that had been due stopped being due.

**Ids continue across a restart too.** Ids come from a stream seeded by
`PAYBOX_SEED`. Up to 0.4.0 every start began that stream again, so the first
ids after a restart repeated ids already stored, and the write failed with
`UNIQUE constraint failed`. A database now counts its starts, and each start
after the first mints ids from a stream of its own:

- local credentials are the same on every start;
- a fresh database, and `:memory:`, mint exactly the ids they always have;
- the same seed with the same number of restarts mints the same ids. A start
  that fails after opening the database (the port already taken, say) still
  counts;
- generated references (WeWire's, when you send none) continue the same way;
- `paybox reset` keeps the count.

## What an advance does

`POST /api/time` (and therefore every `paybox time` command):

1. moves the clock;
2. waits for any job already in flight to finish;
3. runs **every job whose `runAt` is now due**, in `runAt` order, each one
   *at the instant it was due* — a retry scheduled for T+4s is stamped T+4s,
   and computes its next attempt from T+4s, however far you advanced;
4. keeps draining, because running jobs enqueues new ones (a failed webhook
   schedules its retry; a renewal schedules the next renewal);
5. returns the new clock state.

So when the command returns, the world is fully caught up. `time advance 365d`
on a monthly subscription yields twelve renewals with twelve correct dates,
and a five-attempt webhook ladder collapses into one call.

A job that is already due — `runAt` at or before virtual now — does not need
an advance: the scheduler polls in real time and picks it up on its next tick,
frozen clock or not. Only *future* jobs wait for you.

## What is on the virtual clock

| Job kind | Scheduled by | Due |
|---|---|---|
| `webhook.deliver` | every event that matches an endpoint; every retry | immediately; then the retry ladder |
| `payment.simulate` | a charge with a test instrument (auto-advance) | `simulation.autoAdvanceDelayMs` later (3 s) |
| `payment.expire` | a payment created with an expiry | its `expiresAt` |
| `refund.settle` | a refund raised through a provider endpoint | shortly after |
| `transfer.settle` | a WeWire payout | shortly after |
| `scenario.step` | `paybox scenario run` | each step's cumulative delay |
| `subscription.charge` | every renewal (each one enqueues the next) | `nextPaymentDate` |
| `subscription.invoice` | the same renewal | the lead time before it — 3 days at Paystack, 1 hour at Stripe |
| `subscription.trial_ending` | a Stripe trial | 3 days before `trial_end` |
| `bachs.subscription.renew` | every Bachs period, and each enqueues the next; a trial | the period's end, or the trial's |
| `bachs.subscription.retry` | a failed Bachs renewal or proration | 1, 4 and 9 days after the first failure |
| `bachs.checkout.expire` | every Bachs checkout | its `expires_at`, plus a minute's grace for money in flight |
| `dispute.remind` | opening a dispute | a day before the seven-day deadline |

`paybox jobs` shows the queue with each job's `runAt`; `GET /api/jobs?status=ready`
lists what is waiting.

Other things that expire or age on virtual time without a job of their own:
Flutterwave v4 access tokens (600 s), Wise quotes (30 minutes, single use),
Stripe Checkout Sessions (24 h — that one *is* a job), Stripe account links,
and the timestamps inside Stripe, WeWire, Bachs and Quid Payments webhook
signatures.

## What is *not* on the virtual clock

Deliberately, because their purpose is to interact with your real process:

- **`paybox network latency <ms>`** holds provider responses open for real
  milliseconds — so a webhook can reach your app before the API call that
  caused it returns.
- **`webhooks.timeoutMs`** is a real socket timeout on delivery.
- The scheduler's polling tick, the SSE stream, and HTTP itself.

## The retry ladder, concretely

Default policy: five attempts, delays 1 s → 2 s → 4 s → 8 s each multiplied by
a seeded jitter in [0.5, 1], capped at an hour. Worst case the whole ladder
finishes 15 s after the first attempt:

```bash
paybox webhook fail http_500
paybox payment success order_1     # attempt 1 fails at T
paybox time advance 30s            # attempts 2–5 run at their own due instants
paybox webhook list --status exhausted
paybox webhook fail off
paybox webhook retry whd_…         # one more attempt, now
```

With `webhooks.retry.schedule: paystack` the ladder is ten attempts an hour
apart — `paybox time advance 12h`.

## Signatures that carry a timestamp

Stripe signs `${timestamp}.${body}`, WeWire `{id}.{timestamp}.{body}`, and
Bachs and Quid Payments `{timestamp}.{body}`; every one of their verifiers
rejects anything more than five minutes old. paybox therefore **re-signs
those four on every attempt** with the virtual instant of that attempt, so a
retry after `time advance 10m` carries a fresh signature.

The corollary for your verifier: its idea of "now" must agree with paybox's.
Under a frozen or advanced clock, a verifier that reads the wall clock will
reject a perfectly good signature as stale. The next section is the fix.
Paystack, Flutterwave, Kora, Tingg and Wise sign the body alone and are
unaffected.

When this happens, the delivery's `errorMessage` says so: a timestamped
signature refused with a 400, 401 or 403 while the clock is frozen, or more
than a minute from the wall clock, is recorded as

```
Endpoint responded 401. Hint: this signature carries a timestamp and the
emulator's clock is frozen; a verifier that reads the wall clock will reject
it as stale. …
```

and `paybox webhook list` prints the hint under its table.

### Testing your verifier's tolerance

A correct verifier refuses a signature from outside its window and accepts
one from inside it. Neither is reachable on demand against a real provider.
Here both are one flag:

```bash
paybox webhook chaos --signature-skew -6m   # six minutes stale: must be refused
paybox webhook chaos --signature-skew -4m   # four minutes stale: must be accepted
paybox webhook chaos --signature-skew 2m    # from the future
paybox webhook chaos --signature-skew off
```

The skew moves only the timestamp inside the signature, for the four
providers above; secret rotation and `x-paybox-now` still follow the real
attempt instant. `POST /api/webhooks/chaos` takes it as `signatureSkew`
(`"-6m"`) or `signatureSkewMs` (`-360000`).

## Your app's clock

Most flaky payment tests are not the provider's fault. They are the app's
clock disagreeing with the emulator's: a frozen paybox and an app reading
`Date.now()`, a checkout "expired" a second after it was made, a retry that
is never due because the app's "now" never moved. paybox controls its own
clock completely; these are the ways to put your app on it.

**Every response says what time it is.** Every provider API response and
every webhook attempt carries

```
x-paybox-now: 2026-01-01T09:00:30.000Z
```

the virtual instant of that response, or of that attempt. A retry carries its
own instant, not the one you advanced to. The header is computed per attempt
and never stored, so the delivery log still shows exactly the headers that
were signed. CORS exposes it, so a browser app can read it too. No real
provider sends it, and a receiver that ignores unknown headers is unaffected.

In an app with an injected clock, a test-only middleware is all it takes:

```ts
import { nowFromHeaders } from 'paybox-emulator/testing';

app.post('/webhooks/stripe', (req, res) => {
  const now = nowFromHeaders(req.headers) ?? clock.now();
  // your own verifier, given "now" rather than reading the wall clock itself
  const ok = verifySignature(req.rawBody, req.headers['stripe-signature'], secret, now);
  // …
});
```

**Or follow the clock from the test process.** `paybox-emulator/testing`
ships in the same package, imports nothing, and talks to the emulator over
HTTP:

```ts
import { connectClock } from 'paybox-emulator/testing';

const clock = await connectClock('http://127.0.0.1:8080');
const app = createApp({ now: () => clock.now() });   // an injected clock

await clock.advance('2h');   // returns once paybox ran every due job *and* clock.now() moved
clock.close();               // in afterAll
```

`connectClock` reads the current state, follows changes made anywhere (CLI,
dashboard, a scenario) over the event stream, and resolves only once that
stream is open. Use `clock.advance` rather than a raw `POST /api/time`: the
stream's notification for a raw call arrives on another connection, and an
assertion in between would see the old time. It never moves backwards, as
the emulator never does.

**An app that calls `Date.now()` directly** can be moved with fake timers. Pass
anything with `setSystemTime` (Vitest's `vi`, Jest's `jest`, or a Sinon
clock):

```ts
vi.useFakeTimers({ toFake: ['Date'] });
const clock = await connectClock(url, { timers: vi });
// Date.now() and new Date() now read the emulator's clock, and follow every change.
```

Fake only `Date` if your test also makes real requests: faking timers stalls
anything waiting on one, including HTTP clients.

Only an app in the test's own process can be synced like this. An app in
another process has to take "now" from `x-paybox-now` on what it receives, or
from `GET /api/time`.

**The `Date` header** is wall-clock by default, as it is at a real provider.
`PAYBOX_VIRTUAL_DATE=1` (`http.virtualDate`) stamps it with virtual time,
for an HTTP client that reads it.

## Starting at a boundary

Time bugs live at boundaries, and a suite that always starts on an ordinary
day never meets one. `PAYBOX_START_AT` (and `paybox start --start-at`) takes a
preset name as well as an instant. Each preset is a fixed instant just before
its boundary, so a short `time advance` crosses it, and the same name is the
same instant on every machine. 2028 is a leap year.

| Preset | Instant | Crossing it exercises |
|---|---|---|
| `month-end` | `2028-01-31T23:59:00Z` | Jan 31 → Feb 1. A monthly plan billed on the 31st must clamp to Feb 29, not skip to March. |
| `leap-day` | `2028-02-28T23:59:00Z` | Feb 28 → Feb 29. Day arithmetic that assumes 28 days, or 365 in a year. |
| `year-end` | `2028-12-31T23:59:00Z` | Dec 31 → Jan 1. Year rollover in references, report periods and card expiry. |
| `dst-london` | `2028-03-26T00:59:00Z` | UK clocks go forward at 01:00 UTC; an hour of Europe/London local time does not exist. |
| `dst-new-york` | `2028-03-12T06:59:00Z` | US clocks go forward at 07:00 UTC; an hour of America/New_York local time does not exist. |
| `lagos-midnight` | `2028-01-14T22:30:00Z` | Lagos (UTC+1) reaches midnight an hour before UTC, so a settlement "day" computed in UTC is wrong for that hour. |

```bash
paybox start --freeze --start-at month-end
paybox time advance 2m             # now 2028-02-01T00:01:00Z
```

## Auto-advance under a frozen clock

The single most common surprise. A charge with a test instrument schedules
its outcome three seconds ahead *on virtual time*. Frozen, it sits at
`requires_action` (mobile money) or `pending` until you advance:

```bash
paybox payment create --method mobile_money --reference momo_1
paybox payment get momo_1          # requires_action
paybox time advance 3s
paybox payment get momo_1          # successful
```

Or turn auto-advance off and drive every transition explicitly.

## Determinism recipe

```bash
PAYBOX_DATABASE=:memory: \
PAYBOX_FREEZE_CLOCK=1 \
PAYBOX_START_AT=2026-01-01T00:00:00Z \
PAYBOX_SEED=my-suite \
paybox start
```

With the clock frozen at a known instant and a fixed seed:

- every `createdAt`, `expiresAt`, `nextPaymentDate`, `nextRetryAt` is a value
  you can assert literally;
- every id and generated reference is stable across runs (on a database
  file, across runs that restart it the same number of times);
- retry jitter is stable, so `nextRetryAt` is too;
- the sequence numbers on events are gapless, so ordering is total even when
  every timestamp is identical.

What varies is only what you make vary: the order and number of operations.
[Testing with paybox](testing.md) shows this inside a test suite.

## The API

```bash
curl -X POST localhost:8080/api/time -H 'content-type: application/json' \
  -d '{"action":"advance","value":"2h"}'
curl -X POST localhost:8080/api/time -H 'content-type: application/json' \
  -d '{"action":"set","value":"2026-06-01T00:00:00Z"}'
curl localhost:8080/api/time
```

`set` has no CLI command; `freeze` with an explicit instant likewise. Both
return the clock state after draining, or 400 for a backwards move.
