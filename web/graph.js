/* Knowledge-graph page: LightRAG entities on a canvas force-directed graph.
 *
 * The server returns a bounded subgraph (`/api/graph/subgraph` normalizes it to
 * `{nodes, edges, truncated}`); this module owns everything else: the entity
 * sidebar, the force simulation, the canvas renderer and the properties panel.
 * No dependencies: the layout is a small spring/repulsion system, and the
 * colors come from the `--graph-series-*` tokens in graph.css.
 */
import { $, esc, api, emptyState, debounce, bus } from './core.js';

const VIEW = 'graph';
const HOST_ID = 'graph-module';
const DEPTHS = [1, 2, 3, 4, 5];
const NODE_LIMITS = [100, 200, 500, 1000];
const EXACT_REPULSION_LIMIT = 400;
const LABEL_NODE_LIMIT = 300;
const MAX_DRAWN_LABELS = 200;
const ARROW_EDGE_LIMIT = 1500;
const MAX_LISTED_NEIGHBOURS = 80;
const SERIES_COUNT = 10;
const TAU = Math.PI * 2;

const FORCE = {
  repulsion: 1500,
  repulsionCutoff: 900,
  spring: 0.022,
  restLength: 80,
  gravity: 0.0015,
  damping: 0.84,
  maxSpeed: 14,
  alphaDecay: 0.985,
  minAlpha: 0.02,
};

const state = {
  initialized: false,
  host: null,
  els: {},
  ctx: null,
  dpr: 1,
  width: 0,
  height: 0,
  pendingFit: false,
  visible: false,
  started: false,
  loading: false,
  loaded: false,
  lifecycleBound: false,
  activeLabel: '*',
  depth: 2,
  maxNodes: 200,
  truncated: false,
  selectedId: null,
  hoverId: null,
  labelToken: 0,
  labels: { items: [], loading: false, error: '', query: '' },
  statusInfo: null,
  palette: [],
  tokens: {},
  graph: emptyGraph(),
  view: { scale: 1, panX: 0, panY: 0 },
  viewTouched: false,
  autoFit: false,
  sim: { running: false, alpha: 1, ticks: 0 },
  pointer: null,
  raf: 0,
  needsDraw: true,
  resizeObserver: null,
  themeObserver: null,
};

/* ------------------------------------------------------------------ utils */
const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

