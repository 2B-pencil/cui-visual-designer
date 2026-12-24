// Tests scrolling the CUI scene in Design mode and Try it mode, plus scroll-aware
// hit testing and overlay clipping against the real media/designer.js and designer.wasm.
// Run: node --no-warnings test/scroll.test.mjs
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const HERE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);

// Minimal DOM harness matching media/designer.html
class FakeClassList {
  constructor() { this.set = new Set(); }
  add(...cs) { cs.forEach((c) => c && this.set.add(c)); }
  remove(...cs) { cs.forEach((c) => this.set.delete(c)); }
  toggle(c, force) {
    const on = force === undefined ? !this.set.has(c) : !!force;
    if (on) this.set.add(c); else this.set.delete(c);
    return on;
  }
  contains(c) { return this.set.has(c); }
}

class FakeElement {
  constructor(tag, id = '') {
    this.tagName = tag.toUpperCase();
    this.id = id;
    this.children = [];
    this.parentNode = null;
    this.attrs = new Map();
    this.dataset = {};
    this.style = {};
    this.classList = new FakeClassList();
    this.listeners = new Map();
    this.value = '';
    this.checked = false;
    this.hidden = false;
    this._text = '';
    this.innerHTML = '';
    this.width = 0;
    this.height = 0;
    this.clientWidth = 1000;
    this.clientHeight = 700;
    this.offsetWidth = 480;
    this.offsetHeight = 360;
    this._rect = null;
  }
  set className(v) { this.classList.set = new Set(String(v).split(/\s+/).filter(Boolean)); }
  get className() { return [...this.classList.set].join(' '); }
  setAttribute(k, v) {
    this.attrs.set(k, String(v));
    if (k.startsWith('data-')) {
      const camel = k.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
      this.dataset[camel] = String(v);
    }
    if (k === 'id') this.id = String(v);
  }
  getAttribute(k) { return this.attrs.get(k) ?? null; }
  get textContent() { return this._text + this.children.map((c) => c.textContent).join(''); }
  set textContent(v) { this._text = String(v); }
  append(...nodes) {
    for (const n of nodes) {
      if (typeof n === 'string') { this._text += n; continue; }
      if (n.parentNode) n.parentNode.children = n.parentNode.children.filter((x) => x !== n);
      n.parentNode = this;
      this.children.push(n);
    }
  }
  replaceChildren(...nodes) {
    for (const c of this.children) c.parentNode = null;
    this.children = [];
    this._text = '';
    this.append(...nodes);
  }
  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(fn);
  }
  removeEventListener(type, fn) {
    const list = this.listeners.get(type);
    if (list) this.listeners.set(type, list.filter((x) => x !== fn));
  }
  dispatchEvent(ev) {
    ev.target ||= this;
    ev.currentTarget = this;
    ev.defaultPrevented ||= false;
    ev.preventDefault ||= () => { ev.defaultPrevented = true; };
    ev.stopImmediatePropagation ||= () => { ev._stopped = true; };
    for (const fn of [...(this.listeners.get(ev.type) || [])]) {
      fn(ev);
      if (ev._stopped) break;
    }
    return !ev.defaultPrevented;
  }
  closest(sel) {
    for (let cur = this; cur; cur = cur.parentNode) if (matches(cur, sel)) return cur;
    return null;
  }
  querySelectorAll(sel) {
    const out = [];
    const direct = sel.startsWith(':scope > ');
    const actual = direct ? sel.slice(':scope > '.length) : sel;
    const visit = (n) => {
      for (const c of n.children) {
        if (matches(c, actual)) out.push(c);
        if (!direct) visit(c);
      }
    };
    visit(this);
    return out;
  }
  querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
  getBoundingClientRect() {
    if (this._rect) return this._rect;
    const w = parseFloat(this.style.width) || this.offsetWidth || this.clientWidth;
    const h = parseFloat(this.style.height) || this.offsetHeight || this.clientHeight;
    return { left: 0, top: 0, width: w, height: h, right: w, bottom: h };
  }
  getContext() { return this.id === 'canvas' ? { putImageData() {} } : null; }
  focus() {}
  blur() {}
  select() {}
  scrollIntoView() {}
}

