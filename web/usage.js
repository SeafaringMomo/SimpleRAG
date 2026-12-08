/* Token usage page: KPI row, per-model breakdown, task mix and recent calls.
 *
 * Registers as the `usage` view. `/api/usage` returns aggregated totals plus the
 * last 30 calls; every breakdown here is derived client-side from that payload.
 * Charts are plain divs with inline widths so no charting library is needed.
 * Colors are read from the design tokens on each render, and the page re-renders
 * when `<html data-theme>` changes.
 */
import { $, esc, api, fmt, badge, emptyState, bus, toast } from './core.js';

const TASK_SLOTS = 6; // categorical colors available for the task mix

/* Validated categorical steps for the dark surface; light steps below are the
 * same six hues selected for the light surface, not an automatic flip. Slot 1
 * is overridden with the live `--accent` token (validated with both theme
 * accents), the rest keep a fixed hue order and are never cycled. Adjacent
 * pairs clear CVD and normal-vision separation; the light-mode contrast WARN is
 * relieved by the legend labels and the recent-calls table. */
const TASK_COLORS_LIGHT = ['#2858d8', '#f47230', '#00b894', '#f2a600', '#ee7fac', '#008a17'];
const TASK_COLORS_DARK = ['#6d92ff', '#e76624', '#00a888', '#d28e05', '#e24d8b', '#0aac23'];

/* Task types ordered for stable color identity: a task keeps its color when
 * counts change across refreshes, and unknown tasks sort in alphabetically. */
const TASK_PRIORITY = ['chat', 'rag_chat', 'embedding', 'health'];

const state = {
  data: null,
  loading: false,
  updatedAt: null,
  query: '',
  onlyFailed: false,
};

let root = null;
let body = null;
let requestSeq = 0;
let themeObserver = null;

/* ------------------------------------------------------------------ helpers */
const toNumber = value => {
  const number = Number(value);
  return Number.isFinite(number) ? number : 0;
};

/** `part / whole` as a percentage label; an em dash when there is no base. */
function percent(part, whole) {
  const total = toNumber(whole);
  if (!total) return '—';
  const value = (toNumber(part) / total) * 100;
  if (value > 0 && value < 0.05) return '<0.1%';
  const text = value >= 99.95 ? '100' : value.toFixed(1).replace(/\.0$/, '');
  return `${text}%`;
}

/** Width of a bar in percent, clamped to 0..100. */
function barWidth(part, whole) {
  const total = toNumber(whole);
  if (!total) return 0;
  return Math.max(0, Math.min(100, (toNumber(part) / total) * 100));
}

function normalizeUsage(raw) {
  const data = raw && typeof raw === 'object' ? raw : {};
  const models = (Array.isArray(data.models) ? data.models : [])
    .map(model => ({
      model: String(model?.model ?? ''),
      calls: toNumber(model?.calls),
      total_tokens: toNumber(model?.total_tokens),
      successes: toNumber(model?.successes),
    }))
    .sort((a, b) => b.total_tokens - a.total_tokens || b.calls - a.calls
      || a.model.localeCompare(b.model));
  const recent = (Array.isArray(data.recent) ? data.recent : []).map(row => ({
    created_at: row?.created_at || '',
    model: String(row?.model ?? ''),
    task: String(row?.task ?? ''),
    input_tokens: toNumber(row?.input_tokens),
    output_tokens: toNumber(row?.output_tokens),
    total_tokens: toNumber(row?.total_tokens),
    latency_ms: row?.latency_ms === null || row?.latency_ms === undefined
      ? null : toNumber(row.latency_ms),
    success: toNumber(row?.success),
    estimated: toNumber(row?.estimated),
    error: row?.error ? String(row.error) : null,
  }));
  return {
    calls: toNumber(data.calls),
    successes: toNumber(data.successes),
    input_tokens: toNumber(data.input_tokens),
    output_tokens: toNumber(data.output_tokens),
    total_tokens: toNumber(data.total_tokens),
    models,
    recent,
  };
}

/* ------------------------------------------------------------------ colors */
function readToken(style, name, fallback) {
  const value = style.getPropertyValue(name).trim();
  return value || fallback;
}

