// SPDX-License-Identifier: Apache-2.0
/**
 * The momentum paper account: holds the 10 large NSE stocks that rose most steadily over the past year,
 * reviewed on the last trading day of March, June, September and December. Simulated money only: this
 * module has no broker and cannot place an order.
 *
 * - Universe: the 200 most traded NSE stocks (median traded value at the last three month ends).
 * - Score: the return from 12 months ago to 1 month ago, divided by the volatility of daily returns.
 * - A holding stays while it ranks in the top 20, so the account does not trade needlessly.
 * - Decisions use closing prices; trades fill at the next trading day's open, plus slippage and
 *   Zerodha delivery charges. Whole shares only, so a stock dearer than one slot is passed over.
 * - The same money in NIFTYBEES (a Nifty 50 ETF), bought at the same open, is the yardstick.
 */

import type { ChargeRates } from "./config.js";

export type Bar = { date: string; open: number; close: number; adj: number };
/** Prices as Yahoo gives them: open and close adjusted for later splits, adj also for dividends. */
export type Series = {
  bars: Map<string, Bar>;
  splits: { date: string; ratio: number }[];
  dividends: { date: string; amount: number }[];
};

export type Holding = { symbol: string; quantity: number; cost: number; since: string };
export type Trade = {
  date: string;
  symbol: string;
  side: "BUY" | "SELL";
  quantity: number;
  price: number;
  charges: number;
  pnl?: number;
};
export type Account = {
  version: 1;
  startCash: number;
  cash: number;
  holdings: Holding[];
  /** Trades decided at a close, waiting for the next open. */
  pending: { decided: string; sell: string[]; buy: string[] } | null;
  /** The last trading day fully processed. */
  lastDate: string;
  lastReview: string | null;
  /** Make the first review at once instead of waiting for a quarter end. */
  startNow?: true;
  /** The same starting money in NIFTYBEES, from the first purchase on. */
  benchmark: { units: number; since: string } | null;
  trades: Trade[];
  history: { date: string; value: number; benchmark: number }[];
};

export type Market = {
  /** Completed trading days, oldest first. */
  calendar: readonly string[];
  /** Load prices for these symbols; those without data are left out. */
  prices(symbols: readonly string[]): Promise<Map<string, Series>>;
  /** The most traded stocks as of a trading day, or null when NSE has not published that day's file yet. */
  universe(date: string): Promise<string[] | null>;
  /** A ready-made ranking, best first, used instead of scoring the universe; null when not made yet. */
  ranking?(date: string): Promise<string[] | null>;
  /** The trading day after `date` (from the holiday list, so it works for the future). */
  next(date: string): string;
};

export type Options = {
  slots: number;
  slippage: number;
  rates: ChargeRates;
  /** A holding stays while it ranks this high (twice the slots when unset). */
  keepWithin?: number;
};
export type Event = { date: string; text: string };

const BENCHMARK = "NIFTYBEES";

export function newAccount(startCash: number, lastDate: string): Account {
  return {
    version: 1,
    startCash,
    cash: startCash,
    holdings: [],
    pending: null,
    lastDate,
    lastReview: null,
    benchmark: null,
    trades: [],
    history: [],
  };
}

/** Charges on one side of a delivery trade. */
export function sideCharges(side: "BUY" | "SELL", value: number, rates: ChargeRates): number {
  const brokerage = Math.min(rates.brokerageCap, (value * rates.brokeragePct) / 100);
  const stt = (value * (side === "BUY" ? (rates.sttBuyPct ?? 0) : rates.sttSellPct)) / 100;
  const exchange = (value * rates.exchangePct) / 100;
  const sebi = (value / 1e7) * rates.sebiPerCrore;
  const stamp = side === "BUY" ? (value * rates.stampBuyPct) / 100 : 0;
  const gst = ((brokerage + exchange + sebi) * rates.gstPct) / 100;
  return round2(
    brokerage + stt + exchange + sebi + stamp + gst + (side === "SELL" ? (rates.dpPerSell ?? 0) : 0),
  );
}

/** What a share actually cost on `date`: undoes the adjustment for splits that came later. */
export function actual(series: Series, date: string, price: number): number {
  return series.splits.reduce((p, s) => (s.date > date ? p * s.ratio : p), price);
}

/**
 * Adjusted closes on the calendar up to `date`. Gaps of up to 10 days carry the last price. A one-day
 * move beyond -70% or +70% is taken as a data error (an unadjusted split) and smoothed over.
 */
