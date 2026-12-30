// Strategy research on free Yahoo candles. Prints statistics only (never the private strategy's rules).
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { backtest } from "../dist/trader/backtest.js";
import { addDays, istClock, istDate, istInstant } from "../dist/trader/clock.js";
import { loadConfig } from "../dist/trader/config.js";
import { chargesOf } from "../dist/trader/report.js";
import { availableStrategies } from "../dist/trader/strategies.js";
import { YahooData } from "../dist/trader/yahoo.js";

// Usage: run.mjs facts | daily | intraday <shard> <shards>
const [part = "facts", shard = "0", shards = "1"] = process.argv.slice(2);
const h = (t) => console.log(`\n=== ${t}`);
const pct = (x) => `${(100 * x).toFixed(1)}%`;
const config = loadConfig("deploy/paper-cloud.json");

if (part === "facts") {
// 1. What the paper bot has actually done ---------------------------------------------------------------
h("PAPER DAYS");
const daysDir = "paper-state/days";
if (existsSync(daysDir)) {
  for (const f of readdirSync(daysDir).sort()) {
    const d = JSON.parse(readFileSync(join(daysDir, f), "utf8"));
    console.log(`${d.date} trades=${d.trades.length} events=${d.events.length} reportSent=${d.reportSent} halted=${d.halted}`);
    for (const t of d.trades)
      console.log(`   ${t.symbol} ${t.status} qty=${t.quantity} in=${t.entryPrice ?? "-"} out=${t.exitPrice ?? "-"} ${t.exitReason ?? t.note ?? ""} pnl=${t.pnl ?? "-"} charges=${chargesOf(t, config.charges)}`);
    for (const e of d.events.slice(0, 12)) console.log(`   ${istClock(e.time)} [${e.kind}] ${e.text.split(" | Why")[0].slice(0, 160)}`);
  }
} else console.log("no saved state");

}
const UA = { headers: { "User-Agent": "Mozilla/5.0 (tradingagents-trader)" } };
const chart = async (sym, q) => {
  for (let i = 0; i < 3; i++) {
    const r = await fetch(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sym)}?${q}`, UA);
    if (r.ok) return (await r.json()).chart.result[0];
    await new Promise((s) => setTimeout(s, 1500));
  }
  throw new Error(`no data for ${sym}`);
};
// 2. How late is the free price feed? -----------------------------------------------------------------
if (part === "facts") h("FEED DELAY");
for (const s of part !== "facts" ? [] : ["RELIANCE.NS", "INFY.NS", "SBIN.NS"]) {
  const r = await chart(s, "interval=1m&range=1d");
  const now = Date.now();
  console.log(`${s} now=${istClock(now)} quote age=${Math.round(now / 1000 - r.meta.regularMarketTime)}s last 1m candle=${istClock((r.timestamp ?? [0]).at(-1) * 1000)}`);
}

if (part === "intraday") {
// 3. The intraday strategies installed, on the last ~50 days ------------------------------------------------
h("INTRADAY, 50 days, split in halves");
const data = new YahooData();
const to = istDate(Date.now());
const from = addDays(to, -50);
const mid = addDays(to, -25);
const cache = new Map();
const load = async (interval) => {
  if (cache.has(interval)) return cache.get(interval);
  const m = new Map();
  for (const s of config.watchlist) {
    try {
      m.set(s, await data.candles(s, "NSE", interval, istInstant(addDays(to, -58)), Date.now()));
    } catch (e) {
      console.log(`skip ${s}: ${e.message}`);
    }
  }
  cache.set(interval, m);
  return m;
};
const free = structuredClone(config);
free.paper.slippagePct = 0;
for (const k of Object.keys(free.charges)) free.charges[k] = 0;
const longOnly = (s) => ({ ...s, entry: (c) => { const v = s.entry(c); return v.side === "short" ? { action: "none", reasons: [] } : v; }, exit: s.exit.bind(s) });
const net = (r, a, b) => r.trades.filter((t) => istDate(t.entryTime) >= a && istDate(t.entryTime) < b);
console.log("strategy | side | trades | win% | PF | net% | net% 1st half | net% 2nd half | return% with zero costs");
for (const [at, [name, make]] of [...(await availableStrategies())].entries()) {
  if (at % Number(shards) !== Number(shard)) continue;
  const s = make(config.strategy);
  let candles;
  try { candles = await load(s.interval); } catch { continue; }
  for (const [label, st] of [["long+short", s], ["long only (what the bot can do)", longOnly(s)]]) {
    const r = backtest(config, candles, from, st);
    const z = backtest(free, candles, from, st);
    const half = (a, b) => (100 * net(r, a, b).reduce((x, t) => x + t.pnl - chargesOf(t, config.charges), 0) / config.capital).toFixed(2);
    console.log(`${name} | ${label} | ${r.stats.trades} | ${r.stats.winRate} | ${r.stats.profitFactor} | ${r.stats.returnPct} | ${half(from, mid)} | ${half(mid, "9999")} | ${z.stats.returnPct}`);
  }
}

}

if (part === "daily") {
// 4. Slow strategies on daily candles, chosen before looking at any result ---------------------------------
h("DAILY, delivery, after charges");
const U = "RELIANCE HDFCBANK ICICIBANK INFY TCS SBIN AXISBANK LT ITC BHARTIARTL HINDUNILVR KOTAKBANK MARUTI SUNPHARMA TITAN ASIANPAINT BAJFINANCE HCLTECH WIPRO ULTRACEMCO NTPC POWERGRID ONGC COALINDIA TATASTEEL JSWSTEEL HINDALCO GRASIM CIPLA DRREDDY TECHM HEROMOTOCO EICHERMOT BRITANNIA NESTLEIND BPCL INDUSINDBK VEDL GAIL YESBANK IDEA ZEEL PNB BHEL SAIL".split(" ");
const series = new Map();
const get = async (sym) => {
  const r = await chart(sym, "interval=1d&period1=1230768000&period2=" + Math.floor(Date.now() / 1000));
  const c = r.indicators.quote[0].close, a = r.indicators.adjclose?.[0]?.adjclose ?? c;
  return new Map(r.timestamp.map((t, i) => [istDate(t * 1000), a[i]]).filter(([, v]) => v > 0));
};
await Promise.all([0, 1, 2, 3, 4].map(async (k) => { for (const s of U.filter((_, i) => i % 5 === k)) { try { series.set(s, await get(`${s}.NS`)); } catch (e) { console.log(e.message); } } }));
const nifty = await get("^NSEI");
const dates = [...nifty.keys()].sort();
const P = new Map([...series].map(([s, m]) => { let l = null; return [s, dates.map((d) => (l = m.get(d) ?? l))]; }));
const I = dates.map((d) => nifty.get(d));
const syms = [...P.keys()];
console.log(`${syms.length} stocks, ${dates[0]} to ${dates.at(-1)}`);
const mean = (a) => a.reduce((x, y) => x + y, 0) / a.length;
const ma = (a, i, n) => mean(a.slice(i - n + 1, i + 1));
// One side: STT 0.1% + stamp/exchange ~0.01% + 0.05% slippage; DP fee per sale on a position of capital/n.
const simulate = (target, capital, n) => {
  let w = new Map(), eq = 1, traded = 0; const curve = [], rets = [];
  for (let i = 260; i < dates.length; i++) {
    // Weights decided on yesterday's close earn today's move.
    let r = 0; for (const [s, x] of w) { const p = P.get(s); if (p[i - 1] && p[i]) r += x * (p[i] / p[i - 1] - 1); }
    eq *= 1 + r;
    // Holdings drift with their prices; they are not topped up or trimmed for free.
    w = new Map([...w].map(([s, x]) => { const p = P.get(s); return [s, (x * (p[i] / p[i - 1])) / (1 + r)]; }));
    const want = target(i, w);
    let next = null;
    if (want) {
      const kept = [...w].filter(([s]) => want.has(s));
      const fresh = [...want.keys()].filter((s) => !w.has(s));
      const spare = Math.max(0, 1 - kept.reduce((a, [, x]) => a + x, 0));
      next = new Map([...kept, ...fresh.map((s) => [s, Math.min(1 / n, spare / fresh.length)])]);
    }
    let cost = 0;
    if (next) {
      for (const s of new Set([...w.keys(), ...next.keys()])) {
        const d = (next.get(s) ?? 0) - (w.get(s) ?? 0);
        if (d === 0) continue;
        cost += Math.abs(d) * 0.0016; traded += Math.abs(d);
        if (d < 0) cost += 15.93 / capital;
      }
      w = next; eq *= 1 - cost;
    }
    rets.push((1 + r) * (1 - cost) - 1); curve.push([dates[i], eq]);
  }
  const part = (a, b) => {
    const k = curve.map(([d], j) => (d >= a && d < b ? j : -1)).filter((j) => j >= 0);
    const x = k.map((j) => rets[j]); let e = 1, pk = 1, dd = 0;
    for (const v of x) { e *= 1 + v; pk = Math.max(pk, e); dd = Math.max(dd, 1 - e / pk); }
    const m = mean(x), sd = Math.sqrt(mean(x.map((v) => (v - m) ** 2)));
    return `${pct(e ** (252 / x.length) - 1)}/yr maxDD ${pct(dd)} Sharpe ${((m / sd) * Math.sqrt(252)).toFixed(2)}`;
  };
  return `2010-2019: ${part("2010", "2020")} || 2020-2026: ${part("2020", "2030")} || turnover ${(traded / (rets.length / 252)).toFixed(1)}x/yr`;
};
const monthEnd = (i) => i + 1 < dates.length && dates[i].slice(0, 7) !== dates[i + 1].slice(0, 7);
const eqw = (list, n = list.length) => new Map(list.map((s) => [s, 1 / n]));
const momentum = (n, filter) => (i) => {
  if (!monthEnd(i)) return null;
  if (filter && I[i] < ma(I, i, 200)) return new Map();
  return eqw(syms.filter((s) => P.get(s)[i - 252]).map((s) => [s, P.get(s)[i - 21] / P.get(s)[i - 252]]).sort((a, b) => b[1] - a[1]).slice(0, n).map((x) => x[0]), n);
};
const slots = (n, enter, exit, rank) => (i, w) => {
  const keep = [...w.keys()].filter((s) => !exit(P.get(s), i));
  const add = keep.length < n ? syms.filter((s) => !w.has(s) && P.get(s)[i - 210] && enter(P.get(s), i)).sort((a, b) => rank(P.get(a), i) - rank(P.get(b), i)).slice(0, n - keep.length) : [];
  if (!add.length && keep.length === w.size) return null;
  return eqw([...keep, ...add], n);
};
const rsi2 = (p, i) => { let g = 0, l = 0; for (const j of [i - 1, i]) { const d = p[j] - p[j - 1]; d > 0 ? (g += d) : (l -= d); } return l === 0 ? 100 : 100 - 100 / (1 + g / l); };
const tests = {
  "buy all stocks in 2010 and never touch them (benchmark)": [(i) => i === 260 ? eqw(syms.filter((s) => P.get(s)[i])) : null, 45],
  "monthly momentum, top 5": [momentum(5, false), 5],
  "monthly momentum, top 5, cash when Nifty < 200-day": [momentum(5, true), 5],
  "dip buying RSI(2)<10 above 200-day": [slots(5, (p, i) => p[i] > ma(p, i, 200) && rsi2(p, i) < 10, (p, i) => p[i] > ma(p, i, 5), rsi2), 5],
  "breakout 55-day high, exit 20-day low": [slots(5, (p, i) => p[i] >= Math.max(...p.slice(i - 55, i)), (p, i) => p[i] <= Math.min(...p.slice(i - 20, i)), (p, i) => -p[i] / p[i - 126]), 5],
};
for (const cap of [20000, 100000]) for (const [name, [f, n]] of Object.entries(tests)) console.log(`Rs ${cap} | ${name} | ${simulate(f, cap, n)}`);
const idx = (a, b) => { const k = dates.map((d, i) => (d >= a && d < b ? i : -1)).filter((i) => i >= 0); return pct((I[k.at(-1)] / I[k[0]]) ** (252 / k.length) - 1); };
console.log(`Nifty 50 price only: 2010-2019 ${idx("2010", "2020")}/yr, 2020-2026 ${idx("2020", "2030")}/yr`);
}
