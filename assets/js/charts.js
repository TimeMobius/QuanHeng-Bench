// ---------------------------------------------------------------------------
// charts.js — Chart.js 封装
//   · 颜色全部读 CSS 变量（深色模式切换后 refreshCharts() 重绘）
//   · 并发轴用等距 category 轴 + 真实并发标签（1,2,4,8…）
//   · 单位不混轴：TTFT(ms) 用左轴，吞吐(t/s) 用右轴
//   · 每张图可 toBase64Image() 导出 PNG
// ---------------------------------------------------------------------------

import { cssVar } from './dom.js';
import { fmtMs, fmtTps, fmtPct, fmtConcurrency, fmtInt, fmtFixed } from './format.js';

const registry = new Map();
let loaderPromise = null;

/** 趋势指标元数据（趋势视图与图表共用）。 */
export const TREND_METRICS = [
  { key: 'ttft', label: '平均 TTFT', unit: 'ms' },
  { key: 'p50', label: 'P50 延迟', unit: 'ms' },
  { key: 'p95', label: 'P95 延迟', unit: 'ms' },
  { key: 'p99', label: 'P99 延迟', unit: 'ms' },
  { key: 'prefill', label: '填充速度 (Prefill)', unit: 'tps' },
  { key: 'tps', label: '聚合输出', unit: 'tps' },
  { key: 'output', label: '输出速度', unit: 'tps' },
  { key: 'success', label: '成功率', unit: 'pct' },
];

export const METRIC_BY_KEY = Object.fromEntries(TREND_METRICS.map((metric) => [metric.key, metric]));

/* ------------------------------ 主题 & 工具 ------------------------------ */

export function readTheme() {
  const palette = ['--chart-1', '--chart-2', '--chart-3', '--chart-4', '--chart-5', '--chart-6']
    .map((name, index) => cssVar(name, ['#5b5bd6', '#0d9aa8', '#d9871a', '#d94f6f', '#7c63d8', '#3d8f59'][index]));
  return {
    font: cssVar('--font-sans', 'system-ui, sans-serif'),
    text: cssVar('--text', '#16202f'),
    muted: cssVar('--text-muted', '#586279'),
    faint: cssVar('--text-faint', '#8792a7'),
    grid: cssVar('--chart-grid', 'rgba(22,32,47,.09)'),
    surface: cssVar('--chart-surface', '#ffffff'),
    palette,
  };
}

export function colorFor(theme, index) {
  return theme.palette[index % theme.palette.length];
}

function withAlpha(color, alpha) {
  const hex = String(color || '').trim();
  const short = /^#([0-9a-f])([0-9a-f])([0-9a-f])$/i.exec(hex);
  const full = short ? `#${short[1]}${short[1]}${short[2]}${short[2]}${short[3]}${short[3]}` : hex;
  const match = /^#([0-9a-f]{6})$/i.exec(full);
  if (!match) return full;
  const suffix = Math.round(Math.max(0, Math.min(1, alpha)) * 255).toString(16).padStart(2, '0');
  return `${full}${suffix}`;
}

function compactNumber(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return '';
  const abs = Math.abs(num);
  if (abs >= 1_000_000) return `${fmtFixed(num / 1_000_000, 1)}M`;
  if (abs >= 1000) return `${fmtFixed(num / 1000, 1)}k`;
  return fmtInt(num);
}

export function unitFormatter(unit) {
  switch (unit) {
    case 'ms': return (value) => fmtMs(value);
    case 'tps': return (value) => fmtTps(value);
    case 'pct': return (value) => fmtPct(value);
    case 'tokens': return (value) => fmtInt(value);
    case 'count': return (value) => fmtInt(value);
    default: return (value) => fmtFixed(value, 2);
  }
}

/** 图表库就绪（本地 UMD，不引 CDN）。 */
export function chartLibraryReady() {
  if (window.Chart) return Promise.resolve(window.Chart);
  if (!loaderPromise) {
    loaderPromise = new Promise((resolve, reject) => {
      const started = Date.now();
      const poll = () => {
        if (window.Chart) {
          resolve(window.Chart);
          return;
        }
        if (Date.now() - started > 10_000) {
          reject(new Error('Chart.js 未加载（/assets/vendor/chart.js/chart.umd.min.js）'));
          return;
        }
        window.setTimeout(poll, 60);
      };
      poll();
    });
  }
  return loaderPromise;
}

