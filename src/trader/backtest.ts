// SPDX-License-Identifier: Apache-2.0
/**
 * Replays the strategy over past candles with the same entry rules, exits, position sizing and daily
 * limits the live engine uses, to see how a set of settings would have done before risking money.
 *
 * Fills are modelled conservatively: market entries at the open of the candle after the signal, plus
 * slippage; limit entries when a later candle trades down to the limit (at the limit, or the open if it
 * gaps below), cancelled when they expire or the price first reaches the strategy's cancel level;
 * when one candle touches both the stop and the target, the stop is assumed to come first; a gap through
 * the stop fills at the open. Results are an estimate, not a promise: real fills, news and liquidity differ.
 */

import { istDate, istMinutes, minutesOf } from "./clock.js";
import type { TraderConfig } from "./config.js";
import { chargesOf } from "./report.js";
import { positionSize } from "./risk.js";
import { round2, type TradeRecord } from "./state.js";
import { type Strategy, trendCandles } from "./strategies.js";
import type { EntrySignal } from "./strategy.js";
import { type Candle, INTERVAL_MS } from "./types.js";

export type BacktestResult = {
  trades: TradeRecord[];
  days: { date: string; net: number; trades: number }[];
  stats: {
    trades: number;
    wins: number;
    winRate: number;
    gross: number;
    charges: number;
    net: number;
    returnPct: number;
    averageWin: number;
    averageLoss: number;
    profitFactor: number;
    maxDrawdown: number;
    bestDay: number;
    worstDay: number;
  };
};

type Open = { trade: TradeRecord; history: Candle[] };

