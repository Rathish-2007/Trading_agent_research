// SPDX-License-Identifier: Apache-2.0
/**
 * The trading day, run as a loop of ticks (every `execution.pollSec` seconds):
 *
 *   08:30  ask for the day's Kite login if there is no valid session; pre-market research (optional)
 *   09:15  market opens: track orders, positions and stops from here on
 *   09:30  entries open: at each closed candle, scan the watchlist, rank signals, pass them through the
 *          risk guard, and enter (or ask on Telegram first)
 *   14:45  entries close; open trades are still managed (trailing stop, target, trend break)
 *   15:10  square off every intraday position
 *   15:40  end-of-day report, sent to Telegram
 *
 * The day loss limit, /stop and /pause act at once at any time. Every decision is written to the day's
 * state file and the report.
 */

import { addDays, isTradingDay, istClock, istDate, istInstant, istMinutes, minutesOf } from "./clock.js";
import type { TraderConfig } from "./config.js";
import type { KiteClient } from "./kite.js";
import type { PaperBroker } from "./paper.js";
import { canEnter, canOrder, capitalOf, exposure, lossLimitHit, positionSize, toTick } from "./risk.js";
import {
  type Control,
  type DayState,
  dayPnl,
  log,
  round2,
  type StateStore,
  type TradeRecord,
} from "./state.js";
import { type Strategy, trendCandles } from "./strategies.js";
import type { EntrySignal } from "./strategy.js";
import { type Broker, BrokerError, type Candle, INTERVAL_MS, type Order } from "./types.js";

/** Where messages to you go: Telegram, or the console when Telegram is not set up. */
export interface Notifier {
  send(text: string): Promise<void>;
  askApproval(trade: TradeRecord, text: string): Promise<void>;
  sendFile(path: string, caption: string): Promise<void>;
}

/** Optional AI research from TradingAgents. */
export interface Research {
  morning(
    watchlist: readonly string[],
    date: string,
  ): Promise<{ avoid: string[]; prefer: string[]; notes: string }>;
  commentary(summary: string): Promise<string>;
}

export type Reporter = (
  day: DayState,
  config: TraderConfig,
  commentary: string,
) => Promise<{ markdown: string; pdf?: string; text: string }>;

export type EngineDeps = {
  config: TraderConfig;
  broker: Broker;
  store: StateStore;
  notifier: Notifier;
  reporter: Reporter;
  /** The Kite client for logins and data (also behind the paper broker). */
  kite?: KiteClient;
  research?: Research;
  /** The strategy to trade; the built-in trend-candles strategy when not given. */
  strategy?: Strategy;
  now?: () => number;
};

export class TraderEngine {
  readonly config: TraderConfig;
  private readonly broker: Broker;
  private readonly store: StateStore;
  private readonly notifier: Notifier;
  private readonly reporter: Reporter;
  private readonly kite: KiteClient | undefined;
  private readonly research: Research | undefined;
  readonly strategy: Strategy;
  private readonly now: () => number;
  private day: DayState;
  private control: Control;
  private readonly candles = new Map<string, Candle[]>();
  private lastScan = 0;
  private needsLogin = false;
  private lastLoginPrompt = 0;
  private researching = false;
  private busy = false;

  constructor(deps: EngineDeps) {
    this.config = deps.config;
    this.broker = deps.broker;
    this.store = deps.store;
    this.notifier = deps.notifier;
    this.reporter = deps.reporter;
    this.kite = deps.kite;
    this.research = deps.research;
    this.strategy = deps.strategy ?? trendCandles(deps.config.strategy);
    this.now = deps.now ?? Date.now;
    this.control = this.store.loadControl();
    const date = istDate(this.now());
    this.day = this.store.loadDay(date, this.config.mode, capitalOf(this.config, this.control));
    const token = this.store.loadToken(date);
    if (token && this.kite && !this.config.kite.accessToken) this.kite.setAccessToken(token);
  }

  get state(): Readonly<DayState> {
    return this.day;
  }

  get controls(): Readonly<Control> {
    return this.control;
  }

  watchlist(): string[] {
    return this.control.watchlist ?? this.config.watchlist;
  }

  // The loop ------------------------------------------------------------------------------------------

