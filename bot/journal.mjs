// Durable memory: the order counter, the day's loss-stop anchor and choice, and an append-only order log.
// The counter is written to disk before an order is sent, so a crash can skip a number but can
// never use one twice.

import { appendFileSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeSync } from 'node:fs';
import { join } from 'node:path';

const EMPTY = { lastSeq: 0, day: null, anchorEquity: null, lastEquity: null, halted: false, pick: null };

export class Journal {
  constructor(dir) {
    mkdirSync(dir, { recursive: true });
    this.statePath = join(dir, 'state.json');
    this.logPath = join(dir, 'orders.jsonl');
    this.lockPath = join(dir, 'bot.lock');
    this.state = existsSync(this.statePath)
      ? { ...EMPTY, ...JSON.parse(readFileSync(this.statePath, 'utf8')) }
      : { ...EMPTY };
    // The log is the second witness: a lost or older state file must not rewind the counter.
    for (const entry of this.entries()) this.state.lastSeq = Math.max(this.state.lastSeq, entry.n ?? 0);
  }

  /** Every parseable log line; a line cut short by a crash is skipped. */
  entries() {
    if (!existsSync(this.logPath)) return [];
    return readFileSync(this.logPath, 'utf8')
      .split('\n')
      .flatMap((line) => {
        try {
          return line ? [JSON.parse(line)] : [];
        } catch {
          return [];
        }
      });
  }

  save() {
    const tmp = `${this.statePath}.tmp`;
    const fd = openSync(tmp, 'w');
    writeSync(fd, `${JSON.stringify(this.state, null, 2)}\n`);
    fsyncSync(fd);
    closeSync(fd);
    renameSync(tmp, this.statePath);
  }

  log(event, fields = {}) {
    appendFileSync(this.logPath, `${JSON.stringify({ at: new Date().toISOString(), event, ...fields })}\n`);
  }

  /** Raise the counter to at least `n`, for numbers the venue has already seen. */
  observeSeq(n) {
    if (n > this.state.lastSeq) {
      this.state.lastSeq = n;
      this.save();
    }
  }

  nextSeq() {
    this.state.lastSeq += 1;
    this.save();
    return this.state.lastSeq;
  }

  /**
   * Start a trading day once. The anchor is the last equity seen on the previous day when there is
   * one, so an overnight gap counts against the day's loss limit.
   */
  startDay(date, equity) {
    if (this.state.day === date) return;
    this.state.anchorEquity = this.state.lastEquity ?? equity;
    this.state.day = date;
    this.state.halted = false;
    this.state.pick = null;
    this.save();
  }

  /** Refuse to run twice on one journal; a lock left by a dead process is taken over. */
  lock() {
    if (existsSync(this.lockPath)) {
      const pid = Number(readFileSync(this.lockPath, 'utf8'));
      if (pid && pid !== process.pid && isAlive(pid)) throw new Error(`another bot is running (pid ${pid})`);
      rmSync(this.lockPath, { force: true });
    }
    const fd = openSync(this.lockPath, 'wx');
    writeSync(fd, String(process.pid));
    closeSync(fd);
    process.on('exit', () => rmSync(this.lockPath, { force: true }));
  }
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}
