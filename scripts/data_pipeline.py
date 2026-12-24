#!/usr/bin/env python3
"""
理財魔術師 — 真實歷史月資料管道（本地修正版）

資料來源：Yahoo Finance chart API（月頻 close / adjclose），擷取日見 audit。
共同樣本：2020-07 至 2026-11 月末價格，月報酬 2020-08 至 2026-11（76 個月）。
00878.TW 於 2020-07 上市，為共同樣本起點；00679B 以 00679B.TWO 查詢。
美股調整後價格以月末 USD/TWD（TWD=X）換算為新台幣後計算報酬。
原始月報酬用於回測/MDD；共變異數以 2.5%/97.5% 縮尾報酬估計並揭露，
再以 delta=0.20 對角收縮（Ledoit-Wolf-inspired diagonal shrinkage，
非嚴格 Ledoit-Wolf 最適收縮強度估計）穩定矩陣。
用法：
  python3 scripts/data_pipeline.py --fetch   # 重新擷取並寫入 raw CSV
  python3 scripts/data_pipeline.py           # 離線由 raw CSV 重建資料集
"""
import argparse, csv, json, math, os, urllib.parse, urllib.request
from collections import defaultdict
from datetime import datetime, timezone
from zoneinfo import ZoneInfo

BASE_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DATA_DIR = os.path.join(BASE_DIR, "data")
JS_DIR = os.path.join(BASE_DIR, "js")
RAW_CSV_PATH = os.path.join(DATA_DIR, "raw_historical_prices.csv")
CLEAN_JSON_PATH = os.path.join(DATA_DIR, "cleaned_market_dataset.json")
EMPIRICAL_JS_PATH = os.path.join(JS_DIR, "empirical-dataset.js")
START_MONTH, END_MONTH = "2020-07", "2026-11"
RETRIEVED_AT = "2026-12-24"

