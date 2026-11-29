// SPDX-License-Identifier: Apache-2.0
/**
 * The trading strategy: intraday, long only, on closed candles (5-minute by default).
 *
 * Entry, all of:
 * - trend: fast EMA above slow EMA, and the close above the day's VWAP;
 * - momentum: RSI inside a band (50–70 by default: rising, not yet overbought);
 * - volume: the last candle's volume at least a multiple of its 20-candle average;
 * - not chasing: the close no more than a few ATRs above VWAP;
 * - a trigger: a fresh fast/slow EMA cross in the last two candles, or a bullish candle pattern
 *   (bullish engulfing, hammer, bullish marubozu).
 *
 * The stop sits below the recent swing low or `stopAtr` ATRs under the entry, whichever is closer
 * (but never closer than half an ATR); the target is `rewardRisk` times the risk above the entry.
 *
 * Exit, any of: the stop or target is hit; the trend breaks (close below VWAP with the fast EMA under
 * the slow); a bearish engulfing candle while in profit. Once the price has moved one risk-unit up,
 * the stop moves to break-even and then trails the highest price by `trailAtr` ATRs.
 *
 * Time rules (no entries after a cut-off, square-off before the close) belong to the engine.
 */

import { atr, bearishEngulfing, bullishPatterns, ema, rsi, sma, vwap } from "./indicators.js";
import type { Candle, Interval } from "./types.js";

export type StrategyConfig = {
  interval: Interval;
  emaFast: number;
  emaSlow: number;
  rsiPeriod: number;
  rsiMin: number;
  rsiMax: number;
  atrPeriod: number;
  stopAtr: number;
  rewardRisk: number;
  volumeMultiple: number;
  maxExtensionAtr: number;
  trailAtr: number;
  /** Move the stop to break-even after this many risk-units of gain. */
  breakevenAt: number;
};

export const DEFAULT_STRATEGY: StrategyConfig = {
  interval: "5minute",
  emaFast: 9,
  emaSlow: 21,
  rsiPeriod: 14,
  rsiMin: 50,
  rsiMax: 70,
  atrPeriod: 14,
  stopAtr: 1.5,
  rewardRisk: 2,
  volumeMultiple: 1.2,
  maxExtensionAtr: 1.5,
  trailAtr: 1,
  breakevenAt: 1,
};

export type Snapshot = {
  close: number;
  emaFast: number;
  emaSlow: number;
  rsi: number;
  atr: number;
  vwap: number;
  volumeRatio: number;
};

export type EntrySignal = {
  action: "buy";
  /** The price to buy at: the last close for market entries, the limit price for limit entries. */
  entry: number;
  stop: number;
  target: number;
  /**
   * "short": sell first and buy back later (intraday only). Prices stay real prices: the stop is above
   * the entry, the target below, and `breakevenAt` / `cancelAbove` are levels the price falls to.
   */
  side?: "long" | "short";
  /** "limit": wait for the price to come back to `entry`. Default "market": buy now. */
  order?: "market" | "limit";
  /** Move the stop to the entry price once the price reaches this level. */
  breakevenAt?: number;
  /** Cancel an unfilled limit entry once the price reaches this level (the move happened without us). */
  cancelAbove?: number;
  /** Cancel an unfilled limit entry after this many minutes. */
  expiresAfterMin?: number;
  /** 0–100: how strongly the conditions line up, used to rank candidates. */
  score: number;
  reasons: string[];
  snapshot: Snapshot;
};

export type NoEntry = { action: "none"; reasons: string[]; snapshot?: Snapshot };

/** The candles needed before the strategy will judge a symbol. */
export function warmup(config: StrategyConfig): number {
  return Math.max(config.emaSlow, config.rsiPeriod, config.atrPeriod, 20) + 5;
}

function snapshotAt(candles: readonly Candle[], config: StrategyConfig, i: number) {
  const closes = candles.map((c) => c.close);
  const fast = ema(closes, config.emaFast);
  const slow = ema(closes, config.emaSlow);
  const r = rsi(closes, config.rsiPeriod);
  const a = atr(candles, config.atrPeriod);
  const v = vwap(candles);
  const avgVolume = sma(
    candles.map((c) => c.volume),
    20,
  );
  const pick = (values: (number | null)[], at: number) => values[at] ?? null;
  return { fast, slow, r, a, v, avgVolume, pick, i };
}

