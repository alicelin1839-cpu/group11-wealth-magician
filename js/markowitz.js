import { ASSET_MAP, DEFAULT_RISK_FREE_RATE } from './assets-data.js';
import {
  buildCorrelationMatrix,
  buildCovarianceMatrix,
  computeEmpiricalBacktest,
  normalizeWeights,
} from './quant-engine.js';

/**
 * 歐幾里得投影至機率單體 {w >= 0, sum(w) = 1}
 */
export function projectOntoSimplex(v) {
  const n = v.length;
  if (n === 0) return [];
  const u = [...v].sort((a, b) => b - a);
  let cssv = 0;
  let rho = -1;
  for (let i = 0; i < n; i++) {
    cssv += u[i];
    const t = (cssv - 1) / (i + 1);
    if (u[i] - t > 0) rho = i;
  }
  let sumSelected = 0;
  for (let i = 0; i <= rho; i++) sumSelected += u[i];
  const theta = (sumSelected - 1) / (rho + 1);
  return v.map((x) => Math.max(0, x - theta));
}

/**
 * 含單一標的集中度上限之箱型單體投影 {0 <= w_i <= maxCap, sum(w) = 1}
 * 安全閘門：避免 AI 在極端情況下單押 100% 單一標的
 */
export function projectOntoCappedSimplex(v, maxCap = 1.0) {
  const n = v.length;
  if (n === 0) return [];
  if (maxCap >= 0.9999) return projectOntoSimplex(v);

  const effCap = Math.min(1.0, Math.max(maxCap, 1 / n + 1e-4));
  let lo = Math.min(...v) - effCap - 1;
  let hi = Math.max(...v) + 1;

  for (let iter = 0; iter < 50; iter++) {
    const mid = 0.5 * (lo + hi);
    let s = 0;
    for (let i = 0; i < n; i++) {
      s += Math.max(0, Math.min(effCap, v[i] - mid));
    }
    if (s > 1) lo = mid;
    else hi = mid;
  }
  const theta = 0.5 * (lo + hi);
  const raw = v.map((x) => Math.max(0, Math.min(effCap, x - theta)));
  const sum = raw.reduce((a, b) => a + b, 0);
  return sum > 1e-12 ? raw.map((x) => x / sum) : Array(n).fill(1 / n);
}

function evalPortfolio(weights, mu, cov, riskFreeRate) {
  const n = weights.length;
  let ret = 0;
  for (let i = 0; i < n; i++) ret += weights[i] * mu[i];
  let variance = 0;
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < n; j++) variance += weights[i] * weights[j] * cov[i][j];
  }
  const vol = Math.sqrt(Math.max(1e-12, variance));
  const sharpe = (ret - riskFreeRate) / vol;
  return { weights, expectedReturn: ret, volatility: vol, sharpeRatio: sharpe };
}

function matVec(cov, w) {
  const n = w.length;
  const out = new Array(n).fill(0);
  for (let i = 0; i < n; i++) {
    let s = 0;
    for (let j = 0; j < n; j++) s += cov[i][j] * w[j];
    out[i] = s;
  }
  return out;
}

export function computeTurnover(weightsA, weightsB) {
  let absDiff = 0;
  for (let i = 0; i < weightsA.length; i++) {
    absDiff += Math.abs((weightsA[i] || 0) - (weightsB[i] || 0));
  }
  return 0.5 * absDiff;
}

/**
 * 求解最小波動度組合 (支援單一標的上限閘門)
 */
export function optimizeMinVolatility(assets, covMatrix, maxCap = 1.0) {
  const n = assets.length;
  if (n === 0) return null;
  const mu = assets.map((a) => a.expectedReturn);
  if (n === 1) return evalPortfolio([1], mu, covMatrix, DEFAULT_RISK_FREE_RATE);

  let w = new Array(n).fill(1 / n);
  for (let iter = 0; iter < 500; iter++) {
    const grad = matVec(covMatrix, w);
    const step = 0.8 / Math.sqrt(iter + 1);
    w = projectOntoCappedSimplex(
      w.map((wi, i) => wi - step * grad[i]),
      maxCap
    );
  }
  return evalPortfolio(w, mu, covMatrix, DEFAULT_RISK_FREE_RATE);
}

/**
 * 多起點投影梯度上升法求解最大夏普值組合 (支援單一標的上限閘門)
 */
