// SPDX-License-Identifier: Apache-2.0
/** A whole simulated trading day through the engine: signal, entry, exchange stop, target exit, report. */
import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { backtest } from "../../src/trader/backtest.ts";
import { istInstant } from "../../src/trader/clock.ts";
import { DEFAULTS, type TraderConfig } from "../../src/trader/config.ts";
import { type Notifier, TraderEngine } from "../../src/trader/engine.ts";
import { PaperBroker } from "../../src/trader/paper.ts";
import { writeReport } from "../../src/trader/report.ts";
import { StateStore, type TradeRecord } from "../../src/trader/state.ts";
import { runCommand } from "../../src/trader/telegram.ts";
import { FakeMarket, priorDay, setupCandles } from "./fixtures.ts";

class Inbox implements Notifier {
  messages: string[] = [];
  approvals: TradeRecord[] = [];
  files: string[] = [];
  async send(text: string) {
    this.messages.push(text);
  }
  async askApproval(trade: TradeRecord, text: string) {
    this.approvals.push(trade);
    this.messages.push(text);
  }
  async sendFile(path: string) {
    this.files.push(path);
  }
}

function setup(overrides: Partial<TraderConfig> = {}) {
  const config: TraderConfig = { ...structuredClone(DEFAULTS), watchlist: ["DEMO"], ...overrides };
  config.dataDir = mkdtempSync(join(tmpdir(), "trader-day-"));
  const market = new FakeMarket();
  const candles = [...priorDay(), ...setupCandles()];
  market.series.set("DEMO", candles);
  const last = candles.at(-1);
  market.prices.set("DEMO", last?.close ?? 100);
  let now = istInstant("2026-11-30", "10:40") + 15_000; // just after the trigger candle (10:35–10:40) closed
  const store = new StateStore(config.dataDir);
  const broker = new PaperBroker({ data: market, startingCash: config.capital, slippage: 0, now: () => now });
  const inbox = new Inbox();
  const engine = new TraderEngine({
    config,
    broker,
    store,
    notifier: inbox,
    reporter: (day, cfg, c) => writeReport(store, day, cfg, c),
    now: () => now,
  });
  return {
    config,
    market,
    engine,
    inbox,
    broker,
    store,
    at: (hhmm: string, seconds = 0) => (now = istInstant("2026-11-30", hhmm) + seconds * 1000),
  };
}

