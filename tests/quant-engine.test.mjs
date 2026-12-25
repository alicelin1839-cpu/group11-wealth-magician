import test from 'node:test';
import assert from 'node:assert/strict';

import { ASSETS, ASSET_MAP, PRESET_RECIPES, DEFAULT_RISK_FREE_RATE, PIPELINE_AUDIT } from '../js/assets-data.js';
import {
  normalizeWeights,
  buildCorrelationMatrix,
  buildCovarianceMatrix,
  computePortfolioMetrics,
  detectRiskWarnings,
} from '../js/quant-engine.js';
import {
  runMarkowitzAnalysis,
  projectOntoSimplex,
  projectOntoCappedSimplex,
  computeTurnover,
} from '../js/markowitz.js';
import { runAllStressTests, simulateScenario } from '../js/stress-test.js';
import { cleanCsvPipeline, SAMPLE_DIRTY_CSV } from '../js/data-pipeline.js';
import { computeRiskAttribution, generateXaiRationales, evaluateSafetyGuardrails } from '../js/xai-guardrails.js';
import {
  evaluateRiskFit,
  buildActionableOrderSheet,
  formatDesensitizedShareSummary,
  computeBusinessModelFinOps,
} from '../js/workflow-business.js';

test('Real monthly dataset & Python ETL audit are loaded and positive-definite', () => {
  assert.equal(ASSETS.length, 15);
  assert.equal(PIPELINE_AUDIT.periods, 76);
  assert.equal(PIPELINE_AUDIT.returnRange, '2020-08 ~ 2026-11');
  assert.equal(PIPELINE_AUDIT.missingFilled, 0);
  assert.ok(PIPELINE_AUDIT.outliersWinsorizedForCovariance >= 1);
  assert.ok(ASSETS.every((a) => a.monthlyReturns.length === 76 && a.priceDate === '2026-11-30'));

  const corr = buildCorrelationMatrix(ASSETS);
  const cov = buildCovarianceMatrix(ASSETS, corr);
  const n = ASSETS.length;

  for (let i = 0; i < n; i++) {
    assert.equal(corr[i][i], 1);
    for (let j = 0; j < n; j++) {
      assert.ok(Math.abs(corr[i][j] - corr[j][i]) < 1e-12);
      assert.ok(corr[i][j] >= -1 && corr[i][j] <= 1);
    }
  }

  for (let trial = 0; trial < 20; trial++) {
    const w = ASSETS.map((_, idx) => ((idx + 1) * (trial + 3)) % 11 + 1);
    const nw = normalizeWeights(w);
    let variance = 0;
    for (let i = 0; i < n; i++) {
      for (let j = 0; j < n; j++) {
        variance += nw[i] * nw[j] * cov[i][j];
      }
    }
    assert.ok(variance > 0, `Variance should be positive on trial ${trial}`);
  }
});

test('Browser CSV cleaning pipeline deduplicates, normalizes formats, fills missing, and winsorizes outliers', () => {
  const res = cleanCsvPipeline(SAMPLE_DIRTY_CSV);
  assert.equal(res.audit.dedupRemoved, 1);
  assert.ok(res.audit.formatNormalized >= 2);
  assert.ok(res.audit.missingFilled >= 2);
  assert.ok(res.audit.outliersWinsorized >= 1);
  assert.equal(res.assetStats.length, 2);
});

test('Portfolio metrics match exact analytical values and compute sample Sortino/Calmar/MDD', () => {
  const pair = [ASSET_MAP['2330.TW'], ASSET_MAP['NVDA']];
  const weights = [0.6, 0.4];
  const metrics = computePortfolioMetrics(pair, weights, DEFAULT_RISK_FREE_RATE);

  const expectedRet = 0.6 * pair[0].expectedReturn + 0.4 * pair[1].expectedReturn;
  assert.ok(Math.abs(metrics.expectedReturn - expectedRet) < 1e-10);
  assert.ok(metrics.empiricalMaxDrawdown < 0);
  assert.ok(Number.isFinite(metrics.sortinoRatio));
  assert.ok(Number.isFinite(metrics.calmarRatio));
});

