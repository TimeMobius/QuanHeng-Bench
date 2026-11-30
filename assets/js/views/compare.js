// ---------------------------------------------------------------------------
// views/compare.js — 多模型对比：勾选（≥2）、Prefill/Decode 分图、能力雷达、能力评分表
// ---------------------------------------------------------------------------

import { html, raw, setHtml } from '../dom.js';
import { icon } from '../icons.js';
import {
  fmtDateLabel, fmtInt, fmtMs, fmtPct, fmtTps, fmtFixed, fmtDuration,
  fmtConcurrency, tokenParts,
} from '../format.js';
import {
  mountChart, destroyCharts, compareOverlayPreset, compareSuccessPreset, radarPreset,
  hasPrefillData,
} from '../charts.js';
import { chartCard } from '../components/chart-card.js';
import { createPopover } from '../components/popover.js';
import { renderTable } from '../components/data-table.js';
import { emptyState } from '../components/skeleton.js';
import {
  bindModelAvatars, bindTableScrollHints, modelAvatar, msValue, rateBar, tpsValue, tokenValue,
  viewHead,
} from '../components/ui.js';

const MAX_MODELS = 6;

/**
 * 并排指标表的行，随「左轴口径」整体切换。
 *
 * 左轴选 TTFT 时，表格给 TTFT 的均值/P95；选 Prefill 时，整张表换成
 * Prefill 的速度口径——否则图表和表格讲的是两件事，读者要在脑子里做换算。
 */
function summaryMetrics() {
  const prefill = leftMetric() === 'prefill';
  const head = prefill
    ? [
      { key: 'prefill_tps', label: 'Prefill 均值', unit: 'tps', better: 'higher' },
      { key: 'prefill_tps_p95', label: 'Prefill（P95 延迟下界）', unit: 'tps', better: 'higher' },
      { key: 'input_tokens', label: '输入 token / 请求', unit: 'count' },
    ]
    : [
      { key: 'avg_ttft_ms', label: 'TTFT 均值', unit: 'ms', better: 'lower' },
      { key: 'p95_ttft_ms', label: 'TTFT P95', unit: 'ms', better: 'lower' },
    ];
  return [
    ...head,
    { key: 'avg_output_speed_tps', label: 'Decode 均值', unit: 'tps', better: 'higher' },
    { key: 'p95_output_speed_tps', label: 'Decode P95', unit: 'tps', better: 'higher' },
    { key: 'avg_tps', label: '聚合吞吐', unit: 'tps', better: 'higher' },
    { key: 'success_rate', label: '成功率', unit: 'pct', better: 'higher' },
    { key: 'requests', label: '请求数', unit: 'count' },
    { key: 'tokens', label: 'Token 总量', unit: 'tokens' },
    { key: 'duration_secs', label: '总耗时', unit: 'secs' },
    { key: 'max_concurrency', label: '最大并发', unit: 'concurrency' },
  ];
}

/**
 * 雷达图表示「能力」而不是「指标」。
 *
 * 直接拿 TTFT / P95 / 输出速度 画雷达有两个问题：量纲不同、方向不同，
 * 而且 P95 与 TTFT 高度相关（同一个维度的两倍权重）。
 *
 * 这里把一次压测拆成五个正交能力，各自换算成 0–100 分：
 *
 *   Prefill  首 token 能力：prefill 越快分越高（TTFT 取对数）
 *   Decode   持续解码能力：首字之后的输出速度
 *   并发承载 稳定承载能力：成功率仍达标（≥95%）的最高并发级别
 *   综合吞吐 端到端产能：整体 token 吞吐（含排队与首字时间）
 *   成功率   请求可靠性
 *
 * 归一化采用**固定锚点**而非所选模型间的 min/max。相对归一化会让
 * "每次都有某个模型拿 100 分"，不同批次挑选模型时分值不可比；
 * 固定锚点的分数在任何对比组合下都稳定。
 */
const CONCURRENCY_SLO = 95; // 成功率达标线（%），用于判定「稳定承载的最高并发」

