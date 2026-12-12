-- Disclosure dashboard schema (PostgreSQL 14+).
-- Everything here is meant to be publicly readable; nothing secret is stored.

CREATE TYPE wallet_tier AS ENUM ('cold', 'warm', 'hot');
CREATE TYPE wallet_role AS ENUM ('treasury', 'maker', 'fee_claimer', 'reserve');
CREATE TYPE order_side  AS ENUM ('bid', 'ask');
CREATE TYPE breaker_mode AS ENUM ('RUNNING', 'WIDEN', 'PAUSED', 'HALTED');

-- ── Public wallet registry ────────────────────────────────────────────────
CREATE TABLE wallet_registry (
  address       TEXT PRIMARY KEY CHECK (length(address) BETWEEN 32 AND 44),
  label         TEXT NOT NULL,
  tier          wallet_tier NOT NULL,
  role          wallet_role NOT NULL,
  market_id     TEXT,
  published_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  retired_at    TIMESTAMPTZ,
  CHECK (role <> 'maker' OR market_id IS NOT NULL)
);

-- A registry wallet counts as protocol for ALL of its activity, including any
-- before publication or after retirement, so history can't be reclassified
-- as organic. Publish a wallet in the registry BEFORE it trades.
CREATE FUNCTION is_protocol(addr TEXT) RETURNS BOOLEAN
LANGUAGE sql STABLE AS $$
  SELECT EXISTS (SELECT 1 FROM wallet_registry WHERE address = addr)
$$;

-- ── Markets ───────────────────────────────────────────────────────────────
CREATE TABLE markets (
  market_id   TEXT PRIMARY KEY,
  venue       TEXT NOT NULL,          -- e.g. 'openbook_v2', 'pumpswap'
  base_mint   TEXT NOT NULL,
  quote_mint  TEXT NOT NULL
);

-- ── Every fill on every tracked market, ours or not ───────────────────────
-- Indexed from chain; one row per fill (a tx can have several).
CREATE TABLE fills (
  signature        TEXT NOT NULL,
  fill_index       INT  NOT NULL,
  slot             BIGINT NOT NULL,
  block_time       TIMESTAMPTZ NOT NULL,
  market_id        TEXT NOT NULL REFERENCES markets(market_id),
  maker            TEXT,              -- NULL for AMM swaps (pool is counterparty)
  taker            TEXT NOT NULL,
  taker_side       order_side NOT NULL, -- 'bid' = taker bought base
  price            NUMERIC(38, 18) NOT NULL,
  base_qty         NUMERIC(38, 9)  NOT NULL CHECK (base_qty > 0),
  quote_qty_sol    NUMERIC(38, 9)  NOT NULL CHECK (quote_qty_sol > 0),
  PRIMARY KEY (signature, fill_index)
);
CREATE INDEX fills_market_time ON fills (market_id, block_time);
CREATE INDEX fills_maker ON fills (maker);
CREATE INDEX fills_taker ON fills (taker);

-- Classification of each fill. Computed in a view (not stored) so that a
-- registry change is reflected everywhere immediately.
--   organic            : no protocol wallet on either side
--   mm_provided        : protocol maker, external taker (organic demand filled by our quotes)
--   protocol_initiated : protocol taker, external maker or AMM pool (rebalancer swaps)
--   self_trade         : protocol wallet on both sides (must be zero; trips HALT)
CREATE VIEW fills_classified AS
SELECT f.*,
       CASE
         WHEN is_protocol(f.taker) AND f.maker IS NOT NULL AND is_protocol(f.maker) THEN 'self_trade'
         WHEN is_protocol(f.taker)                                                 THEN 'protocol_initiated'
         WHEN f.maker IS NOT NULL AND is_protocol(f.maker)                         THEN 'mm_provided'
         ELSE 'organic'
       END AS classification
FROM fills f;

