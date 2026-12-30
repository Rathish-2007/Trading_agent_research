// SPDX-License-Identifier: Apache-2.0
/**
 * Free daily data for the momentum paper account: prices from Yahoo's chart endpoint, and the most
 * traded stocks from NSE's end-of-day files (which list what traded that day, delisted stocks included).
 */

import { execFile } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { addDays, isTradingDay, istDate, istMinutes } from "./clock.js";
import type { Bar, Market, Series } from "./momentum.js";

const run = promisify(execFile);
const HEADERS = { "User-Agent": "Mozilla/5.0 (tradingagents-trader)" };
const NSE = "https://nsearchives.nseindia.com/content";
const MONTHS = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];
const UNIVERSE = 200;

/** Fetch with retries; null when the server says the file does not exist. */
async function get(url: string): Promise<Response | null> {
  let problem = "";
  for (let i = 0; i < 4; i++) {
    try {
      const r = await fetch(url, { headers: HEADERS, signal: AbortSignal.timeout(20_000) });
      if (r.ok) return r;
      if (r.status === 404) return null;
      problem = `HTTP ${r.status}`;
    } catch (error) {
      problem = (error as Error).message;
    }
    await new Promise((resolve) => setTimeout(resolve, 800 * (i + 1)));
  }
  throw new Error(`${new URL(url).hostname}: ${problem}`);
}

type Chart = {
  chart: {
    result?: {
      timestamp?: number[];
      events?: {
        splits?: Record<string, { date: number; numerator: number; denominator: number }>;
        dividends?: Record<string, { date: number; amount: number }>;
      };
      indicators: {
        quote: { open?: (number | null)[]; close?: (number | null)[] }[];
        adjclose?: { adjclose?: (number | null)[] }[];
      };
    }[];
  };
};

export function parseChart(body: Chart): Series | null {
  const r = body.chart.result?.[0];
  if (!r?.timestamp) return null;
  const quote = r.indicators.quote[0];
  const adjusted = r.indicators.adjclose?.[0]?.adjclose;
  const list: Bar[] = [];
  r.timestamp.forEach((t, i) => {
    const close = quote?.close?.[i];
    if (!close || close <= 0) return;
    list.push({
      date: istDate(t * 1000),
      open: quote?.open?.[i] || close,
      close,
      adj: adjusted?.[i] || close,
    });
  });
  const splits = Object.values(r.events?.splits ?? {})
    .filter((s) => s.numerator > 0 && s.denominator > 0)
    .map((s) => ({ date: istDate(s.date * 1000), ratio: s.numerator / s.denominator }));
  repair(list, splits);
  return {
    bars: new Map(list.map((b) => [b.date, b])),
    splits,
    dividends: Object.values(r.events?.dividends ?? {}).map((d) => ({
      date: istDate(d.date * 1000),
      amount: d.amount,
    })),
  };
}

/**
 * Mend two faults in Yahoo's adjusted prices, both seen as a fall of over 70% overnight:
 * - a stretch of days on the wrong scale (down then back up, or up then back down): scale just those;
 * - a split Yahoo missed: scale everything before it and record the split.
 */
function repair(list: Bar[], splits: Series["splits"]): void {
  const scale = (from: number, to: number, by: number) => {
    for (const bar of list.slice(from, to)) {
      bar.open /= by;
      bar.close /= by;
      bar.adj /= by;
    }
  };
  for (let i = 1; i < list.length; i++) {
    const [a, b] = [list[i - 1] as Bar, list[i] as Bar];
    const fall = a.close / b.close;
    if (fall < 1 / 0.3) continue;
    const undone = (at: number) => {
      const rise = (list[at] as Bar).close / (list[at - 1] as Bar).close;
      return rise > fall / 1.5 && rise < fall * 1.5;
    };
    let back = i + 1;
    while (back < list.length && back <= i + 30 && !undone(back)) back++;
    if (back < list.length && back <= i + 30) {
      scale(i, back, 1 / Math.round(fall));
      continue;
    }
    let up = i - 1;
    while (up > 0 && !undone(up)) up--;
    if (up > 0) {
      scale(up, i, Math.round(fall));
      continue;
    }
    const ratio = Math.round(a.close / b.open);
    scale(0, i, ratio);
    const known = splits.some((s) => Math.abs(Date.parse(s.date) - Date.parse(b.date)) < 5 * 86_400_000);
    if (!known) splits.push({ date: b.date, ratio });
  }
}

