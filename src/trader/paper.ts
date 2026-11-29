// SPDX-License-Identifier: Apache-2.0
/**
 * A paper broker: real prices, simulated orders. It reads quotes and candles from a real data source
 * (Kite) and fills orders against the last traded price with a little slippage, keeping its own cash,
 * orders and positions, saved to a file so a restart keeps the day's state. Use it to watch the
 * strategy trade for days or weeks before giving it real money.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import {
  type Broker,
  BrokerError,
  type Candle,
  type Exchange,
  type Funds,
  type Holding,
  type Instrument,
  type Interval,
  type MarketData,
  type Order,
  type OrderRequest,
  type Position,
} from "./types.js";

type Book = {
  cash: number;
  sequence: number;
  orders: Order[];
  positions: {
    symbol: string;
    exchange: Exchange;
    product: Order["product"];
    quantity: number;
    averagePrice: number;
    realized: number;
  }[];
};

export type PaperOptions = {
  data: MarketData;
  startingCash: number;
  /** Slippage per fill as a fraction of price (0.0005 is 0.05%). */
  slippage?: number;
  /** Where the book is kept between runs; in memory only when unset. */
  file?: string;
  now?: () => number;
};

export class PaperBroker implements Broker {
  readonly name = "paper" as const;
  private book: Book;
  private readonly slippage: number;
  private readonly now: () => number;

  constructor(private readonly options: PaperOptions) {
    this.slippage = options.slippage ?? 0.0005;
    this.now = options.now ?? Date.now;
    this.book =
      options.file && existsSync(options.file)
        ? (JSON.parse(readFileSync(options.file, "utf8")) as Book)
        : { cash: options.startingCash, sequence: 0, orders: [], positions: [] };
  }

  /** Clear intraday state at the start of a day; delivery (CNC) positions are kept. */
  newDay(): void {
    this.book.orders = [];
    this.book.positions = this.book.positions.filter((p) => p.product === "CNC" && p.quantity !== 0);
    this.save();
  }

  ltp(symbols: readonly string[], exchange: Exchange): Promise<Map<string, number>> {
    return this.options.data.ltp(symbols, exchange);
  }

  candles(
    symbol: string,
    exchange: Exchange,
    interval: Interval,
    from: number,
    to: number,
  ): Promise<Candle[]> {
    return this.options.data.candles(symbol, exchange, interval, from, to);
  }

  instrument(symbol: string, exchange: Exchange): Promise<Instrument> {
    return this.options.data.instrument(symbol, exchange);
  }

  async placeOrder(request: OrderRequest): Promise<string> {
    if (!Number.isInteger(request.quantity) || request.quantity <= 0) {
      throw new BrokerError("quantity must be a whole number above zero", "InputException");
    }
    if ((request.type === "LIMIT" || request.type === "SL") && !(request.price && request.price > 0)) {
      throw new BrokerError(`${request.type} orders need a price`, "InputException");
    }
    if ((request.type === "SL" || request.type === "SL-M") && !(request.trigger && request.trigger > 0)) {
      throw new BrokerError(`${request.type} orders need a trigger price`, "InputException");
    }
    if (request.side === "SELL") {
      // Paper trading is long only: an exit and its protective stop may both wait on the same shares, as
      // on a real exchange, but no order may sell shares that are not held.
      const held = this.position(request.symbol, request.exchange, request.product)?.quantity ?? 0;
      if (held < request.quantity)
        throw new BrokerError(`no ${request.symbol} shares to sell`, "InputException");
    }
    const id = `PAPER${String(++this.book.sequence).padStart(6, "0")}`;
    const order: Order = {
      id,
      symbol: request.symbol,
      exchange: request.exchange,
      side: request.side,
      type: request.type,
      product: request.product,
      quantity: request.quantity,
      filled: 0,
      averagePrice: 0,
      price: request.price ?? 0,
      trigger: request.trigger ?? 0,
      status: request.type === "SL" || request.type === "SL-M" ? "TRIGGER_PENDING" : "OPEN",
      time: this.now(),
    };
    if (request.tag) order.tag = request.tag;
    if (order.side === "BUY") {
      const reserve = (order.price || 0) * order.quantity;
      if (reserve > this.available()) {
        throw new BrokerError(
          `not enough paper cash for ${order.quantity} ${order.symbol}`,
          "MarginException",
        );
      }
    }
    this.book.orders.push(order);
    await this.match([order]);
    this.save();
    return id;
  }

  async modifyOrder(
    id: string,
    change: { price?: number; trigger?: number; quantity?: number },
  ): Promise<void> {
    const order = this.find(id);
    if (!isLive(order.status))
      throw new BrokerError(`order ${id} is ${order.status} and cannot be changed`, "OrderException");
    if (change.price !== undefined) order.price = change.price;
    if (change.trigger !== undefined) order.trigger = change.trigger;
    if (change.quantity !== undefined) order.quantity = change.quantity;
    await this.match([order]);
    this.save();
  }

