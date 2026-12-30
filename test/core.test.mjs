import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { raceIsOver, sessionAt } from '../bot/clock.mjs';
import { Journal } from '../bot/journal.mjs';
import { lossStopHit, nextSlices, targetShares } from '../bot/risk.mjs';
import { leader } from '../bot/strategy.mjs';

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

test('the leader is the fund furthest above its previous close, and a falling board has none', () => {
  const quotes = { A: { price: 103, previousClose: 100 }, B: { price: 21, previousClose: 20 }, C: { price: 90, previousClose: 100 } };
  assert.equal(leader(quotes), 'B');
  assert.equal(leader({ C: quotes.C }), null);
  assert.equal(leader({}), null);
});

test('size is whole shares under the borrowing cap, and slices add up to exactly the position', () => {
  assert.equal(targetShares(100000, 30), 6166);
  assert.ok(targetShares(100000, 30) * 30 <= 185000);
  let left = 6166;
  let orders = 0;
  while (left > 0) {
    const slices = nextSlices(left, 6166);
    assert.ok(slices.length <= 10 && slices.every((q) => Number.isInteger(q) && q > 0 && q <= 124));
    left -= slices.reduce((a, b) => a + b, 0);
    orders += slices.length;
  }
  assert.equal(left, 0);
  assert.equal(orders, 50);
  assert.deepEqual(nextSlices(3, 20), [1, 1, 1]);
  assert.deepEqual(nextSlices(0, 6166), []);
});

test('the loss stop triggers at its limit', () => {
  assert.equal(lossStopHit(80001, 100000), false);
  assert.equal(lossStopHit(80000, 100000), true);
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
  j.state.pick = { symbol: 'TQQQ', shares: 10 };
  j.save();
  const restarted = new Journal(dir);
  restarted.startDay('2026-12-28', 95000);
  assert.equal(restarted.state.anchorEquity, 100000);
  assert.equal(restarted.state.pick.symbol, 'TQQQ');
  restarted.startDay('2026-12-29', 95000);
  assert.equal(restarted.state.anchorEquity, 101000);
  assert.equal(restarted.state.pick, null);
});
