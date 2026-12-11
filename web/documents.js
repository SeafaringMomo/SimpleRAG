/* Documents page: upload, ingest progress, list with search/filter/sort/page.
 *
 * Registers as the `documents` view. All list state (query, status, engine,
 * sort, page) lives here; the server only returns the document rows, so the
 * filtering is client-side.
 */
import {
  $, esc, api, loadConfig, engineInfo, badge, toast, confirmDialog, modal,
  emptyState, fmt, debounce,
} from './core.js';

const PAGE_SIZES = [10, 20, 50];

const state = {
  docs: [],
  query: '',
  status: 'all',
  engine: 'all',
  sort: 'created_desc',
  page: 1,
  pageSize: 20,
  selected: new Set(),
  tasks: [],
  taskPoll: null,
};

let root = null;
let config = null;

/* ------------------------------------------------------------------ markup */
function shell() {
  return `
    <div class="card">
      <div class="card-head">
        <h2>上传并向量化</h2>
        <span class="muted" id="upload-hint">选择引擎后，文件会按该引擎的切分方式与存储位置入库</span>
      </div>
      <div class="drop" id="upload-drop">
        <input id="files" type="file" multiple
          accept=".docx,.txt,.md,.markdown,.xlsx,.xls,.csv,.pptx,.html,.pdf,.png,.jpg,.jpeg,.tif,.tiff" />
        <div class="drop-inner">
          <div class="formrow">
            <div>
              <label for="engine">切分方式</label>
              <select id="engine"></select>
            </div>
            <div>
              <label for="upload-mode">处理模式</label>
              <select id="upload-mode">
                <option value="index">切分并入库</option>
                <option value="chunk">仅切分（稍后入库）</option>
              </select>
            </div>
            <div>
              <label for="chunk-size" id="chunk-size-label">切分长度（字符）</label>
              <input id="chunk-size" type="number" min="100" max="20000" />
            </div>
            <div>
              <label for="chunk-overlap" id="chunk-overlap-label">切分重叠（字符）</label>
              <input id="chunk-overlap" type="number" min="0" max="10000" />
            </div>
          </div>
          <small id="mode-note" class="muted"></small>
          <small id="engine-note" class="muted"></small>
          <div class="row-actions" style="justify-content:center;margin-top:10px">
            <button class="primary" id="upload-button">上传并处理</button>
            <span id="upload-status" class="muted"></span>
          </div>
        </div>
      </div>
    </div>
    <div class="card">
      <div class="card-head">
        <h2>处理步骤与日志</h2>
        <button class="ghost" id="tasks-toggle">收起</button>
      </div>
      <div id="ingest-tasks"></div>
    </div>
    <div class="card">
      <div class="card-head">
        <h2>文档列表</h2>
        <span class="muted" id="docs-count"></span>
      </div>
      <div class="list-toolbar">
        <input id="doc-search" type="search" placeholder="按文件名搜索…" />
        <select id="doc-status">
          <option value="all">全部状态</option>
          <option value="ready">已就绪</option>
          <option value="processing">处理中</option>
          <option value="error">异常</option>
        </select>
        <select id="doc-engine">
          <option value="all">全部引擎</option>
          <option value="native">rag-workbench 原生</option>
          <option value="lightrag">LightRAG 图谱</option>
        </select>
        <select id="doc-sort">
          <option value="created_desc">最新优先</option>
          <option value="created_asc">最早优先</option>
          <option value="name_asc">名称 A→Z</option>
          <option value="chunks_desc">片段最多</option>
        </select>
        <select id="doc-page-size">
          ${PAGE_SIZES.map(n => `<option value="${n}">每页 ${n}</option>`).join('')}
        </select>
        <button class="danger" id="bulk-delete" disabled>删除选中</button>
      </div>
      <div id="docs-table"></div>
      <div class="pager" id="docs-pager"></div>
    </div>`;
}

