// SPDX-License-Identifier: Apache-2.0
/**
 * Phone control through a Telegram bot (Bot API over HTTPS long polling, no packages). Only the chat
 * whose id is configured can command the trader; anyone else is ignored. Before the chat id is set, the
 * bot replies with the sender's chat id so it can be copied into TELEGRAM_CHAT_ID.
 */

import { readFileSync } from "node:fs";
import { basename } from "node:path";
import type { Notifier, TraderEngine } from "./engine.js";
import type { TradeRecord } from "./state.js";

type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

type Update = {
  update_id: number;
  message?: { chat: { id: number }; text?: string; from?: { first_name?: string } };
  callback_query?: { id: string; data?: string; message?: { chat: { id: number } } };
};

const HELP = [
  "Commands:",
  "/status – mode, capital, P&L, open trades",
  "/trades – today's trades",
  "/pause – stop new entries (open trades still managed)",
  "/resume – allow new entries",
  "/stop – KILL SWITCH: square off everything, no more trades today",
  "/capital 25000 – set the capital the bot may use",
  "/watchlist – show; /watchlist INFY,TCS,SBIN – replace",
  "/add SYMBOL · /remove SYMBOL",
  "/funds · /holdings – your Zerodha account",
  "/report – send today's report now",
  "/login – today's Kite login link; /token <redirect URL> – finish it",
].join("\n");

export class TelegramBot implements Notifier {
  private offset = 0;
  private running = false;
  private readonly fetcher: Fetch;

  constructor(
    private readonly token: string,
    private readonly chatId: string,
    fetcher?: Fetch,
  ) {
    this.fetcher = fetcher ?? ((input, init) => fetch(input, init));
  }

  private async api(method: string, body: Record<string, unknown> | FormData): Promise<unknown> {
    const init: RequestInit =
      body instanceof FormData
        ? { method: "POST", body }
        : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) };
    const response = await this.fetcher(`https://api.telegram.org/bot${this.token}/${method}`, init);
    const data = (await response.json()) as { ok: boolean; result?: unknown; description?: string };
    if (!data.ok) throw new Error(`Telegram ${method}: ${data.description ?? response.status}`);
    return data.result;
  }

  async send(text: string, chat: string = this.chatId): Promise<void> {
    if (!chat) return;
    for (let i = 0; i < text.length; i += 4000) {
      await this.api("sendMessage", {
        chat_id: chat,
        text: text.slice(i, i + 4000),
        disable_web_page_preview: true,
      });
    }
  }

  async askApproval(trade: TradeRecord, text: string): Promise<void> {
    await this.api("sendMessage", {
      chat_id: this.chatId,
      text,
      reply_markup: {
        inline_keyboard: [
          [
            { text: "✅ Approve", callback_data: `approve:${trade.id}` },
            { text: "❌ Skip", callback_data: `reject:${trade.id}` },
          ],
        ],
      },
    });
  }

  async sendFile(path: string, caption: string): Promise<void> {
    const form = new FormData();
    form.append("chat_id", this.chatId);
    form.append("caption", caption);
    form.append("document", new Blob([readFileSync(path)]), basename(path));
    await this.api("sendDocument", form);
  }

  /** Answer commands until `stop()`. */
  async listen(engine: TraderEngine): Promise<void> {
    this.running = true;
    while (this.running) {
      let updates: Update[] = [];
      try {
        updates = (await this.api("getUpdates", {
          offset: this.offset,
          timeout: 25,
          allowed_updates: ["message", "callback_query"],
        })) as Update[];
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 5000));
        continue;
      }
      for (const update of updates) {
        this.offset = update.update_id + 1;
        try {
          await this.handle(update, engine);
        } catch (error) {
          await this.send(`⚠️ ${(error as Error).message}`).catch(() => {});
        }
      }
    }
  }

  stop(): void {
    this.running = false;
  }

  private async handle(update: Update, engine: TraderEngine): Promise<void> {
    if (update.callback_query) {
      const query = update.callback_query;
      const from = String(query.message?.chat.id ?? "");
      if (from !== this.chatId) return;
      const [action, id] = (query.data ?? "").split(":", 2);
      let reply = "";
      if (action === "approve" && id) reply = await engine.approve(id);
      else if (action === "reject" && id) reply = engine.reject(id);
      else if (action === "stop" && id === "confirm") reply = await engine.stop();
      else if (action === "stop") reply = "Kept running.";
      await this.api("answerCallbackQuery", { callback_query_id: query.id, text: reply.slice(0, 190) });
      if (reply) await this.send(reply);
      return;
    }
    const message = update.message;
    if (!message?.text) return;
    const from = String(message.chat.id);
    if (!this.chatId) {
      await this.send(`Your chat id is ${from}. Set TELEGRAM_CHAT_ID=${from} and restart the trader.`, from);
      return;
    }
    if (from !== this.chatId) return;
    await this.send(await runCommand(message.text, engine, this));
  }

  async confirmStop(): Promise<void> {
    await this.api("sendMessage", {
      chat_id: this.chatId,
      text: "🛑 Square off every bot position and stop trading for today?",
      reply_markup: {
        inline_keyboard: [
          [
            { text: "Yes, stop now", callback_data: "stop:confirm" },
            { text: "No", callback_data: "stop:cancel" },
          ],
        ],
      },
    });
  }
}

