import { test } from "node:test";
import assert from "node:assert/strict";
import { Keypair } from "@solana/web3.js";

import { encryptKeypair, decryptKeypair } from "../src/wallets/keystore.ts";
import { WalletRegistry, decideFunding, DEFAULT_FUNDING_POLICY } from "../src/wallets/architecture.ts";
import { buildQuotes, decideRebalance, DEFAULT_QUOTING_PARAMS } from "../src/quoting/engine.ts";
import { shouldClaim, claimTick, DEFAULT_CLAIM_PARAMS } from "../src/rewards/claimLoop.ts";
import { evaluateBreakers, INITIAL_BREAKER_STATE, resetBreakers, type RiskSnapshot } from "../src/risk/breakers.ts";
import type { MarketSpec } from "../src/venue/types.ts";

const spec: MarketSpec = { id: "m", tickSize: 1e-9, lotSize: 1, minOrderSize: 1 };
const MID = 0.00002; // SOL per token

// ── 1. Wallets ──
test("keystore round-trips and rejects wrong passphrase", () => {
  const kp = Keypair.generate();
  const file = encryptKeypair(kp, "correct horse battery staple");
  assert.equal(decryptKeypair(file, "correct horse battery staple").publicKey.toBase58(), kp.publicKey.toBase58());
  assert.throws(() => decryptKeypair(file, "wrong passphrase 123456"));
});

test("funding: top-up respects per-transfer, 24h and warm-reserve caps", () => {
  const hot = { address: "hot", sol: 0.5 };
  const warm = { address: "warm", sol: 100 };
  const p = DEFAULT_FUNDING_POLICY;
  assert.deepEqual(decideFunding({ policy: p, hot, warm, toppedUpLast24hSol: 0 }), { kind: "top_up", from: "warm", to: "hot", sol: 3 });
  assert.deepEqual(decideFunding({ policy: p, hot, warm, toppedUpLast24hSol: 14 }), { kind: "top_up", from: "warm", to: "hot", sol: 1 });
  assert.deepEqual(decideFunding({ policy: p, hot, warm, toppedUpLast24hSol: 15 }), { kind: "none" });
  assert.deepEqual(decideFunding({ policy: p, hot, warm: { address: "warm", sol: 1 }, toppedUpLast24hSol: 0 }), { kind: "none" });
  assert.equal(decideFunding({ policy: p, hot: { address: "hot", sol: 12 }, warm, toppedUpLast24hSol: 0 }).kind, "sweep");
});

test("registry tier assertion", () => {
  const a = Keypair.generate().publicKey.toBase58();
  const reg = new WalletRegistry([{ address: a, label: "maker", tier: "hot", role: "maker", market: "m", publishedAt: "2026-12-01" }]);
  assert.doesNotThrow(() => reg.assertTier(a, "hot"));
  assert.throws(() => reg.assertTier(a, "warm"));
});

// ── 2. Quoting ──
const balanced = { baseQty: 250_000, quoteSol: 5 }; // 5 SOL of token + 5 SOL

test("balanced inventory quotes both sides, no cross, ≥2 SOL per side within 2% of mid", () => {
  const out = buildQuotes({ mid: MID, realizedVolBps1m: 10, inventory: balanced }, spec);
  assert.equal(out.band, "NORMAL");
  const bids = out.quotes.filter((q) => q.side === "bid");
  const asks = out.quotes.filter((q) => q.side === "ask");
  assert.equal(bids.length, DEFAULT_QUOTING_PARAMS.levels);
  assert.equal(asks.length, DEFAULT_QUOTING_PARAMS.levels);
  assert.ok(Math.max(...bids.map((q) => q.price)) < MID);
  assert.ok(Math.min(...asks.map((q) => q.price)) > MID);
  // sizes grow outward
  assert.ok(bids[1]!.size > bids[0]!.size);
  for (const side of [bids, asks]) {
    assert.ok(side.every((q) => Math.abs(q.price / MID - 1) <= 0.02));
    assert.ok(side.reduce((a, q) => a + q.price * q.size, 0) >= 2);
  }
});

test("long inventory shrinks bids (SKEWED) and keeps only the depth floor far out (DEFENSIVE)", () => {
  const skewed = buildQuotes({ mid: MID, realizedVolBps1m: 10, inventory: { baseQty: 150_000, quoteSol: 2 } }, spec);
  assert.equal(skewed.band, "SKEWED"); // ratio 0.6 → d = 0.1
  const sum = (side: string) => skewed.quotes.filter((q) => q.side === side).reduce((a, q) => a + q.size * q.price, 0);
  assert.ok(sum("bid") < sum("ask"));

  const def = buildQuotes({ mid: MID, realizedVolBps1m: 10, inventory: { baseQty: 600_000, quoteSol: 5 } }, spec);
  assert.equal(def.band, "DEFENSIVE"); // ratio ~0.706
  const defBids = def.quotes.filter((q) => q.side === "bid");
  assert.equal(defBids.length, 1);
  assert.ok(Math.abs(defBids[0]!.price / MID - (1 - DEFAULT_QUOTING_PARAMS.depthBandBps / 1e4)) < 1e-6);
  assert.ok(defBids[0]!.price * defBids[0]!.size >= 2);
  assert.ok(def.quotes.filter((q) => q.side === "ask").length === DEFAULT_QUOTING_PARAMS.levels);

  const stop = buildQuotes({ mid: MID, realizedVolBps1m: 10, inventory: { baseQty: 500_000, quoteSol: 1 } }, spec);
  assert.equal(stop.band, "STOP");
  assert.equal(stop.quotes.length, 0);
});

