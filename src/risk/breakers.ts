// Risk circuit breakers with explicit thresholds.
//
// States, most to least severe:
//   HALTED  all quotes cancelled, all automation stopped; manual reset only
//   PAUSED  quotes cancelled until `until`, then auto-resume
//   WIDEN   quoting continues with spreads multiplied
//   RUNNING normal
//
// Independently, `takerDisabled` blocks the rebalancer's market swaps.

export interface BreakerThresholds {
  // PnL (measured in SOL, mark-to-market, vs. inventory value at window start)
  hourlyDrawdownPausePct: number; // pause if 1h drawdown exceeds this
  hourlyDrawdownPauseMs: number;
  dailyDrawdownHaltPct: number; // halt if 24h drawdown exceeds this

  // Price
  priceMoveWindowMs: number;
  priceMoveWidenPct: number; // widen if |move| in window exceeds this
  priceMovePausePct: number; // pause if |move| in window exceeds this
  priceMovePauseMs: number;
  widenMultiplier: number;
  staleFeedMs: number; // pause quoting if no price update for this long

  // Inventory
  inventoryHaltDeviation: number; // halt if |ratio - target| exceeds this

  // Operations
  hotFeeReserveMinSol: number; // pause if hot wallet SOL for fees drops below this
  txFailureWindow: number; // last N transactions
  txFailurePausePct: number; // pause if failure rate in window exceeds this
  txFailurePauseMs: number;

  // Integrity
  selfTradeHalt: boolean; // any fill with protocol wallets on both sides → halt
  protocolTakerShareMaxPct: number; // disable rebalancer if protocol-initiated share of 24h volume exceeds this
}

export const DEFAULT_THRESHOLDS: BreakerThresholds = {
  hourlyDrawdownPausePct: 2,
  hourlyDrawdownPauseMs: 30 * 60_000,
  dailyDrawdownHaltPct: 5,

  priceMoveWindowMs: 60_000,
  priceMoveWidenPct: 8,
  priceMovePausePct: 15,
  priceMovePauseMs: 10 * 60_000,
  widenMultiplier: 2.5,
  staleFeedMs: 10_000,

  inventoryHaltDeviation: 0.3,

  hotFeeReserveMinSol: 0.05,
  txFailureWindow: 20,
  txFailurePausePct: 30,
  txFailurePauseMs: 5 * 60_000,

  selfTradeHalt: true,
  protocolTakerShareMaxPct: 10,
};

export interface RiskSnapshot {
  now: number;
  lastPriceUpdateAt: number;
  mid: number;
  midWindowStart: number; // mid at now - priceMoveWindowMs
  valueSol: number; // current mark-to-market inventory value
  valueSol1hAgo: number;
  valueSol24hAgo: number;
  inventoryDeviation: number; // ratio - target
  hotFeeReserveSol: number;
  recentTxOk: boolean[]; // most recent last
  selfTradeDetected: boolean;
  volume24h: { protocolInitiatedSol: number; totalSol: number };
}

export type BreakerMode = "RUNNING" | "WIDEN" | "PAUSED" | "HALTED";

export interface BreakerTrip {
  rule: string;
  mode: BreakerMode;
  value: number;
  threshold: number;
  until?: number;
}

export interface BreakerState {
  mode: BreakerMode;
  pausedUntil: number;
  spreadMultiplier: number;
  takerDisabled: boolean;
  trips: BreakerTrip[]; // trips from the latest evaluation (for logging / dashboard)
}

export const INITIAL_BREAKER_STATE: BreakerState = {
  mode: "RUNNING",
  pausedUntil: 0,
  spreadMultiplier: 1,
  takerDisabled: false,
  trips: [],
};

const pct = (a: number, b: number) => (b > 0 ? ((b - a) / b) * 100 : 0); // drop from b to a, in %

