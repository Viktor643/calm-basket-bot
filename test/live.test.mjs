import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { fetchQuote, parseChart } from '../bot/feed.mjs';
import { Journal } from '../bot/journal.mjs';
import { Bot, UNIVERSE, WrongAgent } from '../bot/run.mjs';
import { Refusal, Venue } from '../bot/venue.mjs';

const at = (iso) => Date.parse(iso);
const OPENED = at('2026-12-28T14:50:00Z');
const SECOND = at('2026-12-28T16:10:00Z');

/** A venue that fills market orders at once and remembers every id, like the real one. */
class FakeVenue {
  constructor() {
    this.now = OPENED;
    this.cash = 100000;
    this.held = {};
    this.price = Object.fromEntries(UNIVERSE.map((s) => [s, 100]));
    this.orders = [];
    this.refuse = new Set();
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
    if (this.refuse.has(o.symbol)) throw new Refusal(422, { code: 'order_refused', message: 'no', details: { reason: 'volume_cap' } });
    assert.ok(!this.orders.some((x) => x.clientOrderId === o.clientOrderId), 'order number used twice');
    this.orders.push(o);
    const signed = o.side === 'buy' ? Number(o.qty) : -Number(o.qty);
    this.held[o.symbol] = (this.held[o.symbol] ?? 0) + signed;
    this.cash -= signed * this.price[o.symbol];
    return { order: { id: `ord_${this.orders.length}` }, receipt: {} };
  }
  async order(id) {
    const o = this.orders[Number(id.slice(4)) - 1];
    return { ...o, status: 'filled', filled_qty: o.qty, avg_fill_price: String(this.price[o.symbol]), fees: '0' };
  }
}

function history(seed) {
  const out = [90];
  for (let i = 1; i < 130; i += 1) out.push(out.at(-1) * (1 + 0.0008 + 0.008 * Math.sin(i * (1.3 + seed / 7) + seed)));
  return out;
}

function build(venue, { dir = mkdtempSync(join(tmpdir(), 'bot-')), missing = [], agentId = 'agt_mine' } = {}) {
  const prices = async (symbols) => ({
    quotes: Object.fromEntries(symbols.filter((s) => !missing.includes(s)).map((s) => [s, { price: venue.price[s], previousClose: 100, closes: history(UNIVERSE.indexOf(s)) }])),
    refused: Object.fromEntries(symbols.filter((s) => missing.includes(s)).map((s) => [s, 'stale price'])),
  });
  return { dir, bot: new Bot({ venue, journal: new Journal(dir), commit8: 'abcdef12', agentId, prices, say: () => {}, settleMs: 0 }) };
}

test('two tranches fill every symbol twice, tagged, inside the caps', async () => {
  const venue = new FakeVenue();
  const { bot } = build(venue);
  await bot.start();
  assert.equal(await bot.cycle(), 'open');
  assert.equal(venue.orders.length, 7);
  await bot.cycle();
  assert.equal(venue.orders.length, 7, 'nothing to do until the second tranche');
  venue.now = SECOND;
  await bot.cycle();
  assert.equal(venue.orders.length, 14);
  for (const [i, o] of venue.orders.entries()) assert.equal(o.clientOrderId, `mf1.abcdef12.${i + 1}`);
  const gross = 1 - venue.cash / 100000;
  assert.ok(gross > 0.2 && gross <= 0.6001, `gross ${gross}`);
  for (const q of Object.values(venue.held)) assert.ok(q * 100 <= 15000.01);
});

test('a restart, even without its files, neither repeats a number nor doubles a position', async () => {
  const venue = new FakeVenue();
  const first = build(venue);
  await first.bot.start();
  await first.bot.cycle();
  for (const dir of [first.dir, undefined]) {
    const again = build(venue, { dir });
    await again.bot.start();
    await again.bot.cycle();
    assert.equal(venue.orders.length, 7);
    assert.equal(again.bot.journal.state.lastSeq, 7);
  }
});

test('no order without a price, and a held symbol without one is left alone', async () => {
  const venue = new FakeVenue();
  const { bot } = build(venue, { missing: ['SPY'] });
  await bot.start();
  assert.equal(await bot.cycle(), 'waiting_for_history');
  assert.equal(venue.orders.length, 0);
  venue.now = SECOND;
  venue.held.SPY = 10;
  assert.equal(await bot.cycle(), 'open');
  assert.equal(venue.orders.length, 6);
  assert.equal(venue.held.SPY, 10);
});

test('the loss stop sells everything and stays out until the next day', async () => {
  const venue = new FakeVenue();
  const { bot, dir } = build(venue);
  await bot.start();
  await bot.cycle();
  venue.now = SECOND;
  await bot.cycle();
  for (const s of UNIVERSE) venue.price[s] = 97;
  assert.equal(await bot.cycle(), 'halted');
  assert.ok(Object.values(venue.held).every((q) => q === 0));
  const sent = venue.orders.length;
  const again = build(venue, { dir });
  await again.bot.start();
  assert.equal(await again.bot.cycle(), 'halted');
  assert.equal(venue.orders.length, sent);
  venue.now = at('2026-12-29T14:50:00Z');
  assert.equal(await again.bot.cycle(), 'open');
});

test('it goes flat before the last bell, ignores closed hours and stops when the race is over', async () => {
  const venue = new FakeVenue();
  const { bot } = build(venue);
  await bot.start();
  venue.now = at('2026-12-29T22:00:00Z');
  assert.equal(await bot.cycle(), 'closed');
  venue.now = at('2026-12-30T17:00:00Z');
  await bot.cycle();
  venue.now = at('2026-12-30T20:51:00Z');
  assert.equal(await bot.cycle(), 'final_exit');
  assert.ok(Object.values(venue.held).every((q) => q === 0));
  venue.now = at('2026-12-30T21:00:00Z');
  assert.equal(await bot.cycle(), 'over');
});

test('a refused symbol is paused, the others still trade', async () => {
  const venue = new FakeVenue();
  venue.refuse.add('XLU');
  const { bot } = build(venue);
  await bot.start();
  await bot.cycle();
  await bot.cycle();
  assert.equal(venue.orders.length, 6);
  assert.equal(bot.journal.entries().filter((e) => e.event === 'failed').length, 1);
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
  assert.throws(() => parseChart('SPY', chart({ regularMarketPrice: 150 }), OPENED), /implausibly/);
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
