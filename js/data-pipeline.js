/**
 * 瀏覽器端資料清洗與稽核模組 (與 scripts/data_pipeline.py 同構)
 * SAMPLE_DIRTY_CSV 僅為清洗功能示範資料，非正式歷史資料；支援使用者上傳自訂 CSV (date,ticker,adj_close)
 */

export const SAMPLE_DIRTY_CSV = `date,ticker,adj_close,currency
2024-01,2330.TW,646.00,TWD
2024-02,2330.TW,690.00,TWD
2024-02,2330.TW,690.00,TWD
2024-03,2330.TW, " $779.00 ",TWD
2024-04,2330.TW,NaN,TWD
2024-05,2330.TW,821.00,TWD
2024-06,2330.TW,2450.00,TWD
2024-07,2330.TW,934.00,TWD
2024-01,NVDA,61.50,USD
2024-02,NVDA,79.10,USD
2024-03,NVDA," $90.35 ",USD
2024-04,NVDA,,USD
2024-05,NVDA,109.60,USD
2024-06,NVDA,123.50,USD
2024-07,NVDA,117.00,USD`;

function parsePrice(raw) {
  if (raw === null || raw === undefined) return { value: null, hadDirtyFormat: false };
  const s0 = String(raw);
  const hadDirtyFormat = /[\$,]/.test(s0) || s0 !== s0.trim();
  const s = s0.trim().replace(/[$,]/g, '').replace(/^NT/i, '').trim();
  if (!s || ['nan', 'null', 'na', 'none', '-'].includes(s.toLowerCase())) {
    return { value: null, hadDirtyFormat };
  }
  const num = Number(s);
  return Number.isFinite(num) && num > 0 ? { value: num, hadDirtyFormat } : { value: null, hadDirtyFormat };
}

function winsorizeArray(arr, lowerQ = 0.05, upperQ = 0.95) {
  if (arr.length < 4) return { values: [...arr], clipped: 0 };
  const sorted = [...arr].sort((a, b) => a - b);
  const effLowQ = arr.length < 15 ? 0.15 : lowerQ;
  const effHighQ = arr.length < 15 ? 0.85 : upperQ;
  const lo = Math.max(-0.35, sorted[Math.max(0, Math.floor(effLowQ * (sorted.length - 1)))]);
  const hi = Math.min(0.35, sorted[Math.min(sorted.length - 1, Math.ceil(effHighQ * (sorted.length - 1)))]);
  let clipped = 0;
  const values = arr.map((v) => {
    if (v < lo) {
      clipped++;
      return lo;
    }
    if (v > hi) {
      clipped++;
      return hi;
    }
    return v;
  });
  return { values, clipped };
}

/**
 * 清洗 CSV 字串並產出稽核報告與年化統計
 */
export function cleanCsvPipeline(csvText) {
  const lines = csvText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length < 2) {
    throw new Error('CSV 至少需包含標題列與一筆資料');
  }

  // 簡易 CSV 列解析 (支援引號內的逗號)
  const parseRow = (line) => {
    const out = [];
    let cur = '';
    let inQuotes = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (ch === '"') {
        inQuotes = !inQuotes;
      } else if (ch === ',' && !inQuotes) {
        out.push(cur);
        cur = '';
      } else {
        cur += ch;
      }
    }
    out.push(cur);
    return out;
  };

  const headers = parseRow(lines[0]).map((h) => h.trim().toLowerCase());
  const dateIdx = headers.indexOf('date');
  const tickerIdx = headers.indexOf('ticker');
  const priceIdx = headers.findIndex((h) => ['adj_close', 'close', 'price'].includes(h));
  if (dateIdx < 0 || tickerIdx < 0 || priceIdx < 0) {
    throw new Error('CSV 欄位需包含 date, ticker, adj_close (或 close/price)');
  }

  let totalRawRows = 0;
  let dedupRemoved = 0;
  let formatNormalized = 0;
  let missingFilled = 0;
  let outliersWinsorized = 0;

  const seen = new Set();
  const grid = new Map();
  const datesSet = new Set();
  const tickersSet = new Set();

  for (let i = 1; i < lines.length; i++) {
    const cols = parseRow(lines[i]);
    totalRawRows++;
    const date = (cols[dateIdx] || '').trim();
    const ticker = (cols[tickerIdx] || '').trim();
    if (!date || !ticker) continue;

    const key = `${date}|${ticker}`;
    if (seen.has(key)) {
      dedupRemoved++;
      continue;
    }
    seen.add(key);
    datesSet.add(date);
    tickersSet.add(ticker);

    const { value, hadDirtyFormat } = parsePrice(cols[priceIdx]);
    if (hadDirtyFormat) formatNormalized++;
    if (!grid.has(ticker)) grid.set(ticker, new Map());
    grid.get(ticker).set(date, value);
  }

  const dates = [...datesSet].sort();
  const tickers = [...tickersSet];
  const assetStats = [];

  for (const ticker of tickers) {
    const tMap = grid.get(ticker);
    const prices = [];
    let lastValid = null;
    for (const d of dates) {
      let p = tMap.get(d) ?? null;
      if (p === null) {
        missingFilled++;
        p = lastValid;
      } else {
        lastValid = p;
      }
      prices.push(p);
    }
    const firstValid = prices.find((x) => x !== null) ?? 100;
    const filled = prices.map((x) => (x === null ? firstValid : x));

    const rets = [];
    for (let k = 1; k < filled.length; k++) {
      rets.push(filled[k] / filled[k - 1] - 1);
    }
    const { values: wRets, clipped } = winsorizeArray(rets);
    outliersWinsorized += clipped;

    const meanM = wRets.length > 0 ? wRets.reduce((s, v) => s + v, 0) / wRets.length : 0;
    const varM =
      wRets.length > 1
        ? wRets.reduce((s, v) => s + (v - meanM) ** 2, 0) / (wRets.length - 1)
        : 0;
    assetStats.push({
      ticker,
      periods: wRets.length,
      latestPrice: filled[filled.length - 1],
      annualReturn: meanM * 12,
      annualVolatility: Math.sqrt(varM * 12),
    });
  }

  return {
    audit: {
      totalRawRows,
      dedupRemoved,
      formatNormalized,
      missingFilled,
      outliersWinsorized,
      dateRange: `${dates[0]} ~ ${dates[dates.length - 1]}`,
      assetCount: tickers.length,
    },
    assetStats,
  };
}
