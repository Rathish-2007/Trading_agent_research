// SPDX-License-Identifier: Apache-2.0
/**
 * Free market data from Yahoo Finance's chart endpoint, for paper trading and backtests without the
 * paid Kite Connect plan. Yahoo lists NSE quotes (.NS) as real-time, but it is an unofficial feed
 * ("for information, not for trading"): fine for paper trading and research, a known risk for live money.
 *
 * Limits: intraday history goes back about 60 days for 5–60 minute candles and 7 days for 1-minute
 * candles; 3- and 10-minute candles are not offered.
 */

import { type Candle, type Exchange, type Instrument, type Interval, type MarketData } from "./types.js";

type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

const YAHOO_INTERVAL: Partial<Record<Interval, string>> = {
  minute: "1m",
  "5minute": "5m",
  "15minute": "15m",
  "30minute": "30m",
  "60minute": "60m",
  day: "1d",
};

/** How far back Yahoo serves each interval, in days (a little under its published limits). */
const HISTORY_DAYS: Partial<Record<Interval, number>> = {
  minute: 7,
  "5minute": 59,
  "15minute": 59,
  "30minute": 59,
  "60minute": 720,
  day: 3650,
};

export function yahooSymbol(symbol: string, exchange: Exchange): string {
  return `${symbol}${exchange === "BSE" ? ".BO" : ".NS"}`;
}

type ChartResponse = {
  chart: {
    result?: {
      meta: { regularMarketPrice?: number };
      timestamp?: number[];
      indicators: {
        quote: {
          open: (number | null)[];
          high: (number | null)[];
          low: (number | null)[];
          close: (number | null)[];
          volume: (number | null)[];
        }[];
      };
    }[];
    error?: { description?: string } | null;
  };
};

export class YahooData implements MarketData {
  private readonly fetcher: Fetch;

  constructor(fetcher?: Fetch) {
    this.fetcher = fetcher ?? ((input, init) => fetch(input, init));
  }

  private async chart(
    symbol: string,
    exchange: Exchange,
    query: string,
  ): Promise<NonNullable<ChartResponse["chart"]["result"]>[number]> {
    const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(yahooSymbol(symbol, exchange))}?${query}`;
    const response = await this.fetcher(url, {
      headers: { "User-Agent": "Mozilla/5.0 (tradingagents-trader)" },
    });
    let body: ChartResponse;
    try {
      body = (await response.json()) as ChartResponse;
    } catch {
      throw new Error(`Yahoo answered ${response.status} for ${symbol}`);
    }
    const result = body.chart.result?.[0];
    if (!response.ok || !result) {
      throw new Error(
        `Yahoo has no data for ${yahooSymbol(symbol, exchange)}: ${body.chart.error?.description ?? response.status}`,
      );
    }
    return result;
  }

  async ltp(symbols: readonly string[], exchange: Exchange): Promise<Map<string, number>> {
    const out = new Map<string, number>();
    for (const symbol of symbols) {
      const result = await this.chart(symbol, exchange, "interval=1m&range=1d");
      const closes = result.indicators.quote[0]?.close ?? [];
      const last = [...closes].reverse().find((c): c is number => typeof c === "number");
      const price = result.meta.regularMarketPrice ?? last;
      if (price !== undefined) out.set(symbol, price);
    }
    return out;
  }

  async candles(
    symbol: string,
    exchange: Exchange,
    interval: Interval,
    from: number,
    to: number,
  ): Promise<Candle[]> {
    const step = YAHOO_INTERVAL[interval];
    if (!step)
      throw new Error(
        `Yahoo does not offer ${interval} candles; use 5minute, 15minute, 30minute, 60minute or day`,
      );
    const earliest = Date.now() - (HISTORY_DAYS[interval] ?? 59) * 86_400_000;
    const start = Math.max(from, earliest);
    if (start >= to) return [];
    const result = await this.chart(
      symbol,
      exchange,
      `interval=${step}&period1=${Math.floor(start / 1000)}&period2=${Math.ceil(to / 1000)}&includePrePost=false`,
    );
    const q = result.indicators.quote[0];
    const out: Candle[] = [];
    (result.timestamp ?? []).forEach((t, i) => {
      const open = q?.open[i];
      const high = q?.high[i];
      const low = q?.low[i];
      const close = q?.close[i];
      if (open == null || high == null || low == null || close == null) return;
      out.push({ time: t * 1000, open, high, low, close, volume: q?.volume[i] ?? 0 });
    });
    return out;
  }

  async instrument(symbol: string, exchange: Exchange): Promise<Instrument> {
    // Yahoo has no instrument master; NSE equities trade in ₹0.05 ticks except a few in ₹0.01, so 0.05
    // is safe for paper orders (a live Kite session reads the real tick size instead).
    return { token: 0, symbol, exchange, tickSize: 0.05, lotSize: 1, name: symbol };
  }
}
