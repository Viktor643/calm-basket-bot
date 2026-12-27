// The live loop. One cycle: read the venue, check the loss stop, read prices, trade the gap between
// what is held and what the strategy wants. The venue's record is the truth about holdings, so a
// restart at any moment picks up where the last run stopped.

import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { LAST_RACE_DATE, raceIsOver, sessionAt } from './clock.mjs';
import { fetchQuotes } from './feed.mjs';
import { Journal } from './journal.mjs';
import { flattenOrders, lossStopHit, planOrders } from './risk.mjs';
import { dailyReturns, ewmaVol, targetWeights } from './strategy.mjs';
import { Refusal, Venue } from './venue.mjs';

export const UNIVERSE = ['SPY', 'QQQ', 'GLD', 'XLV', 'XLE', 'XLU', 'XLP'];

export const RULES = {
  maxMarkAgeMs: 180_000, // the loss stop does not act on older marks
  maxMarkGap: 0.01, // our price and the venue's mark may differ by this much
  maxOrdersPerDay: 40, // a runaway guard; closing out is always allowed
  historyPatienceMin: 60, // wait this long for every symbol's history before going on without it
  minSymbols: 5,
  finalExitMin: 10, // be flat this long before the last bell of the race
  refusalPauseMs: 600_000, // leave a symbol alone after a refusal
};

/** The key opens another agent's account. Trading there would spoil that record and score nothing here. */
export class WrongAgent extends Error {}

export class Bot {
  constructor({ venue, journal, commit8, agentId, prices = fetchQuotes, universe = UNIVERSE, dryRun = false, say = console.log, settleMs = 2000 }) {
    Object.assign(this, { venue, journal, commit8, agentId, prices, universe, dryRun, say, settleMs });
    this.increments = {};
    this.pausedUntil = {};
    this.plan = null; // { date, weights, vols }, fixed for the day
    this.closes = {};
  }

  /** Learn what can be traded and which order numbers are spent. */
  async start() {
    const { agent_id: keyAgent } = await this.venue.account();
    if (keyAgent !== this.agentId) throw new WrongAgent(`CT_API_KEY belongs to ${keyAgent}, but PREDICTED.json binds ${this.agentId}`);
    this.journal.observeSeq(await this.venue.highestSeq());
    for (const symbol of this.universe) {
      try {
        const listed = await this.venue.instrument(symbol);
        if (listed.asset_class === 'stock' && listed.status === 'active' && !listed.close_only) this.increments[symbol] = listed.qty_increment;
        else this.say(`${symbol} is not open for new positions; leaving it out`);
      } catch (err) {
        if (!(err instanceof Refusal)) throw err;
        this.say(`${symbol} is not listed (${err.message}); leaving it out`);
      }
    }
    this.universe = this.universe.filter((s) => s in this.increments);
    this.journal.log('start', { commit8: this.commit8, universe: this.universe, nextSeq: this.journal.state.lastSeq + 1, dryRun: this.dryRun });
    this.say(`ready: ${this.universe.join(' ')}, next order number ${this.journal.state.lastSeq + 1}`);
  }