/** FNV-1a — stable across reloads, so a type keeps its color. */
function hashText(text) {
  const value = String(text ?? 'UNKNOWN');
  let hash = 0x811c9dc5;
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

function readTokens() {
  const styles = getComputedStyle(document.documentElement);
  const palette = [];
  for (let i = 1; i <= SERIES_COUNT; i += 1) {
    const color = styles.getPropertyValue(`--graph-series-${i}`).trim();
    if (color) palette.push(color);
  }
  state.palette = palette.length ? palette : ['#7286a0'];
  state.tokens = {
    accent: styles.getPropertyValue('--accent').trim() || '#2858d8',
    muted: styles.getPropertyValue('--text-muted').trim() || '#6b7a90',
    surface: styles.getPropertyValue('--bg-elevated').trim() || '#ffffff',
    halo: styles.getPropertyValue('--bg-elevated').trim() || '#ffffff',
    font: styles.getPropertyValue('--font').trim() || 'sans-serif',
  };
}

function colorForType(type) {
  const palette = state.palette.length ? state.palette : ['#7286a0'];
  return palette[hashText(type || 'UNKNOWN') % palette.length];
}

function screenToWorld(x, y) {
  return {
    x: (x - state.width / 2 - state.view.panX) / state.view.scale,
    y: (y - state.height / 2 - state.view.panY) / state.view.scale,
  };
}

function preview(value, max = 140) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function propertyText(value) {
  if (value === null || value === undefined || value === '') return '—';
  let text;
  if (typeof value === 'object') {
    try { text = JSON.stringify(value); } catch { text = String(value); }
  } else {
    text = String(value);
  }
  return text.length > 2000 ? `${text.slice(0, 2000)}…` : text;
}

/* ------------------------------------------------------------- graph model */
function emptyGraph() {
  return { nodes: [], edges: [], nodeById: new Map(), adjacency: new Map(), labelOrder: [] };
}

function buildGraph(data) {
  const nodeById = new Map();
  const nodes = [];
  for (const raw of Array.isArray(data.nodes) ? data.nodes : []) {
    if (!raw || raw.id === undefined || raw.id === null) continue;
    const id = String(raw.id);
    if (nodeById.has(id)) continue;
    const node = {
      id,
      label: String(raw.label ?? id),
      type: String(raw.type || 'UNKNOWN'),
      properties: raw.properties && typeof raw.properties === 'object' ? raw.properties : {},
      degree: 0,
      radius: 6,
      color: colorForType(raw.type),
      x: 0,
      y: 0,
      vx: 0,
      vy: 0,
      index: nodes.length,
      pinned: false,
    };
    nodeById.set(id, node);
    nodes.push(node);
  }

  const adjacency = new Map();
  for (const node of nodes) adjacency.set(node.id, new Set());
  const edges = [];
  for (const raw of Array.isArray(data.edges) ? data.edges : []) {
    if (!raw) continue;
    const source = nodeById.get(String(raw.source));
    const target = nodeById.get(String(raw.target));
    // A self-loop carries no direction and draws as a dot — skip it.
    if (!source || !target || source === target) continue;
    const edge = {
      id: String(raw.id ?? `edge-${edges.length}`),
      source,
      target,
      description: String(raw.description || ''),
      keywords: String(raw.keywords || ''),
      weight: Number(raw.weight) || 1,
      restLength: FORCE.restLength,
    };
    edges.push(edge);
    source.degree += 1;
    target.degree += 1;
    adjacency.get(source.id).add(target.id);
    adjacency.get(target.id).add(source.id);
  }

  for (const node of nodes) {
    node.radius = Math.min(18, 6 + Math.sqrt(node.degree) * 2.4);
  }
  for (const edge of edges) {
    edge.restLength = FORCE.restLength + edge.source.radius + edge.target.radius;
  }
  const labelOrder = nodes.slice().sort(
    (a, b) => b.degree - a.degree || a.label.localeCompare(b.label),
  );
  return { nodes, edges, nodeById, adjacency, labelOrder };
}

function seedPositions(nodes, jitter) {
  nodes.forEach((node, index) => {
    const wobble = jitter ? (hashText(node.id) % 997) / 997 : 0;
    const angle = index * 2.399963229728653 + wobble * TAU;
    const radius = 26 * Math.sqrt(index + 0.6) + (jitter ? (hashText(`${node.id}:r`) % 460) / 22 : 0);
    node.x = Math.cos(angle) * radius;
    node.y = Math.sin(angle) * radius;
    node.vx = 0;
    node.vy = 0;
    node.pinned = false;
  });
}

function updateNodeVisuals() {
  for (const node of state.graph.nodes) node.color = colorForType(node.type);
}

/* -------------------------------------------------------------- simulation */
function repulsionPair(a, b, alpha) {
  let dx = b.x - a.x;
  let dy = b.y - a.y;
  let dist2 = dx * dx + dy * dy;
  if (dist2 < 0.01) {
    dx = ((a.index + 1) % 7) - 3 + 0.5;
    dy = ((b.index + 1) % 5) - 2 + 0.5;
    dist2 = dx * dx + dy * dy;
  }
  if (dist2 > FORCE.repulsionCutoff * FORCE.repulsionCutoff) return;
  const dist = Math.sqrt(dist2);
  const force = (FORCE.repulsion * alpha) / dist2;
  const ux = dx / dist;
  const uy = dy / dist;
  a.vx -= ux * force;
  a.vy -= uy * force;
  b.vx += ux * force;
  b.vy += uy * force;
}

function repulseExact(nodes, alpha) {
  for (let i = 0; i < nodes.length; i += 1) {
    for (let j = i + 1; j < nodes.length; j += 1) {
      repulsionPair(nodes[i], nodes[j], alpha);
    }
  }
}

/** Grid approximation: only neighbours in the 3x3 cell block repel. */
function repulseByGrid(nodes, alpha) {
  if (!nodes.length) return;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const node of nodes) {
    if (node.x < minX) minX = node.x;
    if (node.x > maxX) maxX = node.x;
    if (node.y < minY) minY = node.y;
    if (node.y > maxY) maxY = node.y;
  }
  const area = Math.max(1, (maxX - minX + 1) * (maxY - minY + 1));
  const cellSize = Math.max(28, Math.sqrt(area / nodes.length) * 1.5);
  const cells = new Map();
  const keyOf = (gx, gy) => `${gx}:${gy}`;
  const cellOf = node => keyOf(
    Math.floor((node.x - minX) / cellSize),
    Math.floor((node.y - minY) / cellSize),
  );
  for (const node of nodes) {
    const key = cellOf(node);
    const bucket = cells.get(key);
    if (bucket) bucket.push(node);
    else cells.set(key, [node]);
  }
  for (const node of nodes) {
    const gx = Math.floor((node.x - minX) / cellSize);
    const gy = Math.floor((node.y - minY) / cellSize);
    let compared = 0;
    for (let ox = -1; ox <= 1 && compared < 80; ox += 1) {
      for (let oy = -1; oy <= 1 && compared < 80; oy += 1) {
        const bucket = cells.get(keyOf(gx + ox, gy + oy));
        if (!bucket) continue;
        for (const other of bucket) {
          if (other.index <= node.index) continue;
          repulsionPair(node, other, alpha);
          compared += 1;
          if (compared >= 80) break;
        }
      }
    }
  }
}

function simulateTick() {
  const { nodes, edges } = state.graph;
  const count = nodes.length;
  if (!count) {
    state.sim.running = false;
    return;
  }
  const alpha = state.sim.alpha;

  if (count <= EXACT_REPULSION_LIMIT) repulseExact(nodes, alpha);
  else repulseByGrid(nodes, alpha);

  for (const edge of edges) {
    let dx = edge.target.x - edge.source.x;
    let dy = edge.target.y - edge.source.y;
    let dist = Math.hypot(dx, dy);
    if (dist < 0.001) {
      dx = (edge.source.index % 3) - 1 + 0.5;
      dy = (edge.target.index % 3) - 1 + 0.5;
      dist = Math.hypot(dx, dy) || 0.001;
    }
    const force = ((dist - edge.restLength) / dist) * FORCE.spring * alpha;
    edge.source.vx += dx * force;
    edge.source.vy += dy * force;
    edge.target.vx -= dx * force;
    edge.target.vy -= dy * force;
  }

  let energy = 0;
  for (const node of nodes) {
    if (node.pinned) {
      node.vx = 0;
      node.vy = 0;
      continue;
    }
    node.vx += -node.x * FORCE.gravity * alpha;
    node.vy += -node.y * FORCE.gravity * alpha;
    node.vx *= FORCE.damping;
    node.vy *= FORCE.damping;
    const speed = Math.hypot(node.vx, node.vy);
    if (speed > FORCE.maxSpeed) {
      const scale = FORCE.maxSpeed / speed;
      node.vx *= scale;
      node.vy *= scale;
    }
    node.x += node.vx;
    node.y += node.vy;
    energy += node.vx * node.vx + node.vy * node.vy;
  }

  state.sim.ticks += 1;
  state.sim.alpha = Math.max(FORCE.minAlpha, alpha * FORCE.alphaDecay);
  const maxTicks = count > 800 ? 380 : count > 400 ? 480 : 700;
  const settled = state.sim.ticks > 70 && energy / count < 0.0015;
  if (settled || state.sim.ticks >= maxTicks || state.sim.alpha <= FORCE.minAlpha + 1e-9) {
    state.sim.running = false;
  }
}