function closes(series: Series, days: readonly string[]): (number | null)[] {
  let last: number | null = null;
  let previous: number | null = null;
  let seen = -99;
  let factor = 1;
  return days.map((day, i) => {
    const v = series.bars.get(day)?.adj;
    if (v && v > 0) {
      if (previous && (v / previous < 0.3 || v / previous > 1.7)) factor *= previous / v;
      previous = v;
      last = v * factor;
      seen = i;
    }
    return i - seen <= 10 ? last : null;
  });
}

/** Steady momentum on the last of `days`, or null without a full year of prices. */
export function score(series: Series, days: readonly string[]): number | null {
  const p = closes(series, days.slice(-280));
  const i = p.length - 1;
  const [now, month, half, year] = [p[i], p[i - 21], p[i - 126], p[i - 252]];
  if (!now || !month || !half || !year) return null;
  const returns: number[] = [];
  for (let j = i - 249; j <= i; j++) {
    const a = p[j - 1];
    const b = p[j];
    if (a && b) returns.push(b / a - 1);
  }
  const mean = returns.reduce((a, b) => a + b, 0) / returns.length;
  const sd = Math.sqrt(returns.reduce((a, b) => a + (b - mean) ** 2, 0) / returns.length);
  return sd > 0 ? (month / year - 1) / sd : null;
}

/** Bring the account up to the last completed trading day. Changes `account`; returns what happened. */
export async function advance(account: Account, market: Market, options: Options): Promise<Event[]> {
  const events: Event[] = [];
  const days = market.calendar;
  for (let i = days.findIndex((d) => d > account.lastDate); i >= 0 && i < days.length; i++) {
    const day = days[i] as string;
    const before = days[i - 1];
    // A quarter end that the holiday list did not foresee: review on it now, before today's open.
    if (before && quarterEnds(before, day) && account.lastReview !== before && before >= account.lastDate) {
      const done = await review(account, market, options, i - 1, events);
      if (!done) return events;
    }
    const held = account.holdings.map((h) => h.symbol);
    const wanted = [...held, ...(account.pending?.buy ?? []), BENCHMARK];
    const prices = await market.prices(wanted);
    const missing = wanted.filter((s) => !prices.has(s));
    if (missing.length) throw new Error(`no prices for ${missing.join(", ")}`);

    corporateActions(account, prices, before ?? account.lastDate, day, events);
    if (account.pending) fill(account, prices, day, options, events);

    const value = worth(account, prices, days.slice(0, i + 1));
    const etf = lastClose(prices.get(BENCHMARK) as Series, days.slice(0, i + 1));
    if (account.benchmark) {
      account.history.push({
        date: day,
        value: round2(value),
        benchmark: round2(account.benchmark.units * actual(prices.get(BENCHMARK) as Series, day, etf)),
      });
    }
    if (quarterEnds(day, market.next(day)) && account.lastReview !== day) {
      const done = await review(account, market, options, i, events);
      if (!done) {
        // Undo nothing: the day itself is complete, only the review waits. The next run picks it up here.
        account.lastDate = day;
        return events;
      }
    }
    account.lastDate = day;
  }
  // A review that was waiting for NSE's file, with no newer trading day yet.
  const last = days.at(-1);
  const due = (d: string) =>
    (quarterEnds(d, market.next(d)) && account.lastReview !== d) || (account.startNow && !account.lastReview);
  if (last && last === account.lastDate && due(last))
    await review(account, market, options, days.length - 1, events);
  return events;
}

function quarterEnds(day: string, next: string): boolean {
  return day.slice(0, 7) !== next.slice(0, 7) && Number(day.slice(5, 7)) % 3 === 0;
}

/** Choose the stocks as of trading day `i`. False when NSE's list for the day is not out yet. */
async function review(
  account: Account,
  market: Market,
  options: Options,
  i: number,
  events: Event[],
): Promise<boolean> {
  const day = market.calendar[i] as string;
  const days = market.calendar.slice(0, i + 1);
  const held = account.holdings.map((h) => h.symbol);
  const ranking = market.ranking
    ? await ready(market, await market.ranking(day), held, days)
    : await rank(market, await market.universe(day), held, days);
  if (!ranking) return false;
  const { ranked, prices } = ranking;
  if (ranked.length < options.slots * 5)
    throw new Error(`only ${ranked.length} stocks could be ranked; not reviewing`);
  const keep = held.filter((s) => {
    const rank = ranked.indexOf(s);
    return rank >= 0 && rank < (options.keepWithin ?? options.slots * 2);
  });
  const slot = worth(account, prices, days) / options.slots;
  const affordable = (symbol: string) => {
    const s = prices.get(symbol) as Series;
    return actual(s, day, lastClose(s, days)) <= slot;
  };
  const buy = ranked
    .filter((s) => !held.includes(s) && affordable(s))
    .slice(0, Math.max(0, options.slots - keep.length));
  const sell = held.filter((s) => !keep.includes(s));
  account.pending = buy.length || sell.length ? { decided: day, sell, buy } : null;
  account.lastReview = day;
  events.push({
    date: day,
    text: [
      held.length ? "Quarterly review." : "First picks.",
      ...(held.length ? [`Keep: ${keep.join(", ") || "none"}`, `Sell: ${sell.join(", ") || "none"}`] : []),
      `Buy: ${buy.join(", ") || "none"}`,
      ...(account.pending ? ["Trades fill at the next market open."] : []),
    ].join("\n"),
  });
  return true;
}

