// SPDX-License-Identifier: Apache-2.0
/**
 * The trader's settings: a JSON file (default ~/.tradingagents/trader.json) merged over safe defaults,
 * with secrets taken from the environment so they never need to be written into the file.
 *
 * Environment: KITE_API_KEY, KITE_API_SECRET, KITE_ACCESS_TOKEN, TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID,
 * TRADER_CONFIG (the file), TRADER_DATA_DIR (where state, journals and reports go).
 */

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { minutesOf } from "./clock.js";
import { DEFAULT_STRATEGY, type StrategyConfig } from "./strategy.js";
import type { Exchange, Product } from "./types.js";

export type TraderConfig = {
  /** paper: simulated orders on real prices. live: real orders on your Zerodha account. */
  mode: "paper" | "live";
  /** Which strategy trades: "trend-candles" (built in) or a private one installed in src/trader/strategies/. */
  strategyName: string;
  /** Where prices and candles come from: "kite" (paid Kite Connect plan) or "yahoo" (free, unofficial). */
  data: "kite" | "yahoo";
  /** The most money the bot may have in trades at once (₹). It never uses more, even if the account has more. */
  capital: number;
  exchange: Exchange;
  product: Product;
  watchlist: string[];
  risk: {
    /** The most of `capital` one trade may lose if its stop is hit (%). Sets the position size. */
    riskPerTradePct: number;
    /** The most of `capital` one position may take (%). */
    maxPositionPct: number;
    maxOpenPositions: number;
    maxTradesPerDay: number;
    /** Stop opening trades, and square off, once the day's loss reaches this share of `capital` (%). */
    maxDailyLossPct: number;
    maxOrdersPerMinute: number;
    /** Minutes to wait before trading a symbol again after exiting it. */
    reentryCooldownMin: number;
    /** No new trade in a symbol that hit its stop today. */
    noReentryAfterStop: boolean;
    minPrice: number;
    maxPrice: number;
  };
  session: {
    open: string;
    entryFrom: string;
    entryUntil: string;
    squareOff: string;
    close: string;
    report: string;
    login: string;
  };
  /** Exchange holidays (YYYY-MM-DD) on which the bot stays idle. */
  holidays: string[];
  approval: {
    /** Ask on Telegram before each entry. Defaults to on in live mode and off in paper mode. */
    required: boolean;
    timeoutSec: number;
    /** Drop an approved entry if the price has moved more than this (%) since the signal. */
    maxDriftPct: number;
  };
  strategy: StrategyConfig;
  execution: {
    /** Entries and exits are limit orders this far (%) through the last price, so they fill like market orders without unlimited slippage. */
    limitBufferPct: number;
    fillTimeoutSec: number;
    /** Place a stop-loss order on the exchange after each entry, so the position is protected even if the bot stops. */
    exchangeStop: boolean;
    tag: string;
    /** Seconds between checks of open positions. */
    pollSec: number;
  };
  telegram: { botToken: string; chatId: string };
  kite: { apiKey: string; apiSecret: string; accessToken: string; redirectPort: number };
  ai: {
    /** Ask TradingAgents for a pre-market view of the watchlist and an end-of-day commentary. */
    enabled: boolean;
    command: string[];
    timeoutSec: number;
  };
  paper: { startingCash: number; slippagePct: number };
  /** Rates for the charges estimate on intraday (MIS) trades (Zerodha's equity intraday rates by default). */
  charges: ChargeRates;
  /** Rates for delivery (CNC) trades: no brokerage, STT both ways, a depository charge per sale. */
  deliveryCharges: ChargeRates;
  dataDir: string;
};

export type ChargeRates = {
  brokeragePct: number;
  brokerageCap: number;
  sttSellPct: number;
  exchangePct: number;
  sebiPerCrore: number;
  stampBuyPct: number;
  gstPct: number;
  /** STT on the buy side (delivery only). */
  sttBuyPct?: number;
  /** Depository (DP) charge per sell of a delivery holding, ₹ including GST. */
  dpPerSell?: number;
};

