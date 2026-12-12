// Transitional module: wallets and funding now live in src/inventory.ts.
// Keeps the default funding policy until config.ts lands.

import type { FundingPolicy } from "../types.ts";

export { WalletRegistry, decideFunding, executeFunding } from "../inventory.ts";
export type { Tier, Role, RegistryEntry, FundingPolicy, FundingAction } from "../types.ts";

export const DEFAULT_FUNDING_POLICY: FundingPolicy = {
  hotLowWatermarkSol: 2,
  hotTargetSol: 5,
  hotHighWatermarkSol: 10,
  maxTopUpPerTransferSol: 3,
  maxTopUpPer24hSol: 15,
  warmMinReserveSol: 1,
};
