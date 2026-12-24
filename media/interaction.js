// Pointer, keyboard and toolbar input: drag and drop, design-mode shortcuts,
// test-mode input forwarding, and the toolbar / code-tab controls.
import { ctx, $, el } from './ctx.js';
import { newNode, insertNode, removeNode, clone, insertionPoint, label, act, nodeById } from './model.js';
import { overlayPos, toPoints, dropAt, hit, drawOverlay, forwardWheel, setMode, applyZoom, applyPreviewSettings, previewSize } from './preview.js';
import { copyCode, setCodeScope } from './panels.js';

const mods = (e) => (e.shiftKey ? 1 : 0) | (e.ctrlKey ? 2 : 0) | (e.altKey ? 4 : 0) | (e.metaKey ? 8 : 0);
function testKey(e, down) {
  const k = ctx.KEYS[e.code];
  if (k) ctx.x.inst_key(ctx.inst, k, down, mods(e));
  if (down && e.key.length >= 1 && [...e.key].length === 1 && !e.ctrlKey && !e.metaKey) ctx.mod.text(ctx.inst, e.key);
  if (k || (down && e.key.length === 1)) e.preventDefault();
  ctx.hooks.poke();
}

// ---------------------------------------------------------------- drag and drop

export function startDrag(e, what) {
  ctx.drag = { ...what, x0: e.clientX, y0: e.clientY, active: false };
  e.preventDefault();
}
window.addEventListener('pointermove', (e) => {
  if (!ctx.drag) return;
  if (!ctx.drag.active && Math.hypot(e.clientX - ctx.drag.x0, e.clientY - ctx.drag.y0) < 4) return;
  ctx.drag.active = true;
  const g = $('#ghost');
  g.hidden = false;
  g.textContent = ctx.drag.type ? ctx.byType[ctx.drag.type].title : label(ctx.drag.node);
  g.style.left = e.clientX + 'px'; g.style.top = e.clientY + 'px';
  const r = $('#overlay').getBoundingClientRect();
  if (e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom) {
    const [px, py] = overlayPos(e);
    ctx.lastOverlayPt = [px, py];
    ctx.dropHint = dropAt(px, py, ctx.drag.node);
  } else { ctx.lastOverlayPt = null; ctx.dropHint = null; }
  drawOverlay();
});
window.addEventListener('pointerup', () => {
  if (!ctx.drag) return;
  const d = ctx.drag, hint = ctx.dropHint;
  ctx.drag = null; ctx.dropHint = null; $('#ghost').hidden = true;
  if (!d.active) {   // a click
    if (d.type) { const n = newNode(d.type), ip = insertionPoint(); insertNode(n, ip.parent, ip.at); ctx.selected = n.id; ctx.hooks.changed(); }
    drawOverlay();
    return;
  }
  if (!hint) { drawOverlay(); return; }
  if (d.type) {
    const n = newNode(d.type);
    insertNode(n, hint.parent, hint.at);
    ctx.selected = n.id;
  } else {
    const n = d.node, old = ctx.parentOf.get(n.id);
    let at = hint.at;
    if (old === hint.parent && old.children.indexOf(n) < at) at--;
    removeNode(n);
    insertNode(n, hint.parent, at);
    ctx.selected = n.id;
  }
  ctx.hooks.changed();
});

// ---------------------------------------------------------------- design mode input

export function bindOverlay() {
  const o = $('#overlay');
  o.addEventListener('pointermove', (e) => {
    const [px, py] = overlayPos(e);
    ctx.lastOverlayPt = [px, py];
    if (ctx.drag) return;
    const h = hit(px, py, false);
    const id = h ? h.id : null;
    if (id !== ctx.hovered) { ctx.hovered = id; drawOverlay(); }
  });
  o.addEventListener('pointerleave', () => { ctx.lastOverlayPt = null; if (ctx.hovered) { ctx.hovered = null; drawOverlay(); } });
  o.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    const [px, py] = overlayPos(e);
    ctx.lastOverlayPt = [px, py];
    const n = hit(px, py, false) || ctx.doc.root;
    ctx.hooks.select(n.id);
    if (n !== ctx.doc.root) startDrag(e, { node: n });
  });
  o.addEventListener('wheel', (e) => {
    if (ctx.mode !== 'design') return;
    ctx.lastOverlayPt = overlayPos(e);
    forwardWheel(o, e);
  }, { passive: false });
}

