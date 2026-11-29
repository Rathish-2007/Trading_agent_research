// SPDX-License-Identifier: Apache-2.0
/**
 * A Kite Connect v3 REST client (https://kite.trade/docs/connect/v3/), written on `fetch` with no
 * third-party packages: login and session, quotes, historical candles, instruments, orders, positions,
 * holdings and funds. It keeps within Kite's published rate limits (quotes 1/s, historical 3/s, orders
 * 10/s) by spacing requests itself.
 *
 * Kite's rules worth knowing:
 * - The access token lasts until about 6 AM the next day, so a login is needed every trading day.
 * - Historical candles and live quotes need the paid Kite Connect plan; the free Personal plan cannot
 *   fetch them.
 * - Since 1 April 2026, API orders are accepted only from the static IP registered on the developer
 *   console. Reads (quotes, positions, orders) work from any IP.
 */

import { createHash } from "node:crypto";
import { kiteTime, parseKiteTime } from "./clock.js";
import {
  type Broker,
  BrokerError,
  type Candle,
  type Exchange,
  type Funds,
  type Holding,
  type Instrument,
  type Interval,
  type Order,
  type OrderRequest,
  type OrderStatus,
  type Position,
  type Product,
  type Side,
} from "./types.js";

const API = "https://api.kite.trade";
const LOGIN = "https://kite.zerodha.com/connect/login";

/** The most days one historical request may span, per interval. */
const SPAN_DAYS: Record<Interval, number> = {
  minute: 60,
  "3minute": 100,
  "5minute": 100,
  "10minute": 100,
  "15minute": 200,
  "30minute": 200,
  "60minute": 400,
  day: 2000,
};

type Bucket = "quote" | "historical" | "order" | "other";

type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

/** Spaces calls at least `gap` ms apart, in the order they were asked. */
class Throttle {
  private next = 0;
  constructor(
    private readonly gap: number,
    private readonly sleep: (ms: number) => Promise<void>,
  ) {}
  async wait(): Promise<void> {
    const now = Date.now();
    const at = Math.max(now, this.next);
    this.next = at + this.gap;
    if (at > now) await this.sleep(at - now);
  }
}

export type KiteOptions = {
  apiKey: string;
  apiSecret?: string;
  accessToken?: string;
  fetch?: Fetch;
  sleep?: (ms: number) => Promise<void>;
};

export class KiteClient implements Broker {
  readonly name = "kite" as const;
  private accessToken: string | undefined;
  private readonly fetcher: Fetch;
  private readonly throttles: Record<Bucket, Throttle>;
  private readonly instruments = new Map<Exchange, Map<string, Instrument>>();

  constructor(private readonly options: KiteOptions) {
    this.accessToken = options.accessToken;
    this.fetcher = options.fetch ?? ((input, init) => fetch(input, init));
    const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    this.throttles = {
      quote: new Throttle(1050, sleep),
      historical: new Throttle(350, sleep),
      order: new Throttle(110, sleep),
      other: new Throttle(110, sleep),
    };
  }

  // Login --------------------------------------------------------------------------------------------

  /** The page to open in a browser to log in; Kite redirects to the app's redirect URL with a request_token. */
  loginUrl(): string {
    return `${LOGIN}?v=3&api_key=${encodeURIComponent(this.options.apiKey)}`;
  }

  /** Trade a request_token (or the whole redirect URL it came in) for an access token, and use it. */
  async createSession(
    requestTokenOrUrl: string,
  ): Promise<{ accessToken: string; userId: string; userName: string }> {
    const secret = this.options.apiSecret;
    if (!secret) throw new BrokerError("KITE_API_SECRET is needed to log in", "InputException");
    const requestToken = extractRequestToken(requestTokenOrUrl);
    const checksum = createHash("sha256")
      .update(this.options.apiKey + requestToken + secret)
      .digest("hex");
    const data = (await this.call(
      "POST",
      "/session/token",
      "other",
      {
        api_key: this.options.apiKey,
        request_token: requestToken,
        checksum,
      },
      false,
    )) as { access_token: string; user_id: string; user_name: string };
    this.accessToken = data.access_token;
    return { accessToken: data.access_token, userId: data.user_id, userName: data.user_name };
  }

  setAccessToken(token: string): void {
    this.accessToken = token;
  }

  hasSession(): boolean {
    return Boolean(this.accessToken);
  }

  async profile(): Promise<{ userId: string; userName: string; email: string }> {
    const data = (await this.call("GET", "/user/profile", "other")) as {
      user_id: string;
      user_name: string;
      email: string;
    };
    return { userId: data.user_id, userName: data.user_name, email: data.email };
  }

  // Market data --------------------------------------------------------------------------------------

  async ltp(symbols: readonly string[], exchange: Exchange): Promise<Map<string, number>> {
    const out = new Map<string, number>();
    if (symbols.length === 0) return out;
    const query = symbols.map((s) => `i=${encodeURIComponent(`${exchange}:${s}`)}`).join("&");
    const data = (await this.call("GET", `/quote/ltp?${query}`, "quote")) as Record<
      string,
      { last_price: number }
    >;
    for (const symbol of symbols) {
      const quote = data[`${exchange}:${symbol}`];
      if (quote) out.set(symbol, quote.last_price);
    }
    return out;
  }

