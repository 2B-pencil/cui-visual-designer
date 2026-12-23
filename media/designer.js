// The designer webview: a palette, an outline, the live preview (CUI in
// WebAssembly, native/designer.c) with selection and drag and drop on top of
// it, and a property panel (the panels' columns are layout.js's). The document is the *.cui.json text that VS Code
// holds; every change is sent back to it as a whole, so undo, save and dirty
// state are VS Code's.
import { loadModule } from './runtime.js';
import { initLayout } from './layout.js';

const { list: COMPONENTS, byType, groups: GROUPS } = window.CuiComponents;
const { filterPalette } = window.CuiPalette;
const { filterOutline } = window.CuiOutline;
const { PREVIEW_PRESETS, presetLabel, findPresetById, matchPreset } = window.CuiPresets;
const { resolveNames, generate, generateNode, isIdent, walk } = window.CuiCodegen;
const host = typeof acquireVsCodeApi === 'function' ? acquireVsCodeApi() : window.cuiDevHost;
const $ = (s) => document.querySelector(s);
const el = (tag, attrs = {}, ...kids) => {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') e.className = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else if (v !== undefined && v !== null && v !== false) e.setAttribute(k, v === true ? '' : v);
  }
  for (const k of kids) if (k !== null && k !== undefined) e.append(k);
  return e;
};

// cui_key values (include/cui/cui.h), as web/site/js/preview.js maps them
const KEYS = { Tab: 1, Enter: 2, NumpadEnter: 2, Escape: 3, Backspace: 4, Delete: 5, Space: 6,
  ArrowLeft: 7, ArrowRight: 8, ArrowUp: 9, ArrowDown: 10, Home: 11, End: 12, PageUp: 13, PageDown: 14,
  Minus: 51, Equal: 52, Comma: 53, Period: 54, Slash: 55 };
for (let i = 0; i < 26; i++) KEYS['Key' + String.fromCharCode(65 + i)] = 15 + i;
for (let i = 0; i < 10; i++) { KEYS['Digit' + i] = 41 + i; KEYS['Numpad' + i] = 41 + i; }
const ACCENTS = ['neutral', 'violet', 'blue', 'green', 'amber', 'orange', 'coral', 'rose'];   // cui_accent order
const CURSORS = ['default', 'pointer', 'text', 'ew-resize', 'ns-resize', 'move', 'not-allowed'];

let doc = null;            // the parsed document
let fileName = 'screen.cui.json';
let selected = null;       // node id
let hovered = null;
let mode = 'design';
let mod, x, inst;
let order = [];            // wasm index -> node
let parentOf = new Map();  // node id -> parent node
let names = new Map();     // node id -> state field
let dirty = true, raf = 0, lastT = 0, wakeAt = 0;

// ---------------------------------------------------------------- document

const nodeById = (id) => order.find((n) => n.id === id) || null;
const specOf = (n) => byType[n.type];
const isContainer = (n) => !!(specOf(n) && specOf(n).container);
const baseName = () => fileName.replace(/\.cui\.json$/i, '').replace(/\.json$/i, '');

function index() {
  order = []; parentOf = new Map();
  walk(doc.root, (n, p) => { order.push(n); if (p) parentOf.set(n.id, p); n.props ||= {}; if (specOf(n) && specOf(n).container) n.children ||= []; });
  names = resolveNames(doc);
}

function nextId() {
  let m = 0;
  walk(doc.root, (n) => { const k = /^n(\d+)$/.exec(n.id); if (k) m = Math.max(m, +k[1]); });
  return 'n' + (m + 1);
}

// Every change goes through here: the preview, the panels and VS Code's copy.
let postTimer = 0;
function changed(opts = {}) {
  index();
  sendToPreview();
  renderOutline();
  if (!opts.keepPanel) renderPanel();
  renderCode();
  clearTimeout(postTimer);
  const post = () => host.postMessage({ type: 'edit', text: JSON.stringify(doc, null, 2) + '\n' });
  if (opts.typing) postTimer = setTimeout(post, 300); else post();
}

function load(text, name) {
  if (name) fileName = name;
  let d;
  try { d = text.trim() ? JSON.parse(text) : null; } catch (e) { status(`<b>Invalid JSON</b>: ${esc(e.message)}. Fix it in the text editor (Reopen Editor With… Text Editor).`); return; }
  if (!d || !d.root) d = window.CuiCodegen.newDocument(baseName());
  doc = d;
  doc.preview ||= {};
  index();
  if (selected && !nodeById(selected)) selected = null;
  syncToolbar();
  if (inst) { applyPreviewSettings(); sendToPreview(); }
  renderOutline(); renderPanel(); renderCode();
}

function removeNode(n) {
  const p = parentOf.get(n.id);
  if (!p) return;
  p.children.splice(p.children.indexOf(n), 1);
}
function insertNode(n, parent, at) {
  parent.children.splice(Math.max(0, Math.min(at, parent.children.length)), 0, n);
}
function newNode(type) {
  const spec = byType[type];
  const n = { id: nextId(), type, props: structuredClone(spec.defaults || {}) };
  if (spec.container) n.children = [];
  return n;
}
function clone(n) {   // a copy with ids past every id in the document
  let m = +nextId().slice(1) - 1;
  const c = structuredClone(n);
  walk(c, (k) => { k.id = 'n' + (++m); });
  return c;
}

// Where a new component goes when it is clicked rather than dragged.
function insertionPoint() {
  const s = selected && nodeById(selected);
  if (!s) return { parent: doc.root, at: doc.root.children.length };
  if (isContainer(s)) return { parent: s, at: s.children.length };
  const p = parentOf.get(s.id);
  return { parent: p, at: p.children.indexOf(s) + 1 };
}

// ---------------------------------------------------------------- preview

function withStrings(strs, fn) {
  const ps = strs.map((s) => mod.cstr(s));
  try { return fn(...ps); } finally { ps.forEach((p) => x.web_free(p)); }
}
const propText = (v) => typeof v === 'boolean' ? (v ? 'true' : 'false') : String(v);

function sendToPreview() {
  if (!x) return;
  x.dsg_reset();
  order.forEach((n) => {
    const p = parentOf.get(n.id);
    const parentIndex = p ? order.indexOf(p) : -1;
    const i = withStrings([n.type], (t) => x.dsg_add(t, parentIndex));
    for (const [k, v] of Object.entries(n.props)) if (k !== 'bind') withStrings([k, propText(v)], (a, b) => x.dsg_set(i, a, b));
    if (names.has(n.id)) withStrings(['bind', names.get(n.id)], (a, b) => x.dsg_set(i, a, b));
  });
  x.dsg_commit();
  tellSelection();
  poke();
}