function matches(el, sel) {
  return sel.split(',').some((part) => {
    part = part.trim();
    if (!part) return false;
    if (part.startsWith('#')) return el.id === part.slice(1);
    if (part.startsWith('.')) return part.slice(1).split('.').every((c) => el.classList.contains(c));
    const attr = /^\[([^=\]]+)(?:="([^"]*)")?\]$/.exec(part);
    if (attr) return el.attrs.has(attr[1]) && (attr[2] === undefined || el.attrs.get(attr[1]) === attr[2]);
    return el.tagName === part.toUpperCase();
  });
}

const body = new FakeElement('body');
body.setAttribute('data-wasm', 'media/designer.wasm');
const byId = new Map();
const make = (tag, id, attrs = {}) => {
  const e = new FakeElement(tag, id || '');
  if (id) byId.set(id, e);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') e.className = v;
    else e.setAttribute(k, v);
  }
  return e;
};

const app = make('div', 'app');
const dockLeft = make('div', 'dock-left', { class: 'dock' });
const pComp = make('section', '', { class: 'panel', 'data-panel': 'components', 'data-title': 'Components' });
pComp.append(make('header', '', { class: 'panel-head' }), make('div', 'palette-tools'), make('div', 'palette'));
pComp.children[1].append(make('input', 'pal-search'), make('button', 'pal-clear'), make('select', 'pal-group'), make('button', 'pal-toggle-fold'), make('button', 'pal-columns'), make('span', 'pal-count'));
const pOut = make('section', '', { class: 'panel', 'data-panel': 'outline', 'data-title': 'Outline' });
pOut.append(make('header', '', { class: 'panel-head' }), make('div', 'outline-tools'), make('div', 'outline'));
pOut.children[0].append(make('span', 'outline-count'));
pOut.children[1].append(make('input', 'outline-search'), make('button', 'outline-clear'));
dockLeft.append(pComp, pOut);

const center = make('main', 'center');
const toolbar = make('div', 'toolbar');
toolbar.append(
  make('button', '', { 'data-mode': 'design', class: 'on' }),
  make('button', '', { 'data-mode': 'test' }),
  make('select', 'preset'),
  make('input', 'pw'), make('input', 'ph'),
  make('select', 'theme'), make('select', 'accent'), make('select', 'zoom'), make('select', 'render'),
  make('span', 'cjk-badge'), make('button', 'gen'),
);
const stage = make('div', 'stage');
const sizer = make('div', 'sizer');
const frameEl = make('div', 'frame');
const canvas = make('canvas', 'canvas');
const overlay = make('div', 'overlay');
frameEl.append(canvas, overlay);
sizer.append(frameEl);
stage.append(sizer);
const statusEl = make('div', 'status');
center.append(toolbar, stage, statusEl);

const dockRight = make('div', 'dock-right', { class: 'dock' });
const pInsp = make('section', '', { class: 'panel', 'data-panel': 'inspector', 'data-title': 'Properties and C code' });
pInsp.append(make('header', '', { class: 'panel-head' }), make('div', 'props-tools'), make('div', 'props'), make('div', 'code-pane'));
pInsp.children[0].append(make('button', '', { 'data-tab': 'props', class: 'on' }), make('button', '', { 'data-tab': 'code' }));
pInsp.children[1].append(make('input', 'prop-search'));
pInsp.children[3].append(
  make('button', '', { 'data-code-scope': 'all', class: 'on' }),
  make('button', '', { 'data-code-scope': 'selected' }),
  make('button', 'copy-h'), make('button', 'copy-c'), make('button', 'copy-all'),
  make('pre', 'code'),
);
dockRight.append(pInsp);

