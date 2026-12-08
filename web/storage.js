/* Storage page: Milvus / MinIO endpoints, live probe and reset.
 *
 * Registers as the `storage` view. Settings are persisted in the local SQLite
 * store by the server; `.env` is never rewritten, which the page states.
 */
import { $, esc, api, badge, toast, emptyState, confirmDialog } from './core.js';

const state = {
  saved: null,
  saving: false,
  probing: false,
  resetting: false,
};

let root = null;

/* ------------------------------------------------------------------ markup */
function shell() {
  return `
    <div class="card">
      <h2>MinIO 与 Milvus 连接设置</h2>
      <div class="muted">
        修改后立即生效，保存在本地数据库；<b>不会改写 <code>.env</code></b>。
        仓库（bucket / database）不存在时会自动创建。
      </div>
      <div class="grid" style="margin-top:14px">
        <div class="engine-card">
          <h3>Milvus</h3>
          <div class="formrow">
            <div>
              <label for="milvus-host">IP / 主机名</label>
              <input id="milvus-host" type="text" placeholder="10.63.59.6" autocomplete="off" />
            </div>
            <div>
              <label for="milvus-port">gRPC 端口</label>
              <input id="milvus-port" type="number" min="1" max="65535" placeholder="19530" />
            </div>
          </div>
          <div class="muted" id="milvus-summary">读取中…</div>
          <div class="row-actions" style="margin-top:10px">
            <a id="milvus-link" target="_blank" rel="noopener" href="#"
              style="font-size:13px;color:var(--accent);text-decoration:none">打开 Milvus 管理界面 →</a>
            <button class="ghost small" data-copy="milvus">复制地址</button>
          </div>
        </div>
        <div class="engine-card">
          <h3>MinIO</h3>
          <div class="formrow">
            <div>
              <label for="minio-host">IP / 主机名</label>
              <input id="minio-host" type="text" placeholder="10.63.59.6" autocomplete="off" />
            </div>
            <div>
              <label for="minio-port">S3 API 端口</label>
              <input id="minio-port" type="number" min="1" max="65535" placeholder="9000" />
            </div>
          </div>
          <div class="muted" id="minio-summary">读取中…</div>
          <div class="row-actions" style="margin-top:10px">
            <a id="minio-link" target="_blank" rel="noopener" href="#"
              style="font-size:13px;color:var(--accent);text-decoration:none">打开 MinIO 管理界面 →</a>
            <button class="ghost small" data-copy="minio">复制地址</button>
          </div>
        </div>
      </div>
      <div class="row-actions" style="margin-top:14px">
        <button class="primary" id="storage-save">保存设置</button>
        <button class="ghost" id="storage-probe-button">测试连接</button>
        <button class="danger" id="storage-reset">恢复 .env 默认</button>
        <span id="storage-status" class="muted"></span>
      </div>
    </div>
    <div class="card">
      <h2>存储布局</h2>
      <div class="muted" id="storage-layout">读取中…</div>
    </div>
    <div class="card">
      <div class="row" style="padding-top:0">
        <h2 style="margin:0">连接检测结果</h2>
        <span class="muted small" id="storage-probe-at"></span>
      </div>
      <div id="storage-probe"><div class="muted">点击「测试连接」检查 Milvus 与 MinIO。</div></div>
    </div>`;
}

/* ------------------------------------------------------------- rendering */
function fillStorage(data) {
  state.saved = data;
  const milvus = data.milvus || {};
  const minio = data.minio || {};
  $('#milvus-host').value = milvus.host ?? '';
  $('#milvus-port').value = milvus.port ?? '';
  $('#minio-host').value = minio.host ?? '';
  $('#minio-port').value = minio.port ?? '';
  $('#milvus-summary').textContent = [
    milvus.uri, `数据库 ${milvus.database || 'default'}`, `collection ${milvus.collection || '—'}`,
  ].filter(Boolean).join(' · ');
  $('#minio-summary').textContent = [
    minio.endpoint,
    `原生 bucket ${minio.bucket || '—'}`,
    `LightRAG bucket ${minio.lightrag_bucket || '—'}`,
  ].filter(Boolean).join(' · ');
  const milvusLink = $('#milvus-link');
  milvusLink.href = milvus.console_url || '#';
  milvusLink.textContent = `打开 Milvus 管理界面${milvus.console_url ? `（${milvus.console_url}）` : ''} →`;
  const minioLink = $('#minio-link');
  minioLink.href = minio.console_url || '#';
  minioLink.textContent = `打开 MinIO 管理界面${minio.console_url ? `（${minio.console_url}）` : ''} →`;
  renderLayout(milvus, minio);
  const version = data.version ? ` · 版本 ${data.version}` : '';
  $('#storage-status').textContent = `已读取当前设置${version}`;
  $('#storage-status').style.color = '';
}

