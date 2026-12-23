// The designer webview entry point: wires the feature modules through ctx.hooks,
// loads the CUI WebAssembly module and exposes the debug/test API.
// Feature modules: ctx.js (shared state), model.js (document), preview.js (WASM
// rendering and geometry), panels.js (palette, outline, inspector), interaction.js
// (input and toolbar). The panel columns themselves are layout.js's.
import { initLayout } from './layout.js';
import { ctx, status } from './ctx.js';
import { changed, load, newNode, insertNode, insertionPoint, act, baseName, nodeById } from './model.js';
import {
  initPreview, sendToPreview, applyPreviewSettings, applyZoom, tellSelection,
  poke, drawOverlay, rectOf, setMode, hint, frame,
} from './preview.js';
import {
  initPaletteControls, renderPalette, setPaletteFilter,
  initOutlineControls, renderOutline, setOutlineFilter, initPropControls,
  renderPanel, renderCode, setCodeScope,
} from './panels.js';
import {
  startDrag, bindOverlay, bindCanvas, bindToolbar, syncToolbar, applyPreviewPreset,
} from './interaction.js';

Object.assign(ctx.hooks, {
  changed, act, newNode, insertNode, insertionPoint, baseName, startDrag,
  sendToPreview, applyPreviewSettings, applyZoom, tellSelection, poke, drawOverlay,
  renderOutline, renderPanel, renderCode, syncToolbar, setCodeScope,
  setMode, setPaletteFilter, setOutlineFilter,
  select(id) {
    if (ctx.selected === id) return;
    ctx.selected = id;
    tellSelection();
    renderOutline(); renderPanel(); drawOverlay();
    if (ctx.codeScope === 'selected') renderCode();
  },
});

window.addEventListener('message', (e) => {
  const m = e.data;
  if (m && m.type === 'load') load(m.text, m.fileName);
});

async function main() {
  initLayout(ctx.prefs, ctx.savePrefs);
  initPaletteControls();
  initOutlineControls();
  initPropControls();
  renderPalette();
  bindToolbar();
  if (!await initPreview()) return;
  bindOverlay();
  bindCanvas();
  status(hint());
  // for tests and the console: the document, the module and a node's rectangle
  window.cuiDesigner = {
    get doc() { return ctx.doc; },
    get mod() { return ctx.mod; },
    get inst() { return ctx.inst; },
    rect: (id) => rectOf(nodeById(id)),
    select: ctx.hooks.select,
    setMode, setPaletteFilter, setOutlineFilter, applyPreviewPreset, setCodeScope,
    frame: () => frame(performance.now()),
  };
  if (ctx.doc) { applyPreviewSettings(); sendToPreview(); }
  ctx.host.postMessage({ type: 'ready' });
}
main();
