// SPDX-License-Identifier: Apache-2.0
/** Pluggable strategies, limit entries, break-even exits and the Yahoo data source. */
import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { backtest } from "../../src/trader/backtest.ts";
import { istInstant } from "../../src/trader/clock.ts";
import { DEFAULTS, type TraderConfig } from "../../src/trader/config.ts";
import { type Notifier, TraderEngine } from "../../src/trader/engine.ts";
import { PaperBroker } from "../../src/trader/paper.ts";
import { writeReport } from "../../src/trader/report.ts";
import { StateStore, type TradeRecord } from "../../src/trader/state.ts";
import { availableStrategies, fixedExit, loadStrategy, type Strategy } from "../../src/trader/strategies.ts";
import type { Candle } from "../../src/trader/types.ts";
import { YahooData, yahooSymbol } from "../../src/trader/yahoo.ts";
import { FakeMarket, priorDay, setupCandles } from "./fixtures.ts";

/** Buys with a limit 1 below the last close, stop 2 below it, break-even at +1, target +3. */
const dipBuyer: Strategy = {
  name: "dip-buyer",
  description: "test strategy",
  interval: "5minute",
  warmup: 1,
  entry: (candles) => {
    const last = candles.at(-1);
    if (!last) return { action: "none", reasons: ["no candles"] };
    return {
      action: "buy",
      entry: last.close - 1,
      stop: last.close - 3,
      target: last.close + 2,
      order: "limit",
      breakevenAt: last.close,
      cancelAbove: last.close + 1,
      expiresAfterMin: 30,
      score: 60,
      reasons: ["test"],
    };
  },
  exit: (trade, price) => fixedExit(trade, price),
};

class Inbox implements Notifier {
  messages: string[] = [];
  async send(text: string) {
    this.messages.push(text);
  }
  async askApproval(_t: TradeRecord, text: string) {
    this.messages.push(text);
  }
  async sendFile() {}
}

describe("strategy registry", () => {
  test("trend-candles is always there; unknown names say what is available", async () => {
    expect((await availableStrategies()).has("trend-candles")).toBe(true);
    expect((await loadStrategy("trend-candles")).name).toBe("trend-candles");
    await expect(loadStrategy("nope")).rejects.toThrow(/available: .*trend-candles/);
  });
  test("fixed exit: stop, target, and break-even after the trigger level", () => {
    const t = { entry: 100, stop: 98, initialStop: 98, target: 106, highest: 100, breakevenAt: 102 };
    expect(fixedExit(t, 97.9)).toMatchObject({ exit: true, reason: "stop" });
    expect(fixedExit(t, 106)).toMatchObject({ exit: true, reason: "target" });
    expect(fixedExit({ ...t, highest: 102.5 }, 101)).toEqual({ exit: false, stop: 100 });
    expect(fixedExit({ ...t, highest: 102.5 }, 99.9)).toMatchObject({
      exit: true,
      reason: "stop",
      stop: 100,
    });
  });
});