app.append(dockLeft, center, dockRight);
const tryDialog = make('div', 'try-dialog');
const tryCard = make('div', '', { class: 'try-card' });
const tryHead = make('header', '', { class: 'try-head' });
tryHead.append(make('button', 'try-close'));
tryCard.append(tryHead, make('div', 'try-stage'), make('div', 'try-status'));
tryDialog.append(tryCard);
body.append(app, tryDialog, make('div', 'ghost'), make('div', 'dock-hint'), make('datalist', 'icons'));

function syncFrameRect() {
  const w = parseFloat(frameEl.style.width) || 480;
  const h = parseFloat(frameEl.style.height) || 360;
  overlay.offsetWidth = canvas.offsetWidth = w;
  overlay.offsetHeight = canvas.offsetHeight = h;
  const m = /scale\(([^)]+)\)/.exec(frameEl.style.transform || '');
  const z = m ? parseFloat(m[1]) : 1;
  overlay._rect = canvas._rect = { left: 0, top: 0, width: w * z, height: h * z, right: w * z, bottom: h * z };
  return z;
}

const winListeners = new Map();
const docListeners = new Map();
const rafQueue = [];
let simNow = 1000;

globalThis.window = globalThis;
globalThis.window.CuiComponents = require(path.join(HERE, 'media/components.js'));
globalThis.window.CuiPalette = require(path.join(HERE, 'media/palette.js'));
globalThis.window.CuiOutline = require(path.join(HERE, 'media/outline.js'));
globalThis.window.CuiPresets = require(path.join(HERE, 'media/presets.js'));
globalThis.window.CuiCodegen = require(path.join(HERE, 'media/codegen.js'));
globalThis.window.cuiPrefs = null;
globalThis.window.devicePixelRatio = 1;
globalThis.window.addEventListener = (t, fn) => { if (!winListeners.has(t)) winListeners.set(t, []); winListeners.get(t).push(fn); };
globalThis.window.dispatchEvent = (ev) => { for (const fn of [...(winListeners.get(ev.type) || [])]) fn(ev); };
globalThis.document = {
  body,
  createElement: (tag) => new FakeElement(tag),
  querySelector: (s) => (s.startsWith('#') && !s.includes(' ') ? byId.get(s.slice(1)) || null : body.querySelector(s)),
  querySelectorAll: (s) => body.querySelectorAll(s),
  addEventListener: (t, fn) => { if (!docListeners.has(t)) docListeners.set(t, []); docListeners.get(t).push(fn); },
};
globalThis.ResizeObserver = class { observe() {} disconnect() {} };
globalThis.ImageData = class { constructor(data, w, h) { this.data = data; this.width = w; this.height = h; } };
globalThis.requestAnimationFrame = (fn) => { rafQueue.push(fn); return rafQueue.length; };
globalThis.fetch = async (url) => {
  const bytes = fs.readFileSync(path.join(HERE, url));
  return { ok: true, status: 200, clone() { return this; }, arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) };
};
WebAssembly.compileStreaming = undefined;
globalThis.setInterval = () => 0;

let readyResolve;
const ready = new Promise((r) => { readyResolve = r; });
globalThis.window.cuiDevHost = {
  postMessage(m) { if (m.type === 'ready') readyResolve(); },
};

function flushFrames(steps = 30, dtMs = 16) {
  syncFrameRect();
  for (let i = 0; i < steps && rafQueue.length; i++) {
    simNow += dtMs;
    const fns = rafQueue.splice(0, rafQueue.length);
    for (const fn of fns) fn(simNow);
  }
}

function loadSample(name) {
  const text = fs.readFileSync(path.join(HERE, 'samples', name), 'utf8');
  window.dispatchEvent({ type: 'message', data: { type: 'load', text, fileName: name } });
  flushFrames(6);
}

function toClient(px, py) {
  const z = syncFrameRect();
  return [px * z, py * z];
}

