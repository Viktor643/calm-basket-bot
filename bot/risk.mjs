// Turns target weights into a short list of orders, inside hard limits that hold whatever the
// strategy asks for.

export const LIMITS = {
  dailyLossStop: 0.009, // flatten and stand down once equity is this far under the day's anchor
  minTradeWeight: 0.015, // smaller changes are not worth a trade
  settleMinutes: 15, // no orders while the opening auction settles
  secondTrancheMinutes: 90, // half size before this, full size after
  lastEntryMinutes: 15, // no buying this close to the bell
  brakeVols: 1.5, // no buying into a day already this many daily volatilities down
};

export function lossStopHit(equity, anchorEquity, limits = LIMITS) {
  return anchorEquity > 0 && equity <= anchorEquity * (1 - limits.dailyLossStop);
}

/** Share of the target the bot may hold at this point of the session. */
export function trancheAt(session, limits = LIMITS) {
  return session.sinceOpen < limits.secondTrancheMinutes ? 0.5 : 1;
}

/**
 * Orders for one cycle, sells first.
 *   quotes: { SYM: { price, previousClose } } holding fresh quotes only
 *   holdings: { SYM: quantity }
 *   busy: symbols that already have a working order
 * A symbol with no fresh quote is neither bought nor sold on a signal.
 */
export function planOrders({ equity, cash, holdings, quotes, weights, vols, busy, session, limits = LIMITS }) {
  if (session.sinceOpen < limits.settleMinutes) return [];
  const tranche = trancheAt(session, limits);
  const sells = [];
  const buys = [];
  for (const [symbol, weight] of Object.entries(weights)) {
    const quote = quotes[symbol];
    if (!quote || busy.has(symbol)) continue;
    const held = holdings[symbol] ?? 0;
    const heldWeight = (held * quote.price) / equity;
    const gap = weight * tranche - heldWeight;
    if (Math.abs(gap) < limits.minTradeWeight) continue;
    if (gap < 0) {
      // Before the second tranche a holding above half size is yesterday's full position: keep it.
      if (weight - heldWeight < -limits.minTradeWeight) {
        sells.push({ symbol, side: 'sell', qty: Math.min(held, ((heldWeight - weight) * equity) / quote.price) });
      }
      continue;
    }
    const dayMove = quote.price / quote.previousClose - 1;
    const braked = dayMove < -limits.brakeVols * vols[symbol];
    if (braked || session.untilClose <= limits.lastEntryMinutes) continue;
    buys.push({ symbol, side: 'buy', qty: (gap * equity) / quote.price });
  }
  let spendable = cash;
  const funded = buys.filter((order) => {
    const cost = order.qty * quotes[order.symbol].price;
    if (cost > spendable) return false;
    spendable -= cost;
    return true;
  });
  return [...sells, ...funded];
}

/** Sell everything held, used by the loss stop. */
export function flattenOrders(holdings, busy) {
  return Object.entries(holdings)
    .filter(([symbol, qty]) => qty > 0 && !busy.has(symbol))
    .map(([symbol, qty]) => ({ symbol, side: 'sell', qty }));
}