export function chartAvailable() {
  return Boolean(window.Chart);
}

/* ------------------------------ 配置工厂 ------------------------------ */

function baseOptions(theme) {
  return {
    responsive: true,
    maintainAspectRatio: false,
    animation: false,
    interaction: { mode: 'index', intersect: false },
    layout: { padding: { top: 6, right: 8, bottom: 0, left: 0 } },
    plugins: {
      legend: {
        display: true,
        position: 'bottom',
        align: 'start',
        labels: {
          color: theme.muted,
          usePointStyle: true,
          pointStyle: 'circle',
          boxWidth: 7,
          boxHeight: 7,
          padding: 14,
          font: { size: 11, family: theme.font },
        },
      },
      tooltip: {
        backgroundColor: theme.surface,
        titleColor: theme.text,
        bodyColor: theme.muted,
        borderColor: theme.grid,
        borderWidth: 1,
        cornerRadius: 8,
        padding: 10,
        boxPadding: 4,
        usePointStyle: true,
        titleFont: { size: 12, family: theme.font, weight: '600' },
        bodyFont: { size: 12, family: theme.font },
        callbacks: {},
      },
    },
  };
}

function tooltipCallbacks(theme) {
  return {
    label(context) {
      const dataset = context.dataset || {};
      const unit = dataset.hcUnit || '';
      const parsed = context.parsed;
      let value = parsed;
      if (parsed && typeof parsed === 'object') {
        value = context.chart.options.indexAxis === 'y' ? parsed.x : parsed.y;
      }
      const format = unitFormatter(unit);
      const prefix = dataset.label ? `${dataset.label}: ` : '';
      return `${prefix}${format(value)}`;
    },
    title(items) {
      if (!items || !items.length) return '';
      const item = items[0];
      if (item.dataset && item.dataset.hcTitle) return item.dataset.hcTitle;
      return String(item.label || '');
    },
  };
}

function categoryScale(theme, labels, title) {
  return {
    type: 'category',
    labels,
    grid: { display: false, drawTicks: false },
    border: { color: theme.grid },
    title: title
      ? { display: true, text: title, color: theme.faint, font: { size: 11, family: theme.font } }
      : { display: false },
    ticks: {
      color: theme.muted,
      font: { size: 11, family: theme.font },
      padding: 6,
      autoSkip: false,
      maxRotation: 0,
      minRotation: 0,
    },
  };
}

function valueScale(theme, options = {}) {
  const {
    position = 'left',
    title = '',
    showGrid = position === 'left',
    min,
    max,
    tickFormatter = compactNumber,
    beginAtZero = true,
    type = 'linear',
  } = options;
  return {
    type,
    position,
    beginAtZero: type === 'logarithmic' ? false : beginAtZero,
    min,
    max,
    grid: {
      display: true,
      color: theme.grid,
      drawTicks: false,
      drawOnChartArea: showGrid,
      lineWidth: 1,
    },
    border: { display: false },
    title: title
      ? { display: true, text: title, color: theme.faint, font: { size: 11, family: theme.font } }
      : { display: false },
    ticks: {
      color: theme.muted,
      font: { size: 11, family: theme.font },
      padding: 6,
      maxTicksLimit: 6,
      callback: tickFormatter,
    },
  };
}

function logScale(theme, options = {}) {
  return valueScale(theme, { ...options, type: 'logarithmic' });
}

/** 并发跨越过大（最高/最低 ≥ 20 倍）时，TTFT 折线改用对数 Y 轴，低并发段才看得清。 */
export function ttftUsesLogAxis(rows) {
  const values = [];
  rows.forEach((row) => {
    ['avg_ttft_ms', 'p50_ttft_ms', 'p95_ttft_ms', 'p99_ttft_ms'].forEach((key) => {
      const value = Number(row[key]);
      if (Number.isFinite(value) && value > 0) values.push(value);
    });
  });
  if (values.length < 2) return false;
  const min = Math.min(...values);
  const max = Math.max(...values);
  return min > 0 && max / min >= 20;
}

