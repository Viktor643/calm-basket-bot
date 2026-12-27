import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { raceIsOver, sessionAt } from '../bot/clock.mjs';
import { Journal } from '../bot/journal.mjs';
import { flattenOrders, lossStopHit, planOrders } from '../bot/risk.mjs';
import { PARAMS, dailyReturns, portfolioVol, targetWeights } from '../bot/strategy.mjs';

/** Deterministic price path with a drift and a wobble. */
function path(drift, wobble, phase = 0, days = 130) {
  const out = [100];
  for (let i = 1; i < days; i += 1) out.push(out.at(-1) * (1 + drift + wobble * Math.sin(i * 1.7 + phase)));
  return out;
}

const midday = { open: true, sinceOpen: 150, untilClose: 240 };

test('the clock knows regular hours, weekends, the holiday and the early close', () => {
  assert.equal(sessionAt(Date.parse('2026-12-28T14:29:00Z')).open, false);
  assert.equal(sessionAt(Date.parse('2026-12-28T14:30:00Z')).open, true);
  assert.equal(sessionAt(Date.parse('2026-12-28T20:59:00Z')).open, true);
  assert.equal(sessionAt(Date.parse('2026-12-28T21:00:00Z')).open, false);
  assert.equal(sessionAt(Date.parse('2026-12-24T18:00:00Z')).open, false);
  assert.equal(sessionAt(Date.parse('2026-12-25T16:00:00Z')).open, false);
  assert.equal(sessionAt(Date.parse('2026-12-27T16:00:00Z')).open, false);
  assert.equal(raceIsOver(Date.parse('2026-12-30T20:59:00Z')), false);
  assert.equal(raceIsOver(Date.parse('2026-12-30T21:00:00Z')), true);
});

test('weights respect the symbol cap, the gross cap and the volatility target', () => {
  const closes = { A: path(0.001, 0.01), B: path(0.0005, 0.02, 1), C: path(-0.001, 0.015, 2), D: path(0, 0.004, 3), E: path(0.001, 0.003, 4), F: path(0.001, 0.003, 5) };
  const w = targetWeights(closes);
  const gross = Object.values(w).reduce((a, b) => a + b, 0);
  assert.equal(Object.keys(w).length, 6);
  assert.ok(gross <= PARAMS.maxGrossWeight + 1e-9);
  for (const x of Object.values(w)) assert.ok(x > 0 && x <= PARAMS.maxSymbolWeight);
  const returns = Object.fromEntries(Object.entries(closes).map(([s, c]) => [s, dailyReturns(c).slice(-60)]));
  assert.ok(portfolioVol(w, returns) <= PARAMS.targetDailyVol + 1e-9);
});

test('a rising symbol outweighs a falling one of equal volatility, and short history is refused', () => {
  const w = targetWeights({ UP: path(0.002, 0.01), DOWN: path(-0.002, 0.01), NEW: path(0.002, 0.01, 0, 30) });
  assert.ok(w.UP > w.DOWN && w.DOWN > 0);
  assert.equal('NEW' in w, false);
});

test('orders: half size early, nothing without a quote, a working order or cash', () => {
  const base = { equity: 100000, cash: 100000, holdings: {}, weights: { A: 0.1, B: 0.1, C: 0.1 }, vols: { A: 0.01, B: 0.01, C: 0.01 }, busy: new Set(['C']), quotes: { A: { price: 50, previousClose: 50 }, C: { price: 50, previousClose: 50 } } };
  assert.deepEqual(planOrders({ ...base, session: { ...midday, sinceOpen: 5 } }), []);
  assert.deepEqual(planOrders({ ...base, session: { ...midday, sinceOpen: 30 } }), [{ symbol: 'A', side: 'buy', qty: 100 }]);
  assert.deepEqual(planOrders({ ...base, session: midday }), [{ symbol: 'A', side: 'buy', qty: 200 }]);
  assert.deepEqual(planOrders({ ...base, cash: 100, session: midday }), []);
  assert.deepEqual(planOrders({ ...base, session: { ...midday, untilClose: 10 } }), []);
});

test('orders: the brake blocks buying into a slide, and sells never exceed the holding', () => {
  const base = { equity: 100000, cash: 100000, vols: { A: 0.01 }, busy: new Set(), session: midday };
  assert.deepEqual(planOrders({ ...base, holdings: {}, weights: { A: 0.1 }, quotes: { A: { price: 98, previousClose: 100 } } }), []);
  assert.deepEqual(planOrders({ ...base, holdings: { A: 200 }, weights: { A: 0 }, quotes: { A: { price: 100, previousClose: 100 } } }), [{ symbol: 'A', side: 'sell', qty: 200 }]);
  const morning = { ...midday, sinceOpen: 30 };
  assert.deepEqual(planOrders({ ...base, session: morning, holdings: { A: 100 }, weights: { A: 0.1 }, quotes: { A: { price: 100, previousClose: 100 } } }), []);
});

test('the loss stop triggers at its limit and flattens only what is held and idle', () => {
  assert.equal(lossStopHit(99101, 100000), false);
  assert.equal(lossStopHit(99100, 100000), true);
  assert.deepEqual(flattenOrders({ A: 5, B: 0, C: 2 }, new Set(['C'])), [{ symbol: 'A', side: 'sell', qty: 5 }]);
});

test('the journal never reuses a number, even when its state file is lost', () => {
  const dir = mkdtempSync(join(tmpdir(), 'journal-'));
  const first = new Journal(dir);
  first.log('order', { n: first.nextSeq() });
  first.log('order', { n: first.nextSeq() });
  assert.equal(new Journal(dir).nextSeq(), 3);
  first.log('order', { n: 3 });
  appendFileSync(first.logPath, '{"cut":');
  rmSync(first.statePath);
  const recovered = new Journal(dir);
  assert.equal(recovered.nextSeq(), 4);
  recovered.observeSeq(9);
  assert.equal(new Journal(dir).nextSeq(), 10);
});

test('the day anchor survives a restart and includes the overnight gap', () => {
  const dir = mkdtempSync(join(tmpdir(), 'journal-'));
  const j = new Journal(dir);
  j.startDay('2026-12-28', 100000);
  j.state.lastEquity = 101000;
  j.save();
  const restarted = new Journal(dir);
  restarted.startDay('2026-12-28', 95000);
  assert.equal(restarted.state.anchorEquity, 100000);
  restarted.startDay('2026-12-29', 95000);
  assert.equal(restarted.state.anchorEquity, 101000);
});
