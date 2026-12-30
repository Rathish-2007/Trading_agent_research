// SPDX-License-Identifier: Apache-2.0
/**
 * The end-of-day report: what the bot did and why, as Markdown (always) and PDF (when pdfkit is
 * installed, which `npm install` does), plus a short text for Telegram. Charges are an estimate from
 * the rates in the settings; the contract note from Zerodha is the final word.
 */

import { writeFileSync } from "node:fs";
import { istClock } from "./clock.js";
import type { ChargeRates, TraderConfig } from "./config.js";
import { type DayState, round2, type StateStore, type TradeRecord } from "./state.js";

export type DaySummary = {
  trades: TradeRecord[];
  wins: number;
  losses: number;
  gross: number;
  charges: number;
  net: number;
  best?: TradeRecord;
  worst?: TradeRecord;
  returnPct: number;
};

/** Estimated statutory charges and brokerage for one round trip. */
/** The charge rates for a trade's product: delivery (CNC) or intraday (MIS). */
export function ratesFor(
  config: Pick<TraderConfig, "charges" | "deliveryCharges">,
  trade: Pick<TradeRecord, "product">,
): ChargeRates {
  return trade.product === "CNC" ? config.deliveryCharges : config.charges;
}

export function chargesOf(trade: TradeRecord, rates: ChargeRates): number {
  if (trade.entryPrice === undefined || trade.exitPrice === undefined) return 0;
  // A short trade sells first (at entry) and buys back later (at exit).
  const short = trade.side === "short";
  const buy = (short ? trade.exitPrice : trade.entryPrice) * trade.quantity;
  const sell = (short ? trade.entryPrice : trade.exitPrice) * trade.quantity;
  const brokerage =
    Math.min(rates.brokerageCap, (buy * rates.brokeragePct) / 100) +
    Math.min(rates.brokerageCap, (sell * rates.brokeragePct) / 100);
  const stt = (sell * rates.sttSellPct) / 100 + (buy * (rates.sttBuyPct ?? 0)) / 100;
  const exchange = ((buy + sell) * rates.exchangePct) / 100;
  const sebi = ((buy + sell) / 1e7) * rates.sebiPerCrore;
  const stamp = (buy * rates.stampBuyPct) / 100;
  const gst = ((brokerage + exchange + sebi) * rates.gstPct) / 100;
  return round2(brokerage + stt + exchange + sebi + stamp + gst + (rates.dpPerSell ?? 0));
}

export function summarizeDay(day: DayState, config: TraderConfig): DaySummary {
  const trades = day.trades.filter((t) => t.status === "closed");
  const gross = round2(trades.reduce((s, t) => s + (t.pnl ?? 0), 0));
  const charges = round2(trades.reduce((s, t) => s + chargesOf(t, ratesFor(config, t)), 0));
  const sorted = [...trades].sort((a, b) => (b.pnl ?? 0) - (a.pnl ?? 0));
  const summary: DaySummary = {
    trades,
    wins: trades.filter((t) => (t.pnl ?? 0) > 0).length,
    losses: trades.filter((t) => (t.pnl ?? 0) <= 0).length,
    gross,
    charges,
    net: round2(gross - charges),
    returnPct: day.capital > 0 ? round2(((gross - charges) / day.capital) * 100) : 0,
  };
  if (sorted[0]) summary.best = sorted[0];
  if (sorted.at(-1)) summary.worst = sorted.at(-1) as TradeRecord;
  return summary;
}