// Same bounds as the W/H inputs in designer.html; keep the preview and the inputs in sync.
const MIN_PREVIEW_W = 120, MAX_PREVIEW_W = 4000, MIN_PREVIEW_H = 80, MAX_PREVIEW_H = 4000;
const clampSize = (v, lo, hi) => Math.max(lo, Math.min(hi, Math.round(+v || lo)));
const previewSize = () => ({
  w: clampSize(doc.preview.width || 480, MIN_PREVIEW_W, MAX_PREVIEW_W),
  h: clampSize(doc.preview.height || 360, MIN_PREVIEW_H, MAX_PREVIEW_H),
});

// Zoom is the viewer's, not the design's: "fit" shrinks a large preview to the stage, never enlarges it.
let zoomSetting = 'fit', zoom = 1;
function applyZoom() {
  const { w, h } = previewSize(), st = $('#stage');
  zoom = zoomSetting === 'fit' ? Math.max(0.1, Math.min(1, (st.clientWidth - 48) / w, (st.clientHeight - 48) / h)) : +zoomSetting;
  Object.assign($('#frame').style, { width: w + 'px', height: h + 'px', transform: zoom === 1 ? '' : `scale(${zoom})` });
  $('#sizer').style.width = w * zoom + 'px';
  $('#sizer').style.height = h * zoom + 'px';
  // render at the zoomed resolution, so the preview stays sharp
  if (inst) { x.inst_resize(inst, w, h, (window.devicePixelRatio || 1) * zoom); poke(); }
}

function applyPreviewSettings() {
  const { w, h } = previewSize();
  const c = $('#canvas');
  c.style.width = w + 'px'; c.style.height = h + 'px';
  applyZoom();
  x.inst_set_theme(inst, doc.preview.theme === 'dark' ? 1 : 0);
  x.inst_set_accent(inst, Math.max(0, ACCENTS.indexOf(doc.preview.accent || 'neutral')));
  poke();
}

function poke() { dirty = true; if (!raf) raf = requestAnimationFrame(frame); }
setInterval(() => { if (wakeAt && performance.now() >= wakeAt) poke(); }, 50);

function frame(now) {
  raf = 0;
  if (!inst) return;
  const dt = lastT ? Math.min((now - lastT) / 1000, 0.25) : 1 / 60;
  lastT = now;
  dirty = false;
  x.inst_frame(inst, dt, 1);
  const px = mod.pixels(inst), c = $('#canvas');
  if (c.width !== px.w || c.height !== px.h) { c.width = px.w; c.height = px.h; }
  c.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(px.data), px.w, px.h), 0, 0);
  if (mode === 'test') {
    c.style.cursor = CURSORS[x.inst_cursor(inst)] || 'default';
    for (let e; (e = x.dsg_take_event()) >= 0;) reportEvent(order[e]);
  } else {
    while (x.dsg_take_event() >= 0) { /* design mode: suppress preview events */ }
    if (doc && lastOverlayPt) {
      const [px, py] = lastOverlayPt;
      if (drag && drag.active) dropHint = dropAt(px, py, drag.node);
      else if (!drag) { const h = hit(px, py, false); hovered = h ? h.id : null; }
    }
  }
  drawOverlay();
  const animating = !!x.inst_needs_redraw(inst);
  const w = x.inst_next_wakeup(inst);
  wakeAt = w >= 0 ? now + w * 1000 : 0;
  if (animating || dirty) raf = requestAnimationFrame(frame); else lastT = 0;
}

function rectOf(n) {
  const i = order.indexOf(n);
  const p = i >= 0 ? x.dsg_rect(i) : 0;
  if (!p) return null;
  const f = new Float32Array(mod.memory().buffer, p, 4);
  return { x: f[0], y: f[1], w: f[2], h: f[3] };
}

function clipRect(a, b) {
  const x0 = Math.max(a.x, b.x), y0 = Math.max(a.y, b.y);
  const x1 = Math.min(a.x + a.w, b.x + b.w), y1 = Math.min(a.y + a.h, b.y + b.h);
  return x1 > x0 && y1 > y0 ? { x: x0, y: y0, w: x1 - x0, h: y1 - y0 } : null;
}
function scrollClipOf(n, includeSelf = false) {
  let clip = null;
  for (let cur = n, p = includeSelf ? n : parentOf.get(n.id); p; cur = p, p = parentOf.get(cur.id)) {
    if (cur !== p) {
      const sp = specOf(cur);
      if (sp && (sp.modal || sp.popover)) break;
    }
    if (p.type === 'scroll') {
      const pr = rectOf(p);
      if (pr) { clip = clip ? clipRect(clip, pr) : pr; if (!clip) return false; }
    }
  }
  return clip;
}
function visibleRectOf(n) {
  const r = rectOf(n);
  if (!r) return null;
  const clip = scrollClipOf(n, false);
  if (clip === false) return null;
  return clip ? clipRect(r, clip) : r;
}

// ---------------------------------------------------------------- overlay

function box(r, cls, tag) {
  const b = el('div', { class: 'box ' + cls });
  Object.assign(b.style, { left: r.x + 'px', top: r.y + 'px', width: Math.max(r.w, 1) + 'px', height: Math.max(r.h, 1) + 'px' });
  if (tag) { b.append(el('span', { class: 'tag' }, tag)); if (r.y < 22) b.classList.add('tag-below'); }
  return b;
}
let dropHint = null;   // { parent, at, line: {x, y, w, h} } while dragging
let lastOverlayPt = null;
function drawOverlay() {
  const o = $('#overlay');
  o.replaceChildren();
  for (const n of order) {
    if (isContainer(n) && n.children.length === 0) { const r = visibleRectOf(n); if (r) o.append(box(r, 'empty')); }
  }
  if (dropHint) {
    const r = visibleRectOf(dropHint.parent);
    if (r) o.append(box(r, 'target'));
    const clip = scrollClipOf(dropHint.parent, true);
    const l = clip === false ? null : clip ? clipRect(dropHint.line, clip) : dropHint.line;
    if (l) {
      const d = el('div', { class: 'drop' });
      Object.assign(d.style, { left: l.x + 'px', top: l.y + 'px', width: l.w + 'px', height: l.h + 'px' });
      o.append(d);
    }
  }
  const h = hovered && hovered !== selected && nodeById(hovered);
  if (h) { const r = visibleRectOf(h); if (r) o.append(box(r, 'hover')); }
  const s = selected && nodeById(selected);
  if (s) { const r = visibleRectOf(s); if (r) o.append(box(r, 'sel', label(s))); }
}

