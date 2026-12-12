// Main loop for one market: price → risk → quotes → rebalance → snapshot.
// One call to tick() is one iteration; the caller drives timing.

import type { Balances, InventorySource, PriceFeed, Quote, Venue } from "../venue/types.ts";
import {
  buildQuotes, decideRebalance, inventoryRatio,
  DEFAULT_QUOTING_PARAMS, DEFAULT_REBALANCE_PARAMS,
  type Band, type QuotingParams, type RebalanceParams,
} from "../quoting/engine.ts";
import {
  evaluateBreakers, quotingAllowed, INITIAL_BREAKER_STATE, DEFAULT_THRESHOLDS,
  type BreakerState, type BreakerThresholds,
} from "../risk/breakers.ts";
import type { Store } from "../indexer/store.ts";

export interface RunnerConfig {
  marketId: string;
  makerWallet: string;
  requoteMoveBps: number; // re-quote when mid moves more than this since last quote
  maxQuoteAgeMs: number; // re-quote at least this often
  volSampleMs: number; // spacing of mid samples for realized vol
  volSamples: number; // number of samples in the vol window
  quoting: QuotingParams;
  rebalance: RebalanceParams;
  thresholds: BreakerThresholds;
}

export const DEFAULT_RUNNER_CONFIG: Omit<RunnerConfig, "marketId" | "makerWallet"> = {
  requoteMoveBps: 10,
  maxQuoteAgeMs: 30_000,
  volSampleMs: 60_000,
  volSamples: 30,
  quoting: DEFAULT_QUOTING_PARAMS,
  rebalance: DEFAULT_REBALANCE_PARAMS,
  thresholds: DEFAULT_THRESHOLDS,
};

/** One row per tick; this is the "quote log" the targets are audited against. */
export interface QuoteLogEntry {
  ts: number;
  mode: BreakerState["mode"];
  mid: number;
  midTs: number;
  band: Band | null;
  quotesLive: boolean;
  bestBid: number | null;
  bestAsk: number | null;
  bidDepthSol2pct: number;
  askDepthSol2pct: number;
  sideInventorySol: { bid: number; ask: number };
  requoted: boolean;
  requoteReason: string | null;
  cancelled: boolean;
  tripTs: number | null; // ts of a new PAUSE/HALT this tick
  txOk: boolean | null;
}

interface Point { ts: number; v: number }

export class MarketMakerRunner {
  breaker: BreakerState = INITIAL_BREAKER_STATE;
  readonly log: QuoteLogEntry[] = [];

  private live: Quote[] = [];
  private lastQuotedMid = 0;
  private lastQuoteAt = 0;
  private lastMultiplier = 1;
  private lastBalances: Balances | null = null;
  private lastBand: Band | null = null;
  private mids: Point[] = [];
  private volSamples: Point[] = [];
  private values: Point[] = []; // transfer-adjusted inventory value
  private netTransfersIn = 0;
  private txOk: boolean[] = [];
  private lastRebalanceAt = 0;
  private rebalances: Point[] = []; // SOL notional

  constructor(
    private cfg: RunnerConfig,
    private deps: { venue: Venue; price: PriceFeed; inventory: InventorySource; store: Store; now: () => number; log?: (m: string) => void },
  ) {}

  /** Call when SOL moves between this maker wallet and the treasury, so it isn't counted as PnL. */
  recordTransfer(solIn: number): void {
    this.netTransfersIn += solIn;
  }

  async tick(): Promise<QuoteLogEntry> {
    const { venue, price, inventory, store } = this.deps;
    const c = this.cfg;
    const now = this.deps.now();

    const { mid, ts: midTs } = await price.mid();
    const bal = await inventory.balances();
    this.trackMid(now, mid);

    const value = bal.quoteSol + bal.baseQty * mid - this.netTransfersIn;
    this.track(this.values, now, value, 86_400_000, 10_000);
    const vol24 = await store.volume24h(c.marketId, now);
    const ratio = inventoryRatio(bal, mid);

    const prevMode = this.breaker.mode;
    this.breaker = evaluateBreakers(this.breaker, {
      now,
      lastPriceUpdateAt: midTs,
      mid,
      midWindowStart: this.at(this.mids, now - c.thresholds.priceMoveWindowMs) ?? mid,
      valueSol: value,
      valueSol1hAgo: this.at(this.values, now - 3_600_000) ?? value,
      valueSol24hAgo: this.at(this.values, now - 86_400_000) ?? value,
      inventoryDeviation: ratio - c.quoting.targetRatio,
      hotFeeReserveSol: bal.feeReserveSol,
      recentTxOk: this.txOk,
      selfTradeDetected: vol24.selfTradeCount > 0,
      volume24h: { protocolInitiatedSol: vol24.protocolInitiatedSol, totalSol: vol24.totalSol },
    }, c.thresholds);
    if (this.breaker.trips.length) await store.recordBreakerTrips(c.marketId, now, this.breaker.trips);

    const entry: QuoteLogEntry = {
      ts: now, mode: this.breaker.mode, mid, midTs, band: null, quotesLive: false,
      bestBid: null, bestAsk: null, bidDepthSol2pct: 0, askDepthSol2pct: 0,
      sideInventorySol: { bid: bal.quoteSol, ask: bal.baseQty * mid },
      requoted: false, requoteReason: null, cancelled: false, tripTs: null, txOk: null,
    };
    const stopping = !quotingAllowed(this.breaker);
    if (stopping && quotingAllowed({ ...this.breaker, mode: prevMode })) entry.tripTs = now;

    if (stopping) {
      if (this.live.length) {
        const r = await venue.cancelAll();
        this.recordTx(r.ok);
        entry.txOk = r.ok;
        if (r.ok) {
          this.live = [];
          entry.cancelled = true;
        }
      }
      return this.finish(entry, bal, mid, ratio, null);
    }

    // ── Quote ──
    const out = buildQuotes(
      { mid, realizedVolBps1m: this.realizedVolBps(), inventory: bal, spreadMultiplier: this.breaker.spreadMultiplier },
      venue.spec(),
      c.quoting,
    );
    const reason = this.requoteReason(now, mid, bal, out.band);
    if (reason) {
      const r = out.quotes.length ? await venue.replaceQuotes(out.quotes) : await venue.cancelAll();
      this.recordTx(r.ok);
      entry.txOk = r.ok;
      if (r.ok) {
        this.live = out.quotes;
        this.lastQuotedMid = mid;
        this.lastQuoteAt = now;
        this.lastMultiplier = this.breaker.spreadMultiplier;
        this.lastBand = out.band;
        entry.requoted = true;
        entry.requoteReason = reason;
      }
    }

    // ── Rebalance (the only taker path) ──
    this.rebalances = this.rebalances.filter((p) => p.ts > now - 86_400_000);
    const rb = decideRebalance({
      mid, inventory: bal, now, lastRebalanceAt: this.lastRebalanceAt,
      rebalancedLast24hSol: this.rebalances.reduce((a, p) => a + p.v, 0),
      takerDisabled: this.breaker.takerDisabled, quoting: c.quoting, params: c.rebalance,
    });
    if (rb) {
      const { tx, fill } = await venue.marketSwap(rb.side, rb.size, c.rebalance.maxSlippageBps);
      this.recordTx(tx.ok);
      this.lastRebalanceAt = now; // cooldown applies to failed attempts too
      if (fill) {
        this.rebalances.push({ ts: now, v: fill.quoteSol });
        await store.insertFills([fill]);
        this.deps.log?.(`rebalance ${rb.side} ${fill.baseQty} @ ${fill.price}`);
      }
    }

    return this.finish(entry, bal, mid, ratio, out.band);
  }

