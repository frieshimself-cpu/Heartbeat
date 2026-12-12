// Fill classification (mirrors the fills_classified view in db/schema.sql)
// and the Store interface the runner and indexer write to.

import type { Fill } from "../venue/types.ts";
import type { WalletRegistry } from "../wallets/architecture.ts";
import type { BreakerTrip } from "../risk/breakers.ts";
import type { Band } from "../quoting/engine.ts";

export type Classification = "organic" | "mm_provided" | "protocol_initiated" | "self_trade";

export function classifyFill(f: Pick<Fill, "maker" | "taker">, isProtocol: (a: string) => boolean): Classification {
  const takerP = isProtocol(f.taker);
  const makerP = f.maker !== null && isProtocol(f.maker);
  if (takerP && makerP) return "self_trade";
  if (takerP) return "protocol_initiated";
  if (makerP) return "mm_provided";
  return "organic";
}

export interface Volume24h {
  totalSol: number;
  protocolInitiatedSol: number; // includes self_trade
  selfTradeCount: number;
}

export interface InventorySnapshot {
  ts: number;
  wallet: string;
  marketId: string;
  baseQty: number;
  quoteSol: number;
  mid: number;
  deviation: number;
  band: Band;
}

export interface Store {
  insertFills(fills: Fill[]): Promise<void>; // idempotent on (signature, fillIndex)
  volume24h(marketId: string, now: number): Promise<Volume24h>;
  recordBreakerTrips(marketId: string, ts: number, trips: BreakerTrip[]): Promise<void>;
  recordSnapshot(s: InventorySnapshot): Promise<void>;
}

/** In-memory store for tests and dry runs. */
export class MemoryStore implements Store {
  readonly fills = new Map<string, Fill & { classification: Classification }>();
  readonly trips: { marketId: string; ts: number; trip: BreakerTrip }[] = [];
  readonly snapshots: InventorySnapshot[] = [];

  constructor(private registry: WalletRegistry) {}

  async insertFills(fills: Fill[]): Promise<void> {
    for (const f of fills) {
      const key = `${f.signature}:${f.fillIndex}`;
      if (!this.fills.has(key)) {
        this.fills.set(key, { ...f, classification: classifyFill(f, (a) => this.registry.get(a) !== undefined) });
      }
    }
  }

  async volume24h(marketId: string, now: number): Promise<Volume24h> {
    const v: Volume24h = { totalSol: 0, protocolInitiatedSol: 0, selfTradeCount: 0 };
    for (const f of this.fills.values()) {
      if (f.marketId !== marketId || f.ts <= now - 86_400_000) continue;
      v.totalSol += f.quoteSol;
      if (f.classification === "protocol_initiated" || f.classification === "self_trade") v.protocolInitiatedSol += f.quoteSol;
      if (f.classification === "self_trade") v.selfTradeCount++;
    }
    return v;
  }

  async recordBreakerTrips(marketId: string, ts: number, trips: BreakerTrip[]): Promise<void> {
    for (const trip of trips) this.trips.push({ marketId, ts, trip });
  }

  async recordSnapshot(s: InventorySnapshot): Promise<void> {
    this.snapshots.push(s);
  }

  byClassification(): Record<Classification, number> {
    const out: Record<Classification, number> = { organic: 0, mm_provided: 0, protocol_initiated: 0, self_trade: 0 };
    for (const f of this.fills.values()) out[f.classification] += f.quoteSol;
    return out;
  }
}