  async instrument(symbol: string, exchange: Exchange): Promise<Instrument> {
    let table = this.instruments.get(exchange);
    if (!table) {
      table = parseInstruments(await this.raw("GET", `/instruments/${exchange}`), exchange);
      this.instruments.set(exchange, table);
    }
    const found = table.get(symbol);
    if (!found)
      throw new BrokerError(`${exchange}:${symbol} is not a listed equity symbol`, "InputException");
    return found;
  }

  async candles(
    symbol: string,
    exchange: Exchange,
    interval: Interval,
    from: number,
    to: number,
  ): Promise<Candle[]> {
    const { token } = await this.instrument(symbol, exchange);
    const span = SPAN_DAYS[interval] * 86_400_000;
    const out: Candle[] = [];
    for (let start = from; start < to; start += span) {
      const end = Math.min(to, start + span - 1000);
      const query = `from=${encodeURIComponent(kiteTime(start))}&to=${encodeURIComponent(kiteTime(end))}`;
      const data = (await this.call(
        "GET",
        `/instruments/historical/${token}/${interval}?${query}`,
        "historical",
      )) as {
        candles: [string, number, number, number, number, number][];
      };
      for (const [time, open, high, low, close, volume] of data.candles) {
        out.push({ time: parseKiteTime(time), open, high, low, close, volume });
      }
    }
    return out;
  }

  // Orders -------------------------------------------------------------------------------------------

  async placeOrder(request: OrderRequest): Promise<string> {
    const form: Record<string, string> = {
      tradingsymbol: request.symbol,
      exchange: request.exchange,
      transaction_type: request.side,
      order_type: request.type,
      quantity: String(request.quantity),
      product: request.product,
      validity: "DAY",
    };
    if (request.price !== undefined) form.price = String(request.price);
    if (request.trigger !== undefined) form.trigger_price = String(request.trigger);
    if (request.tag) form.tag = request.tag.slice(0, 20);
    // Market orders must carry market protection under the exchanges' API rules; -1 lets Kite set it.
    if (request.type === "MARKET" || request.type === "SL-M") form.market_protection = "-1";
    const data = (await this.call("POST", "/orders/regular", "order", form)) as { order_id: string };
    return data.order_id;
  }

  async modifyOrder(
    id: string,
    change: { price?: number; trigger?: number; quantity?: number },
  ): Promise<void> {
    const form: Record<string, string> = {};
    if (change.price !== undefined) form.price = String(change.price);
    if (change.trigger !== undefined) form.trigger_price = String(change.trigger);
    if (change.quantity !== undefined) form.quantity = String(change.quantity);
    await this.call("PUT", `/orders/regular/${encodeURIComponent(id)}`, "order", form);
  }

  async cancelOrder(id: string): Promise<void> {
    await this.call("DELETE", `/orders/regular/${encodeURIComponent(id)}`, "order");
  }

  async order(id: string): Promise<Order> {
    const history = (await this.call("GET", `/orders/${encodeURIComponent(id)}`, "other")) as KiteOrder[];
    const last = history.at(-1);
    if (!last) throw new BrokerError(`order ${id} has no history`, "OrderException");
    return toOrder(last);
  }

  async orders(): Promise<Order[]> {
    return ((await this.call("GET", "/orders", "other")) as KiteOrder[]).map(toOrder);
  }

  // Account ------------------------------------------------------------------------------------------

  async positions(): Promise<Position[]> {
    const data = (await this.call("GET", "/portfolio/positions", "other")) as {
      net: {
        tradingsymbol: string;
        exchange: Exchange;
        product: Product;
        quantity: number;
        average_price: number;
        last_price: number;
        pnl: number;
      }[];
    };
    return data.net.map((p) => ({
      symbol: p.tradingsymbol,
      exchange: p.exchange,
      product: p.product,
      quantity: p.quantity,
      averagePrice: p.average_price,
      lastPrice: p.last_price,
      pnl: p.pnl,
    }));
  }

  async holdings(): Promise<Holding[]> {
    const data = (await this.call("GET", "/portfolio/holdings", "other")) as {
      tradingsymbol: string;
      exchange: Exchange;
      quantity: number;
      t1_quantity?: number;
      average_price: number;
      last_price: number;
      pnl: number;
    }[];
    return data.map((h) => ({
      symbol: h.tradingsymbol,
      exchange: h.exchange,
      quantity: h.quantity + (h.t1_quantity ?? 0),
      averagePrice: h.average_price,
      lastPrice: h.last_price,
      pnl: h.pnl,
    }));
  }

  async funds(): Promise<Funds> {
    const data = (await this.call("GET", "/user/margins/equity", "other")) as {
      net: number;
      utilised?: { debits?: number };
    };
    return { available: data.net, used: data.utilised?.debits ?? 0 };
  }

  // Transport ----------------------------------------------------------------------------------------

