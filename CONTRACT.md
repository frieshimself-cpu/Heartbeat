# Contract (frozen)

The shapes are defined in `src/types.ts` (`Contract` and the sections it
references). The values are set in `src/config.ts`.

1. **LP ownership.** Protocol-owned liquidity in the PumpSwap pool, held by a
   registered `lp_owner` wallet. Positions change only by deposit or withdraw,
   never by swap.
2. **Maker-side quoting.** Every quote is post-only. The bounded rebalancer is
   the only taker path.
3. **Exposure caps.** Hard limits on token value held (wallets plus LP
   underlying), LP value, LP share of the pool, resting notional per side, and
   single-order notional.
4. **Priority fee ceiling.** Every transaction's priority fee is clamped to a
   per-compute-unit ceiling and a per-transaction maximum.
5. **Batched claims.** Creator fees are claimed in batched transactions. A
   claim is skipped while the batch total is below the claim threshold, unless
   the maximum interval has elapsed. Rewards below the dust floor are never
   claimed.
6. **Dashboard fields.** `DashboardSummary` publishes every item above, along
   with the registry, the volume split, claims, transfers, breaker events and
   inventory.

Build order: config.ts, pool.ts, quote.ts, inventory.ts, claims.ts, dashboard.ts.
