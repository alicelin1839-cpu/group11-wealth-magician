import { ASSETS, ASSET_MAP, PRESET_RECIPES, DEFAULT_RISK_FREE_RATE } from './assets-data.js';
import { computePortfolioMetrics, detectRiskWarnings, normalizeWeights } from './quant-engine.js';
import { runMarkowitzAnalysis } from './markowitz.js';
import { runAllStressTests } from './stress-test.js';
import { computeRiskAttribution, generateXaiRationales } from './xai-guardrails.js';
import {
  evaluateRiskFit,
  buildActionableOrderSheet,
  formatOrderSheetCsv,
  formatDesensitizedShareSummary,
} from './workflow-business.js';

const PALETTE = ['#0b4a9f', '#10b981', '#f59e0b', '#6366f1', '#ec4899', '#14b8a6', '#8b5cf6', '#f97316'];
const STORAGE_KEY = 'wealth_magician_consumer_recipes_v1';

const state = {
  budget: 1000000,
  privacyMode: false,
  maxWeightCap: 0.4,
  holdings: PRESET_RECIPES[0].holdings.map((h) => ({ ...h })),
  userBackupHoldings: null,
  activeTab: 'mod2',
  selectedStressId: 'crisis2008',
  riskFitAnswers: { horizon: 2, drawdownTolerance: 2, goal: 2 },
  savedRecipes: loadJson(STORAGE_KEY, []),
};

function loadJson(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}

function saveJson(key, val) {
  try {
    localStorage.setItem(key, JSON.stringify(val));
  } catch {
    // ignore
  }
}

const $ = (id) => document.getElementById(id);
const fmtPct = (v, d = 1) => `${(v * 100).toFixed(d)}%`;
const fmtMoney = (v) => (state.privacyMode ? 'NT$ ***,***' : `NT$ ${Math.round(v).toLocaleString('zh-TW')}`);

function switchTab(tabId) {
  state.activeTab = tabId;
  document.querySelectorAll('.tab-btn').forEach((b) => {
    const isActive = b.dataset.tab === tabId;
    b.classList.toggle('active', isActive);
    b.setAttribute('aria-selected', String(isActive));
  });
  document.querySelectorAll('.tab-panel').forEach((p) => {
    p.classList.toggle('active', p.id === `tab-${tabId}`);
  });
}

function initControls() {
  PRESET_RECIPES.forEach((p) => {
    const opt = document.createElement('option');
    opt.value = p.id;
    opt.textContent = p.name;
    $('preset-select').appendChild(opt);
  });
  $('preset-select').value = PRESET_RECIPES[0].id;

  $('preset-select').addEventListener('change', (e) => {
    const recipe = PRESET_RECIPES.find((p) => p.id === e.target.value);
    if (recipe) {
      state.holdings = recipe.holdings.map((h) => ({ ...h }));
      state.userBackupHoldings = null;
      renderAll();
    }
  });

  $('budget-input').addEventListener('input', (e) => {
    const v = Number(e.target.value);
    state.budget = Number.isFinite(v) && v >= 1000 ? v : 1000000;
    renderAnalysisOnly();
  });

  $('btn-privacy-toggle').addEventListener('click', () => {
    state.privacyMode = !state.privacyMode;
    const btn = $('btn-privacy-toggle');
    btn.setAttribute('aria-pressed', String(state.privacyMode));
    btn.textContent = state.privacyMode ? '🙈 顯示金額' : '👁 隱藏金額';
    $('budget-input').type = state.privacyMode ? 'password' : 'number';
    renderAnalysisOnly();
  });

  document.querySelectorAll('[data-flow-step]').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.flowStep));
  });

  $('asset-search').addEventListener('input', renderSearchDropdown);
  $('asset-search').addEventListener('focus', renderSearchDropdown);
  document.addEventListener('click', (e) => {
    if (!e.target.closest('.search-box-wrap')) $('search-results').classList.add('hidden');
  });

  $('btn-normalize').addEventListener('click', () => {
    const nw = normalizeWeights(state.holdings.map((h) => h.weight));
    state.holdings.forEach((h, i) => (h.weight = Math.round(nw[i] * 1000) / 10));
    renderAll();
  });

  $('btn-equal').addEventListener('click', () => {
    const eq = Math.floor(1000 / state.holdings.length) / 10;
    state.holdings.forEach((h) => (h.weight = eq));
    renderAll();
  });

  $('btn-reset').addEventListener('click', () => {
    state.holdings = PRESET_RECIPES[0].holdings.map((h) => ({ ...h }));
    state.userBackupHoldings = null;
    $('preset-select').value = PRESET_RECIPES[0].id;
    renderAll();
  });

  $('btn-save-recipe').addEventListener('click', () => {
    const name = $('recipe-name-input').value.trim() || `我的配方 #${state.savedRecipes.length + 1}`;
    const nw = normalizeWeights(state.holdings.map((h) => h.weight));
    state.savedRecipes.unshift({
      id: Date.now().toString(),
      name,
      holdings: state.holdings.map((h, i) => ({ ticker: h.ticker, weight: Math.round(nw[i] * 1000) / 10 })),
    });
    saveJson(STORAGE_KEY, state.savedRecipes);
    $('recipe-name-input').value = '';
    renderSavedRecipes();
  });

  document.querySelectorAll('.tab-btn').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });

  $('cap-slider').addEventListener('input', (e) => {
    state.maxWeightCap = Number(e.target.value) / 100;
    $('cap-readout').textContent = `${e.target.value}%`;
    renderAnalysisOnly();
  });

  ['rf-horizon', 'rf-dd', 'rf-goal'].forEach((id) => {
    $(id).addEventListener('change', () => {
      state.riskFitAnswers = {
        horizon: Number($('rf-horizon').value),
        drawdownTolerance: Number($('rf-dd').value),
        goal: Number($('rf-goal').value),
      };
      renderAnalysisOnly();
    });
  });
}

