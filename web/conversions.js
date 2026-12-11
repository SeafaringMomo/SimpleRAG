/* Conversions page: MinerU batch conversion, preview, download and indexing.
 *
 * Registers as the `convert` view. `/api/conversions` is polled only while at
 * least one item is processing or indexing; the interval is cleared once the
 * batch is idle and re-entrant ticks are skipped.
 */
import {
  $, $$, esc, api, fmt, badge, toast, progress, emptyState, confirmDialog,
  loadConfig, engineInfo,
} from './core.js';

const POLL_MS = 1500;
const STAGE_ORDER = ['received', 'saving_original', 'parsing', 'writing', 'converted',
  'indexing', 'indexed'];
const STAGE_LABEL = {
  received: '排队', saving_original: '保存原件', parsing: '解析中', writing: '生成文件',
  converted: '转换完成', indexing: '入库中', indexed: '已入库',
  index_failed: '入库失败', failed: '转换失败',
};
const STATUS_LABEL = {
  processing: '转换中', converted: '已转换', indexing: '入库中', indexed: '已入库',
  index_failed: '入库失败', failed: '转换失败',
};
const ACTIVE = new Set(['processing', 'indexing']);
const CAN_INDEX = new Set(['converted', 'index_failed', 'indexed']);
const CAN_RETRY = new Set(['failed', 'index_failed']);
const PANEL_STYLE = 'border:1px solid var(--border);border-radius:var(--radius-sm);'
  + 'background:var(--bg-subtle);padding:14px;margin-bottom:12px';
const PRE_STYLE = 'white-space:pre-wrap;overflow-wrap:anywhere;max-height:420px;overflow:auto;'
  + 'margin:8px 0 0;padding:12px;border:1px solid var(--border);'
  + 'border-radius:var(--radius-sm);background:var(--bg-elevated);'
  + 'font-size:12.5px;line-height:1.6';

const state = {
  items: [],
  selected: new Set(),
  config: null,
  pollTimer: null,
  pollBusy: false,
  idleTicks: 0,
  uploading: false,
  downloading: false,
  previewId: null,
  mineruLoaded: false,
};

let root = null;

/* ------------------------------------------------------------------ markup */
function shell() {
  return `
    <div class="card">
      <h2>MinerU 批量转换</h2>
      <div class="muted" id="mineru-state">正在检查 MinerU 配置…</div>
      <div class="drop" id="convert-drop">
        <input id="convert-files" type="file" multiple
          accept=".pdf,.png,.jpg,.jpeg,.tif,.tiff,.bmp,.gif,.webp,.docx,.doc,.txt,.md,.markdown,.xlsx,.xls,.csv,.json,.log,.pptx,.html,.htm" />
        <div class="small muted" style="margin-top:8px">
          PDF、图片、Word、Markdown、表格等文件统一转换为 JSON + Markdown。
          转换完成后可下载压缩包，或继续切分写入向量库。
        </div>
        <div class="row-actions" style="justify-content:center;margin-top:12px">
          <button class="primary" id="convert-upload">开始批量转换</button>
          <span id="convert-status" class="muted"></span>
        </div>
      </div>
    </div>
    <div class="card">
      <h2>转换结果</h2>
      <div class="formrow">
        <div>
          <label for="convert-engine">入库时的切分方式</label>
          <select id="convert-engine"></select>
        </div>
        <div>
          <label for="convert-chunk-size" id="convert-chunk-size-label">切分长度（字符）</label>
          <input id="convert-chunk-size" type="number" min="100" max="20000" value="900" />
        </div>
        <div>
          <label for="convert-chunk-overlap" id="convert-chunk-overlap-label">切分重叠（字符）</label>
          <input id="convert-chunk-overlap" type="number" min="0" max="10000" value="120" />
        </div>
      </div>
      <small id="convert-engine-note" class="muted"></small>
      <div class="row-actions" style="margin:12px 0">
        <button class="ghost" id="convert-download-selected" disabled>下载选中压缩包</button>
        <button class="ghost" id="convert-refresh">刷新列表</button>
        <label style="display:inline-flex;align-items:center;gap:6px;margin:0">
          <input type="checkbox" id="convert-check-all" disabled />
          <span class="muted">全选可下载</span>
        </label>
        <span class="muted" id="convert-summary"></span>
      </div>
      <div id="convert-preview" hidden></div>
      <div id="conversions-list"><div class="muted">正在读取转换任务…</div></div>
    </div>`;
}