describe("limit entries in the engine", () => {
  function setup() {
    const config: TraderConfig = { ...structuredClone(DEFAULTS), watchlist: ["DEMO"] };
    config.dataDir = mkdtempSync(join(tmpdir(), "trader-limit-"));
    const market = new FakeMarket();
    const candles = [...priorDay(), ...setupCandles()];
    market.series.set("DEMO", candles);
    const close = candles.at(-1)?.close ?? 100;
    market.prices.set("DEMO", close);
    let now = istInstant("2026-11-30", "10:40") + 15_000;
    const store = new StateStore(config.dataDir);
    const broker = new PaperBroker({
      data: market,
      startingCash: config.capital,
      slippage: 0,
      now: () => now,
    });
    const inbox = new Inbox();
    const engine = new TraderEngine({
      config,
      broker,
      store,
      notifier: inbox,
      strategy: dipBuyer,
      reporter: (day, cfg, c) => writeReport(store, day, cfg, c),
      now: () => now,
    });
    return {
      engine,
      market,
      close,
      inbox,
      at: (hhmm: string) => (now = istInstant("2026-11-30", hhmm) + 15_000),
    };
  }

  test("waits at the limit, fills on the dip, moves to break-even, exits at the stop", async () => {
    const { engine, market, close, at } = setup();
    await engine.tick();
    const trade = engine.state.trades[0] as TradeRecord;
    expect(trade.strategy).toBe("dip-buyer");
    expect(trade.orderType).toBe("limit");
    expect(trade.status).toBe("entering");
    await engine.tick();
    expect(engine.state.trades[0]?.status).toBe("entering"); // price has not come down yet
    at("10:45");
    market.prices.set("DEMO", close - 1.2);
    await engine.tick();
    await engine.tick();
    expect(engine.state.trades[0]?.status).toBe("open");
    expect(engine.state.trades[0]?.entryPrice).toBeLessThanOrEqual(close - 1);
    at("10:50");
    market.prices.set("DEMO", close + 0.1); // past break-even level (the close)
    await engine.tick();
    expect(engine.state.trades[0]?.stop).toBeGreaterThanOrEqual(engine.state.trades[0]?.entryPrice ?? 0);
    at("10:55");
    market.prices.set("DEMO", close - 1.3); // back below the entry: break-even stop
    await engine.tick();
    await engine.tick();
    expect(engine.state.trades[0]?.status).toBe("closed");
    expect(engine.state.trades[0]?.exitReason).toBe("stop");
  });

  test("an unfilled limit is cancelled when the price runs to the cancel level", async () => {
    const { engine, market, close, inbox } = setup();
    await engine.tick();
    market.prices.set("DEMO", close + 1.5);
    await engine.tick();
    expect(engine.state.trades[0]?.status).toBe("cancelled");
    expect(engine.state.trades[0]?.note).toContain("before the limit filled");
    expect(inbox.messages.some((m) => m.includes("entry cancelled"))).toBe(true);
  });

  test("an unfilled limit expires", async () => {
    const { engine, at } = setup();
    await engine.tick();
    at("11:20");
    await engine.tick();
    expect(engine.state.trades[0]?.status).toBe("cancelled");
    expect(engine.state.trades[0]?.note).toContain("not filled in time");
  });
});

describe("backtest with limit entries", () => {
  test("fills when a later candle trades down to the limit, then honours break-even", () => {
    const config: TraderConfig = { ...structuredClone(DEFAULTS), watchlist: ["DEMO"] };
    config.paper.slippagePct = 0;
    const base = [...priorDay(), ...setupCandles()];
    const last = base.at(-1) as Candle;
    const step = (i: number, o: number, h: number, l: number, c: number): Candle => ({
      time: last.time + i * 300_000,
      open: o,
      high: h,
      low: l,
      close: c,
      volume: 1000,
    });
    const L = last.close;
    const after = [
      step(1, L, L + 0.2, L - 1.1, L - 0.5),
      step(2, L - 0.5, L + 0.3, L - 0.6, L + 0.2),
      step(3, L + 0.2, L + 2.5, L, L + 2.4),
    ];
    const once: Strategy = {
      ...dipBuyer,
      entry: (candles) =>
        candles.at(-1)?.time === last.time
          ? dipBuyer.entry(candles)
          : { action: "none", reasons: ["not the test candle"] },
    };
    const result = backtest(config, new Map([["DEMO", [...base, ...after]]]), "2026-11-30", once);
    const first = result.trades[0];
    expect(first?.entryPrice).toBe(Math.round((L - 1) * 100) / 100);
    expect(first?.strategy).toBe("dip-buyer");
    expect(first?.exitReason).toBe("target");
  });
});

