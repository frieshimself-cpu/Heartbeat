// PumpSwap pool: reserves, mid price, the on-chain fee schedule, protocol-owned
// LP (deposit/withdraw only), and priority fees clamped to the contract ceiling.
//
// This module never swaps. The only swap path in the system is the bounded
// rebalancer, behind Venue.marketSwap.

import { createRequire } from "node:module";
import { ComputeBudgetProgram, Connection, PublicKey, type TransactionInstruction } from "@solana/web3.js";
import type { FeeSchedule } from "./config.ts";
import type {
  ExposureCaps, LpAction, LpParams, LpPosition, PoolReserves, PriceFeed, PriorityFeePolicy, PriorityFeeQuote,
} from "./types.ts";

type SwapSdk = typeof import("@pump-fun/pump-sdk/swap");
type Online = InstanceType<SwapSdk["OnlinePumpAmmSdk"]>;
type Offline = InstanceType<SwapSdk["PumpAmmSdk"]>;
type LiquidityState = Awaited<ReturnType<Online["liquiditySolanaState"]>>;

// Loaded through CommonJS: the SDK's ESM build has a dependency whose named
// imports fail under Node's ESM loader.
function loadSdk(): SwapSdk {
  return createRequire(import.meta.url)("@pump-fun/pump-sdk/swap") as SwapSdk;
}

const LAMPORTS_PER_SOL = 1e9;
const BN = createRequire(import.meta.url)("bn.js") as typeof import("bn.js");

// ── Pure math ───────────────────────────────────────────────────────────────

export function midFromReserves(r: PoolReserves): number {
  if (r.baseReserve <= 0) throw new Error("empty pool");
  return r.quoteReserve / r.baseReserve;
}

export function lpPositionFrom(r: PoolReserves, owner: string, lpTokens: number, ts: number): LpPosition {
  const share = r.lpSupply > 0 ? lpTokens / r.lpSupply : 0;
  const baseQty = r.baseReserve * share;
  const quoteSol = r.quoteReserve * share;
  return { pool: r.pool, owner, lpTokens, shareOfPool: share, baseQty, quoteSol, valueSol: quoteSol + baseQty * midFromReserves(r), ts };
}

/**
 * Decide the next LP move toward `targetValueSol`, inside every cap.
 * Deposit/withdraw only; amounts are bounded per transaction, by the LP value
 * cap, and by the max share of the pool. Slippage bounds are set on the
 * amounts the pool returns or takes.
 */
export function decideLp(args: {
  reserves: PoolReserves;
  position: LpPosition;
  params: LpParams;
  caps: ExposureCaps;
  walletQuoteSol: number; // SOL the LP owner can deposit
  walletBaseQty: number; // tokens the LP owner can deposit
  now: number;
  lastActionAt: number;
  disabled: boolean; // circuit breaker
}): LpAction {
  const { reserves: r, position: pos, params: p, caps } = args;
  if (args.disabled) return { kind: "none", reason: "breaker" };
  if (args.now - args.lastActionAt < p.cooldownMs) return { kind: "none", reason: "cooldown" };
  if (r.pool !== p.pool || pos.pool !== p.pool) throw new Error("LP params and pool state disagree");

  const mid = midFromReserves(r);
  const target = Math.min(p.targetValueSol, caps.maxLpValueSol);
  const gap = target - pos.valueSol;
  if (Math.abs(gap) <= p.rebalanceToleranceFrac * target) return { kind: "none", reason: "within_tolerance" };
  const slip = p.maxSlippageBps / 1e4;

  if (gap > 0) {
    // Deposit: a deposit is half SOL, half token by value at the pool ratio.
    const shareRoom = Math.max(0, caps.maxLpShareOfPool - pos.shareOfPool);
    // New share s satisfies (lp + d) / (supply + d) <= maxShare; express room in SOL of the quote leg.
    const shareRoomQuoteSol = shareRoom >= 1 ? Infinity : (shareRoom * r.quoteReserve) / (1 - caps.maxLpShareOfPool);
    const quoteSol = Math.min(gap / 2, p.maxDepositPerTxSol, args.walletQuoteSol, args.walletBaseQty * mid, shareRoomQuoteSol);
    if (quoteSol <= 0) return { kind: "none", reason: "no_room" };
    const baseQty = (quoteSol / r.quoteReserve) * r.baseReserve;
    const lpOut = (quoteSol / r.quoteReserve) * r.lpSupply;
    return { kind: "deposit", pool: p.pool, quoteSol, maxBaseQty: baseQty * (1 + slip), minLpTokens: lpOut * (1 - slip) };
  }

  const withdrawSol = Math.min(-gap, p.maxWithdrawPerTxSol * 2, pos.valueSol);
  const lpTokens = Math.min(pos.lpTokens, (withdrawSol / pos.valueSol) * pos.lpTokens);
  if (lpTokens <= 0) return { kind: "none", reason: "nothing_to_withdraw" };
  const frac = lpTokens / r.lpSupply;
  return {
    kind: "withdraw", pool: p.pool, lpTokens,
    minBaseQty: r.baseReserve * frac * (1 - slip),
    minQuoteSol: r.quoteReserve * frac * (1 - slip),
  };
}