export const DEFAULTS: TraderConfig = {
  mode: "paper",
  strategyName: "trend-candles",
  data: "kite",
  capital: 20_000,
  exchange: "NSE",
  product: "MIS",
  watchlist: [
    "RELIANCE",
    "HDFCBANK",
    "ICICIBANK",
    "INFY",
    "TCS",
    "SBIN",
    "AXISBANK",
    "LT",
    "ITC",
    "BHARTIARTL",
  ],
  risk: {
    riskPerTradePct: 1,
    maxPositionPct: 30,
    maxOpenPositions: 3,
    maxTradesPerDay: 6,
    maxDailyLossPct: 2,
    maxOrdersPerMinute: 10,
    reentryCooldownMin: 30,
    noReentryAfterStop: true,
    minPrice: 50,
    maxPrice: 10_000,
  },
  session: {
    open: "09:15",
    entryFrom: "09:30",
    entryUntil: "14:45",
    squareOff: "15:10",
    close: "15:30",
    report: "15:40",
    login: "08:30",
  },
  holidays: [],
  approval: { required: false, timeoutSec: 180, maxDriftPct: 0.5 },
  strategy: DEFAULT_STRATEGY,
  execution: { limitBufferPct: 0.1, fillTimeoutSec: 60, exchangeStop: true, tag: "TAagent", pollSec: 15 },
  telegram: { botToken: "", chatId: "" },
  kite: { apiKey: "", apiSecret: "", accessToken: "", redirectPort: 0 },
  ai: { enabled: false, command: ["tradingagents"], timeoutSec: 600 },
  paper: { startingCash: 20_000, slippagePct: 0.05 },
  charges: {
    brokeragePct: 0.03,
    brokerageCap: 20,
    sttSellPct: 0.025,
    exchangePct: 0.00307,
    sebiPerCrore: 10,
    stampBuyPct: 0.003,
    gstPct: 18,
  },
  deliveryCharges: {
    brokeragePct: 0,
    brokerageCap: 0,
    sttSellPct: 0.1,
    sttBuyPct: 0.1,
    exchangePct: 0.00307,
    sebiPerCrore: 10,
    stampBuyPct: 0.015,
    gstPct: 18,
    dpPerSell: 15.93,
  },
  dataDir: join(homedir(), ".tradingagents", "trader"),
};

export function defaultConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  return env.TRADER_CONFIG || join(homedir(), ".tradingagents", "trader.json");
}

type Json = { [key: string]: unknown };

function merge<T>(base: T, over: unknown): T {
  if (over === undefined) return base;
  if (Array.isArray(base) || typeof base !== "object" || base === null) return over as T;
  if (typeof over !== "object" || over === null || Array.isArray(over)) return over as T;
  const out: Json = { ...(base as Json) };
  for (const [key, value] of Object.entries(over as Json)) out[key] = merge((base as Json)[key], value);
  return out as T;
}

/** Load the settings: defaults, then the file, then the environment. Throws with every problem found. */
export function loadConfig(path = defaultConfigPath(), env: NodeJS.ProcessEnv = process.env): TraderConfig {
  let file: Json = {};
  if (existsSync(path)) {
    try {
      file = JSON.parse(readFileSync(path, "utf8")) as Json;
    } catch (error) {
      throw new Error(`${path} is not valid JSON: ${(error as Error).message}`);
    }
  }
  const config = merge(structuredClone(DEFAULTS), file);
  // Approvals default to on for live trading, unless the file says otherwise.
  const approval = file.approval as Json | undefined;
  if (config.mode === "live" && approval?.required === undefined) config.approval.required = true;
  if ((file.paper as Json | undefined)?.startingCash === undefined)
    config.paper.startingCash = config.capital;
  config.watchlist = config.watchlist.map((s) => s.trim().toUpperCase()).filter(Boolean);
  if (env.KITE_API_KEY) config.kite.apiKey = env.KITE_API_KEY;
  if (env.KITE_API_SECRET) config.kite.apiSecret = env.KITE_API_SECRET;
  if (env.KITE_ACCESS_TOKEN) config.kite.accessToken = env.KITE_ACCESS_TOKEN;
  if (env.TELEGRAM_BOT_TOKEN) config.telegram.botToken = env.TELEGRAM_BOT_TOKEN;
  if (env.TELEGRAM_CHAT_ID) config.telegram.chatId = env.TELEGRAM_CHAT_ID;
  if (env.TRADER_DATA_DIR) config.dataDir = env.TRADER_DATA_DIR;
  const problems = validate(config);
  if (problems.length) throw new Error(`Trader settings have problems:\n- ${problems.join("\n- ")}`);
  return config;
}