/* ----------------------------------------------------------------- drawing */
function drawEdgeGroup(ctx, edges, include, color, alpha, scale, withArrows) {
  ctx.globalAlpha = alpha;
  ctx.strokeStyle = color;
  ctx.fillStyle = color;
  ctx.lineWidth = 1 / scale;
  ctx.beginPath();
  for (const edge of edges) {
    if (!include(edge)) continue;
    ctx.moveTo(edge.source.x, edge.source.y);
    ctx.lineTo(edge.target.x, edge.target.y);
  }
  ctx.stroke();

  if (withArrows) {
    ctx.beginPath();
    for (const edge of edges) {
      if (!include(edge)) continue;
      const dx = edge.target.x - edge.source.x;
      const dy = edge.target.y - edge.source.y;
      const dist = Math.hypot(dx, dy);
      if (dist < 1e-3) continue;
      const ux = dx / dist;
      const uy = dy / dist;
      const tipX = edge.target.x - ux * (edge.target.radius + 1.5 / scale);
      const tipY = edge.target.y - uy * (edge.target.radius + 1.5 / scale);
      const baseX = tipX - ux * (7 / scale);
      const baseY = tipY - uy * (7 / scale);
      const half = 3 / scale;
      ctx.moveTo(tipX, tipY);
      ctx.lineTo(baseX - uy * half, baseY + ux * half);
      ctx.lineTo(baseX + uy * half, baseY - ux * half);
      ctx.closePath();
    }
    ctx.fill();
  }
  ctx.globalAlpha = 1;
}

function drawNodes(ctx, nodes, active, hoverId, tokens, scale) {
  const ringWidth = 1.6 / scale;
  const ringGap = 2.6 / scale;
  const paint = (node, dim) => {
    ctx.globalAlpha = dim ? 0.16 : 1;
    ctx.beginPath();
    ctx.arc(node.x, node.y, node.radius, 0, TAU);
    ctx.fillStyle = node.color;
    ctx.fill();
    ctx.lineWidth = ringWidth;
    ctx.strokeStyle = tokens.surface;
    ctx.stroke();
    if (!dim && node.id === state.selectedId) {
      ctx.beginPath();
      ctx.arc(node.x, node.y, node.radius + ringGap, 0, TAU);
      ctx.lineWidth = 2.2 / scale;
      ctx.strokeStyle = tokens.accent;
      ctx.stroke();
    }
  };

  if (hoverId) {
    for (const node of nodes) if (!active.has(node.id)) paint(node, true);
    for (const node of nodes) if (active.has(node.id)) paint(node, false);
  } else {
    for (const node of nodes) paint(node, false);
  }
  ctx.globalAlpha = 1;
}

function drawLabels(ctx, nodes, active, hoverId, tokens, scale) {
  if (scale < 0.3) return;
  const big = nodes.length > LABEL_NODE_LIMIT;
  const offsetX = state.width / 2 + state.view.panX;
  const offsetY = state.height / 2 + state.view.panY;
  const focusIds = new Set(active);
  if (state.selectedId) focusIds.add(state.selectedId);

  ctx.font = `${11 / scale}px ${tokens.font}`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'top';
  ctx.lineJoin = 'round';
  ctx.lineWidth = 3 / scale;
  ctx.strokeStyle = tokens.halo;
  ctx.fillStyle = tokens.muted;

  const drawn = new Set();
  const attempt = node => {
    if (!node || drawn.has(node.id)) return;
    if (hoverId && !focusIds.has(node.id)) return;
    const sx = node.x * scale + offsetX;
    const sy = node.y * scale + offsetY;
    if (sx < 8 || sx > state.width - 8 || sy < 8 || sy > state.height - 12) return;
    const text = node.label.length > 26 ? `${node.label.slice(0, 25)}…` : node.label;
    const y = node.y + node.radius + 4 / scale;
    ctx.strokeText(text, node.x, y);
    ctx.fillStyle = node.id === state.selectedId ? tokens.accent : tokens.muted;
    ctx.fillText(text, node.x, y);
    drawn.add(node.id);
  };

  if (!big) {
    for (const node of state.graph.labelOrder) {
      if (drawn.size >= MAX_DRAWN_LABELS) break;
      attempt(node);
    }
  }
  // The focused entity and its neighbours stay labelled on dense graphs too.
  for (const id of focusIds) attempt(state.graph.nodeById.get(id));
  ctx.globalAlpha = 1;
}

function drawGraph() {
  const ctx = state.ctx;
  if (!ctx || !state.width || !state.height) return;
  ctx.setTransform(state.dpr, 0, 0, state.dpr, 0, 0);
  ctx.clearRect(0, 0, state.width, state.height);

  const { nodes, edges, nodeById, adjacency } = state.graph;
  if (!nodes.length) return;

  const scale = state.view.scale;
  const tokens = state.tokens;
  const hoverId = state.hoverId && nodeById.has(state.hoverId) ? state.hoverId : null;
  const active = new Set();
  if (hoverId) {
    active.add(hoverId);
    for (const id of adjacency.get(hoverId) || []) active.add(id);
  }

  ctx.save();
  ctx.translate(state.width / 2 + state.view.panX, state.height / 2 + state.view.panY);
  ctx.scale(scale, scale);
  ctx.lineCap = 'round';

  const withArrows = edges.length <= ARROW_EDGE_LIMIT && scale >= 0.3;
  if (hoverId) {
    drawEdgeGroup(ctx, edges,
      edge => edge.source.id !== hoverId && edge.target.id !== hoverId,
      tokens.muted, 0.1, scale, false);
    drawEdgeGroup(ctx, edges,
      edge => edge.source.id === hoverId || edge.target.id === hoverId,
      tokens.accent, 0.9, scale, withArrows);
  } else {
    drawEdgeGroup(ctx, edges, () => true, tokens.muted, 0.34, scale, withArrows);
  }

  drawNodes(ctx, nodes, active, hoverId, tokens, scale);
  drawLabels(ctx, nodes, active, hoverId, tokens, scale);
  ctx.restore();
}