# stressShocks 為歷史情境參數假設（非當年真實組合回測），供情境模擬使用。
ASSET_META = [
    {"ticker":"2330.TW","sourceTicker":"2330.TW","name":"台積電","shortName":"台積電","sector":"半導體","assetClass":"台股","currency":"TWD","lotSize":1000,"factors":[0.58,0.65,0.30,-0.08,0.04],"stressShocks":{"crisis2008":-0.44,"covid2020":-0.25,"rateHike2022":-0.34}},
    {"ticker":"NVDA","sourceTicker":"NVDA","name":"輝達 NVIDIA","shortName":"輝達","sector":"半導體","assetClass":"美股","currency":"USD","lotSize":1,"factors":[0.60,0.70,0.05,-0.10,0.03],"stressShocks":{"crisis2008":-0.62,"covid2020":-0.32,"rateHike2022":-0.50}},
    {"ticker":"0056.TW","sourceTicker":"0056.TW","name":"元大高股息","shortName":"元大高股息","sector":"高股息綜合","assetClass":"台股ETF","currency":"TWD","lotSize":1000,"factors":[0.42,0.12,0.68,-0.05,0.05],"stressShocks":{"crisis2008":-0.36,"covid2020":-0.22,"rateHike2022":-0.16}},
    {"ticker":"00878.TW","sourceTicker":"00878.TW","name":"國泰永續高股息","shortName":"國泰高股息","sector":"高股息綜合","assetClass":"台股ETF","currency":"TWD","lotSize":1000,"factors":[0.40,0.14,0.66,-0.04,0.06],"stressShocks":{"crisis2008":-0.34,"covid2020":-0.20,"rateHike2022":-0.14}},
    {"ticker":"0050.TW","sourceTicker":"0050.TW","name":"元大台灣50","shortName":"台灣50","sector":"台股大盤","assetClass":"台股ETF","currency":"TWD","lotSize":1000,"factors":[0.55,0.40,0.58,-0.06,0.04],"stressShocks":{"crisis2008":-0.45,"covid2020":-0.26,"rateHike2022":-0.26}},
    {"ticker":"SPY","sourceTicker":"SPY","name":"S&P 500 指數 ETF","shortName":"S&P 500","sector":"美股大盤","assetClass":"美股ETF","currency":"USD","lotSize":1,"factors":[0.84,0.28,0.06,-0.12,0.05],"stressShocks":{"crisis2008":-0.50,"covid2020":-0.34,"rateHike2022":-0.25}},
    {"ticker":"QQQ","sourceTicker":"QQQ","name":"那斯達克100 ETF","shortName":"那斯達克100","sector":"科技股","assetClass":"美股ETF","currency":"USD","lotSize":1,"factors":[0.74,0.55,0.04,-0.14,0.04],"stressShocks":{"crisis2008":-0.52,"covid2020":-0.29,"rateHike2022":-0.33}},
    {"ticker":"AAPL","sourceTicker":"AAPL","name":"蘋果 Apple","shortName":"蘋果","sector":"科技股","assetClass":"美股","currency":"USD","lotSize":1,"factors":[0.68,0.50,0.04,-0.10,0.05],"stressShocks":{"crisis2008":-0.54,"covid2020":-0.31,"rateHike2022":-0.28}},
    {"ticker":"MSFT","sourceTicker":"MSFT","name":"微軟 Microsoft","shortName":"微軟","sector":"科技股","assetClass":"美股","currency":"USD","lotSize":1,"factors":[0.70,0.52,0.04,-0.11,0.04],"stressShocks":{"crisis2008":-0.45,"covid2020":-0.28,"rateHike2022":-0.29}},
    {"ticker":"2454.TW","sourceTicker":"2454.TW","name":"聯發科","shortName":"聯發科","sector":"半導體","assetClass":"台股","currency":"TWD","lotSize":1000,"factors":[0.52,0.60,0.34,-0.07,0.03],"stressShocks":{"crisis2008":-0.52,"covid2020":-0.29,"rateHike2022":-0.40}},
    {"ticker":"2881.TW","sourceTicker":"2881.TW","name":"富邦金","shortName":"富邦金","sector":"金融","assetClass":"台股","currency":"TWD","lotSize":1000,"factors":[0.46,0.06,0.64,-0.02,0.04],"stressShocks":{"crisis2008":-0.56,"covid2020":-0.26,"rateHike2022":-0.22}},
    {"ticker":"TLT","sourceTicker":"TLT","name":"美國20年公債 ETF","shortName":"美債20年","sector":"政府公債","assetClass":"債券ETF","currency":"USD","lotSize":1,"factors":[-0.24,-0.10,-0.05,0.86,0.16],"stressShocks":{"crisis2008":0.22,"covid2020":0.16,"rateHike2022":-0.31}},
    {"ticker":"IEF","sourceTicker":"IEF","name":"美國7-10年公債 ETF","shortName":"美債7-10年","sector":"政府公債","assetClass":"債券ETF","currency":"USD","lotSize":1,"factors":[-0.26,-0.10,-0.05,0.84,0.15],"stressShocks":{"crisis2008":0.15,"covid2020":0.10,"rateHike2022":-0.15}},
    {"ticker":"00679B.TW","sourceTicker":"00679B.TWO","name":"元大美債20年","shortName":"元大美債","sector":"政府公債","assetClass":"債券ETF","currency":"TWD","lotSize":1000,"factors":[-0.22,-0.09,-0.04,0.85,0.15],"stressShocks":{"crisis2008":0.20,"covid2020":0.14,"rateHike2022":-0.27}},
    {"ticker":"GLD","sourceTicker":"GLD","name":"黃金現貨 ETF","shortName":"黃金 ETF","sector":"貴金屬避險","assetClass":"商品ETF","currency":"USD","lotSize":1,"factors":[0.06,0.02,0.04,0.22,0.88],"stressShocks":{"crisis2008":0.08,"covid2020":0.12,"rateHike2022":-0.03}},
]

def fetch_series(source_ticker):
    url = ("https://query1.finance.yahoo.com/v8/finance/chart/"
           + urllib.parse.quote(source_ticker)
           + "?period1=1590969600&period2=1798761600&interval=1mo&events=div,splits")
    req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
    with urllib.request.urlopen(req, timeout=30) as resp:
        payload = json.load(resp)
    result = payload["chart"]["result"][0]
    tz = ZoneInfo(result["meta"].get("exchangeTimezoneName") or "UTC")
    closes = result["indicators"]["quote"][0]["close"]
    adjs = result["indicators"].get("adjclose", [{}])[0].get("adjclose") or closes
    out = {}
    for ts, close, adj in zip(result["timestamp"], closes, adjs):
        # 月頻 bar 時間戳為該月月初（交易所時區），close 為月末收盤。
        month = datetime.fromtimestamp(ts, tz).strftime("%Y-%m")
        if START_MONTH <= month <= END_MONTH and close and adj:
            out[month] = (float(close), float(adj))
    return out