  // ── helpers ──

  private async finish(entry: QuoteLogEntry, bal: Balances, mid: number, ratio: number, band: Band | null): Promise<QuoteLogEntry> {
    entry.band = band;
    const bids = this.live.filter((q) => q.side === "bid");
    const asks = this.live.filter((q) => q.side === "ask");
    entry.quotesLive = this.live.length > 0;
    entry.bestBid = bids.length ? Math.max(...bids.map((q) => q.price)) : null;
    entry.bestAsk = asks.length ? Math.min(...asks.map((q) => q.price)) : null;
    entry.bidDepthSol2pct = bids.filter((q) => q.price >= mid * 0.98).reduce((a, q) => a + q.price * q.size, 0);
    entry.askDepthSol2pct = asks.filter((q) => q.price <= mid * 1.02).reduce((a, q) => a + q.price * q.size, 0);
    this.log.push(entry);
    await this.deps.store.recordSnapshot({
      ts: entry.ts, wallet: this.cfg.makerWallet, marketId: this.cfg.marketId,
      baseQty: bal.baseQty, quoteSol: bal.quoteSol, mid,
      deviation: ratio - this.cfg.quoting.targetRatio, band: band ?? "STOP",
    });
    return entry;
  }

  private requoteReason(now: number, mid: number, bal: Balances, band: Band): string | null {
    const prev = this.lastBalances;
    this.lastBalances = bal;
    if (!this.live.length && this.lastQuoteAt === 0) return "initial";
    if (!this.live.length) return "resume";
    if (Math.abs(mid / this.lastQuotedMid - 1) * 1e4 > this.cfg.requoteMoveBps) return "mid_move";
    if (prev && (prev.baseQty !== bal.baseQty || prev.quoteSol !== bal.quoteSol)) return "fill";
    if (this.breaker.spreadMultiplier !== this.lastMultiplier) return "spread_mode";
    if (band !== this.lastBand) return "band";
    if (now - this.lastQuoteAt >= this.cfg.maxQuoteAgeMs) return "max_age";
    return null;
  }

  private recordTx(ok: boolean): void {
    this.txOk.push(ok);
    if (this.txOk.length > 100) this.txOk.shift();
  }

  private trackMid(now: number, mid: number): void {
    this.mids.push({ ts: now, v: mid });
    const cutoff = now - this.cfg.thresholds.priceMoveWindowMs - 5_000;
    while (this.mids.length > 1 && this.mids[1]!.ts <= cutoff) this.mids.shift();
    this.track(this.volSamples, now, mid, this.cfg.volSampleMs * (this.cfg.volSamples + 1), this.cfg.volSampleMs);
  }

  /** Append (ts, v) if at least `every` ms since the last point; drop points older than `keep`. */
  private track(arr: Point[], ts: number, v: number, keep: number, every: number): void {
    const last = arr[arr.length - 1];
    if (!last || ts - last.ts >= every) arr.push({ ts, v });
    while (arr.length > 1 && arr[1]!.ts <= ts - keep) arr.shift();
  }

  /** Value of the series at time t: the first point at or after t (oldest available if t predates the series). */
  private at(arr: Point[], t: number): number | undefined {
    for (const p of arr) if (p.ts >= t) return p.v;
    return arr[arr.length - 1]?.v;
  }

  private realizedVolBps(): number {
    const s = this.volSamples;
    if (s.length < 3) return 0;
    const r: number[] = [];
    for (let i = 1; i < s.length; i++) r.push(Math.log(s[i]!.v / s[i - 1]!.v) * 1e4);
    const m = r.reduce((a, x) => a + x, 0) / r.length;
    return Math.sqrt(r.reduce((a, x) => a + (x - m) ** 2, 0) / (r.length - 1));
  }
}
