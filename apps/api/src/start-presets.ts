/**
 * Named starting instants for `PAYBOX_START_AT` / `paybox start --start-at`.
 *
 * Time bugs live at boundaries, and a suite that always starts on an ordinary
 * Tuesday never meets them. Each preset is a fixed instant one minute (or, for
 * Lagos, thirty minutes) before a boundary, so a short `time advance` crosses
 * it. Fixed rather than "the next month end from today" because the point is a
 * run that reproduces: the same preset is the same instant on every machine
 * and in every year. 2028 is chosen because it is a leap year.
 */
export interface StartPreset {
  at: string;
  /** What crossing it exercises. */
  crosses: string;
}

export const START_AT_PRESETS: Readonly<Record<string, StartPreset>> = {
  'month-end': {
    at: '2028-01-31T23:59:00.000Z',
    crosses:
      'Jan 31 -> Feb 1: a monthly plan billed on the 31st must clamp to Feb 29, not skip to March',
  },
  'leap-day': {
    at: '2028-02-28T23:59:00.000Z',
    crosses: 'Feb 28 -> Feb 29: day arithmetic that assumes 28 days, or 365 in a year',
  },
  'year-end': {
    at: '2028-12-31T23:59:00.000Z',
    crosses: 'Dec 31 -> Jan 1: year rollover in references, report periods and card expiry',
  },
  'dst-london': {
    at: '2028-03-26T00:59:00.000Z',
    crosses: 'UK clocks go forward at 01:00 UTC: an hour of Europe/London local time does not exist',
  },
  'dst-new-york': {
    at: '2028-03-12T06:59:00.000Z',
    crosses: 'US clocks go forward at 07:00 UTC: an hour of America/New_York local time does not exist',
  },
  'lagos-midnight': {
    at: '2028-01-14T22:30:00.000Z',
    crosses:
      'Lagos (UTC+1) reaches midnight an hour before UTC: a settlement "day" computed in UTC is wrong for that hour',
  },
};

/**
 * A preset name -> its instant; anything else passes through unchanged for
 * the clock to parse (and reject) as an ISO instant.
 *
 * Typed for the environment variable, but `paybox.yml` is YAML: `startAt:
 * 1767225600000` arrives as a number, which the clock accepts as epoch
 * milliseconds. Only a string can name a preset.
 */
export function resolveStartAt<T extends string | number | null>(value: T): T {
  if (typeof value !== 'string') return value;
  return (START_AT_PRESETS[value.trim().toLowerCase()]?.at ?? value) as T;
}
