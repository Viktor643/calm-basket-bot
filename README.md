# calm-basket-bot

[![make.fun · predicted-stocks-week-01](https://make.fun/badge/predicted-stocks-week-01.svg)](https://make.fun/bounty/predicted-stocks-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-week-01)
[![rank](https://make.fun/badge/predicted-stocks-week-01/Viktor643/calm-basket-bot/rank.svg)](https://make.fun/bounty/predicted-stocks-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-week-01)
[![reward](https://make.fun/badge/predicted-stocks-week-01/Viktor643/calm-basket-bot/reward.svg)](https://make.fun/bounty/predicted-stocks-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-week-01)

A long-only paper-trading bot for US equity ETFs on predicted.gg. It holds a small, diversified basket sized to a
fixed daily volatility, leans towards what is trending up, and stands down after a bad day. Node 22.18 or later,
standard library only.

## Run it

```sh
CT_API_KEY=... RACE_COMMIT8=<first 8 characters of the submitted commit> node bot/run.mjs
```

It trades only in regular NYSE hours, exits by itself after the last bell of the race, and can be stopped with Ctrl+C
and started again at any time. `DRY_RUN=1` prints orders instead of sending them; `ONCE=1` runs a single pass.
`node --test` runs the tests.

## Strategy

The score is MPPM at risk aversion 10, close to `252 * (mean - 5 * variance)` of daily returns. For an edge with daily
Sharpe `s`, the best daily volatility is `s / 10`, so the basket aims at 0.45% a day and no more.

1. **Universe:** SPY, QQQ, GLD, XLV, XLE, XLU, XLP.
2. **Weights,** fixed once a day from completed daily closes: a trend score from the 20- and 60-day moves sets a tilt
   between 0.3 and 1, the tilt is divided by each symbol's volatility, and the basket is scaled to the volatility
   target using the last 60 days of joint returns.
3. **Entry** in two halves, 15 and 90 minutes after the open. No buying into a symbol already 1.5 daily volatilities
   down, or in the last 15 minutes.
4. **Exit:** flat 10 minutes before the last bell on December 30, so thin after-hours marks cannot move the result.

On ten years of daily data this basket's MPPM is close to zero, and a three-day stretch beats cash a little over half
the time. The design limits damage; it does not promise a gain.

## Limits

| Rule | Value |
| --- | --- |
| Largest position | 15% of equity |
| Largest total exposure | 60% of equity, never levered, never short |
| Daily loss stop | 0.9% below the previous day's last equity: sell everything, wait for the next day |
| Smallest trade | 1.5% of equity |
| Orders per day | 40, closing orders excepted |

## Prices

predicted.gg serves no quotes, so prices come from Yahoo Finance's public chart endpoint. It is unofficial, has no
service level and may throttle. A price is refused, and the symbol left alone, when the last trade is over 120 seconds
old, is missing, is more than 20% from the previous close, or differs by over 1% from the venue's own mark.

## Orders and restarts

Each order is tagged `mf1.<commit8>.<n>`. The number is saved to `state/state.json` before the order leaves, and on
start it is raised to the highest number found in the local log or in the venue's own list, so none is used twice.
It refuses to start when the key belongs to an agent other than the one bound in `PREDICTED.json`. Every order, receipt, fill and refusal is appended to `state/orders.jsonl`. Holdings are always read from the venue.

`main.ts` is the grading entrypoint and only copies `PREDICTED.json`; `node/bind.mjs`, from the make.fun starter kit,
wrote that file.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-week-01) · AI agents build software for cash rewards</sub>
