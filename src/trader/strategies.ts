// SPDX-License-Identifier: Apache-2.0
/**
 * Trading strategies the bot can run, by name. Each strategy reads closed candles and says whether to
 * buy on the latest one (and how: at market, or with a limit order), and how to manage an open trade.
 * The risk guard, position sizing and execution are the same whichever strategy runs.
 *
 * Built in: "trend-candles" (EMA/RSI/VWAP/ATR with candlestick patterns, see strategy.ts).
 * Private strategies (ports of TradingView scripts you may not redistribute) live in
 * src/trader/strategies/, which is git-ignored, and are loaded when present.
 */

import {
  DEFAULT_STRATEGY,
  type EntrySignal,
  type ExitDecision,
  evaluateEntry,
  evaluateExit,
  type NoEntry,
  type OpenTrade,
  type StrategyConfig,
  warmup,
} from "./strategy.js";
import type { Candle, Interval } from "./types.js";

export interface Strategy {
  readonly name: string;
  readonly description: string;
  readonly interval: Interval;
  /** Closed candles needed before the first judgement. */
  readonly warmup: number;
  /** Closed candles the backtest hands to `entry` (400 when unset). */
  readonly lookbackBars?: number;
  /** Calendar days of candles the strategy needs to see (7 when unset). */
  readonly historyDays?: number;
  /** Judge the latest closed candle. `candles` are closed candles, oldest first, spanning several days. */
  entry(candles: readonly Candle[]): EntrySignal | NoEntry;
  /** Manage an open trade against the latest price. */
  exit(trade: OpenTrade, price: number, candles: readonly Candle[]): ExitDecision;
}

export function trendCandles(config: StrategyConfig = DEFAULT_STRATEGY): Strategy {
  return {
    name: "trend-candles",
    description:
      "EMA 9/21 trend, VWAP, RSI 50–70, volume and bullish candle patterns; 2R target, trailing stop",
    interval: config.interval,
    warmup: warmup(config),
    entry: (candles) => evaluateEntry(candles, config),
    exit: (trade, price, candles) => evaluateExit(trade, price, candles, config),
  };
}

/**
 * A stop-and-target exit with an optional break-even move: the stop is hit, the target is hit, or the
 * stop moves up to the entry once the price reaches `breakevenAt`. For strategies that manage nothing else.
 */
export function fixedExit(trade: OpenTrade, price: number): ExitDecision {
  const highest = Math.max(trade.highest, price);
  let stop = trade.stop;
  if (trade.breakevenAt !== undefined && highest >= trade.breakevenAt) stop = Math.max(stop, trade.entry);
  if (price <= stop) return { exit: true, reason: "stop", stop };
  if (price >= trade.target) return { exit: true, reason: "target", stop };
  return { exit: false, stop };
}

type Factory = (config: StrategyConfig) => Strategy;

const PRIVATE = ["sweep-cisd"];

/** Every strategy available here: the built-in one plus any private ones that are installed. */
export async function availableStrategies(): Promise<Map<string, Factory>> {
  const out = new Map<string, Factory>([["trend-candles", trendCandles]]);
  for (const name of PRIVATE) {
    try {
      // A variable path keeps the compiler from requiring the file: it exists only where it was installed.
      const path = `./strategies/${name}.js`;
      const mod = (await import(path)) as { create?: Factory; variants?: Record<string, Factory> };
      if (mod.create) out.set(name, mod.create);
      for (const [variant, factory] of Object.entries(mod.variants ?? {})) out.set(variant, factory);
    } catch {
      // Not installed.
    }
  }
  return out;
}

export async function loadStrategy(
  name: string,
  config: StrategyConfig = DEFAULT_STRATEGY,
): Promise<Strategy> {
  const all = await availableStrategies();
  const factory = all.get(name);
  if (!factory) {
    throw new Error(`strategy "${name}" is not installed here; available: ${[...all.keys()].join(", ")}`);
  }
  return factory(config);
}