  async cancelOrder(id: string): Promise<void> {
    const order = this.find(id);
    if (!isLive(order.status)) return;
    order.status = "CANCELLED";
    this.save();
  }

  async order(id: string): Promise<Order> {
    await this.refresh();
    return { ...this.find(id) };
  }

  async orders(): Promise<Order[]> {
    await this.refresh();
    return this.book.orders.map((o) => ({ ...o }));
  }

  async positions(): Promise<Position[]> {
    await this.refresh();
    const symbols = [...new Set(this.book.positions.map((p) => p.symbol))];
    const prices = symbols.length ? await this.options.data.ltp(symbols, "NSE") : new Map<string, number>();
    return this.book.positions.map((p) => {
      const last = prices.get(p.symbol) ?? p.averagePrice;
      return {
        symbol: p.symbol,
        exchange: p.exchange,
        product: p.product,
        quantity: p.quantity,
        averagePrice: p.averagePrice,
        lastPrice: last,
        pnl: p.realized + (last - p.averagePrice) * p.quantity,
      };
    });
  }

  async holdings(): Promise<Holding[]> {
    return [];
  }

  async funds(): Promise<Funds> {
    const used = this.book.positions.reduce((sum, p) => sum + p.quantity * p.averagePrice, 0);
    return { available: this.available(), used };
  }

  /** Fill whatever the latest prices allow. The engine calls this on every tick. */
  async refresh(): Promise<void> {
    const live = this.book.orders.filter((o) => isLive(o.status));
    if (live.length) {
      await this.match(live);
      this.save();
    }
  }

  private available(): number {
    const reserved = this.book.orders
      .filter((o) => o.side === "BUY" && isLive(o.status))
      .reduce((sum, o) => sum + o.price * (o.quantity - o.filled), 0);
    return this.book.cash - reserved;
  }

  private async match(orders: Order[]): Promise<void> {
    const symbols = [...new Set(orders.map((o) => o.symbol))];
    const prices = await this.options.data.ltp(symbols, orders[0]?.exchange ?? "NSE");
    for (const order of orders) {
      const last = prices.get(order.symbol);
      if (last === undefined || !isLive(order.status)) continue;
      let fill: number | undefined;
      const buy = order.side === "BUY";
      const slip = buy ? 1 + this.slippage : 1 - this.slippage;
      if (order.type === "MARKET") fill = last * slip;
      else if (order.type === "LIMIT") {
        if (buy ? last <= order.price : last >= order.price)
          fill = buy ? Math.min(order.price, last * slip) : Math.max(order.price, last * slip);
      } else {
        // Stops trigger when the price crosses the trigger, then fill at the market (the limit of an SL
        // order is treated as reached: a gap through it is not simulated).
        const triggered = buy ? last >= order.trigger : last <= order.trigger;
        if (triggered) fill = last * slip;
      }
      if (fill === undefined) continue;
      this.fill(order, round2(fill));
    }
  }

  private fill(order: Order, price: number): void {
    const quantity = order.quantity - order.filled;
    if (order.side === "SELL") {
      const held = this.position(order.symbol, order.exchange, order.product)?.quantity ?? 0;
      if (held < quantity) {
        order.status = "REJECTED";
        order.message = "nothing left to sell";
        return;
      }
    }
    order.filled = order.quantity;
    order.averagePrice = price;
    order.status = "COMPLETE";
    let position = this.position(order.symbol, order.exchange, order.product);
    if (!position) {
      position = {
        symbol: order.symbol,
        exchange: order.exchange,
        product: order.product,
        quantity: 0,
        averagePrice: 0,
        realized: 0,
      };
      this.book.positions.push(position);
    }
    if (order.side === "BUY") {
      const cost = position.averagePrice * position.quantity + price * quantity;
      position.quantity += quantity;
      position.averagePrice = cost / position.quantity;
      this.book.cash -= price * quantity;
    } else {
      position.realized += (price - position.averagePrice) * quantity;
      position.quantity -= quantity;
      this.book.cash += price * quantity;
      if (position.quantity === 0) position.averagePrice = 0;
    }
  }

  private position(symbol: string, exchange: Exchange, product: Order["product"]) {
    return this.book.positions.find(
      (p) => p.symbol === symbol && p.exchange === exchange && p.product === product,
    );
  }

  private find(id: string): Order {
    const order = this.book.orders.find((o) => o.id === id);
    if (!order) throw new BrokerError(`no paper order ${id}`, "OrderException");
    return order;
  }

  private save(): void {
    const file = this.options.file;
    if (!file) return;
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(this.book, null, 2));
  }
}

function isLive(status: Order["status"]): boolean {
  return status === "OPEN" || status === "TRIGGER_PENDING" || status === "PENDING";
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}