async function series(symbol: string, from: string): Promise<Series | null> {
  const start = Math.floor(Date.parse(from) / 1000);
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?interval=1d&events=div%2Csplits&period1=${start}&period2=${Math.floor(Date.now() / 1000)}`;
  const r = await get(url);
  return r ? parseChart((await r.json()) as Chart) : null;
}

/** The rows of a small CSV as records. NSE's files have no quoted commas in the columns used here. */
function csv(text: string): Record<string, string>[] {
  const [head = [], ...rows] = text
    .trim()
    .split("\n")
    .map((l) => l.split(",").map((c) => c.trim()));
  return rows.map((row) => Object.fromEntries(head.map((name, i) => [name, row[i] ?? ""])));
}

export class FreeMarket implements Market {
  private readonly loaded = new Map<string, Series | null>();
  private readonly files = new Map<string, Map<string, number> | null>();
  private readonly dir = mkdtempSync(join(tmpdir(), "momentum-"));
  private names: { renamed: Map<string, string>; shares: Set<string> } | undefined;

  private constructor(
    readonly calendar: readonly string[],
    private readonly from: string,
    private readonly holidays: readonly string[],
  ) {}

  /** `from`: the first date prices are needed for (a year before the first review). */
  static async open(from: string, holidays: readonly string[], now = Date.now()): Promise<FreeMarket> {
    const index = await series("^NSEI", from);
    if (!index) throw new Error("no Nifty history, so no trading calendar");
    const today = istDate(now);
    // Today counts only once the market has closed.
    const days = [...index.bars.keys()].filter((d) => d < today || (d === today && istMinutes(now) >= 945));
    return new FreeMarket(days.sort(), from, holidays);
  }

  next(date: string): string {
    const known = this.calendar.find((d) => d > date);
    if (known) return known;
    let d = addDays(date, 1);
    while (!isTradingDay(d, this.holidays)) d = addDays(d, 1);
    return d;
  }

  async prices(symbols: readonly string[]): Promise<Map<string, Series>> {
    const queue = symbols.filter((s) => !this.loaded.has(s));
    await Promise.all(
      Array.from({ length: 8 }, async () => {
        for (let s = queue.shift(); s; s = queue.shift())
          this.loaded.set(s, await series(`${s}.NS`, this.from));
      }),
    );
    return new Map(
      symbols.flatMap((s) => {
        const found = this.loaded.get(s);
        return found ? [[s, found] as const] : [];
      }),
    );
  }

  async universe(date: string): Promise<string[] | null> {
    const at = this.calendar.indexOf(date);
    const latest = at === this.calendar.length - 1;
    // This date and the last trading days of the two months before it.
    const ends = this.calendar
      .slice(0, at)
      .filter((d, i) => d.slice(0, 7) !== (this.calendar[i + 1] as string).slice(0, 7))
      .slice(-2);
    await Promise.all([...ends, date].map((d) => this.traded(d)));
    const files: Map<string, number>[] = [];
    for (const d of [...ends, date]) {
      const before = this.calendar[this.calendar.indexOf(d) - 1];
      const file =
        (await this.traded(d)) ?? (d === date && latest ? null : before && (await this.traded(before)));
      if (!file) {
        if (d === date && latest) return null;
        throw new Error(`NSE has no daily file for ${d}`);
      }
      files.push(file);
    }
    const { renamed, shares } = await this.symbols();
    const today = (s: string) => {
      let name = s;
      for (let i = 0; i < 5; i++) name = renamed.get(name) ?? name;
      return name;
    };
    const median = (s: string) =>
      files.map((f) => f.get(s) ?? 0).sort((a, b) => a - b)[Math.floor(files.length / 2)] as number;
    // Funds trade in the same series as shares: for today's list NSE's register of shares tells them apart.
    const fund = /BEES|ETF|LIQUID|GOLD(?!IAM)/;
    const names = [...(files.at(-1) as Map<string, number>).keys()]
      .filter((s) => !fund.test(s) && (!latest || shares.has(today(s))))
      .map((s) => ({ s, value: median(s) }))
      .sort((a, b) => b.value - a.value)
      .slice(0, UNIVERSE)
      .map((x) => today(x.s));
    return [...new Set(names)];
  }

  private async symbols() {
    if (this.names) return this.names;
    const changes = await get(`${NSE}/equities/symbolchange.csv`);
    const list = await get(`${NSE}/equities/EQUITY_L.csv`);
    if (!changes || !list) throw new Error("NSE's symbol lists are unavailable");
    const renamed = new Map<string, string>();
    for (const line of (await changes.text()).split("\n")) {
      // Company names can hold commas; the old symbol, new symbol and date are the last three columns.
      const cells = line.split(",").map((c) => c.trim());
      if (cells.length >= 4) renamed.set(cells.at(-3) as string, cells.at(-2) as string);
    }
    const shares = new Set((await list.text()).split("\n").map((l) => l.split(",")[0]?.trim() ?? ""));
    if (shares.size < 1000) throw new Error("NSE's list of shares looks incomplete");
    this.names = { renamed, shares };
    return this.names;
  }

  /** Traded value by symbol on one day, or null when NSE has no file for it. */
  private async traded(date: string): Promise<Map<string, number> | null> {
    const cached = this.files.get(date);
    if (cached !== undefined) return cached;
    const [y = "", m = "", d = ""] = date.split("-");
    const old = date < "2024-07-08";
    const month = MONTHS[Number(m) - 1];
    const r = await get(
      old
        ? `${NSE}/historical/EQUITIES/${y}/${month}/cm${d}${month}${y}bhav.csv.zip`
        : `${NSE}/cm/BhavCopy_NSE_CM_0_0_0_${y}${m}${d}_F_0000.csv.zip`,
    );
    if (!r) {
      this.files.set(date, null);
      return null;
    }
    const zip = join(this.dir, `${date}.zip`);
    writeFileSync(zip, Buffer.from(await r.arrayBuffer()));
    const { stdout } = await run("unzip", ["-p", zip], { maxBuffer: 64e6 });
    const [name, kind, value] = old
      ? (["SYMBOL", "SERIES", "TOTTRDVAL"] as const)
      : (["TckrSymb", "SctySrs", "TtlTrfVal"] as const);
    const out = new Map(
      csv(stdout)
        .filter((row) => row[kind] === "EQ")
        .map((row) => [row[name] as string, Number(row[value])]),
    );
    if (out.size < 500) throw new Error(`NSE's file for ${date} looks incomplete`);
    this.files.set(date, out);
    return out;
  }
}