function label(n) {
  const spec = specOf(n), p = n.props;
  const t = p.label || p.text || p.title || p.name || (p.items ? p.items.split('\n')[0] + '…' : '');
  return spec ? spec.title + (t ? ` · ${String(t).slice(0, 24)}` : '') : n.type;
}

function pointIn(r, px, py) { return r && px >= r.x && px <= r.x + r.w && py >= r.y && py <= r.y + r.h; }

// The deepest node under the point (only containers when `containers`), skipping `skip` and what is inside it.
// While a dialog or sheet is open it covers the rest, so only what is in it can be hit;
// a click on the dimmed window around it selects the dialog.
function hit(px, py, containers, skip) {
  const top = openModal(), root = top || doc.root;
  let best = null, bestDepth = -1;
  const visit = (n, depth) => {
    if (skip && n === skip) return;
    const r = rectOf(n);
    if ((!containers || isContainer(n)) && pointIn(r, px, py) && depth >= bestDepth) { best = n; bestDepth = depth; }
    if (n.type === 'scroll' && r && !pointIn(r, px, py)) return;
    for (const c of n.children || []) visit(c, depth + 1);
  };
  visit(root, 0);
  return best || (containers || top ? root : null);
}
// The topmost dialog, sheet, command palette or open popover in the latest frame, or null.
function openModal() {
  let top = null;
  order.forEach((n, i) => { if (specOf(n) && (specOf(n).modal || (specOf(n).popover && specOf(n).container)) && x.dsg_shown(i)) top = n; });
  return top;
}

const HORIZ_CONTAINERS = new Set(['row', 'dialog_footer', 'button_group', 'title_bar', 'menu_bar', 'toolbar', 'toolbar_group', 'status_bar', 'dock', 'kanban', 'carousel']);
const axisOf = (n) => HORIZ_CONTAINERS.has(n.type) || (n.type === 'card' && n.props.dir === 'row') || (n.type === 'split' && !n.props.vertical) ? 'x'
  : n.type === 'grid' ? 'grid' : 'y';

// Where a drop at the point would go: the container and the index among its children.
function dropAt(px, py, moving) {
  const parent = hit(px, py, true, moving);
  const kids = parent.children.filter((c) => c !== moving);
  const pr = rectOf(parent) || { x: 0, y: 0, w: 0, h: 0 };
  const axis = axisOf(parent);
  let at = kids.length;
  for (let i = 0; i < kids.length; i++) {
    const r = rectOf(kids[i]);
    if (!r) continue;
    const before = axis === 'x' ? px < r.x + r.w / 2
                 : axis === 'y' ? py < r.y + r.h / 2
                 : py < r.y || (py <= r.y + r.h && px < r.x + r.w / 2);
    if (before) { at = i; break; }
  }
  // the line: before the child at `at`, or after the last one
  const ref = kids[at] ? rectOf(kids[at]) : kids.length ? rectOf(kids[kids.length - 1]) : null;
  const after = !kids[at];
  let line;
  if (!ref) line = axis === 'x' ? { x: pr.x + 4, y: pr.y + 4, w: 3, h: Math.max(pr.h - 8, 12) } : { x: pr.x + 4, y: pr.y + 4, w: Math.max(pr.w - 8, 12), h: 3 };
  else if (axis === 'y') line = { x: ref.x, y: (after ? ref.y + ref.h + 2 : ref.y - 3), w: ref.w, h: 3 };
  else line = { x: (after ? ref.x + ref.w + 2 : ref.x - 3), y: ref.y, w: 3, h: ref.h };
  // index in the real children list (with the moving node still in it)
  const realAt = at < kids.length ? parent.children.indexOf(kids[at]) : parent.children.length;
  return { parent, at: realAt, line };
}

function overlayPos(e) {
  return toPoints($('#overlay'), e);
}
// Client pixels to preview points, by the size the element really has on screen: the
// zoom here and any scaling around the page (the webview's own zoom) both count.
function toPoints(elem, e) {
  const r = elem.getBoundingClientRect(), k = r.width / elem.offsetWidth || 1;
  return [(e.clientX - r.left) / k, (e.clientY - r.top) / k];
}

// ---------------------------------------------------------------- drag and drop

let drag = null;   // { type } for a new component, { node } to move one; .active once it moved
function startDrag(e, what) {
  drag = { ...what, x0: e.clientX, y0: e.clientY, active: false };
  e.preventDefault();
}
window.addEventListener('pointermove', (e) => {
  if (!drag) return;
  if (!drag.active && Math.hypot(e.clientX - drag.x0, e.clientY - drag.y0) < 4) return;
  drag.active = true;
  const g = $('#ghost');
  g.hidden = false;
  g.textContent = drag.type ? byType[drag.type].title : label(drag.node);
  g.style.left = e.clientX + 'px'; g.style.top = e.clientY + 'px';
  const r = $('#overlay').getBoundingClientRect();
  if (e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom) {
    const [px, py] = overlayPos(e);
    lastOverlayPt = [px, py];
    dropHint = dropAt(px, py, drag.node);
  } else { lastOverlayPt = null; dropHint = null; }
  drawOverlay();
});
window.addEventListener('pointerup', () => {
  if (!drag) return;
  const d = drag, hint = dropHint;
  drag = null; dropHint = null; $('#ghost').hidden = true;
  if (!d.active) {   // a click
    if (d.type) { const n = newNode(d.type), ip = insertionPoint(); insertNode(n, ip.parent, ip.at); selected = n.id; changed(); }
    drawOverlay();
    return;
  }
  if (!hint) { drawOverlay(); return; }
  if (d.type) {
    const n = newNode(d.type);
    insertNode(n, hint.parent, hint.at);
    selected = n.id;
  } else {
    const n = d.node, old = parentOf.get(n.id);
    let at = hint.at;
    if (old === hint.parent && old.children.indexOf(n) < at) at--;
    removeNode(n);
    insertNode(n, hint.parent, at);
    selected = n.id;
  }
  changed();
});

