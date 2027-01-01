"""A model that learns from the whole market and relearns every January on past data only.

Each month end it ranks every tradable stock by expected return over the next month, from 27 measures of
price, volume and candles. Settings are fixed in advance. "shuffled" trains on scrambled answers: it must
find nothing, or the test itself is leaking the future.
"""
import sys, time
import numpy as np, pandas as pd
from common import *

def features(T, C, O, val):
    lag = lambda a, n: df(a).shift(n).to_numpy(); ret = C / lag(C, 1) - 1; h, l, c, o = T["high"], T["low"], T["close"], T["open"]
    rng = h - l + 1e-9; q = np.nan_to_num(T["qty"]); night = O / lag(C, 1) - 1; dayr = C / O - 1; v250 = roll(ret, 250, "std"); m20 = roll(C, 20, "mean")
    o1, c1 = lag(o, 1), lag(c, 1); body = np.abs(c - o)
    bull = ((c1 < o1) & (c > o) & (o <= c1) & (c >= o1)) | ((np.minimum(o, c) - l >= 2 * body) & (h - np.maximum(o, c) <= .15 * rng)) | ((c > o) & (body >= .8 * rng))
    bear = ((c1 > o1) & (c < o) & (o >= c1) & (c <= o1)) | ((h - np.maximum(o, c) >= 2 * body) & (np.minimum(o, c) - l <= .15 * rng)) | ((c < o) & (body >= .8 * rng))
    F = {"ret1": ret, "ret5": C / lag(C, 5) - 1, "ret21": C / lag(C, 21) - 1, "mom3": lag(C, 21) / lag(C, 63) - 1, "mom6": lag(C, 21) / lag(C, 126) - 1, "mom12": lag(C, 21) / lag(C, 250) - 1}
    F |= {"vol21": roll(ret, 21, "std"), "vol250": v250, "steady": F["mom12"] / v250, "high52": C / roll(C, 250, "max"), "low52": C / roll(C, 250, "min"), "ma50": C / roll(C, 50, "mean"), "ma200": C / roll(C, 200, "mean"),
          "rsi2": rsi(C, 2), "rsi14": rsi(C, 14), "range": roll(rng / C, 14, "mean"), "volume": roll(q, 5, "mean") / (roll(q, 60, "mean") + 1), "value": val, "impact": roll(np.abs(ret) / (np.nan_to_num(T["value"]) + 1e5), 60, "mean"),
          "max21": roll(ret, 21, "max"), "skew": roll(ret, 63, "skew"), "updays": roll((ret > 0).astype(float), 63, "mean"), "night": roll(night, 21, "sum"), "day": roll(dayr, 21, "sum"), "closepos": roll((c - l) / rng, 5, "mean", 3),
          "bull": roll(bull.astype(float), 10, "sum"), "bear": roll(bear.astype(float), 10, "sum")}
    return {k: v.astype(np.float32) for k, v in F.items()}

def measures(F, ok, i):
    """One day's tradable stocks and their measures, each as a rank between 0 and 1."""
    j = np.nonzero(ok[i])[0]
    return j, pd.DataFrame({k: v[i, j] for k, v in F.items()}).rank(pct=True).fillna(.5).to_numpy(np.float32)

def outcome(Of, i, j):
    """The next month's return from the next open, as a rank."""
    return pd.Series(Of[i + 22, j] / Of[i + 1, j]).rank(pct=True).fillna(.5).to_numpy()

def fit(X, y):
    import lightgbm as lgb
    return [lgb.train(dict(objective="regression", learning_rate=.03, num_leaves=31, min_data_in_leaf=1000, feature_fraction=.5, bagging_fraction=.5, bagging_freq=1, lambda_l2=10, seed=s, verbose=-1, num_threads=4), lgb.Dataset(X, y), 250) for s in range(3)]