// ── Priority fees ───────────────────────────────────────────────────────────

/** Percentile of recent per-CU prices, clamped to [floor, ceiling] and to the per-tx maximum. */
export function priorityFeeFromSamples(samples: number[], p: PriorityFeePolicy): PriorityFeeQuote {
  const sorted = samples.filter((x) => Number.isFinite(x) && x >= 0).sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p.percentile / 100) * sorted.length) - 1));
  const market = sorted.length ? sorted[idx]! : p.floorMicroLamportsPerCu;
  const perTxCeiling = Math.floor((p.maxPriorityFeePerTxSol * 1e15) / p.computeUnitLimit);
  const ceiling = Math.min(p.ceilingMicroLamportsPerCu, perTxCeiling);
  const micro = Math.max(p.floorMicroLamportsPerCu, Math.min(market, ceiling));
  return {
    microLamportsPerCu: micro,
    computeUnitLimit: p.computeUnitLimit,
    feeSol: (micro * p.computeUnitLimit) / 1e15,
    clamped: market > ceiling,
  };
}

export async function estimatePriorityFee(conn: Connection, p: PriorityFeePolicy, writableAccounts: PublicKey[]): Promise<PriorityFeeQuote> {
  const recent = await conn.getRecentPrioritizationFees({ lockedWritableAccounts: writableAccounts });
  return priorityFeeFromSamples(recent.map((r) => r.prioritizationFee), p);
}

export function computeBudgetInstructions(q: PriorityFeeQuote): TransactionInstruction[] {
  return [
    ComputeBudgetProgram.setComputeUnitLimit({ units: q.computeUnitLimit }),
    ComputeBudgetProgram.setComputeUnitPrice({ microLamports: q.microLamportsPerCu }),
  ];
}

// ── Chain reader ────────────────────────────────────────────────────────────

export class PumpPool implements PriceFeed {
  private sdk: SwapSdk;
  private online: Online;
  private offline: Offline;
  private last: PoolReserves | null = null;
  private fees: FeeSchedule | null = null;

  constructor(private conn: Connection, readonly poolKey: PublicKey, private now: () => number = Date.now) {
    this.sdk = loadSdk();
    this.online = new this.sdk.OnlinePumpAmmSdk(conn);
    this.offline = new this.sdk.PumpAmmSdk();
  }

