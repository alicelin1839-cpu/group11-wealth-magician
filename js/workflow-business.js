import { USD_TWD_RATE } from './assets-data.js';
import { normalizeWeights } from './quant-engine.js';

/**
 * 落地執行 Step 1：個人化風險體適能測驗 (RiskFit Check)
 */
export function evaluateRiskFit(answers, portfolioVol, portfolioMdd2008) {
  // answers: { horizon: 1..3, drawdownTolerance: 1..3, goal: 1..3 }
  const score = (answers.horizon || 2) + (answers.drawdownTolerance || 2) + (answers.goal || 2);

  let profile;
  if (score <= 4) {
    profile = {
      level: 'conservative',
      label: '保守防禦型',
      maxVol: 0.14,
      maxMdd: -0.22,
      description: '優先保護本金與降低帳面波動，適合股債黃金均衡或高股息防禦配置。',
      recommendedPresetId: 'balanced_defense',
    };
  } else if (score <= 7) {
    profile = {
      level: 'balanced',
      label: '穩健成長型',
      maxVol: 0.22,
      maxMdd: -0.35,
      description: '兼顧長期資本增值與股災抗跌力，建議以大盤核心搭配 20%–35% 債券緩衝。',
      recommendedPresetId: 'tw_core_income',
    };
  } else {
    profile = {
      level: 'growth',
      label: '積極成長型',
      maxVol: 0.34,
      maxMdd: -0.48,
      description: '能承受較大短期回撤以換取長期高複利，仍建議透過馬可維茲分散單一產業風險。',
      recommendedPresetId: 'default_pdf',
    };
  }

  const volOk = portfolioVol <= profile.maxVol;
  const mddOk = portfolioMdd2008 >= profile.maxMdd;
  const matched = volOk && mddOk;

  let matchMessage = '';
  if (matched) {
    matchMessage = `✓ 目前配方完全符合您的「${profile.label}」風險體適能（組合波動 ${(portfolioVol * 100).toFixed(1)}% ≤ ${(profile.maxVol * 100).toFixed(0)}%）。`;
  } else {
    const issues = [];
    if (!volOk) issues.push(`組合波動 ${(portfolioVol * 100).toFixed(1)}% 高於上限 ${(profile.maxVol * 100).toFixed(0)}%`);
    if (!mddOk) issues.push(`2008 壓力回撤 ${(portfolioMdd2008 * 100).toFixed(1)}% 深於容忍底線 ${(profile.maxMdd * 100).toFixed(0)}%`);
    matchMessage = `⚠ 風險超標提醒：${issues.join('，')}。建議一鍵套用馬可維茲最低風險配比或防禦範例。`;
  }

  return { score, profile, matched, volOk, mddOk, matchMessage };
}

/**
 * 落地執行 Step 2：產出具體進場建議清單 (台股張數/零股 + 美股整股 + 預估手續費)
 */
export function buildActionableOrderSheet(assets, rawWeights, budgetTwd, usdTwdRate = USD_TWD_RATE) {
  const weights = normalizeWeights(rawWeights);
  let totalAllocatedTwd = 0;
  let totalFeeTwd = 0;

  const items = assets.map((asset, i) => {
    const targetTwd = budgetTwd * weights[i];
    const isTw = asset.currency === 'TWD';
    const priceTwd = isTw ? asset.price : asset.price * usdTwdRate;

    let displayOrder = '';
    let exactShares = 0;
    let actualTwd = 0;

    if (isTw) {
      exactShares = Math.floor(targetTwd / priceTwd);
      const lots = Math.floor(exactShares / 1000);
      const oddShares = exactShares % 1000;
      actualTwd = exactShares * priceTwd;
      displayOrder = lots > 0 ? `${lots} 張 ${oddShares > 0 ? `+ ${oddShares} 股` : ''}`.trim() : `${oddShares} 股 (零股)`;
    } else {
      exactShares = Math.floor(targetTwd / priceTwd);
      actualTwd = exactShares * priceTwd;
      displayOrder = `${exactShares} 股 (US)`;
    }

    // 台股電子下單 6 折約 0.0855% (低消 20 元)；美股複委託/券商估算 0.10%
    const estFeeTwd = exactShares > 0 ? Math.max(isTw ? 20 : 30, Math.round(actualTwd * (isTw ? 0.000855 : 0.001))) : 0;
    totalAllocatedTwd += actualTwd;
    totalFeeTwd += estFeeTwd;

    return {
      ticker: asset.ticker,
      shortName: asset.shortName,
      currency: asset.currency,
      price: asset.price,
      priceTwd,
      weight: weights[i],
      targetTwd,
      exactShares,
      displayOrder,
      actualTwd,
      estFeeTwd,
    };
  });

  const residualCashTwd = Math.max(0, budgetTwd - totalAllocatedTwd - totalFeeTwd);
  return {
    items,
    totalAllocatedTwd,
    totalFeeTwd,
    residualCashTwd,
    usdTwdRate,
  };
}