/* -------------------------------------------------------------- engine UI */
function applyEngineOptions() {
  const engines = (config && config.engines) || [];
  const select = $('#engine');
  select.innerHTML = engines.map(e => `<option value="${esc(e.name)}">${esc(e.label)}</option>`).join('');
  select.value = (config && config.default_engine) || 'native';
  select.onchange = syncEngineFields;
  syncEngineFields();
}

function syncEngineFields() {
  const engine = engineInfo(config, $('#engine').value);
  const unit = engine.chunk_unit === 'token' ? 'token' : '字符';
  $('#chunk-size-label').textContent = `切分长度（${unit}）`;
  $('#chunk-overlap-label').textContent = `切分重叠（${unit}）`;
  $('#chunk-size').value = engine.chunk_size ?? 900;
  $('#chunk-overlap').value = engine.chunk_overlap ?? 120;
  $('#chunk-size').min = unit === 'token' ? 64 : 100;
  $('#engine-note').textContent = [
    engine.chunker, `MinIO ${engine.minio_bucket}`, `Milvus ${engine.milvus_collection}`,
    engine.graph || '',
  ].filter(Boolean).join(' · ');
  syncModeFields();
}

function syncModeFields() {
  const chunkOnly = $('#upload-mode').value === 'chunk';
  $('#mode-note').textContent = chunkOnly
    ? '只解析并切分，结果保存为可下载的中间文档；稍后在文档列表点「写入向量库」才会生成向量。'
    : '解析、切分、生成向量并写入向量库，一步完成。';
  $('#upload-button').textContent = chunkOnly ? '上传并切分' : '上传并处理';
  $('#chunk-size').min = engineInfo(config, $('#engine').value).chunk_unit === 'token'
    ? 64 : 100;
}

/* ---------------------------------------------------------------- uploads */
function bindUpload() {
  const drop = $('#upload-drop');
  ['dragenter', 'dragover'].forEach(name => drop.addEventListener(name, event => {
    event.preventDefault();
    drop.classList.add('dragover');
  }));
  ['dragleave', 'drop'].forEach(name => drop.addEventListener(name, event => {
    event.preventDefault();
    drop.classList.remove('dragover');
  }));
  drop.addEventListener('drop', event => {
    if (event.dataTransfer.files.length) {
      $('#files').files = event.dataTransfer.files;
      uploadFiles();
    }
  });
  $('#upload-button').onclick = uploadFiles;
}

async function uploadFiles() {
  const files = $('#files').files;
  if (!files.length) return toast('请选择文件', 'error');
  const engine = $('#engine').value;
  const mode = $('#upload-mode').value;
  const size = Number($('#chunk-size').value);
  const overlap = Number($('#chunk-overlap').value);
  if (!(size >= 64) || overlap < 0 || overlap >= size) {
    return toast('请检查切分参数：长度至少 64，重叠须小于长度', 'error');
  }
  const status = $('#upload-status');
  let accepted = 0;
  for (const file of files) {
    status.textContent = `正在接收 ${file.name}…`;
    const form = new FormData();
    form.append('file', file);
    form.append('engine', engine);
    form.append('mode', mode);
    form.append('chunk_size', size);
    form.append('chunk_overlap', overlap);
    try {
      const data = await api('/api/documents', { method: 'POST', body: form });
      accepted += 1;
      status.textContent = `已提交 ${data.filename}：引擎 ${data.engine}`
        + `${mode === 'chunk' ? ' · 仅切分' : ''} · ${data.collection_name} · bucket ${data.bucket}`;
    } catch (error) {
      status.textContent = `${file.name} 提交失败：${error.message}`;
      toast(`${file.name} 提交失败：${error.message}`, 'error');
    }
  }
  $('#files').value = '';
  if (accepted) startTaskPoll();
}

