// Transitional module: claims now live in src/claims.ts. Keeps the default
// claim parameters until config.ts lands.

import type { ClaimParams } from "../types.ts";

export { shouldClaim, claimTick, runClaimLoop, backoffMs, planBatches, claimable } from "../claims.ts";
export type { ClaimParams, ClaimState, ClaimDecision, ClaimRecord, PendingReward, RewardSource } from "../types.ts";

export const DEFAULT_CLAIM_PARAMS: ClaimParams = {
  pollIntervalMs: 30_000,
  minIntervalMs: 5 * 60_000,
  maxIntervalMs: 60 * 60_000,
  minClaimSol: 0.01,
  claimThresholdSol: 0.5,
  maxInstructionsPerTx: 8,
  backoffBaseMs: 10_000,
  backoffMaxMs: 15 * 60_000,
};