export function optimizeMaxSharpe(assets, covMatrix, riskFreeRate = DEFAULT_RISK_FREE_RATE, extraStarts = [], maxCap = 1.0) {
  const n = assets.length;
  if (n === 0) return null;
  const mu = assets.map((a) => a.expectedReturn);
  if (n === 1) return evalPortfolio([1], mu, covMatrix, riskFreeRate);

  const starts = [new Array(n).fill(1 / n), ...extraStarts.map((s) => projectOntoCappedSimplex(s, maxCap))];

  let maxRetIdx = 0;
  for (let i = 1; i < n; i++) {
    if (mu[i] > mu[maxRetIdx]) maxRetIdx = i;
  }
  const highRetStart = new Array(n).fill(0.05 / (n - 1));
  highRetStart[maxRetIdx] = 0.95;
  starts.push(projectOntoCappedSimplex(highRetStart, maxCap));

  const minVol = optimizeMinVolatility(assets, covMatrix, maxCap);
  if (minVol) starts.push(minVol.weights);

  let best = null;
  for (const startW of starts) {
    let w = projectOntoCappedSimplex(normalizeWeights(startW), maxCap);
    let current = evalPortfolio(w, mu, covMatrix, riskFreeRate);

    for (let iter = 0; iter < 400; iter++) {
      const sigmaW = matVec(covMatrix, w);
      const vol = current.volatility;
      const excessRet = current.expectedReturn - riskFreeRate;
      const grad = new Array(n);
      const denom = vol * vol;
      for (let i = 0; i < n; i++) {
        grad[i] = (mu[i] * vol - (excessRet * sigmaW[i]) / vol) / denom;
      }

      let step = 0.5;
      let accepted = false;
      for (let ls = 0; ls < 12; ls++) {
        const candidate = projectOntoCappedSimplex(
          w.map((wi, i) => wi + step * grad[i]),
          maxCap
        );
        const next = evalPortfolio(candidate, mu, covMatrix, riskFreeRate);
        if (next.sharpeRatio > current.sharpeRatio + 1e-10) {
          w = candidate;
          current = next;
          accepted = true;
          break;
        }
        step *= 0.5;
      }
      if (!accepted) break;
    }

    if (!best || current.sharpeRatio > best.sharpeRatio) best = current;
  }
  return best;
}

