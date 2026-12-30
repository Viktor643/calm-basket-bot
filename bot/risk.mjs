// Position size, order slicing and the loss stop.

export const LIMITS = {
  gross: 1.85, // position value over equity at entry; the venue lends up to 2
  dailyLossStop: 0.2, // sell everything once equity is this far under the day's anchor
  slices: 50, // the position is bought and sold in this many market orders
  slicesPerCycle: 10, // and this many at a time, so the book can refill in between
};

export function lossStopHit(equity, anchorEquity, limits = LIMITS) {
  return anchorEquity > 0 && equity <= anchorEquity * (1 - limits.dailyLossStop);
}

/** Whole shares to hold. Fixed once at entry: gains are not levered up again. */
export function targetShares(equity, price, limits = LIMITS) {
  return Math.floor((equity * limits.gross) / price);
}

/**
 * The next few order quantities on the way from here to done.
 *   remaining: shares still to trade; full: the whole position, which sets the slice size
 */
export function nextSlices(remaining, full, limits = LIMITS) {
  const size = Math.max(1, Math.ceil(full / limits.slices));
  const out = [];
  while (remaining > 0 && out.length < limits.slicesPerCycle) {
    const qty = Math.min(size, remaining);
    out.push(qty);
    remaining -= qty;
  }
  return out;
}