  private headers(auth: boolean): Record<string, string> {
    const headers: Record<string, string> = { "X-Kite-Version": "3" };
    if (auth) {
      if (!this.accessToken)
        throw new BrokerError("not logged in to Kite (no access token)", "TokenException");
      headers.Authorization = `token ${this.options.apiKey}:${this.accessToken}`;
    }
    return headers;
  }

  private async call(
    method: "GET" | "POST" | "PUT" | "DELETE",
    path: string,
    bucket: Bucket,
    form?: Record<string, string>,
    auth = true,
  ): Promise<unknown> {
    await this.throttles[bucket].wait();
    const headers = this.headers(auth);
    const init: RequestInit = { method, headers };
    if (form) {
      headers["Content-Type"] = "application/x-www-form-urlencoded";
      init.body = new URLSearchParams(form).toString();
    }
    const response = await this.fetcher(API + path, init);
    let body: { status?: string; data?: unknown; message?: string; error_type?: string };
    try {
      body = (await response.json()) as typeof body;
    } catch {
      throw new BrokerError(
        `Kite answered ${response.status} with a body that is not JSON`,
        "NetworkException",
        response.status,
      );
    }
    if (!response.ok || body.status !== "success") {
      throw new BrokerError(
        body.message ?? `Kite answered ${response.status}`,
        body.error_type ?? "GeneralException",
        response.status,
      );
    }
    return body.data;
  }

  private async raw(method: "GET", path: string): Promise<string> {
    await this.throttles.other.wait();
    const response = await this.fetcher(API + path, { method, headers: this.headers(true) });
    if (!response.ok)
      throw new BrokerError(
        `Kite answered ${response.status} for ${path}`,
        "NetworkException",
        response.status,
      );
    return response.text();
  }
}

type KiteOrder = {
  order_id: string;
  tradingsymbol: string;
  exchange: Exchange;
  transaction_type: Side;
  order_type: Order["type"];
  product: Product;
  quantity: number;
  filled_quantity: number;
  average_price: number;
  price: number;
  trigger_price: number;
  status: string;
  status_message?: string | null;
  tag?: string | null;
  order_timestamp?: string | null;
};

function toOrder(o: KiteOrder): Order {
  const order: Order = {
    id: o.order_id,
    symbol: o.tradingsymbol,
    exchange: o.exchange,
    side: o.transaction_type,
    type: o.order_type,
    product: o.product,
    quantity: o.quantity,
    filled: o.filled_quantity,
    averagePrice: o.average_price,
    price: o.price,
    trigger: o.trigger_price,
    status: orderStatus(o.status),
    time: o.order_timestamp
      ? Date.parse(`${o.order_timestamp.replace(" ", "T")}+05:30`) || Date.now()
      : Date.now(),
  };
  if (o.status_message) order.message = o.status_message;
  if (o.tag) order.tag = o.tag;
  return order;
}

function orderStatus(status: string): OrderStatus {
  switch (status) {
    case "COMPLETE":
    case "CANCELLED":
    case "REJECTED":
    case "OPEN":
      return status;
    case "TRIGGER PENDING":
      return "TRIGGER_PENDING";
    default:
      return "PENDING";
  }
}

/** The request_token from a redirect URL (…?request_token=abc&action=login&status=success), or the token itself. */
export function extractRequestToken(text: string): string {
  const trimmed = text.trim();
  const match = /[?&]request_token=([^&#\s]+)/.exec(trimmed);
  const token = match ? decodeURIComponent(match[1] as string) : trimmed;
  if (!/^[A-Za-z0-9]+$/.test(token))
    throw new BrokerError("that does not look like a Kite request_token", "InputException");
  return token;
}

/** Kite's instruments CSV, equities only, keyed by trading symbol. */
export function parseInstruments(csv: string, exchange: Exchange): Map<string, Instrument> {
  const lines = csv.split(/\r?\n/);
  const header = (lines[0] ?? "").split(",");
  const at = (name: string) => header.indexOf(name);
  const col = {
    token: at("instrument_token"),
    symbol: at("tradingsymbol"),
    name: at("name"),
    tick: at("tick_size"),
    lot: at("lot_size"),
    type: at("instrument_type"),
    segment: at("segment"),
  };
  const out = new Map<string, Instrument>();
  for (const line of lines.slice(1)) {
    if (!line) continue;
    const cells = splitCsv(line);
    if (cells[col.type] !== "EQ" || cells[col.segment] !== exchange) continue;
    const symbol = cells[col.symbol] ?? "";
    out.set(symbol, {
      token: Number(cells[col.token]),
      symbol,
      exchange,
      tickSize: Number(cells[col.tick]) || 0.05,
      lotSize: Number(cells[col.lot]) || 1,
      name: cells[col.name] ?? symbol,
    });
  }
  return out;
}

function splitCsv(line: string): string[] {
  const cells: string[] = [];
  let cell = "";
  let quoted = false;
  for (const char of line) {
    if (char === '"') quoted = !quoted;
    else if (char === "," && !quoted) {
      cells.push(cell);
      cell = "";
    } else cell += char;
  }
  cells.push(cell);
  return cells;
}
