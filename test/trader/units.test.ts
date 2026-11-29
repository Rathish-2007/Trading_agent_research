// SPDX-License-Identifier: Apache-2.0
import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  istClock,
  istDate,
  istInstant,
  istMinutes,
  isTradingDay,
  parseKiteTime,
} from "../../src/trader/clock.ts";
import { DEFAULTS, loadConfig } from "../../src/trader/config.ts";
import { atr, bullishEngulfing, ema, hammer, rsi, vwap } from "../../src/trader/indicators.ts";
import { extractRequestToken, KiteClient, parseInstruments } from "../../src/trader/kite.ts";
import { PaperBroker } from "../../src/trader/paper.ts";
import { chargesOf } from "../../src/trader/report.ts";
import { lastJson, TradingAgentsResearch } from "../../src/trader/research.ts";
import { canEnter, positionSize, toTick } from "../../src/trader/risk.ts";
import type { DayState, TradeRecord } from "../../src/trader/state.ts";
import { evaluateEntry, evaluateExit } from "../../src/trader/strategy.ts";
import { BrokerError, type Candle } from "../../src/trader/types.ts";
import { FakeMarket, priorDay, setupCandles } from "./fixtures.ts";

const config = structuredClone(DEFAULTS);

describe("clock", () => {
  test("IST conversions are fixed-offset", () => {
    const t = istInstant("2026-11-30", "09:15");
    expect(new Date(t).toISOString()).toBe("2026-11-30T03:45:00.000Z");
    expect(istDate(t)).toBe("2026-11-30");
    expect(istMinutes(t)).toBe(555);
    expect(istClock(t)).toBe("09:15");
    expect(parseKiteTime("2026-11-30T09:15:00+0530")).toBe(t);
  });
  test("weekends and holidays are not trading days", () => {
    expect(isTradingDay("2026-11-30", [])).toBe(true); // Monday
    expect(isTradingDay("2026-11-29", [])).toBe(false); // Sunday
    expect(isTradingDay("2026-11-30", ["2026-11-30"])).toBe(false);
  });
});

describe("indicators", () => {
  test("EMA of a constant is the constant; RSI of a rising series is 100", () => {
    expect(ema([5, 5, 5, 5, 5], 3).at(-1)).toBe(5);
    expect(rsi([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16], 14).at(-1)).toBe(100);
  });
  test("RSI follows Wilder's smoothing", () => {
    // Alternating +1/-1 moves: seven gains and seven losses seed it at 50; the next +1 makes the averages
    // (0.5×13+1)/14 and (0.5×13)/14, so RSI = 100 − 100/(1 + 7.5/6.5) ≈ 53.57.
    const closes = Array.from({ length: 16 }, (_, i) => 100 + (i % 2));
    const values = rsi(closes, 14);
    expect(values[14]).toBeCloseTo(50, 6);
    expect(values[15]).toBeCloseTo(100 - 100 / (1 + 7.5 / 6.5), 6);
  });
  test("ATR and VWAP", () => {
    const candles: Candle[] = Array.from({ length: 20 }, (_, i) => ({
      time: istInstant("2026-11-30", "09:15") + i * 300_000,
      open: 10,
      high: 11,
      low: 9,
      close: 10,
      volume: 100,
    }));
    expect(atr(candles, 14).at(-1)).toBeCloseTo(2, 6);
    expect(vwap(candles).at(-1)).toBeCloseTo(10, 6);
  });
  test("candle patterns", () => {
    const red = { time: 0, open: 10, high: 10.1, low: 9.4, close: 9.5, volume: 1 };
    const green = { time: 1, open: 9.4, high: 10.3, low: 9.3, close: 10.2, volume: 1 };
    expect(bullishEngulfing(red, green)).toBe(true);
    expect(bullishEngulfing(green, red)).toBe(false);
    expect(hammer({ time: 0, open: 10, high: 10.25, low: 9, close: 10.2, volume: 1 })).toBe(true);
  });
});

