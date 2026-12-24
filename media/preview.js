// The live WebAssembly preview: module/instance lifecycle, zoom, rendering,
// geometry (rectangles, hit testing, drop targets) and the selection overlay.
import { loadModule } from './runtime.js';
import { ctx, $, el, esc, status, withStrings, propText } from './ctx.js';
import { specOf, isContainer, label } from './model.js';

export const previewSize = () => ({
  w: ctx.clampSize(ctx.doc.preview.width || 480, ctx.MIN_PREVIEW_W, ctx.MAX_PREVIEW_W),
  h: ctx.clampSize(ctx.doc.preview.height || 360, ctx.MIN_PREVIEW_H, ctx.MAX_PREVIEW_H),
});

// Zoom is the viewer's, not the design's: "fit" shrinks a large preview to the stage, never enlarges it.
export function applyZoom() {
  const { w, h } = previewSize(), st = $('#stage');
  // The pop-up Try it window always shows the design at its true 1:1 size.
  ctx.zoom = ctx.mode === 'test' ? 1 : ctx.zoomSetting === 'fit'
    ? Math.max(0.1, Math.min(1, (st.clientWidth - 48) / w, (st.clientHeight - 48) / h))
    : +ctx.zoomSetting;
  Object.assign($('#frame').style, { width: w + 'px', height: h + 'px', transform: ctx.zoom === 1 ? '' : `scale(${ctx.zoom})` });
  $('#sizer').style.width = w * ctx.zoom + 'px';
  $('#sizer').style.height = h * ctx.zoom + 'px';
  // Crisp rasterizes at the zoomed size; Smooth supersamples to at least 1x when zoomed out.
  const rasterZoom = ctx.renderMode === 'smooth' ? Math.max(ctx.zoom, 1) : ctx.zoom;
  if (ctx.inst) { ctx.x.inst_resize(ctx.inst, w, h, (window.devicePixelRatio || 1) * rasterZoom); poke(); }
}

export function applyPreviewSettings() {
  const { w, h } = previewSize();
  const c = $('#canvas');
  c.style.width = w + 'px'; c.style.height = h + 'px';
  applyZoom();
  ctx.x.inst_set_theme(ctx.inst, ctx.doc.preview.theme === 'dark' ? 1 : 0);
  ctx.x.inst_set_accent(ctx.inst, Math.max(0, ctx.ACCENTS.indexOf(ctx.doc.preview.accent || 'neutral')));
  poke();
}

export function tellSelection() {
  if (!ctx.x) return;
  ctx.x.dsg_set_selected(ctx.selected ? ctx.order.findIndex((n) => n.id === ctx.selected) : -1);
  poke();
}

export function sendToPreview() {
  if (!ctx.x) return;
  ctx.x.dsg_reset();
  ctx.order.forEach((n) => {
    const p = ctx.parentOf.get(n.id);
    const parentIndex = p ? ctx.order.indexOf(p) : -1;
    const i = withStrings([n.type], (t) => ctx.x.dsg_add(t, parentIndex));
    for (const [k, v] of Object.entries(n.props)) if (k !== 'bind') withStrings([k, propText(v)], (a, b) => ctx.x.dsg_set(i, a, b));
    if (ctx.names.has(n.id)) withStrings(['bind', ctx.names.get(n.id)], (a, b) => ctx.x.dsg_set(i, a, b));
  });
  ctx.x.dsg_commit();
  tellSelection();
  poke();
}

export function poke() { ctx.dirty = true; if (!ctx.raf) ctx.raf = requestAnimationFrame(frame); }
setInterval(() => { if (ctx.wakeAt && performance.now() >= ctx.wakeAt) poke(); }, 50);