function renderLayout(milvus, minio) {
  $('#storage-layout').innerHTML = `
    <div class="row">
      <div><b>原生引擎</b>
        <div class="muted">MinIO bucket <code>${esc(minio.bucket || '—')}</code>
          · Milvus collection <code>${esc(milvus.collection || '—')}</code>
          · database <code>${esc(milvus.database || 'default')}</code></div></div>
    </div>
    <div class="row">
      <div><b>LightRAG 引擎</b>
        <div class="muted">MinIO bucket <code>${esc(minio.lightrag_bucket || '—')}</code>
          · Milvus 使用自己的集合（命名含 workspace 与 embedding 模型）</div></div>
    </div>
    <div class="muted">两个引擎的 bucket 相互独立，切换引擎不会复用另一边的数据。</div>`;
}

function probeRow(name, data) {
  const detail = data.status === 'connected'
    ? [
        data.uri || data.endpoint,
        data.database ? `数据库 ${data.database}` : '',
        data.bucket ? `bucket ${data.bucket}` : '',
        Array.isArray(data.collections) ? `${data.collections.length} 个 collection` : '',
        Array.isArray(data.buckets) ? `${data.buckets.length} 个 bucket` : '',
      ].filter(Boolean).join(' · ')
    : (data.error || '连接失败');
  return `<div class="row">
    <div><b>${esc(name)}</b><div class="muted" style="overflow-wrap:anywhere">${esc(detail)}</div></div>
    ${badge(data.status === 'connected' ? 'connected' : 'error')}
  </div>`;
}

function renderProbe(result) {
  $('#storage-probe').innerHTML = probeRow('Milvus', result.milvus || {})
    + probeRow('MinIO', result.minio || {});
  $('#storage-probe-at').textContent = `检测于 ${new Date().toLocaleTimeString('zh-CN', { hour12: false })}`;
}

function setStatus(message, error = false) {
  const el = $('#storage-status');
  el.textContent = message;
  el.style.color = error ? 'var(--danger)' : '';
}

/* --------------------------------------------------------------- actions */
function readForm() {
  return {
    milvus_host: $('#milvus-host').value.trim(),
    milvus_port: Number($('#milvus-port').value),
    minio_host: $('#minio-host').value.trim(),
    minio_port: Number($('#minio-port').value),
  };
}

function validate(body) {
  if (!body.milvus_host || !body.minio_host) return '请填写 Milvus 与 MinIO 的 IP / 主机名';
  for (const key of ['milvus_port', 'minio_port']) {
    const value = body[key];
    if (!Number.isInteger(value) || value < 1 || value > 65535) {
      return '端口必须是 1–65535 的整数';
    }
  }
  return '';
}

async function saveStorage() {
  if (state.saving) return;
  const body = readForm();
  const problem = validate(body);
  if (problem) return toast(problem, 'error');
  state.saving = true;
  const button = $('#storage-save');
  button.disabled = true;
  setStatus('正在保存…');
  try {
    fillStorage(await api('/api/storage', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }));
    setStatus('已保存并生效（保存在本地数据库，未改写 .env）');
    toast('存储设置已保存', 'ok');
  } catch (error) {
    setStatus(`保存失败：${error.message}`, true);
    toast(`保存失败：${error.message}`, 'error');
  } finally {
    state.saving = false;
    button.disabled = false;
  }
}