function lineDataset(options) {
  const {
    label,
    data,
    color,
    dash = [],
    fill = false,
    showPoints = true,
    unit = '',
    axis = 'y',
    width,
    title = '',
  } = options;
  return {
    label,
    data,
    borderColor: color,
    backgroundColor: fill ? withAlpha(color, 0.16) : color,
    borderWidth: width || (fill ? 2.4 : 1.8),
    borderDash: dash,
    fill: fill ? 'origin' : false,
    tension: 0.32,
    pointRadius: showPoints ? 3.4 : 0,
    pointHoverRadius: 5,
    pointBackgroundColor: color,
    pointBorderColor: color,
    pointBorderWidth: 0,
    yAxisID: axis,
    hcUnit: unit,
    hcTitle: title,
  };
}

function barDataset(options) {
  const {
    label,
    data,
    color,
    unit = '',
    axis = 'y',
    alpha = 0.85,
    stack,
  } = options;
  return {
    label,
    data,
    backgroundColor: withAlpha(color, alpha),
    hoverBackgroundColor: color,
    borderColor: color,
    borderWidth: 0,
    borderRadius: 5,
    maxBarThickness: 26,
    yAxisID: axis,
    stack,
    hcUnit: unit,
  };
}

function backgroundPlugin(color) {
  return {
    id: 'hcBackground',
    beforeDraw(chart) {
      const { ctx } = chart;
      ctx.save();
      ctx.globalCompositeOperation = 'destination-over';
      ctx.fillStyle = color;
      ctx.fillRect(0, 0, chart.width, chart.height);
      ctx.restore();
    },
  };
}

function finalize(theme, config, scales, tooltip) {
  const options = baseOptions(theme);
  options.plugins.tooltip.callbacks = tooltipCallbacks(theme);
  if (tooltip) options.plugins.tooltip.callbacks = { ...options.plugins.tooltip.callbacks, ...tooltip };
  options.scales = scales;
  config.options = options;
  config.plugins = [backgroundPlugin(theme.surface)];
  return config;
}

/* ------------------------------ 预设图表 ------------------------------ */

/** 模型详情：TTFT + 分位（avg / P50 / P95 / P99）。 */
export function ttftPreset(rows, theme) {
  const labels = rows.map((row) => fmtConcurrency(row.concurrency));
  const series = [
    lineDataset({ label: '平均 TTFT', data: rows.map((r) => r.avg_ttft_ms), color: colorFor(theme, 0), fill: true, unit: 'ms' }),
    lineDataset({ label: 'P95', data: rows.map((r) => r.p95_ttft_ms), color: colorFor(theme, 2), dash: [6, 3], unit: 'ms', showPoints: false }),
  ];
  const yScale = ttftUsesLogAxis(rows)
    ? logScale(theme, { title: 'TTFT (ms) · 对数轴' })
    : valueScale(theme, { title: 'TTFT (ms)', tickFormatter: compactNumber });

  return finalize(theme, { type: 'line', data: { labels, datasets: series } }, {
    x: categoryScale(theme, labels, '并发'),
    y: yScale,
  });
}

/** 模型详情：双 Y 轴（输出速度 / 聚合输出）。 */
/**
 * 模型详情：Decode 速度分布（与 TTFT 分位图对称）。
 *
 * TTFT 是「越低越好」，其 P95 是上沿；Decode 是「越高越好」，其 P95 是下沿——
 * 读法相反，所以副标题写清楚。
 */
/**
 * 模型详情：填充速度随并发的变化（与 TTFT 图互斥，由全局口径决定）。
 *
 * 填充速度 = 该档每请求输入 token ÷ 平均 TTFT。v1 记录没有 input_tokens，
 * 这些点会是 null，图表自然断开而不是掉到 0。
 */
export function prefillPreset(rows, theme) {
  const value = (r) => {
    const input = Number(r.input_tokens);
    if (!(input > 0) || !(r.avg_ttft_ms > 0)) return null;
    return input / (r.avg_ttft_ms / 1000);
  };
  const slow = (r) => {
    const input = Number(r.input_tokens);
    if (!(input > 0) || !(r.p95_ttft_ms > 0)) return null;
    return input / (r.p95_ttft_ms / 1000);
  };
  const labels = rows.map((r) => fmtConcurrency(r.concurrency));
  return finalize(theme, {
    type: 'line',
    data: {
      labels,
      datasets: [
        lineDataset({
          label: '填充速度均值 (t/s)',
          data: rows.map(value),
          color: colorFor(theme, 0),
          fill: true,
          unit: 'tps',
        }),
        // P95：输入 token ÷ P95 延迟。与均值线同源、方向一致
        lineDataset({
          label: 'P95（最慢那档）',
          data: rows.map(slow),
          color: colorFor(theme, 2),
          dash: [6, 3],
          unit: 'tps',
          showPoints: false,
        }),
      ],
    },
  }, {
    x: categoryScale(theme, labels, '并发'),
    y: valueScale(theme, { title: '填充速度 (t/s)', beginAtZero: true }),
  });
}

