/* Shared helpers for the workbench UI modules (no dependencies).
 *
 * Every feature module imports from here and owns only its own files, so the
 * modules can be written and changed independently.
 */
export const $ = (selector, root = document) => root.querySelector(selector);
export const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];

const ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ESCAPES[c]);

/** Fetch JSON and raise the server's `detail` as the error message. */
export async function api(url, options) {
  let response;
  try {
    response = await fetch(url, options);
  } catch (error) {
    throw new Error(`网络请求失败：${error.message}`);
  }
  const text = await response.text();
  let data = null;
  if (text) {
    try { data = JSON.parse(text); } catch { data = null; }
  }
  if (!response.ok) {
    const detail = data && (data.detail ?? data.message ?? data.error);
    const message = typeof detail === 'string' ? detail
      : detail ? JSON.stringify(detail)
      : `${response.status} ${response.statusText}`;
    throw new Error(message);
  }
  return data ?? {};
}

export const fmt = {
  number(value) {
    if (value === null || value === undefined || value === '') return '—';
    const n = Number(value);
    return Number.isFinite(n) ? n.toLocaleString() : String(value);
  },
  date(value) {
    if (!value) return '—';
    const d = new Date(value);
    return Number.isNaN(d.getTime()) ? String(value) : d.toLocaleString('zh-CN', { hour12: false });
  },
  duration(ms) {
    if (ms === null || ms === undefined) return '—';
    return ms >= 1000 ? `${(ms / 1000).toFixed(1)} s` : `${ms} ms`;
  },
  text(value, max = 160) {
    const s = String(value ?? '');
    return s.length > max ? `${s.slice(0, max)}…` : s;
  },
};

const STATUS = {
  ready: { label: '已就绪', tone: 'ok' },
  processing: { label: '处理中', tone: 'warn' },
  chunked: { label: '已切分', tone: 'muted' },
  pending: { label: '等待处理', tone: 'muted' },
  completed: { label: '完成', tone: 'ok' },
  skipped: { label: '跳过', tone: 'muted' },
  failed: { label: '失败', tone: 'bad' },
  error: { label: '异常', tone: 'bad' },
  connected: { label: '已连接', tone: 'ok' },
  not_configured: { label: '未配置', tone: 'muted' },
  converted: { label: '已转换', tone: 'ok' },
  indexing: { label: '入库中', tone: 'warn' },
  indexed: { label: '已入库', tone: 'ok' },
  index_failed: { label: '入库失败', tone: 'bad' },
  received: { label: '排队', tone: 'muted' },
  saving_original: { label: '保存原件', tone: 'warn' },
  parsing: { label: '解析中', tone: 'warn' },
  writing: { label: '生成文件', tone: 'warn' },
  running: { label: '运行中', tone: 'warn' },
  stopped: { label: '已停止', tone: 'muted' },
};

export function statusMeta(status) {
  return STATUS[status] || { label: status || '—', tone: 'muted' };
}

/** `<span class="status ok">已就绪</span>` — pass a label to override. */
export function badge(status, label) {
  const meta = statusMeta(status);
  return `<span class="status ${meta.tone}">${esc(label || meta.label)}</span>`;
}

/** Cached `/api/config`: models, engine list and defaults. */
let configPromise = null;
export function loadConfig(force = false) {
  if (force || !configPromise) {
    configPromise = api('/api/config').catch(error => {
      configPromise = null;
      throw error;
    });
  }
  return configPromise;
}

export function engineInfo(config, name) {
  const key = name || 'native';
  return ((config && config.engines) || []).find(e => e.name === key)
    || { name: key, label: key, chunk_unit: 'char', minio_bucket: '', milvus_collection: '', graph: null };
}

/** Tiny event bus: feature modules never import each other. */
const handlers = new Map();
export const bus = {
  on(name, fn) {
    const set = handlers.get(name) || new Set();
    set.add(fn);
    handlers.set(name, set);
    return () => set.delete(fn);
  },
  emit(name, payload) {
    for (const fn of handlers.get(name) || []) {
      try { fn(payload); } catch (error) { console.error(error); }
    }
  },
};

