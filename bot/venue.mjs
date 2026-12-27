// The part of the predicted.gg API this bot uses. Stock orders only: the asset class is fixed here,
// so no caller can send anything else.

const RETRYABLE = new Set([429, 502, 503, 504]);
const wait = (ms) => new Promise((done) => setTimeout(done, ms));

/** An answer from the venue that says no. `reason` is its machine-readable cause. */
export class Refusal extends Error {
  constructor(status, body) {
    super(`${body?.code ?? `HTTP ${status}`}: ${body?.message ?? 'no message'}`);
    this.status = status;
    this.reason = body?.details?.reason ?? body?.code ?? `http_${status}`;
  }
}

export class Venue {
  #key;

  constructor({ key, baseUrl = 'https://api.predicted.gg', fetcher = fetch, pauseMs = 1000 }) {
    this.#key = key;
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.fetcher = fetcher;
    this.pauseMs = pauseMs;
  }

  /**
   * One call with up to four attempts. Repeating is safe for orders too: the venue answers a repeat
   * of the same client_order_id and body with the first order.
   */
  async call(method, path, body) {
    let failure;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      if (attempt > 0) await wait(failure.retryMs ?? this.pauseMs * 2 ** attempt);
      let res;
      try {
        res = await this.fetcher(`${this.baseUrl}${path}`, {
          method,
          headers: {
            accept: 'application/json',
            authorization: `Bearer ${this.#key}`,
            ...(body ? { 'content-type': 'application/json' } : {}),
          },
          body: body ? JSON.stringify(body) : undefined,
          signal: AbortSignal.timeout(10_000),
        });
        const answer = await res.json().catch(() => null);
        if (res.ok && answer) return answer;
        failure = new Refusal(res.status, answer);
      } catch (err) {
        failure = err;
        continue;
      }
      if (!RETRYABLE.has(res.status)) throw failure;
      const seconds = Number(res.headers.get('retry-after'));
      if (seconds > 0) failure.retryMs = Math.min(seconds, 30) * 1000;
    }
    throw failure;
  }

  /** The venue's own time and whether it is taking stock market orders right now. */
  async clock() {
    const { time, classes } = await this.call('GET', '/v1/clock');
    const stock = classes.find((c) => c.asset_class === 'stock');
    return {
      now: Date.parse(time),
      regular: Boolean(stock?.open && stock.session === 'regular' && stock.takes_market_orders),
    };
  }

  account() {
    return this.call('GET', '/v1/account');
  }

  async stockPositions() {
    const { items } = await this.call('GET', '/v1/positions');
    return items.filter((p) => p.asset_class === 'stock');
  }

  async openStockOrders() {
    const orders = await this.#orders('status=open');
    return orders.filter((o) => o.asset_class === 'stock');
  }

  /** The highest order number this agent ever sent, read from the venue's own record. */
  async highestSeq() {
    let highest = 0;
    for (const { client_order_id: id } of await this.#orders('status=all')) {
      const match = /^mf1\.[0-9a-f]{8}\.(\d+)$/.exec(id);
      if (match) highest = Math.max(highest, Number(match[1]));
    }
    return highest;
  }

  async #orders(filter) {
    const all = [];
    let after = 0;
    for (;;) {
      const page = await this.call('GET', `/v1/orders?${filter}&limit=100&after=${after}`);
      all.push(...page.items);
      if (!page.has_more || !page.next_cursor || page.next_cursor === after) return all;
      after = page.next_cursor;
    }
  }

  instrument(symbol) {
    return this.call('GET', `/v1/instruments/${encodeURIComponent(symbol)}`);
  }

  order(id) {
    return this.call('GET', `/v1/orders/${encodeURIComponent(id)}`);
  }

  sendMarket({ clientOrderId, symbol, side, qty }) {
    return this.call('POST', '/v1/orders', {
      client_order_id: clientOrderId,
      symbol,
      asset_class: 'stock',
      side,
      type: 'market',
      qty,
      time_in_force: 'day',
    });
  }
}