function renderSearchDropdown() {
  const q = $('asset-search').value.trim().toLowerCase();
  const existing = new Set(state.holdings.map((h) => h.ticker));
  const matches = ASSETS.filter(
    (a) =>
      !existing.has(a.ticker) &&
      (q === '' ||
        a.ticker.toLowerCase().includes(q) ||
        a.name.toLowerCase().includes(q) ||
        a.sector.toLowerCase().includes(q) ||
        a.assetClass.toLowerCase().includes(q))
  );
  const box = $('search-results');
  box.innerHTML =
    matches.length === 0
      ? '<div class="search-item"><span class="search-item-meta">沒有符合且尚未加入的標的</span></div>'
      : matches
          .map(
            (a) => `
      <div class="search-item" data-ticker="${a.ticker}">
        <div class="search-item-main">
          <span class="search-item-title">${a.shortName} (${a.ticker})</span>
          <span class="search-item-meta">${a.assetClass} · ${a.sector}</span>
        </div>
        <span class="search-item-meta">樣本年化 ${fmtPct(a.expectedReturn)}</span>
      </div>`
          )
          .join('');
  box.querySelectorAll('.search-item[data-ticker]').forEach((item) => {
    item.addEventListener('click', () => {
      state.holdings.push({ ticker: item.dataset.ticker, weight: 10 });
      state.userBackupHoldings = null;
      $('asset-search').value = '';
      box.classList.add('hidden');
      renderAll();
    });
  });
  box.classList.remove('hidden');
}

function renderHoldings() {
  const existing = new Set(state.holdings.map((h) => h.ticker));
  const candidates = ['IEF', 'GLD', 'SPY', '0050.TW', '00878.TW', 'TLT'].filter((t) => !existing.has(t)).slice(0, 4);
  $('quick-add-chips').innerHTML = candidates
    .map((t) => `<button type="button" class="chip-btn" data-add="${t}">+ ${ASSET_MAP[t].shortName}</button>`)
    .join('');
  $('quick-add-chips')
    .querySelectorAll('[data-add]')
    .forEach((b) =>
      b.addEventListener('click', () => {
        state.holdings.push({ ticker: b.dataset.add, weight: 10 });
        state.userBackupHoldings = null;
        renderAll();
      })
    );

  const nw = normalizeWeights(state.holdings.map((h) => h.weight));
  $('holdings-list').innerHTML = state.holdings
    .map((h, idx) => {
      const asset = ASSET_MAP[h.ticker];
      const color = PALETTE[idx % PALETTE.length];
      return `
      <div class="holding-row">
        <div class="holding-top">
          <div class="holding-title">
            <span class="holding-dot" style="background:${color}"></span>
            <span class="holding-name">${asset.shortName} (${asset.ticker})</span>
            <span class="holding-tag">${asset.sector}</span>
          </div>
          <button type="button" class="remove-btn" data-remove="${idx}" title="移除標的" ${state.holdings.length <= 1 ? 'disabled' : ''}>✕</button>
        </div>
        <div class="holding-controls">
          <input type="range" class="holding-slider" min="0" max="100" step="1" value="${h.weight}" data-idx="${idx}" />
          <input type="number" class="holding-num" min="0" max="100" step="1" value="${h.weight}" data-idx="${idx}" />
          <span>%</span>
        </div>
        <div class="holding-bottom">
          <span>佔比 ${fmtPct(nw[idx])} · ${fmtMoney(state.budget * nw[idx])}</span>
          <span>樣本算術年化 ${fmtPct(asset.expectedReturn)}</span>
        </div>
      </div>`;
    })
    .join('');

  $('holdings-list')
    .querySelectorAll('.holding-slider, .holding-num')
    .forEach((inp) => {
      inp.addEventListener('input', (e) => {
        const i = Number(e.target.dataset.idx);
        const val = Math.max(0, Math.min(100, Number(e.target.value) || 0));
        state.holdings[i].weight = val;
        state.userBackupHoldings = null;
        const row = e.target.closest('.holding-row');
        row.querySelector('.holding-slider').value = val;
        row.querySelector('.holding-num').value = val;
        renderAnalysisOnly();
      });
    });

  $('holdings-list')
    .querySelectorAll('[data-remove]')
    .forEach((btn) => {
      btn.addEventListener('click', () => {
        if (state.holdings.length <= 1) return;
        state.holdings.splice(Number(btn.dataset.remove), 1);
        state.userBackupHoldings = null;
        renderAll();
      });
    });
}