/* --------------------------------------------------------------- feedback */
let toastRoot = null;
export function toast(message, type = 'info', ms = 3600) {
  if (!toastRoot) {
    toastRoot = document.createElement('div');
    toastRoot.className = 'toast-root';
    document.body.appendChild(toastRoot);
  }
  const item = document.createElement('div');
  item.className = `toast toast-${type}`;
  item.textContent = String(message);
  toastRoot.appendChild(item);
  setTimeout(() => {
    item.classList.add('toast-out');
    setTimeout(() => item.remove(), 250);
  }, ms);
}

/**
 * Generic modal. `actions` are `{label, kind, onClick}`; `onClick` may return
 * `false` to keep the dialog open. Returns `{close, root}`.
 */
export function modal({ title = '', body = '', actions = [], className = '', onClose } = {}) {
  const overlay = document.createElement('div');
  overlay.className = 'modal-overlay';
  overlay.innerHTML = `
    <div class="modal ${esc(className)}" role="dialog" aria-modal="true">
      <div class="modal-head">
        <h3>${esc(title)}</h3>
        <button class="icon-button modal-close" aria-label="关闭">✕</button>
      </div>
      <div class="modal-body"></div>
      <div class="modal-actions"></div>
    </div>`;
  const dialog = $('.modal', overlay);
  const bodyEl = $('.modal-body', overlay);
  if (typeof body === 'string') bodyEl.innerHTML = body;
  else if (body instanceof Node) bodyEl.appendChild(body);

  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    overlay.remove();
    document.removeEventListener('keydown', onKey);
    onClose?.();
  };
  const onKey = event => { if (event.key === 'Escape') close(); };
  document.addEventListener('keydown', onKey);
  overlay.addEventListener('click', event => { if (event.target === overlay) close(); });
  $('.modal-close', overlay).onclick = close;

  const actionsEl = $('.modal-actions', overlay);
  for (const action of actions) {
    const button = document.createElement('button');
    button.textContent = action.label;
    if (action.kind === 'primary') button.className = 'primary';
    if (action.kind === 'danger') button.className = 'danger';
    button.onclick = async () => {
      const keepOpen = action.onClick ? await action.onClick() : undefined;
      if (keepOpen !== false) close();
    };
    actionsEl.appendChild(button);
  }
  if (!actions.length) actionsEl.remove();
  document.body.appendChild(overlay);
  requestAnimationFrame(() => overlay.classList.add('show'));
  return { close, root: dialog, body: bodyEl };
}

/** Confirmation dialog; resolves true only when the user confirms. */
export function confirmDialog({ title = '确认操作', message = '', confirmText = '确认', danger = false } = {}) {
  return new Promise(resolve => {
    let settled = false;
    const done = value => { if (!settled) { settled = true; resolve(value); } };
    const { close } = modal({
      title,
      body: `<p class="confirm-text">${esc(message)}</p>`,
      actions: [
        { label: '取消', onClick: () => { done(false); } },
        { label: confirmText, kind: danger ? 'danger' : 'primary', onClick: () => { done(true); } },
      ],
      onClose: () => done(false),
    });
    // The buttons resolve through onClick; closing any other way resolves false.
    void close;
  });
}

/** Empty-state block used by the list/graph pages. */
export function emptyState(title, hint = '', action = '') {
  return `<div class="empty"><div class="empty-title">${esc(title)}</div>
    ${hint ? `<div class="muted">${esc(hint)}</div>` : ''}${action}</div>`;
}

/** Progress bar markup, `percent` clamped to 0..100. */
export function progress(percent, label = '') {
  const value = Math.max(0, Math.min(100, Number(percent) || 0));
  return `<div class="bar"><span style="width:${value}%"></span></div>
    ${label ? `<small class="muted">${esc(label)}</small>` : ''}`;
}

export function debounce(fn, ms = 250) {
  let timer = null;
  return (...args) => {
    clearTimeout(timer);
    timer = setTimeout(() => fn(...args), ms);
  };
}
