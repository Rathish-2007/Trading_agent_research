// Slow strategies (monthly decisions, delivery) on free data. Prints statistics only.
// Rules fixed in advance: every candidate below is listed before any result is seen, the pick in each
// family is the best Sharpe ratio on TRAIN, and TEST is only used to judge that pick.
import { execFile } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
const TRAIN = ["2011-01-01", "2019-01-01"];
const TEST = ["2019-01-01", "2030-01-01"];
const UA = { "User-Agent": "Mozilla/5.0 (tradingagents-trader)" };
const dir = mkdtempSync(join(tmpdir(), "slow-"));
const day = (ms) => new Date(ms + 19_800_000).toISOString().slice(0, 10);
const pct = (x) => `${(100 * x).toFixed(1)}%`;
const mean = (a) => a.reduce((x, y) => x + y, 0) / a.length;
const sd = (a) => { const m = mean(a); return Math.sqrt(mean(a.map((v) => (v - m) ** 2))); };
const pool = async (items, n, f) => { const q = [...items]; await Promise.all(Array.from({ length: n }, async () => { while (q.length) await f(q.shift()); })); };
const get = async (url) => {
  for (let i = 0; i < 3; i++) {
    try {
      const r = await fetch(url, { headers: UA, signal: AbortSignal.timeout(15_000) });
      if (r.ok) return r;
      if (r.status === 404) return null;
    } catch {}
    await new Promise((s) => setTimeout(s, 700 * (i + 1)));
  }
  return null;
};

// Adjusted daily closes from Yahoo.
const yahoo = async (sym) => {
  const r = await get(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sym)}?interval=1d&period1=1230768000&period2=${Math.floor(Date.now() / 1000)}`);
  if (!r) return null;
  const x = (await r.json()).chart.result?.[0];
  if (!x?.timestamp) return null;
  const a = x.indicators.adjclose?.[0]?.adjclose ?? x.indicators.quote[0].close;
  return new Map(x.timestamp.map((t, i) => [day(t * 1000), a[i]]).filter(([, v]) => v > 0));
};
const nifty = await yahoo("^NSEI");
const dates = [...nifty.keys()].sort();
const I = dates.map((d) => nifty.get(d));
const monthEnds = dates.map((_, i) => i).filter((i) => i + 1 < dates.length && dates[i].slice(0, 7) !== dates[i + 1].slice(0, 7));
const isMonthEnd = new Set(monthEnds);

// The most traded stocks at each month end, from NSE's daily file for that date (includes stocks since delisted).
const MON = "JAN FEB MAR APR MAY JUN JUL AUG SEP OCT NOV DEC".split(" ");
const price = new Map(); // month-end index -> Map(symbol -> actual share price that day)
const value = new Map(); // month-end index -> Map(symbol -> traded value)
await pool(monthEnds, 6, async (i) => {
  for (const d of [dates[i], dates[i - 1]]) {
    const [y, m, dd] = d.split("-");
    const old = `${y}${m}` < "202407";
    const url = old
      ? `https://nsearchives.nseindia.com/content/historical/EQUITIES/${y}/${MON[m - 1]}/cm${dd}${MON[m - 1]}${y}bhav.csv.zip`
      : `https://nsearchives.nseindia.com/content/cm/BhavCopy_NSE_CM_0_0_0_${y}${m}${dd}_F_0000.csv.zip`;
    const r = await get(url);
    if (!r) continue;
    const file = join(dir, `${d}.zip`);
    writeFileSync(file, Buffer.from(await r.arrayBuffer()));
    try {
      const { stdout } = await run("unzip", ["-p", file], { maxBuffer: 64e6 });
      const [head, ...rows] = stdout.trim().split("\n").map((l) => l.split(",").map((c) => c.trim()));
      const at = (n) => head.indexOf(n);
      const [s, series, v, close] = old ? [at("SYMBOL"), at("SERIES"), at("TOTTRDVAL"), at("CLOSE")] : [at("TckrSymb"), at("SctySrs"), at("TtlTrfVal"), at("ClsPric")];
      price.set(i, new Map(rows.filter((c) => c[series] === "EQ").map((c) => [c[s], Number(c[close])])));
      value.set(i, new Map(rows.filter((c) => c[series] === "EQ").map((c) => [c[s], Number(c[v])])));
      return;
    } catch {}
  }
});
console.log(`NSE daily files: ${value.size} of ${monthEnds.length} month ends; ${dates[0]} to ${dates.at(-1)}`);
if (value.size < monthEnds.length * 0.9) { console.log("too few files; stopping"); process.exit(1); }

