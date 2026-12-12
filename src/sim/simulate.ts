// Deterministic simulation: paper venue + random external order flow + the
// real runner, breakers and store. Used by the integration test and by
// `npm run sim` to produce a target report.

import { PaperVenue } from "../venue/paper.ts";
import { MemoryStore, type Store } from "../indexer/store.ts";
import { WalletRegistry } from "../wallets/architecture.ts";
import { MarketMakerRunner, DEFAULT_RUNNER_CONFIG } from "../main/runner.ts";
import { computeTargets, type TargetReport } from "../metrics/targets.ts";

export interface SimOptions {
  seconds: number;
  seed: number;
  startMid: number;
  sideInventorySol: number; // SOL value placed on each side at start
  stepVolBps: number; // per-second stdev of mid moves
  // External flow hitting our book follows the standard exponential intensity
  // model: P(taker arrives on a side per second) = flowA * exp(-flowKappa * distanceBps / 100),
  // where distance is our best quote's distance from mid on that side.
  flowA: number;
  flowKappa: number;
  noQuoteDistanceBps: number; // distance used when we have no quote on a side (external liquidity only)
  backgroundProbPerSec: number; // organic flow that trades only with the AMM pool
  takeMaxSol: number; // max external order notional
  externalImpactBpsPerSol: number; // mid move caused by external flow
  shocks?: { atSec: number; movePct: number }[];
  protocolTakerAtSec?: number[]; // a registry wallet takes from the book (should HALT)
  failureRate?: number;
  store?: (registry: WalletRegistry) => Store; // defaults to MemoryStore
}

export const DEFAULT_SIM: SimOptions = {
  seconds: 2 * 3600,
  seed: 42,
  startMid: 0.00002,
  sideInventorySol: 6,
  stepVolBps: 3,
  flowA: 0.27,
  flowKappa: 1.5,
  noQuoteDistanceBps: 150,
  backgroundProbPerSec: 0.05,
  takeMaxSol: 0.3,
  externalImpactBpsPerSol: 20,
};

// Small fast PRNG so runs are reproducible.
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const gauss = (rand: () => number) => Math.sqrt(-2 * Math.log(1 - rand())) * Math.cos(2 * Math.PI * rand());

// Fixed, valid addresses for the simulation (derived from constant seeds; no funds).
export const SIM_WALLETS = {
  maker: "2mMDG6gYfnBTNjvZVM2QGCLkXQpeETY9uEfksnsmuX6Y",
  treasury: "HojugfzQZNNZVX7Ln5JWTSVu6Z6VhyJTLsiJ7vV1a2HD",
  cold: "D2RGSD4paRbDANmHeUC2L9Ljaon7vXy6HzaNeHnoQ7Tg",
  pool: "J1byMTvVaoAEKuyAWt8iqj2Mj4uaBWLdgiv6wLZ3XZm5",
};