export function frame(now) {
  ctx.raf = 0;
  if (!ctx.inst) return;
  const dt = ctx.lastT ? Math.min((now - ctx.lastT) / 1000, 0.25) : 1 / 60;
  ctx.lastT = now;
  ctx.dirty = false;
  ctx.x.inst_frame(ctx.inst, dt, 1);
  const px = modPixels(), c = $('#canvas');
  if (c.width !== px.w || c.height !== px.h) { c.width = px.w; c.height = px.h; }
  c.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(px.data), px.w, px.h), 0, 0);
  if (ctx.mode === 'test') {
    c.style.cursor = ctx.CURSORS[ctx.x.inst_cursor(ctx.inst)] || 'default';
    for (let e; (e = ctx.x.dsg_take_event()) >= 0;) reportEvent(ctx.order[e]);
  } else {
    while (ctx.x.dsg_take_event() >= 0) { /* design mode: suppress preview events */ }
    if (ctx.doc && ctx.lastOverlayPt) {
      const [px2, py] = ctx.lastOverlayPt;
      if (ctx.drag && ctx.drag.active) ctx.dropHint = dropAt(px2, py, ctx.drag.node);
      else if (!ctx.drag) { const h = hit(px2, py, false); ctx.hovered = h ? h.id : null; }
    }
  }
  drawOverlay();
  const animating = !!ctx.x.inst_needs_redraw(ctx.inst);
  const w = ctx.x.inst_next_wakeup(ctx.inst);
  ctx.wakeAt = w >= 0 ? now + w * 1000 : 0;
  if (animating || ctx.dirty) ctx.raf = requestAnimationFrame(frame); else ctx.lastT = 0;
}

const modPixels = () => {
  const p = ctx.x.inst_pixels(ctx.inst), w = ctx.x.inst_pixel_width(ctx.inst), h = ctx.x.inst_pixel_height(ctx.inst);
  return { w, h, data: new Uint8ClampedArray(ctx.mod.memory().buffer, p, w * h * 4) };
};

export function rectOf(n) {
  const i = ctx.order.indexOf(n);
  const p = i >= 0 ? ctx.x.dsg_rect(i) : 0;
  if (!p) return null;
  const f = new Float32Array(ctx.mod.memory().buffer, p, 4);
  return { x: f[0], y: f[1], w: f[2], h: f[3] };
}