// ---------------------------------------------------------------- design mode input

function forwardWheel(elem, e) {
  if (!inst) return;
  const k = e.deltaMode === 1 ? 1 : e.deltaMode === 2 ? 10 : 1 / 100;
  let dx = -e.deltaX * k, dy = -e.deltaY * k;
  if (e.shiftKey && !e.deltaX) { dx = dy; dy = 0; }
  const [px, py] = toPoints(elem, e);
  x.inst_mouse_move(inst, px, py);
  x.inst_scroll(inst, dx, dy);
  // Build without painting so inst_scroll_consumed reports whether a scrollable
  // area inside the scene took the wheel; otherwise let #stage scroll.
  x.inst_frame(inst, 0, 0);
  const consumed = !!x.inst_scroll_consumed(inst);
  if (mode === 'design') {
    while (x.dsg_take_event() >= 0) { /* design mode: suppress preview events */ }
    x.inst_mouse_leave(inst);
  }
  if (consumed) e.preventDefault();
  poke();
}

function bindOverlay() {
  const o = $('#overlay');
  o.addEventListener('pointermove', (e) => {
    const [px, py] = overlayPos(e);
    lastOverlayPt = [px, py];
    if (drag) return;
    const h = hit(px, py, false);
    const id = h ? h.id : null;
    if (id !== hovered) { hovered = id; drawOverlay(); }
  });
  o.addEventListener('pointerleave', () => { lastOverlayPt = null; if (hovered) { hovered = null; drawOverlay(); } });
  o.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    const [px, py] = overlayPos(e);
    lastOverlayPt = [px, py];
    const n = hit(px, py, false) || doc.root;
    select(n.id);
    if (n !== doc.root) startDrag(e, { node: n });
  });
  o.addEventListener('wheel', (e) => {
    if (mode !== 'design') return;
    lastOverlayPt = overlayPos(e);
    forwardWheel(o, e);
  }, { passive: false });
}

function select(id) {
  if (selected === id) return;
  selected = id;
  tellSelection();
  renderOutline(); renderPanel(); drawOverlay();
  if (codeScope === 'selected') renderCode();
}
// The preview shows a dialog while the selection is in it.
function tellSelection() {
  if (!x) return;
  x.dsg_set_selected(selected ? order.findIndex((n) => n.id === selected) : -1);
  poke();
}

document.addEventListener('keydown', (e) => {
  const t = e.target;
  if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT')) return;
  if (mode === 'test') { if (t === $('#canvas')) testKey(e, 1); return; }
  if ((e.key === '/' && !e.ctrlKey && !e.metaKey && !e.altKey) || (e.key.toLowerCase() === 'k' && (e.ctrlKey || e.metaKey))) {
    const s = $('#pal-search');
    if (s) { e.preventDefault(); s.focus(); s.select(); }
    return;
  }
  if (e.key.toLowerCase() === 'f' && (e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey) {
    const s = $('#outline-search');
    if (s) { e.preventDefault(); s.focus(); s.select(); }
    return;
  }
  if (e.key === 't' && !e.ctrlKey && !e.metaKey) { setMode('test'); return; }
  const s = selected && nodeById(selected);
  if (!s) return;
  if ((e.key === 'Delete' || e.key === 'Backspace') && s !== doc.root) { e.preventDefault(); act('delete'); }
  else if (e.key === 'ArrowUp' && e.altKey) { e.preventDefault(); act('up'); }
  else if (e.key === 'ArrowDown' && e.altKey) { e.preventDefault(); act('down'); }
  else if (e.key === 'd' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); act('duplicate'); }
  else if (e.key === 'Escape') { const p = parentOf.get(s.id); if (p) select(p.id); }
});
document.addEventListener('keyup', (e) => { if (mode === 'test' && e.target === $('#canvas')) testKey(e, 0); });

function act(what) {
  const s = selected && nodeById(selected);
  if (!s || s === doc.root) return;
  const p = parentOf.get(s.id), i = p.children.indexOf(s);
  if (what === 'delete') { removeNode(s); selected = (p.children[i] || p.children[i - 1] || p).id; }
  else if (what === 'up' && i > 0) { p.children.splice(i, 1); p.children.splice(i - 1, 0, s); }
  else if (what === 'down' && i < p.children.length - 1) { p.children.splice(i, 1); p.children.splice(i + 1, 0, s); }
  else if (what === 'duplicate') { const c = clone(s); p.children.splice(i + 1, 0, c); selected = c.id; }
  else if (what === 'wrap-row' || what === 'wrap-column') {
    const w = newNode(what === 'wrap-row' ? 'row' : 'column');
    p.children.splice(i, 1, w);
    w.children.push(s);
  } else return;
  changed();
}

// ---------------------------------------------------------------- test mode input

const mods = (e) => (e.shiftKey ? 1 : 0) | (e.ctrlKey ? 2 : 0) | (e.altKey ? 4 : 0) | (e.metaKey ? 8 : 0);
function testKey(e, down) {
  const k = KEYS[e.code];
  if (k) x.inst_key(inst, k, down, mods(e));
  if (down && e.key.length >= 1 && [...e.key].length === 1 && !e.ctrlKey && !e.metaKey) mod.text(inst, e.key);
  if (k || (down && e.key.length === 1)) e.preventDefault();
  poke();
}
function bindCanvas() {
  const c = $('#canvas');
  const pos = (e) => toPoints(c, e);
  const button = (e) => e.button === 2 ? 1 : e.button === 1 ? 2 : 0;
  c.addEventListener('pointermove', (e) => { if (mode !== 'test') return; x.inst_mouse_move(inst, ...pos(e)); poke(); });
  c.addEventListener('pointerdown', (e) => {
    if (mode !== 'test') return;
    c.focus({ preventScroll: true });
    try { c.setPointerCapture(e.pointerId); } catch (err) { /* synthetic pointer */ }
    x.inst_mouse_move(inst, ...pos(e)); x.inst_mouse_button(inst, button(e), 1); poke(); e.preventDefault();
  });
  c.addEventListener('pointerup', (e) => { if (mode !== 'test') return; x.inst_mouse_move(inst, ...pos(e)); x.inst_mouse_button(inst, button(e), 0); poke(); });
  c.addEventListener('pointerleave', () => { x.inst_mouse_leave(inst); poke(); });
  c.addEventListener('wheel', (e) => {
    if (mode !== 'test') return;
    forwardWheel(c, e);
  }, { passive: false });
  c.addEventListener('paste', (e) => {
    if (mode !== 'test') return;
    mod.setClipboardCache(e.clipboardData?.getData('text/plain') ?? '');
    x.inst_key(inst, KEYS.KeyV, 1, 2); x.inst_key(inst, KEYS.KeyV, 0, 2); poke(); e.preventDefault();
  });
  c.addEventListener('focus', () => { x.inst_focus(inst, 1); poke(); });
  c.addEventListener('blur', () => { for (const k of Object.values(KEYS)) x.inst_key(inst, k, 0, 0); x.inst_focus(inst, 0); poke(); });
  c.addEventListener('contextmenu', (e) => e.preventDefault());
}