/* ------------------------------------------------------------ ingest tasks */
function renderTasks() {
  const target = $('#ingest-tasks');
  if (!state.tasks.length) {
    target.innerHTML = emptyState('暂无处理任务', '上传文档后，这里会显示解析、切分、写入的每一步。');
    return;
  }
  target.innerHTML = state.tasks.map(task => `
    <div class="task">
      <div class="task-head">
        <div><b>${esc(task.filename)}</b> ${badge(task.status)}</div>
        <span class="muted small">${esc(fmt.date(task.updated_at))} · ${esc(task.id.slice(0, 8))}</span>
      </div>
      <div class="task-steps">
        ${(task.details || []).map(step => `
          <div class="task-step ${esc(step.status)}">
            <span class="step-dot"></span>
            <div><span>${esc(step.label)}</span>
              <small class="muted">${esc(step.message || '')}</small></div>
            ${badge(step.status)}
          </div>`).join('')}
      </div>
      ${task.error ? `<div class="error">${esc(task.error)}</div>` : ''}
    </div>`).join('');
}

async function loadTasks() {
  try {
    state.tasks = await api('/api/ingest-tasks');
    renderTasks();
    return state.tasks;
  } catch (error) {
    $('#ingest-tasks').textContent = error.message;
    return [];
  }
}

function startTaskPoll() {
  if (state.taskPoll) return;
  state.taskPoll = setInterval(async () => {
    const tasks = await loadTasks();
    if (!tasks.some(t => t.status === 'processing')) {
      clearInterval(state.taskPoll);
      state.taskPoll = null;
      await loadDocuments();
      await loadTasks();
    }
  }, 1500);
}

/* ----------------------------------------------------------- document list */
function filteredDocs() {
  const q = state.query.trim().toLowerCase();
  let docs = state.docs.filter(doc => {
    if (q && !String(doc.name).toLowerCase().includes(q)) return false;
    if (state.status !== 'all' && doc.status !== state.status) return false;
    if (state.engine !== 'all' && (doc.engine || 'native') !== state.engine) return false;
    return true;
  });
  const byName = (a, b) => String(a.name).localeCompare(String(b.name), 'zh-CN');
  const byCreated = (a, b) => String(a.created_at).localeCompare(String(b.created_at));
  const sorters = {
    created_desc: (a, b) => byCreated(b, a),
    created_asc: byCreated,
    name_asc: byName,
    chunks_desc: (a, b) => (b.chunks || 0) - (a.chunks || 0),
  };
  return docs.sort(sorters[state.sort] || sorters.created_desc);
}

function renderDocuments() {
  const docs = filteredDocs();
  const pages = Math.max(1, Math.ceil(docs.length / state.pageSize));
  state.page = Math.min(state.page, pages);
  const start = (state.page - 1) * state.pageSize;
  const pageDocs = docs.slice(start, start + state.pageSize);
  $('#docs-count').textContent = `共 ${docs.length} 篇${state.docs.length !== docs.length ? `（全部 ${state.docs.length}）` : ''}`;

  const table = $('#docs-table');
  if (!docs.length) {
    table.innerHTML = emptyState(
      state.docs.length ? '没有符合筛选条件的文档' : '还没有文档',
      state.docs.length ? '调整搜索词或筛选条件试试。' : '在上方选择引擎并上传文件。');
  } else {
    table.innerHTML = `
      <div class="tablewrap"><table class="docs-table">
        <thead><tr>
          <th class="check"><input type="checkbox" id="docs-check-all" aria-label="全选本页"></th>
          <th>文件</th><th>状态</th><th>引擎</th><th class="num">片段</th>
          <th>切分</th><th>存储</th><th>创建时间</th><th></th>
        </tr></thead>
        <tbody>${pageDocs.map(doc => docRow(doc)).join('')}</tbody>
      </table></div>`;
    $('#docs-check-all').onchange = event => {
      pageDocs.forEach(doc => {
        if (event.target.checked) state.selected.add(doc.id);
        else state.selected.delete(doc.id);
      });
      renderDocuments();
    };
    $('#docs-check-all').checked = pageDocs.every(doc => state.selected.has(doc.id));
    pageDocs.forEach(doc => {
      const pick = $(`#pick-${doc.id}`);
      if (pick) pick.onchange = () => {
        if (pick.checked) state.selected.add(doc.id);
        else state.selected.delete(doc.id);
        updateBulkButton();
      };
      const rebuild = $(`#rebuild-${doc.id}`);
      if (rebuild) rebuild.onclick = () => openReindex(doc);
      const remove = $(`#delete-${doc.id}`);
      if (remove) remove.onclick = () => deleteDocs([doc.id]);
      const fetchChunks = $(`#chunks-${doc.id}`);
      if (fetchChunks) fetchChunks.onclick = () => downloadChunks(doc);
      const previewChunks = $(`#preview-chunks-${doc.id}`);
      if (previewChunks) previewChunks.onclick = () => openChunksetPreview(doc);
      const materialize = $(`#materialize-${doc.id}`);
      if (materialize) materialize.onclick = () => openMaterialize(doc);
    });
  }

  const selected = state.selected.size;
  $('#bulk-delete').disabled = selected === 0;
  $('#bulk-delete').textContent = selected ? `删除选中（${selected}）` : '删除选中';

  $('#docs-pager').innerHTML = pages <= 1 ? '' : `
    <button class="ghost" id="page-prev" ${state.page <= 1 ? 'disabled' : ''}>上一页</button>
    <span class="muted">第 ${state.page} / ${pages} 页</span>
    <button class="ghost" id="page-next" ${state.page >= pages ? 'disabled' : ''}>下一页</button>`;
  if ($('#page-prev')) $('#page-prev').onclick = () => { state.page -= 1; renderDocuments(); };
  if ($('#page-next')) $('#page-next').onclick = () => { state.page += 1; renderDocuments(); };
}

