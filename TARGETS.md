# Engineering targets

Fixed for the rest of the build. Audited at the end against logs, the
dashboard views in `db/schema.sql`, and the test suite.

"While RUNNING" means time when the circuit breaker is in RUNNING or WIDEN.

## Integrity (hard limits: any miss fails the audit)

| ID | Target | Measured by |
|----|--------|-------------|
| I1 | Self-trade fills = 0 | `volume_daily.self_trade_count` |
| I2 | Protocol-initiated volume ≤ 10% of rolling 24h volume | `volume_24h` |
| I3 | 100% of protocol wallets are in the registry before their first fill | `wallet_registry.published_at` vs first `fills.block_time` |
| I4 | 100% of fills on tracked markets are indexed and classified | indexer vs. on-chain transaction count |
| I5 | No automated transfer to an address outside the registry | `treasury_transfers` (enforced in code) |

## Market quality

| ID | Target | Measured by |
|----|--------|-------------|
| Q1 | Both sides quoted ≥ 95% of the time while RUNNING | quote log |
| Q2 | Median level-0 spread ≤ 80 bps in normal volatility | quote log |
| Q3 | ≥ 2 SOL of depth per side within 2% of mid while RUNNING, given ≥ 4 SOL of inventory per side | quote log |
| Q4 | Inventory within the 15% band ≥ 90% of the time | `inventory_snapshots.deviation` |

## Latency and operations

| ID | Target | Measured by |
|----|--------|-------------|
| L1 | Re-quote within 2 s of a mid move > 10 bps (p95) | quote log |
| L2 | All quotes cancelled within 2 s of a PAUSE or HALT trip | `breaker_events` vs. cancel transactions |
| L3 | Transaction success rate ≥ 90% (the breaker pauses below 70%) | transaction log |
| L4 | Claimable fees ≥ 0.01 SOL never sit unclaimed > 60 min, except during backoff | `fee_claims` |
| L5 | Claim transaction cost < 1% of SOL claimed | `fee_claims` vs. transaction fees |
| L6 | Dashboard data ≤ 60 s behind the chain | indexer lag metric |

## Risk

| ID | Target | Measured by |
|----|--------|-------------|
| R1 | 24h drawdown never exceeds 5% (the breaker halts at the threshold) | `inventory_snapshots.value_sol` |
| R2 | Rebalancer ≤ 2 SOL per swap and ≤ 10 SOL per 24h | transaction log |

## Build

| ID | Target |
|----|--------|
| B1 | Tests and typecheck pass on every commit |
| B2 | Every breaker rule and band transition has a unit test |
| B3 | Every adapter (venue, fee source, indexer) has a paper or mock implementation and an integration test |

Volume per SOL of fees is not a target. Volume comes from counterparties.