const CAPABILITIES = [
  {
    key: 'prefill',
    label: 'Prefill',
    hint: '首 token 能力',
    formula: '各档 Prefill t/s 等权平均 ÷ 675 × 100，夹取 0–100',
    // 左轴口径决定这个能力的原始值展示：TTFT 模式看延迟，Prefill 模式看吞吐。
    raw: (entry) => (leftMetric() === 'prefill'
      ? metricValue(entry.summary, 'prefill_tps')
      : entry.summary.avg_ttft_ms),
    rawText: (value) => (Number.isFinite(value)
      ? (leftMetric() === 'prefill' ? fmtTps(value) : fmtMs(value))
      : '—'),
  },
  {
    key: 'decode',
    label: 'Decode',
    hint: '持续解码能力',
    formula: '各档 Decode t/s 等权平均 ÷ 121 × 100，夹取 0–100',
    raw: (entry) => entry.summary.avg_output_speed_tps,
    rawText: (value) => (Number.isFinite(value) ? fmtTps(value) : '—'),
  },
  {
    key: 'concurrency',
    label: '并发承载',
    hint: '成功率 ≥95% 的最高并发',
    formula: '100 · log2(级别) / log2(日期内最高级别)',
    raw: (entry) => stableConcurrency(entry),
    rawText: (value) => (Number.isFinite(value) && value > 0 ? fmtConcurrency(value) : '—'),
  },
  {
    key: 'throughput',
    label: '综合吞吐',
    hint: '端到端产能',
    formula: '各档聚合 t/s 等权平均 ÷ 2119 × 100，夹取 0–100',
    raw: (entry) => entry.summary.avg_tps,
    rawText: (value) => (Number.isFinite(value) ? fmtTps(value) : '—'),
  },
  {
    key: 'success',
    label: '成功率',
    hint: '请求可靠性',
    formula: '成功率百分比直接作为得分',
    raw: (entry) => entry.summary.success_rate,
    rawText: (value) => (Number.isFinite(value) ? fmtPct(value, 1) : '—'),
  },
];

/** 成功率仍达标（≥95%）的最高并发级别；全部达标时取记录里的最高级。 */
function stableConcurrency(entry) {
  const usable = (entry.records || [])
    .filter((record) => Number(record.request_count) > 0)
    .slice()
    .sort((a, b) => a.concurrency - b.concurrency);
  if (!usable.length) return null;
  let best = null;
  usable.forEach((record) => {
    if (Number(record.success_rate) >= CONCURRENCY_SLO) best = record.concurrency;
  });
  return best;
}

const clamp = (value, lo = 0, hi = 100) => Math.min(hi, Math.max(lo, value));

/**
 * 能力 → 0–100 分。
 *
 * 为什么用「所选模型间相对归一」而不是固定公式：
 *   原来的绝对公式在多模型同源场景下会全部撞顶——
 *     · 综合吞吐 50+50·log10(x/10)，x≈800 时得 145 分，三个模型都被夹到 100
 *     · 并发承载按"成功率≥95% 的最高并发"，若都撑到 c128 也都是 100
 *     · 成功率若都是 100%，轴同样没有信息量
 *   结果是 5 条轴里 3 条完全一样，雷达图 1/3 的面积在说废话。
 *
 * 雷达图的用途是「在这批模型里谁强谁弱」，所以按本次所选模型的实际分布归一
 * （最好 = 100，最差 = 20，留出可辨识的距离；全同则一律 100）。
 * 绝对分请以同页的「能力评分与算法」表为准。
 */
/**
 * 速度类能力的「100 分参考值」。
 *
 * 这些是标定值，不是物理上限：达到即得 100 分，超过也按 100 计。
 * 取值依据当前部署（单卡/小集群 + 512 token 输出）的实测区间：
 *   Prefill   数十 ~ 两百 t/s
 *   Decode    三十  ~ 五十 t/s
 *   聚合吞吐  数百  ~ 数千 t/s（随并发放大）
 * 换到更大规模部署时可上调，否则会长期撞顶。
 */
const CAPABILITY_SCALE = {
  // 三项速度指标的「100 分参考值」，按当前部署实测分布标定（取最大值 ×1.15）：
  //   prefill 225–587 t/s、decode 60–105 t/s、聚合 1168–1843 t/s
  // 这样 12 个模型里最好的落在 87 分附近，无人撞顶，跨度 30–55 分。
  // 换更大规模部署时按新实测上调。
  prefill: 675,
  decode: 121,
  throughput: 2119,
};

function capabilityScore(key, entry) {
  const raw = rawCapability(key, entry);
  if (raw === null) return null;
  // 速度类指标用**线性**刻度而不是对数。
  //
  // 对数刻度下 分数差 ∝ log(比值)，与基准无关：Decode 38.6 vs 47.6 t/s
  // 相差 23%，无论基准取多少，分数差恒为 4.6 分 —— 区分度被压没了。
  // 线性刻度能如实反映百分比差距（同样的 23% → 约 18 分跨度）。
  switch (key) {
    case 'prefill': return clamp((raw / CAPABILITY_SCALE.prefill) * 100);
    case 'decode': return clamp((raw / CAPABILITY_SCALE.decode) * 100);
    case 'throughput': return clamp((raw / CAPABILITY_SCALE.throughput) * 100);
    case 'success': return clamp(raw);
    case 'concurrency': {
      const ceiling = concurrencyCeiling();
      if (!ceiling) return null;
      return clamp((100 * Math.log2(raw)) / Math.log2(ceiling));
    }
    default: return null;
  }
}

