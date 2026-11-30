#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
/**
 * tradingagents-trader: the Zerodha Kite trading bot.
 *
 *   tradingagents-trader init                 write a starter settings file
 *   tradingagents-trader login                log in to Kite for today (in the terminal)
 *   tradingagents-trader run [--live]         trade the day; control it from Telegram
 *   tradingagents-trader scan                 show today's signals now, without trading
 *   tradingagents-trader status               print the day's status
 *   tradingagents-trader backtest --from D --to D [--symbols A,B]
 *   tradingagents-trader report [--date D]    rebuild a day's report
 *
 * Options: --config <file> (default ~/.tradingagents/trader.json)
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname } from "node:path";
import { createInterface } from "node:readline/promises";
import { backtest, formatBacktest } from "./backtest.js";
import { addDays, istDate, istInstant } from "./clock.js";
import { DEFAULTS, defaultConfigPath, loadConfig, type TraderConfig } from "./config.js";
import { type Notifier, TraderEngine } from "./engine.js";
import { KiteClient } from "./kite.js";
import { PaperBroker } from "./paper.js";
import { writeReport } from "./report.js";
import { TradingAgentsResearch } from "./research.js";
import { StateStore } from "./state.js";
import { ConsoleNotifier, TelegramBot } from "./telegram.js";
import { availableStrategies, loadStrategy } from "./strategies.js";
import {
  type Broker,
  type Candle,
  type Exchange,
  type Instrument,
  type Interval,
  INTERVAL_MS,
  type MarketData,
} from "./types.js";
import { YahooData } from "./yahoo.js";

/** Candles saved by an earlier `backtest --save-data`, for repeat backtests without fetching. */
class FileData implements MarketData {
  private readonly all: Record<string, Candle[]>;
  constructor(path: string) {
    this.all = JSON.parse(readFileSync(path, "utf8")) as Record<string, Candle[]>;
  }
  async ltp(): Promise<Map<string, number>> {
    return new Map();
  }
  async candles(
    symbol: string,
    _e: Exchange,
    interval: Interval,
    from: number,
    to: number,
  ): Promise<Candle[]> {
    const series = this.all[`${symbol}|${interval}`];
    if (!series) throw new Error(`no saved ${interval} candles for ${symbol}`);
    return series.filter((c) => c.time >= from && c.time <= to);
  }
  async instrument(symbol: string, exchange: Exchange): Promise<Instrument> {
    return { token: 0, symbol, exchange, tickSize: 0.05, lotSize: 1, name: symbol };
  }
}

function flag(args: string[], name: string): string | undefined {
  const at = args.indexOf(name);
  return at >= 0 ? args[at + 1] : undefined;
}

async function build(config: TraderConfig) {
  const store = new StateStore(config.dataDir);
  let kite: KiteClient | undefined;
  if (config.kite.apiKey) {
    const kiteOptions: ConstructorParameters<typeof KiteClient>[0] = { apiKey: config.kite.apiKey };
    if (config.kite.apiSecret) kiteOptions.apiSecret = config.kite.apiSecret;
    const token = config.kite.accessToken || store.loadToken(istDate(Date.now()));
    if (token) kiteOptions.accessToken = token;
    kite = new KiteClient(kiteOptions);
  }
  if (!kite && (config.mode === "live" || config.data === "kite")) {
    throw new Error(
      config.mode === "live"
        ? "Live trading needs KITE_API_KEY and KITE_API_SECRET."
        : 'Set KITE_API_KEY (and KITE_API_SECRET) for Kite prices, or set "data": "yahoo" in the settings for free prices.',
    );
  }
  const data: MarketData = config.data === "yahoo" ? new YahooData() : (kite as KiteClient);
  const broker: Broker =
    config.mode === "live"
      ? (kite as KiteClient)
      : new PaperBroker({
          data,
          startingCash: config.paper.startingCash,
          slippage: config.paper.slippagePct / 100,
          file: store.paperBookFile(),
        });
  const strategy = await loadStrategy(config.strategyName, config.strategy);
  const telegram = config.telegram.botToken
    ? new TelegramBot(config.telegram.botToken, config.telegram.chatId)
    : undefined;
  const notifier: Notifier = telegram && config.telegram.chatId ? telegram : new ConsoleNotifier();
  const deps: ConstructorParameters<typeof TraderEngine>[0] = {
    config,
    broker,
    store,
    notifier,
    strategy,
    reporter: (day, cfg, commentary) => writeReport(store, day, cfg, commentary),
  };
  if (kite) deps.kite = kite;
  if (config.ai.enabled)
    deps.research = new TradingAgentsResearch(config.ai.command, config.ai.timeoutSec * 1000);
  return { store, kite, data, broker, strategy, telegram, engine: new TraderEngine(deps) };
}