// Old symbol -> today's symbol.
const renamed = new Map();
const sc = await get("https://nsearchives.nseindia.com/content/equities/symbolchange.csv");
if (sc) for (const l of (await sc.text()).split("\n")) { const c = l.split(",").map((x) => x.trim()); if (c.length >= 4) renamed.set(c.at(-3), c.at(-2)); }
const current = (s) => { for (let k = 0; k < 5 && renamed.has(s); k++) s = renamed.get(s); return s; };
console.log(`renames known: ${renamed.size}`);

// Universe at month end i: the 200 stocks with the highest median traded value over the last 3 month ends.
const N = 200;
const universe = new Map();
monthEnds.forEach((i, k) => {
  const files = monthEnds.slice(Math.max(0, k - 2), k + 1).map((j) => value.get(j)).filter(Boolean);
  if (!files.length) return;
  const score = [...files.at(-1).keys()].filter((s) => !/BEES|ETF|LIQUID|GOLD(?!IAM)/.test(s)).map((s) => { const v = files.map((f) => f.get(s) ?? 0).sort((a, b) => a - b); return [s, v[Math.floor(v.length / 2)]]; });
  universe.set(i, score.sort((a, b) => b[1] - a[1]).slice(0, N).map(([s]) => current(s)));
});
const all = new Set([...universe.values()].flat());
const P = new Map();
let odd = 0;
const align = (m, lo, hi) => {
  // Fill gaps up to 10 days; one-day moves outside [lo, hi] are data errors (unadjusted splits): rebase over them.
  let last = null, seen = -99, factor = 1, prev = null;
  return dates.map((d, i) => {
    const v = m.get(d);
    if (v) { if (prev && (v / prev < lo || v / prev > hi)) { factor *= prev / v; odd++; } prev = v; last = v * factor; seen = i; }
    return i - seen <= 10 ? last : null;
  });
};
await pool(all, 10, async (s) => { const m = await yahoo(`${s}.NS`); if (m && m.size > 100) P.set(s, align(m, 0.3, 1.7)); });
const cover = (a, b) => { const x = monthEnds.filter((i) => dates[i] >= a && dates[i] < b && universe.has(i)).map((i) => universe.get(i).filter((s) => P.get(s)?.[i]).length / N); return pct(mean(x)); };
console.log(`${all.size} stocks were ever in the top ${N}; prices found for ${P.size}; coverage train ${cover(...TRAIN)}, test ${cover(...TEST)}; odd jumps removed ${odd}`);
const E = {};
for (const s of ["NIFTYBEES", "JUNIORBEES", "GOLDBEES"]) { E[s] = align(await yahoo(`${s}.NS`), 0.75, 1.3); P.set(s, E[s]); }

// Each side: STT 0.1% + stamp and exchange ~0.01% + slippage; plus Rs 15.93 per sell. Cash earns nothing.
const simulate = (target, capital, slip) => {
  let w = new Map(); const rets = new Map(); let turnover = 0, n = 0;
  const start = dates.findIndex((d) => d >= TRAIN[0]);
  for (let i = start - 1; i < dates.length; i++) {
    let r = 0; const moved = new Map();
    for (const [s, x] of w) { const p = P.get(s); const g = p[i] && p[i - 1] ? p[i] / p[i - 1] : 1; r += x * (g - 1); moved.set(s, x * g); }
    w = new Map([...moved].map(([s, x]) => [s, x / (1 + r)]));
    let cost = 0;
    const want = i === start - 1 || isMonthEnd.has(i) ? target(i, w) : null;
    if (want) {
      const next = new Map(); const kept = [...w].filter(([s]) => want.has(s));
      const spare = Math.max(0, 1 - kept.reduce((a, [, x]) => a + x, 0)); const fresh = [...want.keys()].filter((s) => !w.has(s));
      for (const [s, x] of kept) next.set(s, x);
      const ask = fresh.reduce((a, s) => a + want.get(s), 0);
      for (const s of fresh) next.set(s, want.get(s) * Math.min(1, spare / ask));
      for (const s of new Set([...w.keys(), ...next.keys()])) { const d = (next.get(s) ?? 0) - (w.get(s) ?? 0); if (d) { cost += Math.abs(d) * (0.0011 + slip); turnover += Math.abs(d); if (d < 0) cost += 15.93 / capital; } }
      w = next;
    }
    rets.set(i, (1 + r) * (1 - cost) - 1); n++;
  }
  return { rets, turnover: turnover / (n / 250) };
};
const stats = (rets, [a, b]) => {
  const x = [...rets].filter(([i]) => dates[i] >= a && dates[i] < b).map(([, v]) => v);
  let e = 1, pk = 1, dd = 0; for (const v of x) { e *= 1 + v; pk = Math.max(pk, e); dd = Math.max(dd, 1 - e / pk); }
  return { cagr: e ** (250 / x.length) - 1, dd, sharpe: (mean(x) / sd(x)) * Math.sqrt(250) };
};
const show = (s) => `${pct(s.cagr).padStart(6)} dd ${pct(s.dd).padStart(5)} sh ${s.sharpe.toFixed(2)}`;