/** 能力的原始测量值（归一化的输入）。 */
function rawCapability(key, entry) {
  switch (key) {
    case 'prefill': {
      // 优先后端算好的 summary.prefill_tps（各档等权平均）。
      // 早期版本这里用 avg_ttft + input_tokens 现算，得到的是「按 token 加权」
      // 的另一个口径，与汇总值不一致，导致表格显示的原始值和分数对不上。
      const agg = Number(entry.summary.prefill_tps);
      if (Number.isFinite(agg) && agg > 0) return agg;
      // v1 记录没有该字段时退回单档估算
      const v = entry.summary.avg_ttft_ms;
      const input = Number(entry.summary.input_tokens);
      if (!Number.isFinite(v) || v <= 0 || !(input > 0)) return null;
      return input / (v / 1000);
    }
    case 'decode': {
      const v = entry.summary.avg_output_speed_tps;
      return Number.isFinite(v) && v > 0 ? v : null;
    }
    case 'throughput': {
      const v = entry.summary.avg_tps;
      return Number.isFinite(v) && v > 0 ? v : null;
    }
    case 'success': {
      const v = entry.summary.success_rate;
      return Number.isFinite(v) ? v : null;
    }
    case 'concurrency': {
      const level = stableConcurrency(entry);
      return level || null;
    }
    default:
      return null;
  }
}

/** 归一化分母：当天数据里出现过的最高并发级别（跨模型固定）。 */
function concurrencyCeiling() {
  let ceiling = 0;
  entries.forEach((entry) => {
    (entry.records || []).forEach((record) => {
      if (Number(record.request_count) > 0) ceiling = Math.max(ceiling, Number(record.concurrency) || 0);
    });
  });
  return ceiling;
}



let selection = [];
let entries = [];
let currentDate = '';
let currentRoute = null;

/** 与 charts.js 的 colorFor 前 6 色对齐，供 HTML 图例使用。 */
const LEGEND_COLORS = ['#5b6abf', '#2f9e8f', '#c8822a', '#a34a8a', '#4a8fb8', '#b85850'];

let popover = null;

function modelsWithData(ctx) {
  const dashboard = ctx.state.dashboard;
  const models = (dashboard && dashboard.models) || [];
  return models.filter((model) => model.has_data && Array.isArray(model.records) && model.records.length);
}

function resolveSelection(ctx, models) {
  const ids = models.map((model) => model.id);
  const fromRoute = ctx.route.params && ctx.route.params.get('models');
  const candidate = fromRoute
    ? String(fromRoute).split(',').map((item) => item.trim()).filter(Boolean)
    : (ctx.state.compareModels || []);
  const filtered = candidate.filter((id) => ids.includes(id));
  if (filtered.length >= 2) return filtered.slice(0, MAX_MODELS);
  if (filtered.length === 1) {
    const fallback = ids.find((id) => id !== filtered[0]);
    return fallback ? [...filtered, fallback].slice(0, MAX_MODELS) : filtered;
  }
  return ids.slice(0, Math.min(3, MAX_MODELS));
}

function buildEntries(ctx) {
  const models = modelsWithData(ctx);
  return selection.map((id) => {
    const model = models.find((item) => item.id === id);
    if (!model) return null;
    const records = (model.records || []).slice().sort((a, b) => a.concurrency - b.concurrency);
    return {
      model: model.id,
      modelRef: model,
      summary: model.summary || {},
      records,
    };
  }).filter(Boolean);
}

/**
 * 读取 summary 里的指标，必要时由已有字段派生。
 *
 *  - prefill_tps：后端已算好（Σ输入token ÷ ΣTTFT）
 *  - prefill_tps_p95：用 P95 延迟反推的**下界**——P95 是慢请求，
 *    所以这是"最差那部分请求的预填充速度"，标注为下界而不是真分位数。
 */
/** 单条记录 / 单个档位的 Prefill 吞吐：输入 token ÷ TTFT。 */
function prefillOf(record, ttftKey = 'avg_ttft_ms') {
  const input = Number(record && record.input_tokens);
  const ttft = Number(record && record[ttftKey]);
  if (!(input > 0) || !(ttft > 0)) return null;
  return input / (ttft / 1000);
}