export function backtest(
  config: TraderConfig,
  candlesBySymbol: ReadonlyMap<string, readonly Candle[]>,
  from?: string,
  strategy: Strategy = trendCandles(config.strategy),
): BacktestResult {
  const interval = INTERVAL_MS[strategy.interval];
  const slip = config.paper.slippagePct / 100;
  const capital = config.capital;
  const s = config.session;
  const all: TradeRecord[] = [];
  const days: BacktestResult["days"] = [];

  // Index each symbol's candles by start time, and collect the trading dates to replay.
  const dates = new Set<string>();
  for (const candles of candlesBySymbol.values()) for (const c of candles) dates.add(istDate(c.time));
  const sortedDates = [...dates].sort().filter((d) => !from || d >= from);

  for (const date of sortedDates) {
    const dayTrades: TradeRecord[] = [];
    const open = new Map<string, Open>();
    const pending = new Map<string, EntrySignal & { placedAt: number }>();
    let realized = 0;
    let halted = false;
    const steps = new Map<number, { symbol: string; index: number; candles: readonly Candle[] }[]>();
    for (const [symbol, candles] of candlesBySymbol) {
      candles.forEach((c, index) => {
        if (istDate(c.time) !== date) return;
        const list = steps.get(c.time) ?? [];
        list.push({ symbol, index, candles });
        steps.set(c.time, list);
      });
    }
    for (const time of [...steps.keys()].sort((a, b) => a - b)) {
      const startMinute = istMinutes(time);
      const closeMinute = istMinutes(time + interval);
      for (const { symbol, index, candles } of steps.get(time) ?? []) {
        const candle = candles[index] as Candle;
        // A pending entry fills at this candle's open.
        const plan = pending.get(symbol);
        if (plan) {
          const limit = plan.order === "limit";
          let fill: number | undefined;
          if (halted || startMinute >= minutesOf(s.squareOff)) pending.delete(symbol);
          else if (!limit) {
            pending.delete(symbol);
            fill = round2(candle.open * (1 + slip));
          } else if (time >= plan.placedAt + (plan.expiresAfterMin ?? 60) * 60_000) pending.delete(symbol);
          else if (candle.low <= plan.entry) {
            pending.delete(symbol);
            fill = round2(Math.min(candle.open, plan.entry));
          } else if (plan.cancelAbove !== undefined && candle.high >= plan.cancelAbove)
            pending.delete(symbol);
          if (fill !== undefined) {
            const committed = [...open.values()].reduce(
              (sum, o) => sum + (o.trade.entryPrice ?? 0) * o.trade.quantity,
              0,
            );
            const size = positionSize(config, capital, fill, plan.stop, committed, capital - committed);
            if (size.quantity > 0 && fill > plan.stop) {
              const trade: TradeRecord = {
                id: `${symbol}-${time}`,
                symbol,
                product: config.product,
                quantity: size.quantity,
                status: "open",
                signalTime: time - interval,
                signalPrice: plan.entry,
                score: plan.score,
                reasons: plan.reasons,
                stop: plan.stop,
                initialStop: plan.stop,
                target: plan.target,
                highest: fill,
                entryPrice: fill,
                entryTime: time,
                strategy: strategy.name,
              };
              if (plan.breakevenAt !== undefined) trade.breakevenAt = plan.breakevenAt;
              open.set(symbol, { trade, history: candles.slice(0, index) as Candle[] });
              dayTrades.push(trade);
            }
          }
        }

        // Manage an open trade through this candle.
        const held = open.get(symbol);
        if (held) {
          const t = held.trade;
          const close = (price: number, reason: string, at: number) => {
            t.status = "closed";
            t.exitPrice = round2(price);
            t.exitReason = reason;
            t.exitTime = at;
            t.pnl = round2((t.exitPrice - (t.entryPrice as number)) * t.quantity);
            realized += t.pnl - chargesOf(t, config.charges);
            open.delete(symbol);
          };
          if (startMinute >= minutesOf(s.squareOff) && config.product === "MIS")
            close(candle.open * (1 - slip), "square-off time", time);
          else if (candle.open <= t.stop) close(candle.open * (1 - slip), "stop", time);
          else if (candle.low <= t.stop) close(t.stop * (1 - slip), "stop", time);
          else if (candle.high >= t.target)
            close(Math.max(t.target, candle.open) * (1 - slip), "target", time);
          else {
            const history = candles.slice(Math.max(0, index - 400), index + 1) as Candle[];
            t.highest = Math.max(t.highest, candle.high);
            const trade: Parameters<Strategy["exit"]>[0] = {
              entry: t.entryPrice as number,
              stop: t.stop,
              initialStop: t.initialStop,
              target: t.target,
              highest: t.highest,
            };
            if (t.breakevenAt !== undefined) trade.breakevenAt = t.breakevenAt;
            const decision = strategy.exit(trade, candle.close, history);
            t.stop = Math.max(t.stop, decision.stop);
            if (decision.exit && decision.reason !== "stop" && decision.reason !== "target")
              close(candle.close * (1 - slip), decision.reason, time + interval);
          }
        }

        if (!halted && realized <= -(capital * config.risk.maxDailyLossPct) / 100) {
          halted = true;
          for (const [sym, o] of open) {
            const last = candlesBySymbol.get(sym)?.find((c) => c.time === time);
            const price = (last?.close ?? o.trade.entryPrice ?? 0) * (1 - slip);
            o.trade.status = "closed";
            o.trade.exitPrice = round2(price);
            o.trade.exitReason = "daily loss limit";
            o.trade.exitTime = time + interval;
            o.trade.pnl = round2((o.trade.exitPrice - (o.trade.entryPrice as number)) * o.trade.quantity);
            realized += o.trade.pnl - chargesOf(o.trade, config.charges);
          }
          open.clear();
        }

        // Look for an entry on this closed candle.
        if (
          halted ||
          open.has(symbol) ||
          closeMinute < minutesOf(s.entryFrom) ||
          closeMinute >= minutesOf(s.entryUntil) ||
          open.size + pending.size >= config.risk.maxOpenPositions ||
          dayTrades.length + pending.size >= config.risk.maxTradesPerDay
        ) {
          continue;
        }
        const past = dayTrades.filter((t) => t.symbol === symbol && t.status === "closed");
        if (config.risk.noReentryAfterStop && past.some((t) => t.exitReason === "stop")) continue;
        const lastExit = Math.max(0, ...past.map((t) => t.exitTime ?? 0));
        if (lastExit && time + interval - lastExit < config.risk.reentryCooldownMin * 60_000) continue;
        if (candle.close < config.risk.minPrice || candle.close > config.risk.maxPrice) continue;
        if (pending.has(symbol)) continue;
        const verdict = strategy.entry(candles.slice(Math.max(0, index - 400), index + 1));
        if (verdict.action === "buy") pending.set(symbol, { ...verdict, placedAt: time + interval });
      }
    }
    // Anything still open at the end of the data for the day is closed at its last price.
    for (const [symbol, o] of open) {
      const last = [...(candlesBySymbol.get(symbol) ?? [])].reverse().find((c) => istDate(c.time) === date);
      const t = o.trade;
      t.status = "closed";
      t.exitPrice = round2((last?.close ?? t.entryPrice ?? 0) * (1 - slip));
      t.exitReason = config.product === "MIS" ? "square-off time" : "end of data";
      t.exitTime = last ? last.time + interval : (t.entryTime ?? 0);
      t.pnl = round2((t.exitPrice - (t.entryPrice as number)) * t.quantity);
      realized += t.pnl - chargesOf(t, config.charges);
    }
    all.push(...dayTrades);
    if (dayTrades.length) days.push({ date, net: round2(realized), trades: dayTrades.length });
  }
  return { trades: all, days, stats: statsOf(all, days, capital, config) };
}

