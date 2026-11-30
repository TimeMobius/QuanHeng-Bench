// ---------------------------------------------------------------------------
// views/model.js — 模型详情：可排序明细表（min/max、错误、成功率条）+ 4 张图 + CSV
// ---------------------------------------------------------------------------

import { html, raw, setHtml } from '../dom.js';
import { icon } from '../icons.js';
import {
  fmtDateLabel, fmtDateTime, fmtDuration, fmtFixed, fmtInt, fmtMsExact, fmtPct, fmtClock, fmtTps,
  msParts, tokenParts, fmtConcurrency, statusInfo,
} from '../format.js';
import {
  mountChart, ttftPreset, prefillPreset, decodePreset, throughputPreset, successPreset, compositePreset, ttftUsesLogAxis,
} from '../charts.js';
import { chartCard } from '../components/chart-card.js';
import { renderTable, bindTableSort, nextSort } from '../components/data-table.js';
import { emptyState } from '../components/skeleton.js';
import {
  bindModelAvatars, bindTableScrollHints, errorCell, minMaxText, msValue, rateBar, statChip,
  statusBadge, tokenValue, tokenSourceBadge, tokenCoordinate, tpsValue, viewHead, modelAvatar,
} from '../components/ui.js';
import { tokenMetric } from '../metric.js';

let sort = { key: 'concurrency', dir: 'asc' };
let current = null;

/**
 * 模型详情的并发明细表。
 *
 * 设计原则：TTFT 与 Decode 是同等重要的两个核心指标，各占一列，
 * 列内都是「主值 = 均值，副值 = P95」的两行结构；P50/P99 与 min/max
 * 放进 tooltip，不单独占列（之前 TTFT 独占 4 列而 Decode 只有 1 列，失衡）。
 */