document.addEventListener('keydown', (e) => {
  const t = e.target;
  if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT')) return;
  if (ctx.mode === 'test') {
    // Esc always returns; D returns only when the preview isn't taking text input.
    const leave = e.key === 'Escape' || (e.key.toLowerCase() === 'd' && !e.ctrlKey && !e.metaKey && !e.altKey && t !== $('#canvas'));
    if (leave) { e.preventDefault(); setMode('design'); return; }
    if (t === $('#canvas')) testKey(e, 1);
    return;
  }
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
  const s = ctx.selected && nodeById(ctx.selected);
  if (!s) return;
  if ((e.key === 'Delete' || e.key === 'Backspace') && s !== ctx.doc.root) { e.preventDefault(); act('delete'); }
  else if (e.key === 'ArrowUp' && e.altKey) { e.preventDefault(); act('up'); }
  else if (e.key === 'ArrowDown' && e.altKey) { e.preventDefault(); act('down'); }
  else if (e.key === 'd' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); act('duplicate'); }
  else if (e.key === 'Escape') { const p = ctx.parentOf.get(s.id); if (p) ctx.hooks.select(p.id); }
});
document.addEventListener('keyup', (e) => { if (ctx.mode === 'test' && e.target === $('#canvas')) testKey(e, 0); });

// ---------------------------------------------------------------- test mode input

export function bindCanvas() {
  const c = $('#canvas');
  const pos = (e) => toPoints(c, e);
  const button = (e) => e.button === 2 ? 1 : e.button === 1 ? 2 : 0;
  c.addEventListener('pointermove', (e) => { if (ctx.mode !== 'test') return; ctx.x.inst_mouse_move(ctx.inst, ...pos(e)); ctx.hooks.poke(); });
  c.addEventListener('pointerdown', (e) => {
    if (ctx.mode !== 'test') return;
    c.focus({ preventScroll: true });
    try { c.setPointerCapture(e.pointerId); } catch (err) { /* synthetic pointer */ }
    ctx.x.inst_mouse_move(ctx.inst, ...pos(e)); ctx.x.inst_mouse_button(ctx.inst, button(e), 1); ctx.hooks.poke(); e.preventDefault();
  });
  c.addEventListener('pointerup', (e) => { if (ctx.mode !== 'test') return; ctx.x.inst_mouse_move(ctx.inst, ...pos(e)); ctx.x.inst_mouse_button(ctx.inst, button(e), 0); ctx.hooks.poke(); });
  c.addEventListener('pointerleave', () => { ctx.x.inst_mouse_leave(ctx.inst); ctx.hooks.poke(); });
  c.addEventListener('wheel', (e) => {
    if (ctx.mode !== 'test') return;
    forwardWheel(c, e);
  }, { passive: false });
  c.addEventListener('paste', (e) => {
    if (ctx.mode !== 'test') return;
    ctx.mod.setClipboardCache(e.clipboardData?.getData('text/plain') ?? '');
    ctx.x.inst_key(ctx.inst, ctx.KEYS.KeyV, 1, 2); ctx.x.inst_key(ctx.inst, ctx.KEYS.KeyV, 0, 2); ctx.hooks.poke(); e.preventDefault();
  });
  c.addEventListener('focus', () => { ctx.x.inst_focus(ctx.inst, 1); ctx.hooks.poke(); });
  c.addEventListener('blur', () => { for (const k of Object.values(ctx.KEYS)) ctx.x.inst_key(ctx.inst, k, 0, 0); ctx.x.inst_focus(ctx.inst, 0); ctx.hooks.poke(); });
  c.addEventListener('contextmenu', (e) => e.preventDefault());
}

// ---------------------------------------------------------------- Try it window

function bindTryWindow() {
  const dlg = $('#try-dialog'), head = dlg?.querySelector('.try-head');
  if (!dlg || !head) return;
  let move = null;
  head.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || e.target.closest('button')) return;
    const r = dlg.getBoundingClientRect();
    move = { x0: e.clientX, y0: e.clientY, left: r.left, top: r.top };
    try { head.setPointerCapture(e.pointerId); } catch { /* synthetic pointer */ }
    e.preventDefault();
  });
  const onMove = (e) => {
    if (!move) return;
    const vw = window.innerWidth || 1400, vh = window.innerHeight || 900;
    const x = Math.max(0, Math.min(Math.max(0, vw - dlg.offsetWidth), move.left + e.clientX - move.x0));
    const y = Math.max(0, Math.min(Math.max(0, vh - dlg.offsetHeight), move.top + e.clientY - move.y0));
    dlg.style.left = x + 'px'; dlg.style.top = y + 'px';
    ctx.prefs.tryWin = { x: Math.round(x), y: Math.round(y) };
  };
  head.addEventListener('pointermove', onMove);
  const onUp = () => { if (move) { move = null; ctx.savePrefs(); } };
  head.addEventListener('pointerup', onUp);
  head.addEventListener('pointercancel', onUp);
}

// ---------------------------------------------------------------- toolbar

