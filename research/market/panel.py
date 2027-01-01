"""Every NSE equity's daily candle since 2010, from NSE's own end-of-day files (delisted stocks included)."""
import concurrent.futures as cf, io, os, sys, time, zipfile, datetime as dt
import numpy as np, pandas as pd, requests

NSE = "https://nsearchives.nseindia.com/content"
H = {"User-Agent": "Mozilla/5.0 (tradingagents-research)"}
OUT = "panel"
OLD = dict(SYMBOL="sym", SERIES="series", OPEN="open", HIGH="high", LOW="low", CLOSE="close", PREVCLOSE="prev", TOTTRDQTY="qty", TOTTRDVAL="value", ISIN="isin")
NEW = dict(TckrSymb="sym", SctySrs="series", OpnPric="open", HghPric="high", LwPric="low", ClsPric="close", PrvsClsgPric="prev", TtlTradgVol="qty", TtlTrfVal="value", ISIN="isin")
local = __import__("threading").local()

def get(url):
    s = getattr(local, "s", None) or requests.Session()
    local.s = s
    for i in range(4):
        try:
            r = s.get(url, headers=H, timeout=20)
            if r.status_code == 200: return r.content
            if r.status_code == 404: return None
        except requests.RequestException: pass
        time.sleep(1 + i)
    return b""

def day(d):
    old = d < dt.date(2024, 7, 8)
    url = (f"{NSE}/historical/EQUITIES/{d.year}/{d:%b}/cm{d:%d%b%Y}bhav.csv.zip".replace(f"{d:%b}", f"{d:%b}".upper()) if old
           else f"{NSE}/cm/BhavCopy_NSE_CM_0_0_0_{d:%Y%m%d}_F_0000.csv.zip")
    raw = get(url)
    if not raw: return d, None, raw is None
    z = zipfile.ZipFile(io.BytesIO(raw))
    f = pd.read_csv(z.open(z.namelist()[0]), skipinitialspace=True)
    f.columns = f.columns.str.strip()
    names = OLD if old else NEW
    f = f.rename(columns=names)[[c for c in names.values() if c in set(f.rename(columns=names).columns)]]
    f["series"] = f["series"].astype(str).str.strip()
    f = f[f.series.isin(["EQ", "BE", "BZ"])].copy()
    f["sym"] = f["sym"].astype(str).str.strip()
    f["date"] = pd.Timestamp(d)
    return d, f, False

if __name__ == "__main__":
    first = dt.date.fromisoformat(sys.argv[1]); last = dt.date.fromisoformat(sys.argv[2]) if len(sys.argv) > 2 else dt.date.today()
    days = [first + dt.timedelta(i) for i in range((last - first).days + 1)]
    days = [d for d in days if d.weekday() < 5]
    t = time.time(); got, missing, failed = [], 0, []
    with cf.ThreadPoolExecutor(12) as ex:
        for d, f, absent in ex.map(day, days):
            if f is not None: got.append(f)
            elif absent: missing += 1
            else: failed.append(str(d))
    p = pd.concat(got, ignore_index=True)
    os.makedirs(OUT, exist_ok=True)
    for c in ["open", "high", "low", "close", "prev", "value", "qty"]: p[c] = pd.to_numeric(p[c], errors="coerce").astype("float64")
    p.to_parquet(f"{OUT}/{first}.parquet")
    print(f"=== {first}..{last}: {len(got)} days, {missing} closed, failed {failed[:5]} ({len(failed)}); {p.sym.nunique()} symbols, {len(p)} rows, {time.time()-t:.0f}s")
    # Does NSE's previous close already reflect splits and bonuses?
    p = p.sort_values(["sym", "date"]); p["lag"] = p.groupby("sym").close.shift()
    odd = p[(p.lag > 0) & ((p.prev / p.lag - 1).abs() > 0.02)]
    print("prev differs from last close:", len(odd)); print(odd[["date", "sym", "lag", "prev", "open", "close", "isin"]].tail(8).to_string() if "isin" in odd else odd.tail(8).to_string())
    fall = p[(p.lag > 0) & (p.open / p.lag < 0.6)]
    print("overnight falls over 40%:", len(fall), "of which prev was adjusted:", int((fall.prev / fall.lag < 0.7).sum())); print(fall[["date", "sym", "lag", "prev", "open", "isin"]].tail(8).to_string() if "isin" in fall else "")
