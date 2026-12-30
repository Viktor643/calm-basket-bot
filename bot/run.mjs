// The live loop. One cycle: read the venue, check the loss stop, then move one step towards the
// position the day calls for. The venue's record is the truth about holdings, so a restart at any
// moment picks up where the last run stopped.

import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { LAST_RACE_DATE, raceIsOver, sessionAt } from './clock.mjs';
import { fetchQuotes } from './feed.mjs';
import { Journal } from './journal.mjs';
import { lossStopHit, nextSlices, targetShares } from './risk.mjs';
import { UNIVERSE, leader } from './strategy.mjs';
import { Refusal, Venue } from './venue.mjs';

export const RULES = {
  maxMarkAgeMs: 180_000, // the loss stop does not act on older marks
  maxMarkGap: 0.03, // our price and the venue's mark may differ by this much
  settleMin: 15, // no orders while the opening auction settles
  pickMin: 30, // choose the fund this long after the open
  patienceMin: 60, // wait this long for a price on every fund before choosing among fewer
  minSymbols: 5,
  quoteMemoryMs: 240_000, // a price read this recently still counts when comparing funds
  lastEntryMin: 60, // no buying this close to the bell
  maxEntryOrders: 120, // a runaway guard; closing out is always allowed
  maxRefusals: 3, // one refusal may pass, more mean the venue will not lend or fill more
  finalExitMin: 10, // start selling this long before the last bell of the race
  cycleMs: 30_000,
};

/** The key opens another agent's account. Trading there would spoil that record and score nothing here. */
export class WrongAgent extends Error {}

export class Bot {
  constructor({ venue, journal, commit8, agentId, prices = fetchQuotes, universe = UNIVERSE, dryRun = false, say = console.log, settleMs = 2000 }) {
    Object.assign(this, { venue, journal, commit8, agentId, prices, universe, dryRun, say, settleMs });
    this.seen = {}; // the last good quote of each fund, with the time it was read
  }

  /** Learn what can be traded and which order numbers are spent. */
  async start() {
    const { agent_id: keyAgent } = await this.venue.account();
    if (keyAgent !== this.agentId) throw new WrongAgent(`CT_API_KEY belongs to ${keyAgent}, but PREDICTED.json binds ${this.agentId}`);
    this.journal.observeSeq(await this.venue.highestSeq());
    const open = [];
    for (const symbol of this.universe) {
      try {
        const listed = await this.venue.instrument(symbol);
        if (listed.asset_class === 'stock' && listed.status === 'active' && !listed.close_only) open.push(symbol);
        else this.say(`${symbol} is not open for new positions; leaving it out`);
      } catch (err) {
        if (!(err instanceof Refusal)) throw err;
        this.say(`${symbol} is not listed (${err.message}); leaving it out`);
      }
    }
    this.universe = open;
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
    const held = positions.filter((p) => Number(p.qty) > 0);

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
      const why = journal.state.halted ? 'halted' : 'final_exit';
      await this.sell(held, busy, session.date, why);
      return why;
    }
    if (session.sinceOpen < RULES.settleMin) return 'settling';

    // Whatever an earlier strategy left behind goes first: it ties up the borrowing.
    const leftovers = held.filter((p) => !this.universe.includes(p.symbol));
    if (leftovers.length > 0) {
      await this.sell(leftovers, busy, session.date, 'leftover');
      return 'clearing';
    }
    if (!marked) return 'marks_stale';

