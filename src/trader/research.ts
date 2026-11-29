// SPDX-License-Identifier: Apache-2.0
/**
 * The AI side: asks TradingAgents itself (`tradingagents -p "…"`, the headless mode) for a pre-market
 * view of the watchlist and an end-of-day commentary. The strategy and risk guard still make every
 * trading decision; research can only take a symbol off today's list or give it a small ranking boost.
 */

import { execFile } from "node:child_process";
import type { Research } from "./engine.js";

export type Runner = (command: string[], prompt: string, timeoutMs: number) => Promise<string>;

const run: Runner = (command, prompt, timeoutMs) =>
  new Promise((resolve, reject) => {
    const [bin, ...args] = command;
    if (!bin) return reject(new Error("ai.command is empty"));
    execFile(
      bin,
      [...args, "-p", prompt],
      { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error) reject(new Error(`${bin} failed: ${stderr.trim().split("\n").at(-1) || error.message}`));
        else resolve(stdout);
      },
    );
  });

/** The last JSON object in a reply (a ```json block, or a bare {...}). */
export function lastJson(text: string): Record<string, unknown> | undefined {
  const blocks = [...text.matchAll(/```(?:json)?\s*([\s\S]*?)```/g)].map((m) => m[1] as string);
  const candidates = blocks.length
    ? blocks.reverse()
    : [text.slice(text.lastIndexOf("{"), text.lastIndexOf("}") + 1)];
  for (const candidate of candidates) {
    try {
      const value = JSON.parse(candidate) as unknown;
      if (value && typeof value === "object" && !Array.isArray(value))
        return value as Record<string, unknown>;
    } catch {
      // Try the next one.
    }
  }
  return undefined;
}

export class TradingAgentsResearch implements Research {
  constructor(
    private readonly command: string[],
    private readonly timeoutMs: number,
    private readonly runner: Runner = run,
  ) {}

  async morning(watchlist: readonly string[], date: string) {
    const prompt = [
      `Pre-market check for intraday trading on NSE (India) on ${date}.`,
      `Stocks: ${watchlist.join(", ")} (NSE symbols; Yahoo symbols end in .NS).`,
      "For each, check recent news, results or corporate actions due today or tomorrow, and the last few sessions' price action.",
      "Say which to AVOID today (results/earnings today, major negative news, trading halts, extreme gaps or volatility)",
      "and which have a constructive setup to PREFER for long intraday trades.",
      "Reply with a short paragraph of reasons, then a JSON object in a ```json block exactly like",
      '{"avoid": ["SYMBOL"], "prefer": ["SYMBOL"], "notes": "one or two sentences"}',
      "using only the symbols listed above.",
    ].join(" ");
    const reply = await this.runner(this.command, prompt, this.timeoutMs);
    const json = lastJson(reply);
    if (!json) throw new Error("the research answer had no JSON verdict");
    const allowed = new Set(watchlist);
    const pick = (value: unknown) =>
      Array.isArray(value)
        ? [
            ...new Set(
              value.map((v) => String(v).toUpperCase().replace(/\.NS$/, "")).filter((v) => allowed.has(v)),
            ),
          ]
        : [];
    const avoid = pick(json.avoid);
    const prefer = pick(json.prefer).filter((s) => !avoid.includes(s));
    return { avoid, prefer, notes: typeof json.notes === "string" ? json.notes : "" };
  }

  async commentary(summary: string): Promise<string> {
    const prompt = [
      "Here is what an automated intraday trading bot did today on NSE.",
      "In under 200 words: what went well, what went badly, and one concrete adjustment to consider.",
      "Do not invent trades.",
      "",
      summary,
    ].join("\n");
    return (await this.runner(this.command, prompt, this.timeoutMs)).trim();
  }
}
