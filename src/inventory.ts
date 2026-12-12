// Inventory: wallet tiers, the public registry, encrypted key storage, the
// funding path, on-chain balances, and the bounded rebalancer.
//
//   COLD  hardware wallet, offline. Manual, human-signed transfers only.
//     ▼
//   WARM  treasury. Receives creator-fee claims, funds hot wallets.
//     ▼   automated top-ups, capped per transfer and per 24h
//   HOT   one maker wallet per market: quoting inventory + fee reserve.
//     ▲   excess swept back to WARM above a high watermark
//
// Every wallet in every tier is in the public registry before it trades.
// Automated transfers only go to active registry wallets of the expected tier.

import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from "node:crypto";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import {
  Connection, Keypair, LAMPORTS_PER_SOL, PublicKey, SystemProgram, Transaction, sendAndConfirmTransaction,
} from "@solana/web3.js";
import type {
  Balances, EncryptedKeyFile, FundingAction, FundingPolicy, InventorySource, InventoryState,
  QuotingParams, RebalanceDecision, RebalanceParams, RegistryEntry, Tier, TransferRecord,
} from "./types.ts";
import { inventoryRatio } from "./quote.ts";

// ── Registry ────────────────────────────────────────────────────────────────

export class WalletRegistry {
  private byAddress = new Map<string, RegistryEntry>();

  constructor(entries: RegistryEntry[]) {
    for (const e of entries) {
      if (this.byAddress.has(e.address)) throw new Error(`duplicate registry address ${e.address}`);
      new PublicKey(e.address); // validates base58 and length
      this.byAddress.set(e.address, e);
    }
  }

  get(address: string): RegistryEntry | undefined {
    return this.byAddress.get(address);
  }

  /** Active registry wallet. (Classification of history uses get(): retired wallets stay protocol.) */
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

// ── Key storage (HOT and WARM only; COLD keys never touch this machine) ────
// AES-256-GCM, key from scrypt(passphrase). Passphrase comes from the
// environment / secret manager at start-up and is removed from the env after use.

const SCRYPT: { N: number; r: number; p: number; maxmem: number } = { N: 2 ** 17, r: 8, p: 1, maxmem: 256 * 1024 * 1024 };

function deriveKey(passphrase: string, salt: Buffer, kdf: { N: number; r: number; p: number } = SCRYPT): Buffer {
  if (passphrase.length < 16) throw new Error("keystore passphrase must be >= 16 chars");
  return scryptSync(passphrase, salt, 32, { N: kdf.N, r: kdf.r, p: kdf.p, maxmem: SCRYPT.maxmem });
}

export function encryptKeypair(kp: Keypair, passphrase: string): EncryptedKeyFile {
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const key = deriveKey(passphrase, salt);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(kp.publicKey.toBase58())); // binds ciphertext to its address
  const ciphertext = Buffer.concat([cipher.update(Buffer.from(kp.secretKey)), cipher.final()]);
  key.fill(0);
  return {
    version: 1,
    address: kp.publicKey.toBase58(),
    kdf: { name: "scrypt", N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p },
    salt: salt.toString("hex"),
    iv: iv.toString("hex"),
    tag: cipher.getAuthTag().toString("hex"),
    ciphertext: ciphertext.toString("hex"),
  };
}

export function decryptKeypair(file: EncryptedKeyFile, passphrase: string): Keypair {
  if (file.version !== 1) throw new Error(`unsupported keyfile version ${file.version}`);
  const key = deriveKey(passphrase, Buffer.from(file.salt, "hex"), file.kdf);
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(file.iv, "hex"));
  decipher.setAAD(Buffer.from(file.address));
  decipher.setAuthTag(Buffer.from(file.tag, "hex"));
  const secret = Buffer.concat([decipher.update(Buffer.from(file.ciphertext, "hex")), decipher.final()]);
  key.fill(0);
  const kp = Keypair.fromSecretKey(new Uint8Array(secret));
  secret.fill(0);
  if (kp.publicKey.toBase58() !== file.address) throw new Error("keyfile address mismatch");
  return kp;
}

export function writeKeyFile(path: string, file: EncryptedKeyFile): void {
  writeFileSync(path, JSON.stringify(file, null, 2), { mode: 0o600 });
  chmodSync(path, 0o600);
}

