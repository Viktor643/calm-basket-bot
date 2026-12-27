// NYSE regular-session clock. All decisions are made in New York wall time, so the machine's own
// time zone never matters.

const FULL_CLOSURES = new Set(['2026-12-25', '2027-01-01']);
const EARLY_CLOSES = new Map([['2026-12-24', 13 * 60]]);
const OPEN_MIN = 9 * 60 + 30;
const CLOSE_MIN = 16 * 60;

/** The scoring window ends here; the bot never sends an order at or after this instant. */
export const RACE_END = Date.parse('2026-12-30T22:13:00Z');
/** Last trading date of the race, in New York. */
export const LAST_RACE_DATE = '2026-12-30';

const nyFormat = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York',
  hourCycle: 'h23',
  weekday: 'short',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
});

/** New York calendar date, weekday and minutes since midnight for an epoch-ms instant. */
export function newYork(ms) {
  const part = {};
  for (const { type, value } of nyFormat.formatToParts(new Date(ms))) part[type] = value;
  return {
    date: `${part.year}-${part.month}-${part.day}`,
    weekday: part.weekday,
    minute: Number(part.hour) * 60 + Number(part.minute),
  };
}

/**
 * Session status at an instant. `sinceOpen` and `untilClose` are whole minutes and are only
 * meaningful while `open` is true.
 */
export function sessionAt(ms) {
  const { date, weekday, minute } = newYork(ms);
  const closed = weekday === 'Sat' || weekday === 'Sun' || FULL_CLOSURES.has(date);
  const closeMin = EARLY_CLOSES.get(date) ?? CLOSE_MIN;
  const open = !closed && ms < RACE_END && minute >= OPEN_MIN && minute < closeMin;
  return { date, open, sinceOpen: minute - OPEN_MIN, untilClose: closeMin - minute };
}

/** True once the last race session has closed, so the process can exit by itself. */
export function raceIsOver(ms) {
  const { date, minute } = newYork(ms);
  return ms >= RACE_END || date > LAST_RACE_DATE || (date === LAST_RACE_DATE && minute >= CLOSE_MIN);
}
