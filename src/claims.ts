// Creator-fee claims: read pending rewards, batch them, skip below the claim
// threshold, and send.
//
// Timing (per poll):
//   - a reward under minClaimSol is dust: never claimed on its own
//   - the batch is claimed once its total reaches claimThresholdSol, or once
//     maxIntervalMs has passed since the last claim (so fees never sit idle)
//   - never more often than minIntervalMs; failures back off exponentially
//
// Batching: every creator's pending rewards (Pump bonding-curve vault + PumpSwap
// AMM vault) are packed into as few transactions as fit, with the WARM
// treasury paying fees. Creators must be registry wallets; their fees land in
// the creator wallet itself.

import {
  Connection, Keypair, PublicKey, Transaction, sendAndConfirmTransaction, type TransactionInstruction,
} from "@solana/web3.js";
import { createRequire } from "node:module";
import type { OnlinePumpSdk } from "@pump-fun/pump-sdk";
import type {
  ClaimBatch, ClaimDecision, ClaimParams, ClaimReason, ClaimRecord, ClaimState, PendingReward, RewardSource,
} from "./types.ts";
import type { WalletRegistry } from "./inventory.ts";

const LAMPORTS_PER_SOL = 1_000_000_000;

// ── Decisions (pure) ────────────────────────────────────────────────────────

/** Drop dust rewards (below minClaimSol) from the batch. */
export function claimable(rewards: PendingReward[], p: ClaimParams): PendingReward[] {
  return rewards.filter((r) => r.sol >= p.minClaimSol);
}

export function shouldClaim(totalSol: number, now: number, s: ClaimState, p: ClaimParams): ClaimDecision {
  if (now < s.nextAttemptAt) return { claim: false, reason: "backoff" };
  if (totalSol < p.minClaimSol) return { claim: false, reason: "below_min" };
  const since = now - s.lastClaimAt;
  if (since < p.minIntervalMs) return { claim: false, reason: "min_interval" };
  if (totalSol >= p.claimThresholdSol) return { claim: true, reason: "threshold" };
  if (since >= p.maxIntervalMs) return { claim: true, reason: "max_interval" };
  return { claim: false, reason: "waiting" };
}

/**
 * Pack rewards into batches of at most `maxInstructionsPerTx` instructions.
 * Largest rewards first, so a partial send still moves most of the value.
 */
export function planBatches(
  rewards: { reward: PendingReward; instructionCount: number }[],
  maxInstructionsPerTx: number,
): ClaimBatch[] {
  const sorted = [...rewards].sort((a, b) => b.reward.sol - a.reward.sol);
  const batches: (ClaimBatch & { n: number })[] = [];
  for (const { reward, instructionCount } of sorted) {
    if (instructionCount > maxInstructionsPerTx) throw new Error(`claim for ${reward.creator} needs ${instructionCount} instructions`);
    const fit = batches.find((b) => b.n + instructionCount <= maxInstructionsPerTx);
    if (fit) {
      fit.rewards.push(reward);
      fit.sol += reward.sol;
      fit.n += instructionCount;
    } else {
      batches.push({ rewards: [reward], sol: reward.sol, n: instructionCount });
    }
  }
  return batches.map(({ rewards: r, sol }) => ({ rewards: r, sol }));
}

export function backoffMs(failures: number, p: ClaimParams, rand: () => number = Math.random): number {
  const exp = Math.min(p.backoffMaxMs, p.backoffBaseMs * 2 ** Math.max(0, failures - 1));
  return Math.floor(exp * (0.5 + rand() / 2)); // 50–100% jitter
}

// ── Sending ─────────────────────────────────────────────────────────────────

/** Sends one batch transaction. Implementations: chain (below) or a test double. */
export type BatchSender = (ixs: TransactionInstruction[], signerAddresses: string[]) => Promise<string>;

export function chainSender(conn: Connection, keys: Map<string, Keypair>, feePayer: Keypair): BatchSender {
  return async (ixs, signerAddresses) => {
    const signers = [feePayer];
    for (const a of signerAddresses) {
      if (a === feePayer.publicKey.toBase58()) continue;
      const kp = keys.get(a);
      if (!kp) throw new Error(`no key loaded for creator ${a}`);
      signers.push(kp);
    }
    const tx = new Transaction().add(...ixs);
    tx.feePayer = feePayer.publicKey;
    return sendAndConfirmTransaction(conn, tx, signers, { commitment: "confirmed" });
  };
}