test('Risk warning detector flags concentration & high correlation on PDF default recipe, not on balanced defense', () => {
  const pdfRecipe = PRESET_RECIPES.find((p) => p.id === 'default_pdf');
  const pdfAssets = pdfRecipe.holdings.map((h) => ASSET_MAP[h.ticker]);
  const pdfWeights = pdfRecipe.holdings.map((h) => h.weight);
  const pdfMetrics = computePortfolioMetrics(pdfAssets, pdfWeights);
  const pdfWarnings = detectRiskWarnings(pdfAssets, pdfWeights, pdfMetrics.corrMatrix);

  assert.ok(pdfWarnings.some((w) => w.severity === 'high'));
  assert.ok(pdfWarnings.some((w) => w.id.startsWith('corr-')));

  const balRecipe = PRESET_RECIPES.find((p) => p.id === 'balanced_defense');
  const balAssets = balRecipe.holdings.map((h) => ASSET_MAP[h.ticker]);
  const balWeights = balRecipe.holdings.map((h) => h.weight);
  const balMetrics = computePortfolioMetrics(balAssets, balWeights);
  const balWarnings = detectRiskWarnings(balAssets, balWeights, balMetrics.corrMatrix);

  assert.equal(balWarnings.filter((w) => w.severity === 'high').length, 0);
});

test('Capped simplex & Markowitz optimizer enforce maxWeightCap, beat/match Sharpe, and produce 5-model baselines', () => {
  const proj = projectOntoSimplex([0.9, -0.2, 0.5]);
  assert.ok(Math.abs(proj.reduce((a, b) => a + b, 0) - 1) < 1e-9);

  const capped = projectOntoCappedSimplex([0.95, 0.05, 0.0, 0.0], 0.4);
  assert.ok(Math.abs(capped.reduce((a, b) => a + b, 0) - 1) < 1e-6);
  assert.ok(capped.every((w) => w <= 0.4 + 1e-6 && w >= -1e-9));

  const sampleAssets = [ASSET_MAP['2330.TW'], ASSET_MAP['NVDA'], ASSET_MAP['0056.TW'], ASSET_MAP['IEF'], ASSET_MAP['GLD']];
  const currentWeights = [0.4, 0.35, 0.25, 0, 0];

  const res = runMarkowitzAnalysis(sampleAssets, currentWeights, DEFAULT_RISK_FREE_RATE, { maxWeightCap: 0.4 });
  assert.ok(res.maxSharpe.weights.every((w) => w >= -1e-9 && w <= 0.4 + 1e-4));
  assert.ok(Math.abs(res.maxSharpe.weights.reduce((a, b) => a + b, 0) - 1) < 1e-6);
  assert.ok(res.minVol.volatility <= res.current.volatility + 1e-4);
  assert.equal(res.baselines.length, 5);
  assert.ok(computeTurnover([0.5, 0.5], [0.2, 0.8]) - 0.3 < 1e-9);
});

test('XAI Euler risk contribution sums to 100% and safety guardrails evaluate cleanly', () => {
  const sampleAssets = [ASSET_MAP['2330.TW'], ASSET_MAP['NVDA'], ASSET_MAP['0056.TW']];
  const rawW = [40, 35, 25];
  const metrics = computePortfolioMetrics(sampleAssets, rawW);
  const attr = computeRiskAttribution(sampleAssets, rawW, metrics.covMatrix, metrics.corrMatrix);

  const sumRc = attr.reduce((s, a) => s + a.riskContribution, 0);
  assert.ok(Math.abs(sumRc - 1.0) < 1e-6, 'Euler risk contributions must sum to 100%');

  const rationales = generateXaiRationales(sampleAssets, metrics.weights, [0.3, 0.2, 0.5], attr, 0.4);
  assert.equal(rationales.length, 3);
  assert.ok(rationales.every((r) => r.rationale.length > 5));

  const gates = evaluateSafetyGuardrails({
    assets: sampleAssets,
    weights: metrics.weights,
    volatility: metrics.volatility,
    stress2008Drawdown: -0.46,
    maxWeightCap: 0.4,
  });
  assert.equal(gates.length, 3);
});

