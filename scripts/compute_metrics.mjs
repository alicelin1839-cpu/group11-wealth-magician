// 由新版網站同一套量化引擎產出提案/PPT 指標，避免文件與網站數字不一致。
import { writeFileSync } from 'node:fs';
import { ASSET_MAP, PRESET_RECIPES, DEFAULT_RISK_FREE_RATE, PIPELINE_AUDIT } from '../js/assets-data.js';
import { runMarkowitzAnalysis, computeTurnover } from '../js/markowitz.js';
import { computeEmpiricalBacktest, computePortfolioMetrics, normalizeWeights } from '../js/quant-engine.js';
import { runAllStressTests } from '../js/stress-test.js';
import { computeBusinessModelFinOps } from '../js/workflow-business.js';
import { computeRiskAttribution } from '../js/xai-guardrails.js';

const round = (x, d = 6) => (x == null ? null : Number(x.toFixed(d)));

function modelRow(recipeAssets, currentWeights, label, assets, weights) {
  const bt = computeEmpiricalBacktest(assets, weights, DEFAULT_RISK_FREE_RATE);
  const m = computePortfolioMetrics(assets, weights, DEFAULT_RISK_FREE_RATE);
  const sameUniverse = assets.length === recipeAssets.length && assets.every((a, i) => a.ticker === recipeAssets[i].ticker);
  const crisisResults = runAllStressTests(assets, weights, 1000000);

  return {
    label,
    weights: Object.fromEntries(assets.map((a, i) => [a.ticker, round(normalizeWeights(weights)[i])])),
    arithmeticAnnualReturn: round(m.expectedReturn),
    cagr: round(bt.cagr),
    volatility: round(m.volatility),
    sharpeRatio: round(m.sharpeRatio),
    sortinoRatio: round(bt.sortinoRatio),
    calmarRatio: round(bt.calmarRatio),
    maxDrawdown: round(bt.maxDrawdown),
    turnoverFromCurrent: sameUniverse ? round(computeTurnover(currentWeights, weights)) : null,
    crisisBacktests: Object.fromEntries(
      crisisResults.map((s) => [
        s.scenario.id,
        {
          available: s.available,
          period: s.scenario.period,
          portfolioMaxDrawdown: round(s.portfolioMaxDrawdown),
          marketMaxDrawdown: round(s.marketMaxDrawdown),
          excludedTickers: s.excludedTickers,
        },
      ])
    ),
  };
}

const recipes = {};
for (const recipe of PRESET_RECIPES) {
  const assets = recipe.holdings.map((h) => ASSET_MAP[h.ticker]);
  const weights = normalizeWeights(recipe.holdings.map((h) => h.weight));
  const analysis = runMarkowitzAnalysis(assets, weights, DEFAULT_RISK_FREE_RATE, { maxWeightCap: 0.4 });
  const benchAssets = [ASSET_MAP['0050.TW'], ASSET_MAP['SPY']];
  const metrics = computePortfolioMetrics(assets, weights, DEFAULT_RISK_FREE_RATE);
  const attribution = computeRiskAttribution(assets, weights, metrics.covMatrix, metrics.corrMatrix);

  recipes[recipe.id] = {
    name: recipe.name,
    description: recipe.description,
    holdings: recipe.holdings,
    models: [
      modelRow(assets, weights, '目前自選配比', assets, weights),
      modelRow(assets, weights, '1/N 等權重配置', assets, assets.map(() => 1 / assets.length)),
      modelRow(assets, weights, '台美大盤基準 (50% 0050 + 50% SPY)', benchAssets, [0.5, 0.5]),
      modelRow(assets, weights, 'Max Sharpe 黃金配比（單檔上限40%）', assets, analysis.maxSharpe.weights),
      modelRow(assets, weights, 'Min Vol 安穩低波配比（單檔上限40%）', assets, analysis.minVol.weights),
    ],
    xaiRiskAttributionCurrent: attribution.map((a) => ({
      ticker: a.ticker,
      shortName: a.shortName,
      weight: round(a.capitalWeight),
      riskContribution: round(a.riskContribution),
    })),
    correlationMatrixShrunk: metrics.corrMatrix,
    tickers: assets.map((a) => a.ticker),
  };
}

const finops = {
  conservative: computeBusinessModelFinOps({
    mau: 2000,
    proConversionPct: 1.5,
    brokerConversionPct: 0.3,
    brokerCpaTwd: 400,
    cacTwd: 300,
    retentionMonths: 6,
  }),
  base: computeBusinessModelFinOps(),
};

const out = {
  generatedFrom: 'scripts/compute_metrics.mjs using the same JS quant engine as the website',
  dataAudit: PIPELINE_AUDIT,
  assumptions: {
    riskFreeRate: DEFAULT_RISK_FREE_RATE,
    maxWeightCap: 0.4,
    rebalancing: 'monthly fixed-weight empirical backtest; no transaction costs/taxes in NAV',
    crisisBacktest: 'empirical monthly adjusted-close returns from data/crisis_windows.json; unlisted assets excluded and weights re-normalized',
  },
  recipes,
  finops,
};

writeFileSync(new URL('../data/metrics.json', import.meta.url), JSON.stringify(out, null, 2) + '\n');

const rows = [
  [
    'recipe',
    'model',
    'arithmetic_annual_return',
    'cagr',
    'volatility',
    'sharpe',
    'sortino',
    'calmar',
    'max_drawdown',
    'turnover_from_current',
    'crisis_2008_mdd',
    'crisis_2020_mdd',
    'crisis_2022_mdd',
    'weights_json',
  ],
];
for (const [id, r] of Object.entries(recipes)) {
  for (const m of r.models) {
    rows.push([
      id,
      m.label,
      m.arithmeticAnnualReturn,
      m.cagr,
      m.volatility,
      m.sharpeRatio,
      m.sortinoRatio,
      m.calmarRatio,
      m.maxDrawdown,
      m.turnoverFromCurrent ?? '',
      m.crisisBacktests.crisis2008?.portfolioMaxDrawdown ?? '',
      m.crisisBacktests.covid2020?.portfolioMaxDrawdown ?? '',
      m.crisisBacktests.rateHike2022?.portfolioMaxDrawdown ?? '',
      JSON.stringify(m.weights),
    ]);
  }
}
const csv = rows.map((r) => r.map((v) => `"${String(v).replaceAll('"', '""')}"`).join(',')).join('\n') + '\n';
writeFileSync(new URL('../data/metrics.csv', import.meta.url), csv);
console.log(JSON.stringify({ balanced: recipes.balanced_defense.models, ai: recipes.default_pdf.models, finops }, null, 2));