// SPDX-License-Identifier: Apache-2.0
/**
 * What the trader remembers: one file per trading day (its trades, events and halts) and one control
 * file for what you change from your phone (capital, watchlist, pause), kept across days. Every change
 * is written at once, so a crash or restart picks up exactly where it stopped.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export type TradeStatus =
  | "awaiting approval"
  | "entering"
  | "open"
  | "exiting"
  | "closed"
  | "cancelled"
  | "rejected";

export type TradeRecord = {
  id: string;
  symbol: string;
  product: "MIS" | "CNC";
  quantity: number;
  status: TradeStatus;
  signalTime: number;
  signalPrice: number;
  score: number;
  reasons: string[];
  stop: number;
  initialStop: number;
  target: number;
  highest: number;
  entryOrderId?: string;
  entryPrice?: number;
  entryTime?: number;
  stopOrderId?: string;
  exitOrderId?: string;
  exitPrice?: number;
  exitTime?: number;
  exitReason?: string;
  /** "short" for a trade that sells first; long when unset. */
  side?: "long" | "short";
  /** The strategy that produced the signal. */
  strategy?: string;
  /** "limit" when the entry waits for the price to come back. */
  orderType?: "market" | "limit";
  /** When an unfilled limit entry is cancelled (epoch ms). */
  expiresAt?: number;
  /** Cancel an unfilled limit entry if the price reaches this level first. */
  cancelAbove?: number;
  /** Move the stop to the entry once the price reaches this level. */
  breakevenAt?: number;
  /** Gross profit or loss in ₹, before charges. */
  pnl?: number;
  note?: string;
};

export type TraderEvent = {
  time: number;
  kind: "info" | "signal" | "order" | "risk" | "error" | "control";
  text: string;
};

export type DayState = {
  date: string;
  mode: "paper" | "live";
  capital: number;
  /** Why the day's trading was stopped (daily loss limit, /stop), if it was. */
  halted: string | null;
  trades: TradeRecord[];
  events: TraderEvent[];
  orderTimes: number[];
  /** Symbols the pre-market research said to avoid or prefer. */
  research?: { avoid: string[]; prefer: string[]; notes: string };
  reportSent: boolean;
  loginPrompted: boolean;
  squaredOff: boolean;
  /** Scans of the watchlist that saw today's candles: how many, and when (epoch ms). */
  scans?: { count: number; first: number; last: number };
};

export type Control = {
  paused: boolean;
  capital?: number;
  watchlist?: string[];
};

export class StateStore {
  constructor(readonly dir: string) {
    mkdirSync(join(dir, "days"), { recursive: true });
    mkdirSync(join(dir, "reports"), { recursive: true });
  }

  dayFile(date: string): string {
    return join(this.dir, "days", `${date}.json`);
  }

  loadDay(date: string, mode: DayState["mode"], capital: number): DayState {
    const file = this.dayFile(date);
    if (existsSync(file)) return JSON.parse(readFileSync(file, "utf8")) as DayState;
    return {
      date,
      mode,
      capital,
      halted: null,
      trades: [],
      events: [],
      orderTimes: [],
      reportSent: false,
      loginPrompted: false,
      squaredOff: false,
    };
  }

  hasDay(date: string): boolean {
    return existsSync(this.dayFile(date));
  }

  saveDay(day: DayState): void {
    atomicWrite(this.dayFile(day.date), JSON.stringify(day, null, 2));
  }

  loadControl(): Control {
    const file = join(this.dir, "control.json");
    return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as Control) : { paused: false };
  }

  saveControl(control: Control): void {
    atomicWrite(join(this.dir, "control.json"), JSON.stringify(control, null, 2));
  }

  /** The saved Kite access token, if it was made today (tokens expire each morning). */
  loadToken(date: string): string | undefined {
    const file = join(this.dir, "session.json");
    if (!existsSync(file)) return undefined;
    const saved = JSON.parse(readFileSync(file, "utf8")) as { date: string; accessToken: string };
    return saved.date === date ? saved.accessToken : undefined;
  }

  saveToken(date: string, accessToken: string): void {
    atomicWrite(join(this.dir, "session.json"), JSON.stringify({ date, accessToken }), 0o600);
  }

  reportPath(date: string, extension: "md" | "pdf"): string {
    return join(this.dir, "reports", `trading-report-${date}.${extension}`);
  }

  paperBookFile(): string {
    return join(this.dir, "paper-book.json");
  }
}

function atomicWrite(file: string, text: string, mode?: number): void {
  const temp = `${file}.tmp`;
  writeFileSync(temp, text, mode === undefined ? undefined : { mode });
  renameSync(temp, file);
}

export function log(day: DayState, kind: TraderEvent["kind"], text: string, now = Date.now()): TraderEvent {
  const event = { time: now, kind, text };
  day.events.push(event);
  return event;
}

/** Profit and loss so far today: realised from closed trades, open marked to `prices`. */
export function dayPnl(
  day: DayState,
  prices: ReadonlyMap<string, number> = new Map(),
): { realized: number; unrealized: number } {
  let realized = 0;
  let unrealized = 0;
  for (const t of day.trades) {
    if (t.status === "closed" && t.pnl !== undefined) realized += t.pnl;
    else if ((t.status === "open" || t.status === "exiting") && t.entryPrice !== undefined) {
      const price = prices.get(t.symbol) ?? t.entryPrice;
      unrealized += (price - t.entryPrice) * t.quantity;
    }
  }
  return { realized: round2(realized), unrealized: round2(unrealized) };
}

export function round2(value: number): number {
  return Math.round(value * 100) / 100;
}
