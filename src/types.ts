// Shared types for the Heartbeat market maker.
// Every module imports its data shapes from here; behaviour lives elsewhere.

// ── Market primitives ───────────────────────────────────────────────────────

export type Side = "bid" | "ask";

export interface MarketSpec {
  id: string;
  tickSize: number; // min price increment (SOL per token)
  lotSize: number; // min size increment (tokens)
  minOrderSize: number; // tokens
}

/** A resting post-only order we want on the book. */
export interface Quote {
  side: Side;
  price: number; // SOL per token
  size: number; // tokens
  level: number; // 0 = closest to mid
  offsetBps: number; // signed distance from mid at the configured offset: negative for bids, positive for asks
}

/** One fill on a tracked market, ours or anyone's. */
export interface Fill {
  signature: string;
  fillIndex: number;
  slot: number;
  ts: number; // ms
  marketId: string;
  maker: string | null; // null when the counterparty is an AMM pool
  taker: string;
  takerSide: Side; // "bid" = taker bought base
  price: number;
  baseQty: number;
  quoteSol: number;
}

export interface TxResult {
  ok: boolean;
  signature?: string;
  error?: string;
}

// ── Venue / pool / balances ─────────────────────────────────────────────────

/** Order-book venue: passive quotes only, plus the rebalancer's taker swap. */
export interface Venue {
  spec(): MarketSpec;
  /** Replace all of our resting orders. Must be post-only with self-trade prevention. */
  replaceQuotes(quotes: Quote[]): Promise<TxResult>;
  cancelAll(): Promise<TxResult>;
  /** Taker swap used only by the rebalancer. `side` is OUR side: "ask" = sell base. */
  marketSwap(side: Side, size: number, maxSlippageBps: number): Promise<{ tx: TxResult; fill: Fill | null }>;
}

export interface PriceFeed {
  /** Current mid price and the time it was observed on-chain (ms). */
  mid(): Promise<{ mid: number; ts: number }>;
}

/** Constant-product pool state, as read from chain. */
export interface PoolReserves {
  pool: string;
  baseReserve: number; // tokens
  quoteReserve: number; // SOL
  feeBps: number; // total swap fee charged by the pool
  slot: number;
  ts: number; // ms, when observed
}

export interface Balances {
  baseQty: number; // tokens, including those locked in resting orders
  quoteSol: number; // SOL for quoting, including locked; excludes fee reserve
  feeReserveSol: number; // SOL kept for transaction fees
}

export interface InventorySource {
  balances(): Promise<Balances>;
}

// ── Wallets ─────────────────────────────────────────────────────────────────

export type Tier = "cold" | "warm" | "hot";
export type Role = "treasury" | "maker" | "fee_claimer" | "reserve";

export interface RegistryEntry {
  address: string;
  label: string; // public, human-readable
  tier: Tier;
  role: Role;
  market?: string; // market id for maker wallets
  publishedAt: string; // ISO time the address was published
  retiredAt?: string;
}

export interface EncryptedKeyFile {
  version: 1;
  address: string;
  kdf: { name: "scrypt"; N: number; r: number; p: number };
  salt: string; // hex
  iv: string; // hex, 12 bytes
  tag: string; // hex, 16 bytes
  ciphertext: string; // hex
}

export interface FundingPolicy {
  hotLowWatermarkSol: number; // top up when hot SOL falls below this
  hotTargetSol: number; // top up to this level
  hotHighWatermarkSol: number; // sweep excess above this back to warm
  maxTopUpPerTransferSol: number;
  maxTopUpPer24hSol: number; // across all hot wallets
  warmMinReserveSol: number; // warm never drops below this
}

export type FundingAction =
  | { kind: "none" }
  | { kind: "top_up"; from: string; to: string; sol: number }
  | { kind: "sweep"; from: string; to: string; sol: number };

// ── Quoting ─────────────────────────────────────────────────────────────────

/**
 * Inventory bands on |ratio - target|:
 *   NORMAL     symmetric sizes, reservation price skewed
 *   SKEWED     exposure-adding side shrunk linearly, down to the depth floor
 *   DEFENSIVE  exposure-adding side keeps only the depth floor, at the band edge
 *   STOP       no quotes; rebalancer and/or breaker take over
 */
