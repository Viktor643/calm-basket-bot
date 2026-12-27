// Calm basket: a long-only, volatility-targeted basket with a trend tilt.
//
// MPPM with gamma = 10 is close to 252 * (mean - 5 * variance) of daily returns, so for an edge with
// daily Sharpe s the best daily volatility is s / 10. A plausible s of 0.04 to 0.05 gives 0.40% to
// 0.50% a day, hence TARGET_DAILY_VOL below. Betting more than that lowers the expected score.

export const PARAMS = {
  targetDailyVol: 0.0045, // ex-ante portfolio volatility per day
  maxSymbolWeight: 0.15, // of equity
  maxGrossWeight: 0.6, // of equity, so the account is never levered
  coreTilt: 0.3, // share of the risk weight a symbol keeps with no trend support
  covDays: 60,
  minDays: 61, // closes needed before a symbol may be traded
};

const mean = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;
const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));

export function dailyReturns(closes) {
  const out = [];
  for (let i = 1; i < closes.length; i += 1) out.push(closes[i] / closes[i - 1] - 1);
  return out;
}

/** Exponentially weighted daily volatility (decay 0.94), seeded with the plain mean square. */
export function ewmaVol(returns) {
  let variance = mean(returns.slice(0, 20).map((r) => r * r));
  for (const r of returns.slice(20)) variance = 0.94 * variance + 0.06 * r * r;
  return Math.sqrt(variance);
}

/** 0 (falling) to 1 (rising): 20- and 60-day moves, each measured in its own standard deviations. */
export function trendScore(closes, vol) {
  const last = closes.at(-1);
  const z = (days) => (last / closes.at(-1 - days) - 1) / (vol * Math.sqrt(days));
  return clamp(0.5 + 0.25 * (z(20) + z(60)), 0, 1);
}

/** Portfolio daily volatility from aligned return rows, so correlation between holdings counts. */
export function portfolioVol(weights, returnsBySymbol) {
  const symbols = Object.keys(weights);
  if (symbols.length === 0) return 0;
  const days = Math.min(...symbols.map((s) => returnsBySymbol[s].length));
  let sumSquares = 0;
  for (let back = 1; back <= days; back += 1) {
    let r = 0;
    for (const s of symbols) r += weights[s] * returnsBySymbol[s].at(-back);
    sumSquares += r * r;
  }
  return Math.sqrt(sumSquares / days);
}

/**
 * Target weights by symbol from completed daily closes. Symbols without enough history are left out.
 * Weights start at tilt / volatility, are scaled to the volatility target, then capped.
 */
export function targetWeights(closesBySymbol, params = PARAMS) {
  const raw = {};
  const returns = {};
  for (const [symbol, closes] of Object.entries(closesBySymbol)) {
    if (closes.length < params.minDays) continue;
    const rets = dailyReturns(closes).slice(-params.covDays);
    const vol = ewmaVol(rets);
    if (!(vol > 0)) continue;
    const tilt = params.coreTilt + (1 - params.coreTilt) * trendScore(closes, vol);
    returns[symbol] = rets;
    raw[symbol] = tilt / vol;
  }
  const vol = portfolioVol(raw, returns);
  if (!(vol > 0)) return {};
  const weights = {};
  let gross = 0;
  for (const [symbol, w] of Object.entries(raw)) {
    weights[symbol] = Math.min(params.maxSymbolWeight, (w * params.targetDailyVol) / vol);
    gross += weights[symbol];
  }
  const shrink = Math.min(1, params.maxGrossWeight / gross);
  for (const symbol of Object.keys(weights)) weights[symbol] *= shrink;
  return weights;
}