export function decodePreset(rows, theme) {
  const hasPercentiles = rows.some((r) => Number(r.p95_output_speed_tps) > 0);
  const datasets = [
    lineDataset({
      label: '平均 Decode 速度',
      data: rows.map((r) => r.avg_output_speed_tps),
      color: colorFor(theme, 0),
      fill: true,
      unit: 'tps',
    }),
  ];
  if (hasPercentiles) {
    datasets.push(lineDataset({
      label: 'P95（最慢那部分请求）',
      data: rows.map((r) => r.p95_output_speed_tps || null),
      color: colorFor(theme, 2),
      dash: [6, 3],
      unit: 'tps',
      showPoints: false,
    }));
  }
  return finalize(theme, { type: 'line', data: { labels: rows.map((r) => fmtConcurrency(r.concurrency)), datasets } }, {
    x: categoryScale(theme, rows.map((r) => fmtConcurrency(r.concurrency)), '并发'),
    y: valueScale(theme, { title: 'Decode 速度 (t/s)', beginAtZero: true }),
  });
}

export function throughputPreset(rows, theme) {
  const labels = rows.map((row) => fmtConcurrency(row.concurrency));
  const series = [
    lineDataset({ label: '输出速度 (t/s)', data: rows.map((r) => r.avg_output_speed_tps), color: colorFor(theme, 1), fill: true, unit: 'tps', axis: 'y' }),
    lineDataset({ label: '聚合输出 (t/s)', data: rows.map((r) => r.avg_tps), color: colorFor(theme, 0), dash: [6, 3], unit: 'tps', axis: 'y1' }),
  ];
  return finalize(theme, { type: 'line', data: { labels, datasets: series } }, {
    x: categoryScale(theme, labels, '并发'),
    y: valueScale(theme, { title: '输出速度 (t/s)' }),
    y1: valueScale(theme, { position: 'right', title: '聚合输出 (t/s)', showGrid: false }),
  });
}

/** 模型详情：成功率折线（0–100）。 */
export function successPreset(rows, theme) {
  const labels = rows.map((row) => fmtConcurrency(row.concurrency));
  const series = [
    lineDataset({ label: '成功率', data: rows.map((r) => r.success_rate), color: colorFor(theme, 5), fill: true, unit: 'pct' }),
  ];
  return finalize(theme, { type: 'line', data: { labels, datasets: series } }, {
    x: categoryScale(theme, labels, '并发'),
    y: valueScale(theme, {
      title: '成功率 (%)',
      min: 0,
      max: 100,
      tickFormatter: (value) => `${fmtInt(value)}%`,
    }),
  });
}

/** 模型详情：综合柱状图（首字延迟左轴 ms，聚合输出/输出速度右轴 t/s）。 */
export function compositePreset(rows, theme) {
  const labels = rows.map((row) => fmtConcurrency(row.concurrency));
  const series = [
    barDataset({ label: 'TTFT (ms)', data: rows.map((r) => r.avg_ttft_ms), color: colorFor(theme, 0), unit: 'ms', axis: 'y' }),
    barDataset({ label: '输出速度 (t/s)', data: rows.map((r) => r.avg_output_speed_tps), color: colorFor(theme, 1), unit: 'tps', axis: 'y1' }),
    barDataset({ label: '聚合输出 (t/s)', data: rows.map((r) => r.avg_tps), color: colorFor(theme, 2), unit: 'tps', axis: 'y1' }),
  ];
  return finalize(theme, { type: 'bar', data: { labels, datasets: series } }, {
    x: categoryScale(theme, labels, '并发'),
    y: valueScale(theme, { title: '首字延迟 (ms)' }),
    y1: valueScale(theme, { position: 'right', title: '吞吐 (t/s)', showGrid: false }),
  });
}

/** 概览：各模型平均 TTFT 横向柱状图。 */
/**
 * 概览：各模型横向柱状图（通用）。
 *
 * spec: { pick, label, unit, tickFormatter, min?, inverse? }
 *   pick(model, records) → 数值；inverse 用于"越低越好"的指标（配色反序）。
 */
