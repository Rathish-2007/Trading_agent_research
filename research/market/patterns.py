"""Event study: what happens after each pattern, across every tradable stock, against that day's average stock.

The list is fixed before looking. A pattern counts only if it passes a 5% false-discovery test on
2011-2018, repeats with the same sign in 2019-2026 (t over 2), and the gain beats a round trip's cost.
"""
import numpy as np, pandas as pd, time
from math import erfc, sqrt
from common import *

COST = 0.008  # round trip: 0.22% charges plus about 0.3% slippage a side for a typical smaller stock
def shift(a, n=1):
    o = np.full(a.shape, np.nan if a.dtype != bool else False, a.dtype); o[n:] = a[:-n]; return o

def events(T, C, O, val):
    o, h, l, c = T["open"], T["high"], T["low"], T["close"]
    o1, h1, l1, c1 = (shift(x) for x in (o, h, l, c)); o2, c2, h2, l2 = (shift(x, 2) for x in (o, c, h, l))
    body, rng = np.abs(c - o), h - l + 1e-9; b1 = np.abs(c1 - o1); r1 = h1 - l1 + 1e-9
    g, r = c > o, c < o; g1, rd1 = c1 > o1, c1 < o1
    loS, hiS = np.minimum(o, c) - l, h - np.maximum(o, c)
    ret = C / shift(C) - 1; m20, m50, m200 = (roll(C, n, "mean") for n in (20, 50, 200)); sd = roll(C, 20, "std")
    q = T["qty"] / shift(roll(np.nan_to_num(T["qty"]), 20, "mean")); atr = roll(rng, 14, "mean")
    hi = {n: shift(roll(h, n, "max")) for n in (20, 55, 252)}; lo = {n: shift(roll(l, n, "min")) for n in (20, 252)}
    R2, R14 = rsi(C, 2), rsi(C, 14); down10 = shift(C) < shift(C, 11) * .95; up10 = shift(C) > shift(C, 11) * 1.05
    width = sd / m20; tight = width <= roll(width, 120, "min") * 1.1
    run = lambda x, n: np.logical_and.reduce([shift(x, k) if k else x for k in range(n)])
    nr7 = (rng <= roll(rng, 7, "min") * 1.0001)
    return {
      "bullish engulfing": rd1 & g & (o <= c1) & (c >= o1) & (body > b1),
      "bullish engulfing after a fall": rd1 & g & (o <= c1) & (c >= o1) & (body > b1) & down10,
      "bearish engulfing": g1 & r & (o >= c1) & (c <= o1) & (body > b1),
      "bearish engulfing after a rise": g1 & r & (o >= c1) & (c <= o1) & (body > b1) & up10,
      "hammer after a fall": (loS >= 2 * body) & (hiS <= .15 * rng) & (body <= .35 * rng) & down10,
      "shooting star after a rise": (hiS >= 2 * body) & (loS <= .15 * rng) & (body <= .35 * rng) & up10,
      "doji": (body <= .1 * rng) & (rng > .5 * atr), "doji after a rise": (body <= .1 * rng) & up10, "doji after a fall": (body <= .1 * rng) & down10,
      "strong green candle": g & (body >= .8 * rng) & (rng > 1.5 * atr), "strong red candle": r & (body >= .8 * rng) & (rng > 1.5 * atr),
      "morning star": (c2 < o2) & (np.abs(c2 - o2) > .5 * (h2 - l2)) & (b1 < .3 * np.abs(c2 - o2)) & g & (c > (o2 + c2) / 2),
      "evening star": (c2 > o2) & (np.abs(c2 - o2) > .5 * (h2 - l2)) & (b1 < .3 * np.abs(c2 - o2)) & r & (c < (o2 + c2) / 2),
      "three white soldiers": run(g & (body > .6 * rng), 3) & (c > c1) & (c1 > c2), "three black crows": run(r & (body > .6 * rng), 3) & (c < c1) & (c1 < c2),
      "harami up": rd1 & g & (o > c1) & (c < o1) & (b1 > .6 * r1), "harami down": g1 & r & (o < c1) & (c > o1) & (b1 > .6 * r1),
      "piercing line": rd1 & g & (o < l1) & (c > (o1 + c1) / 2) & (c < o1), "dark cloud cover": g1 & r & (o > h1) & (c < (o1 + c1) / 2) & (c > o1),
      "inside day": (h < h1) & (l > l1), "outside day up": (h > h1) & (l < l1) & g, "narrowest range in 7 days": nr7,
      "break up after narrow day": shift(nr7) & (c > h1), "break down after narrow day": shift(nr7) & (c < l1),
      "gap up 3%": o / c1 > 1.03, "gap up 3% that held": (o / c1 > 1.03) & (c > o), "gap down 3%": o / c1 < .97, "gap down 3% recovered": (o / c1 < .97) & (c > c1),
      "20-day breakout": (c > hi[20]) & (shift(C) <= shift(hi[20])), "20-day breakout on 2x volume": (c > hi[20]) & (shift(C) <= shift(hi[20])) & (q > 2),
      "55-day breakout": (c > hi[55]) & (shift(C) <= shift(hi[55])), "52-week high": c > hi[252], "first 52-week high in 60 days": (c > hi[252]) & (shift(roll((c > hi[252]).astype(float), 60, "max")) == 0),
      "52-week low": c < lo[252], "20-day breakdown": (c < lo[20]) & (shift(C) >= shift(lo[20])),
      "RSI(2) under 10": R2 < 10, "RSI(2) under 10 in uptrend": (R2 < 10) & (C > m200), "RSI(14) under 30": R14 < 30, "RSI(14) over 70": R14 > 70,
      "golden cross 50/200": (m50 > m200) & (shift(m50) <= shift(m200)), "death cross 50/200": (m50 < m200) & (shift(m50) >= shift(m200)),
      "price crosses above 200-day": (C > m200) & (shift(C) <= shift(m200)), "squeeze then break up": shift(tight) & (C > m20 + 2 * sd), "below lower band": C < m20 - 2 * sd, "above upper band": C > m20 + 2 * sd,
      "5 down days in a row": run(ret < 0, 5), "5 up days in a row": run(ret > 0, 5), "up 10% in a day": ret > .10, "down 10% in a day": ret < -.10,
      "3x volume, up day": (q > 3) & (ret > .01), "3x volume, down day": (q > 3) & (ret < -.01), "very quiet volume": q < .3,
    }

