// SPDX-License-Identifier: Apache-2.0
/** The momentum paper account on made-up prices: review, fill at the next open, corporate actions, retries. */
import { describe, expect, test } from "bun:test";
import { addDays, isTradingDay } from "../../src/trader/clock.ts";
import { DEFAULTS } from "../../src/trader/config.ts";
import {
  type Account,
  advance,
  type Market,
  newAccount,
  type Series,
  score,
  sideCharges,
} from "../../src/trader/momentum.ts";
import { parseChart } from "../../src/trader/momentum-data.ts";
import { chargesOf } from "../../src/trader/report.ts";

const OPTIONS = { slots: 2, slippage: 0, rates: DEFAULTS.deliveryCharges };
const next = (d: string) => {
  let n = addDays(d, 1);
  while (!isTradingDay(n, [])) n = addDays(n, 1);
  return n;
};
function days(from: string, to: string): string[] {
  const out: string[] = [];
  for (let d = next(from); d <= to; d = next(d)) out.push(d);
  return out;
}
/** A steady climb of `rate` a day with a small wobble. */
function climb(calendar: string[], rate: number, start = 100): Series {
  const bars = new Map(
    calendar.map((date, i) => {
      const close = start * (1 + rate) ** i * (i % 2 ? 1.001 : 1);
      return [date, { date, open: close, close, adj: close }];
    }),
  );
  return { bars, splits: [], dividends: [] };
}
function market(to: string, published = true) {
  const calendar = days("2025-06-01", to);
  const all = new Map<string, Series>([["NIFTYBEES", climb(calendar, 0.0001)]]);
  for (let k = 0; k < 12; k++) all.set(`S${k}`, climb(calendar, 0.0001 * (k + 1)));
  const m: Market = {
    calendar,
    next,
    prices: async (names) =>
      new Map(names.flatMap((n) => (all.has(n) ? [[n, all.get(n) as Series] as const] : []))),
    universe: async () => (published ? [...all.keys()].filter((n) => n !== "NIFTYBEES") : null),
  };
  return { m, all };
}