function syncPresetSelect(w, h) {
  const sel = $('#preset');
  if (!sel) return;
  const m = ctx.matchPreset(w, h);
  sel.value = m ? m.id : '';
}

export function applyPreviewPreset(id) {
  if (!ctx.doc) return false;
  const p = ctx.findPresetById(id);
  if (!p) return false;
  ctx.doc.preview.width = p.width;
  ctx.doc.preview.height = p.height;
  $('#pw').value = p.width;
  $('#ph').value = p.height;
  syncPresetSelect(p.width, p.height);
  applyPreviewSettings();
  ctx.hooks.changed({ keepPanel: true });
  return true;
}

export function syncToolbar() {
  const p = ctx.doc.preview, { w, h } = previewSize();
  $('#pw').value = w; $('#ph').value = h;
  syncPresetSelect(w, h);
  $('#theme').value = p.theme === 'dark' ? 'dark' : 'light';
  $('#accent').value = ctx.ACCENTS.includes(p.accent) ? p.accent : 'neutral';
}

export function bindToolbar() {
  const presetSel = $('#preset');
  if (presetSel) {
    presetSel.append(el('option', { value: '' }, 'Custom'), ...ctx.PREVIEW_PRESETS.map((p) => el('option', { value: p.id }, ctx.presetLabel(p))));
    presetSel.addEventListener('change', (e) => { if (e.target.value) applyPreviewPreset(e.target.value); });
  }
  $('#accent').append(...ctx.ACCENTS.map((a) => el('option', { value: a }, a)));
  document.querySelectorAll('[data-mode]').forEach((b) => b.addEventListener('click', () => setMode(b.dataset.mode)));
  $('#try-close')?.addEventListener('click', () => setMode('design'));
  bindTryWindow();
  const setPreview = (k, v, typing) => { ctx.doc.preview[k] = v; applyPreviewSettings(); ctx.hooks.changed({ keepPanel: true, typing }); };
  $('#pw').addEventListener('input', (e) => {
    if (+e.target.value >= ctx.MIN_PREVIEW_W) {
      const w = ctx.clampSize(e.target.value, ctx.MIN_PREVIEW_W, ctx.MAX_PREVIEW_W);
      e.target.value = w;
      setPreview('width', w, true);
      syncPresetSelect(previewSize().w, previewSize().h);
    }
  });
  $('#ph').addEventListener('input', (e) => {
    if (+e.target.value >= ctx.MIN_PREVIEW_H) {
      const h = ctx.clampSize(e.target.value, ctx.MIN_PREVIEW_H, ctx.MAX_PREVIEW_H);
      e.target.value = h;
      setPreview('height', h, true);
      syncPresetSelect(previewSize().w, previewSize().h);
    }
  });
  $('#theme').addEventListener('change', (e) => setPreview('theme', e.target.value));
  $('#accent').addEventListener('change', (e) => setPreview('accent', e.target.value));
  $('#gen').addEventListener('click', () => ctx.host.postMessage({ type: 'generate' }));
  $('#zoom').value = ctx.zoomSetting;
  $('#zoom').addEventListener('change', (e) => {
    ctx.zoomSetting = e.target.value;
    ctx.prefs.zoom = ctx.zoomSetting;
    ctx.savePrefs();
    if (ctx.doc) applyZoom();
  });
  const renderSel = $('#render');
  if (renderSel) {
    renderSel.value = ctx.renderMode;
    renderSel.addEventListener('change', (e) => {
      ctx.renderMode = e.target.value;
      ctx.prefs.renderMode = ctx.renderMode;
      ctx.savePrefs();
      if (ctx.doc) applyZoom();
    });
  }
  const onResize = () => { if (ctx.doc && ctx.zoomSetting === 'fit') applyZoom(); };
  new ResizeObserver(onResize).observe($('#stage'));
  if ($('#try-stage')) new ResizeObserver(onResize).observe($('#try-stage'));
  document.querySelectorAll('[data-tab]').forEach((b) => b.addEventListener('click', () => {
    document.querySelectorAll('[data-tab]').forEach((k) => k.classList.toggle('on', k === b));
    $('#props').hidden = b.dataset.tab !== 'props';
    $('#code-pane').hidden = b.dataset.tab !== 'code';
  }));
  document.querySelectorAll('[data-code-scope]').forEach((b) => {
    b.classList.toggle('on', b.dataset.codeScope === ctx.codeScope);
    b.addEventListener('click', () => setCodeScope(b.dataset.codeScope));
  });
  $('#copy-h')?.addEventListener('click', () => copyCode('h'));
  $('#copy-c')?.addEventListener('click', () => copyCode('c'));
  $('#copy-all')?.addEventListener('click', () => copyCode('all'));
}