type Ranking = { ranked: string[]; prices: Map<string, Series> } | null;

/** Score the universe by steady momentum, best first. */
async function rank(
  market: Market,
  names: string[] | null,
  held: string[],
  days: readonly string[],
): Promise<Ranking> {
  if (!names) return null;
  const prices = await market.prices([...new Set([...names, ...held])]);
  const ranked = names
    .flatMap((symbol) => {
      const s = prices.get(symbol);
      const points = s && score(s, days);
      return typeof points === "number" ? [{ symbol, points }] : [];
    })
    .sort((a, b) => b.points - a.points)
    .map((r) => r.symbol);
  return { ranked, prices };
}

/** Use a ready-made ranking, leaving out stocks without a recent price to trade on. */
async function ready(
  market: Market,
  names: string[] | null,
  held: string[],
  days: readonly string[],
): Promise<Ranking> {
  if (!names) return null;
  const prices = await market.prices([...new Set([...names, ...held])]);
  const recent = days.slice(-5);
  const ranked = names.filter((n) => recent.some((d) => prices.get(n)?.bars.has(d)));
  return { ranked, prices };
}

/** Apply splits, bonuses and dividends that took effect after `since`, up to and including `day`. */
function corporateActions(
  account: Account,
  prices: Map<string, Series>,
  since: string,
  day: string,
  events: Event[],
): void {
  const due = (d: string) => d > since && d <= day;
  if (account.benchmark) {
    const etf = prices.get(BENCHMARK) as Series;
    for (const split of etf.splits.filter((x) => due(x.date))) account.benchmark.units *= split.ratio;
  }
  for (const h of account.holdings) {
    const s = prices.get(h.symbol) as Series;
    for (const split of s.splits.filter((x) => due(x.date))) {
      h.quantity = Math.floor(h.quantity * split.ratio + 1e-9);
      events.push({ date: day, text: `${h.symbol} split or bonus: now ${h.quantity} shares` });
    }
    for (const d of s.dividends.filter((x) => due(x.date))) {
      const paid = round2(actual(s, d.date, d.amount) * h.quantity);
      account.cash = round2(account.cash + paid);
      events.push({ date: day, text: `${h.symbol} dividend: ₹${paid}` });
    }
  }
}

/** Trade the pending list at the day's open. A stock that did not open stays on the sell list. */
function fill(
  account: Account,
  prices: Map<string, Series>,
  day: string,
  options: Options,
  events: Event[],
): void {
  const pending = account.pending;
  if (!pending) return;
  const open = (symbol: string) => {
    const s = prices.get(symbol);
    const bar = s?.bars.get(day);
    return s && bar && bar.open > 0 ? actual(s, day, bar.open) : null;
  };
  const done: string[] = [];
  const waiting: string[] = [];
  for (const symbol of pending.sell) {
    const h = account.holdings.find((x) => x.symbol === symbol);
    if (!h) continue;
    const at = open(symbol) ?? stopped(prices.get(symbol) as Series, day);
    if (at === null) {
      waiting.push(symbol);
      continue;
    }
    const price = round2(at * (1 - options.slippage));
    const charges = sideCharges("SELL", price * h.quantity, options.rates);
    const pnl = round2(price * h.quantity - charges - h.cost);
    account.cash = round2(account.cash + price * h.quantity - charges);
    account.holdings = account.holdings.filter((x) => x !== h);
    account.trades.push({ date: day, symbol, side: "SELL", quantity: h.quantity, price, charges, pnl });
    done.push(
      `Sold ${h.quantity} ${symbol} at ₹${price} (${pnl >= 0 ? "profit" : "loss"} ₹${Math.abs(pnl)})`,
    );
  }

  const targets = pending.buy.flatMap((symbol) => {
    const at = open(symbol);
    return at === null ? [] : [{ symbol, price: round2(at * (1 + options.slippage)), quantity: 0 }];
  });
  const keptValue = account.holdings.reduce((sum, h) => {
    const at = open(h.symbol);
    return sum + (at === null ? h.cost : at * h.quantity);
  }, 0);
  const slot = (account.cash + keptValue) / options.slots;
  // Hold back enough for charges, then buy whole shares; leftover cash tops up the smallest positions.
  let spendable = account.cash * 0.998;
  for (const t of targets) {
    t.quantity = Math.floor(Math.min(slot, spendable) / t.price);
    spendable -= t.quantity * t.price;
  }
  for (;;) {
    const room = targets
      .filter((t) => t.price <= spendable && (t.quantity + 1) * t.price <= slot * 1.25)
      .sort((a, b) => a.quantity * a.price - b.quantity * b.price)[0];
    if (!room) break;
    room.quantity += 1;
    spendable -= room.price;
  }
  for (const t of targets.filter((x) => x.quantity > 0)) {
    const value = t.price * t.quantity;
    const charges = sideCharges("BUY", value, options.rates);
    account.cash = round2(account.cash - value - charges);
    account.holdings.push({
      symbol: t.symbol,
      quantity: t.quantity,
      cost: round2(value + charges),
      since: day,
    });
    account.trades.push({
      date: day,
      symbol: t.symbol,
      side: "BUY",
      quantity: t.quantity,
      price: t.price,
      charges,
    });
    done.push(`Bought ${t.quantity} ${t.symbol} at ₹${t.price}`);
  }
  account.pending = waiting.length ? { decided: pending.decided, sell: waiting, buy: [] } : null;
  if (waiting.length) done.push(`Could not sell yet (no trading): ${waiting.join(", ")}`);

  if (!account.benchmark) {
    const etf = prices.get(BENCHMARK) as Series;
    const bar = etf.bars.get(day);
    if (bar) {
      const price = actual(etf, day, bar.open) * (1 + options.slippage);
      const money = account.startCash - sideCharges("BUY", account.startCash, options.rates);
      account.benchmark = { units: money / price, since: day };
    }
  }
  if (done.length) events.push({ date: day, text: done.join("\n") });
}