-- Headline split used by the dashboard, per market per day.
CREATE VIEW volume_daily AS
SELECT market_id,
       date_trunc('day', block_time) AS day,
       SUM(quote_qty_sol)                                                         AS total_sol,
       SUM(quote_qty_sol) FILTER (WHERE classification = 'organic')               AS organic_sol,
       SUM(quote_qty_sol) FILTER (WHERE classification = 'mm_provided')           AS mm_provided_sol,
       SUM(quote_qty_sol) FILTER (WHERE classification = 'protocol_initiated')    AS protocol_initiated_sol,
       SUM(quote_qty_sol) FILTER (WHERE classification = 'self_trade')            AS self_trade_sol,
       COUNT(*) FILTER (WHERE classification = 'self_trade')                      AS self_trade_count,
       ROUND(100.0 * COALESCE(SUM(quote_qty_sol) FILTER (WHERE classification IN ('protocol_initiated','self_trade')), 0)
             / NULLIF(SUM(quote_qty_sol), 0), 2)                                  AS protocol_initiated_pct
FROM fills_classified
GROUP BY 1, 2;

-- Rolling 24h, read by the circuit breaker (protocol_taker_share rule).
CREATE VIEW volume_24h AS
SELECT market_id,
       SUM(quote_qty_sol) AS total_sol,
       COALESCE(SUM(quote_qty_sol) FILTER (WHERE classification IN ('protocol_initiated','self_trade')), 0) AS protocol_initiated_sol,
       COUNT(*) FILTER (WHERE classification = 'self_trade') AS self_trade_count
FROM fills_classified
WHERE block_time > now() - interval '24 hours'
GROUP BY 1;

-- ── Creator-fee claims ────────────────────────────────────────────────────
CREATE TABLE fee_claims (
  signature     TEXT PRIMARY KEY,
  claimed_at    TIMESTAMPTZ NOT NULL,
  sol           NUMERIC(38, 9) NOT NULL CHECK (sol > 0),
  destination   TEXT NOT NULL REFERENCES wallet_registry(address),
  reason        TEXT NOT NULL CHECK (reason IN ('threshold', 'max_interval', 'manual'))
);

-- ── Internal transfers between registry wallets (funding path) ───────────
CREATE TABLE treasury_transfers (
  signature     TEXT PRIMARY KEY,
  sent_at       TIMESTAMPTZ NOT NULL,
  from_address  TEXT NOT NULL REFERENCES wallet_registry(address),
  to_address    TEXT NOT NULL REFERENCES wallet_registry(address),
  sol           NUMERIC(38, 9) NOT NULL CHECK (sol > 0),
  kind          TEXT NOT NULL CHECK (kind IN ('top_up', 'sweep', 'manual_cold'))
);

-- ── Inventory snapshots (for PnL and inventory-band charts) ───────────────
CREATE TABLE inventory_snapshots (
  taken_at        TIMESTAMPTZ NOT NULL,
  wallet          TEXT NOT NULL REFERENCES wallet_registry(address),
  market_id       TEXT REFERENCES markets(market_id),
  base_qty        NUMERIC(38, 9) NOT NULL,
  quote_sol       NUMERIC(38, 9) NOT NULL,
  mid             NUMERIC(38, 18),
  value_sol       NUMERIC(38, 9) GENERATED ALWAYS AS (quote_sol + base_qty * COALESCE(mid, 0)) STORED,
  deviation       NUMERIC(8, 5),     -- inventory ratio minus target
  band            TEXT CHECK (band IN ('NORMAL', 'SKEWED', 'ONE_SIDED', 'STOP')),
  PRIMARY KEY (taken_at, wallet)
);

-- ── Circuit breaker log ───────────────────────────────────────────────────
CREATE TABLE breaker_events (
  id          BIGSERIAL PRIMARY KEY,
  at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  market_id   TEXT REFERENCES markets(market_id),
  rule        TEXT NOT NULL,
  mode        breaker_mode NOT NULL,
  value       NUMERIC NOT NULL,
  threshold   NUMERIC NOT NULL,
  until_at    TIMESTAMPTZ,
  reset_by    TEXT                    -- set on manual HALT reset
);

-- ── Published parameters (spread, bands, thresholds), versioned ───────────
CREATE TABLE published_params (
  version       INT PRIMARY KEY,
  effective_at  TIMESTAMPTZ NOT NULL,
  quoting       JSONB NOT NULL,
  rebalance     JSONB NOT NULL,
  breakers      JSONB NOT NULL,
  claims        JSONB NOT NULL
);

-- Read-only role for the public dashboard API.
CREATE ROLE dashboard_reader NOLOGIN;
GRANT SELECT ON wallet_registry, markets, fills, fills_classified, volume_daily, volume_24h,
               fee_claims, treasury_transfers, inventory_snapshots, breaker_events, published_params
  TO dashboard_reader;