/* -------------------------------------------------------------- engine form */
function populateEngines() {
  const select = $('#convert-engine');
  const engines = (state.config && state.config.engines) || [];
  select.innerHTML = engines.length
    ? engines.map(engine => `<option value="${esc(engine.name)}">${esc(engine.label)}</option>`).join('')
    : '<option value="native">rag-workbench 原生切分</option>';
  select.value = (state.config && state.config.default_engine) || 'native';
  select.onchange = syncEngineFields;
  syncEngineFields();
}

function syncEngineFields() {
  const engine = engineInfo(state.config, $('#convert-engine').value);
  const unit = engine.chunk_unit === 'token' ? 'token' : '字符';
  $('#convert-chunk-size-label').textContent = `切分长度（${unit}）`;
  $('#convert-chunk-overlap-label').textContent = `切分重叠（${unit}）`;
  $('#convert-chunk-size').value = engine.chunk_size ?? 900;
  $('#convert-chunk-overlap').value = engine.chunk_overlap ?? 120;
  $('#convert-engine-note').textContent = [
    engine.chunker, `MinIO ${engine.minio_bucket}`, `Milvus ${engine.milvus_collection}`,
    engine.graph || '',
  ].filter(Boolean).join(' · ');
}

/* -------------------------------------------------------------- load state */
function hasActive() {
  return state.items.some(item => ACTIVE.has(item.status));
}

function eligibleItems() {
  return state.items.filter(item => item.json_key);
}

function pruneSelection() {
  const ids = new Set(eligibleItems().map(item => item.id));
  for (const id of [...state.selected]) {
    if (!ids.has(id)) state.selected.delete(id);
  }
}

function applyMineruState(data) {
  const el = $('#mineru-state');
  if (data.mineru_configured) {
    const extensions = (data.mineru_extensions || []).join(' ');
    el.textContent = `MinerU 已启用${data.mineru_async ? '（异步提交 + 轮询）' : '（同步）'}`
      + ` · 路由格式：${extensions || '仅 PDF/图片'}`;
  } else {
    el.textContent = 'MinerU 未配置（MINERU_URL 为空），PDF/图片将回退到 MarkItDown；'
      + 'Word/Markdown 等仍可转换。';
  }
}

async function loadConversions({ fromPoll = false } = {}) {
  try {
    const data = await api('/api/conversions');
    state.items = Array.isArray(data.items) ? data.items : [];
    state.mineruLoaded = true;
    applyMineruState(data);
    pruneSelection();
    if (state.previewId && !state.items.some(item => item.id === state.previewId)) closePreview();
    renderConversions();
    if (!fromPoll) {
      if (hasActive()) startPoll();
      else stopPoll();
    }
    return data;
  } catch (error) {
    if (!state.mineruLoaded) $('#mineru-state').textContent = 'MinerU 配置读取失败';
    renderLoadError(error);
    throw error;
  }
}

function renderLoadError(error) {
  if (!state.items.length) {
    $('#conversions-list').innerHTML = emptyState('读取转换任务失败', error.message,
      '<button class="ghost" data-action="reload" style="margin-top:10px">重试</button>');
    $('#convert-summary').textContent = '';
    $('#convert-download-selected').disabled = true;
    $('#convert-check-all').disabled = true;
  } else {
    toast(`刷新转换任务失败：${error.message}`, 'error');
  }
}

/* ---------------------------------------------------------------- polling */
function startPoll() {
  if (state.pollTimer) return;
  state.idleTicks = 0;
  state.pollTimer = setInterval(pollTick, POLL_MS);
}

