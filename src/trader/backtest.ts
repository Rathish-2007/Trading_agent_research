// SPDX-License-Identifier: Apache-2.0
/**
 * Replays a strategy over past candles with the same entry rules, exits, position sizing and daily
 * limits the live engine uses, to see how a set of settings would have done before risking money.
 *
 * Fills are modelled conservatively: market entries at the open of the candle after the signal, plus
 * slippage; limit entries when a later candle trades through the limit (at the limit, or the open if it
 * gaps past it), cancelled when they expire or the price first reaches the strategy's cancel level;
 * when one candle touches both the stop and the target, the stop is assumed to come first; a gap through
 * the stop fills at the open. Intraday (MIS) trades are closed at square-off time; delivery (CNC) trades
 * are held across days until their stop or target. Short trades are simulated as long trades on the
 * mirror-image price series (every price negated, highs and lows swapped), which turns every rule
 * around exactly. Results are an estimate, not a promise: real fills, news and liquidity differ.
 */

import { istDate, istMinutes, minutesOf } from "./clock.js";
import type { TraderConfig } from "./config.js";
import { chargesOf, ratesFor } from "./report.js";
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

/** The mirror image of a candle: prices negated, high and low swapped. */
function mirror(c: Candle): Candle {
  return { time: c.time, open: -c.open, high: -c.low, low: -c.high, close: -c.close, volume: c.volume };
}

/** A signal's levels in the price space it trades in: as they are for longs, negated for shorts. */
function toSpace(signal: EntrySignal): EntrySignal {
  if (signal.side !== "short") return signal;
  const out: EntrySignal = { ...signal, entry: -signal.entry, stop: -signal.stop, target: -signal.target };
  if (signal.breakevenAt !== undefined) out.breakevenAt = -signal.breakevenAt;
  if (signal.cancelAbove !== undefined) out.cancelAbove = -signal.cancelAbove;
  return out;
}

/**
 * An open or pending position, kept in its own price space (negated for shorts), so one set of
 * long-only rules handles both sides.
 */