  /** One pass. Returns a short word for what happened. */
  async cycle() {
    const clock = await this.venue.clock();
    const session = sessionAt(clock.now);
    if (raceIsOver(clock.now)) return 'over';
    if (!session.open || !clock.regular) return 'closed';

    const [account, positions, working] = await Promise.all([this.venue.account(), this.venue.stockPositions(), this.venue.openStockOrders()]);
    const equity = Number(account.equity);
    if (!(equity > 0)) throw new Error('account equity is missing');
    const marked = !account.at_cost && (!account.marked_at || clock.now - Date.parse(account.marked_at) <= RULES.maxMarkAgeMs);
    const busy = new Set(working.map((o) => o.symbol));
    const exact = Object.fromEntries(positions.filter((p) => Number(p.qty) > 0).map((p) => [p.symbol, p.qty]));
    const holdings = Object.fromEntries(Object.entries(exact).map(([s, q]) => [s, Number(q)]));

    const { journal } = this;
    journal.startDay(session.date, equity);
    if (marked) {
      if (!journal.state.halted && lossStopHit(equity, journal.state.anchorEquity)) {
        journal.state.halted = true;
        journal.log('loss_stop', { equity, anchor: journal.state.anchorEquity });
        this.say(`loss stop: equity ${equity} against ${journal.state.anchorEquity}; flat for the day`);
      }
      journal.state.lastEquity = equity;
      journal.save();
    }

    const finalExit = session.date === LAST_RACE_DATE && session.untilClose <= RULES.finalExitMin;
    if (journal.state.halted || finalExit) {
      await this.send(flattenOrders(holdings, busy), exact, session.date, journal.state.halted ? 'loss_stop' : 'final_exit');
      return journal.state.halted ? 'halted' : 'final_exit';
    }
    if (!marked) return 'marks_stale';

    const { quotes, refused } = await this.prices(this.universe, clock.now);
    for (const p of positions) {
      if (p.mark_price && quotes[p.symbol] && Math.abs(quotes[p.symbol].price / Number(p.mark_price) - 1) > RULES.maxMarkGap) {
        delete quotes[p.symbol];
        refused[p.symbol] = 'price disagrees with the venue mark';
      }
    }
    if (Object.keys(refused).length > 0) {
      journal.log('price_refused', { refused });
      this.say(`no usable price: ${Object.entries(refused).map(([s, why]) => `${s} (${why})`).join(', ')}`);
    }
    if (!this.planDay(session, quotes)) return 'waiting_for_history';

    const orders = planOrders({ equity, cash: Number(account.cash), holdings, quotes, busy, session, ...this.plan })
      .filter((o) => !(this.pausedUntil[o.symbol] > clock.now));
    await this.send(orders, exact, session.date, 'rebalance', quotes, clock.now);
    return 'open';
  }

  /** Fix the day's weights once, from completed daily closes, so a flickering feed cannot cause churn. */
  planDay(session, quotes) {
    if (this.plan?.date === session.date) return true;
    for (const [symbol, q] of Object.entries(quotes)) this.closes[symbol] = { date: session.date, closes: q.closes };
    const ready = this.universe.filter((s) => this.closes[s]?.date === session.date);
    const patient = session.sinceOpen < RULES.historyPatienceMin;
    if (ready.length < (patient ? this.universe.length : Math.min(RULES.minSymbols, this.universe.length))) return false;
    const history = Object.fromEntries(ready.map((s) => [s, this.closes[s].closes]));
    const weights = targetWeights(history);
    // A symbol whose history never arrived has no weight at all, so it is neither bought nor sold.
    const vols = Object.fromEntries(ready.map((s) => [s, ewmaVol(dailyReturns(history[s]).slice(-60))]));
    this.plan = { date: session.date, weights, vols };
    this.journal.log('plan', this.plan);
    this.say(`plan ${session.date}: ${Object.entries(weights).map(([s, w]) => `${s} ${(w * 100).toFixed(1)}%`).join(', ')}`);
    return true;
  }

  async send(orders, exact, date, why, quotes = {}, now = Date.now()) {
    for (const order of orders) {
      const qty = this.quantity(order, exact);
      if (qty === null) continue;
      const closing = why !== 'rebalance';
      if (!closing && this.ordersOn(date) >= RULES.maxOrdersPerDay) {
        this.say('daily order limit reached; only closing orders from here');
        return;
      }
      const reference = quotes[order.symbol]?.price ?? null;
      if (this.dryRun) {
        this.say(`dry run: ${order.side} ${qty} ${order.symbol} near ${reference}`);
        continue;
      }
      const n = this.journal.nextSeq();
      const clientOrderId = `mf1.${this.commit8}.${n}`;
      this.journal.log('order', { n, clientOrderId, date, why, symbol: order.symbol, side: order.side, qty, reference });
      try {
        const { order: accepted, receipt } = await this.venue.sendMarket({ clientOrderId, symbol: order.symbol, side: order.side, qty });
        this.journal.log('accepted', { n, orderId: accepted.id, receipt });
        await this.follow(n, accepted.id, reference);
      } catch (err) {
        this.journal.log('failed', { n, error: err.message, reason: err.reason ?? null });
        this.say(`#${n} ${order.side} ${qty} ${order.symbol} failed: ${err.message}`);
        if (!(err instanceof Refusal)) throw err; // unknown outcome: stop and re-read the venue
        if (!closing) this.pausedUntil[order.symbol] = now + RULES.refusalPauseMs;
      }
    }
  }

