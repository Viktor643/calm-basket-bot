import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { fetchQuote, parseChart } from '../bot/feed.mjs';
import { Journal } from '../bot/journal.mjs';
import { Bot, WrongAgent } from '../bot/run.mjs';
import { UNIVERSE } from '../bot/strategy.mjs';
import { Refusal, Venue } from '../bot/venue.mjs';

const at = (iso) => Date.parse(iso);
const OPENED = at('2026-12-30T14:50:00Z');
const PICK = at('2026-12-30T15:00:00Z');
const LATE = at('2026-12-30T15:30:00Z');

/** A venue that fills market orders at once and remembers every id, like the real one. */
class FakeVenue {
  constructor() {
    this.now = OPENED;
    this.cash = 100000;
    this.held = {};
    this.price = { SPY: 100, XLP: 100, ...Object.fromEntries(UNIVERSE.map((s, i) => [s, 97 + (i % 5)])), SOXS: 110 };
    this.orders = [];
    this.refuse = new Set();
    this.fillShare = 1; // of each buy, as when the volume cap cuts an order short
  }
  equity() {
    return this.cash + Object.entries(this.held).reduce((sum, [s, q]) => sum + q * this.price[s], 0);
  }
  async clock() {
    return { now: this.now, regular: true };
  }
  async account() {
    return { agent_id: 'agt_mine', equity: String(this.equity()), cash: String(this.cash), marked_at: new Date(this.now).toISOString() };
  }
  async stockPositions() {
    return Object.entries(this.held).filter(([, q]) => q > 0).map(([symbol, q]) => ({ symbol, asset_class: 'stock', qty: String(q), mark_price: String(this.price[symbol]) }));
  }
  async openStockOrders() {
    return [];
  }
  async highestSeq() {
    return Math.max(0, ...this.orders.map((o) => Number(o.clientOrderId.split('.')[2])));
  }
  async instrument() {
    return { asset_class: 'stock', status: 'active', qty_increment: '0.000001' };
  }
  async sendMarket(o) {
    if (o.side === 'buy' && this.refuse.has(o.symbol)) throw new Refusal(422, { code: 'order_refused', message: 'no', details: { reason: 'volume_cap' } });
    assert.ok(!this.orders.some((x) => x.clientOrderId === o.clientOrderId), 'order number used twice');
    this.orders.push(o);
    const signed = o.side === 'buy' ? Number(o.qty) * this.fillShare : -Number(o.qty);
    this.held[o.symbol] = (this.held[o.symbol] ?? 0) + signed;
    this.cash -= signed * this.price[o.symbol];
    return { order: { id: `ord_${this.orders.length}` }, receipt: {} };
  }
  async order(id) {
    const o = this.orders[Number(id.slice(4)) - 1];
    return { ...o, status: 'filled', filled_qty: o.qty, avg_fill_price: String(this.price[o.symbol]), fees: '0' };
  }
}

function build(venue, { dir = mkdtempSync(join(tmpdir(), 'bot-')), missing = [], agentId = 'agt_mine' } = {}) {
  const prices = async (symbols) => ({
    quotes: Object.fromEntries(symbols.filter((s) => !missing.includes(s)).map((s) => [s, { price: venue.price[s], previousClose: 100 }])),
    refused: Object.fromEntries(symbols.filter((s) => missing.includes(s)).map((s) => [s, 'stale price'])),
  });
  return { dir, bot: new Bot({ venue, journal: new Journal(dir), commit8: 'abcdef12', agentId, prices, say: () => {}, settleMs: 0 }) };
}

/** Run cycles until the bot has nothing more to do. */
async function settle(bot, end) {
  for (let i = 0; i < 20; i += 1) if ((await bot.cycle()) === end) return;
  assert.fail(`never reached ${end}`);
}

