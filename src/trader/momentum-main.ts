#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
/**
 * Runs the paper race: three momentum-style accounts, each with its own ₹20,000 (see momentum.ts). Simulated money only.
 *
 *   node dist/trader/momentum-main.js run <dir>        bring the accounts in <dir> up to date
 *   node dist/trader/momentum-main.js replay <date>    trade from <date> to today and print the result
 *
 * Safe to run many times a day: a day that is already done is not repeated.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { addDays, istDate, istWeekday } from "./clock.js";
import { DEFAULTS } from "./config.js";
import { type Account, accountReport, advance, type Market, newAccount, type Options } from "./momentum.js";
import { FreeMarket } from "./momentum-data.js";
import { TelegramBot } from "./telegram.js";

const CAPITAL = 20_000;
const OPTIONS: Options = { slots: 10, slippage: 0.001, rates: DEFAULTS.deliveryCharges };
/** NSE's weekday trading holidays for 2027 (circular CMTR78111). Add each new year's list in December. */
const HOLIDAYS = [
  "2027-01-26",
  "2027-03-10",
  "2027-03-22",
  "2027-03-26",
  "2027-04-14",
  "2027-04-15",
  "2027-04-19",
  "2027-05-17",
  "2027-06-16",
  "2027-10-29",
];

type Racer = { dir: string; name: string; options: Options; ranking?: "model" | "momentum" };
/** Smaller stocks trade at wider spreads, so the whole-market accounts pay more slippage. */
const WIDE: Options = { ...OPTIONS, slippage: 0.003, keepWithin: 30 };
const RACERS: Racer[] = [
  { dir: "", name: "Momentum, 200 most traded", options: OPTIONS },
  { dir: "model", name: "Learning model, whole market", options: WIDE, ranking: "model" },
  { dir: "market", name: "Momentum, whole market", options: WIDE, ranking: "momentum" },
];

/** Bring every account up to date. Prints `rank=<date>` lines for rankings that rank.py still has to make. */
async function update(root: string): Promise<void> {
  const rankings = join(root, "rankings");
  mkdirSync(rankings, { recursive: true });
  const data = await FreeMarket.open(addDays(istDate(Date.now()), -500), HOLIDAYS);
  const last = data.calendar.at(-1) as string;
  const weekEnds = istWeekday(Date.parse(data.next(last))) <= istWeekday(Date.parse(last));
  const messages: string[] = [];
  const race: { racer: Racer; account: Account }[] = [];
  const wanted = new Set<string>();
  let advanced = false;
  for (const racer of RACERS) {
    const dir = join(root, racer.dir);
    const file = join(dir, "account.json");
    mkdirSync(dir, { recursive: true });
    const isNew = !existsSync(file);
    const account = isNew ? newAccount(CAPITAL, last) : (JSON.parse(readFileSync(file, "utf8")) as Account);
    if (isNew && racer.ranking) account.startNow = true;
    const saved = structuredClone(account);
    const { ranking } = racer;
    const market: Market = ranking
      ? {
          calendar: data.calendar,
          next: (d) => data.next(d),
          prices: (s) => data.prices(s),
          universe: (d) => data.universe(d),
          ranking: async (date) => {
            const path = join(rankings, `${date}.json`);
            if (existsSync(path)) return JSON.parse(readFileSync(path, "utf8"))[ranking] as string[];
            wanted.add(date);
            return null;
          },
        }
      : data;
    try {
      const events = await advance(account, market, racer.options);
      if (isNew) messages.push(`${racer.name}\nOpened with ₹${CAPITAL} of paper money.`);
      if (account.lastDate > saved.lastDate) advanced = true;
      for (const e of events) messages.push(`${racer.name}, ${e.date}\n${e.text}`);
      // Saved before anything is sent, so a failed message can never make a trade happen twice.
      writeFileSync(file, `${JSON.stringify(account, null, 2)}\n`);
      race.push({ racer, account });
    } catch (error) {
      // One account's trouble must not stop the others; the failed run is flagged at the end.
      console.error(`${racer.name}: ${(error as Error).message}`);
      process.exitCode = 1;
      race.push({ racer, account: saved });
    }
  }
  const table = race.map(({ racer, account }) => standing(racer.name, account));
  for (const { racer, account } of race) {
    const intro = racer.dir
      ? ""
      : `# The paper race\n\n${table.map((l) => `- ${l}`).join("\n")}\n\nDetails: [learning model](model/README.md), [momentum, whole market](market/README.md).\n\n`;
    writeFileSync(join(root, racer.dir, "README.md"), intro + accountReport(account, racer.name));
  }
  if (messages.length || (weekEnds && advanced)) messages.push(`The race so far\n${table.join("\n")}`);
  const text = messages.length ? `📈 PAPER ACCOUNTS (simulated money)\n\n${messages.join("\n\n")}` : "";
  console.log(text || `Nothing new; up to date as of ${last}.`);
  for (const date of wanted) console.log(`rank=${date}`);
  const { TELEGRAM_BOT_TOKEN: token, TELEGRAM_CHAT_ID: chat } = process.env;
  if (text && token && chat) await new TelegramBot(token, chat).send(text);
}

