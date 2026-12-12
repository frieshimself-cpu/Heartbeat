// Shared types for the Heartbeat market maker. This file is the frozen
// contract: every module imports its data shapes from here.
//
// Contract:
//   1. LP ownership       protocol-owned liquidity in the PumpSwap pool; deposit/withdraw only, never swaps
//   2. Maker-side quoting post-only resting orders; the bounded rebalancer is the only taker path
//   3. Exposure caps      hard limits on token value held, LP value, and resting order notional
//   4. Priority fee cap   every transaction's priority fee is clamped to a ceiling
//   5. Batched claims     creator fees claimed in batches, skipped below the claim threshold
//   6. Dashboard fields   everything above is published (DashboardSummary)

// ── Market primitives ───────────────────────────────────────────────────────

export type Side = "bid" | "ask";

export interface MarketSpec {
  id: string;
  tickSize: number; // min price increment (SOL per token)
  lotSize: number; // min size increment (tokens)
  minOrderSize: number; // tokens
}

/** A maker-side resting order. Post-only: it can never take liquidity. */
export interface Quote {
  side: Side;
  price: number; // SOL per token
  size: number; // tokens
  level: number; // 0 = closest to mid
  offsetBps: number; // signed distance from mid: negative for bids, positive for asks
  postOnly: true;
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
  priorityFeeSol?: number; // priority fee actually paid
}

// ── Venue / price / balances ────────────────────────────────────────────────

/** Order-book venue: maker-side quotes only, plus the rebalancer's taker swap. */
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

export interface Balances {
  baseQty: number; // tokens, including those locked in resting orders (excludes LP)
  quoteSol: number; // SOL for quoting, including locked; excludes fee reserve and LP
  feeReserveSol: number; // SOL kept for transaction fees
}

export interface InventorySource {
  balances(): Promise<Balances>;
}

// ── Pool and LP ownership ───────────────────────────────────────────────────

/** Constant-product pool state, as read from chain. */
export interface PoolReserves {
  pool: string;
  baseMint: string;
  quoteMint: string;
  lpMint: string;
  baseReserve: number; // tokens
  quoteReserve: number; // SOL
  lpSupply: number; // LP tokens outstanding
  feeBps: number; // total swap fee charged by the pool
  slot: number;
  ts: number; // ms, when observed
}

/** Our LP position in one pool, valued from current reserves. */
export interface LpPosition {
  pool: string;
  owner: string; // registry wallet holding the LP tokens
  lpTokens: number;
  shareOfPool: number; // lpTokens / lpSupply, 0..1
  baseQty: number; // underlying tokens
  quoteSol: number; // underlying SOL
  valueSol: number; // quoteSol + baseQty * mid
  ts: number;
}

export interface LpParams {
  pool: string;
  owner: string; // registry wallet (hot tier, role "lp_owner")
  targetValueSol: number; // desired LP value
  rebalanceToleranceFrac: number; // act only when |value - target| / target exceeds this
  maxDepositPerTxSol: number; // SOL side of one deposit
  maxWithdrawPerTxSol: number;
  maxSlippageBps: number; // on the LP-token amount
  cooldownMs: number;
}

/** Deposit/withdraw only. LP management never swaps. */
export type LpAction =
  | { kind: "none"; reason: string }
  | { kind: "deposit"; pool: string; quoteSol: number; maxBaseQty: number; minLpTokens: number }
  | { kind: "withdraw"; pool: string; lpTokens: number; minBaseQty: number; minQuoteSol: number };

// ── Exposure caps ───────────────────────────────────────────────────────────

export interface ExposureCaps {
  maxTokenValueSol: number; // token held across maker wallets + LP underlying, at mid
  maxLpValueSol: number; // total LP position value
  maxLpShareOfPool: number; // 0..1
  maxRestingNotionalPerSideSol: number; // sum of resting quotes per side
  maxOrderNotionalSol: number; // any single quote
}

export interface ExposureState {
  tokenValueSol: number;
  lpValueSol: number;
  lpShareOfPool: number;
  restingBidSol: number;
  restingAskSol: number;
}

export interface ExposureBreach {
  cap: keyof ExposureCaps;
  value: number;
  limit: number;
}

// ── Priority fees ───────────────────────────────────────────────────────────