function columns() {
  const distTitle = (label, avg, min, max, p50, p95, p99, fmt) => [
    `${label} 均值 ${fmt(avg)}`,
    `最小 ${fmt(min)} · 最大 ${fmt(max)}`,
    `P50 ${fmt(p50)} · P95 ${fmt(p95)} · P99 ${fmt(p99)}`,
  ].join('\n');

  return [
    {
      key: 'concurrency',
      label: '并发',
      align: 'left',
      sortable: true,
      sortDefault: 'asc',
      sortValue: (r) => r.concurrency,
      render: (record) => html`<strong>${fmtConcurrency(record.concurrency)}</strong>`,
    },
    {
      key: 'request_count',
      label: '请求',
      sortable: true,
      sortDefault: 'desc',
      sortValue: (r) => r.request_count,
      render: (record) => fmtInt(record.request_count),
      cellTitle: (record) => `成功 ${fmtInt(record.request_count)} · 失败 ${fmtInt(record.error_count)} · 耗时 ${fmtDuration(record.total_duration_secs)}`,
    },
    {
      key: 'error_count',
      label: '错误',
      sortable: true,
      sortDefault: 'desc',
      sortValue: (r) => r.error_count,
      render: (record) => errorCell(record),
    },
    // 主指标 1：由全局口径决定（首字延迟 ms / 填充速度 t/s）
    tokenMetric() === 'prefill'
      ? {
        key: 'prefill',
        label: '填充速度 · 均值 / P95',
        sortable: true,
        sortDefault: 'desc',
        sortValue: (r) => {
          const input = Number(r.input_tokens);
          return input > 0 && r.avg_ttft_ms > 0 ? input / (r.avg_ttft_ms / 1000) : null;
        },
        render: (record) => {
          const input = Number(record.input_tokens);
          if (!(input > 0) || !(record.avg_ttft_ms > 0)) {
            return html`<span class="text-faint">—</span>`;
          }
          // P95 慢速 = 输入 token ÷ P95 延迟。TTFT 与速度严格成反比，
          // 所以 P95 延迟（最长）换算出来正是 P95 速度（最慢），两者同源。
          const slow = record.p95_ttft_ms > 0 ? input / (record.p95_ttft_ms / 1000) : null;
          return html`<span class="metric-pair">
            <span class="metric-pair__row">
              <span class="metric-pair__label">均值</span>
              <span class="metric-pair__value">${tpsValue(input / (record.avg_ttft_ms / 1000), 'is-good')}</span>
            </span>
            <span class="metric-pair__row">
              <span class="metric-pair__label">P95</span>
              <span class="metric-pair__value">${slow === null ? html`<span class="text-faint">—</span>` : tpsValue(slow)}</span>
            </span>
          </span>`;
        },
        cellTitle: (record) => {
          const input = Number(record.input_tokens);
          if (!(input > 0) || !(record.avg_ttft_ms > 0)) {
            return '该行无输入 token 数（protocol v1），无法换算填充速度';
          }
          return `输入 ${fmtInt(input)} tok\n` +
            `均值 = ${fmtInt(input)} ÷ ${fmtMsExact(record.avg_ttft_ms)} = ${fmtTps(input / (record.avg_ttft_ms / 1000))}\n` +
            `P95  = ${fmtInt(input)} ÷ ${fmtMsExact(record.p95_ttft_ms)} = ${fmtTps(input / (record.p95_ttft_ms / 1000))}`;
        },
      }
      : {
        key: 'avg_ttft_ms',
        label: '首字延迟 · 均值 / P95',
        sortable: true,
        sortDefault: 'asc',
        sortValue: (r) => r.avg_ttft_ms,
        render: (record) => html`<span class="metric-pair">
        <span class="metric-pair__row">
          <span class="metric-pair__label">均值</span>
          <span class="metric-pair__value">${msValue(record.avg_ttft_ms, 'ttft')}</span>
        </span>
        <span class="metric-pair__row">
          <span class="metric-pair__label">P95</span>
          <span class="metric-pair__value">${msValue(record.p95_ttft_ms, 'is-warn')}</span>
        </span>
      </span>`,
        cellTitle: (record) => distTitle('TTFT', record.avg_ttft_ms, record.min_ttft_ms,
          record.max_ttft_ms, record.p50_ttft_ms, record.p95_ttft_ms, record.p99_ttft_ms, fmtMsExact),
      },
    {
      // 主指标 2：Decode 输出速度（越高越好）——与 TTFT 对称
      key: 'avg_output_speed_tps',
      label: '输出速度 · 均值 / P95',
      sortable: true,
      sortDefault: 'desc',
      sortValue: (r) => r.avg_output_speed_tps,
      render: (record) => html`<span class="metric-pair">
        <span class="metric-pair__row">
          <span class="metric-pair__label">均值</span>
          <span class="metric-pair__value">${tpsValue(record.avg_output_speed_tps, 'is-good')}</span>
        </span>
        <span class="metric-pair__row">
          <span class="metric-pair__label">P95</span>
          <span class="metric-pair__value">${tpsValue(record.p95_output_speed_tps || 0)}</span>
        </span>
      </span>`,
      cellTitle: (record) => (record.p95_output_speed_tps
        ? distTitle('输出速度', record.avg_output_speed_tps, record.min_output_speed_tps,
          record.max_output_speed_tps, record.p50_output_speed_tps,
          record.p95_output_speed_tps, record.p99_output_speed_tps, fmtTps)
        : '输出速度 P95 需要 protocol v2 数据；该行为历史记录'),
    },
    {
      key: 'avg_tps',
      label: '聚合输出',
      sortable: true,
      sortDefault: 'desc',
      sortValue: (r) => r.avg_tps,
      render: (record) => tpsValue(record.avg_tps),
      cellTitle: (record) => `该并发档全部请求的合计产出 ÷ 墙钟：${fmtTps(record.avg_tps)}\n（这是并发聚合后的产能，不等于单请求的输出速度）`,
    },
    {
      // Token 用 ↑↓ 分别标出输入与输出（之前只有一个 total，看不出比例）
      key: 'total_tokens',
      label: 'Token ↑输入 / ↓输出',
      sortable: true,
      sortDefault: 'desc',
      sortValue: (r) => r.total_tokens,
      render: (record) => html`<span class="token-cell">
        <span class="token-io">
          <span class="token-io__item" title="每请求输入 token">↑${fmtInt(record.input_tokens || 0)}</span>
          <span class="token-io__item" title="每请求输出 token">↓${fmtInt(record.output_tokens || 0)}</span>
        </span>
        ${tokenSourceBadge(record)}
      </span>`,
      cellTitle: (record) => `每请求：输入 ${fmtInt(record.input_tokens || 0)} → 输出 ${fmtInt(record.output_tokens || 0)}\n合计 ${fmtInt(record.total_tokens)} 输出 token\n${tokenCoordinate(record)}`,
    },
    {
      key: 'success_rate',
      label: '成功率',
      sortable: true,
      sortDefault: 'desc',
      sortValue: (r) => r.success_rate,
      render: (record) => rateBar(record.success_rate),
      cellTitle: (record) => `成功率 ${fmtPct(record.success_rate, 2)}`,
    },
  ];
}

function table(ctx) {
  const records = current ? current.records : [];
  return renderTable({
    columns: columns(),
    rows: records,
    sort,
    ariaLabel: `${current ? current.model.id : ''} 各并发指标`,
    emptyText: '该日期暂无此模型的测试记录',
  });
}