function standing(name: string, account: Account): string {
  const h = account.history.at(-1);
  if (!h) return `${name}: not invested yet`;
  const gain = (v: number) =>
    `${v >= account.startCash ? "+" : ""}${((v / account.startCash - 1) * 100).toFixed(1)}%`;
  return `${name}: ₹${Math.round(h.value)} (${gain(h.value)}; Nifty ETF ${gain(h.benchmark)}) since ${account.benchmark?.since}`;
}

async function replay(from: string): Promise<void> {
  const market = await FreeMarket.open(addDays(from, -500), HOLIDAYS);
  const start = market.calendar.filter((d) => d < from).at(-1);
  if (!start) throw new Error(`no trading days before ${from}`);
  const account = newAccount(CAPITAL, start);
  await advance(account, market, OPTIONS);
  const history = account.history;
  const first = history[0];
  const end = history.at(-1);
  if (!first || !end) throw new Error("the replay never traded");
  const years = (Date.parse(end.date) - Date.parse(first.date)) / (365.25 * 86_400_000);
  const line = (name: string, values: number[]) => {
    let peak = CAPITAL;
    let fall = 0;
    for (const v of values) {
      peak = Math.max(peak, v);
      fall = Math.max(fall, 1 - v / peak);
    }
    const yearly = ((values.at(-1) as number) / CAPITAL) ** (1 / years) - 1;
    console.log(
      `${name}: ₹${values.at(-1)}, ${(yearly * 100).toFixed(1)}% a year, worst fall ${(fall * 100).toFixed(1)}%`,
    );
  };
  console.log(`Replay ${first.date} to ${end.date}, ${account.trades.length} trades`);
  line(
    "Momentum",
    history.map((h) => h.value),
  );
  line(
    "Nifty ETF",
    history.map((h) => h.benchmark),
  );
  const ends = new Map(history.map((h) => [h.date.slice(0, 4), h]));
  let previous = { value: CAPITAL, benchmark: CAPITAL };
  for (const [year, h] of ends) {
    const change = (now: number, then: number) => `${((now / then - 1) * 100).toFixed(0)}%`;
    console.log(
      `${year}: ${change(h.value, previous.value)} vs Nifty ${change(h.benchmark, previous.benchmark)}`,
    );
    previous = h;
  }
  const sales = account.trades.filter((t) => t.pnl !== undefined);
  sales.sort((a, b) => (b.pnl as number) - (a.pnl as number));
  for (const t of sales.slice(0, 6)) console.log(`best: ${t.date} ${t.symbol} ×${t.quantity} ₹${t.pnl}`);
  const charges = account.trades.reduce((sum, t) => sum + t.charges, 0);
  console.log(
    `Charges ₹${charges.toFixed(0)}; cash now ₹${account.cash}; holdings ${account.holdings.length}`,
  );
}

const [command = "", argument = ""] = process.argv.slice(2);
if (command === "run" && argument) await update(argument);
else if (command === "replay" && argument) await replay(argument);
else {
  console.error("usage: momentum-main.js run <dir> | replay <YYYY-MM-DD>");
  process.exit(2);
}