def fetch_raw_csv(path):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    fx = fetch_series("TWD=X")
    rows = []
    for meta in ASSET_META:
        series = fetch_series(meta["sourceTicker"])
        missing = [m for m in month_range() if m not in series]
        if missing:
            raise RuntimeError(f"{meta['ticker']} 缺少月份 {missing}")
        for month in month_range():
            close, adj = series[month]
            rows.append([month, meta["ticker"], meta["sourceTicker"],
                         f"{close:.6f}", f"{adj:.6f}", meta["currency"],
                         f"{fx[month][0]:.6f}"])
    with open(path, "w", newline="", encoding="utf-8") as f:
        w = csv.writer(f)
        w.writerow(["date","ticker","source_ticker","close","adj_close","currency","usd_twd"])
        w.writerows(rows)
    return len(rows)

def month_range():
    y, m = 2020, 7
    out = []
    while (y, m) <= (2026, 11):
        out.append(f"{y:04d}-{m:02d}")
        m += 1
        if m == 13: y, m = y + 1, 1
    return out

def parse_price(raw):
    if raw is None: return None
    s = str(raw).strip().replace("$","").replace(",","").replace("NT","").strip()
    if s == "" or s.lower() in ("nan","null","na","none","-"): return None
    try:
        v = float(s)
        return v if math.isfinite(v) and v > 0 else None
    except ValueError:
        return None

def winsorize(values, lo_q=0.025, hi_q=0.975):
    s = sorted(values); n = len(s)
    lo = s[max(0, int(math.floor(lo_q*(n-1))))]
    hi = s[min(n-1, int(math.ceil(hi_q*(n-1))))]
    clipped = sum(1 for v in values if v < lo or v > hi)
    return [min(hi, max(lo, v)) for v in values], clipped