describe("strategy", () => {
  const candles = [...priorDay(), ...setupCandles()];
  test("a high-volume bullish engulfing above VWAP in an uptrend is a buy", () => {
    const verdict = evaluateEntry(candles);
    expect(verdict.action).toBe("buy");
    if (verdict.action !== "buy") return;
    expect(verdict.stop).toBeLessThan(verdict.entry);
    expect(verdict.target - verdict.entry).toBeCloseTo(2 * (verdict.entry - verdict.stop), 1);
    expect(verdict.reasons).toContain("bullish engulfing");
  });
  test("the candle before the trigger is not a buy, and says why", () => {
    const verdict = evaluateEntry(candles.slice(0, -1));
    expect(verdict.action).toBe("none");
    expect(verdict.reasons.join(" ")).toContain("no trigger");
  });
  test("too few candles is not a buy", () => {
    expect(evaluateEntry(candles.slice(0, 10)).action).toBe("none");
  });
  test("exits: stop, target, and a stop that trails up after one risk unit", () => {
    const trade = { entry: 100, stop: 99, initialStop: 99, target: 102, highest: 100 };
    expect(evaluateExit(trade, 98.9, candles)).toMatchObject({ exit: true, reason: "stop" });
    expect(evaluateExit(trade, 102.1, candles)).toMatchObject({ exit: true, reason: "target" });
    const moved = evaluateExit({ ...trade, highest: 101.5 }, 101.4, candles);
    expect(moved.stop).toBeGreaterThanOrEqual(100);
  });
});

describe("risk", () => {
  const day = (): DayState => ({
    date: "2026-11-30",
    mode: "paper",
    capital: 20000,
    halted: null,
    trades: [],
    events: [],
    orderTimes: [],
    reportSent: false,
    loginPrompted: false,
    squaredOff: false,
  });
  test("position size is the smallest of risk, position cap, capital and cash", () => {
    // ₹200 risk at ₹1/share → 200; 30% of 20000 at ₹100 → 60 shares.
    expect(positionSize(config, 20000, 100, 99, 0, 1e9)).toEqual({ quantity: 60 });
    expect(positionSize(config, 20000, 100, 95, 0, 1e9)).toEqual({ quantity: 40 });
    expect(positionSize(config, 20000, 100, 99, 0, 2500)).toEqual({ quantity: 25 });
    expect(positionSize(config, 20000, 100, 101, 0, 1e9).quantity).toBe(0);
  });
  test("entry window, open-position limit, pause and halt", () => {
    const at = (hhmm: string) => istInstant("2026-11-30", hhmm);
    expect(canEnter(config, { paused: false }, day(), "INFY", 1500, at("10:00")).ok).toBe(true);
    expect(canEnter(config, { paused: false }, day(), "INFY", 1500, at("09:20")).ok).toBe(false);
    expect(canEnter(config, { paused: false }, day(), "INFY", 1500, at("14:50")).ok).toBe(false);
    expect(canEnter(config, { paused: true }, day(), "INFY", 1500, at("10:00")).ok).toBe(false);
    expect(
      canEnter(config, { paused: false }, { ...day(), halted: "test" }, "INFY", 1500, at("10:00")).ok,
    ).toBe(false);
    const busy = day();
    for (const s of ["A", "B", "C"])
      busy.trades.push({
        symbol: s,
        status: "open",
        quantity: 1,
        signalPrice: 100,
        entryPrice: 100,
      } as TradeRecord);
    expect(canEnter(config, { paused: false }, busy, "INFY", 1500, at("10:00"))).toMatchObject({ ok: false });
  });
  test("daily loss limit blocks entries", () => {
    const lost = day();
    lost.trades.push({
      symbol: "X",
      status: "closed",
      quantity: 10,
      pnl: -450,
      signalPrice: 100,
    } as TradeRecord);
    const verdict = canEnter(
      config,
      { paused: false },
      lost,
      "INFY",
      1500,
      istInstant("2026-11-30", "10:00"),
    );
    expect(verdict).toMatchObject({ ok: false });
  });
  test("prices round to the tick", () => {
    expect(toTick(100.123, 0.05, "up")).toBe(100.15);
    expect(toTick(100.123, 0.05, "down")).toBe(100.1);
    expect(toTick(100.1, 0.05, "down")).toBe(100.1);
  });
});