export function readKeyFile(path: string): EncryptedKeyFile {
  return JSON.parse(readFileSync(path, "utf8")) as EncryptedKeyFile;
}

/** Load a key with a passphrase from a named env var, then remove the var. */
export function loadKeyFromEnv(path: string, envVar: string): Keypair {
  const pass = process.env[envVar];
  if (!pass) throw new Error(`missing passphrase env var ${envVar}`);
  delete process.env[envVar];
  return decryptKeypair(readKeyFile(path), pass);
}

/** A hot key must be registered as hot; a warm key as warm. Cold keys are refused outright. */
export function assertLoadableKey(registry: WalletRegistry, kp: Keypair, tier: "hot" | "warm"): void {
  registry.assertTier(kp.publicKey.toBase58(), tier);
}

// ── Funding path ────────────────────────────────────────────────────────────

const round9 = (x: number) => Math.floor(x * 1e9) / 1e9;

/** Pure decision: what (if anything) to move between WARM and one HOT wallet. */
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

/** Execute a funding action. Signer must be the source; both ends must be registry wallets of the right tier. */
export async function executeFunding(
  conn: Connection,
  registry: WalletRegistry,
  action: FundingAction,
  signer: Keypair,
  now: () => number = Date.now,
): Promise<TransferRecord | null> {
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
  const signature = await sendAndConfirmTransaction(conn, tx, [signer], { commitment: "confirmed" });
  return { signature, ts: now(), from: action.from, to: action.to, sol: action.sol, kind: action.kind };
}

// ── On-chain balances ───────────────────────────────────────────────────────

/**
 * Reads a maker wallet's SOL and token balances. `feeReserveSol` of the SOL
 * balance is held back for transaction fees and not offered to the quoter.
 * `locked` adds funds sitting in the venue's open-orders account, which are
 * still ours but not in the wallet.
 */
export class ChainInventory implements InventorySource {
  constructor(
    private conn: Connection,
    private wallet: PublicKey,
    private mint: PublicKey,
    private feeReserveSol: number,
    private locked: () => Promise<{ baseQty: number; quoteSol: number }> = async () => ({ baseQty: 0, quoteSol: 0 }),
  ) {}

  async balances(): Promise<Balances> {
    const [lamports, tokenAccounts, locked] = await Promise.all([
      this.conn.getBalance(this.wallet, "confirmed"),
      this.conn.getParsedTokenAccountsByOwner(this.wallet, { mint: this.mint }, "confirmed"),
      this.locked(),
    ]);
    const sol = lamports / LAMPORTS_PER_SOL;
    const tokens = tokenAccounts.value.reduce(
      (a, acc) => a + Number(acc.account.data.parsed.info.tokenAmount.uiAmountString ?? 0),
      0,
    );
    const feeReserve = Math.min(sol, this.feeReserveSol);
    return {
      baseQty: tokens + locked.baseQty,
      quoteSol: sol - feeReserve + locked.quoteSol,
      feeReserveSol: feeReserve,
    };
  }
}

// ── Rebalancer ──────────────────────────────────────────────────────────────
// The only taker path. Fires only past the trigger deviation, after a
// cooldown, within per-swap and per-day caps, and only moves inventory back to
// the OUTER band edge (not to target), so it cannot be used to churn volume.

export function decideRebalance(args: {
  mid: number;
  inventory: InventoryState;
  now: number;
  lastRebalanceAt: number;
  rebalancedLast24hSol: number;
  takerDisabled: boolean; // set by the circuit breaker
  quoting: QuotingParams;
  params: RebalanceParams;
}): RebalanceDecision | null {
  const { mid, inventory, quoting: q, params: r } = args;
  if (args.takerDisabled) return null;
  if (args.now - args.lastRebalanceAt < r.cooldownMs) return null;

  const total = inventory.baseQty * mid + inventory.quoteSol;
  const d = inventoryRatio(inventory, mid) - q.targetRatio;
  if (Math.abs(d) < r.triggerDeviation) return null;

  const targetDev = Math.sign(d) * q.outerBand;
  const neededSol = Math.abs(d - targetDev) * total;
  const budget = Math.min(r.maxSwapNotionalSol, r.maxDailyNotionalSol - args.rebalancedLast24hSol);
  const sol = Math.min(neededSol, budget);
  if (sol <= 0) return null;

  return { side: d > 0 ? "ask" : "bid", size: sol / mid };
}