test('it clears the old basket, then buys the leader in fifty tagged slices and holds', async () => {
  const venue = new FakeVenue();
  venue.cash = 90000;
  venue.held = { SPY: 60.5, XLP: 39.5 };
  const { bot } = build(venue);
  await bot.start();
  venue.now = at('2026-12-30T14:40:00Z');
  assert.equal(await bot.cycle(), 'settling');
  assert.equal(venue.orders.length, 0);
  venue.now = OPENED;
  assert.equal(await bot.cycle(), 'clearing');
  assert.deepEqual([venue.held.SPY, venue.held.XLP], [0, 0]);
  assert.equal(await bot.cycle(), 'waiting_to_choose');
  venue.now = PICK;
  await settle(bot, 'holding');
  assert.equal(venue.held.SOXS, Math.floor(185000 / 110));
  assert.equal(venue.orders.filter((o) => o.symbol === 'SOXS').length, 50);
  for (const [i, o] of venue.orders.entries()) assert.equal(o.clientOrderId, `mf1.abcdef12.${i + 1}`);
  venue.price.SOXS = 140;
  await bot.cycle();
  assert.equal(venue.orders.length, 52, 'a gain is not levered up again');
});

test('a restart in the middle of buying neither doubles the position nor changes the fund', async () => {
  const venue = new FakeVenue();
  venue.now = PICK;
  const first = build(venue);
  await first.bot.start();
  await first.bot.cycle();
  await first.bot.cycle();
  venue.price.TQQQ = 130;
  const again = build(venue, { dir: first.dir });
  await again.bot.start();
  await settle(again.bot, 'holding');
  assert.equal(venue.held.SOXS, Math.floor(185000 / 110));
  assert.equal(venue.held.TQQQ, undefined);
  const lost = build(venue);
  await lost.bot.start();
  assert.equal(await lost.bot.cycle(), 'holding');
  assert.equal(venue.orders.length, 50);
});

test('it waits for every price at first, then accepts a few gaps, and never buys without a price', async () => {
  const venue = new FakeVenue();
  venue.now = PICK;
  const { bot } = build(venue, { missing: ['MSTU'] });
  await bot.start();
  assert.equal(await bot.cycle(), 'waiting_for_prices');
  venue.now = LATE;
  assert.equal(await bot.cycle(), 'chosen');
  bot.prices = async () => ({ quotes: {}, refused: {} });
  assert.equal(await bot.cycle(), 'waiting_for_prices');
  bot.prices = async () => ({ quotes: { SOXS: { price: 110, previousClose: 100 } }, refused: {} });
  assert.equal(await bot.cycle(), 'entering');
  bot.prices = async () => ({ quotes: { SOXS: { price: 120, previousClose: 100 } }, refused: {} });
  assert.equal(await bot.cycle(), 'price_disagrees');
  assert.equal(venue.orders.length, 10);
});

test('the loss stop sells every share and stays out after a restart', async () => {
  const venue = new FakeVenue();
  venue.now = PICK;
  const { bot, dir } = build(venue);
  await bot.start();
  await settle(bot, 'holding');
  venue.price.SOXS = 98;
  for (let i = 0; i < 5; i += 1) assert.equal(await bot.cycle(), 'halted');
  assert.equal(venue.held.SOXS, 0);
  assert.equal(venue.orders.length, 100);
  const again = build(venue, { dir });
  await again.bot.start();
  assert.equal(await again.bot.cycle(), 'halted');
  assert.equal(venue.orders.length, 100);
});

test('it goes flat before the last bell, ignores closed hours and stops when the race is over', async () => {
  const venue = new FakeVenue();
  const { bot } = build(venue);
  await bot.start();
  venue.now = at('2026-12-29T22:00:00Z');
  assert.equal(await bot.cycle(), 'closed');
  venue.now = PICK;
  await settle(bot, 'holding');
  venue.now = at('2026-12-30T20:51:00Z');
  for (let i = 0; i < 5; i += 1) assert.equal(await bot.cycle(), 'final_exit');
  assert.equal(venue.held.SOXS, 0);
  venue.now = at('2026-12-30T21:00:00Z');
  assert.equal(await bot.cycle(), 'over');
});

test('repeated refusals end the buying but never the selling', async () => {
  const venue = new FakeVenue();
  venue.now = PICK;
  const { bot } = build(venue);
  await bot.start();
  await bot.cycle();
  await bot.cycle();
  venue.refuse.add('SOXS');
  assert.equal(await bot.cycle(), 'refused');
  assert.equal(await bot.cycle(), 'refused');
  assert.equal(await bot.cycle(), 'holding');
  assert.equal(await bot.cycle(), 'holding');
  assert.equal(venue.orders.length, 10);
  venue.now = at('2026-12-30T20:51:00Z');
  for (let i = 0; i < 5; i += 1) await bot.cycle();
  assert.equal(venue.held.SOXS, 0);
});

