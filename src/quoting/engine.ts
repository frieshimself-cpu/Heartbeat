// Quoting engine: inventory bands, spread, and size per level.
//
// Inventory is measured as the fraction of our total value held in the token:
//   ratio = baseQty * mid / (baseQty * mid + quoteSol)
// deviation d = ratio - targetRatio
//
// Bands on |d|:
//   [0, inner)            NORMAL    symmetric sizes, reservation price skewed by d
//   [inner, outer)        SKEWED    side that adds exposure is shrunk linearly
//   [outer, hard)         ONE_SIDED only the side that reduces exposure is quoted
//   [hard, ∞)             STOP      no quotes; rebalancer and/or breaker take over

import type { MarketSpec, Quote, Side } from "../venue/types.ts";

export interface QuotingParams {
  targetRatio: number; // e.g. 0.5
  innerBand: number; // e.g. 0.05
  outerBand: number; // e.g. 0.15
  hardBand: number; // e.g. 0.25
  baseSpreadBps: number; // full spread at zero vol, e.g. 80
  minSpreadBps: number; // floor on full spread, e.g. 40
  volSpreadMult: number; // added full-spread bps per 1bps of 1-min realized vol
  skewBpsAtOuter: number; // reservation-price shift when |d| == outerBand
  levels: number; // levels per side
  levelStepBps: number; // distance between levels
  baseLevelNotionalSol: number; // size of level 0, in SOL notional
  levelSizeGrowth: number; // multiplier per level outward, e.g. 1.5
  maxSideInventoryFrac: number; // max fraction of available inventory committed per side
}

export const DEFAULT_QUOTING_PARAMS: QuotingParams = {
  targetRatio: 0.5,
  innerBand: 0.05,
  outerBand: 0.15,
  hardBand: 0.25,
  baseSpreadBps: 80,
  minSpreadBps: 40,
  volSpreadMult: 2,
  skewBpsAtOuter: 60,
  levels: 4,
  levelStepBps: 40,
  baseLevelNotionalSol: 0.25,
  levelSizeGrowth: 1.5,
  maxSideInventoryFrac: 0.5,
};

export type Band = "NORMAL" | "SKEWED" | "ONE_SIDED" | "STOP";

export interface InventoryState {
  baseQty: number; // tokens held in maker wallet
  quoteSol: number; // SOL available for quoting (excludes fee reserve)
}

export interface QuoteInput {
  mid: number;
  realizedVolBps1m: number; // stdev of 1-min returns, bps
  inventory: InventoryState;
  spreadMultiplier?: number; // set >1 by circuit breaker WIDEN state
}

export interface QuoteOutput {
  band: Band;
  deviation: number;
  reservationPrice: number;
  halfSpreadBps: number;
  quotes: Quote[];
}

export function inventoryRatio(inv: InventoryState, mid: number): number {
  const baseVal = inv.baseQty * mid;
  const total = baseVal + inv.quoteSol;
  return total > 0 ? baseVal / total : 0;
}

export function classifyBand(absDev: number, p: QuotingParams): Band {
  if (absDev < p.innerBand) return "NORMAL";
  if (absDev < p.outerBand) return "SKEWED";
  if (absDev < p.hardBand) return "ONE_SIDED";
  return "STOP";
}

const floorTo = (x: number, step: number) => Math.floor(x / step + 1e-9) * step;
const ceilTo = (x: number, step: number) => Math.ceil(x / step - 1e-9) * step;