/**
 * 并发承载判定。
 *
 * 饱和比 = 整档实测墙钟 ÷ (波数 × 单请求实测墙钟)。
 *   ≈1.0 表示 concurrency 个请求确实同时在跑；
 *   >1.2 表示请求在排队，该档位已经超过模型的真实并发能力。
 *
 * 取饱和比 ≤ 1.15 的最高并发作为「实测可用并发」——这是"能不能同时处理
 * 这么多请求"的直接答案，与吞吐聚合无关（聚合会被调度效率污染）。
 */
const SATURATION_LIMIT = 1.15;

function capacityVerdict(records) {
  const usable = (records || [])
    .filter((r) => Number(r.concurrency) > 0 && Number(r.saturation_ratio) > 0)
    .slice()
    .sort((a, b) => a.concurrency - b.concurrency);
  if (!usable.length) return null;

  const stable = usable.filter((r) => r.saturation_ratio <= SATURATION_LIMIT);
  const best = stable.length ? stable[stable.length - 1] : null;
  const peak = usable.reduce((a, b) => (b.concurrency > a.concurrency ? b : a));
  const saturatedFrom = usable.find((r) => r.saturation_ratio > SATURATION_LIMIT) || null;

  return {
    usable: best ? best.concurrency : 0,
    peak,
    saturatedFrom,
    maxConfigured: peak.concurrency,
    allStable: !saturatedFrom,
  };
}

function capacityCard(records) {
  const verdict = capacityVerdict(records);
  if (!verdict) {
    return html`
      <section class="card">
        <div class="card__head">
          <div class="card__titles">
            <h2 class="card__title">并发承载</h2>
            <p class="card__sub">该日期没有可用的饱和判定数据（protocol v1 记录无单请求实测时间）</p>
          </div>
        </div>
      </section>
    `;
  }
  const rows = (records || [])
    .filter((r) => Number(r.concurrency) > 0)
    .slice()
    .sort((a, b) => a.concurrency - b.concurrency)
    .map((r) => ({
      level: r.concurrency,
      waves: r.wave_count,
      singleMs: r.single_request_ms,
      ratio: r.saturation_ratio,
    }));

  return html`
    <section class="card">
      <div class="card__head">
        <div class="card__titles">
          <h2 class="card__title">并发承载</h2>
          <p class="card__sub">
            饱和比 = 实测墙钟 ÷ (波数 × 单请求实测墙钟)；≤${SATURATION_LIMIT} 视为该档请求真正并行
          </p>
        </div>
        <div class="card__actions">
          ${verdict.allStable
            ? html`<span class="badge badge--good">配置内未饱和 · 实测可用 ≥ ${fmtConcurrency(verdict.maxConfigured)}</span>`
            : html`<span class="badge badge--warn">实测可用并发 ≈ ${fmtConcurrency(verdict.usable || 1)}</span>`}
        </div>
      </div>
      <div class="card__body card__body--flush">
        ${renderTable({
          columns: [
            { key: 'level', label: '并发', align: 'left', render: (row) => html`<strong>${fmtConcurrency(row.level)}</strong>` },
            { key: 'waves', label: '波数', render: (row) => (Number.isFinite(row.waves) ? fmtFixed(row.waves, 2) : '—') },
            { key: 'singleMs', label: '单请求实测', render: (row) => (Number(row.singleMs) > 0 ? msValue(row.singleMs) : '—') },
            {
              key: 'ratio',
              label: '饱和比',
              render: (row) => {
                const value = Number(row.ratio);
                if (!(value > 0)) return html`<span class="text-faint">—</span>`;
                const tone = value <= 1.05 ? 'badge--good' : value <= SATURATION_LIMIT ? 'badge--info' : 'badge--warn';
                return html`<span class="badge ${tone}">${fmtFixed(value, 2)}</span>`;
              },
            },
          ],
          rows,
          ariaLabel: '各并发档位的饱和判定',
          emptyText: '暂无数据',
        })}
      </div>
    </section>
  `;
}

