// Postgres implementation of Store, against db/schema.sql.
// Classification happens in the fills_classified view, so this store only
// writes raw facts.

import pg from "pg";
import type { Fill } from "../venue/types.ts";
import type { BreakerTrip } from "../risk/breakers.ts";
import type { InventorySnapshot, Store, Volume24h } from "./store.ts";

const iso = (ms: number) => new Date(ms).toISOString();

export class PgStore implements Store {
  constructor(private pool: pg.Pool) {}

  async insertFills(fills: Fill[]): Promise<void> {
    if (!fills.length) return;
    const cols = 11;
    const values: unknown[] = [];
    const rows = fills.map((f, i) => {
      values.push(
        f.signature, f.fillIndex, f.slot, iso(f.ts), f.marketId, f.maker, f.taker,
        f.takerSide, f.price.toString(), f.baseQty.toString(), f.quoteSol.toString(),
      );
      return `(${Array.from({ length: cols }, (_, j) => `$${i * cols + j + 1}`).join(",")})`;
    });
    await this.pool.query(
      `INSERT INTO fills (signature, fill_index, slot, block_time, market_id, maker, taker,
                          taker_side, price, base_qty, quote_qty_sol)
       VALUES ${rows.join(",")}
       ON CONFLICT (signature, fill_index) DO NOTHING`,
      values,
    );
  }

  async volume24h(marketId: string, now: number): Promise<Volume24h> {
    const { rows } = await this.pool.query(
      `SELECT COALESCE(SUM(quote_qty_sol), 0)::float8 AS total,
              COALESCE(SUM(quote_qty_sol) FILTER (WHERE classification IN ('protocol_initiated','self_trade')), 0)::float8 AS proto,
              COUNT(*) FILTER (WHERE classification = 'self_trade')::int AS self_trades
         FROM fills_classified
        WHERE market_id = $1 AND block_time > $2::timestamptz - interval '24 hours'`,
      [marketId, iso(now)],
    );
    const r = rows[0];
    return { totalSol: r.total, protocolInitiatedSol: r.proto, selfTradeCount: r.self_trades };
  }

  async recordBreakerTrips(marketId: string, ts: number, trips: BreakerTrip[]): Promise<void> {
    for (const t of trips) {
      await this.pool.query(
        `INSERT INTO breaker_events (at, market_id, rule, mode, value, threshold, until_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [iso(ts), marketId, t.rule, t.mode, Number.isFinite(t.value) ? t.value : 0, t.threshold,
         t.until !== undefined && Number.isFinite(t.until) ? iso(t.until) : null],
      );
    }
  }

  async recordSnapshot(s: InventorySnapshot): Promise<void> {
    await this.pool.query(
      `INSERT INTO inventory_snapshots (taken_at, wallet, market_id, base_qty, quote_sol, mid, deviation, band)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (taken_at, wallet) DO NOTHING`,
      [iso(s.ts), s.wallet, s.marketId, s.baseQty, s.quoteSol, s.mid, s.deviation.toFixed(5), s.band],
    );
  }

  async recordClaim(c: { signature: string; sol: number; destination: string; reason: string; ts: number }): Promise<void> {
    await this.pool.query(
      `INSERT INTO fee_claims (signature, claimed_at, sol, destination, reason)
       VALUES ($1, $2, $3, $4, $5) ON CONFLICT (signature) DO NOTHING`,
      [c.signature, iso(c.ts), c.sol, c.destination, c.reason],
    );
  }

  async recordTransfer(t: { signature: string; ts: number; from: string; to: string; sol: number; kind: "top_up" | "sweep" | "manual_cold" }): Promise<void> {
    await this.pool.query(
      `INSERT INTO treasury_transfers (signature, sent_at, from_address, to_address, sol, kind)
       VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (signature) DO NOTHING`,
      [t.signature, iso(t.ts), t.from, t.to, t.sol, t.kind],
    );
  }
}
