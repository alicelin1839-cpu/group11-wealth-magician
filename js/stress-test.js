import { CRISIS_WINDOWS_DATASET } from './crisis-windows-data.js';
import { normalizeWeights } from './quant-engine.js';

/**
 * 模組四：真實歷史區間回測 (Empirical Crisis Window Backtest)
 * 讀取由 scripts/data_pipeline.py 產生之真實歷史新台幣月報酬（2007-01 起），
 * 計算固定權重、每月再平衡之淨值走勢與最大回撤（MDD），並與基準組合（50% 0050.TW + 50% SPY）對比。
 */
export const STRESS_SCENARIOS = [
  CRISIS_WINDOWS_DATASET.windows.crisis2008,
  CRISIS_WINDOWS_DATASET.windows.covid2020,
  CRISIS_WINDOWS_DATASET.windows.rateHike2022,
];

function computeMaxDrawdown(values) {
  if (!values || values.length === 0) return 0;
  let peak = values[0];
  let maxDd = 0;
  for (let i = 1; i < values.length; i++) {
    if (values[i] > peak) peak = values[i];
    const dd = (values[i] - peak) / peak;
    if (dd < maxDd) maxDd = dd;
  }
  return maxDd;
}

function buildNavPath(monthlyReturnsList, weights) {
  if (!monthlyReturnsList || monthlyReturnsList.length === 0) return [100];
  const T = monthlyReturnsList[0].length;
  const path = [100];
  let nav = 100;
  for (let t = 0; t < T; t++) {
    let portRet = 0;
    for (let i = 0; i < monthlyReturnsList.length; i++) {
      portRet += weights[i] * monthlyReturnsList[i][t];
    }
    nav *= 1 + portRet;
    path.push(Number(nav.toFixed(4)));
  }
  return path;
}

/**
 * 以真實歷史月報酬回測單一危機區間對投資組合的影響
 * - 若組合包含尚未上市之標的，自動排除並將剩餘已上市標的權重正規化至 100%
 * - 若所有標的於該期間皆尚未上市，回傳 available: false 之友善狀態
 */
export function simulateScenario(scenario, assets, rawWeights, investmentAmount = 1000000) {
  const weights = normalizeWeights(rawWeights);
  const returnsMap = scenario.monthlyReturns || {};
  const T = scenario.dates ? scenario.dates.length : 0;

  // 基準組合：50% 0050.TW + 50% SPY
  const benchTickers = ['0050.TW', 'SPY'].filter((t) => Array.isArray(returnsMap[t]) && returnsMap[t].length === T);
  const benchWeights = benchTickers.length > 0 ? benchTickers.map(() => 1 / benchTickers.length) : [];
  const marketPath = benchTickers.length > 0
    ? buildNavPath(benchTickers.map((t) => returnsMap[t]), benchWeights)
    : Array(T + 1).fill(100);
  const marketMaxDrawdown = computeMaxDrawdown(marketPath);

  const includedAssets = [];
  const includedRawWeights = [];
  const excludedTickers = [];

  for (let i = 0; i < assets.length; i++) {
    const asset = assets[i];
    const series = returnsMap[asset.ticker];
    if (Array.isArray(series) && series.length === T && series.every((v) => Number.isFinite(v))) {
      includedAssets.push({ asset, series });
      includedRawWeights.push(weights[i]);
    } else {
      excludedTickers.push(asset.ticker);
    }
  }

  // 所有選擇的標的於該區間皆尚未上市
  if (includedAssets.length === 0) {
    return {
      scenario,
      available: false,
      marketPath,
      portfolioPath: [],
      marketMaxDrawdown,
      portfolioMaxDrawdown: null,
      bufferVsMarket: null,
      estimatedLossAmount: null,
      estimatedMarketLossAmount: Math.round(investmentAmount * Math.abs(marketMaxDrawdown)),
      savedAmount: null,
      includedTickers: [],
      excludedTickers,
      effectiveWeights: {},
      riskLevel: 'unavailable',
      riskBadge: '無法回測',
      riskExplanation: `您所選的標的全部於「${scenario.name}」（${scenario.period}）尚未上市，無法進行該區間的真實歷史回測。`,
    };
  }

  const renormalizedWeights = normalizeWeights(includedRawWeights);
  const portfolioPath = buildNavPath(
    includedAssets.map((x) => x.series),
    renormalizedWeights
  );

  const portfolioMaxDrawdown = computeMaxDrawdown(portfolioPath);
  const bufferVsMarket = portfolioMaxDrawdown - marketMaxDrawdown;
  const estimatedLossAmount = Math.round(investmentAmount * Math.abs(portfolioMaxDrawdown));
  const estimatedMarketLossAmount = Math.round(investmentAmount * Math.abs(marketMaxDrawdown));
  const savedAmount = estimatedMarketLossAmount - estimatedLossAmount;

  const effectiveWeights = Object.fromEntries(
    includedAssets.map((x, idx) => [x.asset.ticker, Number(renormalizedWeights[idx].toFixed(6))])
  );

  let riskLevel = 'moderate';
  let riskBadge = '風險適中';
  let riskExplanation = '您的配置在該次真實歷史回測中回撤與大盤基準（0050+SPY）相近，建議確認自身能否承受此波帳面波動。';

  if (bufferVsMarket >= 0.1) {
    riskLevel = 'protected';
    riskBadge = '防護力優異';
    riskExplanation = `抗跌效果顯著！相較基準（50% 0050 + 50% SPY）回撤 ${(marketMaxDrawdown * 100).toFixed(1)}%，您的組合僅回撤 ${(portfolioMaxDrawdown * 100).toFixed(1)}%。`;
  } else if (portfolioMaxDrawdown <= -0.45) {
    riskLevel = 'severe';
    riskBadge = '劇烈回撤警示';
    riskExplanation = `真實歷史區間最大回撤達 ${(Math.abs(portfolioMaxDrawdown) * 100).toFixed(1)}%（約損失 NT$ ${estimatedLossAmount.toLocaleString()}），建議加入債券或黃金降低尾部風險。`;
  }

  return {
    scenario,
    available: true,
    marketPath,
    portfolioPath,
    marketMaxDrawdown,
    portfolioMaxDrawdown,
    bufferVsMarket,
    estimatedLossAmount,
    estimatedMarketLossAmount,
    savedAmount,
    includedTickers: includedAssets.map((x) => x.asset.ticker),
    excludedTickers,
    effectiveWeights,
    riskLevel,
    riskBadge,
    riskExplanation,
  };
}

export function runAllStressTests(assets, rawWeights, investmentAmount = 1000000) {
  return STRESS_SCENARIOS.map((s) => simulateScenario(s, assets, rawWeights, investmentAmount));
}