/** Judge the latest closed candle for an entry. `candles` are closed candles, oldest first. */
export function evaluateEntry(
  candles: readonly Candle[],
  config: StrategyConfig = DEFAULT_STRATEGY,
): EntrySignal | NoEntry {
  if (candles.length < warmup(config)) {
    return { action: "none", reasons: [`only ${candles.length} candles; ${warmup(config)} needed`] };
  }
  const i = candles.length - 1;
  const s = snapshotAt(candles, config, i);
  const last = candles[i] as Candle;
  const fast = s.pick(s.fast, i);
  const slow = s.pick(s.slow, i);
  const r = s.pick(s.r, i);
  const a = s.pick(s.a, i);
  const v = s.pick(s.v, i);
  const avgVol = s.pick(s.avgVolume, i);
  if (fast === null || slow === null || r === null || a === null || v === null || avgVol === null || a <= 0) {
    return { action: "none", reasons: ["indicators not ready"] };
  }
  const volumeRatio = avgVol > 0 ? last.volume / avgVol : 0;
  const snapshot: Snapshot = {
    close: last.close,
    emaFast: fast,
    emaSlow: slow,
    rsi: r,
    atr: a,
    vwap: v,
    volumeRatio,
  };

  const failures: string[] = [];
  if (!(fast > slow)) failures.push("fast EMA is not above slow EMA");
  if (!(last.close > v)) failures.push("price is below VWAP");
  if (r < config.rsiMin || r > config.rsiMax)
    failures.push(`RSI ${r.toFixed(1)} outside ${config.rsiMin}–${config.rsiMax}`);
  if (volumeRatio < config.volumeMultiple)
    failures.push(`volume ${volumeRatio.toFixed(2)}× average, below ${config.volumeMultiple}×`);
  if (last.close - v > config.maxExtensionAtr * a) failures.push("price too far above VWAP (chasing)");

  const triggers: string[] = [];
  for (const back of [0, 1]) {
    const at = i - back;
    const f0 = s.pick(s.fast, at - 1);
    const s0 = s.pick(s.slow, at - 1);
    const f1 = s.pick(s.fast, at);
    const s1 = s.pick(s.slow, at);
    if (f0 !== null && s0 !== null && f1 !== null && s1 !== null && f0 <= s0 && f1 > s1) {
      triggers.push(`EMA ${config.emaFast}/${config.emaSlow} bullish cross`);
      break;
    }
  }
  triggers.push(...bullishPatterns(candles));
  if (triggers.length === 0) failures.push("no trigger (EMA cross or bullish candle pattern)");
  if (failures.length) return { action: "none", reasons: failures, snapshot };

  const entry = last.close;
  const swingLow = Math.min(...candles.slice(-3).map((c) => c.low));
  const atrStop = entry - config.stopAtr * a;
  let stop = Math.max(swingLow, atrStop);
  if (entry - stop < 0.5 * a) stop = entry - 0.5 * a;
  const target = entry + config.rewardRisk * (entry - stop);

  let score = 50;
  score += Math.min(15, (volumeRatio - config.volumeMultiple) * 10);
  score += triggers.length * 8;
  score += Math.max(0, 10 - Math.abs(r - (config.rsiMin + config.rsiMax) / 2));
  score += Math.min(10, ((fast - slow) / a) * 10);
  score = Math.max(0, Math.min(100, Math.round(score)));

  return {
    action: "buy",
    entry: round(entry),
    stop: round(stop),
    target: round(target),
    score,
    reasons: [
      ...triggers,
      `EMA${config.emaFast} > EMA${config.emaSlow}`,
      "above VWAP",
      `RSI ${r.toFixed(1)}`,
      `volume ${volumeRatio.toFixed(1)}× average`,
    ],
    snapshot,
  };
}

export type OpenTrade = {
  entry: number;
  /** Move the stop to the entry once the price reaches this level (strategies that use a fixed break-even). */
  breakevenAt?: number;
  stop: number;
  initialStop: number;
  target: number;
  highest: number;
};

export type ExitDecision =
  | { exit: true; reason: "stop" | "target" | "trend break" | "bearish reversal"; stop: number }
  | { exit: false; stop: number };

/**
 * Judge an open trade against the latest price and closed candles: whether to exit, and where the stop
 * should now be (it only ever moves up).
 */
export function evaluateExit(
  trade: OpenTrade,
  price: number,
  candles: readonly Candle[],
  config: StrategyConfig = DEFAULT_STRATEGY,
): ExitDecision {
  const highest = Math.max(trade.highest, price);
  let stop = trade.stop;
  const risk = trade.entry - trade.initialStop;
  const closes = candles.map((c) => c.close);
  const a = atr(candles, config.atrPeriod).at(-1) ?? null;
  if (risk > 0 && highest >= trade.entry + config.breakevenAt * risk) {
    stop = Math.max(stop, trade.entry);
    if (a !== null) stop = Math.max(stop, highest - config.trailAtr * a);
  }
  stop = round(stop);
  if (price <= stop) return { exit: true, reason: "stop", stop };
  if (price >= trade.target) return { exit: true, reason: "target", stop };

  const last = candles.at(-1);
  const prev = candles.at(-2);
  const fast = ema(closes, config.emaFast).at(-1) ?? null;
  const slow = ema(closes, config.emaSlow).at(-1) ?? null;
  const v = vwap(candles).at(-1) ?? null;
  if (last && fast !== null && slow !== null && v !== null && last.close < v && fast < slow) {
    return { exit: true, reason: "trend break", stop };
  }
  if (last && prev && price > trade.entry && bearishEngulfing(prev, last)) {
    return { exit: true, reason: "bearish reversal", stop };
  }
  return { exit: false, stop };
}

function round(value: number): number {
  return Math.round(value * 100) / 100;
}