export async function simulate(opts: Partial<SimOptions> = {}) {
  const o: SimOptions = { ...DEFAULT_SIM, ...opts };
  const rand = mulberry32(o.seed);
  let clock = 1_700_000_000_000;
  const now = () => clock;

  const registry = new WalletRegistry([
    { address: SIM_WALLETS.maker, label: "maker #1", tier: "hot", role: "maker", market: "sim", publishedAt: "2026-12-01T00:00:00Z" },
    { address: SIM_WALLETS.treasury, label: "treasury", tier: "warm", role: "treasury", publishedAt: "2026-12-01T00:00:00Z" },
    { address: SIM_WALLETS.cold, label: "cold reserve", tier: "cold", role: "reserve", publishedAt: "2026-12-01T00:00:00Z" },
  ]);
  const memory = new MemoryStore(registry);
  const store: Store = o.store ? o.store(registry) : memory;
  const venue = new PaperVenue({
    spec: { id: "sim", tickSize: 1e-11, lotSize: 1, minOrderSize: 100 },
    owner: SIM_WALLETS.maker,
    pool: SIM_WALLETS.pool,
    mid: o.startMid,
    baseQty: o.sideInventorySol / o.startMid,
    quoteSol: o.sideInventorySol,
    feeReserveSol: 1,
    txFeeSol: 0.000_01,
    ammImpactBpsPerSol: 30,
    failureRate: o.failureRate ?? 0,
    rand,
    now,
  });
  const runner = new MarketMakerRunner(
    { ...DEFAULT_RUNNER_CONFIG, marketId: "sim", makerWallet: SIM_WALLETS.maker },
    { venue, price: venue, inventory: venue, store, now },
  );

  let indexed = 0;
  const shocks = new Map((o.shocks ?? []).map((s) => [s.atSec, s.movePct]));
  const protocolTakes = new Set(o.protocolTakerAtSec ?? []);

  for (let sec = 0; sec < o.seconds; sec++) {
    clock += 1000;
    const { mid } = await venue.mid();
    let next = mid * Math.exp((gauss(rand) * o.stepVolBps) / 1e4);
    const shock = shocks.get(sec);
    if (shock !== undefined) next *= 1 + shock / 100;
    venue.setMid(next);

    const book = venue.restingOrders();
    for (const side of ["bid", "ask"] as const) {
      // A taker "bid" (buy) hits our asks.
      const ours = book.filter((q) => q.side === (side === "bid" ? "ask" : "bid")).map((q) => q.price);
      const best = ours.length ? (side === "bid" ? Math.min(...ours) : Math.max(...ours)) : null;
      const distBps = best === null ? o.noQuoteDistanceBps : (Math.abs(best - next) / next) * 1e4;
      if (rand() < o.flowA * Math.exp((-o.flowKappa * distBps) / 100)) {
        const notional = rand() * o.takeMaxSol;
        const { mid: m } = await venue.mid();
        const limit = side === "bid" ? m * 1.03 : m * 0.97;
        venue.externalTake(`Trader${Math.floor(rand() * 1e6)}`, side, notional / m, limit);
        venue.setMid(m * (1 + ((side === "bid" ? 1 : -1) * o.externalImpactBpsPerSol * notional) / 1e4));
      }
    }
    if (rand() < o.backgroundProbPerSec) {
      // Organic flow with a tight limit that only the pool fills.
      const side = rand() < 0.5 ? "bid" : "ask";
      const notional = rand() * o.takeMaxSol;
      const { mid: m } = await venue.mid();
      venue.externalTake(`Organic${Math.floor(rand() * 1e6)}`, side, notional / m, m);
      venue.setMid(m * (1 + ((side === "bid" ? 1 : -1) * o.externalImpactBpsPerSol * notional) / 1e4));
    }
    if (protocolTakes.has(sec)) {
      const { mid: m } = await venue.mid();
      venue.externalTake(SIM_WALLETS.treasury, "bid", 0.1 / m, m * 1.05);
    }

    // Indexer: push new venue fills (ours and external) into the store.
    await store.insertFills(venue.fills.slice(indexed));
    indexed = venue.fills.length;

    await runner.tick();
  }

  const vol = await store.volume24h("sim", now());
  // MemoryStore is always fed too, so reports work whatever the primary store is.
  if (o.store) {
    await memory.insertFills(venue.fills);
    for (const e of runner.log) memory.snapshots.push({ ts: e.ts, wallet: SIM_WALLETS.maker, marketId: "sim", baseQty: 0, quoteSol: 0, mid: e.mid, deviation: 0, band: e.band ?? "STOP" });
  }
  const report: TargetReport = computeTargets(runner.log, memory.snapshots, vol);
  return { report, runner, store: memory, primary: store, venue, registry, vol, end: now(), split: memory.byClassification() };
}

// CLI: `npm run sim`
if (import.meta.url === `file://${process.argv[1]}`) {
  simulate().then(({ report, split, runner }) => {
    console.log(JSON.stringify({ report, volumeSplitSol: split, ticks: runner.log.length }, null, 2));
  });
}