export function modelsBarPreset(models, theme, spec = {}) {
  const {
    pick = (model) => model.summary && model.summary.avg_ttft_ms,
    label = '平均 TTFT (ms)',
    unit = 'ms',
  } = spec;
  const usable = models.filter((model) => {
    const value = pick(model);
    return Number.isFinite(value);
  });
  const labels = usable.map((model) => (model.id.length > 22 ? `${model.id.slice(0, 21)}…` : model.id));
  const colors = usable.map((model, index) => (model.status === 'good'
    ? withAlpha(colorFor(theme, 0), 0.9)
    : model.status === 'warn'
      ? withAlpha(colorFor(theme, 2), 0.9)
      : model.status === 'bad'
        ? withAlpha(colorFor(theme, 3), 0.9)
        : withAlpha(colorFor(theme, 4), 0.55)));
  const config = {
    type: 'bar',
    data: {
      labels,
      datasets: [{
        label,
        data: usable.map((model) => pick(model)),
        backgroundColor: colors,
        borderRadius: 5,
        maxBarThickness: 22,
        hcUnit: unit,
      }],
    },
  };
  const options = baseOptions(theme);
  options.indexAxis = 'y';
  options.plugins.legend.display = false;
  options.plugins.tooltip.callbacks = tooltipCallbacks(theme);
  options.scales = {
    x: valueScale(theme, { title: label, showGrid: true }),
    y: {
      type: 'category',
      labels,
      grid: { display: false },
      border: { display: false },
      ticks: { color: theme.muted, font: { size: 11, family: theme.font }, padding: 4 },
    },
  };
  config.options = options;
  config.plugins = [backgroundPlugin(theme.surface)];
  return config;
}

/** 对比：TTFT（左轴 ms，实线）叠加输出速度（右轴 t/s，虚线），每个模型一色。 */
/**
 * 左轴口径：把 TTFT 换算成「填充速度」= input_tokens / TTFT。
 *
 * 为什么值得换：右轴是输出速度（t/s），左轴若也是 t/s，双轴就变成
 * 同一量纲的两个维度（预填充 vs 解码），读者不用在两套单位之间换算。
 *
 * 代价与前提（必须在 UI 里说清楚）：
 *   - TTFT 含排队与网络，所以这是「有效」预填充速率，不是纯算力；
 *   - 需要 input_tokens，只有 protocol v2 记录才有；v1 记录该项为 0，
 *     此时调用方应回退到 TTFT 口径。
 */
export function prefillTps(record) {
  const inputTokens = Number(record && record.input_tokens);
  const ttft = Number(record && record.avg_ttft_ms);
  if (!Number.isFinite(inputTokens) || inputTokens <= 0) return null;
  if (!Number.isFinite(ttft) || ttft <= 0) return null;
  return inputTokens / (ttft / 1000);
}

/** 所选模型是否具备计算填充速度的数据（protocol v2 + 有输入 token 数）。 */
export function hasPrefillData(entries) {
  return entries.some((entry) => (entry.records || []).some((record) => prefillTps(record) !== null));
}

