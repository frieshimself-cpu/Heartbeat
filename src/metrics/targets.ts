// Computes the TARGETS.md metrics from the quote log and the store.
// The same function is used by tests (simulation) and by the end-of-build audit.

import type { QuoteLogEntry } from "../main/runner.ts";
import type { InventorySnapshot, Volume24h } from "../indexer/store.ts";

export interface TargetReport {
  I1_selfTradeCount: number;
  I2_protocolInitiatedPct: number;
  Q1_bothSidesPct: number;
  Q2_medianL0SpreadBps: number | null;
  Q3_depthOkPct: number | null; // % of qualifying ticks meeting depth; target is every one. null if none qualified
  Q4_inBandPct: number;
  L1_requoteP95Ms: number | null;
  L2_cancelMaxMs: number | null;
  L3_txSuccessPct: number | null;
  /** true = met, false = missed, null = not measurable from this data. */
  pass: Record<string, boolean | null>;
}

const running = (e: QuoteLogEntry) => e.mode === "RUNNING" || e.mode === "WIDEN";

function pctl(xs: number[], p: number): number | null {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)]!;
}

export function computeTargets(log: QuoteLogEntry[], snapshots: InventorySnapshot[], vol: Volume24h): TargetReport {
  const run = log.filter(running);
  const both = run.filter((e) => e.bestBid !== null && e.bestAsk !== null);
  const spreads = both.map((e) => ((e.bestAsk! - e.bestBid!) / e.mid) * 1e4);
  const qualified = run.filter((e) => e.sideInventorySol.bid >= 4 && e.sideInventorySol.ask >= 4);
  const depthOk = qualified.filter((e) => e.bidDepthSol2pct >= 2 && e.askDepthSol2pct >= 2);
  const requoteLat = log.filter((e) => e.requoteReason === "mid_move").map((e) => e.ts - e.midTs);

  // L2: for each trip, time until the first tick with no live quotes.
  const cancelLat: number[] = [];
  log.forEach((e, i) => {
    if (e.tripTs === null) return;
    const done = log.slice(i).find((x) => !x.quotesLive);
    cancelLat.push(done ? done.ts - e.tripTs : Infinity);
  });

  const txs = log.filter((e) => e.txOk !== null);
  const r: Omit<TargetReport, "pass"> = {
    I1_selfTradeCount: vol.selfTradeCount,
    I2_protocolInitiatedPct: vol.totalSol > 0 ? (vol.protocolInitiatedSol / vol.totalSol) * 100 : 0,
    Q1_bothSidesPct: run.length ? (both.length / run.length) * 100 : 0,
    Q2_medianL0SpreadBps: pctl(spreads, 50),
    Q3_depthOkPct: qualified.length ? (depthOk.length / qualified.length) * 100 : null,
    Q4_inBandPct: snapshots.length ? (snapshots.filter((s) => Math.abs(s.deviation) < 0.15).length / snapshots.length) * 100 : 0,
    L1_requoteP95Ms: pctl(requoteLat, 95),
    L2_cancelMaxMs: cancelLat.length ? Math.max(...cancelLat) : null,
    L3_txSuccessPct: txs.length ? (txs.filter((e) => e.txOk).length / txs.length) * 100 : null,
  };
  return {
    ...r,
    pass: {
      I1: r.I1_selfTradeCount === 0,
      I2: r.I2_protocolInitiatedPct <= 10,
      Q1: r.Q1_bothSidesPct >= 95,
      Q2: r.Q2_medianL0SpreadBps !== null && r.Q2_medianL0SpreadBps <= 80,
      Q3: r.Q3_depthOkPct === null ? null : r.Q3_depthOkPct === 100,
      Q4: r.Q4_inBandPct >= 90,
      L1: r.L1_requoteP95Ms === null ? null : r.L1_requoteP95Ms <= 2_000,
      L2: r.L2_cancelMaxMs === null ? null : r.L2_cancelMaxMs <= 2_000,
      L3: r.L3_txSuccessPct === null ? null : r.L3_txSuccessPct >= 90,
    },
  };
}
