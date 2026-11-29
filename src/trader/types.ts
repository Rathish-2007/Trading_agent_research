// SPDX-License-Identifier: Apache-2.0
/**
 * Shared shapes for the Kite trader: candles, quotes, orders, positions, and the broker every part of
 * the trader talks to. The live Kite broker and the paper broker both implement `Broker`, so the
 * strategy, risk guard and engine never know which one they are driving.
 */

export type Exchange = "NSE" | "BSE";
export type Side = "BUY" | "SELL";
/** MIS: intraday (squared off the same day). CNC: delivery (held overnight). */
export type Product = "MIS" | "CNC";
export type OrderType = "MARKET" | "LIMIT" | "SL" | "SL-M";
export type Interval =
  | "minute"
  | "3minute"
  | "5minute"
  | "10minute"
  | "15minute"
  | "30minute"
  | "60minute"
  | "day";

/** Each interval's length in milliseconds. */
export const INTERVAL_MS: Record<Interval, number> = {
  minute: 60_000,
  "3minute": 180_000,
  "5minute": 300_000,
  "10minute": 600_000,
  "15minute": 900_000,
  "30minute": 1_800_000,
  "60minute": 3_600_000,
  day: 86_400_000,
};

/** One candle. `time` is the candle's start, in epoch milliseconds. */
export type Candle = {
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
};

export type Instrument = {
  token: number;
  symbol: string;
  exchange: Exchange;
  tickSize: number;
  lotSize: number;
  name: string;
};

export type OrderRequest = {
  symbol: string;
  exchange: Exchange;
  side: Side;
  quantity: number;
  product: Product;
  type: OrderType;
  /** The limit price, for LIMIT and SL orders. */
  price?: number;
  /** The trigger price, for SL and SL-M orders. */
  trigger?: number;
  /** A short tag (at most 20 characters) so the bot's own orders can be recognised. */
  tag?: string;
};

export type OrderStatus = "OPEN" | "TRIGGER_PENDING" | "COMPLETE" | "CANCELLED" | "REJECTED" | "PENDING";

export type Order = {
  id: string;
  symbol: string;
  exchange: Exchange;
  side: Side;
  type: OrderType;
  product: Product;
  quantity: number;
  filled: number;
  averagePrice: number;
  price: number;
  trigger: number;
  status: OrderStatus;
  message?: string;
  tag?: string;
  time: number;
};

export type Position = {
  symbol: string;
  exchange: Exchange;
  product: Product;
  /** Net quantity: positive is long. */
  quantity: number;
  averagePrice: number;
  lastPrice: number;
  pnl: number;
};

export type Holding = {
  symbol: string;
  exchange: Exchange;
  quantity: number;
  averagePrice: number;
  lastPrice: number;
  pnl: number;
};

export type Funds = {
  /** Cash the broker says can be used for new trades now. */
  available: number;
  /** Margin already in use. */
  used: number;
};

/** Where prices and candles come from. */
export interface MarketData {
  /** Last traded prices, keyed by symbol. */
  ltp(symbols: readonly string[], exchange: Exchange): Promise<Map<string, number>>;
  /** Candles between two instants (epoch ms), oldest first. */
  candles(
    symbol: string,
    exchange: Exchange,
    interval: Interval,
    from: number,
    to: number,
  ): Promise<Candle[]>;
  instrument(symbol: string, exchange: Exchange): Promise<Instrument>;
}

/** Where orders go. */
export interface Broker extends MarketData {
  readonly name: "kite" | "paper";
  placeOrder(request: OrderRequest): Promise<string>;
  cancelOrder(id: string): Promise<void>;
  modifyOrder(id: string, change: { price?: number; trigger?: number; quantity?: number }): Promise<void>;
  order(id: string): Promise<Order>;
  orders(): Promise<Order[]>;
  positions(): Promise<Position[]>;
  holdings(): Promise<Holding[]>;
  funds(): Promise<Funds>;
}

/** A broker or data error, with Kite's error type when there is one (TokenException, InputException ...). */
export class BrokerError extends Error {
  constructor(
    message: string,
    readonly kind: string = "GeneralException",
    readonly status?: number,
  ) {
    super(message);
    this.name = "BrokerError";
  }

  /** The access token is missing, expired or revoked: a new login is needed. */
  get needsLogin(): boolean {
    return this.kind === "TokenException";
  }
}
