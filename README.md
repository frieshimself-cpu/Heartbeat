# Heartbeat MM

Market maker for HRTBT: two-sided passive quotes, inventory bands, a bounded
rebalancer, a creator-fee claim loop, circuit breakers, and a public disclosure
schema.

| # | Part | File |
|---|------|------|
| 1 | Wallet architecture (tiers, keystore, funding path) | `src/wallets/architecture.ts`, `src/wallets/keystore.ts` |
| 2 | Quoting engine (bands, spread, size per level) + rebalancer | `src/quoting/engine.ts` |
| 3 | Creator-fee claim loop | `src/rewards/claimLoop.ts` |
| 4 | Circuit breakers | `src/risk/breakers.ts` |
| 5 | Disclosure dashboard schema | `db/schema.sql` |

## Design rules

- **Quotes are passive.** The engine posts post-only resting orders on an
  order-book venue, so every quote fill has an external counterparty. A bid
  never crosses our own best ask.
- **One taker path.** The rebalancer only fires past the hard inventory band,
  after a 15-minute cooldown. It only moves inventory back to the outer band
  edge, and it's capped at 2 SOL per swap and 10 SOL per day.
- **Self-trades halt the system.** Any fill with registry wallets on both
  sides trips a HALT that only a human can reset.
- **Protocol-initiated share is capped.** If rebalancer volume goes above 10%
  of 24h volume, taker swaps are disabled.
- **Claimed fees go to the warm treasury.** From there, the funding policy
  tops up hot wallets within per-transfer and per-day caps.
- **Every wallet is in the registry before it trades.** The dashboard
  classifies each fill as `organic`, `mm_provided`, `protocol_initiated` or
  `self_trade`.

## Simulation

`src/sim/simulate.ts` runs the real runner, breakers and store against a paper
venue with simulated order flow (external takers arrive with probability
decaying exponentially in our quote's distance from mid). `npm run sim` prints
the target report from `TARGETS.md`.

## Not yet implemented

- Live `Venue` adapter (order-book quotes + AMM rebalancer swaps)
- Live `FeeSource` adapter (Pump.fun / PumpSwap creator-fee claim)
- Postgres `Store` and the chain indexer
- Process entry point wiring runner, claim loop and funding

## Run

```bash
npm install
npm test
npm run typecheck
npm run sim
```

## Risks

_To be filled in at the end of the build._