function docRow(doc) {
  const engine = engineInfo(config, doc.engine || 'native');
  const unit = engine.chunk_unit === 'token' ? 'token' : '字符';
  const chunked = doc.status === 'chunked' || Boolean(doc.chunkset_key);
  const busy = doc.status === 'processing';
  return `<tr>
    <td class="check"><input type="checkbox" id="pick-${esc(doc.id)}"
      ${state.selected.has(doc.id) ? 'checked' : ''} aria-label="选择 ${esc(doc.name)}"></td>
    <td><b>${esc(doc.name)}</b>${doc.error ? `<div class="error small">${esc(doc.error)}</div>` : ''}</td>
    <td>${badge(doc.status)}</td>
    <td><span class="tag">${esc(engine.label)}</span></td>
    <td class="num">${fmt.number(doc.chunks)}</td>
    <td class="small muted">${esc(doc.chunk_size)} / ${esc(doc.chunk_overlap)} ${esc(unit)}</td>
    <td class="small"><code>${esc(doc.bucket || engine.minio_bucket)}</code>
      <div class="muted">${esc(doc.collection_name || '')}</div></td>
    <td class="small muted">${esc(fmt.date(doc.created_at))}</td>
    <td class="actions">
      ${chunked ? `<button id="preview-chunks-${esc(doc.id)}" class="ghost">预览切片</button>
      <button id="chunks-${esc(doc.id)}" class="ghost">下载切片</button>
      <button id="materialize-${esc(doc.id)}" class="primary" ${busy ? 'disabled' : ''}>写入向量库</button>` : ''}
      <button id="rebuild-${esc(doc.id)}" class="ghost" ${busy ? 'disabled' : ''}>重建</button>
      <button id="delete-${esc(doc.id)}" class="danger">删除</button>
    </td>
  </tr>`;
}

function updateBulkButton() {
  const selected = state.selected.size;
  $('#bulk-delete').disabled = selected === 0;
  $('#bulk-delete').textContent = selected ? `删除选中（${selected}）` : '删除选中';
}

async function loadDocuments() {
  try {
    state.docs = await api('/api/documents');
    for (const id of [...state.selected]) {
      if (!state.docs.some(doc => doc.id === id)) state.selected.delete(id);
    }
    renderDocuments();
  } catch (error) {
    $('#docs-table').textContent = error.message;
  }
}

