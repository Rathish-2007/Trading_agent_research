"""Loads the whole-market panel as date x stock tables, with splits and bonuses adjusted."""
import glob, sys, time
import numpy as np, pandas as pd

NICE = np.array([1/2, 1/3, 1/4, 1/5, 1/10, 2/3, 3/4, 3/5, 2/5, 1/6, 1/8, 1/11, 1/20, 1/25, 1/50, 1/100, 4/7, 5/7, 5/8, 3/8, 1/15, 1/7, 1/9, 3/10])

def load(renames=None):
    p = pd.concat([pd.read_parquet(f) for f in sorted(glob.glob("panel/*.parquet"))], ignore_index=True)
    return build(p, renames or {})

def build(p, renames):
    def now(s):
        for _ in range(5):
            if s not in renames: break
            s = renames[s]
        return s
    p["sym"] = p.sym.map({s: now(s) for s in p.sym.unique()})
    # Shares only: fund units have an INF ISIN. Early files have no ISIN, so use what the symbol had later.
    isin = p.dropna(subset=["isin"]).groupby("sym").isin.last() if "isin" in p else pd.Series(dtype=str)
    known = p.sym.map(isin)
    share = known.astype(str).str.startswith("INE") | (known.isna() & ~p.sym.str.contains("BEES|ETF|LIQUID|GOLD|GILT", regex=True))
    p = p[share & (p.close > 0)].sort_values("value").drop_duplicates(["date", "sym"], keep="last")
    dates = pd.DatetimeIndex(sorted(p.date.unique())); syms = sorted(p.sym.unique())
    r, c = dates.get_indexer(p.date), pd.Index(syms).get_indexer(p.sym)
    def table(col):
        a = np.full((len(dates), len(syms)), np.nan, np.float64); a[r, c] = p[col].to_numpy(); return a
    T = {k: table(k) for k in ["open", "high", "low", "close", "value", "qty"]}
    T["eq"] = np.zeros_like(T["close"], bool); T["eq"][r, c] = (p.series == "EQ").to_numpy()
    raw = T["close"].copy()
    last = pd.DataFrame(raw).ffill(limit=60).shift().to_numpy()
    gap = np.where(T["open"] > 0, T["open"], T["close"]) / last
    # Most stocks cannot open more than 20% away from the last close, so a bigger fall is a split or bonus
    # when it sits near a simple ratio; any fall over 45% is taken as one. Jumps over 60% are consolidations.
    near = np.ones_like(gap); low = np.nan_to_num(gap, nan=1.0) < 0.78
    near[low] = NICE[np.abs(np.log(gap[low])[:, None] - np.log(NICE)).argmin(-1)]
    f = np.ones_like(gap); ok = last >= 2
    hit = ok & (gap < 0.78) & (np.abs(gap / near - 1) < 0.06); f[hit] = near[hit]
    hit2 = ok & (gap < 0.55) & ~hit; f[hit2] = gap[hit2]
    hit3 = ok & (gap > 1.6); f[hit3] = gap[hit3]
    later = np.cumprod(f[::-1], 0)[::-1] / f  # product of factors after each day
    for k in ["open", "high", "low", "close"]: T[k] = T[k] * later
    T["qty"] = T["qty"] / later
    for k in ["open", "high", "low"]: T[k] = np.where(T[k] > 0, T[k], T["close"])
    T["raw"] = raw; T["traded"] = ~np.isnan(raw)
    print(f"{len(dates)} days {dates[0]:%Y-%m-%d}..{dates[-1]:%Y-%m-%d}, {len(syms)} shares ever listed, {int((f != 1).sum())} splits and bonuses adjusted", flush=True)
    return dates, np.array(syms), T

def df(a): return pd.DataFrame(a)
def roll(a, n, how, m=None): return getattr(df(a).rolling(n, min_periods=m or max(2, int(n * .8))), how)().to_numpy()

def prepare(T):
    """Gap-filled prices plus which stocks could sensibly be traded each day."""
    C = df(T["close"]).ffill(limit=10).to_numpy()
    O = np.where(np.isnan(T["open"]), C, T["open"])
    val = roll(np.nan_to_num(T["value"]), 20, "median", 15)
    age = df(T["traded"]).cumsum().to_numpy()
    ok = T["traded"] & T["eq"] & (T["raw"] >= 10) & (val >= 1e7) & (age >= 252)
    return C, O, val, ok

def rsi(C, n):
    d = np.diff(C, axis=0, prepend=np.nan); up = df(np.where(d > 0, d, 0)); dn = df(np.where(d < 0, -d, 0))
    a, b = (x.ewm(alpha=1 / n, min_periods=n).mean().to_numpy() for x in (up, dn))
    return 100 * a / (a + b + 1e-12)

def renames():
    import requests
    try:
        t = requests.get("https://nsearchives.nseindia.com/content/equities/symbolchange.csv", headers={"User-Agent": "Mozilla/5.0"}, timeout=20).text
        return {c[-3].strip(): c[-2].strip() for c in (l.split(",") for l in t.splitlines()) if len(c) >= 4}
    except Exception as e:
        print("no rename list:", e); return {}