function summaryChips(model) {
  const summary = model.summary || {};
  const hasData = Boolean(model.has_data);
  const pick = (key) => (hasData && Number.isFinite(summary[key]) ? summary[key] : null);
  const ttft = msParts(pick('avg_ttft_ms'));
  const p95 = msParts(pick('p95_ttft_ms'));
  const prefillTps = pick('prefill_tps');
  // P95 填充速度 = 输入 token ÷ P95 延迟（与 TTFT 反比，故为最慢那档）。
  // 用该模型自己的 summary，不是页面级的 dashboard.summary。
  const inputAvg = Number(pick('input_tokens'));
  const p95Ttft = Number(pick('p95_ttft_ms'));
  const prefillSlow = (inputAvg > 0 && p95Ttft > 0) ? inputAvg / (p95Ttft / 1000) : null;
  const tokens = tokenParts(pick('tokens'));
  const success = pick('success_rate');
  const outputSpeed = pick('avg_output_speed_tps');
  const overallTps = pick('avg_tps');
  const decodeP95 = pick('p95_output_speed_tps');
  return html`
    <div class="chips">
      ${tokenMetric() === 'prefill'
        ? statChip('填充速度', prefillTps === null ? '—' : fmtFixed(prefillTps, 1), prefillTps === null ? '' : 't/s', hasData)
        : statChip('首字延迟', ttft.value, ttft.unit, hasData)}
      ${tokenMetric() === 'prefill'
        ? statChip('填充 P95', prefillSlow === null ? '—' : fmtFixed(prefillSlow, 1), prefillSlow === null ? '' : 't/s')
        : statChip('首字 P95', p95.value, p95.unit)}
      ${statChip('输出速度', outputSpeed === null ? '—' : fmtFixed(outputSpeed, 1), outputSpeed === null ? '' : 't/s')}
      ${statChip('输出 P95', decodeP95 === null ? '—' : fmtFixed(decodeP95, 1), decodeP95 === null ? '' : 't/s')}
      ${statChip('聚合输出', overallTps === null ? '—' : fmtFixed(overallTps, 1), overallTps === null ? '' : 't/s')}
      ${statChip('成功率', success === null ? '—' : fmtPct(success))}
      ${statChip('请求数', hasData ? fmtInt(summary.requests) : '—')}
      ${statChip('Token', tokens.value, tokens.unit)}
      ${statChip('总耗时', hasData ? fmtDuration(summary.duration_secs) : '—')}
      ${statChip('最大并发', hasData && Number.isFinite(summary.max_concurrency) ? fmtConcurrency(summary.max_concurrency) : '—')}
    </div>
  `;
}

function charts(ctx, model, records, date) {
  const hasData = records.length > 0;
  const logAxis = hasData && ttftUsesLogAxis(records);
  return html`
    <div class="chart-grid">
      ${chartCard({
        id: tokenMetric() === 'prefill' ? 'model-prefill' : 'model-ttft',
        title: tokenMetric() === 'prefill' ? '填充速度分布' : '首字延迟分布',
        subtitle: tokenMetric() === 'prefill'
          ? '实线 = 均值填充速度（输入 token ÷ TTFT）· 越高越好'
          : `实线 = 均值 · 虚线 = P95 · 单位 ms（P50/P99 见表格 tooltip）${logAxis ? ' · 跨度大，Y 轴取对数' : ''}`,
        ariaLabel: `${model.id} 的平均 TTFT 与 P50/P95/P99 随并发变化折线图`,
        filename: `${model.id}-ttft-${date}.png`,
        empty: !hasData,
      })}
      ${chartCard({
        id: 'model-decode',
        title: '输出速度分布',
        subtitle: '实线 = 均值 · 虚线 = P95（越高越好；P95 是"最慢那部分请求"的输出速度）',
        ariaLabel: `${model.id} 的输出速度均值与 P95 随并发变化折线图`,
        filename: `${model.id}-decode-${date}.png`,
        empty: !hasData,
      })}
      ${chartCard({
        id: 'model-throughput',
        title: '速度与聚合输出（双 Y 轴）',
        subtitle: '左轴输出速度（单请求）· 右轴聚合输出（并发合计）· 单位 t/s',
        ariaLabel: `${model.id} 的输出速度与聚合输出双轴折线图`,
        filename: `${model.id}-throughput-${date}.png`,
        empty: !hasData,
      })}
      ${chartCard({
        id: 'model-success',
        title: '成功率',
        subtitle: '0–100% · 越接近 100 越稳定',
        ariaLabel: `${model.id} 各并发成功率折线图`,
        filename: `${model.id}-success-${date}.png`,
        empty: !hasData,
      })}
      ${chartCard({
        id: 'model-composite',
        title: '综合对比',
        subtitle: '首字延迟左轴（ms）· 聚合输出右轴（t/s）',
        ariaLabel: `${model.id} 各并发的首字延迟与聚合输出柱状图`,
        filename: `${model.id}-composite-${date}.png`,
        empty: !hasData,
      })}
    </div>
  `;
}