// Candidates -------------------------------------------------------------------------------------------------
const ma = (a, i, n) => mean(a.slice(i - n + 1, i + 1));
const up = (i) => I[i] > ma(I, i, 200);
const vol = (p, i, n = 250) => { const r = []; for (let j = i - n + 1; j <= i; j++) if (p[j] && p[j - 1]) r.push(p[j] / p[j - 1] - 1); return sd(r); };
const mom = (p, i, n) => p[i - 21] / p[i - n] - 1;
// Actual share prices under today's symbols, to check that one share fits a small position.
const paid = new Map([...price].map(([i, m]) => [i, new Map([...m].map(([s, v]) => [current(s), v]))]));
const stock = ({ top, score, filter = false, every = 1, offset = 0, maxPrice = 0 }) => (i, w) => {
  if (filter && !up(i)) return new Map();
  const k = monthEnds.indexOf(i);
  if (every > 1 && w.size && k % every !== offset) return null;
  const ok = (universe.get(i) ?? universe.get(monthEnds.findLast((m) => m < i)) ?? []).filter((s) => { const p = P.get(s); return p?.[i] && p[i - 252] && p[i - 126] && p[i - 21] && (!maxPrice || (paid.get(i)?.get(s) ?? Infinity) <= maxPrice); });
  const ranked = [...new Set(ok)].map((s) => [s, score(P.get(s), i)]).sort((a, b) => b[1] - a[1]).map(([s]) => s);
  // Keep a holding while it stays in the top 2x, to cut needless trading.
  const keep = [...w.keys()].filter((s) => ranked.indexOf(s) >= 0 && ranked.indexOf(s) < top * 2).slice(0, top);
  const add = ranked.filter((s) => !keep.includes(s)).slice(0, top - keep.length);
  return new Map([...keep, ...add].map((s) => [s, 1 / top]));
};
const ra = (n) => (p, i) => mom(p, i, n) / vol(p, i);
const near = (p, i) => p[i] / Math.max(...p.slice(i - 251, i + 1).filter(Boolean));
const etfs = Object.keys(E);
const best = (n, score) => (i) => new Map(etfs.map((s) => [s, score(E[s], i)]).sort((a, b) => b[1] - a[1]).slice(0, n).map(([s]) => [s, 1 / n]));
const back = (n) => (p, i) => p[i] / p[i - n] - 1;
const families = {
  STOCKS: {
    "momentum 12m, top 10": stock({ top: 10, score: (p, i) => mom(p, i, 252) }),
    "momentum 12m, top 10, market filter": stock({ top: 10, score: (p, i) => mom(p, i, 252), filter: true }),
    "momentum 6m, top 10, market filter": stock({ top: 10, score: (p, i) => mom(p, i, 126), filter: true }),
    "steady momentum 12m, top 10": stock({ top: 10, score: ra(252) }),
    "steady momentum 12m, top 10, market filter": stock({ top: 10, score: ra(252), filter: true }),
    "steady momentum 12m, top 20": stock({ top: 20, score: ra(252) }),
    "steady momentum 12m, top 10, quarterly": stock({ top: 10, score: ra(252), every: 3 }),
    "near 52-week high, top 10, market filter": stock({ top: 10, score: near, filter: true }),
    "lowest volatility, top 10, quarterly": stock({ top: 10, score: (p, i) => -vol(p, i), every: 3 }),
  },
  ETFS: {
    "best 1 of Nifty/Next 50/Gold, 6m": best(1, back(126)),
    "best 1 of Nifty/Next 50/Gold, 12m": best(1, back(252)),
    "best 2 of 3, average of 3/6/12m": best(2, (p, i) => back(63)(p, i) + back(126)(p, i) + back(252)(p, i)),
    "Nifty above 200-day, else Gold": (i) => new Map([[up(i) ? "NIFTYBEES" : "GOLDBEES", 1]]),
    "one third each, untouched": (i, w) => (w.size ? null : new Map(etfs.map((s) => [s, 1 / 3]))),
  },
};
const hold = simulate((_i, w) => (w.size ? null : new Map([["NIFTYBEES", 1]])), 20000, 0.0005);
const monthly = (rets, [a, b]) => { const m = new Map(); for (const [i, v] of rets) if (dates[i] >= a && dates[i] < b) m.set(dates[i].slice(0, 7), (m.get(dates[i].slice(0, 7)) ?? 1) * (1 + v)); return m; };
const yearly = (rets) => { const m = new Map(); for (const [i, v] of rets) m.set(dates[i].slice(0, 4), (m.get(dates[i].slice(0, 4)) ?? 1) * (1 + v)); return m; };
for (const capital of [20000, 100000]) {
  console.log(`\n=== Rs ${capital}, after charges | TRAIN 2011-2018 | TEST 2019-2026 | turnover/yr`);
  console.log(`hold NIFTYBEES`.padEnd(46), "|", show(stats(hold.rets, TRAIN)), "|", show(stats(hold.rets, TEST)));
  for (const [family, list] of Object.entries(families)) {
    const slip = family === "ETFS" ? 0.0005 : 0.001;
    const out = Object.entries(list).map(([name, f]) => { const r = simulate(f, capital, slip); return { name, ...r, train: stats(r.rets, TRAIN), test: stats(r.rets, TEST) }; });
    const pick = out.reduce((a, b) => (b.train.sharpe > a.train.sharpe ? b : a));
    for (const o of out) console.log(`${o === pick ? "* " : "  "}${o.name}`.padEnd(46), "|", show(o.train), "|", show(o.test), "|", o.turnover.toFixed(1));
    const h = monthly(hold.rets, TEST), x = [...monthly(pick.rets, TEST)].map(([k, v]) => v - h.get(k));
    console.log(`  PICK ${family}: ${pick.name}; TEST lead over Nifty ${pct(mean(x) * 12)}/yr, t=${(mean(x) / (sd(x) / Math.sqrt(x.length))).toFixed(2)}; by year vs Nifty: ${[...yearly(pick.rets)].map(([y, v]) => `${y.slice(2)}:${((v - yearly(hold.rets).get(y)) * 100).toFixed(0)}`).join(" ")}`);
  }
}

