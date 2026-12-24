import { EMPIRICAL_DATASET } from './empirical-dataset.js';

export const DEFAULT_RISK_FREE_RATE = 0.02;
export const USD_TWD_RATE = EMPIRICAL_DATASET.pipelineAudit.usdTwdRate; // 2026-11-30 月末參考匯率

export const PIPELINE_AUDIT = EMPIRICAL_DATASET.pipelineAudit;
export const RETURN_DATES = EMPIRICAL_DATASET.returnDates;
export const ASSETS = EMPIRICAL_DATASET.assets;
export const ASSET_MAP = Object.fromEntries(ASSETS.map((a) => [a.ticker, a]));
export const TICKER_INDEX = Object.fromEntries(ASSETS.map((a, idx) => [a.ticker, idx]));
export const SHRINKAGE_COV_MATRIX = EMPIRICAL_DATASET.shrinkageCovMatrix;
export const SHRINKAGE_CORR_MATRIX = EMPIRICAL_DATASET.shrinkageCorrMatrix;

export const PRESET_RECIPES = [
  {
    id: 'default_pdf',
    name: 'AI 科技成長 + 高股息',
    description: '高成長半導體搭配台股高股息，可直觀觀察高相關性與分散效果。',
    holdings: [
      { ticker: '2330.TW', weight: 40 },
      { ticker: 'NVDA', weight: 35 },
      { ticker: '0056.TW', weight: 25 },
    ],
  },
  {
    id: 'balanced_defense',
    name: '股債黃金防禦配置',
    description: '跨資產分散：美台大盤搭配中期美債與黃金避險，觀察樣本內回撤。',
    holdings: [
      { ticker: 'SPY', weight: 35 },
      { ticker: '0050.TW', weight: 20 },
      { ticker: 'IEF', weight: 30 },
      { ticker: 'GLD', weight: 15 },
    ],
  },
  {
    id: 'tw_core_income',
    name: '台股存股核心配方',
    description: '台灣50、永續高股息、金融股與長天期美債的穩健現金流組合。',
    holdings: [
      { ticker: '0050.TW', weight: 40 },
      { ticker: '00878.TW', weight: 35 },
      { ticker: '2881.TW', weight: 15 },
      { ticker: '00679B.TW', weight: 10 },
    ],
  },
];