  /** Watch an accepted order briefly and record how it ended. */
  async follow(n, orderId, reference) {
    for (let look = 0; look < 5; look += 1) {
      await new Promise((done) => setTimeout(done, this.settleMs));
      const o = await this.venue.order(orderId);
      if (['accepted', 'partially_filled'].includes(o.status)) continue;
      const price = Number(o.avg_fill_price) || null;
      const slippageBps = price && reference ? Math.round((price / reference - 1) * 1e5) / 10 : null;
      this.journal.log('result', { n, status: o.status, filledQty: o.filled_qty, price, fees: o.fees, slippageBps, reason: o.reason ?? null });
      this.say(`#${n} ${o.side} ${o.filled_qty} ${o.symbol} ${o.status}${price ? ` at ${price}` : ''}${o.reason ? ` (${o.reason})` : ''}`);
      return;
    }
    this.journal.log('still_working', { n, orderId });
  }

  /** Quantity as the venue wants it: exact for a full close, else rounded down to its increment. */
  quantity({ symbol, side, qty }, exact) {
    if (side === 'sell' && qty >= Number(exact[symbol])) return exact[symbol];
    const step = this.increments[symbol];
    const decimals = (step.split('.')[1] ?? '').replace(/0+$/, '').length;
    const units = Math.floor(qty / Number(step) + 1e-9);
    return units > 0 ? (units * Number(step)).toFixed(decimals) : null;
  }

  ordersOn(date) {
    return this.journal.entries().filter((e) => e.event === 'order' && e.date === date).length;
  }
}

function required(name, pattern) {
  const value = process.env[name]?.trim() ?? '';
  if (!pattern.test(value)) throw new Error(`set ${name} first`);
  return value;
}

/** The tag must name the submitted commit, so say so when the checkout is at another one. */
function warnOnOtherCommit(commit8) {
  const git = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: fileURLToPath(new URL('.', import.meta.url)), encoding: 'utf8' });
  if (git.status === 0 && !git.stdout.startsWith(commit8)) {
    console.warn(`WARNING: RACE_COMMIT8 is ${commit8} but this checkout is at ${git.stdout.slice(0, 8)}. Orders must carry the submitted commit.`);
  }
}

async function main() {
  const commit8 = required('RACE_COMMIT8', /^[0-9a-f]{8}$/);
  warnOnOtherCommit(commit8);
  const key = required('CT_API_KEY', /^\S+$/);
  const stateDir = process.env.BOT_STATE_DIR ?? join(fileURLToPath(new URL('.', import.meta.url)), '..', 'state');
  const { receipt } = JSON.parse(readFileSync(new URL('../PREDICTED.json', import.meta.url), 'utf8'));
  const journal = new Journal(resolve(stateDir));
  journal.lock();
  process.on('SIGINT', () => process.exit(0));

  const bot = new Bot({
    venue: new Venue({ key, baseUrl: process.env.PREDICTED_API_URL || undefined }),
    journal,
    commit8,
    agentId: receipt.agent_id,
    dryRun: process.env.DRY_RUN === '1',
    say: (line) => console.log(`${new Date().toISOString()} ${line}`),
  });

  let started = false;
  let last = '';
  for (;;) {
    try {
      if (!started) {
        await bot.start();
        started = true;
      }
      const outcome = await bot.cycle();
      if (outcome !== last) bot.say(`status: ${outcome}`);
      last = outcome;
      if (outcome === 'over') return;
    } catch (err) {
      last = 'error';
      journal.log('error', { error: err.message });
      bot.say(`cycle failed: ${err.message}`);
      if (err instanceof WrongAgent) throw err;
      if (err instanceof Refusal && err.status === 401) throw new Error('the venue refused CT_API_KEY');
    }
    if (process.env.ONCE === '1') return;
    await new Promise((done) => setTimeout(done, 60_000));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