/** The last price of a stock that has not traded for over 30 days (delisted or merged), else null. */
function stopped(series: Series, day: string): number | null {
  const last = [...series.bars.values()].filter((b) => b.date <= day).at(-1);
  if (!last || Date.parse(day) - Date.parse(last.date) <= 30 * 86_400_000) return null;
  return actual(series, day, last.close);
}

function lastClose(series: Series, days: readonly string[]): number {
  for (let i = days.length - 1; i >= 0; i--) {
    const bar = series.bars.get(days[i] as string);
    if (bar) return bar.close;
  }
  throw new Error("no closing price");
}

/** Cash plus holdings at the last of `days`' close. */
export function worth(account: Account, prices: Map<string, Series>, days: readonly string[]): number {
  const day = days.at(-1) as string;
  return account.holdings.reduce((sum, h) => {
    const s = prices.get(h.symbol) as Series;
    return sum + h.quantity * actual(s, day, lastClose(s, days));
  }, account.cash);
}

const percent = (now: number, start: number) => `${((now / start - 1) * 100).toFixed(1)}%`;

/** The account in a few lines, for Telegram. */
export function summary(account: Account): string {
  const last = account.history.at(-1);
  if (!last) return `No stocks yet. ₹${account.cash} in paper cash; waiting for the first review.`;
  return [
    `Value ₹${last.value} (${percent(last.value, account.startCash)} since ${account.benchmark?.since})`,
    `Same money in a Nifty ETF: ₹${last.benchmark} (${percent(last.benchmark, account.startCash)})`,
    `${account.holdings.length} stocks, ₹${account.cash} cash`,
  ].join("\n");
}

/** The full account as Markdown. */
export function accountReport(account: Account, name = "Momentum paper account"): string {
  const lines = [
    `# ${name}`,
    "",
    `Simulated money only. Up to date as of ${account.lastDate}; last review ${account.lastReview ?? "none yet"}.`,
    "",
    ...summary(account)
      .split("\n")
      .map((l) => `- ${l}`),
    "",
    "## Holdings",
    "",
    "| Stock | Shares | Paid (with charges) | Since |",
    "|---|---:|---:|---|",
    ...account.holdings.map((h) => `| ${h.symbol} | ${h.quantity} | ₹${h.cost} | ${h.since} |`),
    "",
    "## Trades, newest first",
    "",
    "| Date | Side | Stock | Shares | Price | Charges | Profit or loss |",
    "|---|---|---|---:|---:|---:|---:|",
    ...[...account.trades]
      .reverse()
      .map(
        (t) =>
          `| ${t.date} | ${t.side} | ${t.symbol} | ${t.quantity} | ₹${t.price} | ₹${t.charges} | ${t.pnl === undefined ? "" : `₹${t.pnl}`} |`,
      ),
    "",
    "_Before tax. An experiment, not investment advice._",
  ];
  return `${lines.join("\n")}\n`;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}