function wheelAt(elem, px, py, deltaY, deltaX = 0, shiftKey = false) {
  const [clientX, clientY] = toClient(px, py);
  const ev = { type: 'wheel', clientX, clientY, deltaX, deltaY, deltaMode: 0, shiftKey };
  elem.dispatchEvent(ev);
  flushFrames(20);
  return ev;
}

await import('file:///' + path.join(HERE, 'media/designer.js').replace(/\\/g, '/'));
await ready;

// 1. Design mode scrolls a scrollable root scene (showcase.cui.json)
loadSample('showcase.cui.json');
const n2Start = window.cuiDesigner.rect('n2');
assert.ok(n2Start && n2Start.y > 0, 'n2 starts near top of showcase');

const evDown1 = wheelAt(overlay, 400, 400, 200);
assert.strictEqual(evDown1.defaultPrevented, true, 'design mode wheel over scrollable scene consumes wheel');
const n2AfterDown = window.cuiDesigner.rect('n2');
assert.ok(n2AfterDown.y < n2Start.y - 50, `expected showcase to scroll down in design mode (${n2Start.y} -> ${n2AfterDown.y})`);

// Scroll back up
const evUp = wheelAt(overlay, 400, 400, -200);
assert.strictEqual(evUp.defaultPrevented, true, 'design mode wheel up consumes wheel');
const n2AfterUp = window.cuiDesigner.rect('n2');
assert.ok(n2AfterUp.y > n2AfterDown.y + 40, `expected showcase to scroll back up (${n2AfterDown.y} -> ${n2AfterUp.y})`);

// 2. Selection & overlay box track scroll position in Design mode, and hover updates under cursor
window.cuiDesigner.select('n2');
flushFrames(2);
const selBefore = overlay.querySelector('.box.sel');
assert.ok(selBefore, 'selected box rendered before scroll');
const selTopBefore = parseFloat(selBefore.style.top);
wheelAt(overlay, 400, 400, 40);
const selAfter = overlay.querySelector('.box.sel');
assert.ok(selAfter, 'selected box still visible after small scroll');
assert.ok(parseFloat(selAfter.style.top) < selTopBefore - 10, `overlay box follows scroll (${selTopBefore} -> ${selAfter.style.top})`);

// Scroll far down in showcase and click a widget that was below the fold; selection must keep scroll
const deepId = window.cuiDesigner.doc.root.children.at(-1).id;
const deepBefore = window.cuiDesigner.rect(deepId);
assert.ok(deepBefore && deepBefore.y > 900, `last section starts below viewport (${deepBefore?.y})`);
for (let i = 0; i < 40; i++) {
  wheelAt(overlay, 400, 400, 300);
  const r = window.cuiDesigner.rect(deepId);
  if (r && r.y < 700) break;
}
const deepVisible = window.cuiDesigner.rect(deepId);
assert.ok(deepVisible.y >= 0 && deepVisible.y < 850, `scrolled down to reveal bottom section (${deepVisible.y})`);
const [dx, dy] = toClient(deepVisible.x + 20, deepVisible.y + 10);
overlay.dispatchEvent({ type: 'pointerdown', button: 0, clientX: dx, clientY: dy });
window.dispatchEvent({ type: 'pointerup', button: 0, clientX: dx, clientY: dy });
flushFrames(3);
const deepAfterClick = window.cuiDesigner.rect(deepId);
assert.ok(Math.abs(deepAfterClick.y - deepVisible.y) < 1, 'selecting a scrolled-into-view node keeps scroll position');

// 3. Nested scroll container (workspace.cui.json): scrolls AND clips hit-testing & overlay boxes
loadSample('workspace.cui.json');
const scrollBox = window.cuiDesigner.rect('n24');
const itemStart = window.cuiDesigner.rect('n25');
assert.ok(scrollBox && itemStart, 'workspace scroll container and item laid out');