/* ---------------------------------------------------------------- viewport */
function fitToView() {
  const nodes = state.graph.nodes;
  if (!nodes.length || !state.width || !state.height) {
    state.pendingFit = !state.width;
    return;
  }
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const node of nodes) {
    minX = Math.min(minX, node.x - node.radius);
    maxX = Math.max(maxX, node.x + node.radius);
    minY = Math.min(minY, node.y - node.radius);
    maxY = Math.max(maxY, node.y + node.radius);
  }
  const pad = 56;
  const bottomPad = 26; // room for the labels drawn under the lowest row
  const boxWidth = Math.max(1, maxX - minX);
  const boxHeight = Math.max(1, maxY - minY);
  const scale = clamp(
    Math.min((state.width - pad * 2) / boxWidth,
      (state.height - pad - bottomPad) / boxHeight),
    0.12, 2.4,
  );
  state.view.scale = scale;
  state.view.panX = -((minX + maxX) / 2) * scale;
  state.view.panY = -((minY + maxY) / 2) * scale + bottomPad / 2;
  state.viewTouched = false;
  state.needsDraw = true;
  kick();
}

function resizeCanvas() {
  const wrap = state.els.canvasWrap;
  const canvas = state.els.canvas;
  if (!wrap || !canvas) return;
  const rect = wrap.getBoundingClientRect();
  const width = Math.round(rect.width);
  const height = Math.round(rect.height);
  if (width <= 0 || height <= 0) return;
  const dpr = Math.min(3, window.devicePixelRatio || 1);
  if (state.ctx && width === state.width && height === state.height && dpr === state.dpr) return;
  const hadSize = state.width > 0;
  state.width = width;
  state.height = height;
  state.dpr = dpr;
  canvas.width = Math.round(width * dpr);
  canvas.height = Math.round(height * dpr);
  state.ctx = canvas.getContext('2d');
  state.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  if (state.pendingFit || !hadSize) {
    state.pendingFit = false;
    fitToView();
  }
  state.needsDraw = true;
  kick();
}

function relayout() {
  if (state.loading || !state.graph.nodes.length) return;
  seedPositions(state.graph.nodes, true);
  state.sim.alpha = 1;
  state.sim.ticks = 0;
  state.sim.running = true;
  fitToView();
  state.autoFit = true;
  kick();
}

/* -------------------------------------------------------------- animation */
function canUseDom() {
  return !!state.host && state.host.isConnected
    && document.getElementById(HOST_ID) === state.host;
}

function isGraphActive() {
  const section = document.getElementById(VIEW);
  return !!section && section.classList.contains('active');
}

function stopLoop() {
  if (state.raf) {
    cancelAnimationFrame(state.raf);
    state.raf = 0;
  }
}

function kick() {
  if (!state.visible || !canUseDom() || document.hidden || !isGraphActive()) return;
  state.needsDraw = true;
  if (!state.raf) state.raf = requestAnimationFrame(frame);
}

function frame() {
  state.raf = 0;
  if (!state.visible || !canUseDom() || document.hidden || !isGraphActive()) return;
  if (state.sim.running) {
    simulateTick();
    state.needsDraw = true;
    // The layout keeps growing as it relaxes, so re-frame while the user has
    // not touched the viewport instead of fitting only the seeding positions.
    if (state.autoFit && !state.viewTouched && state.sim.ticks % 12 === 0) fitToView();
    if (!state.sim.running && state.autoFit && !state.viewTouched) {
      state.autoFit = false;
      fitToView();
    }
  }
  if (state.needsDraw) {
    drawGraph();
    state.needsDraw = false;
  }
  if (state.sim.running && !state.raf) state.raf = requestAnimationFrame(frame);
}

function reheat(alpha = 0.4) {
  if (!state.graph.nodes.length) return;
  state.sim.alpha = Math.max(state.sim.alpha, alpha);
  state.sim.ticks = 0;
  state.sim.running = true;
  kick();
}

/* ------------------------------------------------------------- interaction */
function canvasPoint(event) {
  const rect = state.els.canvas.getBoundingClientRect();
  return { x: event.clientX - rect.left, y: event.clientY - rect.top };
}

function overlayVisible() {
  return !!state.els.overlay && !state.els.overlay.classList.contains('hidden');
}

function hitTest(x, y) {
  if (x < 0 || y < 0 || x > state.width || y > state.height) return null;
  const world = screenToWorld(x, y);
  const slop = 4 / state.view.scale;
  const nodes = state.graph.nodes;
  for (let i = nodes.length - 1; i >= 0; i -= 1) {
    const node = nodes[i];
    const dx = node.x - world.x;
    const dy = node.y - world.y;
    const reach = node.radius + slop;
    if (dx * dx + dy * dy <= reach * reach) return node;
  }
  return null;
}

function setHover(node) {
  const id = node ? node.id : null;
  if (state.hoverId !== id) {
    state.hoverId = id;
    state.needsDraw = true;
    kick();
  }
  if (state.els.canvas) state.els.canvas.style.cursor = node ? 'pointer' : 'grab';
}