export function clipRect(a, b) {
  const x0 = Math.max(a.x, b.x), y0 = Math.max(a.y, b.y);
  const x1 = Math.min(a.x + a.w, b.x + b.w), y1 = Math.min(a.y + a.h, b.y + b.h);
  return x1 > x0 && y1 > y0 ? { x: x0, y: y0, w: x1 - x0, h: y1 - y0 } : null;
}
export function scrollClipOf(n, includeSelf = false) {
  let clip = null;
  for (let cur = n, p = includeSelf ? n : ctx.parentOf.get(n.id); p; cur = p, p = ctx.parentOf.get(cur.id)) {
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
export function visibleRectOf(n) {
  const r = rectOf(n);
  if (!r) return null;
  const clip = scrollClipOf(n, false);
  if (clip === false) return null;
  return clip ? clipRect(r, clip) : r;
}

function box(r, cls, tag) {
  const b = el('div', { class: 'box ' + cls });
  Object.assign(b.style, { left: r.x + 'px', top: r.y + 'px', width: Math.max(r.w, 1) + 'px', height: Math.max(r.h, 1) + 'px' });
  if (tag) { b.append(el('span', { class: 'tag' }, tag)); if (r.y < 22) b.classList.add('tag-below'); }
  return b;
}
export function drawOverlay() {
  const o = $('#overlay');
  o.replaceChildren();
  for (const n of ctx.order) {
    if (isContainer(n) && n.children.length === 0) { const r = visibleRectOf(n); if (r) o.append(box(r, 'empty')); }
  }
  if (ctx.dropHint) {
    const r = visibleRectOf(ctx.dropHint.parent);
    if (r) o.append(box(r, 'target'));
    const clip = scrollClipOf(ctx.dropHint.parent, true);
    const l = clip === false ? null : clip ? clipRect(ctx.dropHint.line, clip) : ctx.dropHint.line;
    if (l) {
      const d = el('div', { class: 'drop' });
      Object.assign(d.style, { left: l.x + 'px', top: l.y + 'px', width: l.w + 'px', height: l.h + 'px' });
      o.append(d);
    }
  }
  const h = ctx.hovered && ctx.hovered !== ctx.selected && nodeById(ctx.hovered);
  if (h) { const r = visibleRectOf(h); if (r) o.append(box(r, 'hover')); }
  const s = ctx.selected && nodeById(ctx.selected);
  if (s) { const r = visibleRectOf(s); if (r) o.append(box(r, 'sel', label(s))); }
}
const nodeById = (id) => ctx.order.find((n) => n.id === id) || null;

const pointIn = (r, px, py) => r && px >= r.x && px <= r.x + r.w && py >= r.y && py <= r.y + r.h;

// The deepest node under the point (only containers when `containers`), skipping `skip` and what is inside it.
// While a dialog or sheet is open it covers the rest, so only what is in it can be hit;
// a click on the dimmed window around it selects the dialog.
export function hit(px, py, containers, skip) {
  const top = openModal(), root = top || ctx.doc.root;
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
export function openModal() {
  let top = null;
  ctx.order.forEach((n, i) => { if (specOf(n) && (specOf(n).modal || (specOf(n).popover && specOf(n).container)) && ctx.x.dsg_shown(i)) top = n; });
  return top;
}

const axisOf = (n) => ctx.HORIZ_CONTAINERS.has(n.type) || (n.type === 'card' && n.props.dir === 'row') || (n.type === 'split' && !n.props.vertical) ? 'x'
  : n.type === 'grid' ? 'grid' : 'y';

// Where a drop at the point would go: the container and the index among its children.
export function dropAt(px, py, moving) {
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

export const overlayPos = (e) => toPoints($('#overlay'), e);
// Client pixels to preview points, by the size the element really has on screen: the
// zoom here and any scaling around the page (the webview's own zoom) both count.
export function toPoints(elem, e) {
  const r = elem.getBoundingClientRect(), k = r.width / elem.offsetWidth || 1;
  return [(e.clientX - r.left) / k, (e.clientY - r.top) / k];
}

export function forwardWheel(elem, e) {
  if (!ctx.inst) return;
  const k = e.deltaMode === 1 ? 1 : e.deltaMode === 2 ? 10 : 1 / 100;
  let dx = -e.deltaX * k, dy = -e.deltaY * k;
  if (e.shiftKey && !e.deltaX) { dx = dy; dy = 0; }
  const [px, py] = toPoints(elem, e);
  ctx.x.inst_mouse_move(ctx.inst, px, py);
  ctx.x.inst_scroll(ctx.inst, dx, dy);
  // Build without painting so inst_scroll_consumed reports whether a scrollable
  // area inside the scene took the wheel; otherwise let #stage scroll.
  ctx.x.inst_frame(ctx.inst, 0, 0);
  const consumed = !!ctx.x.inst_scroll_consumed(ctx.inst);
  if (ctx.mode === 'design') {
    while (ctx.x.dsg_take_event() >= 0) { /* design mode: suppress preview events */ }
    ctx.x.inst_mouse_leave(ctx.inst);
  }
  if (consumed) e.preventDefault();
  poke();
}

export function reportEvent(n) {
  if (!n || specOf(n).modal) return;   // a dialog opening or closing: the button that did it says so
  const p = n.props, ev = (specOf(n).props || []).find((x) => x.event), key = ev ? ev.key : 'on_change';
  const did = [];
  if (p.opens) did.push(`opens <b>${esc(p.opens)}</b>`);
  if (p.closes) did.push(`closes <b>${esc(p.closes)}</b>`);
  if (p[key] && ctx.isIdent(p[key])) did.push(`would call <b>${esc(p[key])}(ui, s)</b> in the compiled app`);
  status(`${esc(label(n))}: ${key.slice(3)} → ${did.length ? did.join(', ') : `nothing yet (set “${key.replace('_', ' ')}” to call a function)`}`);
}

export const hint = () => 'Drag components from the palette onto the preview, or click one to add it. <b>T</b> tries the UI (<b>D</b> or <b>Esc</b> returns), <b>/</b> filters palette, <b>Ctrl+F</b> filters outline, <b>Del</b> deletes, <b>Alt+↑/↓</b> moves, <b>Ctrl+D</b> duplicates, <b>Esc</b> selects the parent.';

export function setMode(m) {
  const testing = m === 'test';
  ctx.mode = m;
  ctx.lastOverlayPt = null;
  document.body.classList.toggle('test', testing);
  document.querySelectorAll('[data-mode]').forEach((b) => b.classList.toggle('on', b.dataset.mode === m));
  // Move the live preview into the floating window and back; no second WASM instance is created.
  const dlg = $('#try-dialog'), sizer = $('#sizer');
  if (dlg && sizer) {
    if (testing) {
      $('#try-stage').append(sizer);
      dlg.hidden = false;
      applyZoom();
      const { w } = previewSize();
      dlg.style.width = Math.min((window.innerWidth || 1400) - 16, w + 24) + 'px';
      const vw = window.innerWidth || 1400, vh = window.innerHeight || 900;
      const dw = dlg.offsetWidth || 0, dh = dlg.offsetHeight || 0;
      const saved = ctx.prefs.tryWin;
      const x = saved ? Math.max(0, Math.min(vw - dw, saved.x)) : Math.max(8, Math.round((vw - dw) / 2));
      const y = saved ? Math.max(0, Math.min(vh - dh, saved.y)) : Math.max(8, Math.round((vh - dh) / 2));
      dlg.style.left = x + 'px'; dlg.style.top = y + 'px';
    } else {
      dlg.hidden = true;
      $('#stage').append(sizer);
      applyZoom();
    }
  }
  ctx.x.dsg_set_design_mode(testing ? 0 : 1);
  ctx.x.inst_mouse_leave(ctx.inst);
  if (testing) { $('#canvas').focus(); status('Try it: click and type in the pop-up. Events are reported here; your main.c handlers run in the compiled app.'); }
  else { $('#canvas').style.cursor = 'default'; $('#canvas').blur(); status(hint()); sendToPreview(); }
  poke();
}

function cjkBadge(ok, detail) {
  const b = $('#cjk-badge');
  if (!b) return;
  b.textContent = ok ? 'CJK ✓' : 'CJK ✗';
  b.className = ok ? 'ok' : 'bad';
  b.title = ok ? 'CJK font fallback active' : `CJK font fallback unavailable (${detail}); run npm run font`;
}

async function loadCjkFont() {
  const url = document.body.dataset.font;
  if (!url || !ctx.x.inst_add_font_fallback) { cjkBadge(false, 'unsupported host'); return; }
  try {
    const res = await fetch(url);
    if (!res.ok) { cjkBadge(false, `HTTP ${res.status}`); return; }
    const bytes = new Uint8Array(await res.arrayBuffer());
    const ptr = ctx.x.web_alloc(bytes.length);
    if (!ptr) { cjkBadge(false, 'out of memory'); return; }
    new Uint8Array(ctx.mod.memory().buffer, ptr, bytes.length).set(bytes);
    ctx.x.inst_add_font_fallback(ctx.inst, ptr, bytes.length);
    ctx.x.web_free(ptr);
    cjkBadge(true);
  } catch (e) {
    cjkBadge(false, e.message || String(e));
    console.warn('CUI Designer: CJK font fallback unavailable', e);
  }
}

export async function initPreview() {
  try {
    ctx.mod = await loadModule(document.body.dataset.wasm);
  } catch (e) {
    status(`<b>The preview did not load</b>: ${esc(e.message)}. Run npm run build to build media/designer.wasm.`);
    ctx.host.postMessage({ type: 'error', message: 'CUI Designer: ' + e.message });
    return false;
  }
  ctx.x = ctx.mod.exports;
  const icons = $('#icons');
  for (let i = 0; i < ctx.x.dsg_icon_count(); i++) {
    const p = ctx.x.dsg_icon_name(i);
    const u8 = new Uint8Array(ctx.mod.memory().buffer);
    let end = p; while (u8[end]) end++;
    icons.append(el('option', { value: new TextDecoder().decode(u8.subarray(p, end)) }));
  }
  ctx.inst = ctx.x.inst_new(0, 480, 360, window.devicePixelRatio || 1, 0, -1, 0);
  await loadCjkFont();
  return true;
}
