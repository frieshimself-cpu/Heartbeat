// Quoting engine: inventory bands, spread, and size per level.
//
// Inventory is measured as the fraction of our total value held in the token:
//   ratio = baseQty * mid / (baseQty * mid + quoteSol)
// deviation d = ratio - targetRatio
//
// Bands on |d|:
//   [0, inner)            NORMAL    symmetric sizes, reservation price skewed by d
//   [inner, outer)        SKEWED    side that adds exposure is shrunk linearly, down to the minDepthSol floor
//   [outer, hard)         DEFENSIVE exposure-adding side keeps only minDepthSol, as one order at depthBandBps
//   [hard, ∞)             STOP      no quotes; rebalancer and/or breaker take over

import type { MarketSpec, Quote, Side } from "../venue/types.ts";

export interface QuotingParams {
  targetRatio: number; // e.g. 0.5
  innerBand: number; // e.g. 0.05
  outerBand: number; // e.g. 0.15
  hardBand: number; // e.g. 0.25
  baseSpreadBps: number; // full spread at zero vol
  minSpreadBps: number; // floor on full spread
  volSpreadMult: number; // added full-spread bps per 1bps of 1-min realized vol
  skewBpsAtOuter: number; // reservation-price shift when |d| == outerBand
  levels: number; // levels per side
  levelStepBps: number; // preferred distance between levels (compressed to fit depthBandBps)
  minLevelStepBps: number; // never compress below this
  baseLevelNotionalSol: number; // size of level 0, in SOL notional
  levelSizeGrowth: number; // multiplier per level outward, e.g. 1.5
  maxSideInventoryFrac: number; // max fraction of available inventory committed per side
  depthBandBps: number; // all levels are placed within this distance of mid when possible
  minDepthSol: number; // each quoted side carries at least this notional within depthBandBps, budget permitting
}

export const DEFAULT_QUOTING_PARAMS: QuotingParams = {
  targetRatio: 0.5,
  innerBand: 0.05,
  outerBand: 0.15,
  hardBand: 0.25,
  baseSpreadBps: 50,
  minSpreadBps: 30,
  volSpreadMult: 1,
  skewBpsAtOuter: 60,
  levels: 4,
  levelStepBps: 30,
  minLevelStepBps: 5,
  baseLevelNotionalSol: 0.4,
  levelSizeGrowth: 1.5,
  maxSideInventoryFrac: 0.6,
  depthBandBps: 190,
  minDepthSol: 2.1,
};

export type Band = "NORMAL" | "SKEWED" | "DEFENSIVE" | "STOP";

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
  if (absDev < p.hardBand) return "DEFENSIVE";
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
    if (band === "DEFENSIVE") return 0;
    // SKEWED: linear from 1 at innerBand to 0 at outerBand
    return Math.max(0, 1 - (Math.abs(d) - p.innerBand) / (p.outerBand - p.innerBand));
  };

  const quotes: Quote[] = [];
  for (const side of ["bid", "ask"] as const) {
    const factor = sideFactor(side);
    const sign = side === "bid" ? -1 : 1;
    const budgetTokens =
      side === "bid" ? (inventory.quoteSol * p.maxSideInventoryFrac) / mid : inventory.baseQty * p.maxSideInventoryFrac;

    if (factor <= 0) {
      // DEFENSIVE: keep the depth floor on the exposure-adding side, at the far edge of the depth band.
      const raw = mid * (1 + (sign * p.depthBandBps) / 1e4);
      const price = side === "bid" ? floorTo(raw, spec.tickSize) : ceilTo(raw, spec.tickSize);
      const size = floorTo(Math.min(p.minDepthSol / price, budgetTokens), spec.lotSize);
      if (price > 0 && size >= spec.minOrderSize) quotes.push({ side, price, size, level: 0 });
      continue;
    }

    // Level 0: reservation price ± half spread, never inside minSpread/2 of mid.
    const rawOff = (sign * (reservationPrice * (1 + (sign * halfSpreadBps) / 1e4) - mid) / mid) * 1e4;
    const off0 = Math.max(rawOff, p.minSpreadBps / 2);
    // Compress level spacing so the outermost level stays inside depthBandBps.
    const room = p.levels > 1 ? (p.depthBandBps - off0) / (p.levels - 1) : p.levelStepBps;
    const step = Math.max(p.minLevelStepBps, Math.min(p.levelStepBps, room));

    // Sizes: geometric ladder, shrunk by the band factor, then floored to minDepthSol.
    let notionals = Array.from({ length: p.levels }, (_, i) => p.baseLevelNotionalSol * Math.pow(p.levelSizeGrowth, i) * factor);
    const inBand = notionals.reduce((a, n, i) => (off0 + i * step <= p.depthBandBps ? a + n : a), 0);
    if (inBand > 0 && inBand < p.minDepthSol) notionals = notionals.map((n) => (n * p.minDepthSol) / inBand);

    let committed = 0;

    for (let level = 0; level < p.levels; level++) {
      const off = off0 + level * step;
      const raw = mid * (1 + (sign * off) / 1e4);
      const price = side === "bid" ? floorTo(raw, spec.tickSize) : ceilTo(raw, spec.tickSize);
      if (price <= 0) break;
      const size = floorTo(Math.min(notionals[level]! / price, budgetTokens - committed), spec.lotSize);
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