  /**
   * Reserves as the pool prices them: base = base vault balance; quote =
   * quote vault balance + virtualQuoteReserves (v2 trades leave unswept fees
   * in the vault and subtract them from virtualQuoteReserves).
   */
  async refresh(): Promise<PoolReserves> {
    const pool = await this.online.fetchPool(this.poolKey);
    const [baseBal, quoteBal, slot] = await Promise.all([
      this.conn.getTokenAccountBalance(pool.poolBaseTokenAccount, "confirmed"),
      this.conn.getTokenAccountBalance(pool.poolQuoteTokenAccount, "confirmed"),
      this.conn.getSlot("confirmed"),
    ]);
    const base = Number(baseBal.value.uiAmountString);
    const quoteVault = Number(quoteBal.value.amount);
    const virt = Number(pool.virtualQuoteReserves.toString());
    const [globalConfig, feeConfig, supply, lpSupply] = await Promise.all([
      this.online.fetchGlobalConfigAccount(),
      this.online.fetchFeeConfigAccount(),
      this.conn.getTokenSupply(pool.baseMint, "confirmed"),
      this.conn.getTokenSupply(pool.lpMint, "confirmed"),
    ]);
    const fees = this.sdk.computeFeesBps({
      globalConfig, feeConfig, creator: pool.creator,
      baseMintSupply: new BN(supply.value.amount),
      baseMint: pool.baseMint,
      baseReserve: new BN(baseBal.value.amount),
      quoteReserve: new BN(quoteBal.value.amount),
      quoteMint: pool.quoteMint, isMayhemMode: pool.isMayhemMode, creatorFeeBps: pool.creatorFeeBps,
    });
    const ts = this.now();
    this.fees = {
      lpFeeBps: Number(fees.lpFeeBps.toString()),
      protocolFeeBps: Number(fees.protocolFeeBps.toString()),
      creatorFeeBps: Number(fees.creatorFeeBps.toString()),
      tierMarketCapLamports: "computed",
      source: "chain",
      loadedAt: ts,
    };

    this.last = {
      pool: this.poolKey.toBase58(),
      baseMint: pool.baseMint.toBase58(),
      quoteMint: pool.quoteMint.toBase58(),
      lpMint: pool.lpMint.toBase58(),
      baseReserve: base,
      quoteReserve: (quoteVault + virt) / LAMPORTS_PER_SOL,
      lpSupply: Number(lpSupply.value.uiAmountString),
      feeBps: this.fees.lpFeeBps + this.fees.protocolFeeBps + this.fees.creatorFeeBps,
      slot,
      ts,
    };
    return this.last;
  }

  feeSchedule(): FeeSchedule | null {
    return this.fees;
  }

  async mid(): Promise<{ mid: number; ts: number }> {
    const r = await this.refresh();
    return { mid: midFromReserves(r), ts: r.ts };
  }

  async lpPosition(owner: PublicKey): Promise<LpPosition> {
    const r = this.last ?? (await this.refresh());
    const st = await this.online.liquiditySolanaState(this.poolKey, owner);
    const lp = st.userPoolAccountInfo ? Number((await this.conn.getTokenAccountBalance(st.userPoolTokenAccount, "confirmed")).value.uiAmountString) : 0;
    return lpPositionFrom(r, owner.toBase58(), lp, this.now());
  }

  /** Instructions for a decided LP action. Slippage is taken from the action's bounds. */
  async lpInstructions(owner: PublicKey, action: LpAction, maxSlippageBps: number): Promise<TransactionInstruction[]> {
    if (action.kind === "none") return [];
    const st: LiquidityState = await this.online.liquiditySolanaState(this.poolKey, owner);
    const slippagePct = maxSlippageBps / 100;
    if (action.kind === "deposit") {
      const quoteLamports = new BN(Math.floor(action.quoteSol * LAMPORTS_PER_SOL).toString());
      const { lpToken } = this.offline.depositAutocompleteBaseAndLpTokenFromQuote(st, quoteLamports, slippagePct);
      return this.offline.depositInstructions(st, lpToken, slippagePct);
    }
    const supplyRaw = await this.conn.getTokenSupply(st.pool.lpMint, "confirmed");
    const raw = new BN(Math.floor(action.lpTokens * 10 ** supplyRaw.value.decimals).toString());
    return this.offline.withdrawInstructions(st, raw, slippagePct);
  }
}