function reportEvent(n) {
  if (!n || specOf(n).modal) return;   // a dialog opening or closing: the button that did it says so
  const p = n.props, ev = (specOf(n).props || []).find((x) => x.event), key = ev ? ev.key : 'on_change';
  const did = [];
  if (p.opens) did.push(`opens <b>${esc(p.opens)}</b>`);
  if (p.closes) did.push(`closes <b>${esc(p.closes)}</b>`);
  if (p[key] && isIdent(p[key])) did.push(`calls <b>${esc(p[key])}(ui, s)</b>`);
  status(`${esc(label(n))}: ${key.slice(3)} → ${did.length ? did.join(', ') : `nothing yet (set “${key.replace('_', ' ')}” to call a function)`}`);
}

function setMode(m) {
  mode = m;
  lastOverlayPt = null;
  document.body.classList.toggle('test', m === 'test');
  document.querySelectorAll('[data-mode]').forEach((b) => b.classList.toggle('on', b.dataset.mode === m));
  x.dsg_set_design_mode(m === 'design' ? 1 : 0);
  x.inst_mouse_leave(inst);
  if (m === 'test') { $('#canvas').focus(); status('Try it: the preview takes the mouse and keyboard. Events show here. The Design button goes back.'); }
  else { $('#canvas').style.cursor = 'default'; $('#canvas').blur(); status(hint()); sendToPreview(); }
  poke();
}
const hint = () => 'Drag components from the palette onto the preview, or click one to add it. <b>/</b> filters palette, <b>Ctrl+F</b> filters outline, <b>Del</b> deletes, <b>Alt+↑/↓</b> moves, <b>Ctrl+D</b> duplicates, <b>Esc</b> selects the parent.';

// ---------------------------------------------------------------- panels

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
function status(html) { $('#status').innerHTML = html; }

// Palette groups fold with a click on their heading. The folded groups and the
// panel layout are the extension's to keep (window.cuiPrefs brings them in), so
// every designer opens the way the last one was left.
const prefs = { folded: [], ...(window.cuiPrefs || {}) };
const savePrefs = () => host.postMessage({ type: 'prefs', prefs });

let palQuery = '', palGroup = '', palActiveIdx = -1, palVisible = [];

function insertComponent(type) {
  if (!doc || !byType[type]) return;
  const n = newNode(type), ip = insertionPoint();
  insertNode(n, ip.parent, ip.at);
  selected = n.id;
  changed();
}

function updateFoldButton() {
  const btn = $('#pal-toggle-fold');
  if (!btn) return;
  const allFolded = GROUPS.every((g) => prefs.folded.includes(g));
  btn.textContent = allFolded ? 'Expand' : 'Fold';
  btn.title = allFolded ? 'Expand all component groups' : 'Collapse all component groups';
  btn.disabled = !!(palQuery.trim() || palGroup);
}

function setPaletteFilter(query = '', group = '') {
  palQuery = String(query || '');
  palGroup = String(group || '');
  palActiveIdx = palQuery.trim() ? 0 : -1;
  const search = $('#pal-search'), sel = $('#pal-group');
  if (search && search.value !== palQuery) search.value = palQuery;
  if (sel && sel.value !== palGroup) sel.value = palGroup;
  renderPalette();
}

function updatePaletteHighlight() {
  const els = [...$('#palette').querySelectorAll('.pal')];
  els.forEach((elItem, idx) => elItem.classList.toggle('active', idx === palActiveIdx));
  if (palActiveIdx >= 0 && els[palActiveIdx]) els[palActiveIdx].scrollIntoView({ block: 'nearest' });
}

function initPaletteControls() {
  const search = $('#pal-search'), clear = $('#pal-clear'), sel = $('#pal-group'), foldBtn = $('#pal-toggle-fold');
  if (sel) {
    sel.append(el('option', { value: '' }, `All groups (${GROUPS.length})`));
    for (const g of GROUPS) {
      const cnt = COMPONENTS.filter((c) => c.group === g).length;
      sel.append(el('option', { value: g }, `${g} (${cnt})`));
    }
    sel.addEventListener('change', (e) => { palGroup = e.target.value; palActiveIdx = palQuery.trim() ? 0 : -1; renderPalette(); });
  }
  if (search) {
    search.addEventListener('input', (e) => { palQuery = e.target.value; palActiveIdx = palQuery.trim() ? 0 : -1; renderPalette(); });
    search.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        if (palQuery) { setPaletteFilter('', palGroup); }
        else if (palGroup) { setPaletteFilter('', ''); }
        else { search.blur(); }
      } else if (e.key === 'ArrowDown' && palVisible.length) {
        e.preventDefault();
        palActiveIdx = (palActiveIdx + 1) % palVisible.length;
        updatePaletteHighlight();
      } else if (e.key === 'ArrowUp' && palVisible.length) {
        e.preventDefault();
        palActiveIdx = palActiveIdx <= 0 ? palVisible.length - 1 : palActiveIdx - 1;
        updatePaletteHighlight();
      } else if (e.key === 'Enter' && palVisible.length) {
        e.preventDefault();
        const pick = palVisible[Math.max(0, palActiveIdx)] || palVisible[0];
        if (pick) insertComponent(pick.type);
      }
    });
  }
  if (clear) clear.addEventListener('click', () => { setPaletteFilter('', ''); if (search) search.focus(); });
  if (foldBtn) {
    foldBtn.addEventListener('click', () => {
      const allFolded = GROUPS.every((g) => prefs.folded.includes(g));
      prefs.folded = allFolded ? [] : [...GROUPS];
      savePrefs();
      renderPalette();
    });
  }
}

