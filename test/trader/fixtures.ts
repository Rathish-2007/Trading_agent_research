// SPDX-License-Identifier: Apache-2.0
/** Synthetic candles and a fake market for the trader tests. */
import { istInstant } from "../../src/trader/clock.ts";
import type { Candle, Exchange, Instrument, Interval, MarketData } from "../../src/trader/types.ts";

const FIVE = 300_000;

/** A quiet session drifting sideways, then a dip and a high-volume bullish engulfing candle at 10:30. */
export function setupCandles(date = "2026-11-30"): Candle[] {
  const out: Candle[] = [];
  const start = istInstant(date, "09:15");
  let price = 100;
  // 09:15–10:15: thirteen sideways-to-slightly-rising candles, alternating colour.
  for (let i = 0; i < 13; i++) {
    const open = price;
    const close = price + (i % 2 === 0 ? 0.2 : -0.15);
    out.push({
      time: start + i * FIVE,
      open,
      high: Math.max(open, close) + 0.1,
      low: Math.min(open, close) - 0.1,
      close,
      volume: 1000,
    });
    price = close;
  }
  // A small red candle, then a big green candle that engulfs it on 2× volume.
  const t = out.length;
  out.push({
    time: start + t * FIVE,
    open: price,
    high: price + 0.05,
    low: price - 0.35,
    close: price - 0.3,
    volume: 900,
  });
  price -= 0.3;
  out.push({
    time: start + (t + 1) * FIVE,
    open: price - 0.05,
    high: price + 0.75,
    low: price - 0.1,
    close: price + 0.7,
    volume: 2200,
  });
  return out;
}

/** The day before: thirty quiet candles, for indicator warm-up. */
export function priorDay(date = "2026-11-27"): Candle[] {
  const start = istInstant(date, "09:15");
  return Array.from({ length: 30 }, (_, i) => {
    const base = 99 + Math.sin(i / 3) * 0.3;
    return {
      time: start + i * FIVE,
      open: base,
      high: base + 0.2,
      low: base - 0.2,
      close: base + (i % 2 ? 0.05 : -0.05),
      volume: 1000,
    };
  });
}

/** A market whose prices and candles the test sets. */
export class FakeMarket implements MarketData {
  prices = new Map<string, number>();
  series = new Map<string, Candle[]>();
  async ltp(symbols: readonly string[], _exchange: Exchange) {
    const out = new Map<string, number>();
    for (const s of symbols) {
      const p = this.prices.get(s);
      if (p !== undefined) out.set(s, p);
    }
    return out;
  }
  async candles(symbol: string, _e: Exchange, _i: Interval, from: number, to: number) {
    return (this.series.get(symbol) ?? []).filter((c) => c.time >= from && c.time <= to);
  }
  async instrument(symbol: string, exchange: Exchange): Promise<Instrument> {
    return { token: 1, symbol, exchange, tickSize: 0.05, lotSize: 1, name: symbol };
  }
}