/** #rgb / #rrggbb -> [hue, saturation, lightness] or null. */
function hexToHsl(hex) {
  const match = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(String(hex).trim());
  if (!match) return null;
  let digits = match[1];
  if (digits.length === 3) digits = digits.split('').map(c => c + c).join('');
  const r = parseInt(digits.slice(0, 2), 16) / 255;
  const g = parseInt(digits.slice(2, 4), 16) / 255;
  const b = parseInt(digits.slice(4, 6), 16) / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const lightness = (max + min) / 2;
  let hue = 0;
  let saturation = 0;
  if (max !== min) {
    const delta = max - min;
    saturation = lightness > 0.5 ? delta / (2 - max - min) : delta / (max + min);
    if (max === r) hue = (g - b) / delta + (g < b ? 6 : 0);
    else if (max === g) hue = (b - r) / delta + 2;
    else hue = (r - g) / delta + 4;
    hue *= 60;
  }
  return [hue, saturation * 100, lightness * 100];
}

/** Keep a token if it is a plain color, so it can never inject CSS. */
function safeColor(value, fallback) {
  const text = String(value || '').trim();
  const plain = /^(#[0-9a-f]{3,8}|[a-z]{3,20}|(rgb|hsl)a?\([0-9.,%\s/+-]+\))$/i.test(text);
  return plain ? text : fallback;
}

/** Six categorical colors for the task mix; slot 1 follows the accent token. */
function taskPalette(accent, dark) {
  const palette = (dark ? TASK_COLORS_DARK : TASK_COLORS_LIGHT).slice();
  const token = safeColor(accent, '');
  // An accent close to the orange slot would blur slot 1 and slot 2.
  const parsed = hexToHsl(token);
  const orangeHue = hexToHsl(palette[1])?.[0] ?? 22;
  const farFromOrange = !parsed || Math.abs(parsed[0] - orangeHue) > 36;
  palette[0] = token && farFromOrange ? token : palette[0];
  return palette;
}

function chartColors() {
  const style = getComputedStyle(document.documentElement);
  const accent = readToken(style, '--accent', '#2858d8');
  const dark = document.documentElement.dataset.theme === 'dark';
  return {
    accent: safeColor(accent, '#2858d8'),
    track: safeColor(readToken(style, '--border', '#e4e9f1'), '#e4e9f1'),
    muted: safeColor(readToken(style, '--text-muted', '#6b7a90'), '#6b7a90'),
    tasks: taskPalette(accent, dark),
  };
}

/* ------------------------------------------------------------------ markup */
function shell() {
  return `
    <div class="card">
      <div style="display:flex;align-items:flex-start;justify-content:space-between;gap:12px;flex-wrap:wrap">
        <div>
          <h2 style="margin:0">Token 用量</h2>
          <div class="muted" id="usage-updated">正在读取…</div>
        </div>
        <div class="row-actions">
          <span class="muted">数据来自本地用量账本</span>
          <button id="usage-refresh">刷新</button>
        </div>
      </div>
    </div>
    <div id="usage-body"></div>`;
}

function kpiGrid(data) {
  const rate = percent(data.successes, data.calls);
  const split = data.total_tokens
    ? `<div class="bar" style="margin-top:10px" title="${esc(`输入 ${percent(data.input_tokens, data.total_tokens)} · 输出 ${percent(data.output_tokens, data.total_tokens)}`)}">
        <span style="width:${barWidth(data.input_tokens, data.total_tokens).toFixed(2)}%"></span>
      </div>
      <div class="muted small">输入 ${percent(data.input_tokens, data.total_tokens)} · 输出 ${percent(data.output_tokens, data.total_tokens)}</div>`
    : '';
  return `
    <div class="grid">
      <div class="card stat-card">
        <div class="muted">总调用</div>
        <div class="stat">${fmt.number(data.calls)}</div>
        <div class="muted">成功 ${fmt.number(data.successes)} 次</div>
      </div>
      <div class="card stat-card">
        <div class="muted">总 Token</div>
        <div class="stat">${fmt.number(data.total_tokens)}</div>
        <div class="muted">全部模型累计</div>
        ${split}
      </div>
      <div class="card stat-card">
        <div class="muted">成功率</div>
        <div class="stat">${esc(rate)}</div>
        <div class="muted">${fmt.number(data.successes)} / ${fmt.number(data.calls)} 次成功</div>
      </div>
      <div class="card stat-card">
        <div class="muted">输入 / 输出 Token</div>
        <div class="stat" style="white-space:nowrap">${fmt.number(data.input_tokens)} / ${fmt.number(data.output_tokens)}</div>
        <div class="muted">提示 / 生成</div>
      </div>
    </div>`;
}

function modelCard(data, colors) {
  if (!data.models.length) {
    return `<div class="card"><h2>按模型</h2>
      ${emptyState('暂无模型调用数据', '还没有任何模型的调用记录。')}</div>`;
  }
  const maxTokens = Math.max(...data.models.map(model => model.total_tokens), 1);
  const bars = data.models.map(model => {
    const width = model.total_tokens ? Math.max(1, barWidth(model.total_tokens, maxTokens)) : 0;
    const share = percent(model.total_tokens, data.total_tokens);
    const tooltip = `${model.model || '未知模型'} · ${fmt.number(model.total_tokens)} Token · ${share} · ${model.calls} 次调用`;
    return `
      <div title="${esc(tooltip)}"
        style="display:grid;grid-template-columns:minmax(90px,180px) 1fr minmax(64px,auto);gap:10px;align-items:center;padding:3px 0">
        <div style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:13px">${esc(model.model || '（未知模型）')}</div>
        <div style="height:10px;background:${colors.track};border-radius:4px;overflow:hidden">
          <span style="display:block;height:100%;width:${width.toFixed(2)}%;background:${colors.accent};border-radius:0 4px 4px 0"></span>
        </div>
        <div style="text-align:right;font-size:12.5px;color:${colors.muted};font-variant-numeric:tabular-nums">${fmt.number(model.total_tokens)}</div>
      </div>`;
  }).join('');
  const rows = data.models.map(model => {
    const share = percent(model.total_tokens, data.total_tokens);
    const width = barWidth(model.total_tokens, data.total_tokens).toFixed(2);
    return `
      <tr>
        <td style="max-width:260px">
          <div style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="${esc(model.model)}">${esc(model.model || '（未知模型）')}</div>
        </td>
        <td style="font-variant-numeric:tabular-nums">${fmt.number(model.calls)}</td>
        <td style="font-variant-numeric:tabular-nums">${fmt.number(model.total_tokens)}</td>
        <td style="font-variant-numeric:tabular-nums">${fmt.number(model.successes)}</td>
        <td style="min-width:150px">
          <div class="bar" style="margin:0"><span style="width:${width}%"></span></div>
          <small class="muted">${esc(share)}</small>
        </td>
      </tr>`;
  }).join('');
  return `
    <div class="card">
      <h2>按模型</h2>
      <div class="muted" style="margin:-6px 0 12px">按 Token 总量排序 · 共 ${data.models.length} 个模型</div>
      <div role="img" aria-label="各模型 Token 用量条形图" style="margin-bottom:16px">${bars}</div>
      <div class="tablewrap">
        <table>
          <thead><tr><th>模型</th><th>调用</th><th>Token</th><th>成功</th><th>Token 占比</th></tr></thead>
          <tbody>${rows}</tbody>
        </table>
      </div>
    </div>`;
}

/** Group the last 30 calls by task, folding the tail into “其他”. */
function groupTasks(recent) {
  const groups = new Map();
  for (const row of recent) {
    const task = row.task || '未知任务';
    const entry = groups.get(task) || { task, calls: 0, tokens: 0 };
    entry.calls += 1;
    entry.tokens += row.total_tokens;
    groups.set(task, entry);
  }
  const taskRank = (a, b) => {
    const ia = TASK_PRIORITY.indexOf(a.task);
    const ib = TASK_PRIORITY.indexOf(b.task);
    if (ia >= 0 || ib >= 0) return (ia < 0 ? TASK_PRIORITY.length : ia)
      - (ib < 0 ? TASK_PRIORITY.length : ib);
    return a.task.localeCompare(b.task);
  };
  const list = [...groups.values()].sort((a, b) => b.calls - a.calls
    || b.tokens - a.tokens || a.task.localeCompare(b.task));
  if (list.length <= TASK_SLOTS) {
    // Fixed color per task: the stable order decides the slot, so a task does
    // not change hue when the counts reshuffle on the next refresh.
    return list.sort(taskRank);
  }
  const head = list.slice(0, TASK_SLOTS - 1).sort(taskRank);
  const rest = list.slice(TASK_SLOTS - 1);
  head.push({
    task: `其他（${rest.length} 类）`,
    calls: rest.reduce((sum, item) => sum + item.calls, 0),
    tokens: rest.reduce((sum, item) => sum + item.tokens, 0),
    other: true,
  });
  return head;
}

function taskCard(data, colors) {
  const tasks = groupTasks(data.recent);
  if (!tasks.length) {
    return `<div class="card"><h2>任务构成</h2>
      ${emptyState('暂无最近调用', '发起一次问答或入库后，这里会显示任务构成。')}</div>`;
  }
  const totalCalls = tasks.reduce((sum, task) => sum + task.calls, 0);
  const segments = tasks.map((task, index) => {
    const color = colors.tasks[index % colors.tasks.length];
    const tooltip = `${task.task} · ${task.calls} 次 · ${fmt.number(task.tokens)} Token`;
    return `<span title="${esc(tooltip)}"
      style="flex:${Math.max(task.calls, 0.01)} 1 0;min-width:3px;border-radius:99px;background:${color}"></span>`;
  }).join('');
  const legend = tasks.map((task, index) => {
    const color = colors.tasks[index % colors.tasks.length];
    return `<span style="display:inline-flex;align-items:center;gap:6px">
      <i style="width:9px;height:9px;border-radius:50%;background:${color};display:inline-block;flex:none"></i>
      <span>${esc(task.task)}</span>
      <span class="muted">${fmt.number(task.calls)} 次 · ${fmt.number(task.tokens)} Token</span>
    </span>`;
  }).join('');
  return `
    <div class="card">
      <h2>任务构成</h2>
      <div class="muted" style="margin:-6px 0 12px">按最近 30 次调用统计，并非全部历史</div>
      <div role="img" aria-label="最近调用的任务构成"
        style="display:flex;gap:2px;height:12px;margin:2px 0 14px">${segments}</div>
      <div style="display:flex;flex-wrap:wrap;gap:10px 18px;font-size:12.5px">${legend}</div>
      <div class="muted small" style="margin-top:10px">共 ${totalCalls} 条最近记录</div>
    </div>`;
}

function recentCard(data) {
  const hasRows = data.recent.length > 0;
  return `
    <div class="card">
      <h2>最近调用</h2>
      <div class="muted" style="margin:-6px 0 12px">服务端最多返回最近 30 条记录</div>
      <div style="display:flex;gap:12px;align-items:center;flex-wrap:wrap;margin-bottom:12px">
        <div style="flex:1 1 220px;min-width:180px">
          <input id="usage-search" type="search" placeholder="按模型或任务筛选…" value="${esc(state.query)}" />
        </div>
        <label style="display:inline-flex;align-items:center;gap:6px;margin:0;color:var(--text);font-size:13px">
          <input type="checkbox" id="usage-failed" ${state.onlyFailed ? 'checked' : ''} /> 只看失败
        </label>
        <span class="muted" id="usage-recent-count">${hasRows ? `共 ${data.recent.length} 条` : ''}</span>
      </div>
      <div id="usage-recent-table"></div>
    </div>`;
}

function filteredRecent(recent) {
  const query = state.query.trim().toLowerCase();
  return recent.filter(row => {
    if (state.onlyFailed && row.success === 1) return false;
    if (!query) return true;
    return row.model.toLowerCase().includes(query) || row.task.toLowerCase().includes(query);
  });
}

function renderRecent() {
  const data = state.data;
  const mount = $('#usage-recent-table');
  if (!data || !mount) return;
  const rows = filteredRecent(data.recent);
  const count = $('#usage-recent-count');
  if (count) count.textContent = data.recent.length ? `显示 ${rows.length} / ${data.recent.length} 条` : '';

  if (!rows.length) {
    mount.innerHTML = data.recent.length
      ? emptyState('没有匹配的调用记录', '试试清空筛选条件或取消“只看失败”。')
      : emptyState('还没有调用记录', '发起一次问答或入库后，这里会显示最近的调用明细。');
    return;
  }
  const bodyRows = rows.map(row => {
    const ok = row.success === 1;
    const error = row.error
      ? `<div class="muted small" title="${esc(row.error)}">${esc(fmt.text(row.error, 80))}</div>` : '';
    return `
      <tr>
        <td style="white-space:nowrap">${esc(fmt.date(row.created_at))}</td>
        <td style="max-width:220px">
          <div style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="${esc(row.model)}">${esc(row.model || '—')}</div>
        </td>
        <td>${esc(row.task || '—')}</td>
        <td style="white-space:nowrap;font-variant-numeric:tabular-nums">${fmt.number(row.input_tokens)} / ${fmt.number(row.output_tokens)}
          ${row.estimated === 1 ? '<span class="status warn" style="margin-left:6px">估算</span>' : ''}</td>
        <td style="white-space:nowrap">${esc(fmt.duration(row.latency_ms))}</td>
        <td>${ok ? badge('ready', '成功') : `${badge('failed', '失败')}${error}`}</td>
      </tr>`;
  }).join('');
  mount.innerHTML = `
    <div class="tablewrap">
      <table>
        <thead><tr><th>时间</th><th>模型</th><th>任务</th><th>输入 / 输出</th><th>延迟</th><th>状态</th></tr></thead>
        <tbody>${bodyRows}</tbody>
      </table>
    </div>`;
}

function bindRecentControls() {
  const search = $('#usage-search');
  if (search) {
    search.value = state.query;
    search.oninput = event => {
      state.query = event.target.value;
      renderRecent();
    };
  }
  const failed = $('#usage-failed');
  if (failed) {
    failed.checked = state.onlyFailed;
    failed.onchange = event => {
      state.onlyFailed = event.target.checked;
      renderRecent();
    };
  }
}

function renderBody() {
  if (!body || !state.data) return;
  const colors = chartColors();
  body.innerHTML = [
    kpiGrid(state.data),
    modelCard(state.data, colors),
    taskCard(state.data, colors),
    recentCard(state.data),
  ].join('');
  bindRecentControls();
  renderRecent();
  const updated = $('#usage-updated');
  if (updated) updated.textContent = state.updatedAt ? `数据更新于 ${fmt.date(state.updatedAt)}` : '';
}

function renderLoading() {
  if (!body) return;
  body.innerHTML = '<div class="card"><div class="muted">正在加载用量记录…</div></div>';
  const updated = $('#usage-updated');
  if (updated) updated.textContent = '正在读取…';
}

function renderError(error) {
  if (!body) return;
  const message = error && error.message ? error.message : '未知错误';
  body.innerHTML = `<div class="card">
    ${emptyState('用量读取失败', message, '<button class="primary" id="usage-retry">重试</button>')}
  </div>`;
  const retry = $('#usage-retry');
  if (retry) retry.onclick = () => load();
  const updated = $('#usage-updated');
  if (updated) updated.textContent = '读取失败';
}

/* ------------------------------------------------------------------- data */
function setBusy(busy) {
  state.loading = busy;
  const button = $('#usage-refresh');
  if (!button) return;
  button.disabled = busy;
  button.textContent = busy ? '刷新中…' : '刷新';
}

async function load() {
  if (!root) return;
  const request = ++requestSeq;
  setBusy(true);
  if (!state.data) renderLoading();
  try {
    const raw = await api('/api/usage');
    if (request !== requestSeq) return;
    state.data = normalizeUsage(raw);
    state.updatedAt = new Date().toISOString();
    renderBody();
  } catch (error) {
    if (request !== requestSeq) return;
    if (state.data) {
      toast(`刷新用量失败：${error.message}`, 'error');
      const updated = $('#usage-updated');
      if (updated) updated.textContent = `刷新失败，仍显示 ${fmt.date(state.updatedAt)} 的数据`;
    } else {
      renderError(error);
    }
  } finally {
    if (request === requestSeq) setBusy(false);
  }
}

/* ---------------------------------------------------------------- mounting */
function watchTheme() {
  if (themeObserver) return;
  themeObserver = new MutationObserver(() => {
    // Re-read the design tokens and repaint the chart bars for the new theme.
    if (state.data) renderBody();
  });
  themeObserver.observe(document.documentElement, {
    attributes: true, attributeFilter: ['data-theme'],
  });
}

function init() {
  root = $('#usage-module');
  if (!root) return;
  if (root.dataset.mounted === 'true') {
    load();
    return;
  }
  root.dataset.mounted = 'true';
  root.innerHTML = shell();
  body = $('#usage-body', root);
  const refresh = $('#usage-refresh');
  if (refresh) refresh.onclick = () => load();
  watchTheme();
  bus.on('view:enter', view => { if (view === 'usage') load(); });
  load();
}

window.Workbench.register('usage', { init });