describe("momentum paper account", () => {
  test("reviews at the quarter end and buys the steadiest risers at the next open", async () => {
    const account = newAccount(20_000, "2026-12-30");
    await advance(account, market("2026-12-31").m, OPTIONS);
    expect(account.lastReview).toBe("2026-12-31");
    expect(account.pending?.buy).toEqual(["S11", "S10"]);
    expect(account.trades).toHaveLength(0);

    const { m, all } = market("2027-01-01");
    await advance(account, m, OPTIONS);
    expect(account.holdings.map((h) => h.symbol)).toEqual(["S11", "S10"]);
    expect(account.trades[0]?.price).toBeCloseTo(all.get("S11")?.bars.get("2027-01-01")?.open ?? 0, 1);
    expect(account.pending).toBeNull();
    expect(account.cash).toBeGreaterThanOrEqual(0);
    expect(account.benchmark?.since).toBe("2027-01-01");

    // Running again changes nothing.
    const copy = structuredClone(account);
    expect(await advance(account, m, OPTIONS)).toHaveLength(0);
    expect(account).toEqual(copy);
  });

  test("one run after a gap gives the same account as running every day", async () => {
    const daily = newAccount(20_000, "2026-12-29");
    for (const d of days("2026-12-30", "2027-01-15")) await advance(daily, market(d).m, OPTIONS);
    const late = newAccount(20_000, "2026-12-29");
    await advance(late, market("2027-01-15").m, OPTIONS);
    expect(late).toEqual(daily);
  });

  test("waits for NSE's file, then reviews on the same data", async () => {
    const account = newAccount(20_000, "2026-12-30");
    await advance(account, market("2026-12-31", false).m, OPTIONS);
    expect(account.lastReview).toBeNull();
    expect(account.lastDate).toBe("2026-12-31");
    await advance(account, market("2027-01-01").m, OPTIONS);
    expect(account.lastReview).toBe("2026-12-31");
    expect(account.holdings).toHaveLength(2);
  });

  test("keeps a holding inside twice the slots, sells one outside", async () => {
    const account = newAccount(20_000, "2027-03-30");
    const held = (symbol: string) => ({ symbol, quantity: 10, cost: 1000, since: "2027-01-01" });
    account.holdings = [held("S8"), held("S2")]; // ranked 4th and 10th
    await advance(account, market("2027-04-01").m, OPTIONS);
    expect(account.holdings.map((h) => h.symbol)).toEqual(["S8", "S11"]);
    expect(account.trades.find((t) => t.side === "SELL")?.symbol).toBe("S2");
  });

  test("a split multiplies the shares and leaves the value alone; a dividend is paid in cash", async () => {
    const account: Account = newAccount(1000, "2027-01-04");
    account.holdings = [{ symbol: "S1", quantity: 10, cost: 1000, since: "2027-01-01" }];
    const { m, all } = market("2027-01-05");
    const s = all.get("S1") as Series;
    s.splits.push({ date: "2027-01-05", ratio: 2 });
    s.dividends.push({ date: "2027-01-05", amount: 3 });
    await advance(account, m, OPTIONS);
    expect(account.holdings[0]?.quantity).toBe(20);
    expect(account.cash).toBe(1060);
  });

  test("a stock dearer than one slot is passed over", async () => {
    const account = newAccount(20_000, "2026-12-30");
    const { m, all } = market("2027-01-01");
    all.set("S11", climb([...m.calendar], 0.0012, 20_000));
    await advance(account, m, OPTIONS);
    expect(account.holdings.map((h) => h.symbol)).toEqual(["S10", "S9"]);
  });

  test("a ready-made ranking starts at once, waits until it exists, and keeps holdings within its limit", async () => {
    const options = { ...OPTIONS, keepWithin: 3 };
    const account: Account = { ...newAccount(20_000, "2027-01-01"), startNow: true };
    const names = ["S3", "GONE", "S7", ...Array.from({ length: 9 }, (_, k) => `S${k}`)];
    const ranked = (to: string, list: string[] | null) => ({ ...market(to).m, ranking: async () => list });
    await advance(account, ranked("2027-01-01", null), options);
    expect(account.lastReview).toBeNull();
    await advance(account, ranked("2027-01-01", names), options);
    expect(account.pending?.buy).toEqual(["S3", "S7"]); // GONE has no prices
    await advance(account, ranked("2027-01-04", names), options);
    expect(account.holdings.map((h) => h.symbol)).toEqual(["S3", "S7"]);
    // The next review is the quarter end; S7 is third, so it stays, and S3 has dropped out.
    const later = ["S1", "S2", "S7", "S4", "S5", "S6", "S8", "S9", "S0", "S10", "S3"];
    await advance(account, ranked("2027-04-01", later), options);
    expect(account.lastReview).toBe("2027-03-31");
    expect(account.holdings.map((h) => h.symbol)).toEqual(["S7", "S1"]);
  });

  test("score needs a year of prices", () => {
    const calendar = days("2025-06-01", "2026-12-31");
    expect(score(climb(calendar, 0.001), calendar)).toBeGreaterThan(0);
    expect(score(climb(calendar.slice(-100), 0.001), calendar)).toBeNull();
  });

  test("one-side charges add up to the round trip used in the reports", () => {
    const rates = DEFAULTS.deliveryCharges;
    const trip = chargesOf({ entryPrice: 100, exitPrice: 110, quantity: 50 } as never, rates);
    expect(sideCharges("BUY", 5000, rates) + sideCharges("SELL", 5500, rates)).toBeCloseTo(trip, 1);
  });

  test("a stretch of days on the wrong scale is repaired without inventing a split", () => {
    const repaired = (close: number[]) => {
      const s = parseChart({
        chart: {
          result: [
            {
              timestamp: close.map((_, i) => Date.parse(`2027-01-0${i + 4}T03:45:00Z`) / 1000),
              indicators: { quote: [{ open: close, close }] },
            },
          ],
        },
      });
      expect(s?.splits).toEqual([]);
      return [...(s?.bars.values() ?? [])].map((b) => Math.round(b.close));
    };
    expect(repaired([100, 101, 1020, 1010, 102, 103])).toEqual([100, 101, 102, 101, 102, 103]);
    // As Yahoo shows NIFTYBEES around its December 2019 split.
    expect(repaired([128.6, 129.3, 13.02, 13.03, 129.9, 129.4])).toEqual([129, 129, 130, 130, 130, 129]);
  });

  test("a split Yahoo missed is repaired", () => {
    const at = (d: string) => Date.parse(`${d}T03:45:00Z`) / 1000;
    const s = parseChart({
      chart: {
        result: [
          {
            timestamp: [at("2027-01-04"), at("2027-01-05")],
            indicators: { quote: [{ open: [1000, 100], close: [1000, 101] }] },
          },
        ],
      },
    });
    expect(s?.splits).toEqual([{ date: "2027-01-05", ratio: 10 }]);
    expect(s?.bars.get("2027-01-04")?.close).toBe(100);
  });
});