// Scroll inside n24 until n25 moves completely above n24's top edge
for (let i = 0; i < 6; i++) wheelAt(overlay, scrollBox.x + 80, scrollBox.y + 80, 150);
const itemScrolled = window.cuiDesigner.rect('n25');
assert.ok(itemScrolled.y < itemStart.y - 40, `nested scroll moved n25 upward (${itemStart.y} -> ${itemScrolled.y})`);
assert.ok(itemScrolled.y + itemScrolled.h <= scrollBox.y, `n25 scrolled above n24 viewport (${itemScrolled.y + itemScrolled.h} <= ${scrollBox.y})`);

// Clicking the chip row above n24 must hit n21, NOT a clipped child of n24 scrolled behind it
const chipRect = window.cuiDesigner.rect('n21');
const [cx, cy] = toClient(chipRect.x + chipRect.w / 2, chipRect.y + chipRect.h / 2);
overlay.dispatchEvent({ type: 'pointerdown', button: 0, clientX: cx, clientY: cy });
window.dispatchEvent({ type: 'pointerup', button: 0, clientX: cx, clientY: cy });
flushFrames(3);
const selectedTitle = byId.get('props').querySelector('.title')?.textContent || '';
assert.match(selectedTitle, /Chip/, `clicking above nested scroll selects chip, got: ${selectedTitle}`);

// When n25 is completely scrolled out of n24, its selection box must not float outside n24
window.cuiDesigner.select('n25');
flushFrames(2);
assert.strictEqual(overlay.querySelector('.box.sel'), null, 'scrolled-out node selection box is clipped away');

// 4. Non-scrollable scene (login.cui.json) does NOT preventDefault so #stage can scroll when zoomed
loadSample('login.cui.json');
const evLoginDesign = wheelAt(overlay, 200, 200, 120);
assert.strictEqual(evLoginDesign.defaultPrevented, false, 'non-scrollable scene leaves wheel for #stage in design mode');

window.cuiDesigner.setMode('test');
flushFrames(3);
const evLoginTest = wheelAt(canvas, 200, 200, 120);
assert.strictEqual(evLoginTest.defaultPrevented, false, 'non-scrollable scene leaves wheel for #stage in test mode');

// 5. Try it mode still scrolls scrollable scenes (showcase.cui.json)
loadSample('showcase.cui.json');
const testStart = window.cuiDesigner.rect('n2');
const evTestUp = wheelAt(canvas, 400, 400, -200);
assert.strictEqual(evTestUp.defaultPrevented, true, 'test mode consumes wheel on scrollable scene');
const testAfterUp = window.cuiDesigner.rect('n2');
assert.ok(testAfterUp.y > testStart.y + 50, `test mode scrolled showcase up (${testStart.y} -> ${testAfterUp.y})`);
const evTestDown = wheelAt(canvas, 400, 400, 200);
assert.strictEqual(evTestDown.defaultPrevented, true, 'test mode consumes wheel down on scrollable scene');
const testAfterDown = window.cuiDesigner.rect('n2');
assert.ok(testAfterDown.y < testAfterUp.y - 50, `test mode scrolled showcase down (${testAfterUp.y} -> ${testAfterDown.y})`);

// 6. Outline search filter & keyboard navigation in media/designer.js
window.cuiDesigner.setMode('design');
loadSample('devtools.cui.json');
const outlineEl = byId.get('outline');
const outlineCount = byId.get('outline-count');
const outlineSearch = byId.get('outline-search');
const outlineClear = byId.get('outline-clear');
const totalDevNodes = outlineEl.querySelectorAll('.tree-row').length;
assert.ok(totalDevNodes >= 50, `devtools renders full outline (${totalDevNodes} rows)`);
assert.strictEqual(outlineCount.textContent, String(totalDevNodes));
assert.strictEqual(outlineClear.hidden, true);

window.cuiDesigner.setOutlineFilter('cpu_flame');
const flameMatches = outlineEl.querySelectorAll('.tree-row.match');
const flameAncestors = outlineEl.querySelectorAll('.tree-row.ancestor');
assert.strictEqual(flameMatches.length, 1, 'outline filter isolates flame_graph match via state field');
assert.ok(flameAncestors.length >= 1, 'outline filter keeps ancestor context rows');
assert.strictEqual(outlineCount.textContent, `1 / ${totalDevNodes}`);
assert.strictEqual(outlineClear.hidden, false);