export function validate(c: TraderConfig): string[] {
  const problems: string[] = [];
  const positive = (value: number, name: string) => {
    if (!(typeof value === "number" && Number.isFinite(value) && value > 0))
      problems.push(`${name} must be a number above 0`);
  };
  if (c.mode !== "paper" && c.mode !== "live") problems.push(`mode must be "paper" or "live"`);
  if (c.data !== "kite" && c.data !== "yahoo") problems.push(`data must be "kite" or "yahoo"`);
  if (c.exchange !== "NSE" && c.exchange !== "BSE") problems.push(`exchange must be "NSE" or "BSE"`);
  if (c.product !== "MIS" && c.product !== "CNC")
    problems.push(`product must be "MIS" (intraday) or "CNC" (delivery)`);
  positive(c.capital, "capital");
  positive(c.risk.riskPerTradePct, "risk.riskPerTradePct");
  positive(c.risk.maxPositionPct, "risk.maxPositionPct");
  positive(c.risk.maxOpenPositions, "risk.maxOpenPositions");
  positive(c.risk.maxTradesPerDay, "risk.maxTradesPerDay");
  positive(c.risk.maxDailyLossPct, "risk.maxDailyLossPct");
  positive(c.risk.maxOrdersPerMinute, "risk.maxOrdersPerMinute");
  if (c.risk.riskPerTradePct > 5) problems.push("risk.riskPerTradePct above 5% risks too much on one trade");
  if (c.risk.maxPositionPct > 100) problems.push("risk.maxPositionPct cannot be above 100");
  if (c.risk.maxOrdersPerMinute > 120)
    problems.push("risk.maxOrdersPerMinute must stay low (exchange limit is 10 orders a second)");
  if (!Array.isArray(c.watchlist) || c.watchlist.length === 0)
    problems.push("watchlist needs at least one symbol");
  for (const [name, value] of Object.entries(c.session)) {
    try {
      minutesOf(value);
    } catch {
      problems.push(`session.${name} must be HH:MM`);
    }
  }
  if (!problems.some((p) => p.startsWith("session."))) {
    const m = (k: keyof TraderConfig["session"]) => minutesOf(c.session[k]);
    if (
      !(
        m("open") <= m("entryFrom") &&
        m("entryFrom") < m("entryUntil") &&
        m("entryUntil") < m("squareOff") &&
        m("squareOff") < m("close")
      )
    ) {
      problems.push("session times must run open ≤ entryFrom < entryUntil < squareOff < close");
    }
  }
  if (c.strategy.emaFast >= c.strategy.emaSlow)
    problems.push("strategy.emaFast must be shorter than strategy.emaSlow");
  if (c.mode === "live") {
    if (!c.kite.apiKey) problems.push("live mode needs KITE_API_KEY");
    if (!c.kite.apiSecret && !c.kite.accessToken)
      problems.push("live mode needs KITE_API_SECRET (to log in) or KITE_ACCESS_TOKEN");
  }
  if (c.approval.required && !(c.telegram.botToken && c.telegram.chatId)) {
    problems.push("approval.required needs Telegram (TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID) to ask you");
  }
  return problems;
}