def tstat(x, lag):
    x = np.asarray(x); n = len(x); m = x.mean(); e = x - m; v = (e @ e) / n
    for k in range(1, lag + 1): v += 2 * (1 - k / (lag + 1)) * (e[k:] @ e[:-k]) / n
    return m / sqrt(max(v, 1e-12) / n)

if __name__ == "__main__":
    t0 = time.time(); print("=== PATTERNS"); dates, syms, T = load(renames()); C, O, val, ok = prepare(T)
    print(f"tradable stocks a day: {int(ok[300:].sum(1).mean())} on average, {int(ok[-1].sum())} now")
    # Could not be bought: the next day was locked at one price, or did not trade.
    nxt = np.vstack([T["open"][1:], np.full((1, len(syms)), np.nan)])
    lock = np.vstack([(T["high"] == T["low"])[1:], np.zeros((1, len(syms)), bool)])
    with np.errstate(all="ignore"): ev = events(T, C, O, val)
    month = dates.year * 12 + dates.month; yr = dates.year; rows = []
    for H in (1, 5, 20, 60):
        fut = np.full_like(C, np.nan); fut[:-H] = C[H:]; fw = fut / nxt - 1; fw = np.where(ok & ~lock, np.clip(fw, -1, 1.5), np.nan)
        with np.errstate(all="ignore"): ex = fw - np.nanmean(fw, 1, keepdims=True)
        for name, e in ev.items():
            i, j = np.nonzero(e & np.isfinite(ex)); x = pd.Series(ex[i, j]); g = x.groupby(month[i].to_numpy() if hasattr(month[i], "to_numpy") else month[i]).agg(["mean", "size"]); g = g[g["size"] >= 5]["mean"]
            y = (g.index - 1) // 12; lag = {1: 0, 5: 1, 20: 1, 60: 3}[H]
            a, b = g[(y >= 2011) & (y < 2019)], g[y >= 2019]
            if len(a) < 48 or len(b) < 48: continue
            rows.append((name, H, len(x), a.mean(), tstat(a, lag), b.mean(), tstat(b, lag)))
    R = pd.DataFrame(rows, columns="pattern days events early t_early late t_late".split())
    R["p"] = [erfc(abs(t) / sqrt(2)) for t in R.t_early]; R = R.sort_values("p").reset_index(drop=True)
    cut = (R.p <= 0.05 * (R.index + 1) / len(R)); k = cut[cut].index.max() + 1 if cut.any() else 0
    R["found"] = R.index < k; R["repeats"] = R.found & (np.sign(R.early) == np.sign(R.late)) & (R.t_late.abs() > 2)
    R["pays"] = R.repeats & (R.early > COST) & (R.late > COST)
    print(f"{len(ev)} patterns x 4 holding periods = {len(R)} tests; found in 2011-2018: {int(R.found.sum())}; repeat in 2019-2026: {int(R.repeats.sum())}; also beat costs when bought: {int(R.pays.sum())}")
    fmt = lambda d: d.assign(early=(d.early * 100).round(2), late=(d.late * 100).round(2), t_early=d.t_early.round(1), t_late=d.t_late.round(1)).drop(columns=["p", "found", "repeats", "pays"]).to_string(index=False)
    print("\n-- pay after costs"); print(fmt(R[R.pays])); print("\n-- repeat, positive, but smaller than costs"); print(fmt(R[R.repeats & ~R.pays & (R.early > 0)]))
    print("\n-- repeat, negative (avoid)"); print(fmt(R[R.repeats & (R.early < 0)])); print("\n-- famous candles, 5 days"); print(fmt(R[(R.days == 5) & R.pattern.str.contains("engulf|hammer|star|soldier|crow|doji|harami|pierc|cloud")]))
    print(f"took {time.time()-t0:.0f}s")