function renderSavedRecipes() {
  if (state.savedRecipes.length === 0) {
    $('saved-recipes-list').innerHTML = '<li class="saved-item"><span class="kpi-sub">尚未儲存配方，調配好後可儲存以便日後定期檢視。</span></li>';
    return;
  }
  $('saved-recipes-list').innerHTML = state.savedRecipes
    .map(
      (r, idx) => `
    <li class="saved-item">
      <span><strong>${r.name}</strong> (${r.holdings.map((h) => `${ASSET_MAP[h.ticker]?.shortName || h.ticker} ${h.weight}%`).join(' / ')})</span>
      <span class="saved-item-actions">
        <button type="button" class="btn btn-secondary" data-load-recipe="${idx}">套用</button>
        <button type="button" class="remove-btn" data-del-recipe="${idx}" title="刪除">✕</button>
      </span>
    </li>`
    )
    .join('');

  $('saved-recipes-list')
    .querySelectorAll('[data-load-recipe]')
    .forEach((b) =>
      b.addEventListener('click', () => {
        state.holdings = state.savedRecipes[Number(b.dataset.loadRecipe)].holdings.map((h) => ({ ...h }));
        state.userBackupHoldings = null;
        renderAll();
      })
    );
  $('saved-recipes-list')
    .querySelectorAll('[data-del-recipe]')
    .forEach((b) =>
      b.addEventListener('click', () => {
        state.savedRecipes.splice(Number(b.dataset.delRecipe), 1);
        saveJson(STORAGE_KEY, state.savedRecipes);
        renderSavedRecipes();
      })
    );
}

function corrCellColor(val) {
  if (val >= 0.72) return '#fecaca';
  if (val >= 0.5) return '#fde68a';
  if (val >= 0.15) return '#f1f5f9';
  if (val >= -0.1) return '#dcfce7';
  return '#bbf7d0';
}