def main(kind):
    t0 = time.time(); print(f"=== LEARN {kind}"); dates, syms, T = load(renames()); C, O, val, ok = prepare(T)
    with np.errstate(all="ignore"): F = features(T, C, O, val)
    n = len(dates); ym = dates.year * 12 + dates.month; ends = [i for i in range(n - 1) if ym[i] != ym[i + 1]]
    weeks = sorted(set(range(260, n - 23, 5)) | {e for e in ends if 260 <= e < n - 22})
    Of = df(O).ffill(limit=60).to_numpy()
    rows = lambda i: measures(F, ok, i)
    data = {i: rows(i) for i in weeks + [e for e in ends if e >= n - 23]}
    rng = np.random.default_rng(1)
    def target(i):
        j = data[i][0]; y = outcome(Of, i, j); return rng.permutation(y) if kind == "shuffled" else y
    score = {}; used = None
    if kind in ("trees", "ridge", "shuffled"):
        Y = {i: target(i) for i in weeks}
        for year in range(2014, dates[-1].year + 1):
            start = int(np.searchsorted(dates, pd.Timestamp(year, 1, 1))) - 1  # December's month end is predicted by the new model
            tr = [i for i in weeks if i + 22 < start]; X = np.vstack([data[i][1] for i in tr]); y = np.concatenate([Y[i] for i in tr])
            if kind == "ridge": A = X - .5; w = np.linalg.solve(A.T @ A + 100 * np.eye(A.shape[1]), A.T @ (y - .5)); f = lambda Z: (Z - .5) @ w; used = pd.Series(np.abs(w), list(F))
            else:
                ms = fit(X, y)
                f = lambda Z: np.mean([m.predict(Z) for m in ms], 0); used = pd.Series(sum(m.feature_importance("gain") for m in ms), list(F))
            for e in ends:
                if start <= e < start + 262 and (dates[e].year == year or e == start) and e in data and (e != start or year == dates[start + 1].year): score[e] = f(data[e][1])
    for e in ends:
        if e not in data: continue
        if kind == "momentum" and dates[e] >= pd.Timestamp(2013, 12, 20): score[e] = data[e][1][:, list(F).index("steady")]
    ends = [e for e in ends if e in score]; end = n - 1
    top = {e: set(np.argsort(-val[e])[:200]) for e in ends}
    ic = [np.corrcoef(pd.Series(score[e]).rank(), pd.Series(Of[e + 22, data[e][0]] / Of[e + 1, data[e][0]]).rank().fillna(0))[0, 1] for e in ends if e + 22 < n]
    print(f"rank correlation with next month: {np.mean(ic):.3f} (t {np.mean(ic)/np.std(ic)*np.sqrt(len(ic)):.1f}, {len(ic)} months)")
    slip = {"rest": .003}; shift = [0]
    def simulate(width, hold, every, capital, pool):
        w = {}; eq = 1.0; curve = np.full(n, np.nan); turn = 0
        for k, e in enumerate(ends):
            stop = ends[k + 1] + 1 if k + 1 < len(ends) else end
            if k % every == shift[0] % every or not w:
                j = data[e][0]; s = score[e]; keepable = [(x, v) for x, v in zip(j, s) if pool is None or x in top[e]]; keepable.sort(key=lambda t: -t[1]); rank = {x: r for r, (x, _) in enumerate(keepable)}
                keep = [x for x in w if rank.get(x, 1e9) < hold][:width]
                can = lambda x: T["traded"][e + 1, x] and not (T["high"][e + 1, x] == T["low"][e + 1, x]) and T["raw"][e, x] <= 2000
                new = [x for x, _ in keepable if x not in keep and can(x)][:width - len(keep)]
                spare = 1 - sum(w[x] for x in keep); nw = {x: w[x] for x in keep} | {x: min(1 / width, spare / max(1, len(new))) for x in new}
                cost = 0
                for x in set(w) | set(nw):
                    d = nw.get(x, 0) - w.get(x, 0)
                    if d: cost += abs(d) * (.0011 + (.001 if x in top[e] else slip["rest"])); turn += abs(d); cost += 15.93 / capital if d < 0 else 0
                eq *= 1 - cost; w = nw
            a = e + 1; xs = list(w); wt = np.array([w[x] for x in xs]); g = np.nan_to_num(df(C[a:stop + 1, xs]).ffill().to_numpy() / Of[a, xs], nan=1.0); cash = 1 - wt.sum()
            path = g @ wt + cash; curve[a:stop] = eq * path[:stop - a]
            fin = np.nan_to_num(Of[stop, xs] / Of[a, xs], nan=np.nan) if stop < n else g[-1]; fin = np.where(np.isfinite(fin), fin, g[-1]); tot = fin @ wt + cash; eq *= tot; w = {x: v * f / tot for x, v, f in zip(xs, wt, fin)}
        cs = pd.Series(curve, dates).dropna(); return cs, turn / (len(ends) / 12)
    def line(name, cs, turn=0):
        out = []
        for a, b in (("2014", "2018"), ("2019", "2026")):
            x = cs[a:b]; x0 = cs[:str(int(a) - 1)]; base = x0.iloc[-1] if len(x0) else 1.0; yrs = (x.index[-1] - (x0.index[-1] if len(x0) else x.index[0])).days / 365.25; out.append(f"{((x.iloc[-1]/base)**(1/yrs)-1)*100:5.1f}%/yr fall {(1-x/x.cummax()).max()*100:3.0f}%")
        y = cs.groupby(cs.index.year).last(); y = (y / y.shift().fillna(1) - 1) * 100
        print(f"{name:44s} | 2014-18 {out[0]} | 2019-26 {out[1]} | turnover {turn:4.1f} | " + " ".join(f"{k%100}:{v:.0f}" for k, v in y.items()), flush=True)
    for cap in (20000, 100000):
        for name, pool in (("whole market", None), ("200 most traded", 1)):
            for every in (1, 3): cs, tn = simulate(10, 30, every, cap, pool); line(f"{kind}, {name}, every {every}m, Rs {cap}", cs, tn)
    cs, tn = simulate(30, 90, 1, 100000, None); line(f"{kind}, whole market, 30 stocks, Rs 100000", cs, tn)
    if kind == "momentum":
        # What picking nothing at all gives: every tradable stock equally, before costs.
        for name, pool in (("every tradable stock, no costs", None), ("200 most traded, no costs", 1)):
            m = []; 
            for k, e in enumerate(ends[:-1]):
                j = np.array([x for x in data[e][0] if pool is None or x in top[e]]); r = Of[ends[k + 1] + 1, j] / Of[e + 1, j]; m.append((dates[ends[k + 1]], np.nanmean(r)))
            line(name, pd.Series(dict(m)).cumprod())
    if kind != "shuffled":
        # How fragile is it? Dearer trading in small stocks, and a different month in each quarter.
        for rest in (.01, .02): slip["rest"] = rest; cs, tn = simulate(10, 30, 3, 20000, None); line(f"  whole market, every 3m, slippage {rest:.0%}", cs, tn)
        slip["rest"] = .003
        for m in (1, 2): shift[0] = m; cs, tn = simulate(10, 30, 3, 20000, None); line(f"  whole market, every 3m, month {m + 1}", cs, tn)
        shift[0] = 0
    if used is not None: print("leans most on:", ", ".join(f"{k} {v:.0%}" for k, v in (used / used.sum()).sort_values(ascending=False).head(10).items()))
    if kind == "trees":
        for e in ends[-4:]: print(f"picks {dates[e]:%Y-%m-%d}:", " ".join(syms[data[e][0][np.argsort(-score[e], kind="stable")[:10]]]))
        e = ends[-1]; print(f"latest month end {dates[e]:%Y-%m-%d}, top 10 by the model:", " ".join(syms[data[e][0][np.argsort(-score[e])[:10]]]))
    print(f"took {time.time()-t0:.0f}s")
if __name__ == "__main__": main(sys.argv[1])