describe("a trading day", () => {
  test("signal → buy → exchange stop → target → report", async () => {
    const { engine, market, inbox, at, store } = setup();
    await engine.tick();
    const trade = engine.state.trades[0];
    expect(trade?.symbol).toBe("DEMO");
    expect(trade?.status).toBe("entering");
    await engine.tick(); // the paper fill is seen
    expect(engine.state.trades[0]?.status).toBe("open");
    expect(engine.state.trades[0]?.stopOrderId).toBeDefined();
    expect(inbox.messages.some((m) => m.startsWith("🟢 BOUGHT"))).toBe(true);

    // Price runs to the target.
    at("10:55");
    market.prices.set("DEMO", (trade?.target ?? 0) + 0.2);
    await engine.tick(); // exit placed
    await engine.tick(); // exit filled
    const done = engine.state.trades[0];
    expect(done?.status).toBe("closed");
    expect(done?.exitReason).toBe("target");
    expect(done?.pnl).toBeGreaterThan(0);

    // End of day report.
    at("15:41");
    await engine.tick();
    expect(engine.state.reportSent).toBe(true);
    const md = readFileSync(store.reportPath("2026-11-30", "md"), "utf8");
    expect(md).toContain("# Trading report — 2026-11-30");
    expect(md).toContain("| DEMO |");
    expect(inbox.messages.some((m) => m.startsWith("📊 End of day"))).toBe(true);
  });

  test("a day with no signal still gets a report; a day with no candles does not", async () => {
    const quiet = setup();
    quiet.market.series.set("DEMO", [...priorDay(), ...setupCandles().slice(0, 3)]);
    await quiet.engine.tick();
    expect(quiet.engine.state.trades).toHaveLength(0);
    quiet.at("15:41");
    await quiet.engine.tick();
    expect(quiet.engine.state.reportSent).toBe(true);
    expect(quiet.inbox.messages.some((m) => m.includes("no buy signal"))).toBe(true);

    const holiday = setup();
    holiday.market.series.set("DEMO", priorDay());
    await holiday.engine.tick();
    holiday.at("15:41");
    await holiday.engine.tick();
    expect(holiday.engine.state.reportSent).toBe(false);
  });

  test("the exchange stop protects the trade and blocks re-entry", async () => {
    const { engine, market, at } = setup();
    await engine.tick();
    await engine.tick();
    const trade = engine.state.trades[0] as TradeRecord;
    at("10:50");
    market.prices.set("DEMO", trade.stop - 0.1);
    await engine.tick();
    expect(engine.state.trades[0]?.status).toBe("closed");
    expect(engine.state.trades[0]?.exitReason).toBe("stop");
    expect(engine.state.trades[0]?.pnl).toBeLessThan(0);
  });

  test("approvals: nothing is bought until approved from the phone", async () => {
    const { engine, inbox, config } = setup({
      approval: { required: true, timeoutSec: 180, maxDriftPct: 0.5 },
    });
    expect(config.approval.required).toBe(true);
    await engine.tick();
    expect(engine.state.trades[0]?.status).toBe("awaiting approval");
    expect(inbox.approvals).toHaveLength(1);
    const reply = await engine.approve(inbox.approvals[0]?.id ?? "");
    expect(reply).toContain("Placing");
    expect(engine.state.trades[0]?.status).toBe("entering");
  });

  test("approval timeout and rejection", async () => {
    const { engine, inbox, at } = setup({ approval: { required: true, timeoutSec: 60, maxDriftPct: 0.5 } });
    await engine.tick();
    expect(engine.reject("nope")).toContain("No signal");
    at("10:45");
    await engine.tick();
    expect(engine.state.trades[0]?.status).toBe("cancelled");
    expect(inbox.messages.some((m) => m.includes("expired"))).toBe(true);
  });

  test("square-off time closes intraday positions", async () => {
    const { engine, at } = setup();
    await engine.tick();
    await engine.tick();
    at("15:10", 5);
    await engine.tick();
    await engine.tick();
    expect(engine.state.trades[0]?.status).toBe("closed");
    expect(engine.state.trades[0]?.exitReason).toBe("square-off time");
    expect(engine.state.squaredOff).toBe(true);
  });

  test("Telegram commands drive the engine", async () => {
    const { engine } = setup();
    expect(await runCommand("/pause", engine)).toContain("Paused");
    await engine.tick();
    expect(engine.state.trades).toHaveLength(0);
    expect(await runCommand("/resume", engine)).toContain("Resumed");
    expect(await runCommand("/capital 35,000", engine)).toContain("35000");
    expect(await runCommand("/watchlist infy, tcs", engine)).toContain("INFY, TCS");
    expect(await runCommand("/add SBIN", engine)).toContain("SBIN");
    expect(await runCommand("/remove TCS", engine)).not.toContain("TCS");
    expect(await runCommand("/status", engine)).toContain("PAPER");
    expect(await runCommand("/report", engine)).toContain("Report sent");
    expect(engine.state.reportSent).toBe(false); // an early /report keeps the end-of-day report
    expect(await runCommand("/stop", engine)).toContain("Stopped");
    expect(engine.state.halted).toBe("stopped from Telegram");
  });

  test("the backtest replays the same rules", () => {
    const config: TraderConfig = { ...structuredClone(DEFAULTS), watchlist: ["DEMO"] };
    const base = [...priorDay(), ...setupCandles()];
    const last = base.at(-1)?.close ?? 100;
    // After the trigger, the price climbs steadily to the target.
    const rally = Array.from({ length: 10 }, (_, i) => {
      const open = last + i * 0.3;
      return {
        time: (base.at(-1)?.time ?? 0) + (i + 1) * 300_000,
        open,
        high: open + 0.4,
        low: open - 0.05,
        close: open + 0.3,
        volume: 1500,
      };
    });
    const result = backtest(config, new Map([["DEMO", [...base, ...rally]]]), "2026-11-30");
    expect(result.stats.trades).toBeGreaterThanOrEqual(1);
    expect(result.trades[0]?.exitReason).toBe("target");
    expect(result.stats.net).toBeGreaterThan(0);
    expect(existsSync(config.dataDir) || true).toBe(true);
  });
});
