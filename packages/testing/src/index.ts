/**
 * Keep the app under test on the emulator's clock.
 *
 * paybox runs every provider-side delay on a virtual clock you freeze and
 * advance. The app under test has a clock too, and when the two disagree the
 * failures look like provider bugs: a Stripe signature "too old", a checkout
 * "expired" that was created a second ago, a retry that never seems due.
 * This module closes that gap from the test process. It is published as
 * `paybox-emulator/testing` and talks to the emulator over HTTP only, so it
 * imports nothing from the emulator itself.
 *
 * Three ways in, from least to most invasive:
 *
 * - `nowFromHeaders(headers)`: every provider response and webhook attempt
 *   carries `x-paybox-now`. An app with an injected clock can read "now" from
 *   the request it is handling.
 * - `connectClock(baseUrl)`: a live `{ now() }` that follows the emulator,
 *   for an app whose clock is injected at construction.
 * - `connectClock(baseUrl, { timers: vi })`: also moves Vitest, Jest or
 *   Sinon fake timers, for an app that calls `Date.now()` directly.
 *
 * Only an app running in the test's own process can be synced this way. An
 * app in another process has to take its clock from `x-paybox-now` or from
 * `GET /api/time` itself.
 */

/** The header carrying virtual "now", ISO 8601. Mirrors `@paybox/shared`. */
export const PAYBOX_NOW_HEADER = 'x-paybox-now';

/** What `GET /api/time` returns. */
export interface ClockState {
  mode: 'system' | 'frozen';
  /** Virtual now, epoch milliseconds, when the state was taken. */
  now: number;
  /** Virtual minus real, in milliseconds. Meaningful in `system` mode. */
  offsetMs: number;
}

/**
 * Anything with `setSystemTime`: Vitest's `vi`, Jest's `jest`, or the clock
 * `@sinonjs/fake-timers` installs. Fake timers must already be installed
 * (`vi.useFakeTimers()`), or there is nothing for this to move.
 */
export interface SystemTimeSetter {
  setSystemTime(now: number | Date): unknown;
}

export interface ConnectOptions {
  /** Move these fake timers to the emulator's time on every change. */
  timers?: SystemTimeSetter;
  /** Called after every change is applied, with the new state. */
  onChange?: (state: ClockState) => void;
  /** Passed to every request, e.g. for a proxy that needs a header. */
  headers?: Record<string, string>;
}

export interface PayboxClock {
  /** Virtual now, epoch milliseconds. */
  now(): number;
  nowISO(): string;
  /** The last state received from the emulator. */
  state(): ClockState;
  /**
   * Advance the emulator's clock, e.g. `'2h'`, `'1.5d'`, `500`.
   *
   * Resolves once the emulator has run every job that came due **and** this
   * clock, plus any fake timers, has moved to match. Prefer it to a raw
   * `POST /api/time`: the change notification for that arrives later, on
   * another connection, and a test that asserts in between sees the old time.
   */
  advance(duration: string | number): Promise<ClockState>;
  /** Pin the emulator's clock, at now or at a later instant. */
  freeze(at?: number | string): Promise<ClockState>;
  unfreeze(): Promise<ClockState>;
  /** Move the emulator's clock to a later instant. It never moves backwards. */
  set(at: number | string): Promise<ClockState>;
  /** Re-read the state over HTTP and apply it. */
  refresh(): Promise<ClockState>;
  /** Stop following the emulator. Call it in `afterAll`. */
  close(): void;
}

/**
 * The real monotonic clock, captured when this module loads.
 *
 * Fake timers replace `Date` and usually `performance.now` too; a test that
 * installs them after importing this keeps a real reference here. A flowing
 * (`system`) emulator clock is extrapolated with it between notifications.
 */
const monotonic: () => number = performance.now.bind(performance);

/**
 * The emulator's "now" from a set of headers, in epoch milliseconds, or
 * `null` when the header is missing or unparseable.
 *
 * Accepts a Fetch `Headers`, Node's `IncomingHttpHeaders`, or a plain object
 * with any header-name casing.
 */
export function nowFromHeaders(
  headers: Headers | Record<string, string | string[] | undefined> | null | undefined,
): number | null {
  if (!headers) return null;
  let raw: string | string[] | null | undefined;
  if (typeof (headers as Headers).get === 'function') {
    raw = (headers as Headers).get(PAYBOX_NOW_HEADER);
  } else {
    const record = headers as Record<string, string | string[] | undefined>;
    const key = Object.keys(record).find((name) => name.toLowerCase() === PAYBOX_NOW_HEADER);
    raw = key === undefined ? undefined : record[key];
  }
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (!value) return null;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? null : parsed;
}