// ArrowDown selects first matched node; Escape clears the filter
outlineSearch.dispatchEvent({ type: 'keydown', key: 'ArrowDown' });
assert.strictEqual(outlineEl.querySelector('.tree-row.sel')?.dataset.id, flameMatches[0].dataset.id, 'ArrowDown selects matched outline node');
outlineSearch.dispatchEvent({ type: 'keydown', key: 'Escape' });
assert.strictEqual(outlineSearch.value, '', 'Escape clears outline filter');
assert.strictEqual(outlineEl.querySelectorAll('.tree-row').length, totalDevNodes, 'clearing filter restores all outline rows');

// Multi-match ArrowDown/ArrowUp cycles through matched nodes in order
window.cuiDesigner.select(window.cuiDesigner.doc.root.id);
window.cuiDesigner.setOutlineFilter('flame_graph');
const multiMatches = outlineEl.querySelectorAll('.tree-row.match');
assert.ok(multiMatches.length >= 2, 'query matches both flame_graph widget and regex_tester mentioning it');
outlineSearch.dispatchEvent({ type: 'keydown', key: 'ArrowDown' });
assert.strictEqual(outlineEl.querySelector('.tree-row.sel')?.dataset.id, multiMatches[0].dataset.id);
outlineSearch.dispatchEvent({ type: 'keydown', key: 'ArrowDown' });
assert.strictEqual(outlineEl.querySelector('.tree-row.sel')?.dataset.id, multiMatches[1].dataset.id);
outlineSearch.dispatchEvent({ type: 'keydown', key: 'ArrowUp' });
assert.strictEqual(outlineEl.querySelector('.tree-row.sel')?.dataset.id, multiMatches[0].dataset.id);
window.cuiDesigner.setOutlineFilter('');

// Empty match state
window.cuiDesigner.setOutlineFilter('no_such_node_xyz');
assert.strictEqual(outlineCount.textContent, `0 / ${totalDevNodes}`);
assert.ok(outlineEl.querySelector('.pal-empty'), 'no-match outline shows empty state');
window.cuiDesigner.setOutlineFilter('');

// 7. Preview size presets in toolbar stay synced with doc.preview and W/H inputs
const presetSel = byId.get('preset');
const pwInput = byId.get('pw');
const phInput = byId.get('ph');
loadSample('workspace.cui.json');
assert.strictEqual(presetSel.value, 'window', 'workspace 960x640 matches Window preset');

loadSample('login.cui.json');
assert.strictEqual(presetSel.value, '', 'login 440x560 selects Custom preset');

assert.strictEqual(window.cuiDesigner.applyPreviewPreset('mobile'), true);
assert.strictEqual(window.cuiDesigner.doc.preview.width, 390);
assert.strictEqual(window.cuiDesigner.doc.preview.height, 844);
assert.strictEqual(pwInput.value, 390);
assert.strictEqual(phInput.value, 844);
assert.strictEqual(presetSel.value, 'mobile');

// Editing W manually switches preset back to Custom, and matching Desktop snaps back to desktop
pwInput.value = '500';
pwInput.dispatchEvent({ type: 'input', target: pwInput });
assert.strictEqual(presetSel.value, '', 'custom width switches preset dropdown back to Custom');

pwInput.value = '1280';
pwInput.dispatchEvent({ type: 'input', target: pwInput });
phInput.value = '800';
phInput.dispatchEvent({ type: 'input', target: phInput });
assert.strictEqual(presetSel.value, 'desktop', 'typing 1280x800 snaps preset dropdown to Desktop');

console.log('ok   scroll: design mode, nested scroll, hit/overlay clipping, stage passthrough, test mode, outline filter, preview presets');