function statsOf(
  trades: TradeRecord[],
  days: BacktestResult["days"],
  capital: number,
  config: TraderConfig,
): BacktestResult["stats"] {
  const pnls = trades.map((t) => (t.pnl ?? 0) - chargesOf(t, config.charges));
  const wins = pnls.filter((p) => p > 0);
  const losses = pnls.filter((p) => p <= 0);
  const gross = round2(trades.reduce((s, t) => s + (t.pnl ?? 0), 0));
  const charges = round2(trades.reduce((s, t) => s + chargesOf(t, config.charges), 0));
  const net = round2(gross - charges);
  let peak = 0;
  let equity = 0;
  let maxDrawdown = 0;
  for (const p of pnls) {
    equity += p;
    peak = Math.max(peak, equity);
    maxDrawdown = Math.max(maxDrawdown, peak - equity);
  }
  const sumWins = wins.reduce((a, b) => a + b, 0);
  const sumLosses = -losses.reduce((a, b) => a + b, 0);
  return {
    trades: trades.length,
    wins: wins.length,
    winRate: trades.length ? round2((wins.length / trades.length) * 100) : 0,
    gross,
    charges,
    net,
    returnPct: round2((net / capital) * 100),
    averageWin: wins.length ? round2(sumWins / wins.length) : 0,
    averageLoss: losses.length ? round2(-sumLosses / losses.length) : 0,
    profitFactor: sumLosses > 0 ? round2(sumWins / sumLosses) : sumWins > 0 ? Number.POSITIVE_INFINITY : 0,
    maxDrawdown: round2(maxDrawdown),
    bestDay: days.length ? Math.max(...days.map((d) => d.net)) : 0,
    worstDay: days.length ? Math.min(...days.map((d) => d.net)) : 0,
  };
}

export function formatBacktest(result: BacktestResult, from: string, to: string): string {
  const s = result.stats;
  const lines = [
    `Backtest ${from} → ${to}`,
    `Trades ${s.trades} · win rate ${s.winRate}% · profit factor ${s.profitFactor}`,
    `Gross ₹${s.gross} · charges ₹${s.charges} · net ₹${s.net} (${s.returnPct}% of capital)`,
    `Average win ₹${s.averageWin} · average loss ₹${s.averageLoss} · max drawdown ₹${s.maxDrawdown}`,
    `Best day ₹${s.bestDay} · worst day ₹${s.worstDay} · days traded ${result.days.length}`,
    "",
    ...result.days.map((d) => `${d.date}  ${String(d.trades).padStart(2)} trades  ₹${d.net}`),
  ];
  return lines.join("\n");
}