describe("kite client", () => {
  test("extracts the request token from a redirect URL", () => {
    expect(
      extractRequestToken(
        "https://127.0.0.1/?action=login&type=login&status=success&request_token=abc123XYZ",
      ),
    ).toBe("abc123XYZ");
    expect(extractRequestToken("abc123")).toBe("abc123");
    expect(() => extractRequestToken("not a token!")).toThrow();
  });
  test("session checksum, auth header and order form", async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const reply = (data: unknown) =>
      new Response(JSON.stringify({ status: "success", data }), { status: 200 });
    const kite = new KiteClient({
      apiKey: "key",
      apiSecret: "secret",
      sleep: async () => {},
      fetch: async (url, init) => {
        calls.push({ url, ...(init ? { init } : {}) });
        if (url.endsWith("/session/token"))
          return reply({ access_token: "tok", user_id: "AB1234", user_name: "Test" });
        if (url.endsWith("/orders/regular")) return reply({ order_id: "2511300001" });
        return reply({ "NSE:INFY": { last_price: 1500.5 } });
      },
    });
    const session = await kite.createSession("https://x/?request_token=req1");
    expect(session.accessToken).toBe("tok");
    const body = new URLSearchParams(String(calls[0]?.init?.body));
    // sha256("key" + "req1" + "secret")
    const expected = new Bun.CryptoHasher("sha256").update("keyreq1secret").digest("hex");
    expect(body.get("checksum")).toBe(expected);
    expect((await kite.ltp(["INFY"], "NSE")).get("INFY")).toBe(1500.5);
    expect((calls[1]?.init?.headers as Record<string, string>).Authorization).toBe("token key:tok");
    const id = await kite.placeOrder({
      symbol: "INFY",
      exchange: "NSE",
      side: "BUY",
      quantity: 3,
      product: "MIS",
      type: "LIMIT",
      price: 1501.5,
      tag: "TAagent",
    });
    expect(id).toBe("2511300001");
    const form = new URLSearchParams(String(calls[2]?.init?.body));
    expect(Object.fromEntries(form)).toMatchObject({
      tradingsymbol: "INFY",
      transaction_type: "BUY",
      order_type: "LIMIT",
      quantity: "3",
      product: "MIS",
      price: "1501.5",
      tag: "TAagent",
      validity: "DAY",
    });
  });
  test("token errors say a login is needed", async () => {
    const kite = new KiteClient({
      apiKey: "key",
      accessToken: "old",
      sleep: async () => {},
      fetch: async () =>
        new Response(
          JSON.stringify({
            status: "error",
            message: "Incorrect `api_key` or `access_token`.",
            error_type: "TokenException",
          }),
          { status: 403 },
        ),
    });
    const error = await kite.profile().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(BrokerError);
    expect((error as BrokerError).needsLogin).toBe(true);
  });
  test("instruments CSV keeps NSE equities", () => {
    const csv = [
      "instrument_token,exchange_token,tradingsymbol,name,last_price,expiry,strike,tick_size,lot_size,instrument_type,segment,exchange",
      '408065,1594,INFY,"INFOSYS",0,,,0.05,1,EQ,NSE,NSE',
      "123,1,NIFTY26DECFUT,NIFTY,0,2026-12-31,0,0.05,75,FUT,NFO-FUT,NFO",
    ].join("\n");
    const table = parseInstruments(csv, "NSE");
    expect(table.get("INFY")).toMatchObject({ token: 408065, tickSize: 0.05, name: "INFOSYS" });
    expect(table.size).toBe(1);
  });
});

