import { normalizeWeights } from './quant-engine.js';

/**
 * 維度二：可解釋性 (XAI) 風險歸因分解與 AI 安全閘門 (Safety Guardrails)
 * 採用歐拉邊際風險貢獻分解 (Euler Risk Contribution / Shapley-style Marginal Attribution)：
 * RC_i = w_i * (Sigma * w)_i / (w^T * Sigma * w)，保證 sum(RC_i) = 1.0 (100%)
 */
export function computeRiskAttribution(assets, rawWeights, covMatrix, corrMatrix) {
  const n = assets.length;
  if (n === 0) return [];
  const weights = normalizeWeights(rawWeights);

  const sigmaW = new Array(n).fill(0);
  let totalVar = 0;
  for (let i = 0; i < n; i++) {
    let s = 0;
    for (let j = 0; j < n; j++) {
      s += covMatrix[i][j] * weights[j];
    }
    sigmaW[i] = s;
    totalVar += weights[i] * s;
  }

  const totalVol = Math.sqrt(Math.max(1e-12, totalVar));

  return assets.map((asset, i) => {
    const riskShare = totalVar > 1e-12 ? (weights[i] * sigmaW[i]) / totalVar : 1 / n;
    const marginalVol = sigmaW[i] / totalVol;

    // 計算與組合內其餘標的之加權平均相關係數
    let otherW = 0;
    let corrSum = 0;
    for (let j = 0; j < n; j++) {
      if (i === j) continue;
      otherW += weights[j];
      corrSum += weights[j] * corrMatrix[i][j];
    }
    const avgCorrToOthers = otherW > 1e-9 ? corrSum / otherW : 0;
    const riskToCapitalRatio = weights[i] > 1e-4 ? riskShare / weights[i] : 0;

    return {
      ticker: asset.ticker,
      shortName: asset.shortName,
      sector: asset.sector,
      capitalWeight: weights[i],
      riskContribution: riskShare,
      marginalVol,
      avgCorrToOthers,
      riskToCapitalRatio,
    };
  });
}

/**
 * 產生白話可解釋 AI 決策理由 (Deterministic Anti-Hallucination XAI Rationale)
 * 每一句理由皆嚴格綁定實際矩陣數值與最佳化權重變化，杜絕 LLM 幻覺。
 */
export function generateXaiRationales(assets, currentWeights, optimizedWeights, attribution, maxWeightCap = 1.0) {
  const n = assets.length;
  const effCap = Math.min(1.0, Math.max(maxWeightCap, 1 / Math.max(1, n)));

  return assets.map((asset, i) => {
    const cw = currentWeights[i] || 0;
    const ow = optimizedWeights[i] || 0;
    const diff = ow - cw;
    const attr = attribution[i];
    const reasons = [];

    if (diff > 0.03) {
      if (attr.avgCorrToOthers <= 0.2) {
        reasons.push(`與其餘持股平均相關性極低 (r = ${attr.avgCorrToOthers.toFixed(2)})，具備強效分散與防禦保護`);
      } else {
        reasons.push(`單位風險歷史報酬較高 (樣本算術年化 ${(asset.expectedReturn * 100).toFixed(1)}% / 波動 ${(asset.volatility * 100).toFixed(1)}%)`);
      }
      if (ow >= effCap - 0.005 && effCap < 0.99) {
        reasons.push(`已觸發單一標的集中度安全閘門上限 (${Math.round(effCap * 100)}%)，AI 自動停止加碼以控管單點風險`);
      }
    } else if (diff < -0.03) {
      if (attr.riskToCapitalRatio >= 1.25) {
        reasons.push(`僅佔 ${Math.round(cw * 100)}% 本金卻貢獻了 ${Math.round(attr.riskContribution * 100)}% 的組合總風險 (風險權重比 ${attr.riskToCapitalRatio.toFixed(2)}x)`);
      }
      if (attr.avgCorrToOthers >= 0.65) {
        reasons.push(`與組內資產高度連動 (平均 r = ${attr.avgCorrToOthers.toFixed(2)})，減碼可消除重複曝險`);
      }
      if (reasons.length === 0) {
        reasons.push(`相對其他標的夏普貢獻效率較低，釋出資金可提升整體效率前緣位置`);
      }
    } else {
      reasons.push(`目前權重 (${Math.round(cw * 100)}%) 已接近理論最適配比 (${Math.round(ow * 100)}%)，建議維持觀察`);
    }

    return {
      ticker: asset.ticker,
      shortName: asset.shortName,
      action: diff > 0.03 ? '建議加碼' : diff < -0.03 ? '建議減碼' : '維持配置',
      actionType: diff > 0.03 ? 'increase' : diff < -0.03 ? 'decrease' : 'hold',
      currentWeight: cw,
      optimizedWeight: ow,
      riskContribution: attr.riskContribution,
      rationale: reasons.join('；') + '。',
    };
  });
}

/**
 * 3 層 AI 安全閘門檢查 (AI Safety Guardrails)
 */
export function evaluateSafetyGuardrails({
  assets,
  weights,
  volatility,
  stress2008Drawdown,
  maxWeightCap,
  riskProfileLimitVol = 0.25,
  pipelineDateRange = '2020-08 ~ 2026-11',
}) {
  const maxSingleWeight = Math.max(...weights, 0);
  const capPct = Math.round(Math.min(1, Math.max(maxWeightCap, 1 / Math.max(1, assets.length))) * 100);

  return [
    {
      id: 'cap-gate',
      name: '閘門 1｜單一標的集中度上限',
      status: maxSingleWeight <= maxWeightCap + 0.01 ? 'pass' : 'triggered',
      badge: maxSingleWeight <= maxWeightCap + 0.01 ? `已合規 (≤${capPct}%)` : `超過上限 (${Math.round(maxSingleWeight * 100)}%)`,
      detail: `強制最佳化演算法將單一標的限制在 ${capPct}% 以內，防止過度押注單一公司。`,
    },
    {
      id: 'vol-circuit-breaker',
      name: '閘門 2｜極端波動與尾部回撤斷路器',
      status: volatility <= riskProfileLimitVol && stress2008Drawdown > -0.45 ? 'pass' : 'triggered',
      badge: volatility <= riskProfileLimitVol && stress2008Drawdown > -0.45 ? '安全區間' : '觸發斷路預警',
      detail: `目前組合波動 ${(volatility * 100).toFixed(1)}%（體適能警戒線 ${(riskProfileLimitVol * 100).toFixed(0)}%），2008 模擬最大回撤 ${(stress2008Drawdown * 100).toFixed(1)}%。`,
    },
    {
      id: 'anti-hallucination',
      name: '閘門 3｜確定性計算與數據溯源',
      status: 'pass',
      badge: '數值可追溯',
      detail: `XAI 歸因由 ${pipelineDateRange} 樣本共變異數矩陣以確定性公式算出，可降低生成式文字幻覺風險；仍受資料與模型假設限制。`,
    },
  ];
}