function renderModule2(assets, metrics, warnings) {
  $('kpi-return').textContent = fmtPct(metrics.expectedReturn);
  $('kpi-ret-money').textContent = `約 ${fmtMoney(state.budget * metrics.expectedReturn)} / 年`;
  $('kpi-vol').textContent = fmtPct(metrics.volatility);
  $('kpi-vol-tag').textContent = metrics.volatility <= 0.14 ? '波動平穩' : metrics.volatility <= 0.24 ? '波動適中' : '波動偏大';
  $('kpi-sharpe').textContent = metrics.sharpeRatio.toFixed(2);
  $('kpi-sharpe-tag').textContent = metrics.sharpeRatio >= 0.85 ? '效率優異' : metrics.sharpeRatio >= 0.55 ? '表現穩健' : '有優化空間';

  const highCount = warnings.filter((w) => w.severity === 'high').length;
  $('kpi-risk-status').className = 'kpi-value';
  if (highCount > 0) {
    $('kpi-risk-status').textContent = '⚠ 注意集中風險';
    $('kpi-risk-status').classList.add('status-danger');
    $('kpi-risk-sub').textContent = `${highCount} 項集中或高連動提醒`;
  } else if (warnings.length > 0) {
    $('kpi-risk-status').textContent = '● 建議微調';
    $('kpi-risk-status').classList.add('status-warn');
    $('kpi-risk-sub').textContent = `${warnings.length} 項分散建議`;
  } else {
    $('kpi-risk-status').textContent = '✓ 配置均衡';
    $('kpi-risk-status').classList.add('status-ok');
    $('kpi-risk-sub').textContent = `平均相關性 ${metrics.avgPairwiseCorrelation.toFixed(2)}`;
  }

  $('risk-warnings-container').innerHTML =
    warnings.length === 0
      ? `<div class="alert-box alert-ok"><div class="alert-title">✓ 太棒了！目前配置分散均衡</div><div>未發現單一產業過度集中或高度重複連動的情況。</div></div>`
      : warnings
          .map(
            (w) => `
      <div class="alert-box ${w.severity === 'high' ? 'alert-high' : 'alert-medium'}">
        <div class="alert-title">${w.severity === 'high' ? '⚠ 貼心提醒：' : '● 注意：'}${w.title}</div>
        <div>${w.detail}</div>
        <div class="alert-suggestion">💡 建議：${w.suggestion}</div>
      </div>`
          )
          .join('');

  const headers = assets.map((a) => `<th>${a.shortName}</th>`).join('');
  const rows = assets
    .map((a, i) => {
      const cells = assets
        .map((_, j) => {
          const r = metrics.corrMatrix[i][j];
          const bg = i === j ? '#e2e8f0' : corrCellColor(r);
          return `<td style="background:${bg};font-weight:${i === j ? '700' : '500'}">${r.toFixed(2)}</td>`;
        })
        .join('');
      return `<tr><th>${a.shortName}</th>${cells}</tr>`;
    })
    .join('');
  $('corr-matrix-wrap').innerHTML = `<table class="corr-table"><thead><tr><th>標的</th>${headers}</tr></thead><tbody>${rows}</tbody></table>`;

  $('sector-bars-wrap').innerHTML = metrics.sectorBreakdown
    .map((s, idx) => {
      const color = s.weight >= 0.6 ? '#dc2626' : s.weight >= 0.5 ? '#d97706' : PALETTE[idx % PALETTE.length];
      return `<div class="sector-bar-item"><div class="sector-bar-label"><span>${s.name}</span><span>${fmtPct(s.weight)}</span></div><div class="bar-track"><div class="bar-fill" style="width:${Math.round(s.weight * 100)}%;background:${color}"></div></div></div>`;
    })
    .join('');
}

