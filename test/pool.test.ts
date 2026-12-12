import { test } from "node:test";
import assert from "node:assert/strict";
import { decideLp, lpPositionFrom, midFromReserves, priorityFeeFromSamples } from "../src/pool.ts";
import { EXPOSURE, PRIORITY_FEE } from "../src/config.ts";
import type { LpParams, PoolReserves } from "../src/types.ts";

const r: PoolReserves = {
  pool: "P", baseMint: "B", quoteMint: "Q", lpMint: "L",
  baseReserve: 5_000_000, quoteReserve: 100, lpSupply: 1_000, feeBps: 0, slot: 1, ts: 0,
};
const params: LpParams = {
  pool: "P", owner: "O", targetValueSol: 10, rebalanceToleranceFrac: 0.1,
  maxDepositPerTxSol: 2, maxWithdrawPerTxSol: 2, maxSlippageBps: 100, cooldownMs: 60_000,
};
const base = { reserves: r, params, caps: EXPOSURE, walletQuoteSol: 50, walletBaseQty: 5_000_000, now: 1e9, lastActionAt: 0, disabled: false };

test("pool: mid and LP valuation from reserves", () => {
  assert.equal(midFromReserves(r), 0.00002);
  const pos = lpPositionFrom(r, "O", 100, 0); // 10% of pool
  assert.equal(pos.shareOfPool, 0.1);
  assert.ok(Math.abs(pos.valueSol - 20) < 1e-9);
});

test("pool: LP deposits toward target within per-tx cap, never swaps", () => {
  const a = decideLp({ ...base, position: lpPositionFrom(r, "O", 0, 0) });
  assert.equal(a.kind, "deposit");
  if (a.kind === "deposit") {
    assert.equal(a.quoteSol, 2); // per-tx cap
    assert.ok(a.minLpTokens < (2 / 100) * 1000 && a.minLpTokens > 0);
  }
});

test("pool: LP respects tolerance, cooldown, breaker and share cap", () => {
  assert.equal(decideLp({ ...base, position: lpPositionFrom(r, "O", 50, 0) }).kind, "none"); // value 10 = target
  assert.equal(decideLp({ ...base, position: lpPositionFrom(r, "O", 0, 0), lastActionAt: 1e9 - 1 }).kind, "none");
  assert.equal(decideLp({ ...base, position: lpPositionFrom(r, "O", 0, 0), disabled: true }).kind, "none");
  const full = decideLp({ ...base, params: { ...params, targetValueSol: 20 }, caps: { ...EXPOSURE, maxLpShareOfPool: 0.05 }, position: lpPositionFrom(r, "O", 50, 0) });
  assert.equal(full.kind, "none"); // already at 5% share
});

test("pool: LP withdraws when above target", () => {
  const a = decideLp({ ...base, position: lpPositionFrom(r, "O", 150, 0) }); // value 30
  assert.equal(a.kind, "withdraw");
});

test("pool: priority fee is clamped to the ceiling", () => {
  const hot = priorityFeeFromSamples([1e6, 2e6, 5e6], PRIORITY_FEE);
  assert.equal(hot.clamped, true);
  assert.equal(hot.microLamportsPerCu, PRIORITY_FEE.ceilingMicroLamportsPerCu);
  assert.ok(hot.feeSol <= PRIORITY_FEE.maxPriorityFeePerTxSol + 1e-12);
  const calm = priorityFeeFromSamples([0, 0, 0], PRIORITY_FEE);
  assert.equal(calm.microLamportsPerCu, PRIORITY_FEE.floorMicroLamportsPerCu);
});
