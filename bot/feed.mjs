// External prices, because predicted.gg serves none. One request to Yahoo Finance's chart endpoint
// returns the last trade, its exchange time and the daily history. The endpoint is public but
// unofficial: no key, no service level, and it may throttle or change without notice. So every
// answer is checked here, and an answer that fails a check is thrown away rather than traded on.

import { newYork } from './clock.mjs';

const HOSTS = ['https://query1.finance.yahoo.com', 'https://query2.finance.yahoo.com'];

export const FRESHNESS = {
  maxAgeMs: 120_000, // the last trade may be at most this old
  maxFutureMs: 30_000,
  maxDayMove: 0.6, // a bigger jump is treated as bad data; leveraged funds do move 20% and more
  maxHistoryGapDays: 5, // the last completed close must be this recent
};

/**
 * Validate one chart answer. Returns { price, asOf, previousClose, closes } or throws with the
 * reason. `closes` holds completed days only, adjusted for dividends and splits.
 */
export function parseChart(symbol, body, now, rules = FRESHNESS) {
  const result = body?.chart?.result?.[0];
  if (!result) throw new Error(body?.chart?.error?.description ?? 'no chart in the answer');
  const { meta, timestamp = [], indicators } = result;
  if (meta.symbol !== symbol || meta.currency !== 'USD') throw new Error('answer is for another instrument');

  const price = meta.regularMarketPrice;
  const asOf = meta.regularMarketTime * 1000;
  if (!(price > 0) || !Number.isFinite(asOf)) throw new Error('missing price');
  if (now - asOf > rules.maxAgeMs) throw new Error(`stale price, ${Math.round((now - asOf) / 1000)}s old`);
  if (asOf - now > rules.maxFutureMs) throw new Error('price is stamped in the future');

  const today = newYork(now).date;
  const raw = indicators?.quote?.[0]?.close ?? [];
  const adjusted = indicators?.adjclose?.[0]?.adjclose ?? raw;
  const days = timestamp
    .map((t, i) => ({ at: t * 1000, close: raw[i], adjusted: adjusted[i] }))
    .filter((d) => d.close > 0 && d.adjusted > 0 && newYork(d.at).date < today);
  const last = days.at(-1);
  if (!last || now - last.at > rules.maxHistoryGapDays * 86_400_000) throw new Error('daily history is out of date');
  if (Math.abs(price / last.close - 1) > rules.maxDayMove) throw new Error('price is implausibly far from the last close');

  return { price, asOf, previousClose: last.close, closes: days.map((d) => d.adjusted) };
}

/** Fetch one symbol, trying the second host when the first fails. */
export async function fetchQuote(symbol, now, fetcher = fetch) {
  let failure;
  for (const host of HOSTS) {
    try {
      const url = `${host}/v8/finance/chart/${encodeURIComponent(symbol)}?interval=1d&range=6mo`;
      const res = await fetcher(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(8000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return parseChart(symbol, await res.json(), now);
    } catch (err) {
      failure = err;
    }
  }
  throw failure;
}

/** Quotes for many symbols: the good ones, and a reason for each one refused. */
export async function fetchQuotes(symbols, now, fetcher = fetch) {
  const quotes = {};
  const refused = {};
  await Promise.all(
    symbols.map(async (symbol) => {
      try {
        quotes[symbol] = await fetchQuote(symbol, now, fetcher);
      } catch (err) {
        refused[symbol] = err.message;
      }
    }),
  );
  return { quotes, refused };
}