export function compareOverlayPreset(entries, theme, options = {}) {
  const levels = [];
  entries.forEach((entry) => {
    entry.records.forEach((record) => {
      if (!levels.includes(record.concurrency)) levels.push(record.concurrency);
    });
  });
  levels.sort((a, b) => a - b);
  const labels = levels.map((level) => fmtConcurrency(level));

  const datasets = [];
  entries.forEach((entry, index) => {
    const color = colorFor(theme, index);
    const byLevel = new Map(entry.records.map((record) => [record.concurrency, record]));
    const leftIsPrefill = options.left !== 'ttft';
    datasets.push(lineDataset({
      label: `${entry.model} · ${leftIsPrefill ? 'Prefill' : 'TTFT'}`,
      data: levels.map((level) => {
        const record = byLevel.get(level);
        if (!record) return null;
        if (!leftIsPrefill) return Number(record.avg_ttft_ms);
        const value = prefillTps(record);
        return value === null ? null : Math.round(value * 10) / 10;
      }),
      color,
      fill: false,
      unit: leftIsPrefill ? 'tps' : 'ms',
      axis: 'y',
      title: entry.model,
    }));
    if (leftIsPrefill) {
      // 同为 t/s：并到左轴，用对数刻度同时容纳 ~50 与 ~1000 t/s。
      // 分成两根轴会让 Decode 虚线看起来像 Prefill 实线的"影子"，
      // 而两条轴各自动缩放时，线的相对高低不携带任何信息。
      datasets.push(lineDataset({
        label: `${entry.model} · Decode`,
        data: levels.map((level) => {
          const record = byLevel.get(level);
          const value = record ? Number(record.avg_output_speed_tps) : NaN;
          return Number.isFinite(value) && value > 0 ? value : null;
        }),
        color,
        dash: [5, 4],
        showPoints: false,
        unit: 'tps',
        axis: 'y',
        title: entry.model,
      }));
    } else {
      datasets.push(lineDataset({
        label: `${entry.model} · Decode t/s`,
        data: levels.map((level) => (byLevel.has(level) ? byLevel.get(level).avg_output_speed_tps : null)),
        color,
        dash: [5, 4],
        showPoints: false,
        unit: 'tps',
        axis: 'y1',
        title: entry.model,
      }));
    }
  });

  // TTFT 模式才是真正的"两种量纲"（ms vs t/s），交给双轴版本；
  // Prefill 模式下两条线同为 t/s，用一根对数轴，避免双轴相对高低失去意义。
  if (options.left === 'ttft') {
    const ttftValues = [];
    entries.forEach((entry) => {
      (entry.records || []).forEach((record) => {
        if (Number.isFinite(record.avg_ttft_ms) && record.avg_ttft_ms > 0) ttftValues.push(record.avg_ttft_ms);
      });
    });
    return ttftOverlay(theme, labels, datasets, ttftValues);
  }

  const config = finalize(theme, { type: 'line', data: { labels, datasets } }, {
    x: categoryScale(theme, labels, '并发'),
    y: logScale(theme, {
      title: '速度 (t/s，对数)',
    }),
  });
  return withHtmlLegend(config);
}

/**
 * 图例用线段（而不是圆点）表示数据集。
 *
 * 对比叠加图里同一模型有两条线：Prefill 实线、Decode 虚线，颜色相同、线型不同。
 * 默认的 usePointStyle 会把两者都画成同色圆点，读者无法区分——图例失去意义。
 */
/**
 * 图例改成「画一条真正的线段」，而不是默认的圆点或曲线样本。
 *
 * 背景：默认 usePointStyle 会把同一模型的两条线画成两个同色圆点，读者
 * 分不清实线是 Prefill、虚线是 Decode。而 usePointStyle:false + 矮 box
 * 会让 Chart.js 按数据集的 tension=0.32 绘制样本，虚线就变成了波浪线。
 *
 * Chart.js 4.x 的 `pointStyle: 'line'` 依赖 LineElement 注册，内嵌的 UMD
 * 构建里不保证可用，所以这里直接用 generateLabels 定制：把每条数据集
 * 描述成「一条从 x 到 x+width 的直线 + 该数据集的 borderDash」。
 */
/**
 * 叠加图关闭 canvas 图例，改由 HTML 渲染。
 *
 * 为什么不用 Chart.js 的图例：同一模型两条线要区分「实线/虚线」，而
 * Chart.js 的图例样本是按数据集 tension(0.32) 画曲线，虚线就成波浪；
 * 试过 pointStyle:'line'（依赖 LineElement 注册，UMD 里不可靠）、
 * 自定义 generateLabels + afterDraw 插件（自定义字段被内部丢弃、
 * 位置字段不可靠）。HTML 图例是唯一稳定可控的做法。
 */
function withHtmlLegend(config) {
  if (!config || !config.options || !config.options.plugins) return config;
  config.options.plugins.legend = { display: false };
  return config;
}

/** 左轴用 TTFT 时的双轴版本（两种量纲 ms 与 t/s，必须分开画）。 */
function ttftOverlay(theme, labels, datasets, ttftValues) {
  const ttftLog = ttftValues.length >= 2
    && Math.max(...ttftValues) / Math.min(...ttftValues) >= 20;
  const leftAxis = ttftLog
    ? logScale(theme, { title: 'TTFT (ms，越低越好)' })
    : valueScale(theme, { title: 'TTFT (ms，越低越好)', min: 0 });
  const rightAxis = valueScale(theme, {
    position: 'right',
    title: 'Decode 输出速度 (t/s，越高越好)',
    showGrid: false,
    min: 0,
  });
  const config = finalize(theme, { type: 'line', data: { labels, datasets } }, {
    x: categoryScale(theme, labels, '并发'),
    y: leftAxis,
    y1: rightAxis,
  });
  return withHtmlLegend(config);
}

