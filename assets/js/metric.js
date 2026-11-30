// ---------------------------------------------------------------------------
// metric.js — 全局「首 token 口径」开关
//
// 同一个物理阶段有两种可读口径：
//   ttft    : 首 token 到达耗时（ms），越低越好
//   prefill : 预填充吞吐 = 输入 token ÷ TTFT（t/s），越高越好
//
// 两者互为倒数关系（差一个输入 token 因子），所以不能同时展示——否则同一页
// 既有"延迟"又有"速度"，读者要反复换算。改为全局单选：一个开关，四个页面
// （概览 / 模型详情 / 对比 / 趋势）同步切换。
// ---------------------------------------------------------------------------

import { PREF, readPref, writePref } from './store.js';

export const METRICS = ['ttft', 'prefill'];

/** 当前口径：'ttft' | 'prefill'。 */
export function tokenMetric() {
  const value = readPref(PREF.tokenMetric, 'ttft');
  return METRICS.includes(value) ? value : 'ttft';
}

/** 选中口径的中文名（用于标签、表头、副标题）。 */
export function tokenMetricLabel(metric = tokenMetric()) {
  return metric === 'prefill' ? '填充速度' : '首字延迟';
}

/** 单位：ms 或 t/s。 */
export function tokenMetricUnit(metric = tokenMetric()) {
  return metric === 'prefill' ? 't/s' : 'ms';
}

export function setTokenMetric(metric) {
  if (!METRICS.includes(metric)) return;
  writePref(PREF.tokenMetric, metric);
  window.dispatchEvent(new CustomEvent('hc:token-metric', { detail: { metric } }));
}

/** 监听口径变化（页面重新渲染用）。返回取消订阅函数。 */
export function onTokenMetricChange(handler) {
  const listener = (event) => handler(event.detail.metric);
  window.addEventListener('hc:token-metric', listener);
  return () => window.removeEventListener('hc:token-metric', listener);
}

/**
 * 单条记录/汇总在该口径下的主值。
 *
 * Prefill 口径下若没有 input_tokens（protocol v1 历史数据），返回 null，
 * 由调用方显示“—”并说明原因——不能拿 0 冒充。
 */
export function tokenPrimary(source, metric = tokenMetric()) {
  if (!source) return null;
  if (metric === 'prefill') {
    // 优先用后端算好的汇总值（各档等权平均，与能力评分同口径）
    const agg = Number(source.prefill_tps);
    if (Number.isFinite(agg) && agg > 0) return agg;
    const input = Number(source.input_tokens);
    const ttft = Number(source.avg_ttft_ms);
    if (!(input > 0) || !(ttft > 0)) return null;
    return input / (ttft / 1000);
  }
  const ttft = Number(source.avg_ttft_ms);
  return Number.isFinite(ttft) && ttft > 0 ? ttft : null;
}

/** 是否有可用的 Prefill 数据（用于禁用开关或提示）。 */
export function hasPrefillData(source) {
  if (!source) return false;
  if (Number(source.prefill_tps) > 0) return true;
  return Number(source.input_tokens) > 0 && Number(source.avg_ttft_ms) > 0;
}
