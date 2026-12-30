#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
/**
 * Runs the momentum paper account (see momentum.ts). Simulated money only.
 *
 *   node dist/trader/momentum-main.js run <dir>        bring the account in <dir> up to date
 *   node dist/trader/momentum-main.js replay <date>    trade from <date> to today and print the result
 *
 * Safe to run many times a day: a day that is already done is not repeated.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { addDays, istDate, istWeekday } from "./clock.js";
import { DEFAULTS } from "./config.js";
import { type Account, accountReport, advance, newAccount, type Options, summary } from "./momentum.js";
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

async function update(dir: string): Promise<void> {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "account.json");
  const market = await FreeMarket.open(addDays(istDate(Date.now()), -500), HOLIDAYS);
  const last = market.calendar.at(-1) as string;
  const isNew = !existsSync(file);
  const account = isNew ? newAccount(CAPITAL, last) : (JSON.parse(readFileSync(file, "utf8")) as Account);
  const from = account.lastDate;
  const events = await advance(account, market, OPTIONS);
  // Save before sending, so a failed message can never make a trade happen twice.
  writeFileSync(file, `${JSON.stringify(account, null, 2)}\n`);
  writeFileSync(join(dir, "README.md"), accountReport(account));

  const parts = events.map((e) => `${e.date}\n${e.text}`);
  const weekEnds = istWeekday(Date.parse(market.next(last))) <= istWeekday(Date.parse(last));
  if (isNew) parts.unshift(`Paper account opened with ₹${CAPITAL}. Simulated money only.`);
  else if (parts.length || (weekEnds && account.lastDate > from)) parts.push(summary(account));
  const text = parts.length ? `📈 Momentum (PAPER)\n\n${parts.join("\n\n")}` : "";
  console.log(text || `Nothing new; up to date as of ${account.lastDate}.`);
  const { TELEGRAM_BOT_TOKEN: token, TELEGRAM_CHAT_ID: chat } = process.env;
  if (text && token && chat) await new TelegramBot(token, chat).send(text);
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
