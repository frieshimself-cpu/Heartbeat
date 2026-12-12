// Quoting engine: inventory bands, spread, and size per level.
//
// Inventory is measured as the fraction of our total value held in the token:
//   ratio = baseQty * mid / (baseQty * mid + quoteSol)
//   deviation d = ratio - targetRatio
//
// Bands on |d|:
//   [0, inner)      NORMAL     symmetric sizes, reservation price skewed by d
//   [inner, outer)  SKEWED     exposure-adding side shrunk linearly, down to the minDepthSol floor
//   [outer, hard)   DEFENSIVE  exposure-adding side keeps only minDepthSol, as one order at depthBandBps
//   [hard, ∞)       STOP       no quotes; rebalancer and/or breaker take over
//
// Every quote is a passive (post-only) resting order. Bids never reach our own
// best ask, and neither side is ever placed through mid. Each quote carries its
// signed offset from mid (negative = bid, positive = ask) as configured, before
// tick rounding; signing transactions is the venue adapter's job, not this module's.

import type {
  Band, InventoryState, MarketSpec, Quote, QuoteInput, QuoteOutput, QuotingParams, Side,
} from "./types.ts";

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

export function fullSpreadBps(realizedVolBps1m: number, p: QuotingParams, multiplier = 1): number {
  return Math.max(p.minSpreadBps, p.baseSpreadBps + p.volSpreadMult * realizedVolBps1m) * multiplier;
}

const floorTo = (x: number, step: number) => Math.floor(x / step + 1e-9) * step;
const ceilTo = (x: number, step: number) => Math.ceil(x / step - 1e-9) * step;

/** Round away from mid so rounding can never tighten a quote. */
function roundPrice(side: Side, raw: number, tick: number): number {
  return side === "bid" ? floorTo(raw, tick) : ceilTo(raw, tick);
}

export function buildQuotes(input: QuoteInput, spec: MarketSpec, p: QuotingParams): QuoteOutput {
  const { mid, inventory } = input;
  if (!(mid > 0)) throw new Error("mid must be > 0");
  if (inventory.baseQty < 0 || inventory.quoteSol < 0) throw new Error("negative inventory");

  const d = inventoryRatio(inventory, mid) - p.targetRatio;
  const band = classifyBand(Math.abs(d), p);

  // Long token (d > 0) → reservation price below mid: asks nearer, bids further.
  const skewBps = (-d / p.outerBand) * p.skewBpsAtOuter;
  const reservationPrice = mid * (1 + skewBps / 1e4);
  const halfSpreadBps = fullSpreadBps(input.realizedVolBps1m, p, input.spreadMultiplier ?? 1) / 2;

  if (band === "STOP") return { band, deviation: d, reservationPrice, halfSpreadBps, quotes: [] };

  // Buying more token when long (or selling more when short) adds exposure.
  const addsExposure: Side = d > 0 ? "bid" : "ask";
  const sideFactor = (side: Side): number => {
    if (side !== addsExposure || band === "NORMAL") return 1;
    if (band === "DEFENSIVE") return 0;
    // SKEWED: linear from 1 at innerBand to 0 at outerBand.
    return Math.max(0, 1 - (Math.abs(d) - p.innerBand) / (p.outerBand - p.innerBand));
  };

  const quotes: Quote[] = [];
  for (const side of ["bid", "ask"] as const) {
    const factor = sideFactor(side);
    const sign = side === "bid" ? -1 : 1;
    const budgetTokens =
      side === "bid" ? (inventory.quoteSol * p.maxSideInventoryFrac) / mid : inventory.baseQty * p.maxSideInventoryFrac;

    if (factor <= 0) {
      // DEFENSIVE: depth floor only, at the far edge of the depth band.
      const price = roundPrice(side, mid * (1 + (sign * p.depthBandBps) / 1e4), spec.tickSize);
      const size = floorTo(Math.min(p.minDepthSol / price, budgetTokens), spec.lotSize);
      if (price > 0 && size >= spec.minOrderSize) quotes.push({ side, price, size, level: 0, offsetBps: sign * p.depthBandBps, postOnly: true });
      continue;
    }

    // Level 0: reservation price ± half spread, never inside minSpread/2 of mid.
    const rawOff = ((sign * (reservationPrice * (1 + (sign * halfSpreadBps) / 1e4) - mid)) / mid) * 1e4;
    const off0 = Math.max(rawOff, p.minSpreadBps / 2);

    // Compress level spacing so the outermost level stays inside depthBandBps.
    const room = p.levels > 1 ? (p.depthBandBps - off0) / (p.levels - 1) : p.levelStepBps;
    const step = Math.max(p.minLevelStepBps, Math.min(p.levelStepBps, room));

    // Sizes: geometric ladder, shrunk by the band factor, then floored to minDepthSol within the band.
    let notionals = Array.from({ length: p.levels }, (_, i) => p.baseLevelNotionalSol * Math.pow(p.levelSizeGrowth, i) * factor);
    const inBand = notionals.reduce((a, n, i) => (off0 + i * step <= p.depthBandBps ? a + n : a), 0);
    if (inBand > 0 && inBand < p.minDepthSol) notionals = notionals.map((n) => (n * p.minDepthSol) / inBand);

    let committed = 0;
    for (let level = 0; level < p.levels; level++) {
      const offsetBps = sign * (off0 + level * step);
      const price = roundPrice(side, mid * (1 + offsetBps / 1e4), spec.tickSize);
      if (price <= 0) break;
      const size = floorTo(Math.min(notionals[level]! / price, budgetTokens - committed), spec.lotSize);
      if (size < spec.minOrderSize) break;
      committed += size;
      quotes.push({ side, price, size, level, offsetBps, postOnly: true });
    }
  }

  return { band, deviation: d, reservationPrice, halfSpreadBps, quotes: enforceNoCross(quotes) };
}

/** Self-trade prevention at the engine level: drop any bid at or above our best ask. */
export function enforceNoCross(quotes: Quote[]): Quote[] {
  const asks = quotes.filter((q) => q.side === "ask");
  if (asks.length === 0) return quotes;
  const bestAsk = Math.min(...asks.map((q) => q.price));
  return quotes.filter((q) => q.side === "ask" || q.price < bestAsk);
}

/** SOL notional resting within `bps` of mid, per side. */
export function depthWithin(quotes: Quote[], mid: number, bps: number): { bid: number; ask: number } {
  const lo = mid * (1 - bps / 1e4);
  const hi = mid * (1 + bps / 1e4);
  let bid = 0;
  let ask = 0;
  for (const q of quotes) {
    if (q.side === "bid" && q.price >= lo) bid += q.price * q.size;
    if (q.side === "ask" && q.price <= hi) ask += q.price * q.size;
  }
  return { bid, ask };
}
