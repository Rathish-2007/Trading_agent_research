"""Ranks every tradable NSE stock as of one date, for the paper accounts.

  python rank.py 2027-01-01 out.json

Writes {"date", "model": [symbols, best first], "momentum": [...]}. The model is the one tested in learn.py:
it is trained only on data from before the year of that date, so it relearns every January. Needs panel/
(see panel.py). Writes nothing if NSE has not published that date's file yet.
"""
import json, sys
import numpy as np, pandas as pd
from common import df, load, prepare, renames
from learn import features, fit, measures, outcome

def rank(date, names):
    dates, syms, T = load(names); day = pd.Timestamp(date)
    if day not in dates: return None
    keep = dates <= day; dates = dates[keep]; T = {k: v[keep] for k, v in T.items()}
    C, O, val, ok = prepare(T)
    with np.errstate(all="ignore"): F = features(T, C, O, val)
    Of = df(O).ffill(limit=60).to_numpy(); n = len(dates); month = dates.year * 12 + dates.month
    ends = {i for i in range(260, n - 1) if month[i] != month[i + 1]}
    start = int(np.searchsorted(dates, pd.Timestamp(day.year, 1, 1))) - 1
    # A review on the last trading day of December uses the new year's model, as in the test.
    if day.month == 12 and day.day >= 24: start = n - 1
    train = [i for i in sorted(set(range(260, n - 23, 5)) | ends) if i + 22 < start]
    rows = [(i, *measures(F, ok, i)) for i in train]
    models = fit(np.vstack([X for _, _, X in rows]), np.concatenate([outcome(Of, i, j) for i, j, _ in rows]))
    j, X = measures(F, ok, n - 1)
    order = lambda s: [str(x) for x in syms[j[np.argsort(-s, kind="stable")]]][:150]
    return {"date": date, "stocks": len(j), "trained_to": f"{dates[train[-1] + 22]:%Y-%m-%d}",
            "model": order(np.mean([m.predict(X) for m in models], 0)), "momentum": order(X[:, list(F).index("steady")])}

if __name__ == "__main__":
    names = renames()
    if not names: sys.exit("NSE's rename list is unavailable")
    out = rank(sys.argv[1], names)
    if out is None: print(f"NSE has no file for {sys.argv[1]} yet"); sys.exit(0)
    with open(sys.argv[2], "w") as f: json.dump(out, f, indent=1)
    print(f"=== {out['stocks']} stocks ranked as of {out['date']}, model trained to {out['trained_to']}\npicks {out['date']}: {' '.join(out['model'][:10])}\nmomentum: {' '.join(out['momentum'][:10])}")
