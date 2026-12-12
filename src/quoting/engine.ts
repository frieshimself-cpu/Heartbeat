// Transitional module: quoting now lives in src/quote.ts. This file keeps the
// default parameters and the rebalancer until config.ts and inventory.ts land.

import type { InventoryState, MarketSpec, QuoteInput, QuoteOutput, QuotingParams, RebalanceDecision, RebalanceParams } from "../types.ts";
import { buildQuotes as build, inventoryRatio } from "../quote.ts";

export { classifyBand, enforceNoCross, inventoryRatio } from "../quote.ts";
export type { Band, InventoryState, QuoteInput, QuoteOutput, QuotingParams, RebalanceDecision, RebalanceParams } from "../types.ts";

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

export function buildQuotes(input: QuoteInput, spec: MarketSpec, p: QuotingParams = DEFAULT_QUOTING_PARAMS): QuoteOutput {
  return build(input, spec, p);
}

// ── Rebalancer ──────────────────────────────────────────────────────────────
// The only taker path. Fires only past the hard band, after a cooldown, and
// only moves inventory back to the OUTER band edge (not to target), so it
// cannot be used to churn volume.

export const DEFAULT_REBALANCE_PARAMS: RebalanceParams = {
  triggerDeviation: 0.25,
  cooldownMs: 15 * 60_000,
  maxSwapNotionalSol: 2,
  maxDailyNotionalSol: 10,
  maxSlippageBps: 150,
};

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
