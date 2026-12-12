// Runs only when PG_TEST_URL points at an empty, disposable Postgres database.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import pg from "pg";
import { PgStore } from "../src/indexer/pgStore.ts";
import { MemoryStore } from "../src/indexer/store.ts";
import { simulate, SIM_WALLETS } from "../src/sim/simulate.ts";

const url = process.env.PG_TEST_URL;

test("PgStore matches MemoryStore classification and 24h volume", { skip: !url && "PG_TEST_URL not set" }, async () => {
  const pool = new pg.Pool({ connectionString: url });
  try {
    await pool.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
    await pool.query("DROP ROLE IF EXISTS dashboard_reader");
    await pool.query(readFileSync(new URL("../db/schema.sql", import.meta.url), "utf8"));
    await pool.query("INSERT INTO markets VALUES ('sim','paper','mint','So11111111111111111111111111111111111111112')");
    for (const [label, address, tier, role] of [
      ["maker #1", SIM_WALLETS.maker, "hot", "maker"],
      ["treasury", SIM_WALLETS.treasury, "warm", "treasury"],
      ["cold reserve", SIM_WALLETS.cold, "cold", "reserve"],
    ]) {
      await pool.query(
        "INSERT INTO wallet_registry(address,label,tier,role,market_id) VALUES ($1,$2,$3,$4,$5)",
        [address, label, tier, role, role === "maker" ? "sim" : null],
      );
    }

    // Include a self-trade so every classification is exercised.
    const res = await simulate({ seconds: 900, protocolTakerAtSec: [600], store: () => new PgStore(pool) });
    const mem = await res.store.volume24h("sim", res.end);
    const db = res.vol;
    assert.equal(db.selfTradeCount, mem.selfTradeCount);
    assert.ok(db.selfTradeCount > 0);
    assert.ok(Math.abs(db.totalSol - mem.totalSol) < 1e-6, `${db.totalSol} vs ${mem.totalSol}`);
    assert.ok(Math.abs(db.protocolInitiatedSol - mem.protocolInitiatedSol) < 1e-6);

    const { rows } = await pool.query("SELECT count(*)::int n FROM breaker_events WHERE rule = 'self_trade'");
    assert.ok(rows[0].n > 0);
    const snaps = await pool.query("SELECT count(*)::int n FROM inventory_snapshots");
    assert.equal(snaps.rows[0].n, 900);
  } finally {
    await pool.end();
  }
});