async function probeStorage() {
  if (state.probing) return;
  state.probing = true;
  const button = $('#storage-probe-button');
  button.disabled = true;
  button.textContent = '检测中…';
  $('#storage-probe').innerHTML = '<div class="muted">正在连接 Milvus 与 MinIO…</div>';
  $('#storage-probe-at').textContent = '';
  try {
    const result = await api('/api/storage/probe', { method: 'POST' });
    renderProbe(result);
    const okCount = ['milvus', 'minio'].filter(name => result[name]?.status === 'connected').length;
    toast(okCount === 2 ? 'Milvus 与 MinIO 均连接正常'
      : okCount === 1 ? '仅一个服务连接成功，请查看详情'
      : '两个服务都连接失败，请检查地址与端口', okCount === 2 ? 'ok' : 'error');
  } catch (error) {
    $('#storage-probe').innerHTML = emptyState('连接检测失败', error.message,
      '<button class="ghost" data-action="probe" style="margin-top:10px">重试</button>');
    toast(`连接检测失败：${error.message}`, 'error');
  } finally {
    state.probing = false;
    button.disabled = false;
    button.textContent = '测试连接';
  }
}

async function resetStorage() {
  if (state.resetting) return;
  const confirmed = await confirmDialog({
    title: '恢复 .env 默认地址',
    message: '将清除本地数据库中保存的 Milvus / MinIO 地址，恢复为 .env 中的默认值。',
    confirmText: '恢复默认',
    danger: true,
  });
  if (!confirmed) return;
  state.resetting = true;
  const button = $('#storage-reset');
  button.disabled = true;
  try {
    fillStorage(await api('/api/storage/reset', { method: 'POST' }));
    setStatus('已恢复 .env 中的默认地址');
    toast('已恢复 .env 默认地址', 'ok');
  } catch (error) {
    setStatus(`恢复失败：${error.message}`, true);
    toast(`恢复失败：${error.message}`, 'error');
  } finally {
    state.resetting = false;
    button.disabled = false;
  }
}

async function copyEndpoint(kind) {
  const data = state.saved;
  if (!data) return toast('设置尚未读取完成', 'error');
  const text = kind === 'milvus'
    ? (data.milvus && data.milvus.uri)
    : (data.minio && data.minio.endpoint);
  if (!text) return toast('没有可复制的地址', 'error');
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
    } else {
      // Plain HTTP on a LAN address has no async clipboard; fall back to a
      // hidden textarea + execCommand, which still works there.
      const area = document.createElement('textarea');
      area.value = text;
      area.setAttribute('readonly', '');
      area.style.position = 'fixed';
      area.style.opacity = '0';
      document.body.appendChild(area);
      area.select();
      const copied = document.execCommand('copy');
      area.remove();
      if (!copied) throw new Error('浏览器拒绝了复制');
    }
    toast(`已复制 ${text}`, 'ok');
  } catch (error) {
    toast(`复制失败：${error.message}`, 'error');
  }
}

/* --------------------------------------------------------------- mounting */
function bindEvents() {
  $('#storage-save').onclick = saveStorage;
  $('#storage-probe-button').onclick = probeStorage;
  $('#storage-reset').onclick = resetStorage;
  root.addEventListener('click', event => {
    const copy = event.target.closest('[data-copy]');
    if (copy) {
      copyEndpoint(copy.dataset.copy);
      return;
    }
    if (event.target.closest('[data-action="probe"]')) {
      probeStorage();
      return;
    }
    if (event.target.closest('[data-action="reload-storage"]')) {
      reloadStorage();
    }
  });
}

async function reloadStorage() {
  try {
    fillStorage(await api('/api/storage'));
  } catch (error) {
    setStatus(`读取失败：${error.message}`, true);
    if (!state.saved) {
      $('#milvus-summary').textContent = '—';
      $('#minio-summary').textContent = '—';
      $('#storage-layout').innerHTML = emptyState('读取存储设置失败', error.message,
        '<button class="ghost" data-action="reload-storage" style="margin-top:10px">重试</button>');
    }
    toast(`读取存储设置失败：${error.message}`, 'error');
  }
}

async function init() {
  root = $('#storage-module');
  if (!root) return;
  root.innerHTML = shell();
  bindEvents();
  await reloadStorage();
}

window.Workbench.register('storage', { init });