export function buildQuotes(input: QuoteInput, spec: MarketSpec, p: QuotingParams = DEFAULT_QUOTING_PARAMS): QuoteOutput {
  const { mid, inventory } = input;
  if (!(mid > 0)) throw new Error("mid must be > 0");

  const d = inventoryRatio(inventory, mid) - p.targetRatio;
  const band = classifyBand(Math.abs(d), p);

  // Long token (d > 0) → shift reservation price down so asks are nearer and bids further.
  const skewBps = (-d / p.outerBand) * p.skewBpsAtOuter;
  const reservationPrice = mid * (1 + skewBps / 1e4);

  const fullSpreadBps = Math.max(p.minSpreadBps, p.baseSpreadBps + p.volSpreadMult * input.realizedVolBps1m) *
    (input.spreadMultiplier ?? 1);
  const halfSpreadBps = fullSpreadBps / 2;

  if (band === "STOP") return { band, deviation: d, reservationPrice, halfSpreadBps, quotes: [] };

  // Which sides to quote and at what size factor.
  const addsExposure: Side = d > 0 ? "bid" : "ask"; // buying more token when long adds exposure
  const sideFactor = (side: Side): number => {
    if (side !== addsExposure || band === "NORMAL") return 1;
    if (band === "ONE_SIDED") return 0;
    // SKEWED: linear from 1 at innerBand to 0 at outerBand
    return Math.max(0, 1 - (Math.abs(d) - p.innerBand) / (p.outerBand - p.innerBand));
  };

  const quotes: Quote[] = [];
  for (const side of ["bid", "ask"] as const) {
    const factor = sideFactor(side);
    if (factor <= 0) continue;

    // Budget for this side, in tokens.
    const budgetTokens =
      side === "bid"
        ? (inventory.quoteSol * p.maxSideInventoryFrac) / mid
        : inventory.baseQty * p.maxSideInventoryFrac;
    let committed = 0;

    for (let level = 0; level < p.levels; level++) {
      const offsetBps = halfSpreadBps + level * p.levelStepBps;
      const raw = side === "bid" ? reservationPrice * (1 - offsetBps / 1e4) : reservationPrice * (1 + offsetBps / 1e4);
      // Never quote through mid on either side, even with heavy skew.
      const bounded = side === "bid" ? Math.min(raw, mid * (1 - p.minSpreadBps / 2e4)) : Math.max(raw, mid * (1 + p.minSpreadBps / 2e4));
      const price = side === "bid" ? floorTo(bounded, spec.tickSize) : ceilTo(bounded, spec.tickSize);
      if (price <= 0) break;

      const notional = p.baseLevelNotionalSol * Math.pow(p.levelSizeGrowth, level) * factor;
      let size = floorTo(Math.min(notional / price, budgetTokens - committed), spec.lotSize);
      if (size < spec.minOrderSize) break;
      committed += size;
      quotes.push({ side, price, size, level });
    }
  }

  return { band, deviation: d, reservationPrice, halfSpreadBps, quotes: enforceNoCross(quotes) };
}

/** Self-trade prevention at the engine level: drop any bid >= our best ask. */
export function enforceNoCross(quotes: Quote[]): Quote[] {
  const asks = quotes.filter((q) => q.side === "ask");
  if (asks.length === 0) return quotes;
  const bestAsk = Math.min(...asks.map((q) => q.price));
  return quotes.filter((q) => q.side === "ask" || q.price < bestAsk);
}

// ── Rebalancer ──────────────────────────────────────────────────────────────
// The only taker path. Fires only past the hard band, after a cooldown, and
// only moves inventory back to the OUTER band edge (not to target), so it
// cannot be used to churn volume.

export interface RebalanceParams {
  triggerDeviation: number; // e.g. 0.25 (== hardBand)
  cooldownMs: number; // e.g. 15 min
  maxSwapNotionalSol: number; // per swap
  maxDailyNotionalSol: number; // per rolling 24h
  maxSlippageBps: number;
}

export const DEFAULT_REBALANCE_PARAMS: RebalanceParams = {
  triggerDeviation: 0.25,
  cooldownMs: 15 * 60_000,
  maxSwapNotionalSol: 2,
  maxDailyNotionalSol: 10,
  maxSlippageBps: 150,
};

export interface RebalanceDecision {
  side: Side; // side of our taker order: "ask" = sell token
  size: number; // tokens
}

export function decideRebalance(args: {
  mid: number;
  inventory: InventoryState;
  now: number;
  lastRebalanceAt: number;
  rebalancedLast24hSol: number;
  takerDisabled: boolean; // set by circuit breaker
  quoting?: QuotingParams;
  params?: RebalanceParams;
}): RebalanceDecision | null {
  const q = args.quoting ?? DEFAULT_QUOTING_PARAMS;
  const r = args.params ?? DEFAULT_REBALANCE_PARAMS;
  if (args.takerDisabled) return null;
  if (args.now - args.lastRebalanceAt < r.cooldownMs) return null;

  const { mid, inventory } = args;
  const total = inventory.baseQty * mid + inventory.quoteSol;
  const d = inventoryRatio(inventory, mid) - q.targetRatio;
  if (Math.abs(d) < r.triggerDeviation) return null;

  // Move value so that |d| lands on outerBand.
  const targetDev = Math.sign(d) * q.outerBand;
  const neededSol = Math.abs(d - targetDev) * total;
  const budget = Math.min(r.maxSwapNotionalSol, r.maxDailyNotionalSol - args.rebalancedLast24hSol);
  const sol = Math.min(neededSol, budget);
  if (sol <= 0) return null;

  return { side: d > 0 ? "ask" : "bid", size: sol / mid };
}