function stopPoll() {
  if (state.pollTimer) {
    clearInterval(state.pollTimer);
    state.pollTimer = null;
  }
  state.idleTicks = 0;
}

async function pollTick() {
  if (state.pollBusy) return;
  state.pollBusy = true;
  try {
    await loadConversions({ fromPoll: true });
    if (hasActive()) state.idleTicks = 0;
    else state.idleTicks += 1;
    // One grace tick covers the window where a just-submitted job has not been
    // claimed by the worker yet and still reads as idle.
    if (state.idleTicks >= 2) stopPoll();
  } catch {
    stopPoll();
  } finally {
    state.pollBusy = false;
  }
}

/* ---------------------------------------------------------------- rendering */
function stagePercent(item) {
  const index = STAGE_ORDER.indexOf(item.stage);
  if (index < 0) return 0;
  const finished = item.status === 'converted' || item.status === 'indexed' ? 1 : 0;
  return Math.min(100, Math.round(((index + finished) / (STAGE_ORDER.length - 1)) * 100));
}

function artifactsText(item) {
  if (!item.json_key) return item.message || '等待解析';
  return [
    `${fmt.number(item.page_count)} 页`,
    `${fmt.number(item.block_count)} 块`,
    `${fmt.number(item.char_count)} 字符`,
    `${fmt.number(item.image_count)} 图`,
    item.converter || '',
  ].filter(Boolean).join(' · ');
}

function conversionRow(item) {
  const hasArtifacts = Boolean(item.json_key);
  const active = ACTIVE.has(item.status);
  const stage = STAGE_LABEL[item.stage] || item.stage || '';
  const progressLabel = [stage, item.message || ''].filter(Boolean).join(' · ');
  return `<div class="row">
    <div style="flex:1 1 auto">
      <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
        <input type="checkbox" data-pick="${esc(item.id)}"
          ${state.selected.has(item.id) ? 'checked' : ''} ${hasArtifacts ? '' : 'disabled'}
          aria-label="选择 ${esc(item.filename)}" />
        <b style="overflow-wrap:anywhere">${esc(item.filename)}</b>
        ${badge(item.status, STATUS_LABEL[item.status])}
        <span class="muted small">${esc(fmt.date(item.updated_at))}</span>
      </div>
      ${active
        ? progress(stagePercent(item), progressLabel)
        : `<div class="muted" style="margin-top:4px">${esc(artifactsText(item))}</div>`}
      ${item.error
        ? `<div class="small" style="color:var(--danger);margin-top:4px">${esc(item.error)}</div>`
        : ''}
    </div>
    <div class="row-actions" style="justify-content:flex-end">
      <button class="ghost" data-action="preview" data-id="${esc(item.id)}"
        ${hasArtifacts ? '' : 'disabled'}>预览</button>
      <button class="ghost" data-action="index" data-id="${esc(item.id)}"
        ${CAN_INDEX.has(item.status) ? '' : 'disabled'}>继续切分入库</button>
      <button class="ghost" data-action="download" data-id="${esc(item.id)}"
        ${hasArtifacts ? '' : 'disabled'}>下载</button>
      <button class="ghost" data-action="retry" data-id="${esc(item.id)}"
        ${CAN_RETRY.has(item.status) ? '' : 'disabled'}>重试</button>
      <button class="danger" data-action="delete" data-id="${esc(item.id)}">删除</button>
    </div>
  </div>`;
}

function summaryLine() {
  const converted = state.items.filter(item =>
    item.status === 'converted' || item.status === 'indexing' || item.status === 'indexed').length;
  const indexed = state.items.filter(item => item.status === 'indexed').length;
  const active = state.items.filter(item => ACTIVE.has(item.status)).length;
  const failed = state.items.filter(item =>
    item.status === 'failed' || item.status === 'index_failed').length;
  const base = `共 ${state.items.length} 项 · 已转换 ${converted} · 已入库 ${indexed}`
    + ` · 进行中 ${active} · 失败 ${failed}`;
  return state.selected.size ? `${base} · 已选 ${state.selected.size}` : base;
}