export function markdownReport(day: DayState, config: TraderConfig, commentary = ""): string {
  const s = summarizeDay(day, config);
  const rupees = (n: number) => `₹${n.toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;
  const lines: string[] = [
    `# Trading report — ${day.date}`,
    "",
    `**Mode:** ${day.mode === "live" ? "LIVE (real orders)" : "PAPER (simulated orders)"} · **Capital:** ${rupees(day.capital)} · **Product:** ${config.product}`,
    "",
    "## Summary",
    "",
    "| | |",
    "|---|---|",
    `| Trades closed | ${s.trades.length} (${s.wins} won, ${s.losses} lost${s.trades.length ? `, ${Math.round((s.wins / s.trades.length) * 100)}% win rate` : ""}) |`,
    `| Gross P&L | ${rupees(s.gross)} |`,
    `| Charges (estimated) | ${rupees(s.charges)} |`,
    `| **Net P&L** | **${rupees(s.net)}** (${s.returnPct}% of capital) |`,
  ];
  if (s.best && s.trades.length > 1)
    lines.push(`| Best trade | ${s.best.symbol} ${rupees(s.best.pnl ?? 0)} |`);
  if (s.worst && s.trades.length > 1)
    lines.push(`| Worst trade | ${s.worst.symbol} ${rupees(s.worst.pnl ?? 0)} |`);
  if (day.halted) lines.push(`| Halted | ${day.halted} |`);
  if (day.scans) lines.push(`| Market watched | ${scansText(day.scans)} |`);

  lines.push("", "## Trades", "");
  if (!s.trades.length) lines.push("No trades were closed today.");
  else {
    lines.push(
      "| In | Out | Symbol | Qty | Buy | Sell | Exit reason | P&L |",
      "|---|---|---|---:|---:|---:|---|---:|",
    );
    for (const t of s.trades) {
      lines.push(
        `| ${t.entryTime ? istClock(t.entryTime) : ""} | ${t.exitTime ? istClock(t.exitTime) : ""} | ${t.symbol} | ${t.quantity} | ${t.entryPrice} | ${t.exitPrice} | ${t.exitReason} | ${rupees(t.pnl ?? 0)} |`,
      );
    }
    lines.push("", "### Why each trade was taken", "");
    for (const t of s.trades)
      lines.push(
        `- **${t.symbol}** (score ${t.score}): ${t.reasons.join(", ")}. Stop ₹${t.initialStop}, target ₹${t.target}.`,
      );
  }

  const other = day.trades.filter((t) => t.status !== "closed");
  if (other.length) {
    lines.push("", "## Signals not traded or still open", "");
    for (const t of other) lines.push(`- ${t.symbol}: ${t.status}${t.note ? ` — ${t.note}` : ""}`);
  }

  const skipped = day.events.filter((e) => e.kind === "signal" && e.text.includes("skipped"));
  if (skipped.length) {
    lines.push("", `## Signals skipped by the risk rules (${skipped.length})`, "");
    for (const e of skipped.slice(0, 20)) lines.push(`- ${istClock(e.time)} ${e.text}`);
  }

  const risk = day.events.filter((e) => e.kind === "risk" || e.kind === "error" || e.kind === "control");
  if (risk.length) {
    lines.push("", "## Risk, control and error events", "");
    for (const e of risk.slice(-30)) lines.push(`- ${istClock(e.time)} [${e.kind}] ${e.text}`);
  }

  if (day.research) {
    lines.push(
      "",
      "## Pre-market research",
      "",
      `Prefer: ${day.research.prefer.join(", ") || "—"}  `,
      `Avoid: ${day.research.avoid.join(", ") || "—"}`,
      "",
      day.research.notes,
    );
  }
  if (commentary) lines.push("", "## AI commentary", "", commentary);
  lines.push(
    "",
    "---",
    "",
    "_Charges are estimates from the configured rates; your Zerodha contract note is final. Generated by the TradingAgents Kite trader. Not investment advice._",
  );
  return lines.join("\n");
}

function scansText(scans: NonNullable<DayState["scans"]>): string {
  return `${scans.count} scan${scans.count === 1 ? "" : "s"}, ${istClock(scans.first)}–${istClock(scans.last)}`;
}