def run_pipeline(csv_path):
    with open(csv_path, newline="", encoding="utf-8") as f:
        raw_rows = list(csv.DictReader(f))
    months = month_range()
    tickers = [a["ticker"] for a in ASSET_META]
    meta_by = {a["ticker"]: a for a in ASSET_META}
    seen, dedup, format_fixed, missing = set(), 0, 0, 0
    grid = defaultdict(dict)
    for r in raw_rows:
        d, t = (r.get("date") or "").strip(), (r.get("ticker") or "").strip()
        if not d or not t: continue
        if (d, t) in seen:
            dedup += 1; continue
        seen.add((d, t))
        for key in ("close", "adj_close", "usd_twd"):
            raw = r.get(key) or ""
            if raw != raw.strip() or "$" in raw or "," in raw: format_fixed += 1
        grid[t][d] = {k: parse_price(r.get(k)) for k in ("close","adj_close","usd_twd")}
    # 共同樣本：任一標的缺值即報錯，不以填補冒充真實資料。
    twd_adj, ref_price, fx_by_month = {}, {}, {}
    for t in tickers:
        series = []
        for month in months:
            cell = grid[t].get(month)
            if not cell or cell["adj_close"] is None or cell["close"] is None or cell["usd_twd"] is None:
                missing += 1
                raise RuntimeError(f"共同樣本缺值：{t} {month}，請重新擷取或縮短樣本")
            fx_by_month[month] = cell["usd_twd"]
            adj = cell["adj_close"] * (cell["usd_twd"] if meta_by[t]["currency"] == "USD" else 1.0)
            series.append(adj)
        twd_adj[t] = series
        ref_price[t] = grid[t][END_MONTH]["close"]
    raw_returns, wins_returns, clipped_total = {}, {}, 0
    for t in tickers:
        px = twd_adj[t]
        rets = [px[i]/px[i-1]-1.0 for i in range(1, len(px))]
        raw_returns[t] = rets
        w, clipped = winsorize(rets)
        wins_returns[t] = w; clipped_total += clipped
    n, T = len(tickers), len(months)-1
    means_w = {t: sum(wins_returns[t])/T for t in tickers}
    sample_cov = [[0.0]*n for _ in range(n)]
    for i, ti in enumerate(tickers):
        for j in range(i, n):
            tj = tickers[j]
            cov = sum((wins_returns[ti][k]-means_w[ti])*(wins_returns[tj][k]-means_w[tj])
                      for k in range(T)) / (T-1) * 12.0
            sample_cov[i][j] = sample_cov[j][i] = cov
    delta = 0.20
    # 對角目標：保留各標的變異數，將非對角共變異數向 0 收縮 20%。
    shrink_cov = [[round(sample_cov[i][j] if i == j else (1-delta)*sample_cov[i][j], 8)
                   for j in range(n)] for i in range(n)]
    shrink_corr = [[1.0 if i == j else round(max(-0.99, min(0.99,
        shrink_cov[i][j]/math.sqrt(max(1e-12, shrink_cov[i][i]*shrink_cov[j][j])))), 4)
        for j in range(n)] for i in range(n)]
    assets = []
    for idx, meta in enumerate(ASSET_META):
        t = meta["ticker"]; rets = raw_returns[t]
        arith_ann = sum(rets)/T*12.0
        growth = math.prod(1+r for r in rets)
        cagr = growth**(12.0/T)-1.0
        assets.append({
            "ticker": t, "sourceTicker": meta["sourceTicker"], "name": meta["name"],
            "shortName": meta["shortName"], "sector": meta["sector"],
            "assetClass": meta["assetClass"], "currency": meta["currency"],
            "lotSize": meta["lotSize"], "price": round(ref_price[t], 4),
            "priceDate": "2026-11-30",
            "expectedReturn": round(arith_ann, 6), "cagr": round(cagr, 6),
            "volatility": round(math.sqrt(max(1e-8, shrink_cov[idx][idx])), 6),
            "factors": meta["factors"], "stressShocks": meta["stressShocks"],
            "monthlyReturns": [round(r, 6) for r in rets],
        })
    return {
        "pipelineAudit": {
            "source": "Yahoo Finance chart API (monthly close/adjclose; TWD=X for USD/TWD)",
            "sourceFile": "data/raw_historical_prices.csv",
            "retrievedAt": RETRIEVED_AT,
            "dateRange": f"{START_MONTH} ~ {END_MONTH}",
            "returnRange": "2020-08 ~ 2026-11",
            "periods": T, "assetCount": n, "totalRawRows": len(raw_rows),
            "dedupRemoved": dedup, "formatNormalized": format_fixed,
            "missingFilled": 0, "missingInCommonSample": missing,
            "outliersWinsorizedForCovariance": clipped_total,
            "returnBasis": "TWD adjusted-close monthly returns (USD assets converted at month-end USD/TWD)",
            "referencePriceDate": "2026-11-30",
            "usdTwdRate": round(fx_by_month[END_MONTH], 4),
            "shrinkageMethod": "Ledoit-Wolf-inspired diagonal shrinkage (delta=0.20) on 2.5%/97.5% winsorized returns; raw returns retained for backtest/MDD",
            "generatedAt": datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S UTC"),
        },
        "returnDates": months[1:],
        "shrinkageCorrMatrix": shrink_corr,
        "shrinkageCovMatrix": shrink_cov,
        "assets": assets,
    }

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--input", default=RAW_CSV_PATH)
    ap.add_argument("--fetch", action="store_true", help="由 Yahoo Finance 重新擷取 raw CSV")
    args = ap.parse_args()
    if args.fetch:
        print(f"Fetched {fetch_raw_csv(args.input)} rows -> {args.input}")
    if not os.path.exists(args.input):
        raise SystemExit("raw CSV 不存在；請先執行 python3 scripts/data_pipeline.py --fetch")
    dataset = run_pipeline(args.input)
    os.makedirs(DATA_DIR, exist_ok=True); os.makedirs(JS_DIR, exist_ok=True)
    with open(CLEAN_JSON_PATH, "w", encoding="utf-8") as f:
        json.dump(dataset, f, ensure_ascii=False, indent=2)
    with open(EMPIRICAL_JS_PATH, "w", encoding="utf-8") as f:
        f.write("// Auto-generated by scripts/data_pipeline.py from Yahoo Finance monthly data — DO NOT EDIT MANUALLY\n")
        f.write("export const EMPIRICAL_DATASET = ")
        json.dump(dataset, f, ensure_ascii=False, indent=2)
        f.write(";\n")
    a = dataset["pipelineAudit"]
    print(f"Pipeline OK: {a['assetCount']} assets x {a['periods']} monthly returns ({a['returnRange']})")
    print(f"Audit: raw={a['totalRawRows']}, dedup={a['dedupRemoved']}, format={a['formatNormalized']}, missingFilled={a['missingFilled']}, winsorizedForCov={a['outliersWinsorizedForCovariance']}, USD/TWD={a['usdTwdRate']}")

if __name__ == "__main__":
    main()
