// SPDX-License-Identifier: Apache-2.0
/**
 * Indicators and candlestick patterns over intraday candles. Smoothing follows TA-Lib's conventions
 * (an EMA seeded with the simple mean of its first n values; Wilder's smoothing for RSI and ATR), so
 * values match what charting tools show. A value is null until there are enough candles for it.
 */

import { istDate } from "./clock.js";
import type { Candle } from "./types.js";

export type Values = (number | null)[];

export function sma(values: readonly number[], n: number): Values {
  const out: Values = values.map(() => null);
  let total = 0;
  values.forEach((value, i) => {
    total += value;
    if (i >= n) total -= values[i - n] as number;
    if (i >= n - 1) out[i] = total / n;
  });
  return out;
}

export function ema(values: readonly number[], n: number): Values {
  const out: Values = values.map(() => null);
  if (values.length < n) return out;
  const k = 2 / (n + 1);
  let prev = values.slice(0, n).reduce((a, b) => a + b, 0) / n;
  out[n - 1] = prev;
  for (let i = n; i < values.length; i++) {
    prev = (values[i] as number) * k + prev * (1 - k);
    out[i] = prev;
  }
  return out;
}

/** Wilder's RSI. */
export function rsi(closes: readonly number[], n = 14): Values {
  const out: Values = closes.map(() => null);
  if (closes.length <= n) return out;
  let gain = 0;
  let loss = 0;
  for (let i = 1; i <= n; i++) {
    const change = (closes[i] as number) - (closes[i - 1] as number);
    if (change > 0) gain += change;
    else loss -= change;
  }
  gain /= n;
  loss /= n;
  out[n] = loss === 0 ? 100 : 100 - 100 / (1 + gain / loss);
  for (let i = n + 1; i < closes.length; i++) {
    const change = (closes[i] as number) - (closes[i - 1] as number);
    gain = (gain * (n - 1) + Math.max(change, 0)) / n;
    loss = (loss * (n - 1) + Math.max(-change, 0)) / n;
    out[i] = loss === 0 ? 100 : 100 - 100 / (1 + gain / loss);
  }
  return out;
}

/** Wilder's average true range. */
export function atr(candles: readonly Candle[], n = 14): Values {
  const out: Values = candles.map(() => null);
  if (candles.length <= n) return out;
  const tr = candles.map((c, i) => {
    if (i === 0) return c.high - c.low;
    const prevClose = (candles[i - 1] as Candle).close;
    return Math.max(c.high - c.low, Math.abs(c.high - prevClose), Math.abs(c.low - prevClose));
  });
  let value = tr.slice(1, n + 1).reduce((a, b) => a + b, 0) / n;
  out[n] = value;
  for (let i = n + 1; i < candles.length; i++) {
    value = (value * (n - 1) + (tr[i] as number)) / n;
    out[i] = value;
  }
  return out;
}

/** Volume-weighted average price, restarting each IST trading day. */
export function vwap(candles: readonly Candle[]): Values {
  const out: Values = [];
  let day = "";
  let pv = 0;
  let volume = 0;
  for (const c of candles) {
    const date = istDate(c.time);
    if (date !== day) {
      day = date;
      pv = 0;
      volume = 0;
    }
    const typical = (c.high + c.low + c.close) / 3;
    pv += typical * c.volume;
    volume += c.volume;
    out.push(volume > 0 ? pv / volume : typical);
  }
  return out;
}

// Candlestick patterns ---------------------------------------------------------------------------------

const body = (c: Candle) => Math.abs(c.close - c.open);
const range = (c: Candle) => c.high - c.low;
const bullish = (c: Candle) => c.close > c.open;
const bearish = (c: Candle) => c.close < c.open;

/** A green candle whose body swallows the previous red candle's body. */
export function bullishEngulfing(prev: Candle, cur: Candle): boolean {
  return (
    bearish(prev) &&
    bullish(cur) &&
    cur.open <= prev.close &&
    cur.close >= prev.open &&
    body(cur) > body(prev)
  );
}

/** A red candle whose body swallows the previous green candle's body. */
export function bearishEngulfing(prev: Candle, cur: Candle): boolean {
  return (
    bullish(prev) &&
    bearish(cur) &&
    cur.open >= prev.close &&
    cur.close <= prev.open &&
    body(cur) > body(prev)
  );
}

/** A small body near the top with a lower shadow at least twice the body: buyers rejected lower prices. */
export function hammer(c: Candle): boolean {
  const r = range(c);
  if (r <= 0) return false;
  const lowerShadow = Math.min(c.open, c.close) - c.low;
  const upperShadow = c.high - Math.max(c.open, c.close);
  return body(c) <= r * 0.35 && lowerShadow >= body(c) * 2 && upperShadow <= r * 0.15;
}

/** A strong green candle: body at least 80% of the range, closing near the high. */
export function bullishMarubozu(c: Candle): boolean {
  const r = range(c);
  return r > 0 && bullish(c) && body(c) >= r * 0.8 && c.high - c.close <= r * 0.1;
}

/** Bullish patterns on the last candle (with the one before it), by name. */
export function bullishPatterns(candles: readonly Candle[]): string[] {
  const cur = candles.at(-1);
  const prev = candles.at(-2);
  if (!cur) return [];
  const found: string[] = [];
  if (prev && bullishEngulfing(prev, cur)) found.push("bullish engulfing");
  if (hammer(cur)) found.push("hammer");
  if (bullishMarubozu(cur)) found.push("bullish marubozu");
  return found;
}