function resetPointer() {
  if (state.pointer && state.pointer.node) state.pointer.node.pinned = false;
  state.pointer = null;
  if (state.els.canvas) state.els.canvas.style.cursor = 'grab';
}

function onPointerDown(event) {
  if (event.button !== 0 || state.loading || overlayVisible()) return;
  if (!canUseDom() || !state.graph.nodes.length) return;
  const point = canvasPoint(event);
  const node = hitTest(point.x, point.y);
  state.pointer = {
    id: event.pointerId,
    mode: node ? 'node' : 'pan',
    node,
    lastX: point.x,
    lastY: point.y,
    startX: point.x,
    startY: point.y,
    moved: false,
    offsetX: 0,
    offsetY: 0,
  };
  if (node) {
    const world = screenToWorld(point.x, point.y);
    state.pointer.offsetX = node.x - world.x;
    state.pointer.offsetY = node.y - world.y;
    node.pinned = true;
    reheat(0.35);
  }
  state.els.canvas.style.cursor = 'grabbing';
  event.preventDefault();
}

function onPointerMove(event) {
  const pointer = state.pointer;
  if (!pointer) {
    if (!state.visible || state.loading || overlayVisible() || !state.graph.nodes.length) return;
    if (!canUseDom() || !isGraphActive()) return;
    const point = canvasPoint(event);
    setHover(hitTest(point.x, point.y));
    return;
  }
  if (event.pointerId !== pointer.id) return;
  const point = canvasPoint(event);
  const dx = point.x - pointer.lastX;
  const dy = point.y - pointer.lastY;
  pointer.lastX = point.x;
  pointer.lastY = point.y;
  if (Math.hypot(point.x - pointer.startX, point.y - pointer.startY) > 3) pointer.moved = true;

  if (pointer.mode === 'pan') {
    if (pointer.moved) state.viewTouched = true;
    state.view.panX += dx;
    state.view.panY += dy;
    state.needsDraw = true;
    kick();
  } else if (pointer.node) {
    const world = screenToWorld(point.x, point.y);
    pointer.node.x = world.x + pointer.offsetX;
    pointer.node.y = world.y + pointer.offsetY;
    pointer.node.vx = 0;
    pointer.node.vy = 0;
    state.needsDraw = true;
    kick();
  }
}

function onPointerUp(event) {
  const pointer = state.pointer;
  if (!pointer || event.pointerId !== pointer.id) return;
  state.pointer = null;
  if (pointer.mode === 'node' && pointer.node) {
    pointer.node.pinned = false;
    if (!pointer.moved) selectNode(pointer.node.id);
    else reheat(0.35);
  }
  if (state.els.canvas) state.els.canvas.style.cursor = 'grab';
}

function onWheel(event) {
  if (state.loading || overlayVisible() || !state.graph.nodes.length) return;
  if (!canUseDom() || !isGraphActive()) return;
  event.preventDefault();
  const point = canvasPoint(event);
  const factor = Math.exp(-event.deltaY * 0.0015);
  const next = clamp(state.view.scale * factor, 0.12, 5);
  if (next === state.view.scale) return;
  const world = screenToWorld(point.x, point.y);
  state.view.scale = next;
  state.viewTouched = true;
  state.view.panX = point.x - state.width / 2 - world.x * next;
  state.view.panY = point.y - state.height / 2 - world.y * next;
  state.needsDraw = true;
  kick();
}

/* ---------------------------------------------------------------------- UI */
function shell() {
  return `
    <div class="graph-page">
      <aside class="graph-sidebar" aria-label="实体列表">
        <div class="graph-sidebar-head">
          <div class="graph-sidebar-title">
            <h2>知识图谱</h2>
            <button type="button" class="ghost graph-load-all" id="graph-load-all" title="加载整张图谱">全图</button>
          </div>
          <input id="graph-search" type="search" placeholder="搜索实体名称…" autocomplete="off" />
          <div class="muted small" id="graph-list-hint">连接度最高的实体</div>
        </div>
        <div class="entity-list" id="graph-entity-list" role="list"></div>
        <div class="graph-source-note" id="graph-source-note">图谱来自 LightRAG 引擎</div>
      </aside>

      <div class="graph-main">
        <div class="graph-toolbar">
          <div class="graph-control">
            <label for="graph-depth">深度</label>
            <select id="graph-depth">
              ${DEPTHS.map(depth => `<option value="${depth}"${depth === 2 ? ' selected' : ''}>${depth}</option>`).join('')}
            </select>
          </div>
          <div class="graph-control">
            <label for="graph-max-nodes">节点上限</label>
            <select id="graph-max-nodes">
              ${NODE_LIMITS.map(limit => `<option value="${limit}"${limit === 200 ? ' selected' : ''}>${limit}</option>`).join('')}
            </select>
          </div>
          <button type="button" class="ghost" id="graph-relayout" disabled>重新布局</button>
          <button type="button" class="ghost" id="graph-fit" disabled>适应画布</button>
          <div class="graph-legend" id="graph-legend" aria-label="实体类型图例"></div>
        </div>

        <div class="graph-canvas-wrap" id="graph-canvas-wrap">
          <canvas id="graph-canvas" aria-label="知识图谱画布"></canvas>
          <div class="graph-hint small">滚轮缩放 · 拖拽空白处平移 · 拖动节点调整位置</div>
          <div class="graph-loading hidden" id="graph-loading" role="status">
            <span class="graph-spinner" aria-hidden="true"></span>
            <span>正在加载图谱…</span>
          </div>
          <div class="graph-overlay hidden" id="graph-overlay"></div>
        </div>
      </div>

      <aside class="graph-panel" aria-label="实体详情">
        <div class="graph-panel-head">
          <div class="muted small" id="graph-count">尚未加载图谱</div>
          <div class="status warn hidden" id="graph-truncated"></div>
        </div>
        <div class="graph-panel-body" id="graph-panel-body"></div>
      </aside>
    </div>`;
}

