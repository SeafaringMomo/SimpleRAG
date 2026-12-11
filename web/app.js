/* Application shell: tabs, header, theme and the shared refresh.

 * Feature modules register themselves on `window.Workbench` and render into
 * their own section, so they never import each other.
 */
import { $, $$, api, loadConfig, bus, toast, engineInfo, esc, fmt, badge } from './core.js';
export { $, $$, api, loadConfig, bus, toast, engineInfo, esc, fmt, badge };

const THEME_KEY = 'rag-workbench.theme';

function applyTheme(theme) {
  document.documentElement.dataset.theme = theme;
  localStorage.setItem(THEME_KEY, theme);
}

function initTheme() {
  const saved = localStorage.getItem(THEME_KEY);
  const preferred = window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  applyTheme(saved || preferred);
  $('#theme-toggle').onclick = () => {
    applyTheme(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark');
  };
}

function initTabs() {
  const activate = view => {
    $$('.tab').forEach(tab => tab.classList.toggle('active', tab.dataset.view === view));
    $$('.view').forEach(section => section.classList.toggle('active', section.id === view));
    if (location.hash !== `#${view}`) history.replaceState(null, '', `#${view}`);
    bus.emit('view:enter', view);
  };
  $$('.tab').forEach(tab => (tab.onclick = () => activate(tab.dataset.view)));
  const initial = location.hash.slice(1);
  if (initial && $(`#${initial}`)) activate(initial);
  window.addEventListener('hashchange', () => {
    const view = location.hash.slice(1);
    if (view && $(`#${view}`)) activate(view);
  });
}

/* ----------------------------------------------------- shared status panel */
function renderStats(usage, documents) {
  const ready = documents.filter(d => d.status === 'ready');
  const byEngine = {
    native: ready.filter(d => (d.engine || 'native') === 'native').length,
    lightrag: ready.filter(d => d.engine === 'lightrag').length,
  };
  $('#overview-stats').innerHTML = `
    <div class="card stat-card"><div class="muted">累计请求</div><div class="stat">${fmt.number(usage.calls)}</div></div>
    <div class="card stat-card"><div class="muted">累计 Token</div><div class="stat">${fmt.number(usage.total_tokens)}</div></div>
    <div class="card stat-card"><div class="muted">已入库文档</div><div class="stat">${ready.length}</div>
      <div class="muted">原生 ${byEngine.native} · 图谱 ${byEngine.lightrag}</div></div>`;
}

function renderEngines(config) {
  const engines = (config.engines || []);
  $('#engine-panel').innerHTML = `<div class="engine-grid">${engines.map(engine => `
    <div class="engine-card">
      <div class="engine-head"><b>${esc(engine.label)}</b>
        ${engine.name === (config.default_engine || 'native') ? '<span class="status ok">默认</span>' : ''}</div>
      <div class="engine-rows">
        <div><span class="muted">切分</span><span>${esc(engine.chunker)}</span></div>
        <div><span class="muted">MinIO</span><code>${esc(engine.minio_bucket)}</code></div>
        <div><span class="muted">Milvus</span><code>${esc(engine.milvus_collection)}</code></div>
        <div><span class="muted">图</span><span>${engine.graph ? esc(engine.graph) : '不使用'}</span></div>
      </div>
    </div>`).join('')}</div>`;
}

function renderLightragPill(status) {
  const pill = $('#lightrag-pill');
  if (!status) {
    pill.textContent = 'LightRAG 未启用';
    pill.className = 'status muted';
    return;
  }
  const collections = Object.values(status.collections || {}).filter(Boolean);
  pill.textContent = status.started
    ? `LightRAG 运行中 · workspace ${status.workspace || 'base'}`
    : `LightRAG 已配置 · workspace ${status.workspace || 'base'}`;
  pill.className = `status ${status.started ? 'ok' : 'muted'}`;
  pill.title = [
    `向量存储：${status.vector_storage}`,
    `图存储：${status.graph_storage}`,
    collections.length ? `集合：${collections.join(', ')}` : '',
  ].filter(Boolean).join('\n');
}

function renderModelCard(config) {
  const chats = (config.models || []).filter(m => m.api_style.toLowerCase() === 'chat');
  const embeds = (config.models || []).filter(m => m.api_style.toLowerCase() === 'embedding');
  return `
    <div class="card">
      <h2>默认模型</h2>
      <div class="formrow">
        <div><label for="chat-model">问答模型</label>
          <select id="chat-model">${chats.map(m => `<option value="${esc(m.name)}">${esc(m.name)}</option>`).join('')}</select></div>
        <div><label for="embedding-model">Embedding 模型</label>
          <select id="embedding-model">${embeds.map(m => `<option value="${esc(m.name)}">${esc(m.name)}</option>`).join('')}</select></div>
      </div>
      <div class="row-actions">
        <button class="primary" id="save-models">保存模型选择</button>
        <span id="model-status" class="muted"></span>
      </div>
    </div>`;
}

async function refreshOverview() {
  const [config, usage, documents] = await Promise.allSettled([
    loadConfig(true), api('/api/usage'), api('/api/documents'),
  ]);
  if (config.status === 'fulfilled') {
    if (config.value.version) $('#app-version').textContent = config.value.version;
    if (!$('#chat-model')) $('#status-panel').innerHTML = renderModelCard(config.value);
    else {
      const c = config.value;
      $('#chat-model').innerHTML = (c.models || []).filter(m => m.api_style.toLowerCase() === 'chat')
        .map(m => `<option value="${esc(m.name)}">${esc(m.name)}</option>`).join('');
      $('#embedding-model').innerHTML = (c.models || []).filter(m => m.api_style.toLowerCase() === 'embedding')
        .map(m => `<option value="${esc(m.name)}">${esc(m.name)}</option>`).join('');
      if (document.activeElement !== $('#chat-model')) $('#chat-model').value = c.chat_model;
      if (document.activeElement !== $('#embedding-model')) $('#embedding-model').value = c.embedding_model;
    }
    if ($('#save-models')) $('#save-models').onclick = saveModels;
    renderEngines(config.value);
  }
  if (usage.status === 'fulfilled' && documents.status === 'fulfilled') {
    renderStats(usage.value, documents.value);
  }
}

async function saveModels() {
  try {
    const data = await api('/api/settings/models', {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_model: $('#chat-model').value, embedding_model: $('#embedding-model').value }),
    });
    $('#model-status').textContent = `已保存：${data.chat_model} / ${data.embedding_model}`;
    toast('模型选择已保存', 'ok');
  } catch (error) {
    $('#model-status').textContent = `保存失败：${error.message}`;
  }
}