function createSeededRng(seedStr) {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < seedStr.length; i++) {
    h ^= seedStr.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return function () {
    h += 0x6d2b79f5;
    let t = Math.imul(h ^ (h >>> 15), 1 | h);
    t ^= t + Math.imul(t ^ (t >>> 7), 61 | t);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function generateMonteCarloCloud(assets, covMatrix, riskFreeRate = DEFAULT_RISK_FREE_RATE, count = 300) {
  const n = assets.length;
  if (n < 2) return [];
  const mu = assets.map((a) => a.expectedReturn);
  const rng = createSeededRng(assets.map((a) => a.ticker).join('|'));
  const cloud = [];

  for (let s = 0; s < count; s++) {
    const raw = new Array(n);
    const power = s % 3 === 0 ? 2.2 : s % 3 === 1 ? 1.0 : 0.6;
    for (let i = 0; i < n; i++) {
      raw[i] = Math.pow(-Math.log(Math.max(1e-9, rng())), power);
    }
    const w = normalizeWeights(raw);
    cloud.push(evalPortfolio(w, mu, covMatrix, riskFreeRate));
  }
  return cloud;
}

export function computeEfficientFrontier(assets, covMatrix, riskFreeRate = DEFAULT_RISK_FREE_RATE, numPoints = 26, maxCap = 1.0) {
  const n = assets.length;
  if (n === 0) return [];
  const mu = assets.map((a) => a.expectedReturn);
  if (n === 1) return [evalPortfolio([1], mu, covMatrix, riskFreeRate)];

  const minVol = optimizeMinVolatility(assets, covMatrix, maxCap);
  const minRet = minVol.expectedReturn;
  // 若有單一標的上限，最高可達報酬為前 k 大標的組合
  const sortedMu = [...mu].sort((a, b) => b - a);
  let rem = 1.0;
  let maxRet = 0;
  const effCap = Math.min(1.0, Math.max(maxCap, 1 / n + 1e-4));
  for (const m of sortedMu) {
    const take = Math.min(rem, effCap);
    maxRet += take * m;
    rem -= take;
    if (rem <= 1e-6) break;
  }

  if (maxRet - minRet < 1e-6) return [minVol];

  const rawPoints = [minVol];
  let prevW = [...minVol.weights];

  for (let k = 1; k < numPoints; k++) {
    const targetRet = minRet + ((maxRet - minRet) * k) / (numPoints - 1);
    let w = [...prevW];
    const penalty = 18.0;

    for (let iter = 0; iter < 420; iter++) {
      const sigmaW = matVec(covMatrix, w);
      let currentRet = 0;
      for (let i = 0; i < n; i++) currentRet += w[i] * mu[i];
      const retDiff = currentRet - targetRet;

      const grad = new Array(n);
      for (let i = 0; i < n; i++) grad[i] = sigmaW[i] + penalty * retDiff * mu[i];
      const step = 0.25 / Math.sqrt(iter + 4);
      w = projectOntoCappedSimplex(
        w.map((wi, i) => wi - step * grad[i]),
        maxCap
      );
    }

    prevW = w;
    rawPoints.push(evalPortfolio(w, mu, covMatrix, riskFreeRate));
  }

  rawPoints.sort((a, b) => a.expectedReturn - b.expectedReturn);
  const frontier = [];
  for (const pt of rawPoints) {
    if (frontier.length === 0) frontier.push(pt);
    else {
      const last = frontier[frontier.length - 1];
      if (pt.volatility >= last.volatility - 1e-4 && pt.expectedReturn > last.expectedReturn + 1e-4) {
        frontier.push(pt);
      }
    }
  }
  return frontier;
}

/**
 * 基準模型對比表 (Baseline Comparison)：
 * 1. 目前自選配比
 * 2. Baseline 1: 1/N 等權重配置
 * 3. Baseline 2: 台美大盤基準 (50% 0050.TW + 50% SPY)
 * 4. AI 主模型: Shrinkage 馬可維茲最大夏普 (含安全閘門)
 * 5. AI 防禦模型: Shrinkage 最小波動度 (含安全閘門)
 */
export function computeBaselineComparison(assets, currentWeights, maxSharpe, minVol, riskFreeRate = DEFAULT_RISK_FREE_RATE) {
  const n = assets.length;
  const corr = buildCorrelationMatrix(assets);
  const cov = buildCovarianceMatrix(assets, corr);
  const mu = assets.map((a) => a.expectedReturn);

  const buildRow = (label, tag, modelAssets, weights, refWeights = null) => {
    const mCorr = modelAssets === assets ? corr : buildCorrelationMatrix(modelAssets);
    const mCov = modelAssets === assets ? cov : buildCovarianceMatrix(modelAssets, mCorr);
    const mMu = modelAssets.map((a) => a.expectedReturn);
    const ev = evalPortfolio(weights, mMu, mCov, riskFreeRate);
    const bt = computeEmpiricalBacktest(modelAssets, weights, riskFreeRate);
    const turnover = refWeights ? computeTurnover(refWeights, weights) : 0;
    return {
      label,
      tag,
      expectedReturn: ev.expectedReturn,
      volatility: ev.volatility,
      sharpeRatio: ev.sharpeRatio,
      sortinoRatio: bt.sortinoRatio,
      empiricalMaxDrawdown: bt.maxDrawdown,
      calmarRatio: bt.calmarRatio,
      turnover,
      frictionCostRate: turnover * 0.00285, // 台美股平均單邊交易摩擦成本 ~0.285%
    };
  };

  const equalW = Array(n).fill(1 / n);
  const benchAssets = [ASSET_MAP['0050.TW'], ASSET_MAP['SPY']].filter(Boolean);
  const benchRow =
    benchAssets.length === 2
      ? buildRow('台美大盤基準 (50/50)', 'Baseline', benchAssets, [0.5, 0.5], null)
      : null;

  const rows = [
    buildRow('目前自選配比', 'User', assets, currentWeights, currentWeights),
    buildRow('1/N 等權重配置', 'Baseline', assets, equalW, currentWeights),
  ];
  if (benchRow) rows.push(benchRow);
  rows.push(
    buildRow('AI 黃金配比 (Max Sharpe)', 'AI Model', assets, maxSharpe.weights, currentWeights),
    buildRow('AI 最低風險 (Min Vol)', 'AI Defense', assets, minVol.weights, currentWeights)
  );
  return rows;
}

/**
 * 模組三主進入點：執行完整馬可維茲最佳化、安全閘門與基準對比分析
 */
export function runMarkowitzAnalysis(assets, rawWeights, riskFreeRate = DEFAULT_RISK_FREE_RATE, options = {}) {
  const n = assets.length;
  if (n === 0) return null;

  const maxWeightCap = options.maxWeightCap ?? 1.0;
  const weights = normalizeWeights(rawWeights);
  const corrMatrix = buildCorrelationMatrix(assets);
  const covMatrix = buildCovarianceMatrix(assets, corrMatrix);
  const mu = assets.map((a) => a.expectedReturn);

  const current = evalPortfolio(weights, mu, covMatrix, riskFreeRate);
  const minVol = optimizeMinVolatility(assets, covMatrix, maxWeightCap);
  const cloud = generateMonteCarloCloud(assets, covMatrix, riskFreeRate, 300);

  let bestCloudStart = weights;
  let bestCloudSharpe = -Infinity;
  for (const pt of cloud) {
    if (pt.sharpeRatio > bestCloudSharpe) {
      bestCloudSharpe = pt.sharpeRatio;
      bestCloudStart = pt.weights;
    }
  }

  const maxSharpe = optimizeMaxSharpe(assets, covMatrix, riskFreeRate, [weights, bestCloudStart], maxWeightCap);
  const frontier = computeEfficientFrontier(assets, covMatrix, riskFreeRate, 26, maxWeightCap);
  const baselines = computeBaselineComparison(assets, weights, maxSharpe, minVol, riskFreeRate);

  return {
    current,
    maxSharpe,
    minVol,
    frontier,
    cloud,
    baselines,
    maxWeightCap,
    deltas: {
      returnDelta: maxSharpe.expectedReturn - current.expectedReturn,
      volDelta: maxSharpe.volatility - current.volatility,
      sharpeDelta: maxSharpe.sharpeRatio - current.sharpeRatio,
    },
  };
}