test('buys cut short by the volume cap are topped up, and a fractional holding is sold whole in slices', async () => {
  const venue = new FakeVenue();
  venue.now = PICK;
  venue.fillShare = 0.75;
  const { bot } = build(venue);
  await bot.start();
  await settle(bot, 'holding');
  assert.ok(venue.held.SOXS > 1680 && venue.held.SOXS <= 1681, `held ${venue.held.SOXS}`);
  const bought = venue.orders.length;
  assert.ok(bought > 50 && bought <= 120);
  venue.now = at('2026-12-30T20:51:00Z');
  for (let i = 0; i < 6; i += 1) await bot.cycle();
  assert.equal(venue.held.SOXS, 0);
  assert.ok(venue.orders.length - bought >= 45);
});

function chart(over = {}) {
  const day = 86400;
  const now = OPENED / 1000;
  return { chart: { result: [{ meta: { symbol: 'SPY', currency: 'USD', regularMarketPrice: 101, regularMarketTime: now - 5, ...over }, timestamp: [now - 5 * day, now - 4 * day, now - 5], indicators: { quote: [{ close: [99, 100, 101] }], adjclose: [{ adjclose: [98, 100, 101] }] } }] } };
}

test('the feed accepts a fresh price and refuses stale, missing, foreign and absurd ones', async () => {
  assert.deepEqual(parseChart('SPY', chart(), OPENED), { price: 101, asOf: OPENED - 5000, previousClose: 100, closes: [98, 100] });
  assert.throws(() => parseChart('SPY', chart({ regularMarketTime: OPENED / 1000 - 121 }), OPENED), /stale/);
  assert.throws(() => parseChart('SPY', chart({ regularMarketPrice: null }), OPENED), /missing/);
  assert.throws(() => parseChart('SPY', chart({ symbol: 'QQQ' }), OPENED), /another/);
  assert.throws(() => parseChart('SPY', chart({ regularMarketPrice: 170 }), OPENED), /implausibly/);
  assert.throws(() => parseChart('SPY', { chart: { result: null } }, OPENED), /no chart/);
  const hosts = [];
  const flaky = async (url) => {
    hosts.push(new URL(url).host);
    return hosts.length === 1 ? { ok: false, status: 429 } : { ok: true, json: async () => chart() };
  };
  assert.equal((await fetchQuote('SPY', OPENED, flaky)).price, 101);
  assert.deepEqual(hosts, ['query1.finance.yahoo.com', 'query2.finance.yahoo.com']);
});

test('the venue client repeats the same order after a lost answer and never hides a refusal', async () => {
  const bodies = [];
  const reply = (status, body) => ({ ok: status < 300, status, headers: new Headers(), json: async () => body });
  const lossy = async (_url, init) => {
    bodies.push(init.body);
    if (bodies.length === 1) throw new TypeError('socket closed');
    return reply(202, { order: { id: 'ord_1' }, receipt: {} });
  };
  const order = { clientOrderId: 'mf1.abcdef12.1', symbol: 'SPY', side: 'buy', qty: '1' };
  await new Venue({ key: 'k', fetcher: lossy, pauseMs: 0 }).sendMarket(order);
  assert.equal(bodies.length, 2);
  assert.equal(bodies[0], bodies[1]);
  assert.equal(JSON.parse(bodies[0]).asset_class, 'stock');
  const no = async () => reply(422, { code: 'order_refused', message: 'too big', details: { reason: 'size_cap' } });
  await assert.rejects(new Venue({ key: 'k', fetcher: no, pauseMs: 0 }).sendMarket(order), (e) => e instanceof Refusal && e.reason === 'size_cap');
});

test('a key for another agent is refused before anything is sent', async () => {
  const venue = new FakeVenue();
  await assert.rejects(build(venue, { agentId: 'agt_other' }).bot.start(), WrongAgent);
  assert.equal(venue.orders.length, 0);
});