function metricValue(summary, key) {
  if (!summary) return null;
  if (key === 'prefill_tps_p95') {
    const input = Number(summary.input_tokens);
    const p95 = Number(summary.p95_ttft_ms);
    if (!(input > 0) || !(p95 > 0)) return null;
    return input / (p95 / 1000);
  }
  const value = summary[key];
  return Number.isFinite(value) ? value : null;
}

function formatMetric(unit, value) {
  if (!Number.isFinite(value)) return '—';
  switch (unit) {
    case 'ms': return fmtMs(value);
    case 'tps': return fmtTps(value);
    case 'pct': return fmtPct(value);
    case 'tokens': return tokenParts(value).exact;
    case 'secs': return fmtDuration(value);
    case 'concurrency': return fmtConcurrency(value);
    case 'count': return fmtInt(value);
    default: return fmtFixed(value, 2);
  }
}

function bestValueFor(metric) {
  const values = entries
    .map((entry) => metricValue(entry.summary, metric.key))
    .filter((value) => Number.isFinite(value));
  if (!values.length) return null;
  const max = Math.max(...values);
  const min = Math.min(...values);
  // 所有模型相同时没有"最优"可言（如成功率都 100%），
  // 否则会出现三列全标"最优"，标记失去意义。
  if (max === min) return null;
  return metric.better === 'lower' ? min : max;
}

function summaryTable() {
  const columns = [
    { key: 'label', label: '指标', align: 'left', render: (row) => html`<strong>${row.label}</strong>` },
    ...entries.map((entry) => ({
      key: entry.model,
      label: entry.model,
      sortable: false,
      render: (row) => {
        const value = metricValue(entry.summary, row.key);
        const text = formatMetric(row.unit, value);
        const best = row.better ? bestValueFor(row) : null;
        const isBest = best !== null && Number.isFinite(value) && value === best;
        return html`<span class="cell-model" style="justify-content:flex-end;gap:6px">
          <span class="${isBest ? 'num-strong is-good' : ''}">${text}</span>
          ${isBest ? html`<span class="badge badge--good">最优</span>` : raw('')}
        </span>`;
      },
    })),
  ];

  return renderTable({
    columns,
    rows: summaryMetrics(),
    ariaLabel: '所选模型汇总指标并排对比',
    emptyText: '暂无数据',
  });
}

/**
 * 每一并发档位里，各指标的「最优值」。
 *
 * Prefill / Decode / 成功率都是越高越好，所以取每档的最大值；
 * 表格渲染时把等号命中的单元格加粗，一眼看出该档谁最强。
 * 全部相同（如都 100%）时不标记，避免整行加粗反而失去意义。
 */
function bestByLevel() {
  const levels = [];
  entries.forEach((entry) => entry.records.forEach((record) => {
    if (!levels.includes(record.concurrency)) levels.push(record.concurrency);
  }));

  const map = new Map();
  levels.forEach((level) => {
    const recs = entries
      .map((entry) => entry.records.find((r) => r.concurrency === level))
      .filter(Boolean);
    const pick = (fn, dir = 'max') => {
      const vals = recs.map(fn).filter((v) => Number.isFinite(v) && v > 0);
      if (!vals.length) return null;
      const max = Math.max(...vals);
      const min = Math.min(...vals);
      // 全相同则无"最优"可言
      if (max === min) return null;
      return dir === 'min' ? min : max;
    };
    map.set(level, {
      // TTFT 越低越好，取每档最小值；其余三项越高越好。
      ttft: pick((r) => Number(r.avg_ttft_ms), 'min'),
      prefill: pick((r) => prefillOf(r)),
      decode: pick((r) => Number(r.avg_output_speed_tps)),
      success: pick((r) => Number(r.success_rate)),
    });
  });
  return map;
}

/** 值是否等于该档最优（浮点容差）。 */
function isTop(value, best) {
  if (best === null || best === undefined || !Number.isFinite(value)) return false;
  return Math.abs(value - best) < Math.max(best * 1e-6, 1e-9);
}

