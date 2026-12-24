// Shared state and tiny DOM helpers for the designer webview.
// Modules communicate through `ctx` and `ctx.hooks` (wired in designer.js), so
// no module needs to import another feature module at load time.
const { list: COMPONENTS, byType, groups: GROUPS } = window.CuiComponents;
const { filterPalette } = window.CuiPalette;
const { filterOutline } = window.CuiOutline;
const { PREVIEW_PRESETS, presetLabel, findPresetById, matchPreset } = window.CuiPresets;
const { resolveNames, generate, generateNode, newDocument, isIdent, walk } = window.CuiCodegen;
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
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const status = (html) => {
  const s = $('#status');
  if (s) { s.innerHTML = html; s.title = s.textContent || ''; }
  const ev = $('#try-event');
  if (ev) { ev.textContent = s ? s.textContent : html.replace(/<[^>]+>/g, ''); ev.title = ev.textContent; }
};
const propText = (v) => typeof v === 'boolean' ? (v ? 'true' : 'false') : String(v);

// cui_key values (include/cui/cui.h), as web/site/js/preview.js maps them
const KEYS = { Tab: 1, Enter: 2, NumpadEnter: 2, Escape: 3, Backspace: 4, Delete: 5, Space: 6,
  ArrowLeft: 7, ArrowRight: 8, ArrowUp: 9, ArrowDown: 10, Home: 11, End: 12, PageUp: 13, PageDown: 14,
  Minus: 51, Equal: 52, Comma: 53, Period: 54, Slash: 55 };
for (let i = 0; i < 26; i++) KEYS['Key' + String.fromCharCode(65 + i)] = 15 + i;
for (let i = 0; i < 10; i++) { KEYS['Digit' + i] = 41 + i; KEYS['Numpad' + i] = 41 + i; }
const ACCENTS = ['neutral', 'violet', 'blue', 'green', 'amber', 'orange', 'coral', 'rose'];   // cui_accent order
const CURSORS = ['default', 'pointer', 'text', 'ew-resize', 'ns-resize', 'move', 'not-allowed'];
const HORIZ_CONTAINERS = new Set(['row', 'dialog_footer', 'button_group', 'title_bar', 'menu_bar', 'toolbar', 'toolbar_group', 'status_bar', 'dock', 'kanban', 'carousel']);
// Same bounds as the W/H inputs in designer.html.
const MIN_PREVIEW_W = 120, MAX_PREVIEW_W = 4000, MIN_PREVIEW_H = 80, MAX_PREVIEW_H = 4000;
const clampSize = (v, lo, hi) => Math.max(lo, Math.min(hi, Math.round(+v || lo)));

const prefs = { folded: [], ...(window.cuiPrefs || {}) };
const savePrefs = () => host.postMessage({ type: 'prefs', prefs });

export const ctx = {
  COMPONENTS, byType, GROUPS, filterPalette, filterOutline,
  PREVIEW_PRESETS, presetLabel, findPresetById, matchPreset,
  resolveNames, generate, generateNode, newDocument, isIdent, walk, host,
  KEYS, ACCENTS, CURSORS, HORIZ_CONTAINERS,
  MIN_PREVIEW_W, MAX_PREVIEW_W, MIN_PREVIEW_H, MAX_PREVIEW_H, clampSize,
  prefs, savePrefs,
  doc: null,
  fileName: 'screen.cui.json',
  selected: null,
  hovered: null,
  mode: 'design',
  mod: null, x: null, inst: null,
  order: [], parentOf: new Map(), names: new Map(),
  dirty: true, raf: 0, lastT: 0, wakeAt: 0,
  zoomSetting: prefs.zoom || 'fit', zoom: 1,
  renderMode: prefs.renderMode === 'smooth' ? 'smooth' : 'crisp',
  palColumns: prefs.palColumns === 1 ? 1 : 2,
  propQuery: '',
  drag: null, dropHint: null, lastOverlayPt: null,
  postTimer: 0,
  palQuery: '', palGroup: '', palActiveIdx: -1, palVisible: [],
  outlineQuery: '', outlineMatches: [],
  lastCode: null, codeScope: prefs.codeScope === 'selected' ? 'selected' : 'all',
  hooks: {},
};

// Caller frees the allocated C strings.
export function withStrings(strs, fn) {
  const ps = strs.map((s) => ctx.mod.cstr(s));
  try { return fn(...ps); } finally { ps.forEach((p) => ctx.x.web_free(p)); }
}

export { $, el, esc, status, propText };