async function refreshHealth() {
  const el = $('#health');
  el.innerHTML = '<div class="muted">检查中…</div>';
  try {
    const data = await api('/api/health');
    const rows = [...(data.models || []), ...(data.services || [])];
    el.innerHTML = rows.map(item => `
      <div class="row">
        <div><b>${esc(item.name)}</b>
          <div class="muted">${esc([item.category || '服务', item.latency_ms ? `${item.latency_ms} ms` : '',
            item.detail || '', item.error || ''].filter(Boolean).join(' · '))}</div></div>
        ${badge(item.status === 'connected' ? 'connected' : 'error', item.status === 'connected' ? '已连接' : '异常')}
      </div>`).join('') || '<div class="muted">没有可检查的服务</div>';
    bus.emit('health:loaded', data);
  } catch (error) {
    el.textContent = `检查失败：${error.message}`;
  }
}

async function refreshLightrag() {
  try {
    const status = await api('/api/lightrag/status', { method: 'POST' });
    renderLightragPill(status);
    bus.emit('lightrag:status', status);
  } catch {
    renderLightragPill(null);
  }
}

let refreshing = null;
export function refreshAll() {
  if (refreshing) return refreshing;
  refreshing = Promise.allSettled([refreshOverview(), refreshHealth(), refreshLightrag()])
    .finally(() => { refreshing = null; });
  return refreshing;
}

/* ------------------------------------------------------------ module hooks */
const modules = new Map();
window.Workbench = {
  register(view, module) {
    modules.set(view, module);
    const target = document.querySelector(`#${view}-module`);
    if (module.mount && target) module.mount(target);
    else if (module.mount) module.mount(document.querySelector(`#${view}`));
  },
  get(view) { return modules.get(view); },
};

async function init() {
  initTheme();
  initTabs();
  $('#refresh-button').onclick = () => { refreshAll(); toast('正在刷新…', 'info', 1500); };
  document.documentElement.dataset.ready = 'true';
  // Modules load alongside the health probes: `/api/health` waits on remote
  // services, and the tabs must render before that resolves. A failed module
  // must not blank the whole page, so each failure is contained.
  const modulesToLoad = [
    ['documents', 'documents'], ['graph', 'graph'], ['convert', 'conversions'],
    ['chat', 'chat'], ['usage', 'usage'], ['storage', 'storage'],
  ];
  await Promise.allSettled([
    refreshAll(),
    ...modulesToLoad.map(async ([view, file]) => {
      await import(`./${file}.js`);
      window.Workbench.get(view)?.init?.();
    }),
  ]);
  bus.emit('app:ready');
}

init();