function concurrencyTable() {
  const levels = [];
  entries.forEach((entry) => entry.records.forEach((record) => {
    if (!levels.includes(record.concurrency)) levels.push(record.concurrency);
  }));
  levels.sort((a, b) => a - b);

  const rows = levels.map((level) => ({ level }));
  const columns = [
    {
      key: 'level',
      label: '并发',
      align: 'left',
      render: (row) => html`<strong>${fmtConcurrency(row.level)}</strong>`,
    },
    ...entries.map((entry) => ({
      key: entry.model,
      label: entry.model,
      render: (row) => {
        const record = entry.records.find((item) => item.concurrency === row.level);
        if (!record) return html`<span class="text-faint">—</span>`;
        // 左轴口径决定这里的第一行：TTFT 模式给延迟（ms），
        // Prefill 模式给预填充吞吐（t/s）。第二行固定是 Decode，
        // 保证任何模式下两个核心指标都在。
        const prefillMode = leftMetric() === 'prefill';
        const prefillValue = prefillOf(record);
        const best = bestByLevel().get(row.level) || {};
        const ttftTop = isTop(Number(record.avg_ttft_ms), best.ttft);
        const prefillTop = isTop(prefillValue, best.prefill);
        const decodeTop = isTop(Number(record.avg_output_speed_tps), best.decode);
        const successTop = isTop(Number(record.success_rate), best.success);

        // 左轴口径决定第一行：TTFT 模式给延迟（ms），Prefill 模式给吞吐（t/s）。
        // 该档最优值加粗（Prefill/Decode/成功率都是越高越好）。
        const head = prefillMode
          ? html`<span class="metric-pair__row">
              <span class="metric-pair__label">Prefill</span>
              <span class="metric-pair__value${prefillTop ? ' is-best' : ''}">${prefillValue === null ? html`<span class="text-faint">—</span>` : tpsValue(prefillValue)}</span>
            </span>`
          : html`<span class="metric-pair__row">
              <span class="metric-pair__label">TTFT</span>
              <span class="metric-pair__value${ttftTop ? ' is-best' : ''}">${msValue(record.avg_ttft_ms)}</span>
            </span>`;
        return html`<span class="metric-pair">
          ${head}
          <span class="metric-pair__row">
            <span class="metric-pair__label">Decode</span>
            <span class="metric-pair__value${decodeTop ? ' is-best' : ''}">${tpsValue(record.avg_output_speed_tps)}</span>
          </span>
          <span class="metric-pair__row">
            <span class="metric-pair__label">成功率</span>
            <span class="metric-pair__value">
              <span class="badge badge--${successTone(record.success_rate)}${successTop ? ' is-best' : ''}">${fmtPct(record.success_rate, 1)}</span>
            </span>
          </span>
        </span>`;
      },
    })),
  ];

  return renderTable({
    columns,
    rows,
    ariaLabel: '所选模型各并发 TTFT 与 Decode 输出速度对比',
    emptyText: '暂无可对比的并发记录',
  });
}

function radarData() {
  const labels = CAPABILITIES.map((capability) => capability.label);
  // 与「能力评分与算法」表使用**同一套绝对分**。
  //
  // 之前雷达用「所选模型间相对归一」，导致同一指标在雷达和表格里是两个数
  // （如 xk-lead 综合吞吐：雷达 100 分、表格 87 分），读者无法对照。
  // 现在统一为绝对分：一处计算、两处展示。撞顶问题改由参考值标定解决。
  const series = entries.map((entry) => ({
    label: entry.model,
    data: CAPABILITIES.map((capability) => {
      const score = capabilityScore(capability.key, entry);
      return score === null ? 0 : Math.round(score * 10) / 10;
    }),
  }));
  return { labels, series };
}

/**
 * 能力评分表：把雷达图背后的算式摊开，避免"归一化"变成黑箱。
 * 每行一个能力维度，列出算法与各模型的原始值 / 得分。
 */
/** 成功率徽标配色：达标（≥95%）绿、可用（≥80%）黄、其余红。 */
function successTone(rate) {
  const value = Number(rate);
  if (!Number.isFinite(value)) return 'outline';
  if (value >= 95) return 'good';
  if (value >= 80) return 'warn';
  return 'bad';
}

function capabilityTable() {
  const columns = [
    {
      key: 'capability',
      label: '能力',
      align: 'left',
      render: (row) => html`
        <span class="cap-cell">
          <strong>${row.label}</strong>
          <span class="cell-sub">${row.hint}</span>
        </span>`,
    },
    {
      key: 'formula',
      label: '换算方式',
      align: 'left',
      render: (row) => html`<span class="cell-sub cell-sub--mono">${row.formula}</span>`,
    },
    ...entries.map((entry) => ({
      key: entry.model,
      label: entry.model,
      sortable: false,
      render: (row) => {
        const score = capabilityScore(row.key, entry); // 绝对分
        const rawValue = row.raw(entry);
        const rawText = row.rawText(rawValue);
        return html`<span class="cell-model" style="justify-content:flex-end;gap:6px">
          <span class="${score !== null ? 'num-strong' : 'text-faint'}">${score === null ? '—' : fmtFixed(score, 1)}</span>
          <span class="cell-sub">${rawText}</span>
        </span>`;
      },
    })),
  ];

  return renderTable({
    columns,
    rows: CAPABILITIES,
    ariaLabel: '能力维度换算方式与各模型得分',
    emptyText: '暂无数据',
  });
}

