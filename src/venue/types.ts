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
  ts: number; // ms
  side: Side; // side of OUR order
  price: number;
  size: number;
  maker: string;
  taker: string;
}

export interface MarketSpec {
  id: string;
  tickSize: number; // min price increment (SOL)
  lotSize: number; // min size increment (tokens)
  minOrderSize: number; // tokens
}

export interface Venue {
  spec(): MarketSpec;
  /** Replace all of our resting orders with `quotes`. Must be post-only with self-trade prevention. */
  replaceQuotes(quotes: Quote[]): Promise<void>;
  cancelAll(): Promise<void>;
  /** Taker swap used only by the rebalancer. Returns fill or null if rejected. */
  marketSwap(side: Side, size: number, maxSlippageBps: number): Promise<Fill | null>;
}
