/* Chat / retrieval page: conversation column + settings rail.
 *
 * Modeled on LightRAG's RetrievalView, but dependency-free: the Markdown
 * renderer below is a deliberately small subset of CommonMark. It escapes the
 * whole answer first, so model output can never inject markup.
 *
 * Persistence: sessions and query settings live in localStorage; every access
 * is wrapped because storage can be unavailable (private mode, quota, policy).
 */
import { $, esc, loadConfig, engineInfo, toast, confirmDialog, fmt } from './core.js';

const SESSIONS_KEY = 'rag-workbench.chat.sessions';
const SETTINGS_KEY = 'rag-workbench.chat.settings';
const MAX_SESSIONS = 20;
const MAX_MESSAGES = 200;
const MAX_MESSAGE_CHARS = 30000;
const TURNS = [0, 2, 4, 6];
const MODES = [
  ['mix', 'Mix · 混合'],
  ['hybrid', 'Hybrid · 混合'],
  ['local', 'Local · 本地'],
  ['global', 'Global · 全局'],
  ['naive', 'Naive · 朴素'],
];
const MODE_KEYS = MODES.map(([key]) => key);
const MODE_LABELS = Object.fromEntries(MODES.map(([key, label]) => [key, label]));

/* ================================================================ Markdown */
/* Escaping happens once, in `markdown()`. The block pass works on already
 * escaped text, so every branch below can emit HTML without re-escaping. */

/** Single-asterisk / underscore emphasis only; safe to run on inner text. */
function emphasis(text) {
  return text
    .replace(/\*([^*\n]+)\*/g, '<em>$1</em>')
    .replace(/(^|[^A-Za-z0-9_])_([^_\n]+)_(?!\w)/g, '$1<em>$2</em>');
}

function inline(text) {
  // Protected fragments (code, links, bold) are replaced by placeholders so
  // later passes cannot see their markup or their underscores.
  const tokens = [];
  const hold = html => `\u0000${tokens.push(html) - 1}\u0000`;
  let s = text.replace(/`([^`\n]+)`/g, (_, code) => hold(`<code>${code}</code>`));
  s = s.replace(/\[([^\]\n]+)\]\(([^)\s]+)\)/g, (match, label, url) => {
    const raw = url.replace(/&amp;/g, '&');
    // Only explicit, harmless protocols; everything else stays literal text.
    if (!/^(https?:\/\/|mailto:|#|\/|\.{1,2}\/)/i.test(raw)) return match;
    return hold(`<a href="${url}" target="_blank" rel="noopener">${emphasis(label)}</a>`);
  });
  s = s.replace(/\*\*\*([^*\n]+)\*\*\*/g, (_, inner) => hold(`<strong><em>${emphasis(inner)}</em></strong>`));
  // Non-greedy inner text lets bold wrap emphasis: `**a *b* c**` pairs the
  // outer delimiters and `emphasis()` handles the inner asterisks.
  s = s.replace(/\*\*([^\n]+?)\*\*/g, (_, inner) => hold(`<strong>${emphasis(inner)}</strong>`));
  s = s.replace(/__([^\n]+?)__/g, (_, inner) => hold(`<strong>${emphasis(inner)}</strong>`));
  s = emphasis(s);
  // Placeholders may nest (bold containing a link); restore until none remain.
  for (let guard = 0; guard < 10 && s.includes('\u0000'); guard += 1) {
    s = s.replace(/\u0000(\d+)\u0000/g, (_, index) => tokens[Number(index)] ?? '');
  }
  return s;
}

function splitRow(line) {
  let s = line.trim();
  if (!s.includes('|')) return [];
  s = s.replace(/^\|/, '').replace(/\|$/, '');
  return s.split('|').map(cell => cell.trim());
}

function alignOf(cell) {
  const left = cell.startsWith(':');
  const right = cell.endsWith(':');
  return left && right ? 'center' : right ? 'right' : left ? 'left' : '';
}

/** Returns `{head, align}` when line `i` opens a table, otherwise null. */
function tableAt(lines, i) {
  const head = lines[i];
  const separator = lines[i + 1];
  if (!head || !separator || !head.includes('|') || !separator.includes('-')) return null;
  const separators = splitRow(separator);
  if (!separators.length || !separators.every(cell => /^:?-{3,}:?$/.test(cell))) return null;
  const cells = splitRow(head);
  if (!cells.length || cells.length !== separators.length) return null;
  return { head: cells, align: separators.map(alignOf) };
}

function listMatch(line) {
  return line.match(/^(\s*)(?:([-*+])|(\d+)[.)])\s+(.*)$/);
}

function renderList(lines, start, baseIndent) {
  const first = listMatch(lines[start]);
  const ordered = !first[2];
  const startNumber = ordered ? Number(first[3]) : 1;
  const tag = ordered ? 'ol' : 'ul';
  let html = ordered && startNumber !== 1 ? `<ol start="${startNumber}">` : `<${tag}>`;
  let open = false;
  let i = start;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      // A blank line continues the list only when the next content is still a
      // list item at this level (or deeper); otherwise the list ends.
      let next = i + 1;
      while (next < lines.length && !lines[next].trim()) next += 1;
      const match = next < lines.length ? listMatch(lines[next]) : null;
      if (!match || match[1].length < baseIndent) break;
      i = next;
      continue;
    }
    const match = listMatch(line);
    if (!match) {
      // An indented line that is not itself an item continues the open item.
      const indent = line.match(/^\s*/)[0].length;
      if (open && indent > baseIndent && line.trim()) {
        html += ` ${inline(line.trim())}`;
        i += 1;
        continue;
      }
      break;
    }
    const indent = match[1].length;
    // A bullet -> number (or back) switch starts a new list, never a new item.
    const orderedItem = !match[2];
    if (indent === baseIndent && orderedItem !== ordered) break;
    if (indent < baseIndent) break;
    if (indent > baseIndent) {
      const nested = renderList(lines, i, indent);
      if (open) html += nested.html;
      else html += `<li>${nested.html}</li>`;
      i = nested.next;
      continue;
    }
    if (open) html += '</li>';
    html += `<li>${inline(match[4].trim())}`;
    open = true;
    i += 1;
  }
  if (open) html += '</li>';
  return { html: `${html}</${tag}>`, next: i };
}

function isBlockStart(lines, i) {
  const line = lines[i];
  return /^\s*(`{3,}|~{3,})/.test(line)
    || /^\s*#{1,6}\s+/.test(line)
    || /^\s*(?:[-*+]|\d+[.)])\s+/.test(line)
    || /^\s*&gt;\s?/.test(line)
    || /^\s*([-*_])(?:\s*\1){2,}\s*$/.test(line)
    || Boolean(tableAt(lines, i));
}