function renderModule3(assets, metrics, analysis) {
  const { current, maxSharpe, minVol, frontier, baselines } = analysis;
  const capPct = Math.round(Math.min(1, Math.max(state.maxWeightCap, 1 / assets.length)) * 100);

  $('markowitz-comparison').innerHTML = `
    <div class="comp-card">
      <div class="comp-card-title">目前我的配比</div>
      <div class="comp-metrics">
        <div><span class="comp-metric-label">樣本算術年化</span><span class="comp-metric-val">${fmtPct(current.expectedReturn)}</span></div>
        <div><span class="comp-metric-label">年化波動</span><span class="comp-metric-val">${fmtPct(current.volatility)}</span></div>
        <div><span class="comp-metric-label">性價比</span><span class="comp-metric-val">${current.sharpeRatio.toFixed(2)}</span></div>
      </div>
    </div>
    <div class="comp-card highlight">
      <div class="comp-card-title">✨ 推薦黃金配比 (上限 ${capPct}%)</div>
      <div class="comp-metrics">
        <div><span class="comp-metric-label">樣本算術年化</span><span class="comp-metric-val">${fmtPct(maxSharpe.expectedReturn)}</span></div>
        <div><span class="comp-metric-label">年化波動</span><span class="comp-metric-val">${fmtPct(maxSharpe.volatility)}</span></div>
        <div><span class="comp-metric-label">性價比</span><span class="comp-metric-val">${maxSharpe.sharpeRatio.toFixed(2)}</span></div>
      </div>
    </div>
    <div class="comp-card">
      <div class="comp-card-title">🛡 安穩低波配比</div>
      <div class="comp-metrics">
        <div><span class="comp-metric-label">樣本算術年化</span><span class="comp-metric-val">${fmtPct(minVol.expectedReturn)}</span></div>
        <div><span class="comp-metric-label">年化波動</span><span class="comp-metric-val">${fmtPct(minVol.volatility)}</span></div>
        <div><span class="comp-metric-label">性價比</span><span class="comp-metric-val">${minVol.sharpeRatio.toFixed(2)}</span></div>
      </div>
    </div>`;

  const attr = computeRiskAttribution(assets, current.weights, metrics.covMatrix, metrics.corrMatrix);
  const rationales = generateXaiRationales(assets, current.weights, maxSharpe.weights, attr, state.maxWeightCap);

  $('xai-attribution-wrap').innerHTML = rationales
    .map(
      (r, idx) => `
    <div class="xai-card">
      <div class="xai-card-head">
        <span>${r.shortName} (${r.ticker})</span>
        <span class="xai-action ${r.actionType}">${r.action.replace('加碼', '增加').replace('減碼', '調降')}</span>
      </div>
      <div class="xai-bars">
        <div class="xai-bar-row">
          <span style="width:56px">資金佔比</span>
          <div class="bar-track"><div class="bar-fill" style="width:${Math.round(r.currentWeight * 100)}%;background:#64748b"></div></div>
          <strong>${fmtPct(r.currentWeight)}</strong>
        </div>
        <div class="xai-bar-row">
          <span style="width:56px">風險來源</span>
          <div class="bar-track"><div class="bar-fill" style="width:${Math.round(r.riskContribution * 100)}%;background:${r.riskContribution > r.currentWeight + 0.08 ? '#dc2626' : PALETTE[idx % PALETTE.length]}"></div></div>
          <strong>${fmtPct(r.riskContribution)}</strong>
        </div>
      </div>
      <div style="color:var(--muted)">${r.rationale}</div>
    </div>`
    )
    .join('');

  const W = 640, H = 230, pad = { top: 20, right: 24, bottom: 38, left: 48 };
  const allPts = [...frontier, current, maxSharpe, minVol];
  const minX = Math.max(0, Math.min(...allPts.map((p) => p.volatility)) - 0.03);
  const maxX = Math.max(...allPts.map((p) => p.volatility)) + 0.03;
  const minY = Math.min(...allPts.map((p) => p.expectedReturn)) - 0.02;
  const maxY = Math.max(...allPts.map((p) => p.expectedReturn)) + 0.02;
  const sx = (v) => pad.left + ((v - minX) / Math.max(1e-6, maxX - minX)) * (W - pad.left - pad.right);
  const sy = (r) => H - pad.bottom - ((r - minY) / Math.max(1e-6, maxY - minY)) * (H - pad.top - pad.bottom);

  const gridSvg = [];
  for (let i = 0; i <= 5; i++) {
    const v = minX + ((maxX - minX) * i) / 5;
    gridSvg.push(`<line x1="${sx(v)}" y1="${pad.top}" x2="${sx(v)}" y2="${H - pad.bottom}" stroke="#e2e8f0" stroke-dasharray="3 3" /><text x="${sx(v)}" y="${H - 16}" text-anchor="middle" font-size="11" fill="#5a6a85">${fmtPct(v, 0)}</text>`);
  }
  for (let i = 0; i <= 4; i++) {
    const r = minY + ((maxY - minY) * i) / 4;
    gridSvg.push(`<line x1="${pad.left}" y1="${sy(r)}" x2="${W - pad.right}" y2="${sy(r)}" stroke="#e2e8f0" stroke-dasharray="3 3" /><text x="${pad.left - 8}" y="${sy(r) + 4}" text-anchor="end" font-size="11" fill="#5a6a85">${fmtPct(r, 0)}</text>`);
  }
  const fPath = frontier.map((p, idx) => `${idx === 0 ? 'M' : 'L'} ${sx(p.volatility).toFixed(1)} ${sy(p.expectedReturn).toFixed(1)}`).join(' ');
  $('frontier-chart-wrap').innerHTML = `
    <svg viewBox="0 0 ${W} ${H}" width="100%" style="min-width:460px;max-height:240px">
      ${gridSvg.join('')}
      <text x="${W / 2}" y="${H - 2}" text-anchor="middle" font-size="11" fill="#5a6a85">組合波動風險</text>
      <path d="${fPath}" fill="none" stroke="#0b4a9f" stroke-width="3" stroke-linecap="round" />
      <circle cx="${sx(minVol.volatility)}" cy="${sy(minVol.expectedReturn)}" r="6" fill="#10b981" stroke="#ffffff" stroke-width="2" />
      <circle cx="${sx(current.volatility)}" cy="${sy(current.expectedReturn)}" r="6.5" fill="#ef4444" stroke="#ffffff" stroke-width="2" />
      <circle cx="${sx(maxSharpe.volatility)}" cy="${sy(maxSharpe.expectedReturn)}" r="7.5" fill="#f59e0b" stroke="#ffffff" stroke-width="2" />
    </svg>`;

  const labelMap = {
    '目前自選配比': '目前我的配比',
    '1/N 等權重配置': '平均分配買法 (1/N)',
    '台美大盤基準 (50/50)': '台美大盤各半 (0050 + SPY)',
    'AI 黃金配比 (Max Sharpe)': '✨ 推薦黃金配比',
    'AI 最低風險 (Min Vol)': '🛡 安穩低波配比',
  };
  $('baseline-table-wrap').innerHTML = `
    <table class="diff-table">
      <thead><tr><th>配置方式</th><th>樣本算術年化報酬</th><th>年化波動</th><th>性價比 (夏普值)</th></tr></thead>
      <tbody>
        ${baselines
          .map(
            (b) => `<tr><td><strong>${labelMap[b.label] || b.label}</strong></td><td>${fmtPct(b.expectedReturn)}</td><td>${fmtPct(b.volatility)}</td><td><strong>${b.sharpeRatio.toFixed(2)}</strong></td></tr>`
          )
          .join('')}
      </tbody>
    </table>`;

  $('btn-apply-sharpe').onclick = () => applyOptWeights(assets, maxSharpe.weights);
  $('btn-apply-minvol').onclick = () => applyOptWeights(assets, minVol.weights);
  $('btn-restore-user').classList.toggle('hidden', !state.userBackupHoldings);
  $('btn-restore-user').onclick = () => {
    if (state.userBackupHoldings) {
      state.holdings = state.userBackupHoldings.map((h) => ({ ...h }));
      state.userBackupHoldings = null;
      renderAll();
    }
  };
}