/** `GET /api/time`. */
export async function getTime(
  baseUrl: string,
  options: { headers?: Record<string, string> } = {},
): Promise<ClockState> {
  return request(baseUrl, '/api/time', { headers: options.headers });
}

/**
 * Follow the emulator's clock.
 *
 * Reads the current state, then listens on the emulator's event stream so a
 * change made anywhere -- the CLI, the dashboard, a scenario -- is applied
 * too. Resolves once the stream is open, so `now()` is right immediately and
 * no change made after this resolves can be missed. If the stream cannot be
 * opened it still resolves, following only the changes made through it.
 */
export async function connectClock(
  baseUrl: string,
  options: ConnectOptions = {},
): Promise<PayboxClock> {
  const headers = options.headers ?? {};
  let current: ClockState = await getTime(baseUrl, { headers });
  let receivedAt = monotonic();

  const now = (): number =>
    current.mode === 'frozen' ? current.now : current.now + (monotonic() - receivedAt);

  /**
   * Take a state unless it is older than the one we have.
   *
   * The emulator's time only moves forward, so every state it reports is at
   * or after the one before. An older one is a stream notification that lost
   * a race with an HTTP response on another connection; applying it would
   * move the app's clock -- or its mode -- backwards.
   */
  const apply = (state: ClockState): ClockState => {
    if (state.now < current.now) return current;
    current = state;
    receivedAt = monotonic();
    options.timers?.setSystemTime(state.now);
    options.onChange?.(state);
    return state;
  };
  apply(current);

  const abort = new AbortController();
  await new Promise<void>((opened) => {
    void follow(baseUrl, headers, abort.signal, apply, opened).finally(opened);
  });

  const post = async (action: string, value?: string | number): Promise<ClockState> =>
    apply(
      await request<ClockState>(baseUrl, '/api/time', {
        headers,
        body: value === undefined ? { action } : { action, value },
      }),
    );

  return {
    now,
    nowISO: () => new Date(now()).toISOString(),
    state: () => ({ ...current }),
    advance: (duration) => post('advance', duration),
    // Strings go through as they are: the emulator parses them and answers an
    // unparseable one with a 400 that says so.
    freeze: (at) => post('freeze', at),
    unfreeze: () => post('unfreeze'),
    set: (at) => post('set', typeof at === 'number' ? new Date(at).toISOString() : at),
    refresh: async () => apply(await getTime(baseUrl, { headers })),
    close: () => abort.abort(),
  };
}

/**
 * Read `GET /api/stream` and hand every `clock` event to `onState`. `onOpen`
 * fires at the first one; the caller also calls it when this returns, so a
 * stream that never opens cannot hang `connectClock`.
 */
async function follow(
  baseUrl: string,
  headers: Record<string, string>,
  signal: AbortSignal,
  onState: (state: ClockState) => void,
  onOpen: () => void,
): Promise<void> {
  try {
    const response = await fetch(new URL('/api/stream', baseUrl), {
      headers: { ...headers, accept: 'text/event-stream' },
      signal,
    });
    if (!response.ok || !response.body) return;
    const decoder = new TextDecoder();
    let buffer = '';
    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
      buffer += decoder.decode(chunk, { stream: true });
      let boundary: number;
      while ((boundary = buffer.indexOf('\n\n')) >= 0) {
        const message = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        const state = clockFrom(message);
        if (state) onState(state);
        // The server writes the opening `hello` in the same turn as it
        // subscribes to clock changes, so from here on none can be missed.
        if (state) onOpen();
      }
    }
  } catch {
    // Closed by `close()`, or the emulator went away. The explicit methods
    // still apply what they get back, so a lost stream degrades to "changes
    // made through this clock only" rather than to a wrong time.
  }
}

/** The state in one SSE message, if it is a `clock` (or the opening `hello`) event. */
function clockFrom(message: string): ClockState | null {
  let event = 'message';
  const data: string[] = [];
  for (const line of message.split('\n')) {
    if (line.startsWith('event:')) event = line.slice(6).trim();
    else if (line.startsWith('data:')) data.push(line.slice(5).trimStart());
  }
  if (event !== 'clock' && event !== 'hello') return null;
  try {
    const parsed = JSON.parse(data.join('\n')) as ClockState | { clock: ClockState };
    const state = 'clock' in parsed ? parsed.clock : parsed;
    return typeof state?.now === 'number' ? state : null;
  } catch {
    return null;
  }
}

async function request<T>(
  baseUrl: string,
  path: string,
  init: { headers?: Record<string, string> | undefined; body?: unknown },
): Promise<T> {
  const response = await fetch(new URL(path, baseUrl), {
    method: init.body === undefined ? 'GET' : 'POST',
    headers: {
      ...(init.headers ?? {}),
      ...(init.body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  });
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`paybox ${path} answered ${response.status}: ${text}`);
  }
  return JSON.parse(text) as T;
}
