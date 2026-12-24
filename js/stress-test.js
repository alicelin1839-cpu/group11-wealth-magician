import { normalizeWeights } from './quant-engine.js';

/**
 * 模組四：歷史情境參數模擬 (Scenario Stress Simulation)
 * 情境跌幅與路徑為寫入程式的假設參數，非當年真實組合回測。
 * normalizedCurve: 0 (起點 100%) 到 1 (谷底最大衝擊)，正值代表反彈或復甦比例
 */
export const STRESS_SCENARIOS = [
  {
    id: 'crisis2008',
    name: '2008 金融海嘯',
    englishName: 'Financial Crisis',
    period: '2007/10 – 2010/06',
    marketMaxDrawdown: -0.5,
    description: '雷曼兄弟倒閉引發全球流動性危機，大盤腰斬 50%，唯高評級美債與黃金發揮強力避險保護。',
    labels: ['07/10', '08/01', '08/04', '08/07', '08/10', '08/12', '09/03', '09/06', '09/09', '09/12', '10/03', '10/06'],
    // 0 -> 1.0 (谷底 -50%) -> 0.45 (逐步修復)
    curve: [0, 0.14, 0.24, 0.42, 0.78, 0.88, 1.0, 0.76, 0.62, 0.52, 0.44, 0.38],
  },
  {
    id: 'covid2020',
    name: '2020 疫情大跌',
    englishName: 'COVID Shock',
    period: '2020/02 – 2020/12',
    marketMaxDrawdown: -0.35,
    description: 'COVID-19 全球封城造成極端恐慌拋售，一個月內暴跌 35%，隨後各國寬鬆救市呈現 V 型反轉。',
    labels: ['20/01', '20/02', '20/03', '20/04', '20/05', '20/06', '20/08', '20/10', '20/12'],
    curve: [0, 0.22, 1.0, 0.58, 0.40, 0.28, 0.08, 0.04, -0.08],
  },
  {
    id: 'rateHike2022',
    name: '2022 暴力升息熊市',
    englishName: 'Rate Hike Bear',
    period: '2022/01 – 2023/06',
    marketMaxDrawdown: -0.25,
    description: '聯準會急速升息對抗通膨，出現罕見「股債雙殺」，科技成長股與長天期美債皆承受顯著回撤。',
    labels: ['22/01', '22/03', '22/05', '22/07', '22/09', '22/10', '22/12', '23/03', '23/06'],
    curve: [0, 0.36, 0.68, 0.52, 0.92, 1.0, 0.84, 0.60, 0.34],
  },
];

function computeMaxDrawdown(values) {
  let peak = values[0];
  let maxDd = 0;
  for (let i = 1; i < values.length; i++) {
    if (values[i] > peak) peak = values[i];
    const dd = (values[i] - peak) / peak;
    if (dd < maxDd) maxDd = dd;
  }
  return maxDd;
}

/**
 * 以假設衝擊參數模擬單一歷史情境對當前投資組合的影響
 */
export function simulateScenario(scenario, assets, rawWeights, investmentAmount = 1000000) {
  const weights = normalizeWeights(rawWeights);
  const steps = scenario.curve.length;

  const marketPath = scenario.curve.map((c) => 100 * (1 + scenario.marketMaxDrawdown * c));
  const portfolioPath = new Array(steps).fill(0);

  for (let t = 0; t < steps; t++) {
    const c = scenario.curve[t];
    let portVal = 0;
    for (let i = 0; i < assets.length; i++) {
      const shock = assets[i].stressShocks[scenario.id] ?? scenario.marketMaxDrawdown;
      // 單一資產價值不可低於 5%
      const assetVal = Math.max(5, 100 * (1 + shock * c));
      portVal += weights[i] * assetVal;
    }
    portfolioPath[t] = portVal;
  }

  const portfolioMaxDrawdown = computeMaxDrawdown(portfolioPath);
  const marketMaxDrawdown = computeMaxDrawdown(marketPath);
  const bufferVsMarket = portfolioMaxDrawdown - marketMaxDrawdown; // 正值代表跌得比大盤少

  const estimatedLossAmount = Math.round(investmentAmount * Math.abs(portfolioMaxDrawdown));
  const estimatedMarketLossAmount = Math.round(investmentAmount * Math.abs(marketMaxDrawdown));
  const savedAmount = estimatedMarketLossAmount - estimatedLossAmount;

  let riskLevel = 'moderate';
  let riskBadge = '風險適中';
  let riskExplanation = '您的配置在該次危機中回撤與大盤相近，建議確認自身能否承受此波帳面虧損。';

  if (bufferVsMarket >= 0.12) {
    riskLevel = 'protected';
    riskBadge = '防護力優異';
    riskExplanation = `抗跌效果顯著！相較大盤最大跌幅 ${(marketMaxDrawdown * 100).toFixed(0)}%，您的沙盒配置僅回撤 ${(portfolioMaxDrawdown * 100).toFixed(1)}%，大幅減輕恐慌拋售壓力。`;
  } else if (portfolioMaxDrawdown <= -0.45) {
    riskLevel = 'severe';
    riskBadge = '劇烈回撤警示';
    riskExplanation = `情境參數下模擬最大虧損達 ${(Math.abs(portfolioMaxDrawdown) * 100).toFixed(1)}%（約損失 NT$ ${estimatedLossAmount.toLocaleString()}），建議加入債券或黃金降低尾部風險。`;
  }

  return {
    scenario,
    marketPath,
    portfolioPath,
    marketMaxDrawdown,
    portfolioMaxDrawdown,
    bufferVsMarket,
    estimatedLossAmount,
    estimatedMarketLossAmount,
    savedAmount,
    riskLevel,
    riskBadge,
    riskExplanation,
  };
}

export function runAllStressTests(assets, rawWeights, investmentAmount = 1000000) {
  return STRESS_SCENARIOS.map((s) => simulateScenario(s, assets, rawWeights, investmentAmount));
}