/* ------------------------------------------------------- chunk-set actions */
function downloadChunks(doc) {
  // A direct navigation lets the browser handle the attachment headers.
  window.location.href = `/api/documents/${encodeURIComponent(doc.id)}/chunkset/download`;
}

async function openChunksetPreview(doc) {
  const dialog = modal({
    title: `切片预览 · ${doc.name}`,
    body: '<p class="muted">正在读取切片…</p>',
    actions: [{ label: '关闭' }],
  });
  try {
    const data = await api(`/api/documents/${encodeURIComponent(doc.id)}/chunkset`
      + '?offset=0&limit=200');
    const manifest = data.manifest || {};
    const header = `<div class="muted small">引擎 ${esc(manifest.engine || '')} · `
      + `${esc(manifest.chunk_size)} / ${esc(manifest.chunk_overlap)} `
      + `${manifest.chunk_unit === 'token' ? 'token' : '字符'} · `
      + `共 ${esc(data.total)} 片 · ${esc(manifest.chars)} 字符`
      + `${data.total > data.chunks.length ? ` · 仅显示前 ${data.chunks.length} 片` : ''}</div>`;
    dialog.body.innerHTML = header + `<div style="max-height:55vh;overflow:auto;margin-top:10px">`
      + data.chunks.map(chunk => `<div class="card" style="margin:8px 0;padding:10px">
          <div class="small muted">第 ${esc(chunk.index + 1)} 片`
      + `${chunk.page !== null && chunk.page !== undefined ? ` · 第 ${esc(chunk.page + 1)} 页` : ''}`
      + `${chunk.section ? ` · ${esc(chunk.section)}` : ''}`
      + `${chunk.tokens ? ` · ${esc(chunk.tokens)} token` : ''}</div>
          <pre style="white-space:pre-wrap;overflow-wrap:anywhere;margin:6px 0 0">${esc(chunk.content)}</pre>
        </div>`).join('') + '</div>';
  } catch (error) {
    dialog.body.innerHTML = `<p class="error">读取切片失败：${esc(error.message)}</p>`;
  }
}

function openMaterialize(doc) {
  const engine = engineInfo(config, doc.engine || 'native');
  const isGraphCapable = (doc.engine || 'native') === 'lightrag';
  const form = document.createElement('div');
  form.innerHTML = `
    <p class="muted">将已保存的 ${esc(doc.chunks)} 片写入向量库，不会重新解析原文件。</p>
    <div class="formrow" style="flex-direction:column;gap:8px">
      <label style="display:flex;gap:8px;align-items:flex-start">
        <input type="radio" name="materialize-mode" value="vectors" checked>
        <span>仅写入向量（快）<br><small class="muted">检索可用的片段向量；不产生实体关系图。</small></span>
      </label>
      <label style="display:flex;gap:8px;align-items:flex-start" ${isGraphCapable ? '' : 'title="仅 LightRAG 引擎支持图谱抽取"'}>
        <input type="radio" name="materialize-mode" value="graph" ${isGraphCapable ? '' : 'disabled'}>
        <span>写入向量并抽取图谱（慢）<br><small class="muted">每片一次 LLM 抽取，写入 ${esc(engine.label)} 图谱。</small></span>
      </label>
    </div>
    <div id="materialize-error" class="error"></div>`;
  modal({
    title: `写入向量库 · ${doc.name}`,
    body: form,
    actions: [
      { label: '取消' },
      {
        label: '开始写入', kind: 'primary',
        onClick: async () => {
          const mode = $('input[name="materialize-mode"]:checked', form).value;
          try {
            const data = await api(`/api/documents/${encodeURIComponent(doc.id)}/materialize`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ mode }),
            });
            toast(`已提交入库任务 ${String(data.task_id || '').slice(0, 8)}`, 'ok');
            startTaskPoll();
            await loadDocuments();
          } catch (error) {
            $('#materialize-error', form).textContent = error.message;
            return false;
          }
        },
      },
    ],
  });
}