function cacheElements() {
  const host = state.host;
  state.els = {
    search: $('#graph-search', host),
    listHint: $('#graph-list-hint', host),
    entityList: $('#graph-entity-list', host),
    sourceNote: $('#graph-source-note', host),
    loadAll: $('#graph-load-all', host),
    depth: $('#graph-depth', host),
    maxNodes: $('#graph-max-nodes', host),
    relayout: $('#graph-relayout', host),
    fit: $('#graph-fit', host),
    legend: $('#graph-legend', host),
    canvasWrap: $('#graph-canvas-wrap', host),
    canvas: $('#graph-canvas', host),
    hint: $('.graph-hint', host),
    loading: $('#graph-loading', host),
    overlay: $('#graph-overlay', host),
    count: $('#graph-count', host),
    truncated: $('#graph-truncated', host),
    panelBody: $('#graph-panel-body', host),
  };
}

function renderEntityList() {
  const el = state.els.entityList;
  if (!el) return;
  state.els.listHint.textContent = state.labels.query ? '搜索结果' : '连接度最高的实体';
  state.els.loadAll.classList.toggle('active', state.activeLabel === '*');

  if (state.labels.loading) {
    el.innerHTML = '<div class="entity-note">正在加载实体…</div>';
    return;
  }
  if (state.labels.error) {
    el.innerHTML = `<div class="entity-note error">实体列表加载失败：${esc(state.labels.error)}
      <button type="button" class="ghost graph-retry-labels" data-label-action="retry-labels">重试</button></div>`;
    return;
  }
  if (!state.labels.items.length) {
    el.innerHTML = `<div class="entity-note">${
      state.labels.query ? '没有匹配的实体' : '暂无实体，可能还没有用 LightRAG 引擎入库文档。'
    }</div>`;
    return;
  }
  el.innerHTML = state.labels.items.map(label => {
    const active = label === state.activeLabel;
    return `<button type="button" class="entity-item${active ? ' active' : ''}" role="listitem"
      data-label="${esc(label)}" title="${esc(label)}">${esc(label)}</button>`;
  }).join('');
}

function renderLegend() {
  const el = state.els.legend;
  if (!el) return;
  const counts = new Map();
  for (const node of state.graph.nodes) {
    counts.set(node.type, (counts.get(node.type) || 0) + 1);
  }
  if (!counts.size) {
    el.innerHTML = '';
    el.classList.add('hidden');
    return;
  }
  const entries = [...counts.entries()].sort(
    (a, b) => b[1] - a[1] || a[0].localeCompare(b[0]),
  );
  const shown = entries.slice(0, SERIES_COUNT);
  el.innerHTML = shown.map(([type, count]) => `
    <span class="graph-legend-item" title="${esc(type)} · ${count} 个实体">
      <span class="graph-dot" style="background:${esc(colorForType(type))}"></span>${esc(type)}
    </span>`).join('')
    + (entries.length > SERIES_COUNT
      ? `<span class="graph-legend-more">+${entries.length - SERIES_COUNT} 类</span>` : '');
  el.classList.remove('hidden');
}

function renderCount() {
  const el = state.els.count;
  if (!el) return;
  const { nodes, edges } = state.graph;
  el.textContent = state.loaded
    ? `${nodes.length} 个实体 · ${edges.length} 条关系`
    : '尚未加载图谱';
  const truncated = state.els.truncated;
  if (truncated) {
    truncated.classList.toggle('hidden', !state.truncated);
    if (state.truncated) truncated.textContent = `结果已截断，仅显示 ${nodes.length} 个节点`;
  }
}

function renderPanel() {
  const body = state.els.panelBody;
  if (!body) return;
  const node = state.selectedId ? state.graph.nodeById.get(state.selectedId) : null;
  if (!node) {
    body.innerHTML = `<div class="graph-panel-placeholder">${
      state.graph.nodes.length
        ? '点击画布中的节点，查看实体属性和关系。'
        : '加载图谱后，点击节点查看实体属性和关系。'
    }</div>`;
    return;
  }

  const properties = Object.entries(node.properties || {})
    .sort(([a], [b]) => a.localeCompare(b));
  const propertyRows = properties.length
    ? `<div class="property-list">${properties.map(([key, value]) => `
        <div class="property-row">
          <span class="property-key">${esc(key)}</span>
          <span class="property-value">${esc(propertyText(value))}</span>
        </div>`).join('')}</div>`
    : '<div class="muted small">该实体没有属性。</div>';

  const incident = state.graph.edges
    .filter(edge => edge.source.id === node.id || edge.target.id === node.id)
    .sort((a, b) => b.weight - a.weight);
  const shown = incident.slice(0, MAX_LISTED_NEIGHBOURS);
  const neighbourRows = shown.map(edge => {
    const outgoing = edge.source.id === node.id;
    const other = outgoing ? edge.target : edge.source;
    const bits = [];
    if (edge.description) bits.push(edge.description);
    if (edge.keywords) bits.push(`关键词：${edge.keywords}`);
    const meta = preview(bits.join(' · '), 150);
    return `<button type="button" class="neighbour-item" data-node-id="${esc(other.id)}"
      title="${outgoing ? '出边' : '入边'}：${esc(other.label)}">
      <span class="neighbour-head">
        <span class="graph-dot" style="background:${esc(other.color)}"></span>
        <span class="neighbour-arrow">${outgoing ? '→' : '←'}</span>
        <span class="neighbour-label">${esc(other.label)}</span>
      </span>
      ${meta ? `<span class="neighbour-meta">${esc(meta)}</span>` : ''}
    </button>`;
  }).join('');

  body.innerHTML = `
    <div class="graph-entity-head">
      <span class="graph-dot" style="background:${esc(node.color)}"></span>
      <h3>${esc(node.label)}</h3>
    </div>
    <div class="graph-type-line">
      <span class="status muted">${esc(node.type)}</span>
      <span class="muted small">${node.degree} 条关系</span>
    </div>
    <div class="graph-section">
      <h4>属性</h4>
      ${propertyRows}
    </div>
    <div class="graph-section">
      <h4>连接 · ${incident.length}</h4>
      <div class="neighbour-list">${neighbourRows || '<div class="muted small">没有相连的关系。</div>'}</div>
      ${incident.length > shown.length
        ? `<div class="entity-note">另有 ${incident.length - shown.length} 条关系未显示</div>` : ''}
    </div>`;
}