export function formatOrderSheetCsv(orderSheet, privacyMode = false) {
  const header = '代號,名稱,幣別,參考價,目標權重,建議下單數量,預估成交金額(TWD),預估手續費(TWD)\n';
  const rows = orderSheet.items
    .map((it) => {
      const amt = privacyMode ? '***' : Math.round(it.actualTwd);
      const fee = privacyMode ? '***' : it.estFeeTwd;
      const qty = privacyMode ? '***' : it.displayOrder;
      return `${it.ticker},${it.shortName},${it.currency},${it.price},${(it.weight * 100).toFixed(1)}%,${qty},${amt},${fee}`;
    })
    .join('\n');
  return header + rows;
}

export function formatDesensitizedShareSummary(assets, weights, metrics, stress2008, privacyMode = true) {
  const lines = [
    '【理財魔術師｜我的量化投資配方報告】',
    `配置比例：${assets.map((a, i) => `${a.shortName} ${(weights[i] * 100).toFixed(1)}%`).join(' / ')}`,
    `樣本算術年化報酬（非未來預測）：${(metrics.expectedReturn * 100).toFixed(1)}%｜年化波動：${(metrics.volatility * 100).toFixed(1)}%｜夏普值：${metrics.sharpeRatio.toFixed(2)}`,
    `歷史情境參數模擬 (2008 情境假設)：組合模擬最大回撤 ${(stress2008.portfolioMaxDrawdown * 100).toFixed(1)}%（大盤 -50.0%）`,
    privacyMode ? '隱私保護：已開啟個人本金與下單張數脫敏遮罩' : '附註：含完整資金試算',
    '※ 本報告僅供學術研究與量化教育試算，不構成任何投資建議。',
  ];
  return lines.join('\n');
}

/**
 * 商業可行性試算（情境假設，非已驗證營收）
 * 預設為基準情境；呼叫端可傳入保守情境參數。成本包含固定基礎設施、
 * 變動運算、資料授權與客服/維護分攤，避免只計伺服器而高估毛利。
 */
export function computeBusinessModelFinOps({
  mau = 5000,
  proConversionPct = 3,
  proPriceTwd = 199,
  brokerConversionPct = 0.6,
  brokerCpaTwd = 600,
  cacTwd = 250,
  fixedInfraCost = 8000,
  dataLicenseCost = 6000,
  supportCost = 5000,
  variableCostPerThousandMau = 300,
  retentionMonths = 8,
} = {}) {
  const paidUsers = Math.round(mau * (proConversionPct / 100));
  const subRevenue = paidUsers * proPriceTwd;
  const brokerLeads = Math.round(mau * (brokerConversionPct / 100));
  const brokerRevenue = brokerLeads * brokerCpaTwd;
  const totalMonthlyRevenue = subRevenue + brokerRevenue;
  const variableComputeCost = Math.round((mau / 1000) * variableCostPerThousandMau);
  const totalMonthlyCost = fixedInfraCost + dataLicenseCost + supportCost + variableComputeCost;
  // 對照情境假設：若每次互動改呼叫雲端 LLM，粗估每月成本；僅供架構成本比較。
  const traditionalLlmMonthlyCost = Math.round(mau * 6 * 0.45);
  const netProfit = totalMonthlyRevenue - totalMonthlyCost;
  const grossMargin = totalMonthlyRevenue > 0 ? netProfit / totalMonthlyRevenue : 0;
  // LTV 只計訂閱收入，避免把一次性導流收入灌入每位付費用戶價值。
  const ltvTwd = proPriceTwd * retentionMonths;
  const ltvCacRatio = cacTwd > 0 ? ltvTwd / cacTwd : 0;
  const breakEvenPaidUsers = Math.ceil(totalMonthlyCost / Math.max(1, proPriceTwd)); // 不計導流收入的保守損益兩平付費用戶數
  return {
    paidUsers, subRevenue, brokerLeads, brokerRevenue, totalMonthlyRevenue,
    fixedInfraCost, dataLicenseCost, supportCost, variableComputeCost,
    totalMonthlyCost, traditionalLlmMonthlyCost,
    aiCostSavings: Math.max(0, traditionalLlmMonthlyCost - variableComputeCost),
    netProfit, grossMargin, ltvTwd, ltvCacRatio, breakEvenPaidUsers,
    assumptions: { mau, proConversionPct, proPriceTwd, brokerConversionPct, brokerCpaTwd, cacTwd, retentionMonths },
  };
}