export interface ClaimDeps {
  source: RewardSource;
  registry: WalletRegistry;
  feePayer: string; // WARM treasury address
  send: BatchSender;
  record: (r: ClaimRecord) => Promise<void>; // writes fee_claims
  isHalted: () => boolean; // circuit breaker hook
  maxInstructionsPerTx: number;
  now?: () => number;
  log?: (msg: string) => void;
}

/** One poll: read pending rewards, decide, batch, send. Returns the next state. */
export async function claimTick(deps: ClaimDeps, state: ClaimState, p: ClaimParams): Promise<ClaimState> {
  const now = (deps.now ?? Date.now)();
  if (deps.isHalted()) return state;
  deps.registry.assertTier(deps.feePayer, "warm");

  let rewards: PendingReward[];
  try {
    rewards = claimable(await deps.source.pending(), p);
  } catch (e) {
    deps.log?.(`pending read failed: ${(e as Error).message}`);
    return state;
  }
  for (const r of rewards) {
    if (!deps.registry.isProtocol(r.creator)) throw new Error(`creator ${r.creator} is not an active registry wallet`);
  }

  const total = rewards.reduce((a, r) => a + r.sol, 0);
  const decision = shouldClaim(total, now, state, p);
  if (!decision.claim) return state;
  const reason: ClaimReason = decision.reason;

  try {
    const withIxs = await Promise.all(
      rewards.map(async (reward) => ({ reward, ixs: await deps.source.claimInstructions(reward, deps.feePayer) })),
    );
    const ixsByCreator = new Map(withIxs.map((w) => [w.reward.creator, w.ixs]));
    const batches = planBatches(withIxs.map((w) => ({ reward: w.reward, instructionCount: w.ixs.length })), deps.maxInstructionsPerTx);

    for (const b of batches) {
      const ixs = b.rewards.flatMap((r) => ixsByCreator.get(r.creator)!);
      const signature = await deps.send(ixs, b.rewards.map((r) => r.creator));
      for (const r of b.rewards) {
        await deps.record({ signature, sol: r.sol, destination: r.creator, reason, ts: now });
      }
      deps.log?.(`claimed ${b.sol.toFixed(6)} SOL from ${b.rewards.length} creator(s) (${reason}) ${signature}`);
    }
    return { lastClaimAt: now, consecutiveFailures: 0, nextAttemptAt: now };
  } catch (e) {
    const failures = state.consecutiveFailures + 1;
    const wait = backoffMs(failures, p);
    deps.log?.(`claim failed (${failures}), retry in ${wait}ms: ${(e as Error).message}`);
    return { ...state, consecutiveFailures: failures, nextAttemptAt: now + wait };
  }
}

export async function runClaimLoop(
  deps: ClaimDeps,
  p: ClaimParams,
  signal?: AbortSignal,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
): Promise<void> {
  let state: ClaimState = { lastClaimAt: 0, consecutiveFailures: 0, nextAttemptAt: 0 };
  while (!signal?.aborted) {
    state = await claimTick(deps, state, p);
    await sleep(p.pollIntervalMs);
  }
}

// ── Pump.fun / PumpSwap source ──────────────────────────────────────────────

/**
 * Pending creator fees across the Pump bonding-curve creator vault and the
 * PumpSwap coin-creator vault (SOL quote), via the official @pump-fun/pump-sdk.
 */
export class PumpRewardSource implements RewardSource {
  private sdk: OnlinePumpSdk;

  constructor(conn: Connection, private creators: string[]) {
    // Loaded through CommonJS, and only here: the SDK's ESM build has a
    // dependency whose named imports fail under Node's ESM loader.
    const { OnlinePumpSdk: Sdk } = createRequire(import.meta.url)("@pump-fun/pump-sdk") as typeof import("@pump-fun/pump-sdk");
    this.sdk = new Sdk(conn);
  }

  async pending(): Promise<PendingReward[]> {
    const out: PendingReward[] = [];
    for (const creator of this.creators) {
      const lamports = await this.sdk.getCreatorVaultBalanceBothPrograms(new PublicKey(creator));
      out.push({ creator, sol: Number(lamports.toString()) / LAMPORTS_PER_SOL });
    }
    return out;
  }

  claimInstructions(r: PendingReward, feePayer: string): Promise<TransactionInstruction[]> {
    return this.sdk.collectCoinCreatorFeeInstructions(new PublicKey(r.creator), new PublicKey(feePayer));
  }
}
