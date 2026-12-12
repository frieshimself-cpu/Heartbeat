// Paper venue: an in-memory simulation of an order-book market plus an AMM
// pool, used for tests and dry runs. It enforces the same rules the live
// adapter must: post-only quotes, no self-crossing, external counterparties.

import type {
  Balances, Fill, InventorySource, MarketSpec, PriceFeed, Quote, Side, TxResult, Venue,
} from "./types.ts";

export interface PaperConfig {
  spec: MarketSpec;
  owner: string; // our maker wallet
  pool: string; // AMM pool address used for rebalancer swaps
  mid: number;
  baseQty: number;
  quoteSol: number;
  feeReserveSol: number;
  txFeeSol: number; // charged per transaction
  ammImpactBpsPerSol: number; // price impact of a rebalancer swap
  failureRate?: number; // 0..1, injected transaction failures
  rand?: () => number;
  now: () => number;
}

export class PaperVenue implements Venue, PriceFeed, InventorySource {
  private orders: Quote[] = [];
  private bal: Balances;
  private midPrice: number;
  private midTs: number;
  private seq = 0;
  readonly fills: Fill[] = [];

  constructor(private cfg: PaperConfig) {
    this.bal = { baseQty: cfg.baseQty, quoteSol: cfg.quoteSol, feeReserveSol: cfg.feeReserveSol };
    this.midPrice = cfg.mid;
    this.midTs = cfg.now();
  }

  // ── Simulation controls ──
  setMid(mid: number): void {
    this.midPrice = mid;
    this.midTs = this.cfg.now();
  }
  restingOrders(): readonly Quote[] {
    return this.orders;
  }

  // ── PriceFeed / InventorySource ──
  async mid() {
    return { mid: this.midPrice, ts: this.midTs };
  }
  async balances(): Promise<Balances> {
    return { ...this.bal };
  }

  // ── Venue ──
  spec(): MarketSpec {
    return this.cfg.spec;
  }

  private tx(): TxResult {
    this.bal.feeReserveSol -= this.cfg.txFeeSol;
    const fail = (this.cfg.rand ?? Math.random)() < (this.cfg.failureRate ?? 0);
    return fail ? { ok: false, error: "simulated failure" } : { ok: true, signature: `paper-${++this.seq}` };
  }

  async replaceQuotes(quotes: Quote[]): Promise<TxResult> {
    const bestAsk = Math.min(...quotes.filter((q) => q.side === "ask").map((q) => q.price));
    for (const q of quotes) {
      // Post-only: a resting order must not cross the external market (≈ mid).
      if (q.side === "bid" && q.price >= this.midPrice) return { ok: false, error: "post-only: bid crosses mid" };
      if (q.side === "ask" && q.price <= this.midPrice) return { ok: false, error: "post-only: ask crosses mid" };
      // Self-trade prevention.
      if (q.side === "bid" && q.price >= bestAsk) return { ok: false, error: "self-trade: bid crosses own ask" };
    }
    const r = this.tx();
    if (r.ok) this.orders = quotes.map((q) => ({ ...q }));
    return r;
  }

  async cancelAll(): Promise<TxResult> {
    const r = this.tx();
    if (r.ok) this.orders = [];
    return r;
  }

  async marketSwap(side: Side, size: number, maxSlippageBps: number): Promise<{ tx: TxResult; fill: Fill | null }> {
    const notional = size * this.midPrice;
    const impactBps = this.cfg.ammImpactBpsPerSol * notional;
    if (impactBps > maxSlippageBps) return { tx: { ok: false, error: "slippage" }, fill: null };
    const tx = this.tx();
    if (!tx.ok) return { tx, fill: null };
    const price = side === "ask" ? this.midPrice * (1 - impactBps / 1e4) : this.midPrice * (1 + impactBps / 1e4);
    if (side === "ask") {
      this.bal.baseQty -= size;
      this.bal.quoteSol += size * price;
    } else {
      this.bal.baseQty += size;
      this.bal.quoteSol -= size * price;
    }
    this.midPrice = price; // our swap moves the pool
    const fill = this.record(this.cfg.pool, this.cfg.owner, side === "ask" ? "ask" : "bid", price, size, tx.signature!);
    return { tx, fill };
  }

  /**
   * An external trader takes liquidity. It first trades against our resting
   * orders that are within its limit, then the rest goes to the AMM.
   * `takerSide` "bid" = external trader buys base.
   */
  externalTake(taker: string, takerSide: Side, size: number, limitPrice: number): Fill[] {
    if (taker === this.cfg.owner) throw new Error("external taker cannot be our own wallet");
    const out: Fill[] = [];
    const book = this.orders
      .filter((o) => (takerSide === "bid" ? o.side === "ask" && o.price <= limitPrice : o.side === "bid" && o.price >= limitPrice))
      .sort((a, b) => (takerSide === "bid" ? a.price - b.price : b.price - a.price));
    let remaining = size;
    const sig = `ext-${++this.seq}`;
    for (const o of book) {
      if (remaining <= 0) break;
      const q = Math.min(remaining, o.size);
      o.size -= q;
      remaining -= q;
      if (o.side === "ask") {
        this.bal.baseQty -= q;
        this.bal.quoteSol += q * o.price;
      } else {
        this.bal.baseQty += q;
        this.bal.quoteSol -= q * o.price;
      }
      out.push(this.record(this.cfg.owner, taker, takerSide, o.price, q, sig, out.length));
    }
    this.orders = this.orders.filter((o) => o.size > 0);
    if (remaining > 0) {
      out.push(this.record(null, taker, takerSide, this.midPrice, remaining, sig, out.length));
    }
    return out;
  }

  private record(maker: string | null, taker: string, takerSide: Side, price: number, baseQty: number, signature: string, fillIndex = 0): Fill {
    const ts = this.cfg.now();
    const f: Fill = {
      signature, fillIndex, slot: Math.floor(ts / 400), ts, marketId: this.cfg.spec.id,
      maker, taker, takerSide, price, baseQty, quoteSol: baseQty * price,
    };
    this.fills.push(f);
    return f;
  }
}