function renderPalette() {
  const p = $('#palette'), folded = new Set(prefs.folded);
  const res = filterPalette(COMPONENTS, GROUPS, { query: palQuery, group: palGroup });
  palVisible = res.items;
  if (palActiveIdx >= palVisible.length) palActiveIdx = palVisible.length ? 0 : -1;

  const countEl = $('#pal-count');
  if (countEl) countEl.textContent = res.active ? `${res.matched} / ${res.total}` : String(res.total);
  const clear = $('#pal-clear');
  if (clear) clear.hidden = !res.active;
  updateFoldButton();

  p.replaceChildren();
  if (res.matched === 0) {
    p.append(el('div', { class: 'pal-empty' },
      el('div', {}, `No components match "${palQuery.trim() || palGroup}".`),
      el('button', { type: 'button', onclick: () => { setPaletteFilter('', ''); const s = $('#pal-search'); if (s) s.focus(); } }, 'Reset filter')));
    return;
  }

  let flatIdx = 0;
  for (const grp of res.groups) {
    const isFolded = !res.active && folded.has(grp.group);
    const box = el('div', { class: 'pal-group' + (isFolded ? ' folded' : '') });
    const countLabel = res.active && grp.items.length !== grp.total ? `${grp.items.length}/${grp.total}` : String(grp.items.length);
    const head = el('button', { class: 'pal-head', 'aria-expanded': String(!isFolded), title: 'Fold or unfold this group',
                                onclick: () => {
                                  const nowFolded = box.classList.toggle('folded');
                                  head.setAttribute('aria-expanded', String(!nowFolded));
                                  if (!res.active) {
                                    prefs.folded = [...p.querySelectorAll('.pal-group.folded')].map((b) => b.dataset.group);
                                    savePrefs();
                                    updateFoldButton();
                                  }
                                } },
                    grp.group, el('span', { class: 'count' }, countLabel));
    box.dataset.group = grp.group;
    const grid = el('div', { class: 'pal-items' });
    for (const c of grp.items) {
      const idx = flatIdx++;
      grid.append(el('div', {
        class: 'pal' + (idx === palActiveIdx ? ' active' : ''),
        'data-type': c.type,
        title: `Drag onto the preview, or click to add (${c.type})`,
        onpointerdown: (e) => startDrag(e, { type: c.type }),
      }, c.title));
    }
    box.append(head, grid);
    p.append(box);
  }
}

let outlineQuery = '', outlineMatches = [];

function setOutlineFilter(query = '') {
  outlineQuery = String(query || '');
  const search = $('#outline-search');
  if (search && search.value !== outlineQuery) search.value = outlineQuery;
  renderOutline();
}

function initOutlineControls() {
  const search = $('#outline-search'), clear = $('#outline-clear');
  if (search) {
    search.addEventListener('input', (e) => { outlineQuery = e.target.value; renderOutline(); });
    search.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        if (outlineQuery) setOutlineFilter('');
        else search.blur();
      } else if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && outlineMatches.length) {
        e.preventDefault();
        const cur = outlineMatches.findIndex((n) => n.id === selected);
        const next = e.key === 'ArrowDown'
          ? (cur < 0 ? 0 : (cur + 1) % outlineMatches.length)
          : (cur <= 0 ? outlineMatches.length - 1 : cur - 1);
        select(outlineMatches[next].id);
        const selRow = $('#outline').querySelector('.tree-row.sel');
        if (selRow) selRow.scrollIntoView({ block: 'nearest' });
      } else if (e.key === 'Enter' && outlineMatches.length) {
        e.preventDefault();
        const pick = outlineMatches.find((n) => n.id === selected) || outlineMatches[0];
        if (pick) select(pick.id);
        const selRow = $('#outline').querySelector('.tree-row.sel');
        if (selRow) selRow.scrollIntoView({ block: 'nearest' });
      }
    });
  }
  if (clear) clear.addEventListener('click', () => { setOutlineFilter(''); if (search) search.focus(); });
}

function renderOutline() {
  const o = $('#outline');
  if (!o || !doc) return;
  const res = filterOutline(doc.root, { query: outlineQuery, byType, names });
  outlineMatches = res.matches;
  const countEl = $('#outline-count');
  if (countEl) countEl.textContent = res.active ? `${res.matched} / ${res.total}` : String(res.total);
  const clear = $('#outline-clear');
  if (clear) clear.hidden = !res.active;

  o.replaceChildren();
  if (res.active && res.matched === 0) {
    o.append(el('div', { class: 'pal-empty' },
      el('div', {}, `No nodes match "${outlineQuery.trim()}".`),
      el('button', { type: 'button', onclick: () => { setOutlineFilter(''); const s = $('#outline-search'); if (s) s.focus(); } }, 'Reset filter')));
    return;
  }
  for (const { node: n, depth, matched } of res.rows) {
    const spec = specOf(n), t = n.props.label || n.props.text || n.props.title || n.props.name || '';
    const cls = 'tree-row' + (n.id === selected ? ' sel' : '') + (res.active ? (matched ? ' match' : ' ancestor') : '');
    const r = el('div', { class: cls, role: 'treeitem', 'data-id': n.id, style: `padding-left:${4 + depth * 14}px`,
                          onpointerdown: (e) => { select(n.id); if (n !== doc.root) startDrag(e, { node: n }); } },
                 spec ? spec.title : n.type, t ? el('span', { class: 'kind' }, ` ${String(t).slice(0, 28)}`) : null);
    o.append(r);
  }
}

let lastCode = null;
let codeScope = prefs.codeScope === 'selected' ? 'selected' : 'all';

function setCodeScope(scope) {
  codeScope = scope === 'selected' ? 'selected' : 'all';
  prefs.codeScope = codeScope;
  savePrefs();
  document.querySelectorAll('[data-code-scope]').forEach((b) => b.classList.toggle('on', b.dataset.codeScope === codeScope));
  renderCode();
}

