// Last-session sprint: one leveraged fund, bought once, held to the end of the day.
//
// The first four sessions left the score near zero, and only a large last day can change that. So
// this is a deliberate long shot: of a few leveraged funds, bull and bear, take the one furthest
// above its previous close. The list holds only funds that trade enough to be bought in minutes.
//
// Tested on 57 sessions to 2026-12-29, bought 30 minutes after the open at 1.85 times equity with a
// 20% stop, the rule made at least 5% on 33% of days and at least 11% on 18%; it lost 10% or more on
// 12%. The mean was 0.7% and the median 0.1%, which is no evidence of an edge, only of wide swings.

export const UNIVERSE = ['TQQQ', 'SQQQ', 'SOXL', 'SOXS', 'TSLL', 'MSTU', 'MSTZ'];

/** The symbol furthest above its previous close, or null when nothing is up. */
export function leader(quotes) {
  let best = null;
  let bestMove = 0;
  for (const [symbol, { price, previousClose }] of Object.entries(quotes)) {
    const move = price / previousClose - 1;
    if (move > bestMove) [best, bestMove] = [symbol, move];
  }
  return best;
}