async function init(path: string): Promise<void> {
  if (existsSync(path)) {
    console.log(`${path} already exists; edit it directly.`);
    return;
  }
  const starter = {
    mode: "paper",
    capital: DEFAULTS.capital,
    product: DEFAULTS.product,
    watchlist: DEFAULTS.watchlist,
    risk: DEFAULTS.risk,
    session: DEFAULTS.session,
    holidays: [],
    approval: { required: false, timeoutSec: 180, maxDriftPct: 0.5 },
    strategy: DEFAULTS.strategy,
    ai: { enabled: false, command: ["tradingagents"], timeoutSec: 600 },
  };
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(starter, null, 2)}\n`);
  console.log(
    `Wrote ${path}. Put secrets in the environment (KITE_API_KEY, KITE_API_SECRET, TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID).`,
  );
}

async function login(config: TraderConfig): Promise<void> {
  const { kite, store } = await build(config);
  if (!kite) throw new Error("Set KITE_API_KEY and KITE_API_SECRET to log in to Kite.");
  console.log(`Open this link, log in, and paste the URL Kite redirects you to:\n\n  ${kite.loginUrl()}\n`);
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const answer = await rl.question("Redirect URL (or request_token): ");
  rl.close();
  const session = await kite.createSession(answer);
  store.saveToken(istDate(Date.now()), session.accessToken);
  console.log(
    `Logged in as ${session.userName} (${session.userId}). The session lasts until tomorrow morning.`,
  );
}

async function run(config: TraderConfig, args: string[]): Promise<void> {
  if (config.mode === "live" && !args.includes("--live")) {
    throw new Error(
      'Settings say mode "live". Start with `run --live` to confirm real orders on your Zerodha account.',
    );
  }
  const { engine, telegram } = await build(config);
  console.log(
    `${config.mode === "live" ? "LIVE: REAL ORDERS" : "PAPER: simulated orders"} · capital ₹${config.capital} · ${engine.watchlist().length} symbols · ` +
      `${config.approval.required ? "approval on Telegram" : "auto-execute"} · data in ${config.dataDir}`,
  );
  if (!telegram) console.log("Telegram is not set up (TELEGRAM_BOT_TOKEN); messages go to this console.");
  else if (!config.telegram.chatId)
    console.log("Send any message to your bot; it will reply with your chat id for TELEGRAM_CHAT_ID.");
  if (config.kite.redirectPort > 0) {
    createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://localhost");
      const token = url.searchParams.get("request_token");
      if (!token) {
        res.writeHead(404).end();
        return;
      }
      try {
        const reply = await engine.login(token);
        if (telegram && config.telegram.chatId) await telegram.send(reply);
        res
          .writeHead(200, { "Content-Type": "text/html; charset=utf-8" })
          .end(`<h2>${reply}</h2><p>You can close this tab.</p>`);
      } catch (error) {
        res
          .writeHead(400, { "Content-Type": "text/plain; charset=utf-8" })
          .end(`Login failed: ${(error as Error).message}`);
      }
    }).listen(config.kite.redirectPort, () =>
      console.log(`Kite redirect listener on port ${config.kite.redirectPort} (/kite/callback)`),
    );
  }
  if (telegram) void telegram.listen(engine);
  await engine.tick();
  const timer = setInterval(() => void engine.tick(), config.execution.pollSec * 1000);
  const shutdown = () => {
    clearInterval(timer);
    telegram?.stop();
    console.log(
      "\nStopped. Open positions keep their exchange stop orders; intraday (MIS) positions are squared off by Zerodha near the close if still open.",
    );
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  if (telegram && config.telegram.chatId) {
    await telegram
      .send(`🤖 Trader started (${config.mode.toUpperCase()}). /help for commands.`)
      .catch(() => {});
  }
}

async function scan(config: TraderConfig): Promise<void> {
  const { data, engine, strategy } = await build(config);
  const now = Date.now();
  const from = istInstant(addDays(istDate(now), -7), "09:15");
  console.log(`Strategy: ${strategy.name} — ${strategy.description}`);
  for (const symbol of engine.watchlist()) {
    const candles = (await data.candles(symbol, config.exchange, strategy.interval, from, now)).filter(
      (c) => c.time + INTERVAL_MS[strategy.interval] <= now,
    );
    const verdict = strategy.entry(candles);
    console.log(
      verdict.action === "buy"
        ? `${symbol.padEnd(12)} BUY  score ${verdict.score} ${verdict.order === "limit" ? "limit" : "entry"} ₹${verdict.entry} stop ₹${verdict.stop} target ₹${verdict.target} — ${verdict.reasons.join(", ")}`
        : `${symbol.padEnd(12)} —    ${verdict.reasons.join("; ")}`,
    );
  }
}

async function runBacktest(config: TraderConfig, args: string[]): Promise<void> {
  const to = flag(args, "--to") ?? istDate(Date.now());
  const from = flag(args, "--from") ?? addDays(to, config.data === "yahoo" ? -50 : -30);
  const symbols =
    flag(args, "--symbols")
      ?.split(",")
      .map((s) => s.trim().toUpperCase()) ?? config.watchlist;
  const saveTo = flag(args, "--save-data");
  const loadFrom = flag(args, "--load-data");
  const data: MarketData = loadFrom ? new FileData(loadFrom) : (await build(config)).data;
  const saved: Record<string, Candle[]> = {};
  const listed = flag(args, "--strategies")
    ?.split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const names = listed?.length
    ? listed
    : args.includes("--compare")
      ? [...(await availableStrategies()).keys()]
      : [config.strategyName];
  const strategies = await Promise.all(names.map((n) => loadStrategy(n, config.strategy)));
  const results: string[] = [];
  const table: string[] = [];
  for (const interval of [...new Set(strategies.map((s) => s.interval))]) {
    const candles = new Map<string, Candle[]>();
    for (const symbol of symbols) {
      process.stderr.write(`fetching ${symbol} (${interval})…\n`);
      try {
        const series = await data.candles(
          symbol,
          config.exchange,
          interval,
          istInstant(addDays(from, -Math.max(7, ...strategies.map((s) => s.historyDays ?? 7)))),
          istInstant(to, "23:59"),
        );
        candles.set(symbol, series);
        saved[`${symbol}|${interval}`] = series;
      } catch (error) {
        process.stderr.write(`  skipped: ${(error as Error).message}\n`);
      }
    }
    for (const strategy of strategies.filter((s) => s.interval === interval)) {
      const result = backtest(config, candles, from, strategy);
      const s = result.stats;
      table.push(
        `${strategy.name.padEnd(16)} ${String(s.trades).padStart(6)} ${`${s.winRate}%`.padStart(8)} ${String(s.profitFactor).padStart(7)} ${`₹${s.net}`.padStart(11)} ${`${s.returnPct}%`.padStart(8)} ${`₹${s.maxDrawdown}`.padStart(10)}`,
      );
      results.push(`== ${strategy.name}: ${strategy.description}\n${formatBacktest(result, from, to)}`);
      if (args.includes("--trades")) {
        for (const t of result.trades) {
          results.push(
            `  ${new Date(t.entryTime ?? 0).toISOString().slice(0, 16)} ${t.symbol.padEnd(11)} ${t.quantity} @ ${t.entryPrice} → ${t.exitPrice} ${t.exitReason} ₹${t.pnl}`,
          );
        }
      }
    }
  }
  if (saveTo) {
    writeFileSync(saveTo, JSON.stringify(saved));
    process.stderr.write(`saved candles to ${saveTo}\n`);
  }
  console.log(
    [
      `Capital ₹${config.capital} · ${symbols.length} symbols · ${from} → ${to} · ${config.product === "CNC" ? "delivery (CNC, held overnight)" : "intraday (MIS)"} · data: ${config.data}`,
      "",
      "strategy         trades  win rate  prof.f.    net P&L   return   max DD",
      ...table,
      "",
      ...results,
    ].join("\n"),
  );
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const command = args[0] ?? "help";
  const path = flag(args, "--config") ?? defaultConfigPath();
  if (command === "init") return init(path);
  if (command === "help" || command === "--help" || command === "-h") {
    console.log(
      [
        "tradingagents-trader <command>",
        "  init        write a starter settings file",
        "  login       log in to Kite for today",
        "  run         trade the day (add --live for real orders when mode is live)",
        "  scan        show signals now, without trading",
        "  status      print today's status",
        "  backtest    [--from YYYY-MM-DD] [--to YYYY-MM-DD] [--symbols A,B] [--compare | --strategies a,b] [--trades]",
        "  strategies  list the strategies installed here",
        "  report      [--date YYYY-MM-DD] rebuild a day's report",
        "Options: --config <file> · --strategy <name> · --data kite|yahoo · --product MIS|CNC",
      ].join("\n"),
    );
    return;
  }
  const config = loadConfig(path);
  const strategyFlag = flag(args, "--strategy");
  if (strategyFlag) config.strategyName = strategyFlag;
  const dataFlag = flag(args, "--data");
  if (dataFlag === "kite" || dataFlag === "yahoo") config.data = dataFlag;
  const productFlag = flag(args, "--product")?.toUpperCase();
  if (productFlag === "MIS" || productFlag === "CNC") config.product = productFlag;
  if (command === "strategies") {
    for (const [name, factory] of await availableStrategies()) {
      const s = factory(config.strategy);
      console.log(`${name.padEnd(16)} ${s.interval.padEnd(9)} ${s.description}`);
    }
    return;
  }
  if (command === "login") return login(config);
  if (command === "run") return run(config, args);
  if (command === "scan") return scan(config);
  if (command === "backtest") return runBacktest(config, args);
  if (command === "status") {
    console.log(await (await build(config)).engine.status());
    return;
  }
  if (command === "report") {
    const { store } = await build(config);
    const date = flag(args, "--date") ?? istDate(Date.now());
    if (!store.hasDay(date)) throw new Error(`no trading day recorded for ${date}`);
    const report = await writeReport(store, store.loadDay(date, config.mode, config.capital), config, "");
    console.log(`${report.text}\n\n${report.pdf ?? report.markdown}`);
    return;
  }
  throw new Error(`unknown command "${command}"; try help`);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
