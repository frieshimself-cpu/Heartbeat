// Venue abstraction. The quoting engine places PASSIVE (post-only) resting
// orders on an order-book venue, so its fills always have an external
// counterparty. The only taker path is the bounded inventory rebalancer.

export type Side = "bid" | "ask";

export interface Quote {
  side: Side;
  price: number; // SOL per token
  size: number; // tokens
  level: number; // 0 = closest to mid
}

export interface Fill {
  signature: string;
  fillIndex: number;
  slot: number;
  ts: number; // ms
  marketId: string;
  maker: string | null; // null when the counterparty is an AMM pool
  taker: string;
  takerSide: Side; // "bid" = taker bought base
  price: number;
  baseQty: number;
  quoteSol: number;
}

export interface MarketSpec {
  id: string;
  tickSize: number; // min price increment (SOL)
  lotSize: number; // min size increment (tokens)
  minOrderSize: number; // tokens
}

export interface TxResult {
  ok: boolean;
  signature?: string;
  error?: string;
}

export interface Venue {
  spec(): MarketSpec;
  /** Replace all of our resting orders with `quotes`. Must be post-only with self-trade prevention. */
  replaceQuotes(quotes: Quote[]): Promise<TxResult>;
  cancelAll(): Promise<TxResult>;
  /** Taker swap used only by the rebalancer. `side` is OUR side: "ask" = sell base. */
  marketSwap(side: Side, size: number, maxSlippageBps: number): Promise<{ tx: TxResult; fill: Fill | null }>;
}

export interface PriceFeed {
  /** Current mid price and the time it was observed on-chain (ms). */
  mid(): Promise<{ mid: number; ts: number }>;
}

export interface Balances {
  baseQty: number; // tokens, including those locked in resting orders
  quoteSol: number; // SOL available for quoting, including locked; excludes fee reserve
  feeReserveSol: number; // SOL kept for transaction fees
}

export interface InventorySource {
  balances(): Promise<Balances>;
}