/** A short version for the Telegram message. */
export function textReport(day: DayState, config: TraderConfig): string {
  const s = summarizeDay(day, config);
  const lines = [
    `📊 End of day ${day.date} (${day.mode.toUpperCase()})`,
    `Trades: ${s.trades.length} · Won ${s.wins} · Lost ${s.losses}`,
    `Gross ₹${s.gross} · Charges ~₹${s.charges} · Net ₹${s.net} (${s.returnPct}%)`,
  ];
  for (const t of s.trades)
    lines.push(
      `• ${t.symbol} ${t.quantity} · ₹${t.entryPrice}→₹${t.exitPrice} · ${t.exitReason} · ₹${t.pnl}`,
    );
  if (day.scans) {
    const signals = day.trades.length || day.events.some((e) => e.kind === "signal");
    lines.push(`Watched: ${scansText(day.scans)}${signals ? "" : "; no buy signal"}`);
  }
  if (day.halted) lines.push(`🛑 ${day.halted}`);
  return lines.join("\n");
}

type PdfDoc = {
  pipe(stream: NodeJS.WritableStream): unknown;
  font(name: string): PdfDoc;
  fontSize(size: number): PdfDoc;
  text(text: string, options?: Record<string, unknown>): PdfDoc;
  moveDown(lines?: number): PdfDoc;
  end(): void;
};

/** Render the Markdown report as a simple PDF with pdfkit, if it is installed. */
async function writePdf(markdown: string, file: string): Promise<boolean> {
  let PDFDocument: new (options?: Record<string, unknown>) => PdfDoc;
  try {
    const name = "pdfkit";
    PDFDocument = ((await import(name)) as { default: typeof PDFDocument }).default;
  } catch {
    return false;
  }
  const { createWriteStream } = await import("node:fs");
  const doc = new PDFDocument({ size: "A4", margin: 40 });
  const stream = createWriteStream(file);
  const done = new Promise<void>((resolve, reject) => {
    stream.on("finish", () => resolve());
    stream.on("error", reject);
  });
  doc.pipe(stream);
  // The standard PDF fonts have no ₹ glyph, so amounts read "Rs" in the PDF.
  for (const raw of markdown.split("\n")) {
    const line = raw
      .replace(/₹/g, "Rs ")
      .replace(/\*\*/g, "")
      .replace(/_/g, "")
      .replace(/—/g, "-")
      .replace(/[^\x20-\x7E]/g, "");
    if (raw.startsWith("# ")) doc.font("Helvetica-Bold").fontSize(18).text(line.slice(2)).moveDown(0.5);
    else if (raw.startsWith("## "))
      doc.moveDown(0.5).font("Helvetica-Bold").fontSize(13).text(line.slice(3)).moveDown(0.3);
    else if (raw.startsWith("### ")) doc.font("Helvetica-Bold").fontSize(11).text(line.slice(4));
    else if (raw.startsWith("|---") || raw === "| | |") continue;
    else if (raw.startsWith("|")) {
      const cells = line
        .split("|")
        .slice(1, -1)
        .map((c) => c.trim());
      doc.font("Courier").fontSize(8.5).text(cells.join("  |  "));
    } else if (raw === "---") doc.moveDown(0.5);
    else doc.font("Helvetica").fontSize(10).text(line);
  }
  doc.end();
  await done;
  return true;
}

/** Write the day's report files and return them with the Telegram text. */
export async function writeReport(
  store: StateStore,
  day: DayState,
  config: TraderConfig,
  commentary: string,
) {
  const markdown = markdownReport(day, config, commentary);
  const mdPath = store.reportPath(day.date, "md");
  writeFileSync(mdPath, markdown);
  const pdfPath = store.reportPath(day.date, "pdf");
  const result: { markdown: string; pdf?: string; text: string } = {
    markdown: mdPath,
    text: textReport(day, config),
  };
  if (await writePdf(markdown, pdfPath)) result.pdf = pdfPath;
  return result;
}
