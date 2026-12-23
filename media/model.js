// The design document: indexing, node creation, edits and loading.
// Every change goes through changed(), which updates the preview, the panels
// and VS Code's copy of the *.cui.json text.
import { ctx, esc, status } from './ctx.js';

export const nodeById = (id) => ctx.order.find((n) => n.id === id) || null;
export const specOf = (n) => ctx.byType[n.type];
export const isContainer = (n) => !!(specOf(n) && specOf(n).container);
export const baseName = () => ctx.fileName.replace(/\.cui\.json$/i, '').replace(/\.json$/i, '');

export function index() {
  ctx.order = []; ctx.parentOf = new Map();
  ctx.walk(ctx.doc.root, (n, p) => {
    ctx.order.push(n);
    if (p) ctx.parentOf.set(n.id, p);
    n.props ||= {};
    if (specOf(n) && specOf(n).container) n.children ||= [];
  });
  ctx.names = ctx.resolveNames(ctx.doc);
}

export function nextId() {
  let m = 0;
  ctx.walk(ctx.doc.root, (n) => { const k = /^n(\d+)$/.exec(n.id); if (k) m = Math.max(m, +k[1]); });
  return 'n' + (m + 1);
}

export function removeNode(n) {
  const p = ctx.parentOf.get(n.id);
  if (!p) return;
  p.children.splice(p.children.indexOf(n), 1);
}
export function insertNode(n, parent, at) {
  parent.children.splice(Math.max(0, Math.min(at, parent.children.length)), 0, n);
}
export function newNode(type) {
  const spec = ctx.byType[type];
  const n = { id: nextId(), type, props: structuredClone(spec.defaults || {}) };
  if (spec.container) n.children = [];
  return n;
}
export function clone(n) {   // a copy with ids past every id in the document
  let m = +nextId().slice(1) - 1;
  const c = structuredClone(n);
  ctx.walk(c, (k) => { k.id = 'n' + (++m); });
  return c;
}

// Where a new component goes when it is clicked rather than dragged.
export function insertionPoint() {
  const s = ctx.selected && nodeById(ctx.selected);
  if (!s) return { parent: ctx.doc.root, at: ctx.doc.root.children.length };
  if (isContainer(s)) return { parent: s, at: s.children.length };
  const p = ctx.parentOf.get(s.id);
  return { parent: p, at: p.children.indexOf(s) + 1 };
}

export function label(n) {
  const spec = specOf(n), p = n.props;
  const t = p.label || p.text || p.title || p.name || (p.items ? p.items.split('\n')[0] + '…' : '');
  return spec ? spec.title + (t ? ` · ${String(t).slice(0, 24)}` : '') : n.type;
}

export function changed(opts = {}) {
  index();
  ctx.hooks.sendToPreview();
  ctx.hooks.renderOutline();
  if (!opts.keepPanel) ctx.hooks.renderPanel();
  ctx.hooks.renderCode();
  clearTimeout(ctx.postTimer);
  const post = () => ctx.host.postMessage({ type: 'edit', text: JSON.stringify(ctx.doc, null, 2) + '\n' });
  if (opts.typing) ctx.postTimer = setTimeout(post, 300); else post();
}

export function load(text, name) {
  clearTimeout(ctx.postTimer);   // a debounced edit from the previous document must not be posted later
  if (name) ctx.fileName = name;
  let d;
  try { d = text.trim() ? JSON.parse(text) : null; } catch (e) { status(`<b>Invalid JSON</b>: ${esc(e.message)}. Fix it in the text editor (Reopen Editor With… Text Editor).`); return; }
  if (!d || !d.root) d = ctx.newDocument(baseName());
  ctx.doc = d;
  ctx.doc.preview ||= {};
  index();
  if (ctx.selected && !nodeById(ctx.selected)) ctx.selected = null;
  ctx.hooks.syncToolbar();
  if (ctx.inst) { ctx.hooks.applyPreviewSettings(); ctx.hooks.sendToPreview(); }
  ctx.hooks.renderOutline(); ctx.hooks.renderPanel(); ctx.hooks.renderCode();
}

export function act(what) {
  const s = ctx.selected && nodeById(ctx.selected);
  if (!s || s === ctx.doc.root) return;
  const p = ctx.parentOf.get(s.id), i = p.children.indexOf(s);
  if (what === 'delete') { removeNode(s); ctx.selected = (p.children[i] || p.children[i - 1] || p).id; }
  else if (what === 'up' && i > 0) { p.children.splice(i, 1); p.children.splice(i - 1, 0, s); }
  else if (what === 'down' && i < p.children.length - 1) { p.children.splice(i, 1); p.children.splice(i + 1, 0, s); }
  else if (what === 'duplicate') { const c = clone(s); p.children.splice(i + 1, 0, c); ctx.selected = c.id; }
  else if (what === 'wrap-row' || what === 'wrap-column') {
    const w = newNode(what === 'wrap-row' ? 'row' : 'column');
    p.children.splice(i, 1, w);
    w.children.push(s);
  } else return;
  changed();
}