function applyOptWeights(assets, optWeights) {
  if (!state.userBackupHoldings) state.userBackupHoldings = state.holdings.map((h) => ({ ...h }));
  state.holdings = assets.map((a, i) => ({ ticker: a.ticker, weight: Math.round(optWeights[i] * 1000) / 10 }));
  renderAll();
}

function renderModule4(stressResults) {
  $('stress-cards-grid').innerHTML = stressResults
    .map(
      (res) => `
    <button type="button" class="stress-card ${res.scenario.id === state.selectedStressId ? 'selected' : ''}" data-stress="${res.scenario.id}">
      <div class="stress-card-top">
        <span class="stress-card-title">${res.scenario.name}</span>
        <span class="stress-badge ${res.riskLevel}">${res.riskBadge}</span>
      </div>
      <div class="stress-period">真實回測區間：${res.scenario.period}</div>
      <div class="stress-dd-row"><span>基準 (0050+SPY) 回撤</span><strong>${fmtPct(res.marketMaxDrawdown)}</strong></div>
      <div class="stress-dd-row"><span>🛡 我的配方真實回撤</span><strong style="color:#0b4a9f">${res.available ? fmtPct(res.portfolioMaxDrawdown) : '無法回測'}</strong></div>
      <div class="stress-dd-row" style="font-size:12px;color:#5a6a85;margin-top:6px;"><span>${res.available ? '回測最大縮水' : '原因'}</span><span>${res.available ? fmtMoney(res.estimatedLossAmount) : '所選標的皆未上市'}</span></div>
    </button>`
    )
    .join('');

  $('stress-cards-grid')
    .querySelectorAll('[data-stress]')
    .forEach((c) =>
      c.addEventListener('click', () => {
        state.selectedStressId = c.dataset.stress;
        renderModule4(stressResults);
      })
    );

  const active = stressResults.find((r) => r.scenario.id === state.selectedStressId) || stressResults[0];
  $('stress-chart-title').textContent = `${active.scenario.name}（${active.scenario.period}）— 真實歷史區間回測淨值走勢 (初始 = 100)`;

  const noticeEl = $('stress-excluded-notice');
  if (noticeEl) {
    if (!active.available) {
      noticeEl.className = 'alert-box alert-medium';
      noticeEl.textContent = `⚠ 您所選擇的所有標的於「${active.scenario.name}」（${active.scenario.period}）尚未上市，無法進行真實歷史回測。`;
      noticeEl.classList.remove('hidden');
    } else if (active.excludedTickers && active.excludedTickers.length > 0) {
      const names = active.excludedTickers.map((t) => `${ASSET_MAP[t]?.shortName || t} (${t})`).join('、');
      noticeEl.className = 'alert-box alert-medium';
      noticeEl.textContent = `ℹ 已自動排除該期間尚未上市之標的（${names}），並依剩餘標的權重重新調整為 100% 計算。`;
      noticeEl.classList.remove('hidden');
    } else {
      noticeEl.classList.add('hidden');
    }
  }

  $('stress-explanation').textContent = `${active.scenario.description} ${active.riskExplanation}`;

  if (!active.available) {
    $('stress-chart-wrap').innerHTML = `<div class="alert-box" style="text-align:center;padding:32px 16px;">該歷史區間（${active.scenario.period}）所有已選標的皆尚未上市，請選擇其他標的或切換至較近期的危機區間檢視。</div>`;
    return;
  }

  const W = 640, H = 220, pad = { top: 18, right: 20, bottom: 32, left: 44 };
  const allV = [...active.marketPath, ...active.portfolioPath];
  const minY = Math.min(45, Math.floor(Math.min(...allV) / 5) * 5);
  const maxY = Math.max(105, Math.ceil(Math.max(...allV) / 5) * 5);
  const len = active.portfolioPath.length;
  const xLabels = ['起點', ...(active.scenario.labels || [])];
  const sx = (i) => pad.left + (i / Math.max(1, len - 1)) * (W - pad.left - pad.right);
  const sy = (v) => H - pad.bottom - ((v - minY) / Math.max(1, maxY - minY)) * (H - pad.top - pad.bottom);

  const mD = active.marketPath.map((v, i) => `${i === 0 ? 'M' : 'L'} ${sx(i).toFixed(1)} ${sy(v).toFixed(1)}`).join(' ');
  const pD = active.portfolioPath.map((v, i) => `${i === 0 ? 'M' : 'L'} ${sx(i).toFixed(1)} ${sy(v).toFixed(1)}`).join(' ');
  const grid = [50, 75, 100]
    .filter((v) => v >= minY && v <= maxY)
    .map((v) => `<line x1="${pad.left}" y1="${sy(v)}" x2="${W - pad.right}" y2="${sy(v)}" stroke="#e2e8f0" stroke-dasharray="${v === 100 ? 'none' : '3 3'}" /><text x="${pad.left - 8}" y="${sy(v) + 4}" text-anchor="end" font-size="11" fill="#5a6a85">${v}</text>`)
    .join('');
  const step = Math.max(1, Math.floor(len / 6));
  const xLbl = xLabels
    .map((l, i) => (i % step === 0 || i === len - 1 ? `<text x="${sx(i)}" y="${H - 10}" text-anchor="middle" font-size="11" fill="#5a6a85">${l}</text>` : ''))
    .join('');
  $('stress-chart-wrap').innerHTML = `<svg viewBox="0 0 ${W} ${H}" width="100%" style="min-width:460px;max-height:230px">${grid}${xLbl}<path d="${mD}" fill="none" stroke="#64748b" stroke-width="2.5" stroke-dasharray="5 4" /><path d="${pD}" fill="none" stroke="#0b4a9f" stroke-width="3" /></svg>`;
}