function renderCode() {
  if (!doc) return;
  const selMode = codeScope === 'selected';
  const copyH = $('#copy-h'), copyC = $('#copy-c'), copyAll = $('#copy-all');
  if (copyH) copyH.hidden = selMode;
  if (copyC) copyC.hidden = selMode;
  if (copyAll) copyAll.textContent = selMode ? 'Copy' : 'Copy all';
  try {
    if (selMode) {
      const targetId = (selected && nodeById(selected)) ? selected : doc.root.id;
      const g = generateNode(doc, baseName(), targetId);
      lastCode = g;
      $('#code').textContent = g.snippet;
    } else {
      const g = generate(doc, baseName());
      lastCode = g;
      $('#code').textContent = `/* ${g.headerName} */\n${g.header}\n/* ${g.sourceName} */\n${g.source}`;
    }
  } catch (e) { lastCode = null; $('#code').textContent = String(e); }
}

async function copyCode(part) {
  if (!lastCode) return;
  const selMode = codeScope === 'selected';
  const text = selMode ? lastCode.snippet : (part === 'h' ? lastCode.header : part === 'c' ? lastCode.source : $('#code').textContent);
  const what = selMode ? `${lastCode.title} (${lastCode.type})` : (part === 'h' ? lastCode.headerName : part === 'c' ? lastCode.sourceName : `${lastCode.headerName} + ${lastCode.sourceName}`);
  try {
    await navigator.clipboard.writeText(text);
    status(`Copied <b>${esc(what)}</b> to clipboard.`);
  } catch (e) {
    status(`Could not copy to clipboard: ${esc(e.message || String(e))}`);
  }
}

function field(prop, n) {
  const p = n.props, v = p[prop.key];
  const set = (val, typing) => {
    if (val === '' || val === undefined || val === false || (typeof val === 'number' && Number.isNaN(val))) delete p[prop.key];
    else p[prop.key] = val;
    changed({ keepPanel: true, typing });
  };
  let input;
  switch (prop.kind) {
    case 'bool':
      input = el('input', { type: 'checkbox', onchange: (e) => set(e.target.checked) });
      input.checked = v === true;
      break;
    case 'number':
      input = el('input', { type: 'number', step: 'any', value: v ?? '', oninput: (e) => set(e.target.value === '' ? '' : Number(e.target.value), true) });
      break;
    case 'enum':
      input = el('select', { onchange: (e) => set(e.target.value) }, ...prop.options.map(([val]) => el('option', { value: val }, val || 'default')));
      input.value = v ?? prop.options[0][0];
      break;
    case 'modal': {   // the state field/id of a dialog, sheet, command palette, popover or toast in this design
      const fields = order.filter((k) => specOf(k) && (specOf(k).modal || specOf(k).popover || specOf(k).trigger)).map((k) => [names.get(k.id), label(k)]);
      if (v && !fields.some(([f]) => f === v)) fields.push([v, `${v} (not in this design)`]);
      input = el('select', { onchange: (e) => set(e.target.value) }, el('option', { value: '' }, 'none'),
                 ...fields.map(([f, t]) => el('option', { value: f }, `${t} (${f})`)));
      input.value = v ?? '';
      break;
    }
    case 'textfield': {   // the state field of a text field in this design
      const fields = order.filter((k) => specOf(k) && specOf(k).state === 'text').map((k) => [names.get(k.id), label(k)]);
      if (v && !fields.some(([f]) => f === v)) fields.push([v, `${v} (not in this design)`]);
      input = el('select', { onchange: (e) => set(e.target.value) }, el('option', { value: '' }, 'none'),
                 ...fields.map(([f, t]) => el('option', { value: f }, `${t} (${f})`)));
      input.value = v ?? '';
      break;
    }
    case 'multiline':
      input = el('textarea', { rows: prop.key === 'rows' || prop.key === 'columns' || prop.key === 'choices' ? 5 : 3, spellcheck: 'false', oninput: (e) => set(e.target.value, true) });
      input.value = v ?? '';
      break;
    case 'ident': {
      const placeholder = prop.key === 'bind' ? names.get(n.id) || '' : 'function name';
      input = el('input', { type: 'text', value: v ?? '', placeholder, spellcheck: 'false',
                            oninput: (e) => { const ok = !e.target.value || isIdent(e.target.value); e.target.classList.toggle('bad', !ok); if (ok) set(e.target.value, true); } });
      break;
    }
    default:
      input = el('input', { type: 'text', value: v ?? '', list: prop.kind === 'icon' ? 'icons' : prop.kind === 'size' ? 'sizes' : null,
                            placeholder: prop.kind === 'size' ? 'fit' : prop.kind === 'icon' ? 'none' : '', spellcheck: 'false',
                            oninput: (e) => set(e.target.value, true) });
  }
  return el('label', { class: 'field' + (prop.kind === 'multiline' ? ' top' : '') }, el('span', { title: prop.key }, prop.label), input);
}

function renderPanel() {
  const panel = $('#props');
  panel.replaceChildren();
  const n = (selected && nodeById(selected)) || doc.root;
  const spec = specOf(n);
  panel.append(el('div', { class: 'title' }, el('b', {}, spec ? spec.title : n.type), el('code', {}, n.type)));
  if (n !== doc.root) {
    panel.append(el('div', { class: 'actions' },
      el('button', { onclick: () => act('up'), title: 'Alt+↑' }, '↑'), el('button', { onclick: () => act('down'), title: 'Alt+↓' }, '↓'),
      el('button', { onclick: () => act('duplicate'), title: 'Ctrl+D' }, 'Duplicate'),
      el('button', { onclick: () => act('wrap-row') }, 'Wrap in row'), el('button', { onclick: () => act('wrap-column') }, 'Wrap in column'),
      el('button', { onclick: () => act('delete'), title: 'Del' }, 'Delete')));
  }
  if (spec && spec.note) panel.append(el('p', { class: 'note' }, spec.note));
  if (spec) for (const prop of spec.props) panel.append(field(prop, n));
  if (spec && spec.state) {
    const f = names.get(n.id);
    const parts = (spec.state === 'range' ? ['_low', '_high'] : spec.values || ['']).map((x) => `s->${f}${x}`);
    const where = parts.length > 1 ? `Its values live in ${parts.join(' and ')}.` : `Its value lives in ${parts[0]}.`;
    panel.append(el('p', { class: 'note' }, spec.stateNote ? `${where} ${spec.stateNote}` : where));
  }
  if (n === doc.root) {
    panel.append(el('h3', {}, 'Design'));
    const name = el('input', { type: 'text', value: doc.name || '', placeholder: baseName(), spellcheck: 'false',
                               oninput: (e) => { const ok = !e.target.value || isIdent(e.target.value); e.target.classList.toggle('bad', !ok); if (ok) { doc.name = e.target.value || undefined; changed({ keepPanel: true, typing: true }); } } });
    panel.append(el('label', { class: 'field' }, el('span', {}, 'C prefix'), name));
    panel.append(el('p', { class: 'note' }, 'The generated header declares a state struct <prefix>_ui and the functions <prefix>_ui_init and <prefix>_ui_build.'));
  }
}

