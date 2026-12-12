// Wallet architecture: tiers, the public registry, and the funding path.
//
//   COLD  (hardware wallet, offline, multisig recommended)
//     │  manual, human-signed transfers only; never automated
//     ▼
//   WARM  (treasury: receives creator-fee claims, funds hot wallets)
//     │  automated top-ups, capped per transfer and per 24h
//     ▼
//   HOT   (one maker wallet per market: holds quoting inventory + fee reserve)
//     │  excess swept back up to WARM above a high watermark
//     ▲
//
// Every wallet in every tier is listed in the public registry. Automated
// transfers may only go to registry addresses of the expected tier.

import {
  Connection,
  Keypair,
  LAMPORTS_PER_SOL,
  PublicKey,
  SystemProgram,
  Transaction,
  sendAndConfirmTransaction,
} from "@solana/web3.js";

export type Tier = "cold" | "warm" | "hot";
export type Role = "treasury" | "maker" | "fee_claimer" | "reserve";

export interface RegistryEntry {
  address: string;
  label: string; // public, human-readable, e.g. "HRTBT maker #1 (PumpSwap/OpenBook)"
  tier: Tier;
  role: Role;
  market?: string; // market id for maker wallets
  publishedAt: string; // ISO time the address was published
  retiredAt?: string;
}

export class WalletRegistry {
  private byAddress = new Map<string, RegistryEntry>();

  constructor(entries: RegistryEntry[]) {
    for (const e of entries) {
      if (this.byAddress.has(e.address)) throw new Error(`duplicate registry address ${e.address}`);
      new PublicKey(e.address); // validates base58
      this.byAddress.set(e.address, e);
    }
  }

  get(address: string): RegistryEntry | undefined {
    return this.byAddress.get(address);
  }

  isProtocol(address: string): boolean {
    const e = this.byAddress.get(address);
    return !!e && !e.retiredAt;
  }

  /** Throws unless `address` is an active registry wallet of the given tier. */
  assertTier(address: string, tier: Tier): RegistryEntry {
    const e = this.byAddress.get(address);
    if (!e || e.retiredAt) throw new Error(`${address} is not an active registry wallet`);
    if (e.tier !== tier) throw new Error(`${address} is ${e.tier}, expected ${tier}`);
    return e;
  }

  all(): RegistryEntry[] {
    return [...this.byAddress.values()];
  }
}

export interface FundingPolicy {
  hotLowWatermarkSol: number; // top up when hot SOL falls below this
  hotTargetSol: number; // top up to this level
  hotHighWatermarkSol: number; // sweep excess above this back to warm
  maxTopUpPerTransferSol: number;
  maxTopUpPer24hSol: number; // across all hot wallets
  warmMinReserveSol: number; // warm never drops below this
}

export const DEFAULT_FUNDING_POLICY: FundingPolicy = {
  hotLowWatermarkSol: 2,
  hotTargetSol: 5,
  hotHighWatermarkSol: 10,
  maxTopUpPerTransferSol: 3,
  maxTopUpPer24hSol: 15,
  warmMinReserveSol: 1,
};

export type FundingAction =
  | { kind: "none" }
  | { kind: "top_up"; from: string; to: string; sol: number }
  | { kind: "sweep"; from: string; to: string; sol: number };

/**
 * Pure decision function: given balances and the 24h top-up ledger, decide
 * what (if anything) to move. Kept pure so it is unit-tested without RPC.
 */
export function decideFunding(params: {
  policy: FundingPolicy;
  hot: { address: string; sol: number };
  warm: { address: string; sol: number };
  toppedUpLast24hSol: number;
}): FundingAction {
  const { policy: p, hot, warm, toppedUpLast24hSol } = params;

  if (hot.sol > p.hotHighWatermarkSol) {
    return { kind: "sweep", from: hot.address, to: warm.address, sol: round9(hot.sol - p.hotTargetSol) };
  }
  if (hot.sol >= p.hotLowWatermarkSol) return { kind: "none" };

  const want = p.hotTargetSol - hot.sol;
  const budget24h = Math.max(0, p.maxTopUpPer24hSol - toppedUpLast24hSol);
  const warmAvailable = Math.max(0, warm.sol - p.warmMinReserveSol);
  const sol = round9(Math.min(want, p.maxTopUpPerTransferSol, budget24h, warmAvailable));
  if (sol <= 0) return { kind: "none" };
  return { kind: "top_up", from: warm.address, to: hot.address, sol };
}

function round9(x: number): number {
  return Math.floor(x * 1e9) / 1e9;
}

/** Execute a funding action. Signer must be the `from` wallet; both ends must be in the registry. */
export async function executeFunding(
  conn: Connection,
  registry: WalletRegistry,
  action: FundingAction,
  signer: Keypair,
): Promise<string | null> {
  if (action.kind === "none") return null;
  const fromTier: Tier = action.kind === "top_up" ? "warm" : "hot";
  const toTier: Tier = action.kind === "top_up" ? "hot" : "warm";
  registry.assertTier(action.from, fromTier);
  registry.assertTier(action.to, toTier);
  if (signer.publicKey.toBase58() !== action.from) throw new Error("signer does not match source wallet");

  const tx = new Transaction().add(
    SystemProgram.transfer({
      fromPubkey: signer.publicKey,
      toPubkey: new PublicKey(action.to),
      lamports: Math.floor(action.sol * LAMPORTS_PER_SOL),
    }),
  );
  return sendAndConfirmTransaction(conn, tx, [signer], { commitment: "confirmed" });
}