// Checks on the momentum family, added AFTER seeing the results above: they test how fragile it is, and
// do not make it a clean pick.
console.log("\n=== Follow-up checks, Rs 20000 | TRAIN | TEST | turnover | TEST lead over Nifty, t");
const steady = (o) => stock({ top: 10, score: ra(252), every: 3, ...o });
const checks = {
  "whole universe equally, quarterly": [stock({ top: 200, score: (p, i) => mom(p, i, 252), every: 3 }), 1e9, 0.001],
  "steady momentum quarterly, month 1": [steady({}), 20000, 0.001],
  "  same, month 2": [steady({ offset: 1 }), 20000, 0.001],
  "  same, month 3": [steady({ offset: 2 }), 20000, 0.001],
  "  only shares up to Rs 2000": [steady({ maxPrice: 2000 }), 20000, 0.001],
  "  triple slippage": [steady({}), 20000, 0.003],
  "  worst 10 instead of best": [steady({ score: (p, i) => -ra(252)(p, i) }), 20000, 0.001],
};
for (const [name, [f, cap, slip]] of Object.entries(checks)) {
  const r = simulate(f, cap, slip), h = monthly(hold.rets, TEST), x = [...monthly(r.rets, TEST)].map(([k, v]) => v - h.get(k));
  console.log(name.padEnd(46), "|", show(stats(r.rets, TRAIN)), "|", show(stats(r.rets, TEST)), "|", r.turnover.toFixed(1), "|", `${pct(mean(x) * 12)}/yr t=${(mean(x) / (sd(x) / Math.sqrt(x.length))).toFixed(2)}`);
}
const m1 = simulate(steady({}), 20000, 0.001);
console.log(`steady quarterly by year vs Nifty: ${[...yearly(m1.rets)].map(([y, v]) => `${y.slice(2)}:${((v - yearly(hold.rets).get(y)) * 100).toFixed(0)}`).join(" ")}`);