/** A command's reply. Exported so it can be tested without Telegram. */
export async function runCommand(
  text: string,
  engine: TraderEngine,
  bot?: { confirmStop(): Promise<void> },
): Promise<string> {
  const [rawCommand = "", ...rest] = text.trim().split(/\s+/);
  const command = rawCommand.toLowerCase().replace(/@.*$/, "");
  const arg = rest.join(" ");
  switch (command) {
    case "/start":
    case "/help":
      return `TradingAgents Kite trader (${engine.config.mode.toUpperCase()} mode)\n\n${HELP}`;
    case "/status":
    case "/positions":
    case "/pnl":
      return engine.status();
    case "/trades": {
      const trades = engine.state.trades;
      if (!trades.length) return "No trades today.";
      return trades
        .map(
          (t) =>
            `${t.symbol} ×${t.quantity} – ${t.status}${t.entryPrice ? ` · in ₹${t.entryPrice}` : ""}${t.exitPrice ? ` · out ₹${t.exitPrice} (${t.exitReason})` : ""}${t.pnl !== undefined ? ` · P&L ₹${t.pnl}` : ""}${t.note ? ` · ${t.note}` : ""}`,
        )
        .join("\n");
    }
    case "/pause":
      return engine.pause();
    case "/resume":
      return engine.resume();
    case "/stop":
      if (bot) {
        await bot.confirmStop();
        return "Confirm with the button above.";
      }
      return engine.stop();
    case "/capital":
      return arg
        ? engine.setCapital(Number(arg.replace(/[₹,\s]/g, "")))
        : `Capital: ₹${engine.controls.capital ?? engine.config.capital}`;
    case "/watchlist":
      return arg
        ? engine.setWatchlist(arg.split(/[\s,]+/))
        : `👀 Watchlist: ${engine.watchlist().join(", ")}`;
    case "/add":
      return engine.setWatchlist([...engine.watchlist(), ...arg.split(/[\s,]+/)]);
    case "/remove": {
      const drop = new Set(arg.toUpperCase().split(/[\s,]+/));
      return engine.setWatchlist(engine.watchlist().filter((s) => !drop.has(s)));
    }
    case "/report":
      await engine.sendReport(false);
      return "Report sent.";
    case "/login":
      return engine.loginHelp();
    case "/token":
      if (!arg) return "Send /token followed by the URL Kite redirected you to.";
      return engine.login(arg);
    case "/funds":
      return engine.account("funds");
    case "/holdings":
      return engine.account("holdings");
    default:
      return `Unknown command.\n\n${HELP}`;
  }
}

/** Messages printed to the console, for running without Telegram. */
export class ConsoleNotifier implements Notifier {
  async send(text: string): Promise<void> {
    console.log(`\n${text}`);
  }
  async askApproval(trade: TradeRecord, text: string): Promise<void> {
    console.log(`\n${text}\n(approve from Telegram: approve:${trade.id})`);
  }
  async sendFile(path: string, caption: string): Promise<void> {
    console.log(`\n${caption}: ${path}`);
  }
}