function renderBlocks(text) {
  const lines = text.split('\n');
  const out = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) { i += 1; continue; }

    const fence = line.match(/^\s*(`{3,}|~{3,})\s*(.*)$/);
    if (fence) {
      const marker = fence[1][0];
      // The info string's first token is the language; anything after it
      // (```js title="x") is metadata we ignore.
      const language = (fence[2].trim().split(/\s+/)[0] || '').replace(/[^\w+#.-]/g, '');
      const close = new RegExp(`^\\s*${marker}{3,}\\s*$`);
      const body = [];
      i += 1;
      while (i < lines.length && !close.test(lines[i])) { body.push(lines[i]); i += 1; }
      i += 1;
      out.push(`<div class="code-block">${language ? `<span class="code-lang">${esc(language)}</span>` : ''}`
        + `<pre><code>${body.join('\n')}</code></pre></div>`);
      continue;
    }

    const heading = line.match(/^\s*(#{1,6})\s+(.+?)\s*$/);
    if (heading) {
      const level = heading[1].length;
      out.push(`<h${level}>${inline(heading[2])}</h${level}>`);
      i += 1;
      continue;
    }

    if (/^\s*([-*_])(?:\s*\1){2,}\s*$/.test(line)) { out.push('<hr>'); i += 1; continue; }

    if (/^\s*&gt;\s?/.test(line)) {
      const quote = [];
      while (i < lines.length && /^\s*&gt;\s?/.test(lines[i])) {
        quote.push(lines[i].replace(/^\s*&gt;\s?/, ''));
        i += 1;
      }
      out.push(`<blockquote>${renderBlocks(quote.join('\n'))}</blockquote>`);
      continue;
    }

    const table = tableAt(lines, i);
    if (table) {
      const rows = [];
      let j = i + 2;
      while (j < lines.length && lines[j].trim() && lines[j].includes('|')) {
        rows.push(splitRow(lines[j]));
        j += 1;
      }
      const cell = (cellTag, content, column) => {
        const align = table.align[column] ? ` class="align-${table.align[column]}"` : '';
        return `<${cellTag}${align}>${inline(content)}</${cellTag}>`;
      };
      const headCells = table.head.map((content, column) => cell('th', content, column)).join('');
      const bodyRows = rows.map(row => `<tr>${table.head.map((_, column) => cell('td', row[column] || '', column)).join('')}</tr>`);
      out.push(`<div class="tablewrap md-table"><table><thead><tr>${headCells}</tr></thead>`
        + `<tbody>${bodyRows.join('')}</tbody></table></div>`);
      i = j;
      continue;
    }

    if (listMatch(line)) {
      const list = renderList(lines, i, listMatch(line)[1].length);
      out.push(list.html);
      i = list.next;
      continue;
    }

    const paragraph = [];
    while (i < lines.length && lines[i].trim() && !isBlockStart(lines, i)) {
      paragraph.push(lines[i].trim());
      i += 1;
    }
    out.push(`<p>${inline(paragraph.join(' '))}</p>`);
  }
  return out.join('\n');
}

/** Render model output as HTML. Escapes first; never trusts the source. */
function markdown(value) {
  return renderBlocks(esc(String(value ?? '').replace(/\r\n?/g, '\n')));
}

/* ============================================================ persistence */
let storageWarned = false;

function warnStorage() {
  if (storageWarned) return;
  storageWarned = true;
  toast('浏览器存储不可用，对话不会在刷新后保留', 'info', 5000);
}

function readJSON(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}

function writeJSON(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
    return true;
  } catch {
    warnStorage();
    return false;
  }
}

function uid() {
  try {
    if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
  } catch { /* fall through */ }
  return `s_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

function recency(session) {
  const time = Date.parse(session.updatedAt || session.createdAt || '');
  return Number.isFinite(time) ? time : 0;
}

function trimMessages(session) {
  if (session.messages.length > MAX_MESSAGES) {
    session.messages = session.messages.slice(-MAX_MESSAGES);
  }
}

function sanitizeMessage(message) {
  if (!message || (message.role !== 'user' && message.role !== 'assistant')) return null;
  const out = { role: message.role, content: typeof message.content === 'string' ? message.content : '' };
  if (Array.isArray(message.sources)) out.sources = message.sources.filter(item => item && typeof item === 'object');
  if (Array.isArray(message.entities)) out.entities = message.entities.filter(item => item && typeof item === 'object');
  if (typeof message.error === 'string' && message.error) out.error = message.error;
  if (message.aborted) out.aborted = true;
  if (typeof message.model === 'string') out.model = message.model;
  if (typeof message.engine === 'string') out.engine = message.engine;
  if (typeof message.mode === 'string') out.mode = message.mode;
  if (Number.isFinite(Number(message.durationMs))) out.durationMs = Number(message.durationMs);
  return out;
}

function loadSessions() {
  const raw = readJSON(SESSIONS_KEY, []);
  if (!Array.isArray(raw)) return [];
  const sessions = raw
    .filter(item => item && typeof item === 'object' && typeof item.id === 'string')
    .map(item => ({
      id: item.id,
      title: typeof item.title === 'string' && item.title ? item.title : '新对话',
      createdAt: typeof item.createdAt === 'string' ? item.createdAt : new Date().toISOString(),
      updatedAt: typeof item.updatedAt === 'string' ? item.updatedAt : undefined,
      messages: Array.isArray(item.messages) ? item.messages.map(sanitizeMessage).filter(Boolean) : [],
    }));
  sessions.sort((a, b) => recency(b) - recency(a));
  return sessions.slice(0, MAX_SESSIONS);
}

function saveSessions() {
  state.sessions.sort((a, b) => recency(b) - recency(a));
  // Never drop the session the user is looking at: keep 20 others and append
  // the active one if the cap would have removed it.
  const active = state.sessions.find(session => session.id === state.activeId);
  const others = state.sessions.filter(session => session !== active).slice(0, Math.max(0, MAX_SESSIONS - (active ? 1 : 0)));
  state.sessions = active ? [active, ...others] : others.slice(0, MAX_SESSIONS);
  for (const session of state.sessions) trimMessages(session);
  // Pruning an old session must never leave the view pointing at nothing.
  if (!state.sessions.some(session => session.id === state.activeId) && state.sessions.length) {
    state.activeId = state.sessions[0].id;
  }
  writeJSON(SESSIONS_KEY, state.sessions);
}

function makeSession() {
  const now = new Date().toISOString();
  return { id: uid(), title: '新对话', createdAt: now, updatedAt: now, messages: [] };
}

/* ================================================================ helpers */
function clampNumber(value, min, max, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, number));
}

function clampInt(value, min, max, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, Math.round(number)));
}

function normalizeSettings(raw) {
  const source = raw && typeof raw === 'object' ? raw : {};
  return {
    engine: source.engine === 'lightrag' ? 'lightrag' : 'native',
    lightrag_mode: MODE_KEYS.includes(source.lightrag_mode) ? source.lightrag_mode : 'mix',
    use_rag: source.use_rag !== false,
    top_k: clampInt(source.top_k, 1, 30, 5),
    temperature: clampNumber(source.temperature, 0, 2, 0.2),
    max_tokens: source.max_tokens === '' || source.max_tokens === null || source.max_tokens === undefined
      ? '' : String(clampInt(source.max_tokens, 1, 1000000, 1024)),
    turns: TURNS.includes(Number(source.turns)) ? Number(source.turns) : 4,
  };
}

function availableEngines() {
  const engines = state.config && Array.isArray(state.config.engines) ? state.config.engines : [];
  return engines.length ? engines : [{ name: 'native', label: '原生检索' }, { name: 'lightrag', label: 'LightRAG' }];
}

function engineLabel(name) {
  const match = availableEngines().find(engine => engine.name === name);
  return (match && match.label) || engineInfo(state.config, name).label || name;
}

function titleFrom(text) {
  const clean = String(text).replace(/\s+/g, ' ').trim();
  const chars = [...clean];
  if (!chars.length) return '新对话';
  return chars.length > 30 ? `${chars.slice(0, 30).join('')}…` : clean;
}

function shortDate(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });
}

function sourceScore(value) {
  if (value === null || value === undefined || value === '') return '';
  const number = Number(value);
  return Number.isFinite(number) ? number.toFixed(3) : '';
}

/* ================================================================== state */
const state = {
  config: null,
  settings: normalizeSettings(null),
  sessions: [],
  activeId: null,
  inFlight: null, // {sessionId, controller, cancelled, startedAt}
};

let root = null;
let followScroll = true;
let initialized = false;

function activeSession() {
  return state.sessions.find(session => session.id === state.activeId) || null;
}

function touch(session) {
  session.updatedAt = new Date().toISOString();
}

/* ================================================================= markup */
function shell() {
  const modeOptions = MODES.map(([value, label]) => `<option value="${esc(value)}">${esc(label)}</option>`).join('');
  const turnOptions = TURNS.map(value => `<option value="${value}">${value === 0 ? '0（不携带历史）' : `${value} 轮`}</option>`).join('');
  return `
    <div class="chat-page">
      <div class="chat-main">
        <div class="chat-head">
          <div class="chat-title" id="chat-title">新对话</div>
          <button class="ghost chat-rail-toggle" id="rail-toggle">查询设置</button>
        </div>
        <div class="chat-messages" id="chat-messages"></div>
        <div class="chat-composer">
          <textarea id="chat-input" rows="3" placeholder="输入问题；Ctrl / ⌘ + Enter 发送，Enter 换行"></textarea>
          <div class="composer-actions">
            <span class="muted small hint" id="composer-hint">Ctrl / ⌘ + Enter 发送</span>
            <button class="ghost" id="clear-chat">清空当前对话</button>
            <button class="danger hidden" id="stop-chat">停止</button>
            <button class="primary" id="send-chat">发送</button>
          </div>
        </div>
      </div>
      <aside class="chat-rail" id="chat-rail">
        <div class="card rail-card">
          <div class="card-head">
            <h2>对话</h2>
            <button class="ghost" id="new-session">新对话</button>
          </div>
          <div class="session-list" id="session-list"></div>
        </div>
        <div class="card rail-card">
          <div class="card-head"><h2>检索设置</h2></div>
          <div class="rail-fields">
            <div><label for="set-engine">检索引擎</label><select id="set-engine"></select></div>
            <div id="mode-field"><label for="set-mode">LightRAG 模式</label><select id="set-mode">${modeOptions}</select></div>
            <div class="toggle-row" id="rag-field">
              <label for="set-rag">使用知识库检索 (RAG)</label>
              <input type="checkbox" id="set-rag">
            </div>
            <div class="formrow rail-row">
              <div><label for="set-topk">Top K</label><input id="set-topk" type="number" min="1" max="30" step="1"></div>
              <div><label for="set-temp">Temperature</label><input id="set-temp" type="number" min="0" max="2" step="0.1"></div>
            </div>
            <div><label for="set-maxtokens">Max Tokens（留空为模型默认）</label>
              <input id="set-maxtokens" type="number" min="1" step="1" placeholder="模型默认"></div>
            <div><label for="set-turns">上下文轮数</label><select id="set-turns">${turnOptions}</select></div>
            <div class="storage-line" id="storage-line"></div>
          </div>
        </div>
      </aside>
    </div>`;
}

function assistantMeta(message) {
  const bits = [];
  if (message.model) bits.push(esc(message.model));
  if (message.engine) {
    let label = engineLabel(message.engine);
    if (message.engine === 'lightrag' && message.mode) label += ` · ${MODE_LABELS[message.mode] || message.mode}`;
    bits.push(esc(label));
  }
  if (message.durationMs !== undefined && message.durationMs !== null) bits.push(esc(fmt.duration(message.durationMs)));
  return bits.join(' · ');
}

function renderSource(source) {
  const name = source.doc_name || source.title || '未命名文档';
  const score = sourceScore(source.score);
  const content = typeof source.content === 'string' ? source.content : '';
  const extra = [];
  if (source.chunk_index !== undefined && source.chunk_index !== null) extra.push(`片段 ${esc(source.chunk_index)}`);
  if (source.chunk_id) extra.push(esc(fmt.text(source.chunk_id, 24)));
  return `<div class="source-card">
    <div class="source-head">
      <b>${esc(name)}</b>
      <span class="source-badges">
        ${score ? `<span class="status muted">${esc(score)}</span>` : ''}
        ${extra.length ? `<span class="muted small">${extra.join(' · ')}</span>` : ''}
      </span>
    </div>
    ${content ? `<details><summary>内容</summary><div class="source-text">${esc(content)}</div></details>` : ''}
  </div>`;
}

function renderSources(message) {
  const sources = Array.isArray(message.sources) ? message.sources : [];
  if (!sources.length) return '';
  return `<details class="sources">
    <summary>来源 (${sources.length})</summary>
    <div class="source-list">${sources.map(renderSource).join('')}</div>
  </details>`;
}

function renderEntities(message) {
  const entities = Array.isArray(message.entities) ? message.entities : [];
  if (!entities.length) return '';
  const chips = entities.map(entity => {
    const type = entity.type || entity.entity_type || '';
    return `<div class="entity-chip">
      <div class="entity-name"><b>${esc(entity.name || entity.entity_name || '')}</b>
        ${type ? `<span class="status muted">${esc(type)}</span>` : ''}</div>
      ${entity.description ? `<span class="entity-desc">${esc(entity.description)}</span>` : ''}
      ${entity.file_path ? `<span class="muted small entity-file">${esc(entity.file_path)}</span>` : ''}
    </div>`;
  }).join('');
  return `<details class="sources entities">
    <summary>实体 (${entities.length})</summary>
    <div class="entity-list">${chips}</div>
  </details>`;
}

function renderMessage(message, index, canRetry) {
  if (message.role === 'user') {
    return `<div class="msg msg-user"><div class="bubble">${esc(message.content)}</div></div>`;
  }
  const meta = assistantMeta(message);
  const retry = canRetry ? `<button class="ghost small" data-retry="${index}">重试</button>` : '';
  const parts = ['<div class="msg msg-assistant">'];
  if (meta) parts.push(`<div class="msg-meta">${meta}</div>`);
  if (message.error) {
    parts.push(`<div class="msg-error"><span>${esc(message.error)}</span>${retry}</div>`);
  } else if (message.aborted) {
    parts.push(`<div class="msg-aborted"><span>已停止生成</span>${retry}</div>`);
  } else if (typeof message.content === 'string' && message.content.trim()) {
    parts.push(`<div class="md">${markdown(message.content)}</div>`);
  } else {
    parts.push('<div class="md"><span class="muted">（模型没有返回内容）</span></div>');
  }
  parts.push(renderSources(message));
  parts.push(renderEntities(message));
  parts.push('</div>');
  return parts.join('');
}

function renderMessages({ forceScroll = false } = {}) {
  const list = $('#chat-messages');
  if (!list) return;
  if (forceScroll) followScroll = true;
  const session = activeSession();
  const typing = Boolean(state.inFlight && session && state.inFlight.sessionId === session.id);
  const previousTop = list.scrollTop;
  let html;
  if (!session || (!session.messages.length && !typing)) {
    html = `<div class="chat-empty">
      <div class="empty-title">开始提问</div>
      <div class="muted">在右侧选择检索引擎与参数，然后在下方输入问题。</div>
    </div>`;
  } else {
    html = session.messages.map((message, index) => (
      renderMessage(message, index, index === session.messages.length - 1)
    )).join('');
    if (typing) {
      html += `<div class="msg msg-assistant"><div class="typing">
        <span class="dot"></span><span class="dot"></span><span class="dot"></span>
        <span class="typing-label">正在检索并生成…</span></div></div>`;
    }
  }
  list.innerHTML = html;
  if (followScroll) {
    // Smooth scrolling emits scroll events beyond the next frame; don't let
    // them detach follow before the animation reaches the bottom.
    list.dataset.pendingScroll = '1';
    requestAnimationFrame(() => { list.scrollTop = list.scrollHeight; });
    setTimeout(() => { delete list.dataset.pendingScroll; }, 450);
  } else {
    list.scrollTop = Math.min(previousTop, list.scrollHeight);
  }
}

function renderSessionList() {
  const list = $('#session-list');
  if (!list) return;
  const sessions = [...state.sessions].sort((a, b) => recency(b) - recency(a));
  if (!sessions.length) {
    list.innerHTML = '<div class="muted small">尚无历史对话</div>';
    return;
  }
  list.innerHTML = sessions.map(session => `
    <div class="session-item ${session.id === state.activeId ? 'active' : ''}" data-id="${esc(session.id)}">
      <div class="session-main">
        <div class="session-title">${esc(session.title || '新对话')}</div>
        <div class="muted small">${esc(shortDate(session.updatedAt || session.createdAt))}</div>
      </div>
      <button class="icon-button session-delete" data-del="${esc(session.id)}"
        title="删除对话" aria-label="删除对话">✕</button>
    </div>`).join('');
}

function updateHead() {
  const title = $('#chat-title');
  if (!title) return;
  const session = activeSession();
  title.textContent = (session && session.title) || '新对话';
}

function renderStorageLine() {
  const line = $('#storage-line');
  if (!line) return;
  const info = engineInfo(state.config, state.settings.engine);
  const graph = info.graph ? esc(info.graph) : '不使用';
  line.innerHTML = `
    <div class="muted small">当前引擎存储</div>
    <div class="storage-row"><span class="muted">MinIO</span><code>${esc(info.minio_bucket || '—')}</code></div>
    <div class="storage-row"><span class="muted">Milvus</span><code>${esc(info.milvus_collection || '—')}</code></div>
    <div class="storage-row"><span class="muted">图存储</span><span>${graph}</span></div>`;
}

function syncRail() {
  const modeField = $('#mode-field');
  if (modeField) modeField.classList.toggle('hidden', state.settings.engine !== 'lightrag');
  const ragField = $('#rag-field');
  if (ragField) ragField.classList.toggle('hidden', state.settings.engine !== 'native');
  renderStorageLine();
}

function syncComposer() {
  const busy = Boolean(state.inFlight);
  const send = $('#send-chat');
  if (send) send.disabled = busy;
  const stop = $('#stop-chat');
  if (stop) stop.classList.toggle('hidden', !busy);
  const hint = $('#composer-hint');
  if (hint) hint.textContent = busy ? '正在等待回答…' : 'Ctrl / ⌘ + Enter 发送';
}

function saveSettings() {
  writeJSON(SETTINGS_KEY, state.settings);
}

function populateRail() {
  const engineSelect = $('#set-engine');
  engineSelect.innerHTML = availableEngines()
    .map(engine => `<option value="${esc(engine.name)}">${esc(engine.label || engine.name)}</option>`).join('');
  engineSelect.value = state.settings.engine;
  $('#set-mode').value = state.settings.lightrag_mode;
  $('#set-rag').checked = state.settings.use_rag;
  $('#set-topk').value = state.settings.top_k;
  $('#set-temp').value = state.settings.temperature;
  $('#set-maxtokens').value = state.settings.max_tokens;
  $('#set-turns').value = String(state.settings.turns);
  syncRail();
}

/* ================================================================ request */
function buildHistory(session, uptoIndex) {
  const limit = TURNS.includes(Number(state.settings.turns)) ? Number(state.settings.turns) : 4;
  if (!limit) return [];
  const turns = [];
  let question = null;
  for (let i = 0; i < uptoIndex; i += 1) {
    const message = session.messages[i];
    if (!message) continue;
    if (message.role === 'user') {
      question = typeof message.content === 'string' ? message.content : '';
      continue;
    }
    if (message.role !== 'assistant') continue;
    const complete = question !== null
      && !message.error && !message.aborted
      && typeof message.content === 'string' && message.content.trim();
    if (complete) turns.push([question, message.content]);
    question = null;
  }
  return turns.slice(-limit).flatMap(([user, assistant]) => [
    { role: 'user', content: user },
    { role: 'assistant', content: assistant },
  ]);
}

function buildRequestBody(message, session, uptoIndex) {
  const engine = state.settings.engine;
  const topK = clampInt(state.settings.top_k, 1, 30, 5);
  const temperature = clampNumber(state.settings.temperature, 0, 2, 0.2);
  const maxTokens = state.settings.max_tokens === ''
    ? null : clampInt(state.settings.max_tokens, 1, 1000000, 1024);
  return {
    message,
    use_rag: engine === 'native' ? Boolean(state.settings.use_rag) : false,
    engine,
    lightrag_mode: engine === 'lightrag' ? state.settings.lightrag_mode : 'mix',
    top_k: topK,
    temperature,
    max_tokens: maxTokens,
    chat_model: (state.config && state.config.chat_model) || null,
    embedding_model: (state.config && state.config.embedding_model) || null,
    conversation_history: buildHistory(session, uptoIndex),
  };
}

async function postChat(body, signal) {
  let response;
  try {
    response = await fetch('/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal,
    });
  } catch (error) {
    if (error && error.name === 'AbortError') throw error;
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
  return data || {};
}

async function sendRequest(session, userIndex) {
  if (state.inFlight) return;
  const question = session.messages[userIndex];
  if (!question || question.role !== 'user' || !question.content) return;
  const engine = state.settings.engine;
  const body = buildRequestBody(question.content, session, userIndex);
  const controller = new AbortController();
  const flight = {
    sessionId: session.id, controller, cancelled: false, startedAt: Date.now(),
  };
  state.inFlight = flight;
  syncComposer();
  renderMessages();
  try {
    const data = await postChat(body, controller.signal);
    if (flight.cancelled) return;
    const answer = typeof data.answer === 'string' ? data.answer
      : data.answer === null || data.answer === undefined ? '' : String(data.answer);
    session.messages.push({
      role: 'assistant',
      content: answer,
      sources: Array.isArray(data.sources) ? data.sources : [],
      entities: Array.isArray(data.entities) ? data.entities : [],
      model: data.model || body.chat_model || '',
      engine: data.engine === 'lightrag' || engine === 'lightrag' ? 'lightrag' : 'native',
      mode: engine === 'lightrag' ? (data.mode || body.lightrag_mode) : '',
      durationMs: Date.now() - flight.startedAt,
    });
  } catch (error) {
    if (flight.cancelled) return;
    const aborted = Boolean(error && error.name === 'AbortError');
    session.messages.push({
      role: 'assistant',
      content: '',
      ...(aborted ? { aborted: true } : { error: (error && error.message) || '请求失败' }),
      model: body.chat_model || '',
      engine,
      mode: engine === 'lightrag' ? body.lightrag_mode : '',
      durationMs: Date.now() - flight.startedAt,
    });
  } finally {
    if (state.inFlight === flight) state.inFlight = null;
    if (!flight.cancelled) {
      trimMessages(session);
      touch(session);
      saveSessions();
      renderSessionList();
      updateHead();
      if (state.activeId === session.id) renderMessages();
    }
    syncComposer();
  }
}

/* ================================================================ actions */
function onSend() {
  if (state.inFlight) return;
  const input = $('#chat-input');
  const text = input.value.trim();
  if (!text) { input.focus(); return; }
  if (text.length > MAX_MESSAGE_CHARS) {
    toast(`消息过长（最多 ${MAX_MESSAGE_CHARS} 个字符）`, 'error');
    return;
  }
  if (!state.config) {
    // Without config the model fields would be null; the server falls back to
    // its defaults, but say so rather than sending a silently degraded request.
    toast('配置尚未加载，将使用服务端默认模型', 'info');
  }
  const session = activeSession();
  if (!session) return;
  const firstQuestion = !session.messages.some(message => message.role === 'user');
  const userMessage = { role: 'user', content: text };
  session.messages.push(userMessage);
  if (firstQuestion) session.title = titleFrom(text);
  // Capping happens right here, before the caller renders or sends, so the
  // index it computed stays valid. (saveSessions prunes too, but silently.)
  trimMessages(session);
  const userIndex = session.messages.indexOf(userMessage);
  if (userIndex < 0) return;
  touch(session);
  saveSessions();
  input.value = '';
  followScroll = true;
  renderSessionList();
  updateHead();
  renderMessages({ forceScroll: true });
  void sendRequest(session, userIndex);
}

function stopRequest() {
  if (state.inFlight && !state.inFlight.cancelled) state.inFlight.controller.abort();
}

function retryMessage(index) {
  if (state.inFlight) { toast('正在等待上一个回答，请先停止或稍候', 'info'); return; }
  const session = activeSession();
  if (!session) return;
  const message = session.messages[index];
  if (!message || message.role !== 'assistant' || (!message.error && !message.aborted)) return;
  const userIndex = index - 1;
  const question = session.messages[userIndex];
  if (!question || question.role !== 'user') return;
  session.messages.splice(index);
  touch(session);
  saveSessions();
  renderSessionList();
  renderMessages({ forceScroll: true });
  void sendRequest(session, userIndex);
}

function createSession(activate = true) {
  const session = makeSession();
  state.sessions.unshift(session);
  if (activate) state.activeId = session.id;
  saveSessions();
  renderSessionList();
  if (activate) {
    updateHead();
    renderMessages({ forceScroll: true });
  }
  return session;
}

function switchSession(id) {
  if (!state.sessions.some(session => session.id === id)) return;
  state.activeId = id;
  renderSessionList();
  updateHead();
  renderMessages({ forceScroll: true });
  if (window.matchMedia?.('(max-width: 900px)').matches) $('#chat-rail')?.classList.remove('open');
}

async function deleteSession(id) {
  const session = state.sessions.find(item => item.id === id);
  if (!session) return;
  const confirmed = await confirmDialog({
    title: '删除对话',
    message: `将删除「${session.title || '新对话'}」及其全部消息，且不可恢复。`,
    confirmText: '删除',
    danger: true,
  });
  if (!confirmed) return;
  const flight = state.inFlight;
  if (flight && flight.sessionId === id) {
    flight.cancelled = true;
    flight.controller.abort();
    state.inFlight = null;
    syncComposer();
  }
  state.sessions = state.sessions.filter(item => item.id !== id);
  let fresh = null;
  if (!state.sessions.length) {
    fresh = makeSession();
    state.sessions.push(fresh);
  }
  if (state.activeId === id || !state.sessions.some(item => item.id === state.activeId)) {
    state.activeId = fresh ? fresh.id : [...state.sessions].sort((a, b) => recency(b) - recency(a))[0].id;
  }
  saveSessions();
  renderSessionList();
  updateHead();
  renderMessages({ forceScroll: true });
  syncComposer();
}

async function clearCurrent() {
  const session = activeSession();
  if (!session) return;
  const confirmed = await confirmDialog({
    title: '清空当前对话',
    message: '将清空当前会话的全部消息，且不可恢复。',
    confirmText: '清空',
    danger: true,
  });
  if (!confirmed) return;
  const flight = state.inFlight;
  if (flight && flight.sessionId === session.id) {
    flight.cancelled = true;
    flight.controller.abort();
    state.inFlight = null;
  }
  session.messages = [];
  session.title = '新对话';
  touch(session);
  saveSessions();
  renderSessionList();
  updateHead();
  syncComposer();
  renderMessages({ forceScroll: true });
}

/* ================================================================= events */
function bindStatic() {
  $('#send-chat').onclick = onSend;
  $('#stop-chat').onclick = stopRequest;
  $('#clear-chat').onclick = () => { void clearCurrent(); };
  $('#new-session').onclick = () => createSession();
  $('#rail-toggle').onclick = () => {
    const rail = $('#chat-rail');
    const open = rail.classList.toggle('open');
    $('#rail-toggle').textContent = open ? '收起设置' : '查询设置';
  };

  $('#chat-input').addEventListener('keydown', event => {
    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && !event.isComposing) {
      event.preventDefault();
      onSend();
    }
  });

  const messages = $('#chat-messages');
  messages.addEventListener('scroll', () => {
    if (messages.dataset.pendingScroll === '1') return;
    followScroll = messages.scrollHeight - messages.scrollTop - messages.clientHeight < 80;
  });
  messages.addEventListener('click', event => {
    const retry = event.target.closest('[data-retry]');
    if (retry) {
      event.preventDefault();
      retryMessage(Number(retry.dataset.retry));
    }
  });

  $('#session-list').addEventListener('click', event => {
    const remove = event.target.closest('[data-del]');
    if (remove) {
      event.stopPropagation();
      void deleteSession(remove.dataset.del);
      return;
    }
    const item = event.target.closest('.session-item');
    if (item) switchSession(item.dataset.id);
  });

  $('#set-engine').onchange = event => {
    state.settings.engine = event.target.value;
    saveSettings();
    syncRail();
  };
  $('#set-mode').onchange = event => {
    state.settings.lightrag_mode = event.target.value;
    saveSettings();
  };
  $('#set-rag').onchange = event => {
    state.settings.use_rag = event.target.checked;
    saveSettings();
  };
  $('#set-topk').onchange = event => {
    state.settings.top_k = clampInt(event.target.value, 1, 30, 5);
    event.target.value = state.settings.top_k;
    saveSettings();
  };
  $('#set-temp').onchange = event => {
    state.settings.temperature = clampNumber(event.target.value, 0, 2, 0.2);
    event.target.value = state.settings.temperature;
    saveSettings();
  };
  $('#set-maxtokens').onchange = event => {
    const raw = event.target.value.trim();
    state.settings.max_tokens = raw ? String(clampInt(raw, 1, 1000000, 1024)) : '';
    event.target.value = state.settings.max_tokens;
    saveSettings();
  };
  $('#set-turns').onchange = event => {
    const turns = Number(event.target.value);
    state.settings.turns = TURNS.includes(turns) ? turns : 4;
    saveSettings();
  };
}

/* =================================================================== init */
async function init() {
  root = $('#chat-module');
  if (!root || initialized) return;
  initialized = true;
  root.innerHTML = shell();
  bindStatic();

  const rawSettings = readJSON(SETTINGS_KEY, null);
  state.settings = normalizeSettings(rawSettings);
  state.sessions = loadSessions();

  try {
    state.config = await loadConfig();
  } catch (error) {
    state.config = null;
    toast(`读取配置失败：${error.message}`, 'error');
  }

  const names = availableEngines().map(engine => engine.name);
  const savedEngine = rawSettings && typeof rawSettings === 'object' ? rawSettings.engine : null;
  if (savedEngine && names.includes(savedEngine)) {
    state.settings.engine = savedEngine;
  } else {
    // The catalog changed (or there is no saved setting): take the configured
    // default when it is offered, else the first engine the config lists.
    const fallback = state.config && state.config.default_engine;
    state.settings.engine = names.includes(fallback) ? fallback : (names[0] || 'native');
  }

  if (!state.sessions.length) state.sessions.push(makeSession());
  state.activeId = [...state.sessions].sort((a, b) => recency(b) - recency(a))[0].id;

  populateRail();
  saveSettings();
  renderSessionList();
  updateHead();
  renderMessages({ forceScroll: true });
  syncComposer();
}

window.Workbench.register('chat', { init });