/* ------------------------------------------------------------ row actions */
function openReindex(doc) {
  const engine = engineInfo(config, doc.engine || 'native');
  const unit = engine.chunk_unit === 'token' ? 'token' : '字符';
  const form = document.createElement('div');
  form.innerHTML = `
    <p class="muted">重建会用原始文件重新解析并重新索引，期间文档暂不可用。</p>
    <div class="formrow">
      <div><label for="reindex-size">切分长度（${esc(unit)}）</label>
        <input id="reindex-size" type="number" min="100" max="20000" value="${Number(doc.chunk_size) || 900}"></div>
      <div><label for="reindex-overlap">切分重叠（${esc(unit)}）</label>
        <input id="reindex-overlap" type="number" min="0" max="10000" value="${Number(doc.chunk_overlap) || 0}"></div>
    </div>
    <div id="reindex-error" class="error"></div>`;
  modal({
    title: `重建索引 · ${doc.name}`,
    body: form,
    actions: [
      { label: '取消' },
      {
        label: '开始重建', kind: 'primary',
        onClick: async () => {
          const size = Number($('#reindex-size', form).value);
          const overlap = Number($('#reindex-overlap', form).value);
          const floor = engine.chunk_unit === 'token' ? 64 : 100;
          if (!(size >= floor) || overlap < 0 || overlap >= size) {
            $('#reindex-error', form).textContent = `切分长度至少 ${floor}，重叠须小于长度`;
            return false;
          }
          try {
            await api(`/api/documents/${doc.id}/reindex`, {
              method: 'POST', headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ chunk_size: size, chunk_overlap: overlap }),
            });
            toast(`${doc.name} 已重建`, 'ok');
            await loadDocuments();
          } catch (error) {
            $('#reindex-error', form).textContent = `重建失败：${error.message}`;
            toast(`重建失败：${error.message}`, 'error');
          }
          return false;
        },
      },
    ],
  });
}

async function deleteDocs(ids) {
  const docs = state.docs.filter(doc => ids.includes(doc.id));
  const confirmed = await confirmDialog({
    title: ids.length > 1 ? `删除 ${ids.length} 篇文档` : '删除文档',
    message: `将删除文档记录与它在该引擎中的索引（${docs.map(d => d.name).join('、')}）。原件与向量都会被清理，且不可恢复。`,
    confirmText: '删除', danger: true,
  });
  if (!confirmed) return;
  for (const id of ids) {
    try {
      await api(`/api/documents/${id}`, { method: 'DELETE' });
      state.selected.delete(id);
    } catch (error) {
      toast(`删除失败：${error.message}`, 'error');
    }
  }
  toast(`已删除 ${ids.length} 篇文档`, 'ok');
  await loadDocuments();
}

/* --------------------------------------------------------------- mounting */
async function init() {
  root = $('#documents-module');
  root.innerHTML = shell();
  try {
    config = await loadConfig();
  } catch (error) {
    toast(`读取配置失败：${error.message}`, 'error');
  }
  applyEngineOptions();
  bindUpload();
  $('#upload-mode').onchange = syncModeFields;
  $('#tasks-toggle').onclick = () => {
    const tasks = $('#ingest-tasks');
    tasks.classList.toggle('hidden');
    $('#tasks-toggle').textContent = tasks.classList.contains('hidden') ? '展开' : '收起';
  };
  const reload = () => { state.page = 1; renderDocuments(); };
  $('#doc-search').oninput = debounce(event => { state.query = event.target.value; reload(); }, 180);
  $('#doc-status').onchange = event => { state.status = event.target.value; reload(); };
  $('#doc-engine').onchange = event => { state.engine = event.target.value; reload(); };
  $('#doc-sort').onchange = event => { state.sort = event.target.value; reload(); };
  $('#doc-page-size').onchange = event => {
    state.pageSize = Number(event.target.value);
    state.page = 1;
    renderDocuments();
  };
  $('#bulk-delete').onclick = () => deleteDocs([...state.selected]);
  await Promise.all([loadDocuments(), loadTasks()]);
  if (state.tasks.some(t => t.status === 'processing')) startTaskPoll();
}

window.Workbench.register('documents', { init });
