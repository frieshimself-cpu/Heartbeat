// Acceptance criteria for quote.ts and claims.ts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Keypair, TransactionInstruction, PublicKey } from "@solana/web3.js";
import { buildQuotes, fullSpreadBps } from "../src/quote.ts";
import { claimTick, planBatches } from "../src/claims.ts";
import { WalletRegistry } from "../src/inventory.ts";
import { DEFAULT_QUOTING_PARAMS as QP } from "../src/quoting/engine.ts";
import { DEFAULT_CLAIM_PARAMS as CP } from "../src/rewards/claimLoop.ts";
import type { MarketSpec, PendingReward, RewardSource } from "../src/types.ts";

const spec: MarketSpec = { id: "m", tickSize: 1e-12, lotSize: 1, minOrderSize: 1 };
const MID = 0.00002;

// ── quote.ts: signed quote params for both sides at the configured offsets ──

test("quote.ts: both sides, signed offsets, at configured band offsets", () => {
  const out = buildQuotes({ mid: MID, realizedVolBps1m: 0, inventory: { baseQty: 250_000, quoteSol: 5 } }, spec, QP);
  const bids = out.quotes.filter((q) => q.side === "bid");
  const asks = out.quotes.filter((q) => q.side === "ask");
  assert.equal(bids.length, QP.levels);
  assert.equal(asks.length, QP.levels);
  assert.ok(bids.every((q) => q.offsetBps < 0));
  assert.ok(asks.every((q) => q.offsetBps > 0));

  // Balanced inventory: no skew, so level 0 sits at half the configured spread.
  const half = fullSpreadBps(0, QP) / 2;
  const room = (QP.depthBandBps - half) / (QP.levels - 1);
  const step = Math.max(QP.minLevelStepBps, Math.min(QP.levelStepBps, room));
  for (const q of out.quotes) {
    const expected = (q.side === "bid" ? -1 : 1) * (half + q.level * step);
    assert.ok(Math.abs(q.offsetBps - expected) < 1e-6, `level ${q.level} ${q.side}: ${q.offsetBps} vs ${expected}`);
    assert.ok(Math.abs(q.price - MID * (1 + q.offsetBps / 1e4)) <= spec.tickSize, "price matches offset within one tick");
  }
});

test("quote.ts: DEFENSIVE band keeps both sides, exposure side at the depth-band offset", () => {
  const out = buildQuotes({ mid: MID, realizedVolBps1m: 0, inventory: { baseQty: 600_000, quoteSol: 5 } }, spec, QP);
  assert.equal(out.band, "DEFENSIVE");
  const bids = out.quotes.filter((q) => q.side === "bid");
  assert.deepEqual(bids.map((q) => q.offsetBps), [-QP.depthBandBps]);
  assert.ok(out.quotes.some((q) => q.side === "ask"));
});

// ── claims.ts: batches pending rewards, skips below the claim threshold ──

const keys = Array.from({ length: 4 }, (_, i) => Keypair.fromSeed(new Uint8Array(32).fill(i + 1)).publicKey.toBase58());
const [treasury, c1, c2, c3] = keys as [string, string, string, string];
const registry = new WalletRegistry([
  { address: treasury, label: "treasury", tier: "warm", role: "treasury", publishedAt: "2026-12-01" },
  ...[c1, c2, c3].map((a, i) => ({ address: a, label: `creator ${i + 1}`, tier: "warm" as const, role: "fee_claimer" as const, publishedAt: "2026-12-01" })),
]);
const ix = (tag: string) => new TransactionInstruction({ programId: PublicKey.default, keys: [], data: Buffer.from(tag) });

function harness(pending: PendingReward[], maxInstructionsPerTx = 8) {
  const sent: { ixs: TransactionInstruction[]; signers: string[] }[] = [];
  const records: { signature: string; sol: number; destination: string }[] = [];
  const source: RewardSource = {
    pending: async () => pending,
    claimInstructions: async (r) => [ix(`${r.creator}-a`), ix(`${r.creator}-b`), ix(`${r.creator}-c`)],
  };
  const deps = {
    source, registry, feePayer: treasury, maxInstructionsPerTx,
    send: async (ixs: TransactionInstruction[], signers: string[]) => { sent.push({ ixs, signers }); return `sig${sent.length}`; },
    record: async (r: { signature: string; sol: number; destination: string }) => { records.push(r); },
    isHalted: () => false,
    now: () => 10 * 60_000,
  };
  return { deps, sent, records };
}
const fresh = { lastClaimAt: 0, consecutiveFailures: 0, nextAttemptAt: 0 };

test("claims.ts: batches several creators' pending rewards into one transaction", async () => {
  const h = harness([{ creator: c1, sol: 0.3 }, { creator: c2, sol: 0.25 }]);
  const next = await claimTick(h.deps, fresh, CP);
  assert.equal(h.sent.length, 1);
  assert.equal(h.sent[0]!.ixs.length, 6);
  assert.deepEqual(h.sent[0]!.signers.sort(), [c1, c2].sort());
  assert.equal(h.records.length, 2);
  assert.equal(next.lastClaimAt, 10 * 60_000);
});

test("claims.ts: splits into more transactions when instructions don't fit", async () => {
  const h = harness([{ creator: c1, sol: 0.3 }, { creator: c2, sol: 0.25 }, { creator: c3, sol: 0.2 }], 6);
  await claimTick(h.deps, fresh, CP);
  assert.equal(h.sent.length, 2);
  assert.deepEqual(h.sent[0]!.signers, [c1, c2]); // largest first
});

test("claims.ts: skips when the batch total is below the claim threshold", async () => {
  const h = harness([{ creator: c1, sol: 0.2 }, { creator: c2, sol: 0.1 }]); // 0.3 < 0.5
  const next = await claimTick(h.deps, fresh, CP);
  assert.equal(h.sent.length, 0);
  assert.deepEqual(next, fresh);
});

test("claims.ts: dust rewards below minClaimSol are left out of the batch", async () => {
  const h = harness([{ creator: c1, sol: 0.6 }, { creator: c2, sol: 0.004 }]);
  await claimTick(h.deps, fresh, CP);
  assert.equal(h.sent.length, 1);
  assert.deepEqual(h.sent[0]!.signers, [c1]);
});

test("claims.ts: unregistered creator is refused", async () => {
  const h = harness([{ creator: Keypair.generate().publicKey.toBase58(), sol: 1 }]);
  await assert.rejects(claimTick(h.deps, fresh, CP), /not an active registry wallet/);
});

test("planBatches packs largest first within the instruction cap", () => {
  const b = planBatches([
    { reward: { creator: "a", sol: 0.1 }, instructionCount: 3 },
    { reward: { creator: "b", sol: 0.9 }, instructionCount: 3 },
    { reward: { creator: "c", sol: 0.5 }, instructionCount: 3 },
  ], 6);
  assert.deepEqual(b.map((x) => x.rewards.map((r) => r.creator)), [["b", "c"], ["a"]]);
});