function renderExecutionTab(assets, metrics, stress2008) {
  const mdd2008 = stress2008 && stress2008.available ? stress2008.portfolioMaxDrawdown : null;
  const rf = evaluateRiskFit(state.riskFitAnswers, metrics.volatility, mdd2008);
  const rfBox = $('riskfit-result-box');
  rfBox.className = `alert-box ${rf.matched ? 'alert-ok' : 'alert-medium'}`;
  rfBox.innerHTML = `
    <div class="alert-title">您的投資屬性：${rf.profile.label}（建議波動上限 ${fmtPct(rf.profile.maxVol, 0)}）</div>
    <div>${rf.matchMessage}</div>
    ${!rf.matched ? `<div style="margin-top:8px"><button id="btn-fit-preset" type="button" class="btn btn-primary">一鍵切換為適配推薦範本</button></div>` : ''}`;
  const fitBtn = $('btn-fit-preset');
  if (fitBtn) {
    fitBtn.addEventListener('click', () => {
      const rec = PRESET_RECIPES.find((p) => p.id === rf.profile.recommendedPresetId);
      if (rec) {
        state.holdings = rec.holdings.map((h) => ({ ...h }));
        $('preset-select').value = rec.id;
        renderAll();
      }
    });
  }

  const sheet = buildActionableOrderSheet(assets, metrics.weights, state.budget);
  $('order-sheet-table').innerHTML = `
    <table class="diff-table">
      <thead><tr><th>標的</th><th>參考價</th><th>目標權重</th><th>建議買進數量</th><th>預估金額</th><th>預估手續費</th></tr></thead>
      <tbody>
        ${sheet.items
          .map(
            (it) => `
          <tr>
            <td><strong>${it.shortName}</strong> (${it.ticker})</td>
            <td>${it.currency} ${it.price}</td>
            <td>${fmtPct(it.weight)}</td>
            <td><strong>${state.privacyMode ? '***' : it.displayOrder}</strong></td>
            <td>${fmtMoney(it.actualTwd)}</td>
            <td>${state.privacyMode ? 'NT$ ***' : `NT$ ${it.estFeeTwd.toLocaleString()}`}</td>
          </tr>`
          )
          .join('')}
      </tbody>
    </table>`;

  $('order-sheet-summary').innerHTML = `
    <span>總進場金額：<strong>${fmtMoney(sheet.totalAllocatedTwd)}</strong></span>
    <span>預估手續費：<strong>${state.privacyMode ? 'NT$ ***' : `NT$ ${sheet.totalFeeTwd.toLocaleString()}`}</strong></span>
    <span>剩餘現金緩衝：<strong>${fmtMoney(sheet.residualCashTwd)}</strong></span>`;

  $('btn-export-csv').onclick = () => {
    const csv = formatOrderSheetCsv(sheet, state.privacyMode);
    const blob = new Blob(['\uFEFF' + csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'my_investment_recipe.csv';
    a.click();
    URL.revokeObjectURL(url);
  };

  $('btn-copy-share').onclick = async () => {
    const text = formatDesensitizedShareSummary(assets, metrics.weights, metrics, stress2008, state.privacyMode);
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      // ignore
    }
    const toast = $('share-toast');
    toast.textContent = `已複製配方卡片：${text.replace(/\n/g, ' ｜ ')}`;
    toast.classList.remove('hidden');
  };
}

function renderAnalysisOnly() {
  const rawSum = state.holdings.reduce((s, h) => s + Number(h.weight || 0), 0);
  const isBalanced = Math.abs(rawSum - 100) < 0.2;
  $('weight-sum-badge').textContent = isBalanced ? '總權重 100%' : `目前加總 ${rawSum.toFixed(1)}% (依比例試算)`;
  $('weight-sum-badge').classList.toggle('unbalanced', !isBalanced);

  const assets = state.holdings.map((h) => ASSET_MAP[h.ticker]);
  const rawWeights = state.holdings.map((h) => h.weight);
  const metrics = computePortfolioMetrics(assets, rawWeights, DEFAULT_RISK_FREE_RATE);
  const warnings = detectRiskWarnings(assets, rawWeights, metrics.corrMatrix);
  const markowitz = runMarkowitzAnalysis(assets, rawWeights, DEFAULT_RISK_FREE_RATE, { maxWeightCap: state.maxWeightCap });
  const stressResults = runAllStressTests(assets, rawWeights, state.budget);
  const stress2008 = stressResults.find((r) => r.scenario.id === 'crisis2008') || stressResults[0];

  $('holdings-list')
    .querySelectorAll('.holding-row')
    .forEach((row, idx) => {
      const infoSpan = row.querySelector('.holding-bottom span:first-child');
      if (infoSpan) infoSpan.textContent = `佔比 ${fmtPct(metrics.weights[idx])} · ${fmtMoney(state.budget * metrics.weights[idx])}`;
    });

  const circ = 2 * Math.PI * 42;
  let offset = 0;
  const circles = metrics.weights
    .map((w, i) => {
      const len = w * circ;
      const s = `<circle cx="56" cy="56" r="42" fill="none" stroke="${PALETTE[i % PALETTE.length]}" stroke-width="16" stroke-dasharray="${len} ${circ - len}" stroke-dashoffset="${-offset}" />`;
      offset += len;
      return s;
    })
    .join('');
  $('donut-chart-wrap').innerHTML = `<svg width="112" height="112" viewBox="0 0 112 112"><g transform="rotate(-90 56 56)">${circles}</g><text x="56" y="60" text-anchor="middle" font-size="12" font-weight="700" fill="#14213d">${assets.length} 檔</text></svg>`;
  $('sector-legend').innerHTML = assets
    .map((a, i) => `<div class="legend-row"><span class="legend-left"><span class="holding-dot" style="background:${PALETTE[i % PALETTE.length]}"></span><span>${a.shortName}</span></span><strong>${fmtPct(metrics.weights[i])}</strong></div>`)
    .join('');

  renderModule2(assets, metrics, warnings);
  renderModule3(assets, metrics, markowitz);
  renderModule4(stressResults);
  renderExecutionTab(assets, metrics, stress2008);
}

function renderAll() {
  renderHoldings();
  renderSavedRecipes();
  renderAnalysisOnly();
}

initControls();
renderAll();