function renderSourceNote() {
  const note = state.els.sourceNote;
  if (!note) return;
  const info = state.statusInfo;
  if (info && info.workspace) {
    note.innerHTML = `图谱来自 LightRAG 引擎 · 工作区 <code>${esc(info.workspace)}</code>`;
    const collections = Object.values(info.collections || {}).filter(Boolean).join(', ');
    note.title = [
      `向量存储：${info.vector_storage || 'default'}`,
      `图存储：${info.graph_storage || 'default'}`,
      collections ? `集合：${collections}` : '',
    ].filter(Boolean).join('\n');
  } else {
    note.textContent = '图谱来自 LightRAG 引擎';
    note.title = 'LightRAG 状态不可用';
  }
}

function setControlsDisabled(disabled) {
  if (!state.els.loadAll) return;
  state.els.loadAll.disabled = disabled;
  state.els.depth.disabled = disabled;
  state.els.maxNodes.disabled = disabled;
  const noGraph = disabled || !state.graph.nodes.length;
  state.els.relayout.disabled = noGraph;
  state.els.fit.disabled = noGraph;
  state.els.search.disabled = disabled;
  state.els.canvasWrap.classList.toggle('graph-busy', disabled);
}

function showLoading(show) {
  if (!state.els.loading) return;
  state.els.loading.classList.toggle('hidden', !show);
  state.els.canvasWrap.setAttribute('aria-busy', show ? 'true' : 'false');
}

function hideOverlay() {
  if (!state.els.overlay) return;
  state.els.overlay.innerHTML = '';
  state.els.overlay.classList.add('hidden');
}

function showOverlayEmpty(label) {
  const subject = label && label !== '*' ? `实体「${label}」周围` : '当前知识库';
  state.els.overlay.innerHTML = emptyState(
    '暂无图谱数据',
    `${subject}没有可展示的实体。知识图谱只由 LightRAG 引擎构建：原生引擎只写入向量库，不产生实体与关系。请到「知识库」选择 LightRAG 引擎入库文档后再回来。`,
    '<button type="button" class="ghost" data-overlay-action="retry">重新加载</button>',
  );
  state.els.overlay.classList.remove('hidden');
}

function showOverlayError(message) {
  state.els.overlay.innerHTML = `
    <div class="empty">
      <div class="empty-title">图谱加载失败</div>
      <div class="muted">${esc(message)}</div>
      <div class="muted small graph-overlay-hint">
        知识图谱只由 LightRAG 引擎构建。请确认 LightRAG 已启用，并且已经用该引擎入库过文档。
      </div>
      <div class="graph-empty-actions">
        <button type="button" class="ghost" data-overlay-action="retry">重试</button>
      </div>
    </div>`;
  state.els.overlay.classList.remove('hidden');
}

function selectNode(id) {
  const node = id ? state.graph.nodeById.get(id) : null;
  state.selectedId = node ? node.id : null;
  renderPanel();
  state.needsDraw = true;
  kick();
}

/* -------------------------------------------------------------- data loads */
async function loadStatus() {
  try {
    const data = await api('/api/lightrag/status', { method: 'POST' });
    if (!canUseDom()) return;
    state.statusInfo = data;
  } catch {
    state.statusInfo = null;
  }
  renderSourceNote();
}

async function loadLabels(rawQuery) {
  const query = String(rawQuery ?? '').trim();
  const token = state.labelToken + 1;
  state.labelToken = token;
  state.labels.query = query;
  state.labels.loading = true;
  state.labels.error = '';
  renderEntityList();
  try {
    const suffix = query
      ? `search?${new URLSearchParams({ q: query, limit: '30' })}`
      : 'popular?limit=60';
    const data = await api(`/api/graph/labels/${suffix}`, { method: 'POST' });
    if (token !== state.labelToken || !canUseDom()) return;
    state.labels.items = (Array.isArray(data.labels) ? data.labels : []).map(label => String(label));
  } catch (error) {
    if (token !== state.labelToken || !canUseDom()) return;
    state.labels.items = [];
    state.labels.error = error.message;
  } finally {
    if (token === state.labelToken) {
      state.labels.loading = false;
      renderEntityList();
    }
  }
}

function applyEmptyGraph() {
  state.graph = emptyGraph();
  state.loaded = false;
  state.truncated = false;
  state.selectedId = null;
  state.hoverId = null;
  state.sim.running = false;
  state.sim.alpha = 1;
  state.sim.ticks = 0;
  state.needsDraw = true;
  kick();
}

function applyGraph(data, label) {
  const graph = buildGraph(data);
  state.graph = graph;
  state.loaded = true;
  state.truncated = !!data.truncated;
  state.hoverId = null;
  state.sim.alpha = 1;
  state.sim.ticks = 0;
  state.sim.running = false;

  updateNodeVisuals();
  seedPositions(graph.nodes, false);
  const focus = label && label !== '*'
    ? graph.nodes.find(node => node.label === label) || null
    : null;
  state.selectedId = focus ? focus.id : null;
  renderLegend();
  renderCount();
  renderPanel();

  if (!graph.nodes.length) {
    state.needsDraw = true;
    kick();
    showOverlayEmpty(label);
    return;
  }

  hideOverlay();
  fitToView();
  state.autoFit = true;
  state.sim.running = true;
  kick();
}