/**
 * 左轴口径，可由 URL 参数 ?left= 切换，默认 TTFT：
 *   left=ttft     左轴 TTFT (ms) —— 看"首 token 最快"
 *   left=prefill  左轴 Prefill 吞吐 (t/s) —— 看"预填充带宽"
 * 选 prefill 但数据不足（protocol v1 无 input_tokens）时自动回退 TTFT。
 */
function leftMetric() {
  const params = (currentRoute && currentRoute.params) || null;
  const requested = params ? params.get('left') : null;
  if (requested === 'prefill') {
    return hasPrefillData(entries) ? 'prefill' : 'ttft';
  }
  return 'ttft';
}

/** 左轴口径切换控件。 */
function leftSwitch(ctx) {
  const prefillAvailable = hasPrefillData(entries);
  const active = leftMetric();
  const date = currentDate;
  const make = (value, label, enabled) => {
    const href = `#/compare?date=${encodeURIComponent(date)}&left=${value}`;
    const cls = `level-chip${active === value ? ' is-active' : ''}${enabled ? '' : ' is-disabled'}`;
    return enabled
      ? html`<a class="${cls}" href="${href}">${label}</a>`
      : html`<span class="${cls}" title="该日期无输入 token 数，无法换算 Prefill 吞吐">${label}</span>`;
  };
  return html`
    <div class="level-picker">
      <span class="level-picker__label">左轴</span>
      ${make('ttft', 'TTFT (ms)', true)}
      ${make('prefill', 'Prefill (t/s)', prefillAvailable)}
      <span class="hint" style="margin-left:8px">右轴固定为 Decode 输出速度</span>
    </div>
  `;
}

function overlayTitle() {
  return leftMetric() === 'prefill'
    ? 'Prefill 与 Decode 吞吐叠加'
    : 'TTFT 与 Decode 输出速度叠加';
}

function overlaySubtitle() {
  if (leftMetric() === 'prefill') {
    return '实线 = Prefill 有效吞吐（输入 token ÷ TTFT）· 虚线 = Decode · 统一 t/s，对数刻度 · 均含排队与网络时间';
  }
  return '实线 = TTFT（左轴 ms，越低越好）· 虚线 = Decode（右轴 t/s）· 该日期为 protocol v1 记录，无输入 token 数，无法换算 Prefill 吞吐';
}

/**
 * 叠加图的 HTML 图例。
 *
 * 每条数据集画一段真实的线段（实线/虚线），颜色对应模型。
 * 不用 canvas 图例是因为 Chart.js 会按曲线张力绘制样本，虚线会变波浪。
 */
function overlayLegend() {
  if (!entries.length) return raw('');
  const prefillMode = leftMetric() === 'prefill';
  return html`
    <div class="chart-legend" role="list">
      ${entries.map((entry, index) => html`
        <span class="chart-legend__group" role="listitem">
          <span class="chart-legend__item">
            <svg class="chart-legend__swatch" viewBox="0 0 26 8" width="26" height="8" aria-hidden="true">
              <line x1="0" y1="4" x2="26" y2="4" stroke-width="2"
                    stroke="var(--legend-${index}, currentColor)" />
            </svg>
            <span>${entry.model} · ${prefillMode ? 'Prefill' : 'TTFT'}</span>
          </span>
          <span class="chart-legend__item">
            <svg class="chart-legend__swatch" viewBox="0 0 26 8" width="26" height="8" aria-hidden="true">
              <line x1="0" y1="4" x2="26" y2="4" stroke-width="2" stroke-dasharray="5 4"
                    stroke="var(--legend-${index}, currentColor)" />
            </svg>
            <span>${entry.model} · Decode</span>
          </span>
        </span>
      `)}
    </div>
  `;
}