/** 对比：成功率（0–100）多模型叠加。 */
export function compareSuccessPreset(entries, theme) {
  const levels = [];
  entries.forEach((entry) => entry.records.forEach((record) => {
    if (!levels.includes(record.concurrency)) levels.push(record.concurrency);
  }));
  levels.sort((a, b) => a - b);
  const labels = levels.map((level) => fmtConcurrency(level));
  const datasets = entries.map((entry, index) => {
    const byLevel = new Map(entry.records.map((record) => [record.concurrency, record]));
    return lineDataset({
      label: entry.model,
      data: levels.map((level) => (byLevel.has(level) ? byLevel.get(level).success_rate : null)),
      color: colorFor(theme, index),
      unit: 'pct',
    });
  });
  return finalize(theme, { type: 'line', data: { labels, datasets } }, {
    x: categoryScale(theme, labels, '并发'),
    y: valueScale(theme, { title: '成功率 (%)', min: 0, max: 100, tickFormatter: (value) => `${fmtInt(value)}%` }),
  });
}

/**
 * 对比：单指标多模型折线。
 *
 * 每个指标一张图（而不是双轴叠加），双轴会让两条不同量纲的曲线互相误导：
 * 读者无法从"哪条线更高"判断优劣，因为左右轴各自独立缩放。
 *
 * spec: { key, axisTitle, unit, min?, max?, tickFormatter?, log? }
 */
export function compareMetricPreset(entries, theme, spec) {
  const { key, axisTitle, unit = '', min, max, tickFormatter, log = false } = spec;
  const levels = [];
  entries.forEach((entry) => {
    entry.records.forEach((record) => {
      if (!levels.includes(record.concurrency)) levels.push(record.concurrency);
    });
  });
  levels.sort((a, b) => a - b);
  const labels = levels.map((level) => fmtConcurrency(level));

  const datasets = entries.map((entry, index) => {
    const byLevel = new Map(entry.records.map((record) => [record.concurrency, record]));
    return lineDataset({
      label: entry.model,
      data: levels.map((level) => {
        const record = byLevel.get(level);
        const value = record ? Number(record[key]) : NaN;
        return Number.isFinite(value) ? value : null;
      }),
      color: colorFor(theme, index),
      unit,
      title: entry.model,
    });
  });

  const y = log
    ? logScale(theme, { title: axisTitle, tickFormatter })
    : valueScale(theme, { title: axisTitle, min, max, tickFormatter });

  return finalize(theme, { type: 'line', data: { labels, datasets } }, {
    x: categoryScale(theme, labels, '并发'),
    y,
  });
}

/** 对比：归一化雷达图（0–100，越高越好；TTFT 已取倒数归一）。 */
export function radarPreset(labels, series, theme) {
  const datasets = series.map((item, index) => {
    const color = colorFor(theme, index);
    return {
      label: item.label,
      data: item.data,
      borderColor: color,
      backgroundColor: withAlpha(color, 0.16),
      borderWidth: 2,
      pointBackgroundColor: color,
      pointRadius: 3,
      fill: true,
    };
  });
  const options = baseOptions(theme);
  options.plugins.tooltip.callbacks = {
    label(context) {
      const value = context.parsed && context.parsed.r;
      return `${context.dataset.label}: ${fmtFixed(value, 1)} 分（本图范围 ${fmtFixed(rMin, 0)}–${fmtFixed(rMax, 0)}）`;
    },
  };
  // 动态缩放：0–100 的固定坐标在模型都集中在 85–95 分时会把差距压平，
  // 雷达图失去比较意义。改为按当前数据范围留边（上下各留 15%），
  // 并把实际范围写进 tooltip 与副标题，避免"看起来差很多但其实都很高"的误读。
  const values = series.flatMap((item) => item.data).filter((v) => Number.isFinite(v));
  const dataMin = values.length ? Math.min(...values) : 0;
  const dataMax = values.length ? Math.max(...values) : 100;
  const span = Math.max(dataMax - dataMin, 1);
  const pad = Math.max(span * 0.15, 1.5);
  const rMin = Math.max(0, Math.floor(dataMin - pad));
  const rMax = Math.min(100, Math.ceil(dataMax + pad));

  options.scales = {
    r: {
      min: rMin,
      max: rMax,
      angleLines: { color: theme.grid },
      grid: { color: theme.grid },
      pointLabels: { color: theme.muted, font: { size: 11, family: theme.font } },
      ticks: {
        display: true,
        color: theme.faint,
        font: { size: 9 },
        backdropColor: 'transparent',
        stepSize: Math.max((rMax - rMin) / 4, 0.5),
        callback: (value) => fmtFixed(value, 0),
      },
    },
  };
  return {
    type: 'radar',
    data: { labels, datasets },
    options,
    plugins: [backgroundPlugin(theme.surface)],
  };
}