async function loadGraph(label) {
  if (state.loading || !state.initialized) return;
  const target = label || '*';
  state.activeLabel = target;
  state.loading = true;
  state.hoverId = null;
  state.selectedId = null;
  state.truncated = false;
  hideOverlay();
  showLoading(true);
  setControlsDisabled(true);
  renderEntityList();
  renderCount();

  const query = new URLSearchParams({
    label: target,
    max_depth: String(state.depth),
    max_nodes: String(state.maxNodes),
  });
  try {
    const data = await api(`/api/graph/subgraph?${query.toString()}`, { method: 'POST' });
    if (!canUseDom()) return;
    applyGraph(data, target);
  } catch (error) {
    if (!canUseDom()) return;
    applyEmptyGraph();
    showOverlayError(error.message);
    renderCount();
    renderPanel();
    renderLegend();
  } finally {
    state.loading = false;
    showLoading(false);
    setControlsDisabled(false);
    renderEntityList();
  }
}

function reloadCurrentGraph() {
  if (state.loading) return;
  loadGraph(state.activeLabel || '*');
}

/* -------------------------------------------------------------- lifecycle */
function onEnter() {
  if (!canUseDom() || !isGraphActive()) return;
  state.visible = true;
  readTokens();
  updateNodeVisuals();
  resizeCanvas();
  if (!state.started) {
    state.started = true;
    void loadStatus();
    void loadLabels('');
    void loadGraph('*');
  }
  state.needsDraw = true;
  kick();
}

function onLeave() {
  state.visible = false;
  state.hoverId = null;
  stopLoop();
  resetPointer();
}

function bindUi() {
  const els = state.els;
  const runSearch = debounce(value => { void loadLabels(value); }, 250);

  els.search.addEventListener('input', event => runSearch(event.target.value));
  els.loadAll.addEventListener('click', () => { void loadGraph('*'); });
  els.relayout.addEventListener('click', relayout);
  els.fit.addEventListener('click', fitToView);
  els.depth.addEventListener('change', () => {
    state.depth = Number(els.depth.value) || 2;
    reloadCurrentGraph();
  });
  els.maxNodes.addEventListener('change', () => {
    state.maxNodes = Number(els.maxNodes.value) || 200;
    reloadCurrentGraph();
  });

  els.entityList.addEventListener('click', event => {
    const retry = event.target.closest('[data-label-action="retry-labels"]');
    if (retry) {
      void loadLabels(state.labels.query);
      return;
    }
    const item = event.target.closest('.entity-item');
    if (!item) return;
    void loadGraph(item.dataset.label);
  });

  els.panelBody.addEventListener('click', event => {
    const item = event.target.closest('[data-node-id]');
    if (item) selectNode(item.dataset.nodeId);
  });

  els.overlay.addEventListener('click', event => {
    const action = event.target.closest('[data-overlay-action="retry"]');
    if (action) void loadGraph(state.activeLabel || '*');
  });

  if (!state.resizeObserver && typeof ResizeObserver === 'function') {
    state.resizeObserver = new ResizeObserver(() => {
      if (!state.visible) return;
      resizeCanvas();
    });
    state.resizeObserver.observe(els.canvasWrap);
  }

  els.canvas.addEventListener('pointerdown', onPointerDown);
  els.canvas.addEventListener('pointerleave', () => { if (!state.pointer) setHover(null); });
  els.canvas.addEventListener('wheel', onWheel, { passive: false });
}

function bindLifecycle() {
  if (state.lifecycleBound) return;
  state.lifecycleBound = true;

  window.addEventListener('pointermove', onPointerMove);
  window.addEventListener('pointerup', onPointerUp);
  window.addEventListener('pointercancel', onPointerUp);

  bus.on('view:enter', view => {
    if (view === VIEW) onEnter();
    else if (state.visible) onLeave();
  });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) onLeave();
    else if (isGraphActive()) onEnter();
  });

  if (!state.themeObserver) {
    state.themeObserver = new MutationObserver(() => {
      readTokens();
      updateNodeVisuals();
      renderLegend();
      renderPanel();
      state.needsDraw = true;
      kick();
    });
    state.themeObserver.observe(document.documentElement,
      { attributes: true, attributeFilter: ['data-theme'] });
  }
}

function init() {
  const host = document.getElementById(HOST_ID);
  if (!host) return;
  const fresh = !state.initialized || state.host !== host;
  if (fresh) {
    // The shell can replace the host on re-registration; rebuild into the new
    // element and start with a clean viewport instead of drawing into a node
    // that is no longer in the document.
    if (state.resizeObserver) {
      state.resizeObserver.disconnect();
      state.resizeObserver = null;
    }
    onLeave();
    state.initialized = true;
    state.host = host;
    state.raf = 0;
    state.width = 0;
    state.height = 0;
    state.ctx = null;
    state.pendingFit = true;
    state.graph = emptyGraph();
    state.loaded = false;
    state.truncated = false;
    state.selectedId = null;
    state.hoverId = null;
    state.activeLabel = '*';
    state.started = false;
    state.sim = { running: false, alpha: 1, ticks: 0 };
    state.pointer = null;
    state.autoFit = false;
    state.viewTouched = false;
    host.innerHTML = shell();
    cacheElements();
    readTokens();
    bindUi();
    renderEntityList();
    renderPanel();
    renderCount();
    renderSourceNote();
  }
  bindLifecycle();
  if (isGraphActive() && canUseDom()) onEnter();
}

window.Workbench.register('graph', { init });
