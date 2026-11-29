// SPDX-License-Identifier: Apache-2.0
/**
 * The risk guard: every entry passes through it, and nothing here can be skipped by the strategy or
 * from Telegram. It enforces the allocated capital, position size from the stop distance, open-position
 * and trade-count limits, the daily loss limit, cool-downs, the price band, the order rate and the
 * trading window.
 */

import { isTradingDay, istDate, istMinutes, minutesOf } from "./clock.js";
import type { TraderConfig } from "./config.js";
import { type Control, type DayState, dayPnl } from "./state.js";

export type Verdict = { ok: true } | { ok: false; reason: string };

const ACTIVE = new Set(["awaiting approval", "entering", "open", "exiting"]);

/** The capital in force today: what was set from the phone, else the settings. */
export function capitalOf(config: TraderConfig, control: Control): number {
  return control.capital ?? config.capital;
}

/** Money already committed to the day's live trades (at entry price). */
export function exposure(day: DayState): number {
  return day.trades
    .filter((t) => ACTIVE.has(t.status))
    .reduce((sum, t) => sum + (t.entryPrice ?? t.signalPrice) * t.quantity, 0);
}

/**
 * How many shares to buy: the fewest of what the per-trade risk allows (loss at the stop), what one
 * position may take, what is left of the capital, and the broker's available cash.
 */
export function positionSize(
  config: TraderConfig,
  capital: number,
  entry: number,
  stop: number,
  committed: number,
  available: number,
): { quantity: number } | { quantity: 0; reason: string } {
  const perShare = entry - stop;
  if (!(perShare > 0)) return { quantity: 0, reason: "stop is not below the entry" };
  const byRisk = Math.floor((capital * config.risk.riskPerTradePct) / 100 / perShare);
  const byPosition = Math.floor((capital * config.risk.maxPositionPct) / 100 / entry);
  const byCapital = Math.floor(Math.max(0, capital - committed) / entry);
  const byCash = Math.floor(Math.max(0, available) / entry);
  const quantity = Math.min(byRisk, byPosition, byCapital, byCash);
  if (quantity >= 1) return { quantity };
  const limit =
    quantity === byCash
      ? "available cash"
      : quantity === byCapital
        ? "capital left"
        : quantity === byPosition
          ? "position cap"
          : "risk per trade";
  return { quantity: 0, reason: `not even one share fits the ${limit}` };
}

/** Whether the day's loss has reached the limit. */
export function lossLimitHit(
  config: TraderConfig,
  day: DayState,
  prices: ReadonlyMap<string, number>,
): boolean {
  const { realized, unrealized } = dayPnl(day, prices);
  return realized + unrealized <= -(day.capital * config.risk.maxDailyLossPct) / 100;
}

/** Whether a new trade in `symbol` at `price` may be opened now. */
export function canEnter(
  config: TraderConfig,
  control: Control,
  day: DayState,
  symbol: string,
  price: number,
  now: number,
  prices: ReadonlyMap<string, number> = new Map(),
): Verdict {
  const no = (reason: string): Verdict => ({ ok: false, reason });
  if (control.paused) return no("paused from Telegram");
  if (day.halted) return no(`halted: ${day.halted}`);
  if (!isTradingDay(istDate(now), config.holidays)) return no("not a trading day");
  const minute = istMinutes(now);
  if (minute < minutesOf(config.session.entryFrom) || minute >= minutesOf(config.session.entryUntil)) {
    return no(`outside the entry window ${config.session.entryFrom}–${config.session.entryUntil}`);
  }
  const active = day.trades.filter((t) => ACTIVE.has(t.status));
  if (active.some((t) => t.symbol === symbol)) return no(`already trading ${symbol}`);
  if (active.length >= config.risk.maxOpenPositions)
    return no(`${config.risk.maxOpenPositions} positions already open`);
  const taken = day.trades.filter((t) => t.status !== "cancelled" && t.status !== "rejected").length;
  if (taken >= config.risk.maxTradesPerDay)
    return no(`daily trade limit (${config.risk.maxTradesPerDay}) reached`);
  if (lossLimitHit(config, day, prices))
    return no(`daily loss limit (${config.risk.maxDailyLossPct}%) reached`);
  const past = day.trades.filter((t) => t.symbol === symbol && t.status === "closed");
  if (config.risk.noReentryAfterStop && past.some((t) => t.exitReason === "stop"))
    return no(`${symbol} hit its stop earlier today`);
  const lastExit = Math.max(0, ...past.map((t) => t.exitTime ?? 0));
  if (lastExit && now - lastExit < config.risk.reentryCooldownMin * 60_000)
    return no(`${symbol} is cooling down after its last exit`);
  if (price < config.risk.minPrice || price > config.risk.maxPrice) {
    return no(`price ₹${price} outside ₹${config.risk.minPrice}–₹${config.risk.maxPrice}`);
  }
  if (!canOrder(config, day, now)) return no("order rate limit");
  return { ok: true };
}

/** Whether another order fits the per-minute limit. */
export function canOrder(config: TraderConfig, day: DayState, now: number): boolean {
  day.orderTimes = day.orderTimes.filter((t) => now - t < 60_000);
  return day.orderTimes.length < config.risk.maxOrdersPerMinute;
}

/** Round a price to the instrument's tick (₹0.05 for most NSE equities), down for sells and up for buys. */
export function toTick(price: number, tick: number, direction: "up" | "down"): number {
  const steps = price / tick;
  const rounded = direction === "up" ? Math.ceil(steps - 1e-9) : Math.floor(steps + 1e-9);
  return Math.round(rounded * tick * 100) / 100;
}