function syncPresetSelect(w, h) {
  const sel = $('#preset');
  if (!sel) return;
  const m = matchPreset(w, h);
  sel.value = m ? m.id : '';
}

function applyPreviewPreset(id) {
  if (!doc) return false;
  const p = findPresetById(id);
  if (!p) return false;
  doc.preview.width = p.width;
  doc.preview.height = p.height;
  $('#pw').value = p.width;
  $('#ph').value = p.height;
  syncPresetSelect(p.width, p.height);
  applyPreviewSettings();
  changed({ keepPanel: true });
  return true;
}

function syncToolbar() {
  const p = doc.preview, { w, h } = previewSize();
  $('#pw').value = w; $('#ph').value = h;
  syncPresetSelect(w, h);
  $('#theme').value = p.theme === 'dark' ? 'dark' : 'light';
  $('#accent').value = ACCENTS.includes(p.accent) ? p.accent : 'neutral';
}

function bindToolbar() {
  const presetSel = $('#preset');
  if (presetSel) {
    presetSel.append(el('option', { value: '' }, 'Custom'), ...PREVIEW_PRESETS.map((p) => el('option', { value: p.id }, presetLabel(p))));
    presetSel.addEventListener('change', (e) => { if (e.target.value) applyPreviewPreset(e.target.value); });
  }
  $('#accent').append(...ACCENTS.map((a) => el('option', { value: a }, a)));
  document.querySelectorAll('[data-mode]').forEach((b) => b.addEventListener('click', () => setMode(b.dataset.mode)));
  const setPreview = (k, v, typing) => { doc.preview[k] = v; applyPreviewSettings(); changed({ keepPanel: true, typing }); };
  $('#pw').addEventListener('input', (e) => {
    if (+e.target.value >= MIN_PREVIEW_W) {
      const w = clampSize(e.target.value, MIN_PREVIEW_W, MAX_PREVIEW_W);
      e.target.value = w;
      setPreview('width', w, true);
      syncPresetSelect(previewSize().w, previewSize().h);
    }
  });
  $('#ph').addEventListener('input', (e) => {
    if (+e.target.value >= MIN_PREVIEW_H) {
      const h = clampSize(e.target.value, MIN_PREVIEW_H, MAX_PREVIEW_H);
      e.target.value = h;
      setPreview('height', h, true);
      syncPresetSelect(previewSize().w, previewSize().h);
    }
  });
  $('#theme').addEventListener('change', (e) => setPreview('theme', e.target.value));
  $('#accent').addEventListener('change', (e) => setPreview('accent', e.target.value));
  $('#gen').addEventListener('click', () => host.postMessage({ type: 'generate' }));
  $('#zoom').addEventListener('change', (e) => { zoomSetting = e.target.value; if (doc) applyZoom(); });
  new ResizeObserver(() => { if (doc && zoomSetting === 'fit') applyZoom(); }).observe($('#stage'));
  document.querySelectorAll('[data-tab]').forEach((b) => b.addEventListener('click', () => {
    document.querySelectorAll('[data-tab]').forEach((k) => k.classList.toggle('on', k === b));
    $('#props').hidden = b.dataset.tab !== 'props';
    $('#code-pane').hidden = b.dataset.tab !== 'code';
  }));
  document.querySelectorAll('[data-code-scope]').forEach((b) => {
    b.classList.toggle('on', b.dataset.codeScope === codeScope);
    b.addEventListener('click', () => setCodeScope(b.dataset.codeScope));
  });
  $('#copy-h')?.addEventListener('click', () => copyCode('h'));
  $('#copy-c')?.addEventListener('click', () => copyCode('c'));
  $('#copy-all')?.addEventListener('click', () => copyCode('all'));
}

// ---------------------------------------------------------------- start

window.addEventListener('message', (e) => {
  const m = e.data;
  if (m && m.type === 'load') load(m.text, m.fileName);
});

async function loadCjkFont() {
  const url = document.body.dataset.font;
  if (!url || !x.inst_add_font_fallback) return;
  try {
    const res = await fetch(url);
    if (!res.ok) return;
    const bytes = new Uint8Array(await res.arrayBuffer());
    const ptr = x.web_alloc(bytes.length);
    if (!ptr) return;
    new Uint8Array(mod.memory().buffer, ptr, bytes.length).set(bytes);
    x.inst_add_font_fallback(inst, ptr, bytes.length);
    x.web_free(ptr);
  } catch (e) {
    console.warn('CUI Designer: CJK font fallback unavailable', e);
  }
}

async function main() {
  initLayout(prefs, savePrefs);
  initPaletteControls();
  initOutlineControls();
  renderPalette();
  bindToolbar();
  try {
    mod = await loadModule(document.body.dataset.wasm);
  } catch (e) {
    status(`<b>The preview did not load</b>: ${esc(e.message)}. Run npm run build to build media/designer.wasm.`);
    host.postMessage({ type: 'error', message: 'CUI Designer: ' + e.message });
    return;
  }
  x = mod.exports;
  const icons = $('#icons');
  for (let i = 0; i < x.dsg_icon_count(); i++) {
    const p = x.dsg_icon_name(i);
    const u8 = new Uint8Array(mod.memory().buffer);
    let end = p; while (u8[end]) end++;
    icons.append(el('option', { value: new TextDecoder().decode(u8.subarray(p, end)) }));
  }
  inst = x.inst_new(0, 480, 360, window.devicePixelRatio || 1, 0, -1, 0);
  await loadCjkFont();
  bindOverlay();
  bindCanvas();
  status(hint());
  // for tests and the console: the document, the module and a node's rectangle
  window.cuiDesigner = { get doc() { return doc; }, mod, inst, rect: (id) => rectOf(nodeById(id)), select, setMode, setPaletteFilter, setOutlineFilter, applyPreviewPreset, setCodeScope, frame: () => frame(performance.now()) };
  if (doc) { applyPreviewSettings(); sendToPreview(); }
  host.postMessage({ type: 'ready' });
}
main();