export function evaluateBreakers(prev: BreakerState, s: RiskSnapshot, t: BreakerThresholds = DEFAULT_THRESHOLDS): BreakerState {
  // HALTED is sticky until resetBreakers() is called by a human.
  if (prev.mode === "HALTED") return { ...prev, trips: [] };

  const trips: BreakerTrip[] = [];
  const pause = (rule: string, value: number, threshold: number, ms: number) =>
    trips.push({ rule, mode: "PAUSED", value, threshold, until: s.now + ms });

  // ── HALT rules ──
  if (t.selfTradeHalt && s.selfTradeDetected) trips.push({ rule: "self_trade", mode: "HALTED", value: 1, threshold: 0 });

  const dd24 = pct(s.valueSol, s.valueSol24hAgo);
  if (dd24 > t.dailyDrawdownHaltPct) trips.push({ rule: "drawdown_24h", mode: "HALTED", value: dd24, threshold: t.dailyDrawdownHaltPct });

  const absDev = Math.abs(s.inventoryDeviation);
  if (absDev > t.inventoryHaltDeviation)
    trips.push({ rule: "inventory_deviation", mode: "HALTED", value: absDev, threshold: t.inventoryHaltDeviation });

  // ── PAUSE rules ──
  const dd1 = pct(s.valueSol, s.valueSol1hAgo);
  if (dd1 > t.hourlyDrawdownPausePct) pause("drawdown_1h", dd1, t.hourlyDrawdownPausePct, t.hourlyDrawdownPauseMs);

  const move = s.midWindowStart > 0 ? (Math.abs(s.mid - s.midWindowStart) / s.midWindowStart) * 100 : 0;
  if (move > t.priceMovePausePct) pause("price_move", move, t.priceMovePausePct, t.priceMovePauseMs);

  const staleness = s.now - s.lastPriceUpdateAt;
  if (staleness > t.staleFeedMs) pause("stale_feed", staleness, t.staleFeedMs, 0); // resumes as soon as feed is fresh

  if (s.hotFeeReserveSol < t.hotFeeReserveMinSol) pause("fee_reserve", s.hotFeeReserveSol, t.hotFeeReserveMinSol, 0);

  const window = s.recentTxOk.slice(-t.txFailureWindow);
  if (window.length >= t.txFailureWindow) {
    const failPct = (window.filter((ok) => !ok).length / window.length) * 100;
    if (failPct > t.txFailurePausePct) pause("tx_failures", failPct, t.txFailurePausePct, t.txFailurePauseMs);
  }

  // ── WIDEN ──
  if (move > t.priceMoveWidenPct && move <= t.priceMovePausePct)
    trips.push({ rule: "price_move_widen", mode: "WIDEN", value: move, threshold: t.priceMoveWidenPct });

  // ── Taker kill-switch ──
  const share = s.volume24h.totalSol > 0 ? (s.volume24h.protocolInitiatedSol / s.volume24h.totalSol) * 100 : 0;
  const takerDisabled = share > t.protocolTakerShareMaxPct;
  if (takerDisabled) trips.push({ rule: "protocol_taker_share", mode: "RUNNING", value: share, threshold: t.protocolTakerShareMaxPct });

  // ── Resolve ──
  if (trips.some((x) => x.mode === "HALTED"))
    return { mode: "HALTED", pausedUntil: Infinity, spreadMultiplier: 1, takerDisabled: true, trips };

  const pauseUntil = Math.max(
    prev.mode === "PAUSED" ? prev.pausedUntil : 0,
    ...trips.filter((x) => x.mode === "PAUSED").map((x) => x.until ?? s.now),
  );
  const pausedNow = trips.some((x) => x.mode === "PAUSED") || pauseUntil > s.now;
  if (pausedNow) return { mode: "PAUSED", pausedUntil: Math.max(pauseUntil, s.now), spreadMultiplier: 1, takerDisabled: true, trips };

  if (trips.some((x) => x.mode === "WIDEN"))
    return { mode: "WIDEN", pausedUntil: 0, spreadMultiplier: t.widenMultiplier, takerDisabled, trips };

  return { mode: "RUNNING", pausedUntil: 0, spreadMultiplier: 1, takerDisabled, trips };
}

/** Manual reset after a HALT. Requires an operator id for the audit log. */
export function resetBreakers(operator: string): BreakerState & { resetBy: string } {
  if (!operator) throw new Error("operator id required to reset a HALT");
  return { ...INITIAL_BREAKER_STATE, resetBy: operator };
}

export function quotingAllowed(s: BreakerState): boolean {
  return s.mode === "RUNNING" || s.mode === "WIDEN";
}
