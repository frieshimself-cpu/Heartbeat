// Creator-fee claim loop with timing logic.
//
// Claim when ANY of:
//   - accrued >= claimThresholdSol                         (amortize tx cost)
//   - accrued >= minClaimSol AND maxIntervalMs elapsed     (don't let fees sit)
// and never more often than minIntervalMs. Failures back off exponentially.
// Claimed SOL always lands in the WARM treasury, never directly in a hot wallet;
// the funding policy decides what moves on to market making.
//
// The on-chain claim itself is behind FeeSource so the Pump.fun / PumpSwap
// creator-fee instruction lives in one adapter.

export interface FeeSource {
  /** Creator fees currently claimable, in SOL. */
  accruedSol(): Promise<number>;
  /** Claim all accrued fees to `destination`. Returns tx signature and SOL claimed. */
  claim(destination: string): Promise<{ signature: string; sol: number }>;
}

export interface ClaimParams {
  pollIntervalMs: number; // how often to read accrued fees
  minIntervalMs: number; // never claim more often than this
  maxIntervalMs: number; // claim anything >= minClaimSol after this long
  minClaimSol: number; // below this, never worth a tx
  claimThresholdSol: number; // claim immediately once accrued reaches this
  backoffBaseMs: number;
  backoffMaxMs: number;
}

export const DEFAULT_CLAIM_PARAMS: ClaimParams = {
  pollIntervalMs: 30_000,
  minIntervalMs: 5 * 60_000,
  maxIntervalMs: 60 * 60_000,
  minClaimSol: 0.01,
  claimThresholdSol: 0.5,
  backoffBaseMs: 10_000,
  backoffMaxMs: 15 * 60_000,
};

export interface ClaimState {
  lastClaimAt: number;
  consecutiveFailures: number;
  nextAttemptAt: number; // earliest time a claim may be attempted (backoff)
}

export type ClaimDecision = { claim: false; reason: string } | { claim: true; reason: string };

export function shouldClaim(accrued: number, now: number, s: ClaimState, p: ClaimParams = DEFAULT_CLAIM_PARAMS): ClaimDecision {
  if (now < s.nextAttemptAt) return { claim: false, reason: "backoff" };
  if (accrued < p.minClaimSol) return { claim: false, reason: "below_min" };
  const since = now - s.lastClaimAt;
  if (since < p.minIntervalMs) return { claim: false, reason: "min_interval" };
  if (accrued >= p.claimThresholdSol) return { claim: true, reason: "threshold" };
  if (since >= p.maxIntervalMs) return { claim: true, reason: "max_interval" };
  return { claim: false, reason: "waiting" };
}

export function backoffMs(failures: number, p: ClaimParams = DEFAULT_CLAIM_PARAMS, rand = Math.random): number {
  const exp = Math.min(p.backoffMaxMs, p.backoffBaseMs * 2 ** Math.max(0, failures - 1));
  return Math.floor(exp * (0.5 + rand() / 2)); // 50–100% jitter
}

export interface ClaimRecord {
  signature: string;
  sol: number;
  destination: string;
  reason: string;
  ts: number;
}

export interface ClaimLoopDeps {
  source: FeeSource;
  treasury: string; // WARM registry address
  record: (r: ClaimRecord) => Promise<void>; // writes to fee_claims table
  isHalted: () => boolean; // circuit breaker hook
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  log?: (msg: string) => void;
}

/** One iteration; exported so it can be tested deterministically. */
export async function claimTick(deps: ClaimLoopDeps, state: ClaimState, p: ClaimParams = DEFAULT_CLAIM_PARAMS): Promise<ClaimState> {
  const now = (deps.now ?? Date.now)();
  if (deps.isHalted()) return state;

  let accrued: number;
  try {
    accrued = await deps.source.accruedSol();
  } catch (e) {
    deps.log?.(`accrued read failed: ${(e as Error).message}`);
    return state;
  }

  const decision = shouldClaim(accrued, now, state, p);
  if (!decision.claim) return state;

  try {
    const { signature, sol } = await deps.source.claim(deps.treasury);
    await deps.record({ signature, sol, destination: deps.treasury, reason: decision.reason, ts: now });
    deps.log?.(`claimed ${sol} SOL (${decision.reason}) ${signature}`);
    return { lastClaimAt: now, consecutiveFailures: 0, nextAttemptAt: now };
  } catch (e) {
    const failures = state.consecutiveFailures + 1;
    const wait = backoffMs(failures, p);
    deps.log?.(`claim failed (${failures}), retry in ${wait}ms: ${(e as Error).message}`);
    return { ...state, consecutiveFailures: failures, nextAttemptAt: now + wait };
  }
}

export async function runClaimLoop(deps: ClaimLoopDeps, p: ClaimParams = DEFAULT_CLAIM_PARAMS, signal?: AbortSignal): Promise<void> {
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  let state: ClaimState = { lastClaimAt: 0, consecutiveFailures: 0, nextAttemptAt: 0 };
  while (!signal?.aborted) {
    state = await claimTick(deps, state, p);
    await sleep(p.pollIntervalMs);
  }
}