    // The state file can be lost; a fund already held is the day's choice.
    if (!journal.state.pick && held.length > 0) {
      journal.state.pick = { symbol: held[0].symbol, shares: Number(held[0].qty) };
      journal.save();
    }
    if (session.untilClose <= RULES.lastEntryMin) return 'holding';
    if (!journal.state.pick) return this.choose(session, equity, clock.now);
    return this.enter(held, busy, session.date, clock.now);
  }

  /** Compare the funds and fix the day's symbol and size. Buying starts on the next cycle. */
  async choose(session, equity, now) {
    if (session.sinceOpen < RULES.pickMin) return 'waiting_to_choose';
    const { quotes } = await this.prices(this.universe, now);
    for (const [symbol, quote] of Object.entries(quotes)) this.seen[symbol] = { ...quote, readAt: now };
    const recent = Object.fromEntries(Object.entries(this.seen).filter(([, q]) => now - q.readAt <= RULES.quoteMemoryMs));
    const wanted = session.sinceOpen < RULES.patienceMin ? this.universe.length : Math.min(RULES.minSymbols, this.universe.length);
    if (Object.keys(recent).length < wanted) return 'waiting_for_prices';
    const symbol = leader(recent);
    if (!symbol) return 'nothing_rising';
    if (!quotes[symbol]) return 'waiting_for_prices'; // size it on this minute's price only
    const { price } = quotes[symbol];
    const moves = Object.fromEntries(Object.entries(recent).map(([s, q]) => [s, Math.round((q.price / q.previousClose - 1) * 1e4) / 1e4]));
    this.journal.state.pick = { symbol, shares: targetShares(equity, price) };
    this.journal.save();
    this.journal.log('pick', { ...this.journal.state.pick, price, moves });
    this.say(`pick: ${symbol}, up ${(moves[symbol] * 100).toFixed(1)}% on the day; ${this.journal.state.pick.shares} shares near ${price}`);
    return 'chosen';
  }

  /** Buy the next few slices of the day's fund, until the whole position is held. */
  async enter(held, busy, date, now) {
    const { pick } = this.journal.state;
    const position = held.find((p) => p.symbol === pick.symbol);
    const remaining = pick.shares - Math.ceil(Number(position?.qty ?? 0));
    if (pick.done || remaining <= 0) return 'holding';
    if (busy.has(pick.symbol)) return 'entering';
    const room = RULES.maxEntryOrders - this.journal.entries().filter((e) => e.event === 'order' && e.date === date && e.why === 'entry').length;
    if (room <= 0) return this.stopBuying('entry order limit reached');

    const { quotes } = await this.prices([pick.symbol], now);
    const quote = quotes[pick.symbol];
    if (!quote) return 'waiting_for_prices';
    if (position?.mark_price && Math.abs(quote.price / Number(position.mark_price) - 1) > RULES.maxMarkGap) return 'price_disagrees';
    const orders = nextSlices(remaining, pick.shares).slice(0, room).map((qty) => ({ symbol: pick.symbol, side: 'buy', qty: String(qty) }));
    const refusal = await this.send(orders, date, 'entry', quote.price);
    if (!refusal) return 'entering';
    pick.refusals = (pick.refusals ?? 0) + 1;
    this.journal.save();
    return pick.refusals >= RULES.maxRefusals ? this.stopBuying(refusal.message) : 'refused';
  }

  /** Keep what was bought and ask for no more, for example when the venue will not lend more. */
  stopBuying(why) {
    this.journal.state.pick.done = true;
    this.journal.save();
    this.say(`no more buying today: ${why}`);
    return 'holding';
  }

  /** Sell towards zero. The day's fund goes in slices, anything else in one order. */
  async sell(held, busy, date, why) {
    const { pick } = this.journal.state;
    for (const { symbol, qty } of held) {
      if (busy.has(symbol)) continue;
      let parts = [qty];
      if (symbol === pick?.symbol && Number(qty) >= 1) {
        // Slices are cut from what was really bought, which can be less than what was wanted.
        if (!pick.toSell) {
          pick.toSell = Math.floor(Number(qty));
          this.journal.save();
        }
        const whole = Math.floor(Number(qty));
        const slices = nextSlices(whole, pick.toSell);
        parts = slices.map(String);
        const [, fraction] = String(qty).split('.');
        if (fraction && slices.reduce((a, b) => a + b, 0) === whole) parts.push(`${parts.pop()}.${fraction}`);
      }
      await this.send(parts.map((part) => ({ symbol, side: 'sell', qty: part })), date, why);
    }
  }

  /** Send orders one after another, then record how each ended. Returns the refusal that stopped it, if any. */
  async send(orders, date, why, reference = null) {
    const accepted = [];
    let refusal = null;
    for (const { symbol, side, qty } of orders) {
      if (this.dryRun) {
        this.say(`dry run: ${side} ${qty} ${symbol} near ${reference}`);
        continue;
      }
      const n = this.journal.nextSeq();
      const clientOrderId = `mf1.${this.commit8}.${n}`;
      this.journal.log('order', { n, clientOrderId, date, why, symbol, side, qty, reference });
      try {
        const { order, receipt } = await this.venue.sendMarket({ clientOrderId, symbol, side, qty });
        this.journal.log('accepted', { n, orderId: order.id, receipt });
        accepted.push({ n, orderId: order.id });
      } catch (err) {
        this.journal.log('failed', { n, error: err.message, reason: err.reason ?? null });
        this.say(`#${n} ${side} ${qty} ${symbol} failed: ${err.message}`);
        if (!(err instanceof Refusal)) throw err; // unknown outcome: stop and re-read the venue
        refusal = err;
        break;
      }
    }
    if (accepted.length > 0) await new Promise((done) => setTimeout(done, this.settleMs));
    for (const { n, orderId } of accepted) await this.record(n, orderId, reference);
    return refusal;
  }

  async record(n, orderId, reference) {
    const o = await this.venue.order(orderId);
    const price = Number(o.avg_fill_price) || null;
    const slippageBps = price && reference ? Math.round((price / reference - 1) * 1e5) / 10 : null;
    this.journal.log('result', { n, status: o.status, filledQty: o.filled_qty, price, fees: o.fees, slippageBps, reason: o.reason ?? null });
    this.say(`#${n} ${o.side} ${o.filled_qty} ${o.symbol} ${o.status}${price ? ` at ${price}` : ''}${o.reason ? ` (${o.reason})` : ''}`);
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
    await new Promise((done) => setTimeout(done, RULES.cycleMs));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