describe("paper broker", () => {
  test("fills marketable limits, triggers stops, and books P&L", async () => {
    const market = new FakeMarket();
    market.prices.set("INFY", 100);
    const paper = new PaperBroker({ data: market, startingCash: 10_000, slippage: 0 });
    await paper.placeOrder({
      symbol: "INFY",
      exchange: "NSE",
      side: "BUY",
      quantity: 10,
      product: "MIS",
      type: "LIMIT",
      price: 100.1,
    });
    const stopId = await paper.placeOrder({
      symbol: "INFY",
      exchange: "NSE",
      side: "SELL",
      quantity: 10,
      product: "MIS",
      type: "SL",
      trigger: 98,
      price: 97.5,
    });
    expect((await paper.order(stopId)).status).toBe("TRIGGER_PENDING");
    market.prices.set("INFY", 97.9);
    await paper.refresh();
    expect((await paper.order(stopId)).status).toBe("COMPLETE");
    const [position] = await paper.positions();
    expect(position?.quantity).toBe(0);
    expect(position?.pnl).toBeCloseTo(-21, 6);
    expect((await paper.funds()).available).toBeCloseTo(9979, 6);
  });
  test("refuses to sell shares it does not hold or to overspend", async () => {
    const market = new FakeMarket();
    market.prices.set("TCS", 3000);
    const paper = new PaperBroker({ data: market, startingCash: 5000 });
    await expect(
      paper.placeOrder({
        symbol: "TCS",
        exchange: "NSE",
        side: "SELL",
        quantity: 1,
        product: "MIS",
        type: "LIMIT",
        price: 2999,
      }),
    ).rejects.toThrow();
    await expect(
      paper.placeOrder({
        symbol: "TCS",
        exchange: "NSE",
        side: "BUY",
        quantity: 2,
        product: "MIS",
        type: "LIMIT",
        price: 3000,
      }),
    ).rejects.toThrow();
  });
});

describe("config", () => {
  test("live mode turns approvals on and then needs Telegram", () => {
    const dir = mkdtempSync(join(tmpdir(), "trader-"));
    const file = join(dir, "trader.json");
    writeFileSync(file, JSON.stringify({ mode: "live", capital: 30000 }));
    expect(() => loadConfig(file, { KITE_API_KEY: "k", KITE_API_SECRET: "s" })).toThrow(/Telegram/);
    const ok = loadConfig(file, {
      KITE_API_KEY: "k",
      KITE_API_SECRET: "s",
      TELEGRAM_BOT_TOKEN: "t",
      TELEGRAM_CHAT_ID: "1",
    });
    expect(ok.approval.required).toBe(true);
    expect(ok.paper.startingCash).toBe(30000);
    expect(DEFAULTS.approval.required).toBe(false);
  });
  test("bad settings are reported together", () => {
    const dir = mkdtempSync(join(tmpdir(), "trader-"));
    const file = join(dir, "trader.json");
    writeFileSync(
      file,
      JSON.stringify({ capital: -1, risk: { riskPerTradePct: 9 }, session: { squareOff: "16:00" } }),
    );
    expect(() => loadConfig(file, {})).toThrow(/capital[\s\S]*riskPerTradePct[\s\S]*session/);
  });
});

describe("charges and research", () => {
  test("intraday charges estimate", () => {
    const trade = { entryPrice: 1000, exitPrice: 1010, quantity: 10 } as TradeRecord;
    // brokerage 3+3.03, STT 2.525, exchange ~0.62, SEBI ~0.02, stamp 0.3, GST ~1.20
    expect(chargesOf(trade, config.charges)).toBeCloseTo(10.69, 1);
    // Delivery: no brokerage, STT 0.1% both ways, 0.015% stamp, DP charge on the sale.
    expect(chargesOf({ ...trade, product: "CNC" } as TradeRecord, config.deliveryCharges)).toBeCloseTo(
      38.28,
      1,
    );
  });
  test("research reads the JSON verdict and keeps to the watchlist", async () => {
    expect(lastJson('text ```json\n{"avoid":["A"]}\n``` more')).toEqual({ avoid: ["A"] });
    const research = new TradingAgentsResearch(
      ["tradingagents"],
      1000,
      async () =>
        'Reasons…\n```json\n{"avoid": ["INFY.NS"], "prefer": ["TCS", "INFY", "ZZZ"], "notes": "results today"}\n```',
    );
    expect(await research.morning(["INFY", "TCS"], "2026-11-30")).toEqual({
      avoid: ["INFY"],
      prefer: ["TCS"],
      notes: "results today",
    });
  });
});
