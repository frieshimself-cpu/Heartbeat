// Contract values. Shapes are in types.ts; this file holds the numbers.
//
// The PumpSwap fee schedule is NOT hard-coded: lpFeeBps, protocolFeeBps and
// creatorFeeBps are separate fields, read from chain (pump fee program
// FeeConfig, by market-cap tier) by pool.ts at start-up and on every refresh.
// The process refuses to start with an unloaded schedule.

import type {
  BreakerThresholds, ClaimParams, Contract, ExposureCaps, FundingPolicy, PriorityFeePolicy,
  QuotingParams, RebalanceParams,
} from "./types.ts";

// ── Fee schedule (loaded, never guessed) ────────────────────────────────────

export interface FeeSchedule {
  lpFeeBps: number; // paid to LPs, per swap
  protocolFeeBps: number; // paid to the protocol, per swap
  creatorFeeBps: number; // paid to the coin creator, per swap
  tierMarketCapLamports: string; // threshold of the tier these values came from
  source: "chain";
  loadedAt: number; // ms
}

export function totalSwapFeeBps(f: FeeSchedule): number {
  return f.lpFeeBps + f.protocolFeeBps + f.creatorFeeBps;
}

export function assertFeeScheduleLoaded(f: FeeSchedule | null, now: number, maxAgeMs = 10 * 60_000): FeeSchedule {
  if (!f) throw new Error("fee schedule not loaded from chain");
  if (now - f.loadedAt > maxAgeMs) throw new Error("fee schedule is stale; reload from chain");
  for (const k of ["lpFeeBps", "protocolFeeBps", "creatorFeeBps"] as const) {
    if (!Number.isFinite(f[k]) || f[k] < 0 || f[k] > 10_000) throw new Error(`fee schedule ${k} out of range: ${f[k]}`);
  }
  return f;
}

// ── Contract defaults ───────────────────────────────────────────────────────

export const QUOTING: QuotingParams = {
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

export const REBALANCE: RebalanceParams = {
  triggerDeviation: 0.25,
  cooldownMs: 15 * 60_000,
  maxSwapNotionalSol: 2,
  maxDailyNotionalSol: 10,
  maxSlippageBps: 150,
};

export const EXPOSURE: ExposureCaps = {
  maxTokenValueSol: 20,
  maxLpValueSol: 20,
  maxLpShareOfPool: 0.25,
  maxRestingNotionalPerSideSol: 6,
  maxOrderNotionalSol: 2,
};

export const PRIORITY_FEE: PriorityFeePolicy = {
  ceilingMicroLamportsPerCu: 250_000, // = 50,000 lamports at the CU limit below
  floorMicroLamportsPerCu: 1_000,
  percentile: 75,
  computeUnitLimit: 200_000,
  maxPriorityFeePerTxSol: 0.00005, // 50,000 lamports
};

export const CLAIMS: ClaimParams = {
  pollIntervalMs: 30_000,
  minIntervalMs: 5 * 60_000,
  maxIntervalMs: 60 * 60_000,
  minClaimSol: 0.01,
  claimThresholdSol: 0.5,
  maxInstructionsPerTx: 8,
  backoffBaseMs: 10_000,
  backoffMaxMs: 15 * 60_000,
};

export const FUNDING: FundingPolicy = {
  hotLowWatermarkSol: 2,
  hotTargetSol: 5,
  hotHighWatermarkSol: 10,
  maxTopUpPerTransferSol: 3,
  maxTopUpPer24hSol: 15,
  warmMinReserveSol: 1,
};

export const BREAKERS: BreakerThresholds = {
  hourlyDrawdownPausePct: 2,
  hourlyDrawdownPauseMs: 30 * 60_000,
  dailyDrawdownHaltPct: 5,
  priceMoveWindowMs: 60_000,
  priceMoveWidenPct: 8,
  priceMovePausePct: 15,
  priceMovePauseMs: 10 * 60_000,
  widenMultiplier: 2.5,
  staleFeedMs: 10_000,
  inventoryHaltDeviation: 0.3,
  hotFeeReserveMinSol: 0.05,
  txFailureWindow: 20,
  txFailurePausePct: 30,
  txFailurePauseMs: 5 * 60_000,
  selfTradeHalt: true,
  protocolTakerShareMaxPct: 10,
};

export const CONTRACT: Contract = {
  version: 1,
  quoting: QUOTING,
  rebalance: REBALANCE,
  lp: null,
  exposure: EXPOSURE,
  priorityFee: PRIORITY_FEE,
  claims: CLAIMS,
  funding: FUNDING,
  breakers: BREAKERS,
};

// ── Validation ──────────────────────────────────────────────────────────────

/** Throws on any internally inconsistent contract. Run at start-up. */
export function validateContract(c: Contract): Contract {
  const q = c.quoting;
  const fail = (m: string): never => { throw new Error(`contract v${c.version}: ${m}`); };

  if (!(q.innerBand < q.outerBand && q.outerBand < q.hardBand)) fail("bands must increase: inner < outer < hard");
  if (q.minSpreadBps <= 0) fail("minSpreadBps must be > 0 (quotes must stay off mid)");
  if (q.depthBandBps <= q.minSpreadBps / 2) fail("depthBandBps must exceed half the min spread");
  if (q.maxSideInventoryFrac <= 0 || q.maxSideInventoryFrac > 1) fail("maxSideInventoryFrac must be in (0, 1]");

  if (c.rebalance.triggerDeviation < q.hardBand) fail("rebalancer must not fire inside the hard band");
  if (c.rebalance.maxSwapNotionalSol > c.rebalance.maxDailyNotionalSol) fail("per-swap cap exceeds daily cap");

  if (c.breakers.inventoryHaltDeviation <= c.rebalance.triggerDeviation) fail("halt deviation must exceed rebalance trigger");
  if (!c.breakers.selfTradeHalt) fail("selfTradeHalt is required");
  if (c.breakers.protocolTakerShareMaxPct > 10) fail("protocol-initiated share cap must be <= 10% (target I2)");

  const pf = c.priorityFee;
  if (pf.floorMicroLamportsPerCu > pf.ceilingMicroLamportsPerCu) fail("priority fee floor above ceiling");
  if ((pf.ceilingMicroLamportsPerCu * pf.computeUnitLimit) / 1e15 > pf.maxPriorityFeePerTxSol + 1e-12)
    fail("per-CU ceiling × CU limit exceeds the per-transaction ceiling");

  if (c.exposure.maxOrderNotionalSol > c.exposure.maxRestingNotionalPerSideSol) fail("single-order cap exceeds per-side cap");
  if (c.exposure.maxLpShareOfPool <= 0 || c.exposure.maxLpShareOfPool > 1) fail("maxLpShareOfPool must be in (0, 1]");
  if (c.lp && c.lp.targetValueSol > c.exposure.maxLpValueSol) fail("LP target exceeds LP value cap");

  if (c.claims.minClaimSol > c.claims.claimThresholdSol) fail("dust floor above claim threshold");
  if (c.claims.minIntervalMs > c.claims.maxIntervalMs) fail("claim min interval above max interval");

  if (c.funding.hotLowWatermarkSol >= c.funding.hotTargetSol || c.funding.hotTargetSol >= c.funding.hotHighWatermarkSol)
    fail("funding watermarks must increase: low < target < high");
  return c;
}