type Position = {
  side: "long" | "short";
  record: TradeRecord;
  entry: number;
  stop: number;
  initialStop: number;
  target: number;
  highest: number;
  breakevenAt?: number;
};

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
  const intraday = config.product === "MIS";
  const all: TradeRecord[] = [];
  const days: BacktestResult["days"] = [];
  const charges = (t: TradeRecord) => chargesOf(t, ratesFor(config, t));
  // Mirror-image series for short trades, built once.
  const mirrored = new Map<string, Candle[]>();
  for (const [symbol, candles] of candlesBySymbol) mirrored.set(symbol, candles.map(mirror));

  const dates = new Set<string>();
  for (const candles of candlesBySymbol.values()) for (const c of candles) dates.add(istDate(c.time));
  const sortedDates = [...dates].sort().filter((d) => !from || d >= from);

  // Delivery positions live across days, so these sit outside the day loop.
  const open = new Map<string, Position>();
  const pending = new Map<string, EntrySignal & { placedAt: number }>();
  const lastSeen = new Map<string, Candle>();

  const close = (symbol: string, p: Position, priceInSpace: number, reason: string, at: number) => {
    const t = p.record;
    const sign = p.side === "short" ? -1 : 1;
    t.status = "closed";
    t.exitPrice = round2(sign * priceInSpace);
    t.exitReason = reason;
    t.exitTime = at;
    t.pnl = round2((priceInSpace - p.entry) * t.quantity);
    open.delete(symbol);
    return t.pnl - charges(t);
  };
  // A fill price made worse by slippage, in a position's own price space.
  const worseBuy = (x: number) => x + Math.abs(x) * slip;
  const worseSell = (x: number) => x - Math.abs(x) * slip;

  for (const date of sortedDates) {
    const dayTrades: TradeRecord[] = [];
    // Intraday orders do not survive the day; delivery orders signalled at the close fill at the next open.
    if (intraday) pending.clear();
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
        const real = candles[index] as Candle;
        lastSeen.set(symbol, real);
        const space = (side: "long" | "short") => (side === "short" ? mirror(real) : real);

        // A pending entry: market at this open, or limit when this candle trades through it.
        const plan = pending.get(symbol);
        if (plan) {
          const side = plan.side ?? "long";
          const c = space(side);
          const lv = toSpace(plan);
          let fill: number | undefined;
          if (halted || (intraday && startMinute >= minutesOf(s.squareOff))) pending.delete(symbol);
          else if (plan.order !== "limit") {
            pending.delete(symbol);
            fill = round2(worseBuy(c.open));
          } else if (time >= plan.placedAt + (plan.expiresAfterMin ?? 60) * 60_000) pending.delete(symbol);
          else if (c.low <= lv.entry) {
            pending.delete(symbol);
            fill = round2(Math.min(c.open, lv.entry));
          } else if (lv.cancelAbove !== undefined && c.high >= lv.cancelAbove) pending.delete(symbol);
          if (fill !== undefined && fill > lv.stop) {
            const committed = [...open.values()].reduce(
              (sum, o) => sum + Math.abs(o.entry) * o.record.quantity,
              0,
            );
            const price = Math.abs(fill);
            const size = positionSize(
              config,
              capital,
              price,
              price - (fill - lv.stop),
              committed,
              capital - committed,
            );
            if (size.quantity > 0) {
              const sign = side === "short" ? -1 : 1;
              const record: TradeRecord = {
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
                highest: price,
                entryPrice: round2(sign * fill),
                entryTime: time,
                strategy: strategy.name,
              };
              if (side === "short") record.side = "short";
              if (plan.breakevenAt !== undefined) record.breakevenAt = plan.breakevenAt;
              const position: Position = {
                side,
                record,
                entry: fill,
                stop: lv.stop,
                initialStop: lv.stop,
                target: lv.target,
                highest: fill,
              };
              if (lv.breakevenAt !== undefined) position.breakevenAt = lv.breakevenAt;
              open.set(symbol, position);
              dayTrades.push(record);
            }
          }
        }

        // Manage an open position through this candle.
        const held = open.get(symbol);
        if (held && held.record.entryTime !== undefined) {
          const c = space(held.side);
          if (intraday && startMinute >= minutesOf(s.squareOff))
            realized += close(symbol, held, worseSell(c.open), "square-off time", time);
          else if (c.open <= held.stop) realized += close(symbol, held, worseSell(c.open), "stop", time);
          else if (c.low <= held.stop) realized += close(symbol, held, worseSell(held.stop), "stop", time);
          else if (c.high >= held.target)
            realized += close(symbol, held, worseSell(Math.max(held.target, c.open)), "target", time);
          else {
            const series = held.side === "short" ? (mirrored.get(symbol) as Candle[]) : (candles as Candle[]);
            held.highest = Math.max(held.highest, c.high);
            const trade: Parameters<Strategy["exit"]>[0] = {
              entry: held.entry,
              stop: held.stop,
              initialStop: held.initialStop,
              target: held.target,
              highest: held.highest,
            };
            if (held.breakevenAt !== undefined) trade.breakevenAt = held.breakevenAt;
            const decision = strategy.exit(trade, c.close, series.slice(Math.max(0, index - 400), index + 1));
            held.stop = Math.max(held.stop, decision.stop);
            if (decision.exit && decision.reason !== "stop" && decision.reason !== "target") {
              realized += close(symbol, held, worseSell(c.close), decision.reason, time + interval);
            }
          }
        }

        if (!halted && realized <= -(capital * config.risk.maxDailyLossPct) / 100) {
          halted = true;
          for (const [sym, p] of [...open]) {
            if (!intraday && !dayTrades.includes(p.record)) continue; // older delivery holdings keep their own stops
            const last = lastSeen.get(sym) ?? real;
            realized += close(
              sym,
              p,
              worseSell(p.side === "short" ? -last.close : last.close),
              "daily loss limit",
              time + interval,
            );
          }
        }

        // Look for an entry on this closed candle.
        if (
          halted ||
          open.has(symbol) ||
          pending.has(symbol) ||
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
        if (real.close < config.risk.minPrice || real.close > config.risk.maxPrice) continue;
        const verdict = strategy.entry(
          candles.slice(Math.max(0, index - (strategy.lookbackBars ?? 400)), index + 1),
        );
        if (verdict.action !== "buy") continue;
        // Short selling is intraday only in Indian cash equities.
        if (verdict.side === "short" && !intraday) continue;
        pending.set(symbol, { ...verdict, placedAt: time + interval });
      }
    }
    // End of the day: intraday positions still open are closed at the last price.
    if (intraday) {
      for (const [symbol, p] of [...open]) {
        const last = lastSeen.get(symbol);
        const lastInSpace = last ? (p.side === "short" ? -last.close : last.close) : p.entry;
        realized += close(
          symbol,
          p,
          worseSell(lastInSpace),
          "square-off time",
          last ? last.time + interval : (p.record.entryTime ?? 0),
        );
      }
    }
    all.push(...dayTrades);
    if (dayTrades.length || realized !== 0)
      days.push({ date, net: round2(realized), trades: dayTrades.length });
  }
  // End of the data: delivery positions still held are valued at the last price.
  for (const [symbol, p] of [...open]) {
    const last = lastSeen.get(symbol);
    const lastInSpace = last ? (p.side === "short" ? -last.close : last.close) : p.entry;
    const net = close(symbol, p, lastInSpace, "end of data (still held)", last ? last.time + interval : 0);
    const day = days.at(-1);
    if (day) day.net = round2(day.net + net);
  }
  return { trades: all, days, stats: statsOf(all, days, capital, config) };
}

function statsOf(
  trades: TradeRecord[],
  days: BacktestResult["days"],
  capital: number,
  config: TraderConfig,
): BacktestResult["stats"] {
  const pnls = trades.map((t) => (t.pnl ?? 0) - chargesOf(t, ratesFor(config, t)));
  const wins = pnls.filter((p) => p > 0);
  const losses = pnls.filter((p) => p <= 0);
  const gross = round2(trades.reduce((s, t) => s + (t.pnl ?? 0), 0));
  const charges = round2(trades.reduce((s, t) => s + chargesOf(t, ratesFor(config, t)), 0));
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