export function render(ctx) {
  const state = ctx.state;
  const dashboard = state.dashboard;
  if (!dashboard) return html`<div class="view"></div>`;

  const models = dashboard.models || [];
  const requested = ctx.route.id || state.lastModel || '';
  const model = models.find((item) => item.id === requested)
    || models.find((item) => item.has_data)
    || models[0];

  if (!model) {
    return html`
      <div class="view">
        ${emptyState({
          iconName: 'layers',
          title: '未找到模型',
          text: '当前日期没有可展示的模型数据。',
          actions: [{ label: '返回概览', action: 'go-overview', kind: 'primary' }],
        })}
      </div>
    `;
  }

  const date = ctx.route.date || dashboard.date || state.date || state.today;
  const records = (model.records || []).slice().sort((a, b) => a.concurrency - b.concurrency);
  const summary = model.summary || {};
  const hasData = records.length > 0;
  const info = statusInfo(model.status);
  const lastUpdated = records.reduce((acc, record) => {
    const stamp = record.created_at_local || record.created_at || '';
    return stamp > acc ? stamp : acc;
  }, '');

  current = { model, records, date };

  return html`
    <div class="view" data-view="model">
      ${viewHead({
        back: { href: '#/overview', label: html`${icon('arrowLeft', { size: 13, className: 'ico ico--sm' })}返回概览` },
        title: html`<span class="cell-model" style="gap:9px">${modelAvatar(model, { large: true })}<span>${model.id}</span></span>`,
        badge: html`<span class="badge badge--${info.tone === 'none' ? 'outline' : info.tone}">${info.label}</span>`,
        sub: [
          html`${fmtDateLabel(date)}`,
          hasData ? html`${fmtInt(records.length)} 个并发级别` : html`暂无测试记录`,
          Number.isFinite(summary.requests) ? html`共 ${fmtInt(summary.requests)} 请求` : '',
          lastUpdated ? html`更新于 ${fmtDateTime(lastUpdated)}` : '',
        ].filter(Boolean),
        actions: [
          html`<button class="btn btn-primary" type="button" data-action="run-model" data-model="${model.id}">
            ${icon('refresh', { size: 14 })}重新测试此模型</button>`,
          html`<button class="btn btn-outline" type="button" data-action="add-compare" data-model="${model.id}">
            ${icon('compare', { size: 14 })}加入对比</button>`,
          html`<a class="btn btn-outline" href="${ctx.exportUrl(model.id)}">${icon('download', { size: 14 })}导出 CSV</a>`,
        ],
      })}

      ${summaryChips(model)}

      ${hasData
        ? html`
            ${capacityCard(records)}
            <section class="card">
              <div class="card__head">
                <div class="card__titles">
                  <h2 class="card__title">各并发明细</h2>
                  <p class="card__sub">点击表头排序 · 悬停行查看 min / max 与错误摘要</p>
                </div>
                <div class="card__actions">
                  <span class="hint">${records.length} 行</span>
                </div>
              </div>
              <div class="card__body card__body--flush" data-model-table>
                ${table(ctx)}
              </div>
            </section>
            ${charts(ctx, model, records, date)}
          `
        : html`
            <section class="card">
              ${emptyState({
                iconName: 'activity',
                title: '该模型在所选日期暂无数据',
                text: '可以单独重测此模型，或切换到有数据的日期。',
                actions: [
                  { label: '重新测试此模型', action: 'run-model', kind: 'primary' },
                  { label: '返回概览', action: 'go-overview' },
                ],
              })}
            </section>
          `}
    </div>
  `;
}

export function bind(root, ctx) {
  bindModelAvatars(root);
  bindTableScrollHints(root);
  bindTableSort(root, (key) => {
    sort = nextSort(sort, key, columns());
    const host = root.querySelector('[data-model-table]');
    if (host) {
      setHtml(host, table(ctx));
      bindTableScrollHints(root);
    }
  });
}

export function mount(root, ctx) {
  if (!current) return;
  const { model, records } = current;
  if (typeof ctx.rememberModel === 'function') ctx.rememberModel(model.id);
  if (!records.length) return;

  if (tokenMetric() === 'prefill') {
    mountChart('model-prefill', (theme) => prefillPreset(records, theme));
  } else {
    mountChart('model-ttft', (theme) => ttftPreset(records, theme));
  }
  mountChart('model-decode', (theme) => decodePreset(records, theme));
  mountChart('model-throughput', (theme) => throughputPreset(records, theme));
  mountChart('model-success', (theme) => successPreset(records, theme));
  mountChart('model-composite', (theme) => compositePreset(records, theme));
}

/** 供外部（如“运行记录”里的单模型重测）读取当前模型 */
export function currentModelId() {
  return current ? current.model.id : '';
}