export interface PriorityFeePolicy {
  ceilingMicroLamportsPerCu: number; // hard ceiling; never exceeded
  floorMicroLamportsPerCu: number;
  percentile: number; // of recent prioritization fees, 0..100
  computeUnitLimit: number; // CU limit set on every transaction
  maxPriorityFeePerTxSol: number; // ceiling expressed per transaction
}

export interface PriorityFeeQuote {
  microLamportsPerCu: number; // after clamping
  computeUnitLimit: number;
  feeSol: number; // microLamportsPerCu * computeUnitLimit / 1e15
  clamped: boolean; // true if the market rate was above the ceiling
}

// ── Wallets ─────────────────────────────────────────────────────────────────

export type Tier = "cold" | "warm" | "hot";
export type Role = "treasury" | "maker" | "fee_claimer" | "lp_owner" | "reserve";

export interface RegistryEntry {
  address: string;
  label: string; // public, human-readable
  tier: Tier;
  role: Role;
  market?: string; // market id for maker wallets, pool for lp_owner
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
  hotLowWatermarkSol: number;
  hotTargetSol: number;
  hotHighWatermarkSol: number;
  maxTopUpPerTransferSol: number;
  maxTopUpPer24hSol: number;
  warmMinReserveSol: number;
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
  baseSpreadBps: number;
  minSpreadBps: number;
  volSpreadMult: number;
  skewBpsAtOuter: number;
  levels: number;
  levelStepBps: number;
  minLevelStepBps: number;
  baseLevelNotionalSol: number;
  levelSizeGrowth: number;
  maxSideInventoryFrac: number;
  depthBandBps: number;
  minDepthSol: number;
}

export interface InventoryState {
  baseQty: number;
  quoteSol: number;
}

export interface QuoteInput {
  mid: number;
  realizedVolBps1m: number;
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

// ── Batched claims ──────────────────────────────────────────────────────────

export interface ClaimParams {
  pollIntervalMs: number;
  minIntervalMs: number;
  maxIntervalMs: number;
  minClaimSol: number; // per-reward dust floor
  claimThresholdSol: number; // batch total that triggers an immediate claim
  maxInstructionsPerTx: number;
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
  priorityFeeSol?: number;
}

/** Fees waiting in one creator's vaults (bonding curve + AMM), not yet claimed. */
export interface PendingReward {
  creator: string; // registry wallet that receives the fees and signs the claim
  sol: number;
}

export interface RewardSource {
  pending(): Promise<PendingReward[]>;
  /** Instructions that claim one creator's pending rewards into the creator wallet. */
  claimInstructions(r: PendingReward, feePayer: string): Promise<import("@solana/web3.js").TransactionInstruction[]>;
}

/** One planned claim transaction. */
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
  exposureBreaches?: ExposureBreach[];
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

// ── The frozen contract, as one value ───────────────────────────────────────

export interface Contract {
  version: number;
  quoting: QuotingParams;
  rebalance: RebalanceParams;
  lp: LpParams | null; // null until a pool position is configured
  exposure: ExposureCaps;
  priorityFee: PriorityFeePolicy;
  claims: ClaimParams;
  funding: FundingPolicy;
  breakers: BreakerThresholds;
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

export interface LpEventRecord {
  signature: string;
  ts: number;
  pool: string;
  owner: string;
  kind: "deposit" | "withdraw";
  lpTokens: number;
  baseQty: number;
  quoteSol: number;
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

/** Public dashboard payload. Every contract item has a field here. */
export interface DashboardSummary {
  generatedAt: string;
  contract: { version: number; effectiveAt: string; params: Contract };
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
  lpPositions: LpPosition[];
  lpEvents: { signature: string; at: string; pool: string; owner: string; kind: LpEventRecord["kind"]; lpTokens: number; baseQty: number; quoteSol: number }[];
  exposure: { state: ExposureState; caps: ExposureCaps; breaches: ExposureBreach[] };
  priorityFees24h: { txCount: number; totalSol: number; maxMicroLamportsPerCu: number; ceilingMicroLamportsPerCu: number; clampedCount: number };
  claims: { signature: string; claimedAt: string; sol: number; destination: string; reason: ClaimReason }[];
  transfers: { signature: string; sentAt: string; from: string; to: string; sol: number; kind: TransferRecord["kind"] }[];
  breakerEvents: { at: string; marketId: string | null; rule: string; mode: BreakerMode; value: number; threshold: number }[];
  latestInventory: { wallet: string; marketId: string | null; takenAt: string; baseQty: number; quoteSol: number; valueSol: number; deviation: number | null; band: Band | null }[];
}
