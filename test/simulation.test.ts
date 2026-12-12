import { test } from "node:test";
import assert from "node:assert/strict";
import { simulate } from "../src/sim/simulate.ts";
import { classifyFill } from "../src/indexer/store.ts";

test("2h simulation meets integrity targets; every MM fill has an external taker", async () => {
  const { report, store, registry } = await simulate();
  assert.equal(report.pass.I1, true, "self trades");
  assert.equal(report.pass.I2, true, `protocol-initiated ${report.I2_protocolInitiatedPct}%`);
  for (const f of store.fills.values()) {
    if (f.classification === "mm_provided") assert.ok(!registry.isProtocol(f.taker));
  }
});

test("price shock pauses and cancels quotes in the same tick, then resumes", async () => {
  const { runner, report } = await simulate({ seconds: 3600, shocks: [{ atSec: 1200, movePct: 20 }] });
  const trip = runner.log.find((e) => e.tripTs !== null);
  assert.ok(trip, "breaker tripped");
  assert.equal(trip.mode, "PAUSED");
  assert.equal(trip.quotesLive, false);
  assert.equal(report.pass.L2, true);
  const resumed = runner.log.find((e) => e.ts > trip.ts && e.mode === "RUNNING" && e.quotesLive);
  assert.ok(resumed, "quoting resumed");
  assert.ok(resumed.ts - trip.ts >= 10 * 60_000, "pause lasted at least 10 minutes");
});

test("a registry wallet trading against the book halts the system", async () => {
  const { runner, report } = await simulate({ seconds: 600, protocolTakerAtSec: [300] });
  assert.equal(report.pass.I1, false);
  const last = runner.log[runner.log.length - 1]!;
  assert.equal(last.mode, "HALTED");
  assert.equal(last.quotesLive, false);
});

test("injected tx failures pause quoting via the tx_failures breaker", async () => {
  const { store } = await simulate({ seconds: 1800, failureRate: 0.6 });
  assert.ok(store.trips.some((t) => t.trip.rule === "tx_failures"));
});

test("classifier matches the SQL view's rules", () => {
  const p = (a: string) => a.startsWith("P");
  assert.equal(classifyFill({ maker: "P1", taker: "P2" }, p), "self_trade");
  assert.equal(classifyFill({ maker: null, taker: "P2" }, p), "protocol_initiated");
  assert.equal(classifyFill({ maker: "X", taker: "P2" }, p), "protocol_initiated");
  assert.equal(classifyFill({ maker: "P1", taker: "X" }, p), "mm_provided");
  assert.equal(classifyFill({ maker: null, taker: "X" }, p), "organic");
});