/** 趋势：跨日期折线。 */
export function trendPreset(points, metricKey, theme) {
  const metric = METRIC_BY_KEY[metricKey] || METRIC_BY_KEY.ttft;
  const labels = points.map((point) => point.date.slice(5));
  const isPct = metric.unit === 'pct';
  const dataset = lineDataset({
    label: metric.label,
    data: points.map((point) => point.value),
    color: colorFor(theme, 0),
    fill: true,
    unit: metric.unit,
    title: points.map((point) => `${point.date} · ${fmtInt(point.request_count)} 请求`),
  });
  const scales = {
    x: categoryScale(theme, labels, '日期'),
    y: isPct
      ? valueScale(theme, { title: `${metric.label} (%)`, min: 0, max: 100, tickFormatter: (value) => `${fmtInt(value)}%` })
      : valueScale(theme, { title: `${metric.label}${metric.unit === 'ms' ? ' (ms)' : ' (t/s)'}` }),
  };
  return finalize(theme, { type: 'line', data: { labels, datasets: [dataset] } }, scales);
}

/* ------------------------------ 生命周期 ------------------------------ */

function destroyEntry(entry) {
  if (!entry) return;
  if (entry.chart) {
    try {
      entry.chart.destroy();
    } catch (err) {
      /* 忽略销毁异常 */
    }
    entry.chart = null;
  }
}

async function renderEntry(entry) {
  try {
    const Chart = await chartLibraryReady();
    if (registry.get(entry.id) !== entry) return;
    const theme = readTheme();

    Chart.defaults.color = theme.muted;
    Chart.defaults.font.family = theme.font;
    Chart.defaults.font.size = 11;
    Chart.defaults.borderColor = theme.grid;
    Chart.defaults.animation = false;

    const config = entry.build(theme);
    if (!config) return;
    destroyEntry(entry);
    entry.chart = new Chart(entry.canvas.getContext('2d'), config);
  } catch (err) {
    console.error('[charts] 渲染失败', err);
  }
}

/**
 * 挂载图表：build(theme) → Chart 配置。
 * 重复调用同一个 id 会替换旧实例（视图重渲染时安全）。
 */
export function mountChart(id, build) {
  if (typeof build !== 'function') return;
  const canvas = document.getElementById(`chart-${id}`);
  if (!canvas) return;

  const existing = registry.get(id);
  if (existing) {
    destroyEntry(existing);
    registry.delete(id);
  }
  const entry = { id, canvas, build, chart: null };
  registry.set(id, entry);
  renderEntry(entry);
}

export function destroyCharts() {
  registry.forEach((entry) => destroyEntry(entry));
  registry.clear();
}

/** 主题切换后重绘所有存活图表。 */
export function refreshCharts() {
  registry.forEach((entry) => {
    if (!entry.canvas || !entry.canvas.isConnected) return;
    renderEntry(entry);
  });
}

export function hasChart(id) {
  const entry = registry.get(id);
  return Boolean(entry && entry.chart);
}

/** 导出 PNG（chart.toBase64Image）。 */
export function exportChartPng(id, filename = 'chart.png') {
  const entry = registry.get(id);
  if (!entry || !entry.chart) return false;
  try {
    const url = entry.chart.toBase64Image('image/png', 1);
    if (!url) return false;
    const link = document.createElement('a');
    link.href = url;
    link.download = filename.replace(/[\\/:*?"<>|]+/g, '_');
    document.body.appendChild(link);
    link.click();
    link.remove();
    return true;
  } catch (err) {
    console.error('[charts] 导出失败', err);
    return false;
  }
}