function resultsBody(ctx) {
  if (entries.length < 2) {
    return html`
      <section class="card">
        ${emptyState({
          iconName: 'compare',
          title: '请选择至少 2 个模型',
          text: '在上方「选择模型」里勾选要对比的模型，至少 2 个、最多 6 个。',
        })}
      </section>
    `;
  }

  const rad = radarData();

  return html`
    ${leftSwitch(ctx)}

    <div class="chart-grid">
      ${chartCard({
        id: 'compare-overlay',
        title: overlayTitle(),
        subtitle: overlaySubtitle(),
        ariaLabel: '所选模型预填充与解码吞吐随并发变化叠加图',
        wide: true,
        filename: `compare-overlay-${currentDate}.png`,
      })}
      <div class="chart-legend-host" style="${entries.map((_, i) => `--legend-${i}:${LEGEND_COLORS[i % LEGEND_COLORS.length]}`).join(';')}">
        ${overlayLegend()}
      </div>
      ${chartCard({
        id: 'compare-success',
        title: '成功率对比',
        subtitle: '0–100%',
        ariaLabel: '所选模型各并发成功率对比折线图',
        filename: `compare-success-${currentDate}.png`,
      })}
      ${chartCard({
        id: 'compare-radar',
        title: '能力雷达',
        subtitle: 'Prefill / Decode / 并发承载 / 综合吞吐 / 成功率 · 0–100 分制，与下方表格同一套分数',
        ariaLabel: '所选模型五项能力得分雷达图',
        filename: `compare-radar-${currentDate}.png`,
      })}
    </div>

    <section class="card">
      <div class="card__head">
        <div class="card__titles">
          <h2 class="card__title">能力评分与算法</h2>
          <p class="card__sub">
            雷达图与本表使用**同一套绝对分**（固定参考值换算），两处数字可直接对照。
            参考值按当前部署实测标定，若规模变化需重新校准（见代码 CAPABILITY_SCALE）。
          </p>
        </div>
      </div>
      <div class="card__body card__body--flush" data-compare-capability>${capabilityTable()}</div>
    </section>

    <section class="card">
      <div class="card__head">
        <div class="card__titles">
          <h2 class="card__title">并排指标表</h2>
          <p class="card__sub">按 ${fmtDateLabel(currentDate)} 的汇总（按请求数加权）</p>
        </div>
      </div>
      <div class="card__body card__body--flush" data-compare-summary>${summaryTable()}</div>
    </section>

    <section class="card">
      <div class="card__head">
        <div class="card__titles">
          <h2 class="card__title">各并发明细</h2>
          <p class="card__sub">${leftMetric() === 'prefill'
            ? '每个并发档位列出 Prefill 吞吐（t/s）、Decode 输出速度（t/s）与成功率'
            : '每个并发档位列出 TTFT（ms）、Decode 输出速度（t/s）与成功率'} · <strong>加粗</strong> = 该档最优（TTFT 最低，其余最高）</p>
        </div>
      </div>
      <div class="card__body card__body--flush" data-compare-levels>${concurrencyTable()}</div>
    </section>
  `;
}

function checkedList(ctx) {
  const models = modelsWithData(ctx);
  return html`
    <div class="check-list" role="group" aria-label="选择对比模型">
      ${models.map((model) => html`
        <button class="check-item" type="button" role="checkbox"
                aria-checked="${selection.includes(model.id) ? 'true' : 'false'}"
                data-compare-id="${model.id}">
          <span class="check-item__box" aria-hidden="true">${icon('check', { size: 10, className: '' })}</span>
          <span class="check-item__name">${model.id}</span>
          <span class="check-item__meta">${Number.isFinite(model.summary && model.summary.avg_ttft_ms) ? fmtMs(model.summary.avg_ttft_ms) : '—'}</span>
        </button>
      `)}
      ${models.length ? raw('') : html`<p class="date-empty">没有可对比的模型</p>`}
    </div>
  `;
}

function controls(ctx) {
  const models = modelsWithData(ctx);
  return html`
    <div class="controls">
      <div class="popover-wrap">
        <button class="btn btn-outline" type="button" id="compare-select-btn"
                aria-haspopup="dialog" aria-expanded="false" aria-controls="compare-select-panel">
          ${icon('sliders', { size: 14 })}选择模型
          <span class="badge badge--info">${selection.length}</span>
        </button>
        <div class="popover" id="compare-select-panel" role="dialog" aria-label="选择对比模型" hidden>
          <div data-compare-check-list>${checkedList(ctx)}</div>
          <div class="popover__foot">
            <span class="hint">2–${MAX_MODELS} 个模型</span>
            <button class="btn btn-ghost btn-sm" type="button" data-action="compare-all">全选</button>
          </div>
        </div>
      </div>
      <span class="hint">${models.length} 个模型有数据 · 对比日期 ${fmtDateLabel(currentDate)}</span>
      <div class="controls__spacer"></div>
      <a class="btn btn-outline btn-sm" href="${ctx.exportUrl(null)}">${icon('download', { size: 13, className: 'ico ico--sm' })}导出当日 CSV</a>
    </div>
  `;
}