export type Band = "NORMAL" | "SKEWED" | "DEFENSIVE" | "STOP";

export interface QuotingParams {
  targetRatio: number;
  innerBand: number;
  outerBand: number;
  hardBand: number;
  baseSpreadBps: number; // full spread at zero vol
  minSpreadBps: number; // floor on full spread
  volSpreadMult: number; // added full-spread bps per 1bps of 1-min realized vol
  skewBpsAtOuter: number; // reservation-price shift when |d| == outerBand
  levels: number; // levels per side
  levelStepBps: number; // preferred distance between levels
  minLevelStepBps: number; // never compress below this
  baseLevelNotionalSol: number; // size of level 0, SOL notional
  levelSizeGrowth: number; // multiplier per level outward
  maxSideInventoryFrac: number; // max fraction of inventory committed per side
  depthBandBps: number; // levels placed within this distance of mid when possible
  minDepthSol: number; // each quoted side carries at least this within depthBandBps, budget permitting
}

export interface InventoryState {
  baseQty: number;
  quoteSol: number;
}

export interface QuoteInput {
  mid: number;
  realizedVolBps1m: number; // stdev of 1-min returns, bps
  inventory: InventoryState;
  spreadMultiplier?: number; // >1 when the breaker is in WIDEN
}

export interface QuoteOutput {
  band: Band;
  deviation: number;
  reservationPrice: number;
  halfSpreadBps: number;
  quotes: Quote[];
}

// ── Rebalancer ──────────────────────────────────────────────────────────────

export interface RebalanceParams {
  triggerDeviation: number;
  cooldownMs: number;
  maxSwapNotionalSol: number;
  maxDailyNotionalSol: number;
  maxSlippageBps: number;
}

export interface RebalanceDecision {
  side: Side; // our taker side: "ask" = sell token
  size: number; // tokens
}

// ── Creator-fee claims ──────────────────────────────────────────────────────

export interface FeeSource {
  /** Creator fees currently claimable, in SOL. */
  accruedSol(): Promise<number>;
  /** Claim all accrued fees to `destination`. */
  claim(destination: string): Promise<{ signature: string; sol: number }>;
}

export interface ClaimParams {
  pollIntervalMs: number;
  minIntervalMs: number;
  maxIntervalMs: number;
  minClaimSol: number;
  claimThresholdSol: number;
  backoffBaseMs: number;
  backoffMaxMs: number;
}

export interface ClaimState {
  lastClaimAt: number;
  consecutiveFailures: number;
  nextAttemptAt: number;
}

export type ClaimReason = "threshold" | "max_interval" | "manual";

export type ClaimDecision =
  | { claim: false; reason: "backoff" | "below_min" | "min_interval" | "waiting" }
  | { claim: true; reason: ClaimReason };

export interface ClaimRecord {
  signature: string;
  sol: number;
  destination: string;
  reason: ClaimReason;
  ts: number;
}

/** Fees waiting in one creator's vaults (bonding curve + AMM), not yet claimed. */
export interface PendingReward {
  creator: string; // registry wallet that receives the fees and must sign the claim
  sol: number;
}

/** Where pending rewards come from and how to claim them. */
export interface RewardSource {
  pending(): Promise<PendingReward[]>;
  /** Instructions that claim one creator's pending rewards into the creator wallet. */
  claimInstructions(r: PendingReward, feePayer: string): Promise<import("@solana/web3.js").TransactionInstruction[]>;
}

/** One planned claim transaction: rewards whose instructions fit together. */
export interface ClaimBatch {
  rewards: PendingReward[];
  sol: number;
}

// ── Risk ────────────────────────────────────────────────────────────────────