function renderConversions() {
  const list = $('#conversions-list');
  if (!state.items.length) {
    list.innerHTML = emptyState('还没有转换任务', '在上方选择文件开始批量转换，结果会显示在这里。');
  } else {
    list.innerHTML = state.items.map(conversionRow).join('');
  }
  updateSelectionUI();
}

function updateSelectionUI() {
  const eligible = eligibleItems();
  const checkAll = $('#convert-check-all');
  checkAll.disabled = eligible.length === 0;
  checkAll.checked = eligible.length > 0 && eligible.every(item => state.selected.has(item.id));
  checkAll.indeterminate = state.selected.size > 0 && !checkAll.checked;
  $('#convert-download-selected').disabled = state.selected.size === 0 || state.downloading;
  $('#convert-summary').textContent = summaryLine();
}

function setStatus(message) {
  $('#convert-status').textContent = message;
}

function closePreview() {
  state.previewId = null;
  const panel = $('#convert-preview');
  panel.hidden = true;
  panel.innerHTML = '';
}

function renderPreview(item, data) {
  const outline = Array.isArray(data.outline) ? data.outline : [];
  const outlineHtml = outline.length
    ? `<div>${outline.map(heading => {
        const level = Math.max(1, Math.min(Number(heading.level) || 1, 6));
        return `<div class="small" style="padding-left:${(level - 1) * 14}px;`
          + `white-space:pre-wrap;overflow-wrap:anywhere">${esc(heading.text)}</div>`;
      }).join('')}</div>`
    : '<div class="muted">没有检测到标题层级</div>';
  $('#convert-preview').innerHTML = `<div style="${PANEL_STYLE}">
    <div class="row" style="padding-top:0">
      <div>
        <b>转换结果预览</b>
        <span class="muted">${esc(item ? item.filename : '')}</span>
        <div class="muted">${fmt.number(data.page_count)} 页 · 共 ${fmt.number(data.total_chars)} 字符${
          data.truncated ? ' · 仅显示开头' : ''}</div>
      </div>
      <button class="ghost" data-action="close-preview">关闭</button>
    </div>
    <details open><summary>标题结构</summary>${outlineHtml}</details>
    <details><summary>Markdown 内容</summary>
      <pre style="${PRE_STYLE}">${esc(data.markdown || '')}</pre>
    </details>
  </div>`;
}

async function openPreview(id) {
  const panel = $('#convert-preview');
  const item = state.items.find(row => row.id === id);
  state.previewId = id;
  panel.hidden = false;
  panel.innerHTML = `<div style="${PANEL_STYLE}"><div class="muted">正在读取转换结果…</div></div>`;
  try {
    const data = await api(`/api/conversions/${encodeURIComponent(id)}/preview`);
    if (state.previewId !== id) return;
    renderPreview(item, data);
  } catch (error) {
    if (state.previewId !== id) return;
    panel.innerHTML = `<div style="${PANEL_STYLE}">
      <div class="row" style="padding-top:0">
        <div><b>转换结果预览</b><div class="small" style="color:var(--danger)">${esc(error.message)}</div></div>
        <button class="ghost" data-action="close-preview">关闭</button>
      </div>
    </div>`;
  }
}

/* ---------------------------------------------------------- downloads / zip */
function readError(response) {
  return response.text().then(text => {
    if (text) {
      try {
        const data = JSON.parse(text);
        const detail = data && (data.detail ?? data.message ?? data.error);
        if (detail) return typeof detail === 'string' ? detail : JSON.stringify(detail);
        return text.slice(0, 300);
      } catch {
        return text.slice(0, 300);
      }
    }
    return `${response.status} ${response.statusText}`;
  });
}

async function fetchZip(url, options, filename) {
  let response;
  try {
    response = await fetch(url, options);
  } catch (error) {
    throw new Error(`网络请求失败：${error.message}`);
  }
  if (!response.ok) throw new Error(await readError(response));
  const blob = await response.blob();
  const objectUrl = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = objectUrl;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
}

async function downloadSingle(id) {
  const item = state.items.find(row => row.id === id);
  if (!item) return;
  const stem = String(item.filename || 'converted').replace(/\.[^.]+$/, '') || 'converted';
  try {
    await fetchZip(`/api/conversions/${encodeURIComponent(id)}/download`, undefined, `${stem}.zip`);
    toast(`正在下载 ${item.filename}`, 'ok');
  } catch (error) {
    toast(`下载失败：${error.message}`, 'error');
  }
}

async function downloadSelected() {
  if (state.downloading) return;
  const ids = [...state.selected];
  if (!ids.length) {
    toast('请先勾选要下载的转换结果', 'error');
    return;
  }
  state.downloading = true;
  updateSelectionUI();
  try {
    await fetchZip('/api/conversions/download', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids }),
    }, 'conversions.zip');
    toast(`已开始下载 ${ids.length} 个转换结果`, 'ok');
  } catch (error) {
    toast(`下载失败：${error.message}`, 'error');
  } finally {
    state.downloading = false;
    updateSelectionUI();
  }
}

/* --------------------------------------------------------------- actions */
async function uploadFiles() {
  if (state.uploading) return;
  const input = $('#convert-files');
  const files = [...(input.files || [])];
  if (!files.length) {
    toast('请选择文件', 'error');
    return;
  }
  state.uploading = true;
  const button = $('#convert-upload');
  button.disabled = true;
  button.textContent = '正在提交…';
  setStatus(`正在上传 ${files.length} 个文件…`);
  const form = new FormData();
  files.forEach(file => form.append('files', file));
  try {
    const data = await api('/api/conversions', { method: 'POST', body: form });
    const accepted = (data.items || []).length;
    const rejected = data.rejected || [];
    const summary = `已提交 ${accepted} 个文件${
      data.batch_id ? `（批次 ${String(data.batch_id).slice(0, 8)}）` : ''}`;
    setStatus(rejected.length
      ? `${summary}；跳过 ${rejected.length} 个：${
        rejected.map(row => `${row.filename}（${row.error}）`).join('；')}`
      : summary);
    toast(rejected.length ? `${summary}，${rejected.length} 个文件被跳过` : summary,
      accepted ? (rejected.length ? 'info' : 'ok') : 'error');
    input.value = '';
    await loadConversions().catch(() => {});
    if (accepted) startPoll();
  } catch (error) {
    setStatus(`提交失败：${error.message}`);
    toast(`提交失败：${error.message}`, 'error');
  } finally {
    state.uploading = false;
    button.disabled = false;
    button.textContent = '开始批量转换';
  }
}

async function indexConversion(id) {
  const engineName = $('#convert-engine').value;
  const engine = engineInfo(state.config, engineName);
  const size = Number($('#convert-chunk-size').value);
  const overlap = Number($('#convert-chunk-overlap').value);
  if (!Number.isInteger(size) || size < 100 || size > 20000
    || !Number.isInteger(overlap) || overlap < 0 || overlap >= size) {
    toast('请检查切分参数：长度 100–20000，重叠须小于长度', 'error');
    return;
  }
  const item = state.items.find(row => row.id === id);
  try {
    const data = await api(`/api/conversions/${encodeURIComponent(id)}/index`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chunk_size: size, chunk_overlap: overlap, engine: engineName }),
    });
    setStatus(`已提交入库任务 ${String(data.task_id || '').slice(0, 8)}`
      + ` · 引擎 ${engine.label} · Embedding ${data.embedding_model || '—'}`
      + ` · bucket ${data.bucket || '—'}`);
    toast(`已提交 ${item ? item.filename : '该转换'} 的入库任务`, 'ok');
    await loadConversions().catch(() => {});
    startPoll();
  } catch (error) {
    setStatus(`入库失败：${error.message}`);
    toast(`入库失败：${error.message}`, 'error');
  }
}

async function retryConversion(id) {
  try {
    await api(`/api/conversions/${encodeURIComponent(id)}/retry`, { method: 'POST' });
    setStatus('已重新提交解析');
    toast('已重新提交解析', 'ok');
    await loadConversions().catch(() => {});
    startPoll();
  } catch (error) {
    toast(`重试失败：${error.message}`, 'error');
  }
}

async function deleteConversion(id) {
  const item = state.items.find(row => row.id === id);
  const confirmed = await confirmDialog({
    title: '删除转换记录',
    message: `将删除 ${item ? item.filename : '该记录'} 的转换记录及其 JSON / Markdown 文件`
      + '（已入库的向量不受影响），此操作不可恢复。',
    confirmText: '删除',
    danger: true,
  });
  if (!confirmed) return;
  try {
    await api(`/api/conversions/${encodeURIComponent(id)}`, { method: 'DELETE' });
    state.selected.delete(id);
    if (state.previewId === id) closePreview();
    toast('转换记录已删除', 'ok');
    await loadConversions().catch(() => {});
  } catch (error) {
    toast(`删除失败：${error.message}`, 'error');
  }
}

/* -------------------------------------------------------------- events */
function onListChange(event) {
  const box = event.target.closest('[data-pick]');
  if (!box) return;
  if (box.checked) state.selected.add(box.dataset.pick);
  else state.selected.delete(box.dataset.pick);
  updateSelectionUI();
}

function onCheckAll() {
  const checkAll = $('#convert-check-all');
  for (const item of eligibleItems()) {
    if (checkAll.checked) state.selected.add(item.id);
    else state.selected.delete(item.id);
  }
  $$('#conversions-list [data-pick]').forEach(box => {
    if (!box.disabled) box.checked = checkAll.checked;
  });
  updateSelectionUI();
}

async function onRootClick(event) {
  const trigger = event.target.closest('[data-action]');
  if (!trigger || !root.contains(trigger)) return;
  if (trigger.dataset.busy === '1') return;
  const { action, id } = trigger.dataset;
  trigger.dataset.busy = '1';
  const wasDisabled = trigger.disabled;
  trigger.disabled = true;
  try {
    switch (action) {
      case 'reload': await loadConversions(); break;
      case 'preview': await openPreview(id); break;
      case 'index': await indexConversion(id); break;
      case 'download': await downloadSingle(id); break;
      case 'retry': await retryConversion(id); break;
      case 'delete': await deleteConversion(id); break;
      case 'close-preview': closePreview(); break;
      default: break;
    }
  } catch (error) {
    toast(error.message || '操作失败', 'error');
  } finally {
    trigger.dataset.busy = '0';
    trigger.disabled = wasDisabled;
  }
}

function bindDrop() {
  const drop = $('#convert-drop');
  ['dragenter', 'dragover'].forEach(name => drop.addEventListener(name, event => {
    event.preventDefault();
    drop.classList.add('dragover');
  }));
  ['dragleave', 'drop'].forEach(name => drop.addEventListener(name, event => {
    event.preventDefault();
    drop.classList.remove('dragover');
  }));
  drop.addEventListener('drop', event => {
    const files = event.dataTransfer && event.dataTransfer.files;
    if (files && files.length) {
      $('#convert-files').files = files;
      uploadFiles();
    }
  });
}

function bindEvents() {
  $('#convert-upload').onclick = uploadFiles;
  $('#convert-refresh').onclick = () => { loadConversions().catch(() => {}); };
  $('#convert-download-selected').onclick = downloadSelected;
  $('#convert-check-all').onchange = onCheckAll;
  $('#conversions-list').addEventListener('change', onListChange);
  bindDrop();
  if (root.dataset.delegated !== '1') {
    root.dataset.delegated = '1';
    root.addEventListener('click', onRootClick);
  }
}

/* --------------------------------------------------------------- mounting */
async function init() {
  root = $('#convert-module');
  if (!root) return;
  stopPoll();
  root.innerHTML = shell();
  bindEvents();
  try {
    state.config = await loadConfig();
  } catch (error) {
    state.config = null;
    toast(`读取引擎配置失败：${error.message}`, 'error');
  }
  populateEngines();
  await loadConversions().catch(() => {});
}

window.Workbench.register('convert', { init });