export function render(ctx) {
  const dashboard = ctx.state.dashboard;
  if (!dashboard) return html`<div class="view"></div>`;

  const models = modelsWithData(ctx);
  currentDate = ctx.route.date || dashboard.date || ctx.state.date || ctx.state.today;

  if (models.length < 2) {
    return html`
      <div class="view" data-view="compare">
        ${viewHead({
          title: html`多模型对比`,
          badge: html`<span class="badge badge--outline">${fmtDateLabel(currentDate)}</span>`,
          sub: ['至少需要 2 个模型在同一日期有数据才能对比'],
        })}
        <section class="card">
          ${emptyState({
            iconName: 'compare',
            title: '可对比的模型不足',
            text: ctx.state.dashboard.models && ctx.state.dashboard.models.length
              ? '当前日期只有不到 2 个模型有数据。可以运行全量测试，或切换到其他日期。'
              : '还没有任何模型数据，先运行一次测试。',
            actions: [
              { label: '运行全部模型', action: 'run-test', kind: 'primary' },
              { label: '返回概览', action: 'go-overview' },
            ],
          })}
        </section>
      </div>
    `;
  }

  selection = resolveSelection(ctx, models);
  entries = buildEntries(ctx);
  currentRoute = ctx.route || null;
  if (typeof ctx.setCompareModels === 'function') ctx.setCompareModels(selection);

  return html`
    <div class="view" data-view="compare">
      ${viewHead({
        title: html`多模型对比`,
        badge: html`<span class="badge badge--outline">${fmtDateLabel(currentDate)}</span>`,
        sub: ['勾选 2–6 个模型，对比预填充与解码吞吐随并发的表现，并按能力维度看综合实力'],
      })}
      ${controls(ctx)}
      <div data-compare-body>${resultsBody(ctx)}</div>
    </div>
  `;
}

function updateChecks(root) {
  Array.prototype.forEach.call(root.querySelectorAll('[data-compare-id]'), (item) => {
    item.setAttribute('aria-checked', String(selection.includes(item.dataset.compareId)));
  });
  const counter = root.querySelector('#compare-select-btn .badge');
  if (counter) counter.textContent = String(selection.length);
}

function refreshBody(root, ctx) {
  entries = buildEntries(ctx);
  destroyCharts();
  const host = root.querySelector('[data-compare-body]');
  if (host) setHtml(host, resultsBody(ctx));
  updateChecks(root);
  bindTableScrollHints(root);
  mountCharts();
}

function mountCharts() {
  if (entries.length < 2) return;
  const rad = radarData();
  const left = leftMetric();
  mountChart('compare-overlay', (theme) => compareOverlayPreset(entries, theme, { left }));
  mountChart('compare-success', (theme) => compareSuccessPreset(entries, theme));
  mountChart('compare-radar', (theme) => radarPreset(rad.labels, rad.series, theme));
}

export function bind(root, ctx) {
  bindModelAvatars(root);
  bindTableScrollHints(root);

  const trigger = root.querySelector('#compare-select-btn');
  const panel = root.querySelector('#compare-select-panel');
  if (popover) popover.destroy();
  popover = createPopover({ trigger, panel });

  root.addEventListener('click', (event) => {
    const item = event.target.closest('[data-compare-id]');
    if (!item) return;
    event.preventDefault();
    const id = item.dataset.compareId;
    const next = new Set(selection);
    if (next.has(id)) {
      if (next.size <= 2) {
        ctx.toast('至少保留 2 个模型', { type: 'warn', duration: 2200 });
        return;
      }
      next.delete(id);
    } else {
      if (next.size >= MAX_MODELS) {
        ctx.toast(`最多对比 ${MAX_MODELS} 个模型`, { type: 'warn', duration: 2200 });
        return;
      }
      next.add(id);
    }
    const ordered = modelsWithData(ctx)
      .map((model) => model.id)
      .filter((modelId) => next.has(modelId));
    selection = ordered;
    if (typeof ctx.setCompareModels === 'function') ctx.setCompareModels(selection);
    if (typeof ctx.syncUrl === 'function') {
      ctx.syncUrl(ctx.hashFor('compare', {
        params: { models: selection.join(','), date: ctx.route.date || '' },
      }));
    }
    refreshBody(root, ctx);
  });

  root.addEventListener('click', (event) => {
    const selectAll = event.target.closest('[data-action="compare-all"]');
    if (!selectAll) return;
    event.preventDefault();
    selection = modelsWithData(ctx).map((model) => model.id).slice(0, MAX_MODELS);
    if (typeof ctx.setCompareModels === 'function') ctx.setCompareModels(selection);
    if (typeof ctx.syncUrl === 'function') {
      ctx.syncUrl(ctx.hashFor('compare', {
        params: { models: selection.join(','), date: ctx.route.date || '' },
      }));
    }
    refreshBody(root, ctx);
  });
}

export function mount(root, ctx) {
  if (typeof ctx.rememberCompare === 'function') ctx.rememberCompare(selection);
  mountCharts();
}

export function destroy() {
  if (popover) {
    popover.destroy();
    popover = null;
  }
}