export interface BreakerThresholds {
  hourlyDrawdownPausePct: number;
  hourlyDrawdownPauseMs: number;
  dailyDrawdownHaltPct: number;
  priceMoveWindowMs: number;
  priceMoveWidenPct: number;
  priceMovePausePct: number;
  priceMovePauseMs: number;
  widenMultiplier: number;
  staleFeedMs: number;
  inventoryHaltDeviation: number;
  hotFeeReserveMinSol: number;
  txFailureWindow: number;
  txFailurePausePct: number;
  txFailurePauseMs: number;
  selfTradeHalt: boolean;
  protocolTakerShareMaxPct: number;
}

export interface RiskSnapshot {
  now: number;
  lastPriceUpdateAt: number;
  mid: number;
  midWindowStart: number;
  valueSol: number;
  valueSol1hAgo: number;
  valueSol24hAgo: number;
  inventoryDeviation: number;
  hotFeeReserveSol: number;
  recentTxOk: boolean[];
  selfTradeDetected: boolean;
  volume24h: { protocolInitiatedSol: number; totalSol: number };
}

export type BreakerMode = "RUNNING" | "WIDEN" | "PAUSED" | "HALTED";

export interface BreakerTrip {
  rule: string;
  mode: BreakerMode;
  value: number;
  threshold: number;
  until?: number;
}

export interface BreakerState {
  mode: BreakerMode;
  pausedUntil: number;
  spreadMultiplier: number;
  takerDisabled: boolean;
  trips: BreakerTrip[];
}

// ── Disclosure / dashboard ──────────────────────────────────────────────────

export type Classification = "organic" | "mm_provided" | "protocol_initiated" | "self_trade";

export interface Volume24h {
  totalSol: number;
  protocolInitiatedSol: number; // includes self_trade
  selfTradeCount: number;
}

export interface InventorySnapshot {
  ts: number;
  wallet: string;
  marketId: string;
  baseQty: number;
  quoteSol: number;
  mid: number;
  deviation: number;
  band: Band;
}

export interface TransferRecord {
  signature: string;
  ts: number;
  from: string;
  to: string;
  sol: number;
  kind: "top_up" | "sweep" | "manual_cold";
}

export interface Store {
  insertFills(fills: Fill[]): Promise<void>; // idempotent on (signature, fillIndex)
  volume24h(marketId: string, now: number): Promise<Volume24h>;
  recordBreakerTrips(marketId: string, ts: number, trips: BreakerTrip[]): Promise<void>;
  recordSnapshot(s: InventorySnapshot): Promise<void>;
}

/** One row per runner tick; the quote log the targets are audited against. */
export interface QuoteLogEntry {
  ts: number;
  mode: BreakerMode;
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
  tripTs: number | null;
  txOk: boolean | null;
}

export interface TargetReport {
  I1_selfTradeCount: number;
  I2_protocolInitiatedPct: number;
  Q1_bothSidesPct: number;
  Q2_medianL0SpreadBps: number | null;
  Q3_depthOkPct: number | null;
  Q4_inBandPct: number;
  L1_requoteP95Ms: number | null;
  L2_cancelMaxMs: number | null;
  L3_txSuccessPct: number | null;
  /** true = met, false = missed, null = not measurable from this data. */
  pass: Record<string, boolean | null>;
}

/** Public dashboard payload served from the read-only API. */
export interface DashboardSummary {
  generatedAt: string;
  registry: RegistryEntry[];
  volumeDaily: {
    marketId: string;
    day: string;
    totalSol: number;
    organicSol: number;
    mmProvidedSol: number;
    protocolInitiatedSol: number;
    selfTradeSol: number;
    selfTradeCount: number;
    protocolInitiatedPct: number | null;
  }[];
  volume24h: (Volume24h & { marketId: string })[];
  claims: { signature: string; claimedAt: string; sol: number; destination: string; reason: ClaimReason }[];
  transfers: { signature: string; sentAt: string; from: string; to: string; sol: number; kind: TransferRecord["kind"] }[];
  breakerEvents: { at: string; marketId: string | null; rule: string; mode: BreakerMode; value: number; threshold: number }[];
  latestInventory: { wallet: string; marketId: string | null; takenAt: string; baseQty: number; quoteSol: number; valueSol: number; deviation: number | null; band: Band | null }[];
}