  /** One step of the day. Never throws: failures are logged and sent, and the next tick tries again. */
  async tick(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      await this.step();
    } catch (error) {
      await this.failure(error);
    } finally {
      this.busy = false;
    }
  }

  private async step(): Promise<void> {
    const now = this.now();
    this.rollover(now);
    if (!isTradingDay(this.day.date, this.config.holidays)) return;
    const minute = istMinutes(now);
    const s = this.config.session;
    if (minute >= minutesOf(s.login) && minute < minutesOf(s.close)) await this.ensureLogin(now);
    if (this.needsLogin) return;
    if (minute >= minutesOf(s.login) && minute < minutesOf(s.entryUntil) && !this.day.research)
      this.startResearch();
    if (minute >= minutesOf(s.open) && minute < minutesOf(s.close)) {
      await this.manage(now);
      const pastSquareOff = minute >= minutesOf(s.squareOff) && this.config.product === "MIS";
      // After square-off time (or a halt), keep exiting until nothing is left: an exit that was rejected
      // goes back to open, and is tried again on the next tick.
      if ((pastSquareOff || this.day.halted) && this.hasActive()) {
        await this.squareOff(pastSquareOff ? "square-off time" : (this.day.halted ?? "halted"));
      }
      if (pastSquareOff && !this.day.squaredOff) {
        this.day.squaredOff = true;
        this.save();
      } else if (!pastSquareOff && minute >= minutesOf(s.entryFrom) && minute < minutesOf(s.entryUntil)) {
        await this.scanIfCandleClosed(now);
      }
    }
    if (
      minute >= minutesOf(s.report) &&
      !this.day.reportSent &&
      (this.day.scans !== undefined || this.day.trades.length + this.day.events.length > 0)
    ) {
      await this.sendReport();
    }
  }

  private rollover(now: number): void {
    const date = istDate(now);
    if (date === this.day.date) return;
    const carried = this.day.trades.filter((t) => t.product === "CNC" && t.status === "open");
    this.control = this.store.loadControl();
    this.day = this.store.loadDay(date, this.config.mode, capitalOf(this.config, this.control));
    if (carried.length && !this.day.trades.length) this.day.trades.push(...carried);
    if (this.broker.name === "paper") (this.broker as PaperBroker).newDay();
    this.candles.clear();
    this.lastScan = 0;
    this.needsLogin = false;
    this.save();
  }

  // Login ---------------------------------------------------------------------------------------------

  private async ensureLogin(now: number): Promise<void> {
    if (!this.kite) return;
    if (this.kite.hasSession() && !this.needsLogin) return;
    this.needsLogin = true;
    if (now - this.lastLoginPrompt > 30 * 60_000) {
      this.lastLoginPrompt = now;
      this.day.loginPrompted = true;
      await this.notifier.send(
        [
          "🔑 Kite login needed for today.",
          `1. Open: ${this.kite.loginUrl()}`,
          "2. Log in. Kite sends you to your redirect URL.",
          "3. Copy that whole URL (it has request_token=…) and send it here as:",
          "/token <the URL>",
        ].join("\n"),
      );
    }
  }

  /** Finish the day's login with the request_token (or the redirect URL holding it). */
  async login(requestTokenOrUrl: string): Promise<string> {
    if (!this.kite) return "This trader has no Kite connection configured.";
    const session = await this.kite.createSession(requestTokenOrUrl);
    this.store.saveToken(istDate(this.now()), session.accessToken);
    this.needsLogin = false;
    log(this.day, "control", `logged in to Kite as ${session.userName} (${session.userId})`, this.now());
    this.save();
    return `✅ Logged in to Kite as ${session.userName}. Mode: ${this.config.mode.toUpperCase()}.`;
  }

  // Research ------------------------------------------------------------------------------------------

  private startResearch(): void {
    if (!this.research || !this.config.ai.enabled || this.researching) return;
    this.researching = true;
    const watchlist = this.watchlist();
    void this.research
      .morning(watchlist, this.day.date)
      .then(async (view) => {
        this.day.research = view;
        log(
          this.day,
          "info",
          `research: prefer ${view.prefer.join(", ") || "none"}; avoid ${view.avoid.join(", ") || "none"}`,
          this.now(),
        );
        this.save();
        await this.notifier.send(
          `🧠 Pre-market research\nPrefer: ${view.prefer.join(", ") || "—"}\nAvoid: ${view.avoid.join(", ") || "—"}\n${view.notes}`.slice(
            0,
            3500,
          ),
        );
      })
      .catch(async (error: unknown) => {
        this.day.research = {
          avoid: [],
          prefer: [],
          notes: `research unavailable: ${(error as Error).message}`,
        };
        this.save();
        await this.notifier.send(
          `🧠 Pre-market research failed: ${(error as Error).message}. Trading on the strategy alone.`,
        );
      })
      .finally(() => {
        this.researching = false;
      });
  }

  // Managing what is open ------------------------------------------------------------------------------

  private async manage(now: number): Promise<void> {
    if (this.broker.name === "paper") await (this.broker as PaperBroker).refresh();
    const live = this.day.trades.filter(
      (t) => t.status !== "closed" && t.status !== "cancelled" && t.status !== "rejected",
    );
    if (!live.length) return;
    const orders = new Map<string, Order>((await this.broker.orders()).map((o) => [o.id, o]));
    const symbols = [...new Set(live.map((t) => t.symbol))];
    const prices = await this.broker.ltp(symbols, this.config.exchange);

    for (const trade of live) {
      if (
        trade.status === "awaiting approval" &&
        now - trade.signalTime > this.config.approval.timeoutSec * 1000
      ) {
        trade.status = "cancelled";
        trade.note = "approval timed out";
        await this.say("signal", `⌛ ${trade.symbol} signal expired without approval.`);
      } else if (trade.status === "entering") await this.checkEntry(trade, orders, prices, now);
      else if (trade.status === "exiting") await this.checkExit(trade, orders, prices, now);
      else if (trade.status === "open") await this.checkOpen(trade, orders, prices);
    }

    if (!this.day.halted && lossLimitHit(this.config, this.day, prices)) {
      const { realized, unrealized } = dayPnl(this.day, prices);
      this.day.halted = `daily loss limit (${this.config.risk.maxDailyLossPct}% of capital)`;
      await this.say(
        "risk",
        `🛑 Daily loss limit hit (P&L ₹${round2(realized + unrealized)}). Squaring off and stopping for today.`,
      );
      await this.squareOff("daily loss limit");
    }
    this.save();
  }

  private async checkEntry(
    trade: TradeRecord,
    orders: Map<string, Order>,
    prices: ReadonlyMap<string, number>,
    now: number,
  ): Promise<void> {
    const order = trade.entryOrderId
      ? (orders.get(trade.entryOrderId) ?? (await this.broker.order(trade.entryOrderId)))
      : undefined;
    if (!order) return;
    if (order.status === "COMPLETE") return this.entered(trade, order.averagePrice, order.filled);
    if (order.status === "REJECTED" || order.status === "CANCELLED") {
      if (order.filled > 0) return this.entered(trade, order.averagePrice, order.filled);
      trade.status = order.status === "REJECTED" ? "rejected" : "cancelled";
      trade.note = order.message ?? `entry order ${order.status.toLowerCase()}`;
      await this.say("order", `⚠️ ${trade.symbol} entry ${order.status.toLowerCase()}: ${trade.note}`);
      return;
    }
    const price = prices.get(trade.symbol);
    const expired =
      trade.expiresAt !== undefined
        ? now > trade.expiresAt
        : now - (trade.entryTime ?? now) > this.config.execution.fillTimeoutSec * 1000;
    const ranAway = trade.cancelAbove !== undefined && price !== undefined && price >= trade.cancelAbove;
    if (expired || ranAway) {
      await this.broker.cancelOrder(order.id);
      const final = await this.broker.order(order.id);
      if (final.filled > 0) return this.entered(trade, final.averagePrice, final.filled);
      trade.status = "cancelled";
      trade.note = ranAway
        ? `price reached ₹${trade.cancelAbove} before the limit filled`
        : "entry not filled in time";
      await this.say("order", `⌛ ${trade.symbol} entry cancelled: ${trade.note}.`);
    }
  }

  private async entered(trade: TradeRecord, price: number, quantity: number): Promise<void> {
    trade.status = "open";
    trade.entryPrice = price;
    trade.quantity = quantity;
    trade.highest = price;
    trade.entryTime = this.now();
    if (trade.stop >= price) {
      // Filled at or below the planned stop (a fast drop during the fill): exit at once rather than hold a trade with no room.
      await this.say(
        "order",
        `⚠️ ${trade.symbol} filled at ₹${price}, at or below its stop ₹${trade.stop}. Exiting.`,
      );
      return this.exit(trade, "stop");
    }
    if (this.config.execution.exchangeStop) await this.placeStop(trade);
    await this.say(
      "order",
      `🟢 BOUGHT ${quantity} ${trade.symbol} @ ₹${price}\nStop ₹${trade.stop} · Target ₹${trade.target}\nWhy: ${trade.reasons.join(", ")}`,
    );
  }

  private async placeStop(trade: TradeRecord): Promise<void> {
    try {
      const { tickSize } = await this.broker.instrument(trade.symbol, this.config.exchange);
      trade.stopOrderId = await this.order({
        symbol: trade.symbol,
        side: "SELL",
        quantity: trade.quantity,
        type: "SL",
        trigger: toTick(trade.stop, tickSize, "down"),
        price: toTick(trade.stop * 0.995, tickSize, "down"),
      });
    } catch (error) {
      await this.say(
        "error",
        `⚠️ Could not place the exchange stop for ${trade.symbol}: ${(error as Error).message}. The bot will watch the stop itself.`,
      );
    }
  }

  private async checkOpen(
    trade: TradeRecord,
    orders: Map<string, Order>,
    prices: ReadonlyMap<string, number>,
  ): Promise<void> {
    if (trade.stopOrderId) {
      const stopOrder = orders.get(trade.stopOrderId);
      if (stopOrder?.status === "COMPLETE") return this.closed(trade, stopOrder.averagePrice, "stop");
      if (stopOrder && (stopOrder.status === "CANCELLED" || stopOrder.status === "REJECTED")) {
        delete trade.stopOrderId;
        await this.say(
          "order",
          `⚠️ ${trade.symbol} exchange stop was ${stopOrder.status.toLowerCase()}; the bot is watching the stop itself.`,
        );
      }
    }
    const price = prices.get(trade.symbol);
    if (price === undefined || trade.entryPrice === undefined) return;
    const open: Parameters<Strategy["exit"]>[0] = {
      entry: trade.entryPrice,
      stop: trade.stop,
      initialStop: trade.initialStop,
      target: trade.target,
      highest: trade.highest,
    };
    if (trade.breakevenAt !== undefined) open.breakevenAt = trade.breakevenAt;
    const decision = this.strategy.exit(open, price, this.candles.get(trade.symbol) ?? []);
    trade.highest = Math.max(trade.highest, price);
    if (decision.stop > trade.stop) {
      const raised = decision.stop;
      const worthMoving = raised - trade.stop >= trade.entryPrice * 0.002;
      trade.stop = raised;
      if (trade.stopOrderId && worthMoving) {
        try {
          const { tickSize } = await this.broker.instrument(trade.symbol, this.config.exchange);
          await this.broker.modifyOrder(trade.stopOrderId, {
            trigger: toTick(raised, tickSize, "down"),
            price: toTick(raised * 0.995, tickSize, "down"),
          });
          log(this.day, "order", `${trade.symbol} stop raised to ₹${raised}`, this.now());
        } catch (error) {
          log(
            this.day,
            "error",
            `${trade.symbol} stop could not be raised: ${(error as Error).message}`,
            this.now(),
          );
        }
      }
    }
    if (decision.exit) await this.exit(trade, decision.reason);
  }

  /** Sell a trade's shares: cancel its exchange stop, then a limit order through the last price. */
  async exit(trade: TradeRecord, reason: string): Promise<void> {
    if (trade.status !== "open") return;
    if (trade.stopOrderId) {
      try {
        await this.broker.cancelOrder(trade.stopOrderId);
      } catch {
        // It may have just filled; the order check below finds out.
      }
      const stopOrder = await this.broker.order(trade.stopOrderId);
      if (stopOrder.status === "COMPLETE") return this.closed(trade, stopOrder.averagePrice, "stop");
      delete trade.stopOrderId;
    }
    const price = (await this.broker.ltp([trade.symbol], this.config.exchange)).get(trade.symbol);
    if (price === undefined) throw new BrokerError(`no price for ${trade.symbol} to exit at`);
    const { tickSize } = await this.broker.instrument(trade.symbol, this.config.exchange);
    trade.exitReason = reason;
    trade.exitOrderId = await this.order({
      symbol: trade.symbol,
      side: "SELL",
      quantity: trade.quantity,
      type: "LIMIT",
      price: toTick(price * (1 - this.config.execution.limitBufferPct / 100), tickSize, "down"),
    });
    trade.status = "exiting";
    trade.exitTime = this.now();
    this.save();
  }

  private async checkExit(
    trade: TradeRecord,
    orders: Map<string, Order>,
    prices: ReadonlyMap<string, number>,
    now: number,
  ): Promise<void> {
    if (!trade.exitOrderId) return;
    const order = orders.get(trade.exitOrderId) ?? (await this.broker.order(trade.exitOrderId));
    if (order.status === "COMPLETE")
      return this.closed(trade, order.averagePrice, trade.exitReason ?? "exit");
    if (order.status === "REJECTED" || order.status === "CANCELLED") {
      trade.status = "open";
      delete trade.exitOrderId;
      await this.say(
        "error",
        `⚠️ ${trade.symbol} exit ${order.status.toLowerCase()}: ${order.message ?? ""}. Will retry.`,
      );
      if (this.config.execution.exchangeStop) await this.placeStop(trade);
      return;
    }
    // Not filled yet: chase the price down so an exit always completes.
    if (now - (trade.exitTime ?? now) > 20_000) {
      const price = prices.get(trade.symbol);
      if (price === undefined) return;
      const { tickSize } = await this.broker.instrument(trade.symbol, this.config.exchange);
      await this.broker.modifyOrder(order.id, {
        price: toTick(price * (1 - (2 * this.config.execution.limitBufferPct) / 100), tickSize, "down"),
      });
      trade.exitTime = now;
    }
  }

  private async closed(trade: TradeRecord, price: number, reason: string): Promise<void> {
    trade.status = "closed";
    trade.exitPrice = price;
    trade.exitReason = reason;
    trade.exitTime = this.now();
    trade.pnl = round2((price - (trade.entryPrice ?? price)) * trade.quantity);
    const { realized } = dayPnl(this.day);
    const icon = trade.pnl >= 0 ? "✅" : "🔻";
    await this.say(
      "order",
      `${icon} SOLD ${trade.quantity} ${trade.symbol} @ ₹${price} (${reason})\nP&L ₹${trade.pnl} · Day so far ₹${realized}`,
    );
  }

  private hasActive(): boolean {
    return this.day.trades.some(
      (t) => t.status === "open" || t.status === "awaiting approval" || t.status === "entering",
    );
  }

  /** Exit every open trade and drop pending ones. */
  async squareOff(reason: string): Promise<void> {
    let acted = false;
    for (const trade of this.day.trades) {
      if (trade.status === "awaiting approval" || trade.status === "entering" || trade.status === "open")
        acted = true;
      if (trade.status === "awaiting approval") {
        trade.status = "cancelled";
        trade.note = reason;
      } else if (trade.status === "entering" && trade.entryOrderId) {
        try {
          await this.broker.cancelOrder(trade.entryOrderId);
        } catch {
          // Filled meanwhile: the next tick finds it open and squares it off.
        }
      } else if (trade.status === "open") {
        try {
          await this.exit(trade, reason);
        } catch (error) {
          await this.say("error", `⚠️ Could not square off ${trade.symbol}: ${(error as Error).message}`);
        }
      }
    }
    if (acted) log(this.day, "risk", `squared off: ${reason}`, this.now());
    this.save();
  }

  // Entries -------------------------------------------------------------------------------------------

  private async scanIfCandleClosed(now: number): Promise<void> {
    const interval = INTERVAL_MS[this.strategy.interval];
    const open = istInstant(this.day.date, this.config.session.open);
    const boundary = open + Math.floor((now - open) / interval) * interval;
    // Wait a few seconds after the candle closes so Kite has published it.
    if (boundary <= this.lastScan || now < boundary + 10_000) return;
    this.lastScan = boundary;
    await this.scan(now);
  }

  /** Refresh candles, find signals, rank them and act on the best that pass the risk guard. */
  async scan(now = this.now()): Promise<EntrySignal[]> {
    const open = this.day.trades.filter((t) => t.status === "open").map((t) => t.symbol);
    const symbols = [...new Set([...this.watchlist(), ...open])];
    const avoid = new Set(this.day.research?.avoid ?? []);
    const prefer = new Set(this.day.research?.prefer ?? []);
    const found: { symbol: string; signal: EntrySignal }[] = [];
    let sawToday = false;
    for (const symbol of symbols) {
      let candles: Candle[];
      try {
        candles = await this.refreshCandles(symbol, now);
      } catch (error) {
        if (error instanceof BrokerError && error.needsLogin) throw error;
        log(this.day, "error", `${symbol}: candles unavailable (${(error as Error).message})`, now);
        continue;
      }
      const latest = candles.at(-1);
      if (latest && istDate(latest.time) === this.day.date) sawToday = true;
      if (open.includes(symbol) || avoid.has(symbol)) continue;
      const verdict = this.strategy.entry(candles);
      if (verdict.action === "buy") {
        if (prefer.has(symbol)) verdict.score = Math.min(100, verdict.score + 10);
        found.push({ symbol, signal: verdict });
      }
    }
    // On an unlisted holiday there are no candles for today, so nothing counts as a scan.
    if (sawToday) {
      const scans = this.day.scans;
      this.day.scans = { count: (scans?.count ?? 0) + 1, first: scans?.first ?? now, last: now };
    }
    found.sort((a, b) => b.signal.score - a.signal.score);
    for (const { symbol, signal } of found) await this.consider(symbol, signal, now);
    this.save();
    return found.map((f) => f.signal);
  }

  private async refreshCandles(symbol: string, now: number): Promise<Candle[]> {
    const interval = INTERVAL_MS[this.strategy.interval];
    const cached = this.candles.get(symbol) ?? [];
    const from = cached.length
      ? (cached.at(-1) as Candle).time
      : istInstant(addDays(this.day.date, -(this.strategy.historyDays ?? 7)), "09:15");
    const fresh = await this.broker.candles(symbol, this.config.exchange, this.strategy.interval, from, now);
    const merged = cached.filter((c) => c.time < from).concat(fresh);
    // Only closed candles: the one still forming would change under the strategy's feet.
    const closed = merged.filter((c) => c.time + interval <= now).slice(-1500);
    this.candles.set(symbol, closed);
    return closed;
  }

  private async consider(symbol: string, signal: EntrySignal, now: number): Promise<void> {
    if (signal.side === "short") {
      log(
        this.day,
        "signal",
        `${symbol} short signal (score ${signal.score}) skipped: the live bot trades long only`,
        now,
      );
      return;
    }
    const verdict = canEnter(this.config, this.control, this.day, symbol, signal.entry, now);
    if (!verdict.ok) {
      log(this.day, "signal", `${symbol} buy signal (score ${signal.score}) skipped: ${verdict.reason}`, now);
      return;
    }
    const capital = capitalOf(this.config, this.control);
    const funds = await this.broker.funds();
    const size = positionSize(
      this.config,
      capital,
      signal.entry,
      signal.stop,
      exposure(this.day),
      funds.available,
    );
    if (size.quantity === 0) {
      log(this.day, "signal", `${symbol} buy signal skipped: ${"reason" in size ? size.reason : ""}`, now);
      return;
    }
    const trade: TradeRecord = {
      id: `${symbol}-${istClock(now).replace(":", "")}`,
      symbol,
      product: this.config.product,
      quantity: size.quantity,
      status: "awaiting approval",
      signalTime: now,
      signalPrice: signal.entry,
      score: signal.score,
      reasons: signal.reasons,
      stop: signal.stop,
      initialStop: signal.stop,
      target: signal.target,
      highest: signal.entry,
      strategy: this.strategy.name,
    };
    if (signal.order === "limit") {
      trade.orderType = "limit";
      trade.expiresAt = now + (signal.expiresAfterMin ?? 60) * 60_000;
    }
    if (signal.breakevenAt !== undefined) trade.breakevenAt = signal.breakevenAt;
    if (signal.cancelAbove !== undefined) trade.cancelAbove = signal.cancelAbove;
    this.day.trades.push(trade);
    const risk = round2((signal.entry - signal.stop) * size.quantity);
    const text = [
      `📈 BUY signal: ${symbol} (${this.strategy.name}, score ${signal.score})`,
      `${size.quantity} shares ${signal.order === "limit" ? "limit" : "@ ~"}₹${signal.entry} = ₹${round2(size.quantity * signal.entry)}`,
      `Stop ₹${signal.stop} (risk ₹${risk}) · Target ₹${signal.target}`,
      `Why: ${signal.reasons.join(", ")}`,
    ].join("\n");
    log(this.day, "signal", text.replace(/\n/g, " | "), now);
    if (this.config.approval.required) {
      await this.notifier.askApproval(
        trade,
        `${text}\n\nApprove within ${Math.round(this.config.approval.timeoutSec / 60)} min?`,
      );
    } else {
      await this.enter(trade);
    }
  }

  /** Approve a waiting signal from Telegram. */
  async approve(id: string): Promise<string> {
    const trade = this.day.trades.find((t) => t.id === id);
    if (!trade || trade.status !== "awaiting approval") return `No signal ${id} is waiting for approval.`;
    const now = this.now();
    if (now - trade.signalTime > this.config.approval.timeoutSec * 1000) {
      trade.status = "cancelled";
      trade.note = "approval timed out";
      this.save();
      return `${trade.symbol} signal expired.`;
    }
    const others = { ...this.day, trades: this.day.trades.filter((t) => t !== trade) };
    const verdict = canEnter(this.config, this.control, others, trade.symbol, trade.signalPrice, now);
    if (!verdict.ok) {
      trade.status = "cancelled";
      trade.note = verdict.reason;
      this.save();
      return `Not entering ${trade.symbol}: ${verdict.reason}.`;
    }
    const price = (await this.broker.ltp([trade.symbol], this.config.exchange)).get(trade.symbol);
    if (price === undefined) return `No price for ${trade.symbol} right now; try again.`;
    if (
      trade.orderType !== "limit" &&
      Math.abs(price / trade.signalPrice - 1) * 100 > this.config.approval.maxDriftPct
    ) {
      trade.status = "cancelled";
      trade.note = `price moved to ₹${price} since the signal`;
      this.save();
      return `Not entering ${trade.symbol}: the price has moved to ₹${price} since the signal (₹${trade.signalPrice}).`;
    }
    await this.enter(trade);
    this.save();
    return `Placing the ${trade.symbol} buy.`;
  }

  reject(id: string): string {
    const trade = this.day.trades.find((t) => t.id === id);
    if (!trade || trade.status !== "awaiting approval") return `No signal ${id} is waiting for approval.`;
    trade.status = "cancelled";
    trade.note = "rejected by you";
    this.save();
    return `Skipped ${trade.symbol}.`;
  }

  private async enter(trade: TradeRecord): Promise<void> {
    const price =
      (await this.broker.ltp([trade.symbol], this.config.exchange)).get(trade.symbol) ?? trade.signalPrice;
    const { tickSize } = await this.broker.instrument(trade.symbol, this.config.exchange);
    // A limit entry waits at its price; a market entry is a limit just through the last price.
    const limit =
      trade.orderType === "limit" && price > trade.signalPrice
        ? toTick(trade.signalPrice, tickSize, "down")
        : toTick(price * (1 + this.config.execution.limitBufferPct / 100), tickSize, "up");
    try {
      trade.entryOrderId = await this.order({
        symbol: trade.symbol,
        side: "BUY",
        quantity: trade.quantity,
        type: "LIMIT",
        price: limit,
      });
      trade.status = "entering";
      trade.entryTime = this.now();
    } catch (error) {
      trade.status = "rejected";
      trade.note = (error as Error).message;
      await this.say("order", `⚠️ ${trade.symbol} buy order refused: ${trade.note}`);
    }
  }

  private async order(o: {
    symbol: string;
    side: "BUY" | "SELL";
    quantity: number;
    type: "LIMIT" | "SL";
    price?: number;
    trigger?: number;
  }): Promise<string> {
    const now = this.now();
    if (!canOrder(this.config, this.day, now))
      throw new BrokerError("order rate limit reached", "RiskException");
    this.day.orderTimes.push(now);
    const request: Parameters<Broker["placeOrder"]>[0] = {
      symbol: o.symbol,
      exchange: this.config.exchange,
      side: o.side,
      quantity: o.quantity,
      product: this.config.product,
      type: o.type,
      tag: this.config.execution.tag,
    };
    if (o.price !== undefined) request.price = o.price;
    if (o.trigger !== undefined) request.trigger = o.trigger;
    const id = await this.broker.placeOrder(request);
    log(
      this.day,
      "order",
      `${o.side} ${o.quantity} ${o.symbol} ${o.type}${o.price ? ` ₹${o.price}` : ""}${o.trigger ? ` trigger ₹${o.trigger}` : ""} → ${id}`,
      now,
    );
    return id;
  }

  // Controls from the phone ----------------------------------------------------------------------------

  pause(): string {
    this.control.paused = true;
    this.store.saveControl(this.control);
    log(this.day, "control", "paused new entries", this.now());
    this.save();
    return "⏸ Paused: no new trades. Open trades are still managed. /resume to continue.";
  }

  resume(): string {
    this.control.paused = false;
    this.store.saveControl(this.control);
    log(this.day, "control", "resumed", this.now());
    this.save();
    return this.day.halted
      ? `▶️ Resumed, but today is halted (${this.day.halted}); trading restarts tomorrow.`
      : "▶️ Resumed.";
  }

  /** The kill switch: square off everything and stop for the day. */
  async stop(): Promise<string> {
    this.day.halted = "stopped from Telegram";
    await this.squareOff("stopped from Telegram");
    return "🛑 Stopped: squaring off all bot positions; no more trades today.";
  }

  setCapital(amount: number): string {
    if (!(Number.isFinite(amount) && amount > 0))
      return "Give the capital as a number of rupees, e.g. /capital 25000";
    this.control.capital = Math.round(amount);
    this.store.saveControl(this.control);
    log(this.day, "control", `capital set to ₹${this.control.capital}`, this.now());
    this.save();
    return `💰 Capital set to ₹${this.control.capital} (takes effect for new trades; the daily loss limit uses today's starting capital).`;
  }

  setWatchlist(symbols: string[]): string {
    const clean = [
      ...new Set(symbols.map((s) => s.trim().toUpperCase()).filter((s) => /^[A-Z0-9&-]{1,20}$/.test(s))),
    ];
    if (!clean.length) return "The watchlist needs at least one symbol.";
    this.control.watchlist = clean;
    this.store.saveControl(this.control);
    log(this.day, "control", `watchlist: ${clean.join(", ")}`, this.now());
    this.save();
    return `👀 Watchlist (${clean.length}): ${clean.join(", ")}`;
  }

  loginHelp(): string {
    if (!this.kite) return "No Kite connection is configured.";
    return [
      `🔑 Kite login: ${this.kite.loginUrl()}`,
      "After logging in, copy the URL Kite redirects to and send:",
      "/token <that URL>",
    ].join("\n");
  }

  /** Your Zerodha funds or holdings, read from the broker. */
  async account(what: "funds" | "holdings"): Promise<string> {
    if (what === "funds") {
      const f = await this.broker.funds();
      return `💳 ${this.broker.name === "paper" ? "Paper" : "Zerodha"} funds: available ₹${round2(f.available)} · used ₹${round2(f.used)}`;
    }
    const holdings = await this.broker.holdings();
    if (!holdings.length) return "No holdings.";
    return holdings
      .map(
        (h) =>
          `${h.symbol} ×${h.quantity} @ ₹${round2(h.averagePrice)} · now ₹${h.lastPrice} · P&L ₹${round2(h.pnl)}`,
      )
      .join("\n");
  }

  /** A short status for Telegram. */
  async status(): Promise<string> {
    const active = this.day.trades.filter(
      (t) => t.status === "open" || t.status === "exiting" || t.status === "entering",
    );
    let prices = new Map<string, number>();
    try {
      if (active.length)
        prices = await this.broker.ltp(
          active.map((t) => t.symbol),
          this.config.exchange,
        );
    } catch {
      // Status still answers without prices.
    }
    const { realized, unrealized } = dayPnl(this.day, prices);
    const lines = [
      `${this.config.mode === "live" ? "🔴 LIVE" : "🧪 PAPER"} · ${this.day.date} ${istClock(this.now())} IST`,
      `Capital ₹${capitalOf(this.config, this.control)} · In use ₹${round2(exposure(this.day))}`,
      `P&L today: realised ₹${realized} · open ₹${unrealized}`,
      `Trades: ${this.day.trades.filter((t) => t.status === "closed").length} closed, ${active.length} active`,
      this.control.paused ? "⏸ Paused" : this.day.halted ? `🛑 Halted: ${this.day.halted}` : "▶️ Running",
      this.needsLogin ? "🔑 Waiting for today's Kite login (/login)" : "",
    ];
    for (const t of active) {
      const p = prices.get(t.symbol);
      lines.push(
        `• ${t.symbol} ${t.quantity} @ ₹${t.entryPrice ?? t.signalPrice}${p ? ` now ₹${p}` : ""} · stop ₹${t.stop} · target ₹${t.target}`,
      );
    }
    return lines.filter(Boolean).join("\n");
  }

  /** Send the day's report. An on-demand report (from /report) does not replace the end-of-day one. */
  async sendReport(endOfDay = true): Promise<string> {
    let commentary = "";
    if (this.research && this.config.ai.enabled && this.day.trades.length) {
      try {
        commentary = await this.research.commentary(summarize(this.day));
      } catch (error) {
        commentary = `(AI commentary unavailable: ${(error as Error).message})`;
      }
    }
    const report = await this.reporter(this.day, this.config, commentary);
    if (endOfDay) this.day.reportSent = true;
    this.save();
    await this.notifier.send(report.text);
    await this.notifier.sendFile(report.pdf ?? report.markdown, `Trading report ${this.day.date}`);
    return report.pdf ?? report.markdown;
  }

  // Helpers -------------------------------------------------------------------------------------------

  private async say(kind: "signal" | "order" | "risk" | "error", text: string): Promise<void> {
    log(this.day, kind, text.replace(/\n/g, " | "), this.now());
    await this.notifier.send(text);
  }

  private async failure(error: unknown): Promise<void> {
    if (error instanceof BrokerError && error.needsLogin) {
      this.needsLogin = true;
      if (this.kite && this.now() - this.lastLoginPrompt > 30 * 60_000) await this.ensureLogin(this.now());
      return;
    }
    const message = error instanceof Error ? error.message : String(error);
    const last = this.day.events.at(-1);
    log(this.day, "error", message, this.now());
    this.save();
    // The same failure every tick would flood the phone: send it once.
    if (last?.text !== message) await this.notifier.send(`⚠️ ${message}`).catch(() => {});
  }

  private save(): void {
    this.store.saveDay(this.day);
  }
}

/** The day in a few lines, for the AI commentary prompt. */
export function summarize(day: DayState): string {
  const lines = day.trades
    .filter((t) => t.status === "closed")
    .map(
      (t) =>
        `${t.symbol}: bought ${t.quantity} at ₹${t.entryPrice} (${t.reasons.join("; ")}), sold at ₹${t.exitPrice} (${t.exitReason}), P&L ₹${t.pnl}`,
    );
  const { realized } = dayPnl(day);
  return `Date ${day.date}, ${day.mode} mode, capital ₹${day.capital}. Realised P&L ₹${realized}.\n${lines.join("\n") || "No trades closed."}`;
}