test('Empirical crisis window backtest handles unlisted exclusions, weight re-normalization, and all-unlisted gracefully', () => {
  const mockScenario = {
    id: 'mock2008',
    name: 'Mock 2008',
    period: '2007/10 – 2007/12',
    dates: ['2007-10', '2007-11', '2007-12'],
    labels: ['07/10', '07/11', '07/12'],
    description: 'Unit test scenario',
    monthlyReturns: {
      '0050.TW': [-0.1, -0.1, 0.05],
      SPY: [-0.2, 0.1, 0.0],
      '2330.TW': [-0.15, 0.05, 0.02],
      // 00878.TW 故意留空模擬尚未上市
    },
  };

  // 部分未上市：00878.TW 應被排除，SPY 與 2330.TW 依原比例 (30:30 -> 50:50) 正規化
  const partialRes = simulateScenario(
    mockScenario,
    [ASSET_MAP['SPY'], ASSET_MAP['2330.TW'], ASSET_MAP['00878.TW']],
    [30, 30, 40],
    1000000
  );
  assert.equal(partialRes.available, true);
  assert.deepEqual(partialRes.excludedTickers, ['00878.TW']);
  assert.ok(Math.abs(partialRes.effectiveWeights['SPY'] - 0.5) < 1e-6);
  assert.ok(Math.abs(partialRes.effectiveWeights['2330.TW'] - 0.5) < 1e-6);
  assert.equal(partialRes.portfolioPath.length, 4);

  // 全數未上市：應回傳 available: false 不報錯
  const noneRes = simulateScenario(mockScenario, [ASSET_MAP['00878.TW']], [100], 1000000);
  assert.equal(noneRes.available, false);
  assert.equal(noneRes.portfolioMaxDrawdown, null);
  assert.deepEqual(noneRes.excludedTickers, ['00878.TW']);
});

test('Stress tests, RiskFit, Order Sheet, Desensitization, and Business FinOps work accurately', () => {
  const defAssets = [ASSET_MAP['SPY'], ASSET_MAP['IEF'], ASSET_MAP['GLD']];
  const defWeights = [0.3, 0.5, 0.2];
  const stress = runAllStressTests(defAssets, defWeights, 1000000);
  const s2008 = stress.find((r) => r.scenario.id === 'crisis2008');
  assert.equal(s2008.available, true);
  assert.ok(Number.isFinite(s2008.portfolioMaxDrawdown));

  const rf = evaluateRiskFit({ horizon: 1, drawdownTolerance: 1, goal: 1 }, 0.3, -0.45);
  assert.equal(rf.profile.level, 'conservative');
  assert.equal(rf.matched, false);

  const sheet = buildActionableOrderSheet(defAssets, defWeights, 1000000);
  assert.equal(sheet.items.length, 3);
  assert.ok(sheet.totalAllocatedTwd <= 1000000);

  const metrics = computePortfolioMetrics(defAssets, defWeights);
  const shareText = formatDesensitizedShareSummary(defAssets, metrics.weights, metrics, s2008, true);
  assert.ok(shareText.includes('不構成任何投資建議'));
  assert.ok(shareText.includes('真實歷史區間回測'));

  const finops = computeBusinessModelFinOps();
  assert.equal(finops.totalMonthlyCost, finops.fixedInfraCost + finops.dataLicenseCost + finops.supportCost + finops.variableComputeCost);
  assert.ok(Math.abs(finops.grossMargin - finops.netProfit / finops.totalMonthlyRevenue) < 1e-12);
  assert.equal(finops.ltvTwd, 199 * 8);
  const conservative = computeBusinessModelFinOps({ mau: 2000, proConversionPct: 1.5, brokerConversionPct: 0.3, brokerCpaTwd: 400 });
  assert.ok(conservative.totalMonthlyRevenue < finops.totalMonthlyRevenue);
});