describe("yahoo data", () => {
  test("maps symbols and parses candles, skipping gaps", async () => {
    expect(yahooSymbol("INFY", "NSE")).toBe("INFY.NS");
    expect(yahooSymbol("INFY", "BSE")).toBe("INFY.BO");
    const now = Date.now();
    const t = Math.floor(now / 1000) - 3600;
    const urls: string[] = [];
    const yahoo = new YahooData(async (url) => {
      urls.push(url);
      return new Response(
        JSON.stringify({
          chart: {
            result: [
              {
                meta: { regularMarketPrice: 1501.5 },
                timestamp: [t, t + 300, t + 600],
                indicators: {
                  quote: [
                    {
                      open: [1500, null, 1502],
                      high: [1503, null, 1504],
                      low: [1499, null, 1501],
                      close: [1502, null, 1503],
                      volume: [10, null, 20],
                    },
                  ],
                },
              },
            ],
            error: null,
          },
        }),
      );
    });
    const candles = await yahoo.candles("INFY", "NSE", "5minute", now - 7_200_000, now);
    expect(candles).toHaveLength(2);
    expect(candles[1]).toEqual({
      time: (t + 600) * 1000,
      open: 1502,
      high: 1504,
      low: 1501,
      close: 1503,
      volume: 20,
    });
    expect(urls[0]).toContain("INFY.NS?interval=5m");
    expect((await yahoo.ltp(["INFY"], "NSE")).get("INFY")).toBe(1501.5);
    await expect(yahoo.candles("INFY", "NSE", "3minute", now - 1000, now)).rejects.toThrow(/does not offer/);
  });
});

describe("backtest: shorts and delivery", () => {
  const base = [...priorDay(), ...setupCandles()];
  const last = base.at(-1) as Candle;
  const L = last.close;
  const step = (i: number, o: number, h: number, l: number, c: number): Candle => ({
    time: last.time + i * 300_000,
    open: o,
    high: h,
    low: l,
    close: c,
    volume: 1000,
  });
  const onlyAt = (signal: Strategy["entry"]): Strategy => ({
    ...dipBuyer,
    entry: (candles) =>
      candles.at(-1)?.time === last.time ? signal(candles) : { action: "none", reasons: ["-"] },
  });

  test("a short fills on the rally to its limit and profits when the price falls to target", () => {
    const config: TraderConfig = { ...structuredClone(DEFAULTS), watchlist: ["DEMO"] };
    config.paper.slippagePct = 0;
    const shorter = onlyAt(() => ({
      action: "buy",
      side: "short",
      entry: L + 1,
      stop: L + 3,
      target: L - 2,
      order: "limit",
      breakevenAt: L,
      cancelAbove: L - 1,
      expiresAfterMin: 30,
      score: 60,
      reasons: ["test short"],
    }));
    const after = [step(1, L, L + 1.2, L - 0.2, L + 0.5), step(2, L + 0.5, L + 0.6, L - 2.5, L - 2.3)];
    const { trades } = backtest(config, new Map([["DEMO", [...base, ...after]]]), "2026-11-30", shorter);
    expect(trades[0]?.side).toBe("short");
    expect(trades[0]?.entryPrice).toBe(Math.round((L + 1) * 100) / 100);
    expect(trades[0]?.exitReason).toBe("target");
    expect(trades[0]?.exitPrice).toBe(Math.round((L - 2) * 100) / 100);
    expect(trades[0]?.pnl).toBeGreaterThan(0);
  });

  test("delivery (CNC) holds overnight; intraday (MIS) squares off; CNC never shorts", () => {
    const buyer = onlyAt(() => ({
      action: "buy",
      entry: L,
      stop: L - 2,
      target: L + 3,
      score: 60,
      reasons: ["test"],
    }));
    const nextDay = istInstant("2026-12-01", "09:15");
    const after = [
      step(1, L, L + 0.5, L - 0.5, L + 0.2),
      { time: nextDay, open: L + 0.5, high: L + 3.5, low: L + 0.4, close: L + 3.2, volume: 1000 },
    ];
    const data = new Map([["DEMO", [...base, ...after]]]);
    const cnc: TraderConfig = { ...structuredClone(DEFAULTS), product: "CNC" };
    const mis: TraderConfig = { ...structuredClone(DEFAULTS), product: "MIS" };
    expect(backtest(cnc, data, "2026-11-30", buyer).trades[0]?.exitReason).toBe("target");
    expect(backtest(mis, data, "2026-11-30", buyer).trades[0]?.exitReason).toBe("square-off time");
    const shortOnly = onlyAt(() => ({
      action: "buy",
      side: "short",
      entry: L,
      stop: L + 2,
      target: L - 3,
      score: 60,
      reasons: ["t"],
    }));
    expect(backtest(cnc, data, "2026-11-30", shortOnly).trades).toHaveLength(0);
  });
});