test("breaker spread multiplier widens quotes", () => {
  const a = buildQuotes({ mid: MID, realizedVolBps1m: 10, inventory: balanced }, spec);
  const b = buildQuotes({ mid: MID, realizedVolBps1m: 10, inventory: balanced, spreadMultiplier: 2.5 }, spec);
  assert.ok(b.halfSpreadBps > a.halfSpreadBps * 2);
});

test("rebalancer: only past trigger, respects cooldown, daily cap and taker kill-switch", () => {
  const inv = { baseQty: 500_000, quoteSol: 1 }; // ratio ~0.909
  const base = { mid: MID, inventory: inv, now: 10 * 3_600_000, lastRebalanceAt: 0, rebalancedLast24hSol: 0, takerDisabled: false };
  const r = decideRebalance(base);
  assert.ok(r && r.side === "ask" && r.size * MID <= 2 + 1e-9);
  assert.equal(decideRebalance({ ...base, lastRebalanceAt: base.now - 60_000 }), null);
  assert.equal(decideRebalance({ ...base, rebalancedLast24hSol: 10 }), null);
  assert.equal(decideRebalance({ ...base, takerDisabled: true }), null);
  assert.equal(decideRebalance({ ...base, inventory: balanced }), null);
});

// ── 3. Claims ──
test("claim timing", () => {
  const s = { lastClaimAt: 0, consecutiveFailures: 0, nextAttemptAt: 0 };
  const t = 10 * 60_000;
  assert.equal(shouldClaim(0.005, t, s).reason, "below_min");
  assert.equal(shouldClaim(0.6, t, s).reason, "threshold");
  assert.equal(shouldClaim(0.1, t, s).reason, "waiting");
  assert.equal(shouldClaim(0.1, DEFAULT_CLAIM_PARAMS.maxIntervalMs, s).reason, "max_interval");
  assert.equal(shouldClaim(0.6, t, { ...s, lastClaimAt: t - 1000 }).reason, "min_interval");
  assert.equal(shouldClaim(0.6, t, { ...s, nextAttemptAt: t + 1 }).reason, "backoff");
});

test("claimTick records success to treasury and backs off on failure", async () => {
  const records: unknown[] = [];
  let fail = false;
  const deps = {
    source: { accruedSol: async () => 1, claim: async (dest: string) => { if (fail) throw new Error("rpc"); return { signature: "sig", sol: 1 }; } },
    treasury: "warm",
    record: async (r: unknown) => { records.push(r); },
    isHalted: () => false,
    now: () => 3_600_000,
  };
  const ok = await claimTick(deps, { lastClaimAt: 0, consecutiveFailures: 0, nextAttemptAt: 0 });
  assert.equal(ok.lastClaimAt, 3_600_000);
  assert.equal(records.length, 1);
  fail = true;
  const bad = await claimTick(deps, { lastClaimAt: 0, consecutiveFailures: 0, nextAttemptAt: 0 });
  assert.equal(bad.consecutiveFailures, 1);
  assert.ok(bad.nextAttemptAt > 3_600_000);
});

// ── 4. Breakers ──
const snap = (o: Partial<RiskSnapshot> = {}): RiskSnapshot => ({
  now: 1_000_000, lastPriceUpdateAt: 999_000, mid: MID, midWindowStart: MID,
  valueSol: 100, valueSol1hAgo: 100, valueSol24hAgo: 100, inventoryDeviation: 0,
  hotFeeReserveSol: 1, recentTxOk: Array(20).fill(true), selfTradeDetected: false,
  volume24h: { protocolInitiatedSol: 0, totalSol: 100 }, ...o,
});

test("breakers: thresholds map to the right modes", () => {
  const ev = (o: Partial<RiskSnapshot>) => evaluateBreakers(INITIAL_BREAKER_STATE, snap(o));
  assert.equal(ev({}).mode, "RUNNING");
  assert.equal(ev({ selfTradeDetected: true }).mode, "HALTED");
  assert.equal(ev({ valueSol: 94, valueSol1hAgo: 94 }).mode, "HALTED"); // 6% 24h drawdown
  assert.equal(ev({ inventoryDeviation: 0.31 }).mode, "HALTED");
  assert.equal(ev({ valueSol: 97.5 }).mode, "PAUSED"); // 2.5% 1h drawdown
  assert.equal(ev({ mid: MID * 1.2 }).mode, "PAUSED");
  assert.equal(ev({ mid: MID * 1.1 }).mode, "WIDEN");
  assert.equal(ev({ lastPriceUpdateAt: 0 }).mode, "PAUSED");
  assert.equal(ev({ hotFeeReserveSol: 0.01 }).mode, "PAUSED");
  assert.equal(ev({ recentTxOk: [...Array(13).fill(true), ...Array(7).fill(false)] }).mode, "PAUSED");
  const share = ev({ volume24h: { protocolInitiatedSol: 11, totalSol: 100 } });
  assert.equal(share.mode, "RUNNING");
  assert.equal(share.takerDisabled, true);
});

test("HALT is sticky until manual reset; PAUSE expires", () => {
  const halted = evaluateBreakers(INITIAL_BREAKER_STATE, snap({ selfTradeDetected: true }));
  assert.equal(evaluateBreakers(halted, snap()).mode, "HALTED");
  assert.equal(evaluateBreakers(resetBreakers("ops"), snap()).mode, "RUNNING");

  const paused = evaluateBreakers(INITIAL_BREAKER_STATE, snap({ mid: MID * 1.2 }));
  assert.equal(evaluateBreakers(paused, snap({ now: 1_000_000 + 60_000, lastPriceUpdateAt: 1_059_000 })).mode, "PAUSED");
  assert.equal(evaluateBreakers(paused, snap({ now: 1_000_000 + 11 * 60_000, lastPriceUpdateAt: 1_659_000 })).mode, "RUNNING");
});
