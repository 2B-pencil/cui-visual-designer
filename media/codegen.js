// Turns a designer document (*.cui.json) into C: a header with the state
// struct, the event handlers to write and two functions, and a source file
// that builds the UI with the same calls native/designer.c makes for the
// preview. Runs in the extension (Node) and in the webview.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./components.js'));
  else root.CuiCodegen = factory(root.CuiComponents);
})(typeof self !== 'undefined' ? self : this, function (C) {
  'use strict';

  const C_KEYWORDS = new Set(('auto break case char const continue default do double else enum extern float for goto if inline int long register ' +
    'restrict return short signed sizeof static struct switch typedef union unsigned void volatile while bool true false ui s').split(' '));
  const TEXT_CAP = 256;   // native/designer.c DSG_TEXT_CAP: the preview holds as much

  // A C identifier from any text: "Remember me" -> "remember_me".
  function ident(text, fallback) {
    let s = String(text || '').replace(/ß/g, 'ss').replace(/[æÆ]/g, 'ae').replace(/[øØ]/g, 'o').normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase()
      .replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
    if (!s) s = fallback;
    if (/^[0-9]/.test(s)) s = '_' + s;
    if (C_KEYWORDS.has(s)) s += '_';
    return s;
  }
  const isIdent = (s) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(s) && !C_KEYWORDS.has(s);

  function walk(node, fn, parent = null) {
    fn(node, parent);
    for (const c of node.children || []) walk(c, fn, node);
  }

  // The state field of every node that keeps a value, by node id: its "bind"
  // when that is a free identifier, else one made from its label and unique.
  function resolveNames(doc) {
    const names = new Map(), used = new Set();
    walk(doc.root, (n) => {
      const spec = C.byType[n.type];
      if (!spec || !(spec.state || spec.named)) return;   // named: no state, but an id that must be unique
      const p = n.props || {};
      let base = p.bind && isIdent(p.bind) ? p.bind : ident(p.label || p.title || (p.items || '').split('\n')[0], n.type);
      let name = base, k = 2;
      while (used.has(name)) name = `${base}_${k++}`;
      used.add(name);
      names.set(n.id, name);
    });
    return names;
  }

  // C string literal; bytes outside ASCII as octal escapes, so the file reads
  // the same in any source encoding a compiler assumes.
  function str(s) {
    let out = '"';
    for (const b of new TextEncoder().encode(String(s))) {
      if (b === 0x22) out += '\\"';
      else if (b === 0x5c) out += '\\\\';
      else if (b === 0x0a) out += '\\n';
      else if (b === 0x09) out += '\\t';
      else if (b < 0x20 || b >= 0x7f) out += '\\' + b.toString(8).padStart(3, '0');
      else out += String.fromCharCode(b);
    }
    return out + '"';
  }
  function num(v) {
    const n = Number(v);
    return Number.isFinite(n) ? String(n) : '0';
  }
  function floatLit(v) {
    const s = num(v);
    return /[.e]/.test(s) ? s + 'f' : s;
  }
  function size(v) {
    v = String(v ?? '').trim();
    if (!v || v === 'fit') return null;
    if (v === 'fill') return 'CUI_FILL';
    if (v.endsWith('%')) return `CUI_PCT(${num(v.slice(0, -1))})`;
    return `CUI_PX(${num(v)})`;
  }
  const iconMacro = (name) => 'CUI_ICON_' + String(name).toUpperCase();
  // "2026-11-26" as year, month and day, or null: native/designer.c reads it the same way
  function parseDate(v) {
    const m = /^(\d+)-(\d+)-(\d+)$/.exec(String(v || ''));
    if (!m || +m[2] < 1 || +m[2] > 12 || +m[3] < 1 || +m[3] > 31) return null;
    return [+m[1], +m[2], +m[3]];
  }
  // "#3b82f6" as red, green and blue, or null: native/designer.c dsg_parse_hex
  function parseHex(v) {
    const m = /^#?([0-9a-fA-F]{6})$/.exec(String(v ?? ''));
    if (!m) return null;
    const x = parseInt(m[1], 16);
    return [x >> 16, (x >> 8) & 255, x & 255];
  }
  // Radio cards' choices, "title | description | icon | badge" per line: native/designer.c dsg_parse_choices
  function parseChoices(text) {
    return String(text || '').split('\n').map((l) => l.trim()).filter(Boolean).slice(0, 32).map((line) => {
      const [title = '', description = '', icon = '', badge = ''] = line.split('|').map((t) => t.trim());
      return { title, description, icon, badge };
    });
  }
  // Command palette entries, "title | icon | group | shortcut" per line: native/designer.c dsg_parse_commands
  function parseCommands(text) {
    return String(text || '').split('\n').map((l) => l.trim()).filter(Boolean).slice(0, 32).map((line) => {
      const [title = '', icon = '', group = '', shortcut = ''] = line.split('|').map((t) => t.trim());
      return { title, icon, group, shortcut };
    });
  }
  // Pattern meter parts, "name | value | color | density" per line: native/designer.c dsg_parse_meter_parts
  const COLOR_MAP = {
    background: 'CUI_COLOR_BACKGROUND', surface: 'CUI_COLOR_SURFACE', surface_raised: 'CUI_COLOR_SURFACE_RAISED',
    surface_muted: 'CUI_COLOR_SURFACE_MUTED', foreground: 'CUI_COLOR_FOREGROUND', secondary: 'CUI_COLOR_TEXT_SECONDARY',
    muted: 'CUI_COLOR_TEXT_MUTED', border: 'CUI_COLOR_BORDER', border_subtle: 'CUI_COLOR_BORDER_SUBTLE',
    border_strong: 'CUI_COLOR_BORDER_STRONG', accent: 'CUI_COLOR_ACCENT', accent_strong: 'CUI_COLOR_ACCENT_STRONG',
    accent_subtle: 'CUI_COLOR_ACCENT_SUBTLE', accent_foreground: 'CUI_COLOR_ACCENT_FOREGROUND',
    success: 'CUI_COLOR_SUCCESS', warning: 'CUI_COLOR_WARNING', danger: 'CUI_COLOR_DANGER', info: 'CUI_COLOR_INFO',
    hover: 'CUI_COLOR_HOVER', scrim: 'CUI_COLOR_SCRIM',
  };
  function parseMeterParts(text) {
    return String(text || '').split('\n').map((l) => l.trim()).filter(Boolean).slice(0, 32).map((line) => {
      const [name = '', val = '', color = '', density = ''] = line.split('|').map((t) => t.trim());
      const v = Number(val), d = Number(density);
      return { name, value: Number.isFinite(v) ? v : 0, color: COLOR_MAP[color] || null, density: Number.isFinite(d) ? d : 0 };
    });
  }
  // Document tabs, "title | icon | tooltip | dirty" per line: native/designer.c dsg_parse_doc_tabs
  function parseDocTabs(text) {
    return String(text || '').split('\n').map((l) => l.trim()).filter(Boolean).slice(0, 32).map((line) => {
      const [title = '', icon = '', tooltip = '', dirty = ''] = line.split('|').map((t) => t.trim());
      return { title, icon, tooltip, dirty: dirty === 'true' || dirty === '1' || dirty === 'dirty' };
    });
  }
  // Tab bar items, "label | icon | badge" per line: native/designer.c dsg_parse_tab_bar
  function parseTabBar(text) {
    return String(text || '').split('\n').map((l) => l.trim()).filter(Boolean).slice(0, 32).map((line) => {
      const [label = '', icon = '', badge = ''] = line.split('|').map((t) => t.trim());
      const b = Math.trunc(Number(badge));
      return { label, icon, badge: Number.isFinite(b) && b > 0 ? b : 0 };
    });
  }
  // Filter bar fields, "name | icon | opt1, opt2, ..." per line: native/designer.c dsg_parse_filters
  function parseFilters(text) {
    return String(text || '').split('\n').map((l) => l.trim()).filter(Boolean).slice(0, 16).map((line) => {
      const [name = '', icon = '', optsRaw = ''] = line.split('|').map((t) => t.trim());
      const options = optsRaw ? optsRaw.split(',').map((t) => t.trim()).filter(Boolean).slice(0, 32) : [];
      return { name, icon, options };
    });
  }
  // Tree table rows: 2 spaces (or tab) per nesting level, cells separated by "|": native/designer.c dsg_parse_tree_table
  function parseTreeRows(text, columns) {
    if (!columns) return { nodes: [], cells: [] };
    const raw = String(text || '').split('\n').filter((l) => l.trim()).slice(0, 64);
    const nodes = [], cells = [], lastAtDepth = [], lastChild = [];
    for (const line of raw) {
      let spaces = 0;
      for (let k = 0; k < line.length; k++) {
        if (line[k] === ' ') spaces++;
        else if (line[k] === '\t') spaces += 2;
        else break;
      }
      const depth = Math.min(15, Math.floor(spaces / 2));
      const parts = line.trim().split('|').map((c) => c.trim());
      const row = Array.from({ length: columns }, (_, c) => parts[c] ?? '');
      const i = nodes.length;
      let parent = -1;
      for (let d = depth - 1; d >= 0; d--) {
        if (lastAtDepth[d] !== undefined && lastAtDepth[d] >= 0) { parent = lastAtDepth[d]; break; }
      }
      nodes.push({ parent, first_child: -1, next_sibling: -1, flags: 0 });
      lastChild.push(-1);
      cells.push(row);
      if (parent >= 0) {
        if (nodes[parent].first_child < 0) nodes[parent].first_child = i;
        else nodes[lastChild[parent]].next_sibling = i;
        lastChild[parent] = i;
        nodes[parent].flags |= 3; // CUI_TREE_HAS_CHILDREN | CUI_TREE_OPEN
      } else if (lastAtDepth[0] !== undefined && lastAtDepth[0] >= 0) {
        nodes[lastAtDepth[0]].next_sibling = i;
      }
      lastAtDepth[depth] = i;
      for (let d = depth + 1; d < lastAtDepth.length; d++) lastAtDepth[d] = -1;
    }
    return { nodes, cells };
  }
  // Chart parsers (matching native/designer.c)
  function parseFloats(text, max = 128) {
    return String(text || '').split(',').map((t) => t.trim())
      .filter((t) => /^[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?$/.test(t)).slice(0, max).map(Number);
  }
  function parseCsv(text, max = 32) {
    return String(text || '').split(',').map((t) => t.trim()).filter(Boolean).slice(0, max);
  }
  function parseSeries(text) {
    return String(text || '').split('\n').map((l) => l.trim()).filter(Boolean).slice(0, 8).map((line) => {
      const [name = '', vals = '', col = ''] = line.split('|').map((t) => t.trim());
      return { name, values: parseFloats(vals, 64), color: COLOR_MAP[col] || null, accent: col === 'accent' || col === 'true' || col === '1' };
    }).filter((s) => s.values.length > 0);
  }
  function parseVizItems(text) {
    return String(text || '').split('\n').map((l) => l.trim()).filter(Boolean).slice(0, 32).map((line) => {
      const [label = '', val = '', col = ''] = line.split('|').map((t) => t.trim());
      const v = Number(val);
      return { label, value: Number.isFinite(v) ? v : 0, color: COLOR_MAP[col] || null };
    });
  }
  function parseMatrix(text) {
    const raw = String(text || '').split('\n').map((l) => parseFloats(l, 16)).filter((r) => r.length > 0).slice(0, 16);
    const cols = raw.reduce((m, r) => Math.max(m, r.length), 0);
    const values = [];
    for (const r of raw) for (let c = 0; c < cols; c++) values.push(r[c] ?? 0);
    return { rows: raw.length, cols, values };
  }
  function parseSankeyLinks(text, nodeCount) {
    return String(text || '').split('\n').map((l) => l.trim()).filter(Boolean).slice(0, 64).map((line) => {
      const [a = '', b = '', v = ''] = line.split('|').map((t) => t.trim());
      const from = Math.trunc(Number(a)), to = Math.trunc(Number(b)), value = Number(v);
      return { from, to, value };
    }).filter((l) => Number.isFinite(l.from) && Number.isFinite(l.to) && Number.isFinite(l.value) && l.from >= 0 && l.from < nodeCount && l.to >= 0 && l.to < nodeCount && l.value > 0);
  }
  function parseScatterSeries(text) {
    return String(text || '').split('\n').map((l) => l.trim()).filter(Boolean).slice(0, 8).map((line) => {
      const [name = '', ptsRaw = '', col = ''] = line.split('|').map((t) => t.trim());
      const points = [], sizes = [];
      let hasSizes = false;
      for (const tok of ptsRaw.split(',').map((t) => t.trim()).filter(Boolean).slice(0, 32)) {
        const p = tok.split(':').map((t) => Number(t.trim()));
        if (p.length >= 2 && Number.isFinite(p[0]) && Number.isFinite(p[1])) {
          points.push([p[0], p[1]]);
          if (p.length >= 3 && Number.isFinite(p[2])) { hasSizes = true; sizes.push(p[2]); }
          else sizes.push(0);
        }
      }
      return { name, points, sizes: hasSizes ? sizes : null, color: COLOR_MAP[col] || null };
    }).filter((s) => s.points.length > 0);
  }
  function parseCandles(text) {
    return String(text || '').split('\n').map((l) => l.trim()).filter(Boolean).slice(0, 64).map((line) => {
      const [label = '', o = '', h = '', lo = '', c = '', v = ''] = line.split('|').map((t) => t.trim());
      const n = (x) => (Number.isFinite(Number(x)) ? Number(x) : 0);
      return { label, open: n(o), high: n(h), low: n(lo), close: n(c), volume: n(v) };
    });
  }
  // Package 4 parsers (matching native/designer.c)
  const TONE_MAP = {
    neutral: 'CUI_TONE_NEUTRAL', info: 'CUI_TONE_INFO', success: 'CUI_TONE_SUCCESS', warning: 'CUI_TONE_WARNING',
    danger: 'CUI_TONE_DANGER', violet: 'CUI_TONE_VIOLET', teal: 'CUI_TONE_TEAL', rose: 'CUI_TONE_ROSE', accent: 'CUI_TONE_ACCENT',
  };
  function parseReactions(text) {
    return String(text || '').split('\n').map((l) => l.trim()).filter(Boolean).slice(0, 16).map((line) => {
      const [icon = '', cnt = '', active = ''] = line.split('|').map((t) => t.trim());
      const c = Math.trunc(Number(cnt));
      return { icon: icon || 'heart', count: Number.isFinite(c) ? c : 0, active: active === 'true' || active === '1' };
    });
  }
  function parseSpeedActions(text) {
    return String(text || '').split('\n').map((l) => l.trim()).filter(Boolean).slice(0, 16).map((line) => {
      const [label = '', icon = ''] = line.split('|').map((t) => t.trim());
      return { label, icon: icon || 'plus' };
    });
  }
  function parseSwipeActions(text) {
    return String(text || '').split('\n').map((l) => l.trim()).filter(Boolean).slice(0, 8).map((line) => {
      const [label = '', icon = '', tone = ''] = line.split('|').map((t) => t.trim());
      return { label, icon, tone: TONE_MAP[tone] || null };
    });
  }
  function parseChecklist(text) {
    return String(text || '').split('\n').map((l) => l.trim()).filter(Boolean).slice(0, 16).map((line) => {
      const [title = '', description = '', action = '', done = ''] = line.split('|').map((t) => t.trim());
      return { title, description, action, done: done === 'true' || done === '1' };
    });
  }
  function parsePresence(text) {
    return String(text || '').split('\n').map((l) => l.trim()).filter(Boolean).slice(0, 32).map((line) => {
      const [name = '', color = '', idle = ''] = line.split('|').map((t) => t.trim());
      return { name, color: COLOR_MAP[color] || null, idle: idle === 'idle' || idle === 'true' || idle === '1' };
    });
  }
  function parseTicker(text) {
    return String(text || '').split('\n').map((l) => l.trim()).filter(Boolean).slice(0, 32).map((line) => {
      const [label = '', value = '', delta = ''] = line.split('|').map((t) => t.trim());
      const d = Number(delta);
      return { label, value, delta: Number.isFinite(d) ? d : 0 };
    });
  }
  function parseHexList(text) {
    return String(text || '').split(',').map((t) => parseHex(t.trim())).filter(Boolean).slice(0, 16);
  }
  // Package 5 parsers (matching native/designer.c)
  const TASK_STATUS_MAP = {
    pending: 'CUI_TASK_PENDING', running: 'CUI_TASK_RUNNING', done: 'CUI_TASK_DONE',
    failed: 'CUI_TASK_FAILED', skipped: 'CUI_TASK_SKIPPED',
  };
  function parsePlanSteps(text) {
    return String(text || '').split('\n').map((l) => l.trim()).filter(Boolean).slice(0, 16).map((line) => {
      const [title = '', detail = '', status = ''] = line.split('|').map((t) => t.trim());
      return { title, detail, status: TASK_STATUS_MAP[status] || 'CUI_TASK_PENDING' };
    });
  }
  function parseSources(text) {
    return String(text || '').split('\n').map((l) => l.trim()).filter(Boolean).slice(0, 16).map((line) => {
      const [title = '', url = '', snippet = ''] = line.split('|').map((t) => t.trim());
      return { title, url, snippet };
    });
  }
  function parsePrompts(text) {
    return String(text || '').split('\n').map((l) => l.trim()).filter(Boolean).slice(0, 16).map((line) => {
      const [title = '', detail = '', icon = ''] = line.split('|').map((t) => t.trim());
      return { title, detail, icon };
    });
  }
  function parseModels(text) {
    return String(text || '').split('\n').map((l) => l.trim()).filter(Boolean).slice(0, 16).map((line) => {
      const [name = '', detail = '', badge = '', icon = ''] = line.split('|').map((t) => t.trim());
      return { name, detail, badge, icon };
    });
  }
  function parseWeekEvents(text) {
    return String(text || '').split('\n').map((l) => l.trim()).filter(Boolean).slice(0, 32).map((line) => {
      const [title = '', day = '', start = '', end = '', tone = '', detail = ''] = line.split('|').map((t) => t.trim());
      const d = Math.trunc(Number(day)), st = Number(start), en = Number(end);
      return {
        title, day: Number.isFinite(d) ? Math.max(0, Math.min(6, d)) : 0,
        start: Number.isFinite(st) ? st : 9, end: Number.isFinite(en) ? en : 10,
        tone: TONE_MAP[tone] || null, detail,
      };
    });
  }
  function parseMonthEvents(text) {
    return String(text || '').split('\n').map((l) => l.trim()).filter(Boolean).slice(0, 32).map((line) => {
      const [title = '', start = '', end = '', time = '', allDay = '', tone = ''] = line.split('|').map((t) => t.trim());
      const sd = parseDate(start) || [2026, 11, 1];
      const ed = parseDate(end) || sd;
      const tm = Number(time);
      return { title, start: sd, end: ed, time: Number.isFinite(tm) ? tm : 0, allDay: allDay === 'true' || allDay === '1', tone: TONE_MAP[tone] || null };
    });
  }
  function parseGanttTasks(text) {
    return String(text || '').split('\n').map((l) => l.trim()).filter(Boolean).slice(0, 32).map((line) => {
      const [name = '', owner = '', start = '', end = '', prog = '', tone = '', dep = ''] = line.split('|').map((t) => t.trim());
      const st = Math.trunc(Number(start)), en = Math.trunc(Number(end)), pr = Number(prog), dp = Math.trunc(Number(dep));
      return {
        name, owner, start: Number.isFinite(st) ? st : 0, end: Number.isFinite(en) ? en : 1,
        progress: Number.isFinite(pr) ? pr : 0, tone: TONE_MAP[tone] || null,
        dependsOn: dep !== '' && Number.isFinite(dp) ? dp : -1,
      };
    });
  }
  // Package 6 parsers (matching native/designer.c)
  const LOG_LEVEL_MAP = { trace: 'CUI_LOG_TRACE', debug: 'CUI_LOG_DEBUG', info: 'CUI_LOG_INFO', warn: 'CUI_LOG_WARN', error: 'CUI_LOG_ERROR' };
  const CURVE_MODE_MAP = { smooth: 'CUI_CURVE_SMOOTH', free: 'CUI_CURVE_FREE', linear: 'CUI_CURVE_LINEAR', step: 'CUI_CURVE_STEP' };
  const SEVERITY_MAP = { error: 'CUI_SEVERITY_ERROR', warning: 'CUI_SEVERITY_WARNING', info: 'CUI_SEVERITY_INFO', hint: 'CUI_SEVERITY_HINT' };
  const JOB_STATUS_MAP = { pending: 'CUI_JOB_PENDING', running: 'CUI_JOB_RUNNING', passed: 'CUI_JOB_PASSED', failed: 'CUI_JOB_FAILED', skipped: 'CUI_JOB_SKIPPED', canceled: 'CUI_JOB_CANCELED' };
  const QUERY_TYPE_MAP = { text: 'CUI_QUERY_TEXT', number: 'CUI_QUERY_NUMBER', choice: 'CUI_QUERY_CHOICE', bool: 'CUI_QUERY_BOOL' };
  const BOARD_PATH_MAP = { curve: 'CUI_BOARD_CURVE', straight: 'CUI_BOARD_STRAIGHT', elbow: 'CUI_BOARD_ELBOW' };
  const BOARD_DASH_MAP = { solid: 'CUI_BOARD_SOLID', dashed: 'CUI_BOARD_DASHED', dotted: 'CUI_BOARD_DOTTED' };
  const BOARD_CAP_MAP = { none: 'CUI_BOARD_CAP_NONE', arrow: 'CUI_BOARD_CAP_ARROW', dot: 'CUI_BOARD_CAP_DOT' };
  function parseLogLines(text) {
    return String(text || '').split('\n').map((l) => l.trim()).filter(Boolean).slice(0, 64).map((line) => {
      const idx = line.indexOf('|');
      if (idx < 0) return { level: 'CUI_LOG_INFO', message: line };
      const lvl = line.slice(0, idx).trim().toLowerCase();
      return { level: LOG_LEVEL_MAP[lvl] || 'CUI_LOG_INFO', message: line.slice(idx + 1).trim() };
    });
  }
  function parseHexBytes(text) {
    const out = [];
    for (const tok of String(text || '').split(/[\s,]+/).filter(Boolean)) {
      if (out.length >= 512) break;
      const v = parseInt(tok, 16);
      if (Number.isFinite(v) && v >= 0 && v <= 255) out.push(v);
    }
    return out;
  }
  function parseHexRanges(text) {
    return String(text || '').split('\n').map((l) => l.trim()).filter(Boolean).slice(0, 16).map((line) => {
      const [off = '', len = '', tone = '', label = ''] = line.split('|').map((t) => t.trim());
      const o = Math.max(0, Math.trunc(Number(off) || 0)), l = Math.max(0, Math.trunc(Number(len) || 0));
      return { offset: o, length: l, tone: TONE_MAP[tone] || 'CUI_TONE_INFO', label };
    });
  }
  function parseFlameSpans(text) {
    const list = String(text || '').split('\n').map((l) => l.trim()).filter(Boolean).slice(0, 64).map((line) => {
      const [name = '', st = '', en = '', dp = ''] = line.split('|').map((t) => t.trim());
      const s = Number(st), e = Number(en), d = Math.trunc(Number(dp));
      return { name, start: Number.isFinite(s) ? s : 0, end: Number.isFinite(e) ? e : 0, depth: Number.isFinite(d) ? Math.max(0, d) : 0 };
    });
    list.sort((a, b) => a.depth - b.depth || a.start - b.start || (b.end - b.start) - (a.end - a.start));
    return list;
  }
  function parseCurveKeys(text) {
    return String(text || '').split('\n').map((l) => l.trim()).filter(Boolean).slice(0, 16).map((line) => {
      const [xs = '', ys = '', ms = ''] = line.split('|').map((t) => t.trim());
      const x = Number(xs), y = Number(ys);
      return { x: Number.isFinite(x) ? x : 0, y: Number.isFinite(y) ? y : 0, mode: CURVE_MODE_MAP[ms.toLowerCase()] || 'CUI_CURVE_SMOOTH' };
    });
  }
  function parseGradientStops(text) {
    return String(text || '').split('\n').map((l) => l.trim()).filter(Boolean).slice(0, 16).map((line) => {
      const [ps = '', cs = ''] = line.split('|').map((t) => t.trim());
      const pos = Number(ps);
      const rgb = parseHex(cs) || [59, 130, 246];
      return { pos: Number.isFinite(pos) ? Math.max(0, Math.min(1, pos)) : 0, rgb };
    });
  }
  function parseTimelineTracks(text) {
    return String(text || '').split('\n').map((l) => l.trim()).filter(Boolean).slice(0, 16).map((line) => {
      const [name = '', icon = '', cs = '', ce = '', cname = ''] = line.split('|').map((t) => t.trim());
      const start = Number(cs), end = Number(ce);
      const hasClip = cs !== '' && ce !== '' && Number.isFinite(start) && Number.isFinite(end) && end > start;
      return { name, icon, hasClip, clipStart: hasClip ? start : 0, clipEnd: hasClip ? end : 0, clipName: cname || name };
    });
  }
  function parseKvPairs(text) {
    return String(text || '').split('\n').map((l) => l.trim()).filter(Boolean).slice(0, 32).map((line) => {
      const [key = '', value = '', en = 'true', sec = 'false'] = line.split('|').map((t) => t.trim());
      return { key, value, enabled: en !== 'false' && en !== '0', secret: sec === 'true' || sec === '1' };
    });
  }
  function parseDiagnostics(text) {
    return String(text || '').split('\n').map((l) => l.trim()).filter(Boolean).slice(0, 64).map((line) => {
      const [sev = '', message = '', file = '', ln = '', col = '', source = '', code = ''] = line.split('|').map((t) => t.trim());
      return {
        severity: SEVERITY_MAP[sev.toLowerCase()] || 'CUI_SEVERITY_ERROR',
        message, file, line: Math.trunc(Number(ln) || 0), column: Math.trunc(Number(col) || 0), source, code,
      };
    });
  }
  function parsePipelineJobs(text) {
    return String(text || '').split('\n').map((l) => l.trim()).filter(Boolean).slice(0, 32).map((line) => {
      const [name = '', stg = '', st = '', dur = '', af = ''] = line.split('|').map((t) => t.trim());
      const d = Number(dur);
      return {
        name, stage: Math.max(0, Math.trunc(Number(stg) || 0)),
        status: JOB_STATUS_MAP[st.toLowerCase()] || 'CUI_JOB_PENDING',
        duration: dur !== '' && Number.isFinite(d) ? d : -1,
        allowFailure: af === 'true' || af === '1',
      };
    });
  }
  function parseQueryFields(text) {
    return String(text || '').split('\n').map((l) => l.trim()).filter(Boolean).slice(0, 16).map((line) => {
      const [name = '', tp = '', ch = ''] = line.split('|').map((t) => t.trim());
      const choices = ch ? ch.split(',').map((t) => t.trim()).filter(Boolean).slice(0, 16) : [];
      return { name, type: QUERY_TYPE_MAP[tp.toLowerCase()] || 'CUI_QUERY_TEXT', choices };
    });
  }
  function parseQueryRules(text) {
    return String(text || '').split('\n').map((l) => l.trim()).filter(Boolean).slice(0, 31).map((line) => {
      const [fi = '', op = '', val = ''] = line.split('|').map((t) => t.trim());
      return { field: Math.max(0, Math.trunc(Number(fi) || 0)), op: Math.max(0, Math.trunc(Number(op) || 0)), value: val };
    });
  }
  function parseKeyName(k) {
    const u = String(k || '').trim().toUpperCase();
    if (/^[A-Z0-9]$/.test(u)) return `CUI_KEY_${u}`;
    if (/^F([1-9]|1[0-2])$/.test(u)) return `CUI_KEY_${u}`;
    const m = {
      TAB: 'CUI_KEY_TAB', ENTER: 'CUI_KEY_ENTER', ESC: 'CUI_KEY_ESCAPE', ESCAPE: 'CUI_KEY_ESCAPE',
      BACKSPACE: 'CUI_KEY_BACKSPACE', DEL: 'CUI_KEY_DELETE', DELETE: 'CUI_KEY_DELETE', SPACE: 'CUI_KEY_SPACE',
      LEFT: 'CUI_KEY_LEFT', RIGHT: 'CUI_KEY_RIGHT', UP: 'CUI_KEY_UP', DOWN: 'CUI_KEY_DOWN',
      HOME: 'CUI_KEY_HOME', END: 'CUI_KEY_END', PAGE_UP: 'CUI_KEY_PAGE_UP', PAGE_DOWN: 'CUI_KEY_PAGE_DOWN',
      '-': 'CUI_KEY_MINUS', MINUS: 'CUI_KEY_MINUS', '=': 'CUI_KEY_EQUAL', EQUAL: 'CUI_KEY_EQUAL',
      ',': 'CUI_KEY_COMMA', COMMA: 'CUI_KEY_COMMA', '.': 'CUI_KEY_PERIOD', PERIOD: 'CUI_KEY_PERIOD',
      '/': 'CUI_KEY_SLASH', SLASH: 'CUI_KEY_SLASH',
    };
    return m[u] || 'CUI_KEY_NONE';
  }
  function parseKeyMods(s) {
    const parts = [];
    for (const tok of String(s || '').toLowerCase().split(/[+\s,]+/).filter(Boolean)) {
      if (tok === 'shift') parts.push('CUI_MOD_SHIFT');
      else if (tok === 'ctrl' || tok === 'control') parts.push('CUI_MOD_CTRL');
      else if (tok === 'alt' || tok === 'opt') parts.push('CUI_MOD_ALT');
      else if (tok === 'super' || tok === 'cmd' || tok === 'meta') parts.push('CUI_MOD_SUPER');
    }
    return parts.length ? parts.join(' | ') : '0';
  }
  function parseKeymapBindings(text) {
    return String(text || '').split('\n').map((l) => l.trim()).filter(Boolean).slice(0, 64).map((line) => {
      const [mods = '', key = '', action = '', cat = ''] = line.split('|').map((t) => t.trim());
      return { mods: parseKeyMods(mods), key: parseKeyName(key), action, category: Math.max(0, Math.trunc(Number(cat) || 0)) };
    });
  }
  function parseCommits(text) {
    return String(text || '').split('\n').map((l) => l.trim()).filter(Boolean).slice(0, 64).map((line) => {
      const [hash = '', message = '', author = '', date = '', refs = '', p0 = '', p1 = ''] = line.split('|').map((t) => t.trim());
      const a = p0 !== '' && Number.isFinite(Number(p0)) ? Math.trunc(Number(p0)) : -1;
      const b = p1 !== '' && Number.isFinite(Number(p1)) ? Math.trunc(Number(p1)) : -1;
      return { hash, message, author, date, refs, p0: a, p1: b };
    });
  }
  function parseGraphNodes(text) {
    return String(text || '').split('\n').map((l) => l.trim()).filter(Boolean).slice(0, 32).map((line) => {
      const [label = '', detail = '', tone = ''] = line.split('|').map((t) => t.trim());
      return { label, detail, tone: TONE_MAP[tone] || null };
    });
  }
  function parseGraphEdges(text, count) {
    return String(text || '').split('\n').map((l) => l.trim()).filter(Boolean).slice(0, 64).map((line) => {
      const [a = '', b = ''] = line.split('|').map((t) => t.trim());
      return { from: Math.trunc(Number(a)), to: Math.trunc(Number(b)) };
    }).filter((e) => Number.isFinite(e.from) && Number.isFinite(e.to) && e.from >= 0 && e.from < count && e.to >= 0 && e.to < count);
  }
  function parseNetRequests(text) {
    return String(text || '').split('\n').map((l) => l.trim()).filter(Boolean).slice(0, 32).map((line) => {
      const [name = '', method = '', st = '', type = '', sz = '', start = '', tms = ''] = line.split('|').map((t) => t.trim());
      const tf = parseFloats(tms, 6);
      while (tf.length < 6) tf.push(0);
      return {
        name, method: method || 'GET', status: Math.trunc(Number(st) || 0), type: type || 'fetch',
        size: Number(sz) || 0, start: Number(start) || 0, timing: tf.slice(0, 6),
      };
    });
  }
  function parseTraceSpans(text) {
    const list = String(text || '').split('\n').map((l) => l.trim()).filter(Boolean).slice(0, 64).map((line) => {
      const [name = '', st = '', en = '', tr = '', dp = ''] = line.split('|').map((t) => t.trim());
      return {
        name, start: Number(st) || 0, end: Number(en) || 0,
        track: Math.max(0, Math.trunc(Number(tr) || 0)), depth: Math.max(0, Math.trunc(Number(dp) || 0)),
      };
    });
    list.sort((a, b) => a.track - b.track || a.depth - b.depth || a.start - b.start || (b.end - b.start) - (a.end - a.start));
    return list;
  }
  function parseTraceMarkers(text) {
    return String(text || '').split('\n').map((l) => l.trim()).filter(Boolean).slice(0, 16).map((line) => {
      const [name = '', tm = '', tone = ''] = line.split('|').map((t) => t.trim());
      return { name, time: Number(tm) || 0, tone: TONE_MAP[tone] || 'CUI_TONE_INFO' };
    });
  }
  function parseTestItems(text) {
    return String(text || '').split('\n').map((l) => l.trim()).filter(Boolean).slice(0, 64).map((line) => {
      const [name = '', dp = '', st = '', dur = '', msg = ''] = line.split('|').map((t) => t.trim());
      const d = Number(dur);
      return {
        name, depth: Math.max(0, Math.trunc(Number(dp) || 0)),
        status: JOB_STATUS_MAP[st.toLowerCase()] || 'CUI_JOB_PENDING',
        duration: dur !== '' && Number.isFinite(d) ? d : -1, message: msg,
      };
    });
  }
  function parseStackFrames(text) {
    return String(text || '').split('\n').map((l) => l.trim()).filter(Boolean).slice(0, 32).map((line) => {
      const [fn = '', file = '', ln = '', col = '', ext = ''] = line.split('|').map((t) => t.trim());
      return { fn, file, line: Math.trunc(Number(ln) || 0), column: Math.trunc(Number(col) || 0), external: ext === 'true' || ext === '1' };
    });
  }
  function parseUptimeServices(text) {
    return String(text || '').split('\n').map((l) => l.trim()).filter(Boolean).slice(0, 16).map((line) => {
      const [name = '', vals = ''] = line.split('|').map((t) => t.trim());
      return { name, days: parseFloats(vals, 90) };
    }).filter((s) => s.days.length > 0);
  }
  function parseTimeHistSeries(text) {
    return String(text || '').split('\n').map((l) => l.trim()).filter(Boolean).slice(0, 8).map((line) => {
      const [name = '', tone = '', vals = ''] = line.split('|').map((t) => t.trim());
      return { name, tone: TONE_MAP[tone] || 'CUI_TONE_INFO', counts: parseFloats(vals, 64) };
    }).filter((s) => s.counts.length > 0);
  }
  function parseCoverageFiles(text) {
    return String(text || '').split('\n').map((l) => l.trim()).filter(Boolean).slice(0, 32).map((line) => {
      const [path = '', ln = '', lh = '', br = '', bh = '', fn = '', fh = ''] = line.split('|').map((t) => t.trim());
      const i = (x) => Math.max(0, Math.trunc(Number(x) || 0));
      return { path, lines: i(ln), linesHit: i(lh), branches: i(br), branchesHit: i(bh), functions: i(fn), functionsHit: i(fh) };
    });
  }
  function parseBlameCommits(text) {
    return String(text || '').split('\n').map((l) => l.trim()).filter(Boolean).slice(0, 32).map((line) => {
      const [hash = '', author = '', summary = '', tm = ''] = line.split('|').map((t) => t.trim());
      return { hash, author, summary, time: Math.trunc(Number(tm) || 0) };
    });
  }
  function parseBlameLines(text) {
    return String(text || '').split('\n').filter((l) => l.trim()).slice(0, 64).map((line) => {
      const idx = line.indexOf('|');
      if (idx < 0) return { commit: 0, code: line };
      const c = Math.trunc(Number(line.slice(0, idx).trim()) || 0);
      const code = line.slice(idx + 1).replace(/^ /, '');
      return { commit: Math.max(0, c), code };
    });
  }
  function parseFeatureFlags(text) {
    return String(text || '').split('\n').map((l) => l.trim()).filter(Boolean).slice(0, 16).map((line) => {
      const [key = '', description = '', ons = '', rolls = ''] = line.split('|').map((t) => t.trim());
      const on = ons ? ons.split(',').map((x) => { const t = x.trim().toLowerCase(); return t === '1' || t === 'true'; }).slice(0, 8) : [];
      const rollout = rolls ? rolls.split(',').map((x) => Math.max(0, Math.min(100, Math.trunc(Number(x.trim()) || 0)))).slice(0, 8) : [];
      while (on.length < 8) on.push(false);
      while (rollout.length < 8) rollout.push(0);
      return { key, description, on, rollout };
    });
  }
  function parseApiEndpoints(text) {
    return String(text || '').split('\n').map((l) => l.trim()).filter(Boolean).slice(0, 32).map((line) => {
      const [method = '', path = '', summary = '', tag = '', dep = ''] = line.split('|').map((t) => t.trim());
      return { method: method || 'GET', path, summary, tag, deprecated: dep === 'true' || dep === '1' };
    });
  }
  function parseNodePins(text) {
    return String(text || '').split('\n').map((l) => l.trim()).filter(Boolean).slice(0, 16).map((line) => {
      const [id = '', label = '', tp = ''] = line.split('|').map((t) => t.trim());
      return { id: Math.trunc(Number(id) || 0), label, type: Math.max(0, Math.trunc(Number(tp) || 0)) };
    });
  }
  function parseNodeLinks(text) {
    return String(text || '').split('\n').map((l) => l.trim()).filter(Boolean).slice(0, 32).map((line) => {
      const [id = '', from = '', to = ''] = line.split('|').map((t) => t.trim());
      return { id: Math.trunc(Number(id) || 0), from: Math.trunc(Number(from) || 0), to: Math.trunc(Number(to) || 0) };
    });
  }
  function parseBoardLinks(text) {
    return String(text || '').split('\n').map((l) => l.trim()).filter(Boolean).slice(0, 32).map((line) => {
      const [id = '', from = '', to = '', label = '', path = '', dash = '', cap = '', tone = ''] = line.split('|').map((t) => t.trim());
      return {
        id: Math.trunc(Number(id) || 0), from: Math.trunc(Number(from) || 0), to: Math.trunc(Number(to) || 0),
        label, path: BOARD_PATH_MAP[path.toLowerCase()] || null, dash: BOARD_DASH_MAP[dash.toLowerCase()] || null,
        endCap: BOARD_CAP_MAP[cap.toLowerCase()] || null, tone: TONE_MAP[tone] || null,
      };
    });
  }
  function parseSelectionActions(text) {
    return String(text || '').split('\n').map((l) => l.trim()).filter(Boolean).slice(0, 8).map((line) => {
      const [icon = '', label = '', tone = ''] = line.split('|').map((t) => t.trim());
      return { icon, label, tone: TONE_MAP[tone] || null };
    });
  }
  function parseLiveCursors(text) {
    return String(text || '').split('\n').map((l) => l.trim()).filter(Boolean).slice(0, 16).map((line) => {
      const [name = '', tone = '', xs = '', ys = '', says = '', away = ''] = line.split('|').map((t) => t.trim());
      return { name, tone: TONE_MAP[tone] || null, x: Number(xs) || 0, y: Number(ys) || 0, says, away: away === 'true' || away === '1' };
    });
  }
  function parsePresencePillUsers(text) {
    return String(text || '').split('\n').map((l) => l.trim()).filter(Boolean).slice(0, 16).map((line) => {
      const [name = '', tone = '', spk = '', away = ''] = line.split('|').map((t) => t.trim());
      return { name, tone: TONE_MAP[tone] || null, speaking: spk === 'true' || spk === '1', away: away === 'true' || away === '1' };
    });
  }
  // A metric's sparkline: the plain numbers between commas: native/designer.c dsg_parse_spark
  function parseSpark(text) {
    return String(text || '').split(',').map((t) => t.trim())
      .filter((t) => /^[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?$/.test(t)).slice(0, 32).map(Number);
  }
  // A one-time code field's box count and its first text: native/designer.c dsg_otp_length and dsg_commit
  const otpLength = (v) => { const n = Math.trunc(Number(v ?? 6)); return Number.isFinite(n) ? Math.min(12, Math.max(1, n)) : 6; };
  const otpInit = (v, len) => [...String(v ?? '')].filter((ch) => ch >= ' ' && ch < '\x7f').slice(0, len).join('');
  // "0, 2": the items that are on, below count and each once: native/designer.c dsg_parse_flags
  function parseIndexes(text, count) {
    const on = new Set();
    for (const t of String(text ?? '').split(',').map((x) => x.trim())) if (/^\d+$/.test(t) && +t < Math.min(count, 32)) on.add(+t);
    return [...on].sort((a, b) => a - b);
  }
  // "09:30" as hour and minute, or null: native/designer.c dsg_parse_time
  function parseTime(v) {
    const m = /^(\d{1,2}):(\d{1,2})$/.exec(String(v ?? '').trim());
    return m && +m[1] < 24 && +m[2] < 60 ? [+m[1], +m[2]] : null;
  }
  // a seed as a whole number 0..4294967295, else 0: native/designer.c dsg_commit
  const seedOf = (v) => { const x = Math.trunc(Number(v)); return Number.isFinite(x) && x >= 0 && x <= 4294967295 ? x : 0; };
  // lines as native/designer.c dsg_split_lines keeps them: a last empty line is dropped, at most 32
  function lines(text) {
    const l = String(text ?? '').split('\n');
    if (l[l.length - 1] === '') l.pop();
    return l.slice(0, 32);
  }
  function colorExpr(spec, key, value) {   // a theme color property as an expression, or null for none
    const prop = spec.props.find((x) => x.key === key);
    const i = prop.options.findIndex((o) => o[0] === value);
    return i > 0 ? prop.options[i][1] : null;
  }

  // ", .field = value" for every option that differs from its zero value.
  function options(spec, props) {
    let out = '';
    for (const p of spec.props) {
      if (!p.c) continue;
      const v = props[p.key];
      let expr = null;
      if (p.kind === 'bool') expr = v === true ? 'true' : null;
      else if (p.kind === 'number') expr = v !== undefined && v !== '' && Number(v) !== 0 ? num(v) : null;
      else if (p.kind === 'size') expr = size(v);
      else if (p.kind === 'icon') expr = v ? iconMacro(v) : null;
      else if (p.kind === 'enum') {
        const i = p.options.findIndex((o) => o[0] === v);
        expr = i > 0 ? p.options[i][1] : null;
      } else expr = v ? str(v) : null;
      if (expr !== null) out += `, .${p.c} = ${expr}`;
    }
    return out;
  }

  // every non-empty line `levels` steps of four spaces deeper
  const indent = (text, levels) => text.split('\n').map((l) => (l ? '    '.repeat(levels) + l : l)).join('\n');

  function items(props) {
    const t = props.items || '';
    return t === '' ? [] : t.split('\n');
  }

  // A table's "columns": one per line, "Title, 120, right". After the title come a width
  // (points, "fill" or a percentage) and an alignment, in any order. native/designer.c
  // dsg_parse_column reads it the same way.
  const ALIGNS = { left: 'CUI_TEXT_LEFT', right: 'CUI_TEXT_RIGHT', center: 'CUI_TEXT_CENTER', end: 'CUI_TEXT_END' };
  function parseColumns(text) {
    return String(text || '').split('\n').filter((l) => l.trim()).slice(0, 16).map((line) => {
      const [title, ...rest] = line.split(',').map((t) => t.trim());
      const col = { title, size: null, points: 0, align: null };
      for (const t of rest) {
        if (ALIGNS[t]) col.align = ALIGNS[t];
        else if (t === 'fill') col.size = '{ CUI_SIZE_GROW, 1 }';
        else {
          const m = /^([-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?)(.*)$/.exec(t);   // a number, as strtof reads it
          if (!m) continue;
          const x = +m[1];
          if (m[2].startsWith('%')) col.size = `{ CUI_SIZE_PERCENT, ${x} }`;
          else { col.size = `{ CUI_SIZE_FIXED, ${x} }`; col.points = x; }
        }
      }
      return col;
    });
  }
  // A table's "rows": one per line, cells between "|", as many cells as columns.
  function parseRows(text, columns) {
    if (!columns) return [];
    return String(text || '').split('\n').filter((l) => l.trim()).map((line) => {
      const cells = line.trim().split('|').map((c) => c.trim());
      return Array.from({ length: columns }, (_, i) => cells[i] ?? '');   // cells past the last column are dropped
    });
  }

  function generate(doc, baseName, opts = {}) {
    const prefix = ident(doc.name || baseName, 'screen');
    const type = `${prefix}_ui`;
    const names = resolveNames(doc);
    const fields = [], arrays = [], handlers = new Map(), inits = [], dataFunctions = [];
    let usesIcons = false, usesText = false;
    const modals = new Set();   // the state fields "opens" and "closes" may name (bool open/trigger)
    const popovers = new Set(); // the ids "opens" and "closes" may name (cui_popover_open/close)
    const texts = new Set();    // the text fields a password strength meter may rate
    walk(doc.root, (n) => {
      const spec = C.byType[n.type];
      if (spec && (spec.modal || spec.trigger)) modals.add(names.get(n.id));
      if (spec && spec.popover) popovers.add(names.get(n.id));
      if (spec && spec.state === 'text') texts.add(names.get(n.id));
    });

    const handlerCall = (p, key) => {
      const h = p[key];
      if (!h || !isIdent(h)) return null;
      handlers.set(h, true);
      return `${h}(ui, s);`;
    };

    function emit(n, depth) {
      const spec = C.byType[n.type];
      const pad = '    '.repeat(depth);
      if (!spec) return `${pad}/* unknown component "${n.type}" */\n`;
      const p = n.props || {};
      const o = options(spec, p);
      if (o.includes('CUI_ICON_') || (n.type === 'icon_button')) usesIcons = true;
      const field = names.get(n.id);
      const ref = field ? `s->${field}` : null;
      // "if (call) ..." with what the event does: open or close a dialog/popover, store a value, call the handler
      const wrap = (call, key, test, first = []) => {
        const acts = [...first];
        if (modals.has(p.opens)) acts.push(`s->${p.opens} = true;`);
        else if (popovers.has(p.opens)) acts.push(`cui_popover_open(ui, ${str(p.opens)});`);
        if (modals.has(p.closes)) acts.push(`s->${p.closes} = false;`);
        else if (popovers.has(p.closes)) acts.push(`cui_popover_close(ui, ${str(p.closes)});`);
        const h = handlerCall(p, key);
        if (h) acts.push(h);
        const cond = test ? test(call) : call;
        if (!acts.length) return `${pad}${call};\n`;
        if (acts.length === 1) return `${pad}if (${cond}) ${acts[0]}\n`;
        return `${pad}if (${cond}) {\n${acts.map((a) => `${pad}    ${a}\n`).join('')}${pad}}\n`;
      };
      const itemsArg = () => {
        const list = items(p);
        if (!list.length) return 'NULL, 0';
        const arr = `${prefix}_${field || n.id}_items`;
        arrays.push(`static const char *const ${arr}[] = { ${list.map(str).join(', ')} };`);
        return `${arr}, ${list.length}`;
      };
      // ", .<c> = <array>" for the "icons" lines beside `count` items, or "" when none has one
      const iconsOpt = (count, c) => {
        const names = String(p.icons || '').split('\n').map((t) => t.trim()).slice(0, Math.min(count, 32));
        if (!names.some(Boolean)) return '';
        usesIcons = true;
        const arr = `${prefix}_${field || n.id}_icons`;
        arrays.push(`static const char *const ${arr}[] = { ${Array.from({ length: count }, (_, k) => (names[k] ? iconMacro(names[k]) : 'NULL')).join(', ')} };`);
        return `, .${c} = ${arr}`;
      };
      const whole = (v, fallback = 0) => num(Math.trunc(Number(v ?? fallback)));
      const initNumber = (lit) => { if (Number(p.value)) inits.push(`    s->${field} = ${lit(p.value)};`); };

      if (n.type === 'split') {   // the first child is the first pane, the others the second
        fields.push(`    float ${field};`);
        if (Number(p.value)) inits.push(`    s->${field} = ${floatLit(p.value)};`);
        const [first, ...rest] = n.children || [];
        const inner = (first ? emit(first, depth + 1) : '') + `${pad}    cui_split_next(ui);\n` + rest.map((c) => emit(c, depth + 1)).join('');
        return `${pad}cui_split(ui, ${str(field)}, &${ref}${o}) {\n${inner}${pad}}\n`;
      }
      if (n.type === 'reorder_list') {
        const kids = (n.children || []).slice(0, 32);
        if (!kids.length) return `${pad}/* reorder list "${field}": no items */\n`;
        fields.push(`    int ${field}[${kids.length}];`);
        inits.push(`    for (int i = 0; i < ${kids.length}; i++) s->${field}[i] = i;`);
        const idx = `${field}_i`;
        const cases = kids.map((c, k) => `${pad}            case ${k}:\n${emit(c, depth + 4)}${pad}                break;\n`).join('');
        return `${pad}cui_reorder_begin(ui, ${str(field)}, ${ref}, ${kids.length});\n` +
          `${pad}for (int ${idx} = 0; ${idx} < ${kids.length}; ${idx}++) {\n` +
          `${pad}    cui_reorder_item(ui, ${idx}) {\n` +
          `${pad}        switch (${ref}[${idx}]) {\n${cases}${pad}        }\n` +
          `${pad}    }\n${pad}}\n` +
          wrap('cui_reorder_end(ui)', 'on_change');
      }
      if (n.type === 'tree') {
        fields.push(`    bool ${field};`);
        if (p.value === true) inits.push(`    s->${field} = true;`);
        const h = handlerCall(p, 'on_click');
        if (!h) {
          const kids = (n.children || []).map((c) => emit(c, depth + 1)).join('');
          const head = `cui_tree(ui, ${str(p.label || '')}, &${ref}${o})`;
          return kids ? `${pad}${head} {\n${kids}${pad}}\n` : `${pad}${head} {}\n`;
        }
        const optsArg = o ? `&(cui_tree_opts){ 0${o} }` : 'NULL';
        const inner = (n.children || []).map((c) => emit(c, depth + 2)).join('');
        return `${pad}{\n` +
          `${pad}    bool open = cui_tree_begin(ui, ${str(p.label || '')}, &${ref}, ${optsArg});\n` +
          `${pad}    if (cui_tree_clicked(ui)) ${h}\n` +
          `${pad}    if (open) {\n${inner}${pad}        cui_tree_end(ui);\n${pad}    }\n${pad}}\n`;
      }
      if (n.type === 'swipe_item') {
        const left = parseSwipeActions(p.left), right = parseSwipeActions(p.right);
        const mkArr = (list, side) => {
          if (!list.length) return 'NULL, 0';
          if (list.some((a) => a.icon)) usesIcons = true;
          const arr = `${prefix}_${field}_${side}`;
          const one = (a) => `{ .icon = ${a.icon ? iconMacro(a.icon) : 'NULL'}, .label = ${str(a.label)}${a.tone ? `, .tone = ${a.tone}` : ''} }`;
          arrays.push(`static const cui_swipe_action ${arr}[] = {\n${list.map((a) => `    ${one(a)},`).join('\n')}\n};`);
          return `${arr}, ${list.length}`;
        };
        const kids = (n.children || []).map((c) => emit(c, depth + 1)).join('');
        return `${pad}cui_swipe_item_begin(ui, ${str(field)}, ${mkArr(left, 'left')}, ${mkArr(right, 'right')});\n` +
          kids + wrap('cui_swipe_item_end(ui)', 'on_click', (c) => `${c} >= 0`);
      }
      if (n.type === 'kanban') {
        const kids = (n.children || []).map((c) => emit(c, depth)).join('');
        const h = handlerCall(p, 'on_change');
        return `${pad}cui_kanban_begin(ui, ${str(field)});\n${kids}${pad}{\n${pad}    cui_kanban_move m;\n` +
          (h ? `${pad}    if (cui_kanban_end(ui, &m)) ${h}\n` : `${pad}    cui_kanban_end(ui, &m);\n${pad}    (void)m;\n`) + `${pad}}\n`;
      }
      if (n.type === 'kanban_column') {
        const kids = (n.children || []).map((c) => emit(c, depth + 1)).join('');
        return `${pad}cui_kanban_column_begin(ui, ${str(p.title || '')}, ${(n.children || []).length}${o});\n${kids}${pad}cui_kanban_column_end(ui);\n`;
      }
      if (n.type === 'kanban_card') {
        const kids = (n.children || []).map((c) => emit(c, depth + 1)).join('');
        return wrap(`cui_kanban_card_begin(ui, ${whole(p.card_id, 1)})`, 'on_click') + kids + `${pad}cui_kanban_card_end(ui);\n`;
      }
      if (n.type === 'carousel') {
        fields.push(`    int ${field};`);
        initNumber(whole);
        const kids = (n.children || []).map((c) => emit(c, depth + 1)).join('');
        const head = `cui_carousel(ui, ${str(field)}, ${(n.children || []).length}, &${ref}${o})`;
        return kids ? `${pad}${head} {\n${kids}${pad}}\n` : `${pad}${head} {}\n`;
      }
      if (n.type === 'card_stack') {
        const kids = n.children || [];
        const optsArg = o ? `&(cui_card_stack_opts){ 0${o} }` : 'NULL';
        const itemsCode = kids.map((c, k) => `${pad}cui_card_stack_item(ui, ${k}) {\n${emit(c, depth + 1)}${pad}}\n`).join('');
        return `${pad}cui_card_stack_begin(ui, ${str(field)}, ${kids.length}, ${optsArg});\n${itemsCode}` +
          wrap('cui_card_stack_end(ui)', 'on_click', (c) => `${c} != 0`);
      }
      if (n.type === 'inspector_group') {
        fields.push(`    bool ${field};`);
        if (p.value === true) inits.push(`    s->${field} = true;`);
        const kids = (n.children || []).map((c) => emit(c, depth + 1)).join('');
        return `${pad}if (cui_inspector_group(ui, ${str(p.title || '')}, &${ref})) {\n${kids}${pad}}\n`;
      }
      if (n.type === 'node_editor') {
        fields.push(`    cui_node_view ${field};`);
        const kids = (n.children || []).map((c) => emit(c, depth + 1)).join('');
        const lks = parseNodeLinks(p.links).map((l) => `${pad}    cui_node_link(ui, ${l.id}, ${l.from}, ${l.to});\n`).join('');
        return `${pad}if (cui_node_editor_begin(ui, ${str(field)}, &${ref}${o})) {\n${kids}${lks}${pad}    cui_node_editor_end(ui);\n${pad}}\n`;
      }
      if (n.type === 'node_card') {
        fields.push(`    float ${field}_x, ${field}_y;`);
        inits.push(`    s->${field}_x = ${floatLit(p.x ?? 30)};`, `    s->${field}_y = ${floatLit(p.y ?? 30)};`);
        const ins = parseNodePins(p.inputs).map((pin) => `${pad}cui_node_input(ui, ${pin.id}, ${str(pin.label)}${pin.type ? `, .type = ${pin.type}` : ''});\n`).join('');
        const outs = parseNodePins(p.outputs).map((pin) => `${pad}cui_node_output(ui, ${pin.id}, ${str(pin.label)}${pin.type ? `, .type = ${pin.type}` : ''});\n`).join('');
        const kids = (n.children || []).map((c) => emit(c, depth + 1)).join('');
        const content = kids ? `${pad}cui_node_content(ui) {\n${kids}${pad}}\n` : '';
        return `${pad}cui_node_begin(ui, ${whole(p.node_id, 1)}, &${ref}_x, &${ref}_y, ${str(p.title || '')}${o});\n${ins}${content}${outs}${pad}cui_node_end(ui);\n`;
      }
      if (n.type === 'board') {
        fields.push(`    cui_node_view ${field};`);
        const kids = (n.children || []).map((c) => emit(c, depth + 1)).join('');
        const lks = parseBoardLinks(p.links).map((l) => {
          const lo = [
            l.path ? `, .path = ${l.path}` : '',
            l.dash ? `, .dash = ${l.dash}` : '',
            l.endCap ? `, .end_cap = ${l.endCap}` : '',
            l.label ? `, .label = ${str(l.label)}` : '',
            l.tone ? `, .tone = ${l.tone}` : '',
          ].join('');
          return `${pad}    cui_board_link(ui, ${l.id}, ${l.from}, ${l.to}${lo});\n`;
        }).join('');
        return `${pad}if (cui_board_begin(ui, ${str(field)}, &${ref}${o})) {\n${kids}${lks}${pad}    cui_board_end(ui);\n${pad}}\n`;
      }
      if (n.type === 'board_item') {
        fields.push(`    cui_rect ${field};`);
        inits.push(`    s->${field} = (cui_rect){ ${floatLit(p.x ?? 40)}, ${floatLit(p.y ?? 40)}, ${floatLit(p.w ?? 180)}, ${floatLit(p.h ?? 0)} };`);
        const kids = (n.children || []).map((c) => emit(c, depth + 1)).join('');
        const head = `cui_board_item(ui, ${whole(p.item_id, 1)}, &${ref}${o})`;
        return kids ? `${pad}${head} {\n${kids}${pad}}\n` : `${pad}${head} {}\n`;
      }
      if (spec.container) {
        let head;
        if (n.type === 'veil') {
          fields.push(`    bool ${field};`);
          if (p.value === true) inits.push(`    s->${field} = true;`);
          head = `cui_veil(ui, ${str(field)}, &${ref}${o})`;
        } else if (spec.state === 'bool') {   // accordion, dialog, sheet, expandable card, dock panel: open while the field is true
          fields.push(`    bool ${field};`);
          if (p.value === true) inits.push(`    s->${field} = true;`);
          head = `cui_${n.type}(ui, ${str(p.title || '')}, &${ref}${o})`;
        } else if (n.type === 'popover' || n.type === 'hover_card' || n.type === 'context_menu' ||
                   n.type === 'title_bar' || n.type === 'menu_bar' || n.type === 'toolbar' ||
                   n.type === 'status_bar' || n.type === 'dock' || n.type === 'dockspace' || n.type === 'spotlight' ||
                   n.type === 'reasoning' || n.type === 'inspector') {
          head = `cui_${n.type}(ui, ${str(field)}${o})`;
        } else if (n.type === 'user_menu') {
          head = `cui_user_menu(ui, ${str(p.name || '')}${o})`;
        } else if (n.type === 'menu' || n.type === 'menu_bar_menu') {
          head = `cui_${n.type}(ui, ${str(p.label || '')}${o})`;
        } else if (n.type === 'dialog_footer' || n.type === 'toolbar_group' || n.type === 'carousel_slide') head = `cui_${n.type}(ui)`;
        else if (n.type === 'grid') head = `cui_box(ui, .dir = CUI_GRID${o})`;
        else head = `cui_${n.type}(ui${o})`;
        const kids = (n.children || []).map((c) => emit(c, depth + 1)).join('');
        return kids ? `${pad}${head} {\n${kids}${pad}}\n` : `${pad}${head} {}\n`;
      }
      switch (n.type) {
        case 'separator': return `${pad}cui_separator(ui);\n`;
        case 'spacer': return `${pad}cui_spacer(ui);\n`;
        case 'heading': return `${pad}cui_heading(ui, ${str(p.text || '')}, ${num(p.level || 2)});\n`;
        case 'text': {
          const fn = (spec.props[1].options.find((x) => x[0] === p.style) || ['', 'cui_text'])[1];
          return `${pad}${fn}(ui, ${str(p.text || '')});\n`;
        }
        case 'button': return wrap(`cui_button(ui, ${str(p.label || '')}${o})`, 'on_click');
        case 'icon_button': return wrap(`cui_icon_button(ui, ${iconMacro(p.icon || 'plus')}${o})`, 'on_click');
        case 'checkbox':
        case 'switch':
          fields.push(`    bool ${field};`);
          if (p.value === true) inits.push(`    s->${field} = true;`);
          return wrap(`cui_${n.type}(ui, ${str(p.label || '')}, &${ref}${o})`, 'on_change');
        case 'slider':
          fields.push(`    float ${field};`);
          if (Number(p.value)) inits.push(`    s->${field} = ${floatLit(p.value)};`);
          return wrap(`cui_slider(ui, ${str(p.label || '')}, &${ref}, ${floatLit(p.min ?? 0)}, ${floatLit(p.max ?? 100)}${o})`, 'on_change');
        case 'input':
        case 'textarea': {
          fields.push(`    char ${field}[${TEXT_CAP}];`);
          if (p.value) usesText = true;
          if (p.value) inits.push(`    snprintf(s->${field}, sizeof s->${field}, "%s", ${str(p.value)});`);
          const call = `cui_${n.type}(ui, ${str(field)}, ${ref}, sizeof ${ref}${o})`;
          return n.type === 'input' ? wrap(call, 'on_submit', (c) => `${c} & CUI_SUBMITTED`)
                                    : wrap(call, 'on_change', (c) => `${c} & CUI_CHANGED`);
        }
        case 'select':
        case 'segmented':
        case 'tabs': {
          fields.push(`    int ${field};`);
          if (Number(p.value)) inits.push(`    s->${field} = ${num(Math.trunc(Number(p.value)))};`);
          return wrap(`cui_${n.type}(ui, ${str(field)}, ${itemsArg()}, &${ref}${o})`, 'on_change');
        }
        case 'radio_group':
          fields.push(`    int ${field};`);
          if (Number(p.value)) inits.push(`    s->${field} = ${num(Math.trunc(Number(p.value)))};`);
          return wrap(`cui_radio_group(ui, ${str(field)}, ${itemsArg()}, &${ref})`, 'on_change');
        case 'link': return wrap(`cui_link(ui, ${str(p.text || '')})`, 'on_click');
        case 'kbd': return `${pad}cui_kbd(ui, ${str(p.text || '')});\n`;
        case 'icon':
          usesIcons = true;
          return `${pad}cui_icon(ui, ${iconMacro(p.icon || 'star')}, ${floatLit(p.size ?? 0)}, ${colorExpr(spec, 'color', p.color) || 'CUI_TRANSPARENT'});\n`;
        case 'search':
          fields.push(`    char ${field}[${TEXT_CAP}];`);
          if (p.value) { usesText = true; inits.push(`    snprintf(s->${field}, sizeof s->${field}, "%s", ${str(p.value)});`); }
          return wrap(`cui_search(ui, ${str(field)}, ${ref}, sizeof ${ref}${o})`, 'on_submit', (c) => `${c} & CUI_SUBMITTED`);
        case 'number':
          fields.push(`    double ${field};`);
          if (Number(p.value)) inits.push(`    s->${field} = ${num(p.value)};`);
          return wrap(`cui_number(ui, ${str(field)}, &${ref}, ${num(p.min ?? 0)}, ${num(p.max ?? 100)}${o})`, 'on_change');
        case 'chip':
          fields.push(`    bool ${field};`);
          if (p.value === true) inits.push(`    s->${field} = true;`);
          return wrap(`cui_chip(ui, ${str(p.label || '')}, &${ref}${o})`, 'on_change');
        case 'rating':
          fields.push(`    int ${field};`);
          if (Number(p.value)) inits.push(`    s->${field} = ${num(Math.trunc(Number(p.value)))};`);
          return wrap(`cui_rating(ui, ${str(field)}, &${ref}, ${num(Math.trunc(Number(p.max ?? 5)))})`, 'on_change');
        case 'range_slider':
          fields.push(`    float ${field}_low, ${field}_high;`);
          if (Number(p.low)) inits.push(`    s->${field}_low = ${floatLit(p.low)};`);
          if (Number(p.high)) inits.push(`    s->${field}_high = ${floatLit(p.high)};`);
          return wrap(`cui_range_slider(ui, ${str(p.label || '')}, &${ref}_low, &${ref}_high, ${floatLit(p.min ?? 0)}, ${floatLit(p.max ?? 100)})`, 'on_change');
        case 'date_picker': {
          fields.push(`    cui_date ${field};`);
          const d = parseDate(p.value);
          if (d) inits.push(`    s->${field} = (cui_date){ ${d.join(', ')} };`);
          return wrap(`cui_date_picker(ui, ${str(field)}, &${ref}${o})`, 'on_change');
        }
        case 'calendar': {
          fields.push(`    cui_date ${field};`);
          const d = parseDate(p.value);
          if (d) inits.push(`    s->${field} = (cui_date){ ${d.join(', ')} };`);
          return wrap(`cui_calendar(ui, ${str(field)}, &${ref})`, 'on_change');
        }
        case 'confirm_popover': return wrap(`cui_confirm_popover(ui, ${str(field)}${o})`, 'on_click');
        case 'menu_item': return wrap(`cui_menu_item(ui, ${str(p.label || '')}${o})`, 'on_click');
        case 'menu_label': return `${pad}cui_menu_label(ui, ${str(p.text || '')});\n`;
        case 'menu_separator': return `${pad}cui_menu_separator(ui);\n`;
        case 'tooltip': return `${pad}cui_tooltip(ui, ${str(p.text || '')});\n`;
        case 'command_palette': {
          fields.push(`    bool ${field};`, `    int ${field}_choice;`);
          if (p.value === true) inits.push(`    s->${field} = true;`);
          const cmds = parseCommands(p.commands);
          let arg = 'NULL, 0';
          if (cmds.length) {
            const arr = `${prefix}_${field}_commands`;
            const one = (c) => `{ .title = ${str(c.title)}${c.icon ? `, .icon = ${iconMacro(c.icon)}` : ''}` +
              `${c.group ? `, .group = ${str(c.group)}` : ''}${c.shortcut ? `, .shortcut = ${str(c.shortcut)}` : ''} }`;
            if (cmds.some((c) => c.icon)) usesIcons = true;
            arrays.push(`static const cui_command ${arr}[] = {\n${cmds.map((c) => `    ${one(c)},`).join('\n')}\n};`);
            arg = `${arr}, ${cmds.length}`;
          }
          const call = `cui_command_palette(ui, &${ref}, ${arg})`;
          return `${pad}{\n${pad}    int r = ${call};\n` + indent(wrap('r', 'on_click', (c) => `${c} >= 0`, [`s->${field}_choice = r;`]), 1) + `${pad}}\n`;
        }
        case 'toast': {
          fields.push(`    bool ${field};`, `    int ${field}_handle;`);
          if (p.value === true) inits.push(`    s->${field} = true;`);
          const show = `${pad}if (${ref}) {\n${pad}    ${ref} = false;\n${pad}    ${ref}_handle = cui_toast(ui, ${str(p.title || '')}${o});\n${pad}}\n`;
          const act = handlerCall(p, 'on_click');
          return show + (act ? `${pad}if (${ref}_handle && cui_toast_action_clicked(ui, ${ref}_handle)) ${act}\n` : '');
        }
        case 'gauge': return `${pad}cui_gauge(ui, ${str(p.label || '')}, ${floatLit(p.value ?? 0)}, ${floatLit(p.size ?? 0)});\n`;
        case 'avatar_group': return `${pad}cui_avatar_group(ui, ${itemsArg()}, ${whole(p.max_visible, 0)}, ${floatLit(p.size ?? 0)});\n`;
        case 'image':
          fields.push(`    cui_texture ${field};`);
          return `${pad}cui_image(ui, ${ref}${o});\n`;
        case 'pattern_meter': {
          const parts = parseMeterParts(p.parts);
          let arg = 'NULL, 0';
          if (parts.length) {
            const arr = `${prefix}_${field}_parts`;
            const one = (pt) => `{ .name = ${str(pt.name)}, .value = ${floatLit(pt.value)}` +
              `${pt.color ? `, .color = ${pt.color}` : ''}${pt.density ? `, .density = ${floatLit(pt.density)}` : ''} }`;
            arrays.push(`static const cui_meter_part ${arr}[] = {\n${parts.map((pt) => `    ${one(pt)},`).join('\n')}\n};`);
            arg = `${arr}, ${parts.length}`;
          }
          return `${pad}cui_pattern_meter(ui, ${str(field)}, ${arg}${o});\n`;
        }
        case 'nav_section': return `${pad}cui_nav_section(ui, ${str(p.title || '')});\n`;
        case 'nav_item': return wrap(`cui_nav_item(ui, ${str(p.label || '')}${o})`, 'on_click');
        case 'breadcrumb': return wrap(`cui_breadcrumb(ui, ${itemsArg()})`, 'on_click', (c) => `${c} >= 0`);
        case 'pagination':
          fields.push(`    int ${field};`);
          if (Number(p.value)) inits.push(`    s->${field} = ${num(Math.trunc(Number(p.value)))};`);
          return wrap(`cui_pagination(ui, ${str(field)}, &${ref}, ${num(Math.trunc(Number(p.count ?? 1)))})`, 'on_change');
        case 'stepper': return `${pad}cui_stepper(ui, ${itemsArg()}, ${num(Math.trunc(Number(p.current ?? 0)))});\n`;
        case 'path_bar': {
          fields.push(`    int ${field};`);
          inits.push(`    s->${field} = -1;`);
          const call = `cui_path_bar(ui, ${str(field)}, ${itemsArg()}${o})`;
          return `${pad}{\n${pad}    cui_path_bar_result r = ${call};\n` + indent(wrap('r.clicked', 'on_click', (c) => `${c} >= 0`, [`s->${field} = r.clicked;`]), 1) + `${pad}}\n`;
        }
        case 'tab_bar': {
          fields.push(`    int ${field};`);
          initNumber(whole);
          const ts = parseTabBar(p.tabs);
          let arg = 'NULL, 0';
          if (ts.length) {
            const arr = `${prefix}_${field}_tabs`;
            const one = (t) => `{ .icon = ${t.icon ? iconMacro(t.icon) : 'NULL'}, .label = ${str(t.label)}${t.badge ? `, .badge = ${t.badge}` : ''} }`;
            if (ts.some((t) => t.icon)) usesIcons = true;
            arrays.push(`static const cui_tab_bar_item ${arr}[] = {\n${ts.map((t) => `    ${one(t)},`).join('\n')}\n};`);
            arg = `${arr}, ${ts.length}`;
          }
          return wrap(`cui_tab_bar(ui, ${str(field)}, ${arg}, &${ref}${o})`, 'on_change');
        }
        case 'toolbar_button':
        case 'toolbar_primary': {
          const ic = p.icon ? (usesIcons = true, iconMacro(p.icon)) : 'NULL';
          return wrap(`cui_${n.type}(ui, ${ic}${o})`, 'on_click');
        }
        case 'toolbar_radio': {
          const iconNames = String(p.icons || '').split('\n').map((t) => t.trim()).filter(Boolean).slice(0, 32);
          if (!iconNames.length) return `${pad}/* toolbar radio "${field}": no icons */\n`;
          usesIcons = true;
          fields.push(`    int ${field};`);
          initNumber(whole);
          const iconArr = `${prefix}_${field}_icons`;
          arrays.push(`static const char *const ${iconArr}[] = { ${iconNames.map(iconMacro).join(', ')} };`);
          const lbls = lines(p.items);
          let labelsOpt = '';
          if (lbls.length >= iconNames.length) {
            const lblArr = `${prefix}_${field}_labels`;
            arrays.push(`static const char *const ${lblArr}[] = { ${lbls.slice(0, iconNames.length).map(str).join(', ')} };`);
            labelsOpt = `, .labels = ${lblArr}`;
          }
          return wrap(`cui_toolbar_radio(ui, ${str(field)}, ${iconArr}, ${iconNames.length}, &${ref}${labelsOpt})`, 'on_change');
        }
        case 'toolbar_cycle':
          fields.push(`    int ${field};`);
          initNumber(whole);
          return wrap(`cui_toolbar_cycle(ui, ${str(field)}, ${itemsArg()}, &${ref}${o})`, 'on_change');
        case 'toolbar_separator': return `${pad}cui_toolbar_separator(ui);\n`;
        case 'toolbar_spacer': return `${pad}cui_toolbar_spacer(ui);\n`;
        case 'doc_tabs': {
          fields.push(`    int ${field};`);
          initNumber(whole);
          const ts = parseDocTabs(p.tabs);
          let arg = 'NULL, 0';
          if (ts.length) {
            const arr = `${prefix}_${field}_tabs`;
            const one = (t) => `{ .title = ${str(t.title)}${t.icon ? `, .icon = ${iconMacro(t.icon)}` : ''}` +
              `${t.tooltip ? `, .tooltip = ${str(t.tooltip)}` : ''}${t.dirty ? ', .dirty = true' : ''} }`;
            if (ts.some((t) => t.icon)) usesIcons = true;
            arrays.push(`static const cui_doc_tab ${arr}[] = {\n${ts.map((t) => `    ${one(t)},`).join('\n')}\n};`);
            arg = `${arr}, ${ts.length}`;
          }
          const call = `cui_doc_tabs(ui, ${str(field)}, ${arg}, &${ref}${o})`;
          const h = handlerCall(p, 'on_change');
          return h ? `${pad}{\n${pad}    cui_doc_tabs_result r = ${call};\n${pad}    if (r.changed) ${h}\n${pad}}\n` : `${pad}${call};\n`;
        }
        case 'status_bar_text': return `${pad}cui_status_bar_text(ui, ${str(p.text || '')}${o});\n`;
        case 'status_bar_item': return wrap(`cui_status_bar_item(ui, ${str(p.label || '')}${o})`, 'on_click');
        case 'status_bar_progress': return `${pad}cui_status_bar_progress(ui, ${floatLit(p.value ?? 0)}${o});\n`;
        case 'status_bar_spacer': return `${pad}cui_status_bar_spacer(ui);\n`;
        case 'dock_item':
          usesIcons = true;
          return wrap(`cui_dock_item(ui, ${iconMacro(p.icon || 'terminal')}, ${str(p.label || '')}${o})`, 'on_click');
        case 'dock_separator': return `${pad}cui_dock_separator(ui);\n`;
        case 'filter_bar': {
          const flts = parseFilters(p.filters);
          if (!flts.length) return `${pad}/* filter bar "${field}": no filters */\n`;
          fields.push(`    uint32_t ${field}_masks[${flts.length}];`, `    char ${field}_search[${TEXT_CAP}];`);
          if (p.value) { usesText = true; inits.push(`    snprintf(s->${field}_search, sizeof s->${field}_search, "%s", ${str(p.value)});`); }
          const defs = flts.map((f, k) => {
            let optArg = 'NULL, 0';
            if (f.options.length) {
              const oArr = `${prefix}_${field}_opts_${k}`;
              arrays.push(`static const char *const ${oArr}[] = { ${f.options.map(str).join(', ')} };`);
              optArg = `${oArr}, ${f.options.length}`;
            }
            if (f.icon) usesIcons = true;
            return `    { .name = ${str(f.name)}${f.icon ? `, .icon = ${iconMacro(f.icon)}` : ''}, .options = ${optArg.split(', ')[0]}, .option_count = ${optArg.split(', ')[1]} },`;
          });
          const fArr = `${prefix}_${field}_fields`;
          arrays.push(`static const cui_filter_field ${fArr}[] = {\n${defs.join('\n')}\n};`);
          return wrap(`cui_filter_bar(ui, ${str(field)}, ${fArr}, ${flts.length}, ${ref}_masks, ${ref}_search, sizeof ${ref}_search)`, 'on_change');
        }
        case 'tree_table': {
          const cols = parseColumns(p.columns);
          const tree = parseTreeRows(p.rows, cols.length);
          if (!cols.length || !tree.nodes.length) return `${pad}/* tree table "${field}": no columns or rows */\n`;
          usesIcons = true;
          fields.push(`    int ${field};`, `    cui_tree_node ${field}_nodes[${tree.nodes.length}];`);
          const colArr = `${prefix}_${field}_columns`;
          const colInit = (c) => `{ .title = ${str(c.title)}${c.points ? `, .width = ${num(c.points)}` : ''}${c.align ? `, .align = ${c.align}` : ''} }`;
          arrays.push(`static const cui_grid_column ${colArr}[] = {\n${cols.map((c) => `    ${colInit(c)},`).join('\n')}\n};`);
          const nodeInitArr = `${prefix}_${field}_init_nodes`;
          const flagExpr = (f) => (f ? 'CUI_TREE_HAS_CHILDREN | CUI_TREE_OPEN' : '0');
          arrays.push(`static const cui_tree_node ${nodeInitArr}[] = {\n${tree.nodes.map((nd) => `    { ${nd.parent}, ${nd.first_child}, ${nd.next_sibling}, ${flagExpr(nd.flags)} },`).join('\n')}\n};`);
          const cellArr = `${prefix}_${field}_cells`;
          arrays.push(`static const char *const ${cellArr}[${tree.cells.length}][${cols.length}] = {\n${tree.cells.map((r) => `    { ${r.map(str).join(', ')} },`).join('\n')}\n};`);
          inits.push(`    s->${field} = -1;`, `    memcpy(s->${field}_nodes, ${nodeInitArr}, sizeof s->${field}_nodes);`);
          const h = handlerCall(p, 'on_click');
          const endLine = h ? `${pad}if (cui_tree_table_end(ui).activated >= 0) ${h}\n` : `${pad}cui_tree_table_end(ui);\n`;
          const extraCells = cols.length > 1 ? `${pad}    for (int c = 1; c < ${cols.length}; c++) cui_data_grid_cell_text(ui, ${cellArr}[r][c]);\n` : '';
          return `${pad}cui_tree_table_begin(ui, ${str(field)}, ${colArr}, ${cols.length}, ${ref}_nodes, ${tree.nodes.length}, .cursor = &${ref}${o});\n` +
            `${pad}for (int r; (r = cui_tree_table_row(ui)) >= 0;) {\n` +
            `${pad}    cui_tree_table_name(ui, ${cellArr}[r][0], (${ref}_nodes[r].flags & CUI_TREE_HAS_CHILDREN) ? CUI_ICON_FOLDER : CUI_ICON_FILE);\n` +
            extraCells +
            `${pad}}\n` + endLine;
        }
        case 'line_chart':
        case 'bar_chart': {
          const ser = parseSeries(p.series);
          if (!ser.length) return `${pad}/* ${n.type} "${field}": no series */\n`;
          const defs = ser.map((s, k) => {
            const vArr = `${prefix}_${field}_s${k}`;
            arrays.push(`static const float ${vArr}[] = { ${s.values.map(floatLit).join(', ')} };`);
            return `    { .name = ${str(s.name)}, .values = ${vArr}, .count = ${s.values.length}${s.color ? `, .color = ${s.color}` : ''} },`;
          });
          const sArr = `${prefix}_${field}_series`;
          arrays.push(`static const cui_series ${sArr}[] = {\n${defs.join('\n')}\n};`);
          const lbls = parseCsv(p.labels, 64);
          let lblOpt = '';
          if (lbls.length) {
            const lArr = `${prefix}_${field}_labels`;
            arrays.push(`static const char *const ${lArr}[] = { ${lbls.map(str).join(', ')} };`);
            lblOpt = `, .labels = ${lArr}, .label_count = ${lbls.length}`;
          }
          return `${pad}cui_${n.type}(ui, ${str(field)}, ${sArr}, ${ser.length}${o}${lblOpt});\n`;
        }
        case 'donut_chart': {
          const its = parseVizItems(p.items);
          if (!its.length) return `${pad}/* donut chart "${field}": no slices */\n`;
          const vArr = `${prefix}_${field}_values`, lArr = `${prefix}_${field}_labels`;
          arrays.push(`static const float ${vArr}[] = { ${its.map((x) => floatLit(x.value)).join(', ')} };`);
          arrays.push(`static const char *const ${lArr}[] = { ${its.map((x) => str(x.label)).join(', ')} };`);
          return `${pad}cui_donut_chart(ui, ${str(field)}, ${vArr}, ${lArr}, ${its.length}${o});\n`;
        }
        case 'sparkline': {
          const vals = parseFloats(p.values, 64);
          if (!vals.length) return `${pad}/* sparkline: no values */\n`;
          const vArr = `${prefix}_${n.id}_values`;
          arrays.push(`static const float ${vArr}[] = { ${vals.map(floatLit).join(', ')} };`);
          return `${pad}cui_sparkline(ui, ${vArr}, ${vals.length}, ${size(p.width) || 'CUI_PX(120)'}, ${floatLit(p.height ?? 28)}, ${colorExpr(spec, 'color', p.color) || 'CUI_COLOR_ACCENT'});\n`;
        }
        case 'heatmap': {
          const mat = parseMatrix(p.values);
          if (!mat.rows || !mat.cols) return `${pad}/* heatmap "${field}": no values */\n`;
          const vArr = `${prefix}_${field}_values`;
          arrays.push(`static const float ${vArr}[] = { ${mat.values.map(floatLit).join(', ')} };`);
          let extra = '';
          const rLbls = parseCsv(p.row_labels, 16);
          if (rLbls.length >= mat.rows) {
            const arr = `${prefix}_${field}_rlabels`;
            arrays.push(`static const char *const ${arr}[] = { ${rLbls.slice(0, mat.rows).map(str).join(', ')} };`);
            extra += `, .row_labels = ${arr}`;
          }
          const cLbls = parseCsv(p.col_labels, 16);
          if (cLbls.length >= mat.cols) {
            const arr = `${prefix}_${field}_clabels`;
            arrays.push(`static const char *const ${arr}[] = { ${cLbls.slice(0, mat.cols).map(str).join(', ')} };`);
            extra += `, .col_labels = ${arr}`;
          }
          return wrap(`cui_heatmap(ui, ${str(field)}, ${vArr}, ${mat.rows}, ${mat.cols}${o}${extra})`, 'on_click', (c) => `${c} >= 0`);
        }
        case 'calendar_heatmap': {
          const vals = parseFloats(p.values, 366);
          if (!vals.length) return `${pad}/* calendar heatmap "${field}": no values */\n`;
          const d = parseDate(p.start) || [2026, 1, 1];
          const vArr = `${prefix}_${field}_values`;
          arrays.push(`static const float ${vArr}[] = { ${vals.map(floatLit).join(', ')} };`);
          return wrap(`cui_calendar_heatmap(ui, ${str(field)}, ((cui_date){ ${d.join(', ')} }), ${vArr}, ${vals.length}${o})`, 'on_click', (c) => `${c} >= 0`);
        }
        case 'treemap':
        case 'funnel':
        case 'split_bar':
        case 'waffle':
        case 'bar_list':
        case 'activity_rings': {
          const its = parseVizItems(p.items);
          if (!its.length) return `${pad}/* ${n.type} "${field}": no items */\n`;
          const arr = `${prefix}_${field}_items`;
          const one = (x) => `{ .label = ${str(x.label)}, .value = ${floatLit(x.value)}${x.color ? `, .color = ${x.color}` : ''} }`;
          arrays.push(`static const cui_viz_item ${arr}[] = {\n${its.map((x) => `    ${one(x)},`).join('\n')}\n};`);
          let extra = '';
          if (n.type === 'treemap') {
            fields.push(`    int ${field};`);
            inits.push(`    s->${field} = -1;`);
            extra = `, .selected = &${ref}`;
          }
          return wrap(`cui_${n.type}(ui, ${str(field)}, ${arr}, ${its.length}${o}${extra})`, 'on_click', (c) => `${c} >= 0`);
        }
        case 'radar_chart': {
          const axes = parseCsv(p.axes, 16);
          const ser = parseSeries(p.series);
          if (axes.length < 3 || !ser.length) return `${pad}/* radar chart "${field}": need at least 3 axes and 1 series */\n`;
          const aArr = `${prefix}_${field}_axes`;
          arrays.push(`static const char *const ${aArr}[] = { ${axes.map(str).join(', ')} };`);
          const defs = ser.map((s, k) => {
            const vals = Array.from({ length: axes.length }, (_, j) => s.values[j] ?? 0);
            const vArr = `${prefix}_${field}_s${k}`;
            arrays.push(`static const float ${vArr}[] = { ${vals.map(floatLit).join(', ')} };`);
            return `    { .name = ${str(s.name)}, .values = ${vArr}, .count = ${axes.length}${s.color ? `, .color = ${s.color}` : ''} },`;
          });
          const sArr = `${prefix}_${field}_series`;
          arrays.push(`static const cui_series ${sArr}[] = {\n${defs.join('\n')}\n};`);
          return wrap(`cui_radar_chart(ui, ${str(field)}, ${sArr}, ${ser.length}, ${aArr}, ${axes.length}${o})`, 'on_click', (c) => `${c} >= 0`);
        }
        case 'sankey': {
          const nds = lines(p.nodes);
          const lnks = parseSankeyLinks(p.links, nds.length);
          if (!nds.length || !lnks.length) return `${pad}/* sankey "${field}": need nodes and links */\n`;
          const nArr = `${prefix}_${field}_nodes`, lArr = `${prefix}_${field}_links`;
          arrays.push(`static const char *const ${nArr}[] = { ${nds.map(str).join(', ')} };`);
          arrays.push(`static const cui_sankey_link ${lArr}[] = {\n${lnks.map((l) => `    { ${l.from}, ${l.to}, ${floatLit(l.value)} },`).join('\n')}\n};`);
          return wrap(`cui_sankey(ui, ${str(field)}, ${nArr}, ${nds.length}, ${lArr}, ${lnks.length}${o})`, 'on_click', (c) => `${c} >= 0`);
        }
        case 'scatter_chart': {
          const ser = parseScatterSeries(p.series);
          if (!ser.length) return `${pad}/* scatter chart "${field}": no series */\n`;
          const defs = ser.map((s, k) => {
            const pArr = `${prefix}_${field}_p${k}`;
            arrays.push(`static const cui_vec2 ${pArr}[] = { ${s.points.map(([x, y]) => `{ ${floatLit(x)}, ${floatLit(y)} }`).join(', ')} };`);
            let szPart = '';
            if (s.sizes) {
              const zArr = `${prefix}_${field}_z${k}`;
              arrays.push(`static const float ${zArr}[] = { ${s.sizes.map(floatLit).join(', ')} };`);
              szPart = `, .sizes = ${zArr}`;
            }
            return `    { .name = ${str(s.name)}, .points = ${pArr}${szPart}, .count = ${s.points.length}${s.color ? `, .color = ${s.color}` : ''} },`;
          });
          const sArr = `${prefix}_${field}_series`;
          arrays.push(`static const cui_scatter_series ${sArr}[] = {\n${defs.join('\n')}\n};`);
          return wrap(`cui_scatter_chart(ui, ${str(field)}, ${sArr}, ${ser.length}${o})`, 'on_click', (c) => `${c} >= 0`);
        }
        case 'candlestick': {
          const cnds = parseCandles(p.candles);
          if (!cnds.length) return `${pad}/* candlestick "${field}": no candles */\n`;
          const cArr = `${prefix}_${field}_candles`;
          arrays.push(`static const cui_candle ${cArr}[] = {\n${cnds.map((c) => `    { ${floatLit(c.open)}, ${floatLit(c.high)}, ${floatLit(c.low)}, ${floatLit(c.close)}, ${floatLit(c.volume)} },`).join('\n')}\n};`);
          let lblOpt = '';
          if (cnds.some((c) => c.label)) {
            const lArr = `${prefix}_${field}_labels`;
            arrays.push(`static const char *const ${lArr}[] = { ${cnds.map((c) => str(c.label)).join(', ')} };`);
            lblOpt = `, .labels = ${lArr}`;
          }
          return `${pad}cui_candlestick(ui, ${str(field)}, ${cArr}, ${cnds.length}${o}${lblOpt});\n`;
        }
        case 'dot_chart': {
          const ser = parseSeries(p.series);
          const count = ser.reduce((m, s) => Math.max(m, s.values.length), 0);
          if (!ser.length || !count) return `${pad}/* dot chart "${field}": no series */\n`;
          const defs = ser.map((s, k) => {
            const vals = Array.from({ length: count }, (_, j) => s.values[j] ?? 0);
            const vArr = `${prefix}_${field}_s${k}`;
            arrays.push(`static const float ${vArr}[] = { ${vals.map(floatLit).join(', ')} };`);
            return `    { .values = ${vArr}, .name = ${str(s.name)}${s.accent ? ', .accent = true' : ''} },`;
          });
          const sArr = `${prefix}_${field}_series`;
          arrays.push(`static const cui_dot_series ${sArr}[] = {\n${defs.join('\n')}\n};`);
          const call = `cui_dot_chart(ui, ${str(field)}, ${sArr}, ${ser.length}, ${count}${o})`;
          const h = handlerCall(p, 'on_click');
          return h ? `${pad}if (${call}.clicked) ${h}\n` : `${pad}${call};\n`;
        }
        case 'event_track': {
          const vals = parseFloats(p.values, 32);
          fields.push(`    double ${field}[32];`, `    int ${field}_count, ${field}_selected;`);
          inits.push(`    s->${field}_selected = -1;`);
          if (vals.length) {
            inits.push(`    s->${field}_count = ${vals.length};`);
            vals.forEach((v, k) => inits.push(`    s->${field}[${k}] = ${num(v)};`));
          }
          const call = `cui_event_track(ui, ${str(field)}, ${ref}, &${ref}_count, 32, ${num(p.min ?? 0)}, ${num(p.max ?? 24)}, .selected = &${ref}_selected${o})`;
          const h = handlerCall(p, 'on_change');
          return h ? `${pad}if (${call}.changed) ${h}\n` : `${pad}${call};\n`;
        }
        case 'spinner': return `${pad}cui_spinner(ui, ${floatLit(p.size ?? 0)}${o});\n`;
        case 'skeleton': return `${pad}cui_skeleton(ui, ${size(p.width) || 'CUI_FIT'}, ${floatLit(p.height ?? 0)});\n`;
        case 'empty_state': return wrap(`cui_empty_state(ui, ${str(p.title || '')}${o})`, 'on_click');
        case 'avatar': return `${pad}cui_avatar(ui, ${str(p.name || '')}${o});\n`;
        case 'list_item': return wrap(`cui_list_item(ui, ${str(p.title || '')}${o})`, 'on_click');
        case 'meter': return `${pad}cui_meter(ui, ${str(p.label || '')}, ${floatLit(p.used ?? 0)}, ${floatLit(p.total ?? 0)}, ${str(p.unit || '')});\n`;
        case 'table':
        case 'data_grid': {
          const grid = n.type === 'data_grid';
          const cols = parseColumns(p.columns), rows = parseRows(p.rows, cols.length);
          if (!cols.length) return `${pad}/* ${spec.title.toLowerCase()} "${field}": no columns */\n`;
          fields.push(`    int ${field};${' '.repeat(Math.max(1, 20 - field.length))}/* the ${grid ? 'clicked' : 'selected'} row, -1 for none */`);
          const sel = p.value === undefined || p.value === '' ? -1 : Math.trunc(Number(p.value));
          if (sel) inits.push(`    s->${field} = ${sel};`);
          const colArr = `${prefix}_${field}_columns`;
          const colInit = (c) => grid
            ? `{ .title = ${str(c.title)}${c.points ? `, .width = ${num(c.points)}` : ''}${c.align ? `, .align = ${c.align}` : ''} }`
            : `{ .title = ${str(c.title)}${c.size ? `, .width = ${c.size}` : ''}${c.align ? `, .align = ${c.align}` : ''} }`;
          arrays.push(`static const ${grid ? 'cui_grid_column' : 'cui_table_column'} ${colArr}[] = {\n${cols.map((c) => `    ${colInit(c)},`).join('\n')}\n};`);
          let count, cell;
          if (p.data === 'code') {
            const fn = `${prefix}_${field}`;
            dataFunctions.push({ rows: `${fn}_rows`, cell: `${fn}_cell`, field, columns: cols.length, sample: rows });
            count = `${fn}_rows(s)`;
            cell = `${fn}_cell(s, r, c)`;
          } else {
            const cellArr = `${prefix}_${field}_cells`;
            const cellRows = rows.length ? rows.map((r) => `    { ${r.map(str).join(', ')} },`).join('\n') : `    { ${str('')} },`;
            arrays.push(`static const char *const ${cellArr}[${Math.max(rows.length, 1)}][${cols.length}] = {\n${cellRows}\n};`);
            count = String(rows.length);
            cell = `${cellArr}[r][c]`;
          }
          // the row loop's body, `levels` deeper than this node
          const body = (rowCall, levels) => indent(wrap(rowCall, 'on_click', null, [`s->${field} = r;`]) +
            `${pad}for (int c = 0; c < ${cols.length}; c++) cui_${grid ? 'data_grid' : 'table'}_cell_text(ui, ${cell});\n`, levels);
          const q = (levels) => pad + '    '.repeat(levels);
          if (!grid) {
            return `${pad}cui_table(ui, ${str(field)}, ${colArr}, ${cols.length}${o}) {\n` +
              `${q(1)}for (int r = 0, rows = ${count}; r < rows; r++) {\n` + body(`cui_table_row(ui, s->${field} == r)`, 2) +
              `${q(1)}}\n${pad}}\n`;
          }
          return `${pad}{\n${q(1)}int first = 0, last = 0;\n` +
            `${q(1)}if (cui_data_grid_begin(ui, ${str(field)}, ${colArr}, ${cols.length}, ${count}, &first, &last${o})) {\n` +
            `${q(2)}for (int r = first; r < last; r++) {\n` + body('cui_data_grid_row(ui, r)', 3) +
            `${q(2)}}\n${q(2)}cui_data_grid_end(ui);\n${q(1)}}\n${pad}}\n`;
        }
        case 'color_picker': {
          fields.push(`    cui_color ${field};`);
          const c = parseHex(p.value);
          if (c) inits.push(`    s->${field} = (cui_color){ ${c.join(', ')}, 255 };`);
          return wrap(`cui_color_picker(ui, ${str(field)}, &${ref})`, 'on_change');
        }
        case 'tag_input':
          fields.push(`    char ${field}[${TEXT_CAP}];${' '.repeat(Math.max(1, 16 - field.length))}/* the tags, separated by commas */`);
          if (p.value) { usesText = true; inits.push(`    snprintf(s->${field}, sizeof s->${field}, "%s", ${str(p.value)});`); }
          return wrap(`cui_tag_input(ui, ${str(field)}, ${ref}, sizeof ${ref}${o})`, 'on_change');
        case 'otp': {
          const len = otpLength(p.length), first = otpInit(p.value, len);
          fields.push(`    char ${field}[${len + 1}];`);
          if (first) inits.push(`    memcpy(s->${field}, ${str(first)}, ${first.length});`);
          return wrap(`cui_otp_input(ui, ${str(field)}, ${ref}, ${len})`, 'on_complete');
        }
        case 'radio_cards': {
          fields.push(`    int ${field};`);
          if (Number(p.value)) inits.push(`    s->${field} = ${num(Math.trunc(Number(p.value)))};`);
          const ch = parseChoices(p.choices);
          let arg = 'NULL, 0';
          if (ch.length) {
            const arr = `${prefix}_${field}_choices`;
            const one = (c) => `{ .title = ${str(c.title)}${c.description ? `, .description = ${str(c.description)}` : ''}` +
              `${c.icon ? `, .icon = ${iconMacro(c.icon)}` : ''}${c.badge ? `, .badge = ${str(c.badge)}` : ''} }`;
            if (ch.some((c) => c.icon)) usesIcons = true;
            arrays.push(`static const cui_choice ${arr}[] = {\n${ch.map((c) => `    ${one(c)},`).join('\n')}\n};`);
            arg = `${arr}, ${ch.length}`;
          }
          return wrap(`cui_radio_cards(ui, ${str(field)}, ${arg}, &${ref}${o})`, 'on_change');
        }
        case 'copy_button': return wrap(`cui_copy_button(ui, ${str(field)}, ${str(p.text || '')})`, 'on_click');
        case 'hold_button': return wrap(`cui_hold_button(ui, ${str(p.label || '')}${o})`, 'on_click');
        case 'password_strength': return `${pad}cui_password_strength(ui, ${texts.has(p.of) ? `s->${p.of}` : '""'});\n`;
        case 'progress_ring': return `${pad}cui_progress_ring(ui, ${str(p.label || '')}, ${floatLit(p.value ?? 0)}, ${floatLit(p.size ?? 0)});\n`;
        case 'metric': {
          const sp = parseSpark(p.spark);
          let spark = '';
          if (sp.length) {
            const arr = `${prefix}_${n.id}_spark`;
            arrays.push(`static const float ${arr}[] = { ${sp.map(floatLit).join(', ')} };`);
            spark = `, .spark = ${arr}, .spark_count = ${sp.length}`;
          }
          return `${pad}cui_metric(ui, ${str(p.label || '')}, ${str(p.value ?? '')}${o}${spark});\n`;
        }
        case 'timeline_item': return `${pad}cui_timeline_item(ui, ${str(p.title || '')}${o});\n`;

        // ---- from "More components"
        case 'expandable_text': return `${pad}cui_expandable_text(ui, ${str(field)}, ${str(p.text || '')}${o});\n`;
        case 'shimmer_text': return `${pad}cui_shimmer_text(ui, ${str(p.text || '')}${o});\n`;
        case 'gradient_text': return `${pad}cui_gradient_text(ui, ${str(p.text || '')}${o});\n`;
        case 'split_button': {   // r: 0 for the main part, 1 + i for menu item i, -1 for nothing
          fields.push(`    int ${field};${' '.repeat(Math.max(1, 20 - field.length))}/* 0: the main part, 1 + i: menu item i */`);
          const call = `cui_split_button(ui, ${str(p.label || '')}, ${itemsArg()}${o}${iconsOpt(items(p).length, 'item_icons')})`;
          return `${pad}{\n${pad}    int r = ${call};\n` + indent(wrap('r', 'on_click', (c) => `${c} >= 0`, [`s->${field} = r;`]), 1) + `${pad}}\n`;
        }
        case 'toggle_group':
        case 'multi_select': {
          const count = items(p).length;
          fields.push(`    bool ${field}[${Math.max(count, 1)}];`);
          for (const k of parseIndexes(p.value, count)) inits.push(`    s->${field}[${k}] = true;`);
          return wrap(`cui_${n.type}(ui, ${str(field)}, ${itemsArg()}, ${ref}${o}${iconsOpt(count, 'icons')})`, 'on_change');
        }
        case 'confirm_button': return wrap(`cui_confirm_button(ui, ${str(p.label || '')}${o})`, 'on_click');
        case 'status_button':
        case 'status_spinner': {
          fields.push(`    cui_status ${field};`);
          const st = spec.props.find((x) => x.key === 'value').options.find((x) => x[0] === p.value);
          if (st && st[1] !== 'CUI_STATUS_IDLE') inits.push(`    s->${field} = ${st[1]};`);
          if (n.type === 'status_spinner') return `${pad}cui_status_spinner(ui, ${str(field)}, ${ref}${o});\n`;
          return wrap(`cui_status_button(ui, ${str(p.label || '')}, ${ref}${o})`, 'on_click');
        }
        case 'inline_edit':
          fields.push(`    char ${field}[${TEXT_CAP}];`);
          if (p.value) { usesText = true; inits.push(`    snprintf(s->${field}, sizeof s->${field}, "%s", ${str(p.value)});`); }
          return wrap(`cui_inline_edit(ui, ${str(field)}, ${ref}, sizeof ${ref}${o})`, 'on_change', (c) => `${c} & CUI_CHANGED`);
        case 'scrub':
        case 'ruler_slider':
          fields.push(`    float ${field};`);
          initNumber(floatLit);
          return wrap(`cui_${n.type}(ui, ${str(p.label || '')}, &${ref}, ${floatLit(p.min ?? 0)}, ${floatLit(p.max ?? 100)}${o})`, 'on_change');
        case 'knob':
        case 'fader':
          fields.push(`    float ${field};`);
          initNumber(floatLit);
          return wrap(`cui_${n.type}(ui, ${str(field)}, &${ref}, ${floatLit(p.min ?? 0)}, ${floatLit(p.max ?? 100)}${o})`, 'on_change');
        case 'money':
          fields.push(`    double ${field};`);
          initNumber(num);
          return wrap(`cui_money_input(ui, ${str(field)}, &${ref}${o})`, 'on_change');
        case 'shortcut_recorder':
          fields.push(`    cui_key_combo ${field};`);
          return wrap(`cui_shortcut_recorder(ui, ${str(field)}, &${ref}${o})`, 'on_change');
        case 'date_range': {
          fields.push(`    cui_date_range ${field};`);
          const a = parseDate(p.start), b = parseDate(p.end), d = (x) => (x ? `{ ${x.join(', ')} }` : '{ 0, 0, 0 }');
          if (a || b) inits.push(`    s->${field} = (cui_date_range){ ${d(a)}, ${d(b)} };`);
          return wrap(`cui_date_range_picker(ui, ${str(field)}, &${ref}${o})`, 'on_change');
        }
        case 'time_picker': {
          fields.push(`    int ${field}_hour, ${field}_minute;`);
          const t = parseTime(p.value);
          if (t && t[0]) inits.push(`    s->${field}_hour = ${t[0]};`);
          if (t && t[1]) inits.push(`    s->${field}_minute = ${t[1]};`);
          return wrap(`cui_time_picker(ui, ${str(field)}, &${ref}_hour, &${ref}_minute${o})`, 'on_change');
        }
        case 'wheel_picker':
        case 'aspect_picker':
          fields.push(`    int ${field};`);
          initNumber(whole);
          if (n.type === 'aspect_picker') return wrap(`cui_aspect_picker(ui, ${str(p.label || '')}, &${ref}${o})`, 'on_change');
          return wrap(`cui_wheel_picker(ui, ${str(field)}, ${itemsArg()}, &${ref}${o})`, 'on_change');
        case 'ratio_slider':
          fields.push(`    float ${field};`);
          initNumber(floatLit);
          return wrap(`cui_ratio_slider(ui, ${str(p.first || '')}, ${str(p.second || '')}, &${ref}${o})`, 'on_change');
        case 'step_slider': {
          fields.push(`    int ${field};`);
          initNumber(whole);
          const lo = Math.trunc(Number(p.min ?? 0)), hi = Math.trunc(Number(p.max ?? 0)), names = lines(p.labels);
          let labels = '';   // the stop names, only with one for every stop: the slider shows labels[value - min]
          if (hi >= lo && names.length >= hi - lo + 1) {
            const arr = `${prefix}_${field}_labels`;
            arrays.push(`static const char *const ${arr}[] = { ${names.map(str).join(', ')} };`);
            labels = `, .labels = ${arr}`;
          }
          return wrap(`cui_step_slider(ui, ${str(p.label || '')}, &${ref}, ${whole(p.min)}, ${whole(p.max)}${o}${labels})`, 'on_change', (c) => `${c} & CUI_WELL_CHANGED`);
        }
        case 'gradient_slider':
          fields.push(`    float ${field};`);
          initNumber(floatLit);
          return wrap(`cui_gradient_slider(ui, ${str(p.label || '')}, &${ref}, ${floatLit(p.min ?? 0)}, ${floatLit(p.max ?? 100)}${o})`, 'on_change', (c) => `${c} & CUI_WELL_CHANGED`);
        case 'seed_field': {
          fields.push(`    uint32_t ${field};`, `    bool ${field}_locked;`);
          const seed = seedOf(p.value);
          if (seed) inits.push(`    s->${field} = ${seed}u;`);
          if (p.locked === true) inits.push(`    s->${field}_locked = true;`);
          return wrap(`cui_seed_field(ui, ${str(p.label || '')}, &${ref}, &${ref}_locked${o})`, 'on_change', (c) => `${c} & CUI_WELL_CHANGED`);
        }
        case 'banner':
          fields.push(`    bool ${field};${' '.repeat(Math.max(1, 20 - field.length))}/* shown */`);
          if (p.value === true) inits.push(`    s->${field} = true;`);
          return wrap(`cui_banner(ui, ${str(p.text || '')}, &${ref}${o})`, 'on_click');
        case 'countdown': return `${pad}cui_countdown(ui, ${str(field)}, ${num(p.seconds ?? 0)}${o});\n`;
        case 'loader': return `${pad}cui_loader(ui${o});\n`;
        case 'status_tag': {
          const st = spec.props.find((x) => x.key === 'status').options.find((x) => x[0] === p.status) || ['pending', 'CUI_TAG_PENDING'];
          return wrap(`cui_status_tag(ui, ${p.label ? str(p.label) : 'NULL'}, ${st[1]}${o})`, 'on_click');
        }
        case 'counter': return `${pad}cui_counter(ui, ${str(field)}, ${num(p.value ?? 0)}${o});\n`;
        case 'radial_gauge':
          return `${pad}cui_radial_gauge(ui, ${str(field)}, ${floatLit(p.value ?? 0)}, ${floatLit(p.min ?? 0)}, ${floatLit(p.max ?? 100)}${o});\n`;
        case 'readout': return `${pad}cui_readout(ui, ${str(p.label || '')}, ${str(p.value ?? '')}${o});\n`;
        case 'theme_switcher':
          fields.push(`    int ${field};`);
          initNumber(whole);
          return wrap(`cui_theme_switcher(ui, &${ref}, ${p.with_system === true ? 'true' : 'false'})`, 'on_change');
        case 'theme_toggle': return wrap('cui_theme_toggle(ui)', 'on_click');
        case 'reactions': {
          const rx = parseReactions(p.items);
          if (!rx.length) return `${pad}/* reactions "${field}": no items */\n`;
          usesIcons = true;
          fields.push(`    cui_reaction ${field}[${rx.length}];`);
          const initArr = `${prefix}_${field}_init`;
          arrays.push(`static const cui_reaction ${initArr}[] = {\n${rx.map((r) => `    { ${iconMacro(r.icon)}, ${r.count}, ${r.active ? 'true' : 'false'} },`).join('\n')}\n};`);
          inits.push(`    memcpy(s->${field}, ${initArr}, sizeof s->${field});`);
          return wrap(`cui_reactions(ui, ${str(field)}, ${ref}, ${rx.length})`, 'on_change', (c) => `${c} >= 0`);
        }
        case 'speed_dial': {
          const acts = parseSpeedActions(p.actions);
          if (!acts.length) return `${pad}/* speed dial "${field}": no actions */\n`;
          usesIcons = true;
          const arr = `${prefix}_${field}_actions`;
          arrays.push(`static const cui_speed_action ${arr}[] = {\n${acts.map((a) => `    { ${iconMacro(a.icon)}, ${str(a.label)} },`).join('\n')}\n};`);
          return wrap(`cui_speed_dial(ui, ${str(field)}, ${arr}, ${acts.length}${o})`, 'on_click', (c) => `${c} >= 0`);
        }
        case 'control_tile':
          fields.push(`    bool ${field};`);
          if (p.value === true) inits.push(`    s->${field} = true;`);
          return wrap(`cui_control_tile(ui, ${str(p.label || '')}, &${ref}${o})`, 'on_change');
        case 'range_calendar': {
          fields.push(`    cui_date_range ${field};`);
          const a = parseDate(p.start), b = parseDate(p.end), d = (x) => (x ? `{ ${x.join(', ')} }` : '{ 0, 0, 0 }');
          if (a || b) inits.push(`    s->${field} = (cui_date_range){ ${d(a)}, ${d(b)} };`);
          return wrap(`cui_range_calendar(ui, ${str(field)}, &${ref}, ${whole(p.months, 1)})`, 'on_change');
        }
        case 'time_dial': {
          fields.push(`    int ${field}_hour, ${field}_minute;`);
          const t = parseTime(p.value);
          if (t && t[0]) inits.push(`    s->${field}_hour = ${t[0]};`);
          if (t && t[1]) inits.push(`    s->${field}_minute = ${t[1]};`);
          return wrap(`cui_time_dial(ui, ${str(field)}, &${ref}_hour, &${ref}_minute, ${floatLit(p.size ?? 0)})`, 'on_change');
        }
        case 'histogram_slider': {
          const bins = parseFloats(p.bins, 64);
          if (!bins.length) return `${pad}/* histogram slider "${field}": no bins */\n`;
          fields.push(`    float ${field}_low, ${field}_high;`);
          if (Number(p.low)) inits.push(`    s->${field}_low = ${floatLit(p.low)};`);
          if (Number(p.high)) inits.push(`    s->${field}_high = ${floatLit(p.high)};`);
          const bArr = `${prefix}_${field}_bins`;
          arrays.push(`static const float ${bArr}[] = { ${bins.map(floatLit).join(', ')} };`);
          return wrap(`cui_histogram_slider(ui, ${str(p.label || '')}, ${bArr}, ${bins.length}, &${ref}_low, &${ref}_high, ${floatLit(p.min ?? 0)}, ${floatLit(p.max ?? 100)}${o})`, 'on_change');
        }
        case 'level_meter': {
          const lvls = parseFloats(p.levels, 8);
          if (!lvls.length) return `${pad}/* level meter "${field}": no levels */\n`;
          const lArr = `${prefix}_${field}_levels`;
          arrays.push(`static const float ${lArr}[] = { ${lvls.map(floatLit).join(', ')} };`);
          return `${pad}cui_level_meter(ui, ${str(field)}, ${lArr}, ${lvls.length}${o});\n`;
        }
        case 'emoji_picker': return wrap(`cui_emoji_picker(ui, ${str(field)}${o})`, 'on_click', (c) => `${c} != NULL`);
        case 'dropzone': return wrap(`cui_dropzone(ui, ${str(field)}${o})`, 'on_click', (c) => `${c} != 0`);
        case 'avatar_upload':
          fields.push(`    cui_texture ${field};`);
          return wrap(`cui_avatar_upload(ui, ${str(field)}, ${str(p.name || '')}, &${ref}, ${floatLit(p.size ?? 0)})`, 'on_change', (c) => `${c} != 0`);
        case 'signature_pad': return wrap(`cui_signature_pad(ui, ${str(field)}${o})`, 'on_change');
        case 'checklist': {
          const steps = parseChecklist(p.steps);
          if (!steps.length) return `${pad}/* checklist "${field}": no steps */\n`;
          fields.push(`    cui_check_step ${field}[${steps.length}];`);
          const initArr = `${prefix}_${field}_init`;
          const one = (st) => `{ .title = ${str(st.title)}${st.description ? `, .description = ${str(st.description)}` : ''}` +
            `${st.action ? `, .action = ${str(st.action)}` : ''}${st.done ? ', .done = true' : ''} }`;
          arrays.push(`static const cui_check_step ${initArr}[] = {\n${steps.map((st) => `    ${one(st)},`).join('\n')}\n};`);
          inits.push(`    memcpy(s->${field}, ${initArr}, sizeof s->${field});`);
          return wrap(`cui_checklist(ui, ${str(field)}, ${ref}, ${steps.length}${o})`, 'on_click', (c) => `${c} >= 0`);
        }
        case 'palette_strip': {
          const cols = parseHexList(p.colors);
          if (!cols.length) return `${pad}/* palette strip "${field}": no colors */\n`;
          fields.push(`    cui_color ${field}[${cols.length}];`, `    bool ${field}_locked[${cols.length}];`, `    uint32_t ${field}_seed;`);
          const initArr = `${prefix}_${field}_init`;
          arrays.push(`static const cui_color ${initArr}[] = { ${cols.map((c) => `{ ${c.join(', ')}, 255 }`).join(', ')} };`);
          inits.push(`    memcpy(s->${field}, ${initArr}, sizeof s->${field});`, `    s->${field}_seed = 7u;`);
          return wrap(`cui_palette_strip(ui, ${str(p.label || '')}, ${ref}, ${ref}_locked, ${cols.length}, .seed = &${ref}_seed${o})`, 'on_change', (c) => `${c} != 0`);
        }
        case 'option_action':
          usesIcons = true;
          fields.push(`    int ${field};`);
          initNumber(whole);
          return wrap(`cui_option_action(ui, ${str(p.label || '')}, ${itemsArg()}, &${ref}, ${iconMacro(p.icon || 'download')}${o})`, 'on_click', (c) => `${c} & CUI_WELL_ACTION`);
        case 'code_block': return `${pad}cui_code_block(ui, ${str(field)}, ${str(p.code || '')}${o});\n`;
        case 'json_view': return `${pad}cui_json_view(ui, ${str(field)}, ${str(p.json || '')}${o});\n`;
        case 'markdown': return `${pad}cui_markdown(ui, ${str(field)}, ${str(p.text || '')}${o});\n`;
        case 'code_editor': {
          fields.push(`    char ${field}[4096];`);
          if (p.value) { usesText = true; inits.push(`    snprintf(s->${field}, sizeof s->${field}, "%s", ${str(p.value)});`); }
          const call = `cui_code_editor(ui, ${str(field)}, ${ref}, sizeof ${ref}${o})`;
          const h = handlerCall(p, 'on_change');
          return h ? `${pad}if (${call}.changed) ${h}\n` : `${pad}${call};\n`;
        }
        case 'diff_view':
          fields.push(`    int ${field};`);
          inits.push(`    s->${field} = -1;`);
          return `${pad}cui_diff_view(ui, ${str(field)}, ${str(p.old_text || '')}, ${str(p.new_text || '')}, .current = &${ref}${o});\n`;
        case 'presence': {
          const us = parsePresence(p.users);
          if (!us.length) return `${pad}/* presence "${field}": no users */\n`;
          const arr = `${prefix}_${field}_users`;
          const one = (u) => `{ .name = ${str(u.name)}${u.color ? `, .color = ${u.color}` : ''}${u.idle ? ', .idle = true' : ''} }`;
          arrays.push(`static const cui_presence_user ${arr}[] = {\n${us.map((u) => `    ${one(u)},`).join('\n')}\n};`);
          return `${pad}cui_presence(ui, ${str(field)}, ${arr}, ${us.length}, ${whole(p.max_visible, 0)}, ${floatLit(p.size ?? 0)});\n`;
        }
        case 'ticker': {
          const ts = parseTicker(p.items);
          if (!ts.length) return `${pad}/* ticker "${field}": no items */\n`;
          const arr = `${prefix}_${field}_items`;
          const one = (t) => `{ .label = ${str(t.label)}${t.value ? `, .value = ${str(t.value)}` : ''}${t.delta ? `, .delta = ${floatLit(t.delta)}` : ''} }`;
          arrays.push(`static const cui_ticker_item ${arr}[] = {\n${ts.map((t) => `    ${one(t)},`).join('\n')}\n};`);
          return `${pad}cui_ticker(ui, ${str(field)}, ${arr}, ${ts.length}${o});\n`;
        }
        case 'dot_display': return `${pad}cui_dot_display(ui, ${str(p.text || '')}${o});\n`;
        case 'number_roll':
        case 'typewriter':
        case 'text_reveal': return `${pad}cui_${n.type}(ui, ${str(field)}, ${str(p.text || '')}${o});\n`;
        case 'word_rotate': return `${pad}cui_word_rotate(ui, ${str(field)}, ${itemsArg()}, ${floatLit(p.interval ?? 2)}${o});\n`;
        // ---- Package 5: AI & Chat, Planning, Media
        case 'chat_divider': return `${pad}cui_chat_divider(ui, ${str(p.label || '')});\n`;
        case 'chat_message': return `${pad}cui_chat_message(ui, ${str(p.text || '')}${o});\n`;
        case 'typing_indicator': return `${pad}cui_typing_indicator(ui, ${str(p.name || '')});\n`;
        case 'comment':
          fields.push(`    int ${field}_likes;`, `    bool ${field}_liked;`);
          if (Number(p.likes)) inits.push(`    s->${field}_likes = ${whole(p.likes)};`);
          if (p.liked === true) inits.push(`    s->${field}_liked = true;`);
          return wrap(`cui_comment(ui, ${str(field)}, ${str(p.author || '')}, ${str(p.text || '')}, .likes = &${ref}_likes, .liked = &${ref}_liked${o})`, 'on_click', (c) => `${c} != 0`);
        case 'tool_call': return `${pad}cui_tool_call(ui, ${str(field)}, ${str(p.name || '')}${o});\n`;
        case 'agent_plan': {
          const steps = parsePlanSteps(p.steps);
          if (!steps.length) return `${pad}/* agent plan "${field}": no steps */\n`;
          const arr = `${prefix}_${field}_steps`;
          const one = (st) => `{ .title = ${str(st.title)}${st.detail ? `, .detail = ${str(st.detail)}` : ''}, .status = ${st.status} }`;
          arrays.push(`static const cui_plan_step ${arr}[] = {\n${steps.map((st) => `    ${one(st)},`).join('\n')}\n};`);
          return wrap(`cui_agent_plan(ui, ${str(field)}, ${arr}, ${steps.length}${o})`, 'on_click', (c) => `${c} >= 0`);
        }
        case 'agent_status': return `${pad}cui_agent_status(ui, ${str(p.text || '')}${o});\n`;
        case 'citation':
          return wrap(`cui_citation(ui, ${whole(p.number, 1)}, &(cui_source){ .title = ${p.title ? str(p.title) : 'NULL'}, .url = ${str(p.url || '')}, .snippet = ${p.snippet ? str(p.snippet) : 'NULL'} })`, 'on_click');
        case 'source_list': {
          const srcs = parseSources(p.sources);
          if (!srcs.length) return `${pad}/* source list "${field}": no sources */\n`;
          const arr = `${prefix}_${field}_sources`;
          const one = (sc) => `{ .title = ${sc.title ? str(sc.title) : 'NULL'}, .url = ${str(sc.url)}${sc.snippet ? `, .snippet = ${str(sc.snippet)}` : ''} }`;
          arrays.push(`static const cui_source ${arr}[] = {\n${srcs.map((sc) => `    ${one(sc)},`).join('\n')}\n};`);
          return wrap(`cui_source_list(ui, ${str(field)}, ${arr}, ${srcs.length})`, 'on_click', (c) => `${c} >= 0`);
        }
        case 'context_meter': {
          const pts = parseVizItems(p.parts);
          let extra = '';
          if (pts.length) {
            const arr = `${prefix}_${field}_parts`;
            const one = (x) => `{ .label = ${str(x.label)}, .value = ${floatLit(x.value)}${x.color ? `, .color = ${x.color}` : ''} }`;
            arrays.push(`static const cui_viz_item ${arr}[] = {\n${pts.map((x) => `    ${one(x)},`).join('\n')}\n};`);
            extra = `, .parts = ${arr}, .part_count = ${pts.length}`;
          }
          return `${pad}cui_context_meter(ui, ${str(field)}, ${floatLit(p.used ?? 0)}, ${floatLit(p.limit ?? 128000)}${o}${extra});\n`;
        }
        case 'response_actions':
          fields.push(`    int ${field};`);
          return wrap(`cui_response_actions(ui, ${str(field)}, .vote = &${ref}${o})`, 'on_click', (c) => `${c} != 0`);
        case 'prompt_suggestions': {
          const its = parsePrompts(p.items);
          if (!its.length) return `${pad}/* prompt suggestions "${field}": no items */\n`;
          if (its.some((x) => x.icon)) usesIcons = true;
          const arr = `${prefix}_${field}_items`;
          const one = (x) => `{ .icon = ${x.icon ? iconMacro(x.icon) : 'NULL'}, .title = ${str(x.title)}${x.detail ? `, .detail = ${str(x.detail)}` : ''} }`;
          arrays.push(`static const cui_prompt_suggestion ${arr}[] = {\n${its.map((x) => `    ${one(x)},`).join('\n')}\n};`);
          return wrap(`cui_prompt_suggestions(ui, ${str(field)}, ${arr}, ${its.length}${o})`, 'on_click', (c) => `${c} >= 0`);
        }
        case 'model_picker': {
          const ms = parseModels(p.models);
          if (!ms.length) return `${pad}/* model picker "${field}": no models */\n`;
          if (ms.some((x) => x.icon)) usesIcons = true;
          fields.push(`    int ${field};`);
          initNumber(whole);
          const arr = `${prefix}_${field}_models`;
          const one = (x) => `{ .name = ${str(x.name)}${x.detail ? `, .detail = ${str(x.detail)}` : ''}${x.badge ? `, .badge = ${str(x.badge)}` : ''}${x.icon ? `, .icon = ${iconMacro(x.icon)}` : ''} }`;
          arrays.push(`static const cui_model ${arr}[] = {\n${ms.map((x) => `    ${one(x)},`).join('\n')}\n};`);
          return wrap(`cui_model_picker(ui, ${str(field)}, ${arr}, ${ms.length}, &${ref}${o})`, 'on_change');
        }
        case 'chat_composer':
          fields.push(`    char ${field}[${TEXT_CAP}];`);
          if (p.value) { usesText = true; inits.push(`    snprintf(s->${field}, sizeof s->${field}, "%s", ${str(p.value)});`); }
          return wrap(`cui_chat_composer(ui, ${str(field)}, ${ref}, sizeof ${ref}${o})`, 'on_submit', (c) => `${c} & CUI_COMPOSER_SEND`);
        case 'voice_orb': {
          const st = spec.props.find((x) => x.key === 'state').options.find((x) => x[0] === p.state) || ['idle', 'CUI_VOICE_IDLE'];
          return wrap(`cui_voice_orb(ui, ${str(field)}, ${st[1]}, ${floatLit(p.level ?? 0)}${o})`, 'on_click');
        }
        case 'voice_wave': {
          const lvls = parseFloats(p.levels, 128);
          if (!lvls.length) return `${pad}/* voice wave "${field}": no levels */\n`;
          const lArr = `${prefix}_${field}_levels`;
          arrays.push(`static const float ${lArr}[] = { ${lvls.map(floatLit).join(', ')} };`);
          let extra = '';
          if (p.seekable === true) {
            fields.push(`    float ${field};`);
            initNumber(floatLit);
            extra = `, .progress = &${ref}`;
          }
          return wrap(`cui_voice_wave(ui, ${str(field)}, ${lArr}, ${lvls.length}${o}${extra})`, 'on_change');
        }
        case 'voice_note': {
          const lvls = parseFloats(p.levels, 128);
          if (!lvls.length) return `${pad}/* voice note "${field}": no levels */\n`;
          const lArr = `${prefix}_${field}_levels`;
          arrays.push(`static const float ${lArr}[] = { ${lvls.map(floatLit).join(', ')} };`);
          fields.push(`    cui_voice_note ${field};`);
          inits.push(`    s->${field} = (cui_voice_note){ .levels = ${lArr}, .count = ${lvls.length}, .position = ${floatLit(p.position ?? 0)}, .duration = ${floatLit(p.duration ?? 15)}, .speed = 1.0f };`);
          return wrap(`cui_voice_note(ui, ${str(field)}, &${ref}${o})`, 'on_click', (c) => `${c} != 0`);
        }
        case 'voice_session': {
          const lvls = parseFloats(p.levels, 128);
          const st = spec.props.find((x) => x.key === 'state').options.find((x) => x[0] === p.state) || ['idle', 'CUI_VOICE_IDLE'];
          fields.push(`    bool ${field};`);
          if (p.value === true) inits.push(`    s->${field} = true;`);
          let arg = 'NULL, 0';
          if (lvls.length) {
            const lArr = `${prefix}_${field}_levels`;
            arrays.push(`static const float ${lArr}[] = { ${lvls.map(floatLit).join(', ')} };`);
            arg = `${lArr}, ${lvls.length}`;
          }
          return wrap(`cui_voice_session(ui, ${str(field)}, ${st[1]}, ${arg}, .muted = &${ref}${o})`, 'on_click', (c) => `${c} != 0`);
        }
        case 'week_calendar': {
          const evs = parseWeekEvents(p.events);
          const sd = parseDate(p.start) || [2026, 11, 23];
          let arg = 'NULL, 0';
          if (evs.length) {
            fields.push(`    cui_cal_event ${field}[${evs.length}];`);
            const initArr = `${prefix}_${field}_init`;
            const one = (e) => `{ .title = ${str(e.title)}${e.detail ? `, .detail = ${str(e.detail)}` : ''}, .day = ${e.day}, .start = ${floatLit(e.start)}, .end = ${floatLit(e.end)}${e.tone ? `, .tone = ${e.tone}` : ''} }`;
            arrays.push(`static const cui_cal_event ${initArr}[] = {\n${evs.map((e) => `    ${one(e)},`).join('\n')}\n};`);
            inits.push(`    memcpy(s->${field}, ${initArr}, sizeof s->${field});`);
            arg = `${ref}, ${evs.length}`;
          }
          return wrap(`cui_week_calendar(ui, ${str(field)}, ((cui_date){ ${sd.join(', ')} }), ${arg}${o})`, 'on_click', (c) => `${c} >= 0`);
        }
        case 'month_calendar': {
          const evs = parseMonthEvents(p.events);
          const md = parseDate(p.month) || [2026, 11, 1];
          const td = parseDate(p.today);
          fields.push(`    cui_date ${field}, ${field}_selected;`);
          inits.push(`    s->${field} = (cui_date){ ${md.join(', ')} };`);
          let arg = 'NULL, 0';
          if (evs.length) {
            const arr = `${prefix}_${field}_events`;
            const one = (e) => `{ .title = ${str(e.title)}, .start = { ${e.start.join(', ')} }, .end = { ${e.end.join(', ')} }${e.time ? `, .time = ${floatLit(e.time)}` : ''}${e.allDay ? ', .all_day = true' : ''}${e.tone ? `, .tone = ${e.tone}` : ''} }`;
            arrays.push(`static const cui_month_event ${arr}[] = {\n${evs.map((e) => `    ${one(e)},`).join('\n')}\n};`);
            arg = `${arr}, ${evs.length}`;
          }
          const todayOpt = td ? `, .today = ((cui_date){ ${td.join(', ')} })` : '';
          const call = `cui_month_calendar(ui, ${str(field)}, &${ref}, ${arg}, .selected = &${ref}_selected${todayOpt}${o})`;
          const h = handlerCall(p, 'on_click');
          return h ? `${pad}if (${call}.event >= 0) ${h}\n` : `${pad}${call};\n`;
        }
        case 'gantt': {
          const tks = parseGanttTasks(p.tasks);
          if (!tks.length) return `${pad}/* gantt "${field}": no tasks */\n`;
          const od = parseDate(p.origin) || [2026, 11, 1];
          fields.push(`    cui_gantt_task ${field}[${tks.length}];`);
          const initArr = `${prefix}_${field}_init`;
          const one = (t) => `{ .name = ${str(t.name)}${t.owner ? `, .owner = ${str(t.owner)}` : ''}, .start = ${t.start}, .end = ${t.end}, .progress = ${floatLit(t.progress)}${t.tone ? `, .tone = ${t.tone}` : ''}, .depends_on = ${t.dependsOn} }`;
          arrays.push(`static const cui_gantt_task ${initArr}[] = {\n${tks.map((t) => `    ${one(t)},`).join('\n')}\n};`);
          inits.push(`    memcpy(s->${field}, ${initArr}, sizeof s->${field});`);
          return wrap(`cui_gantt(ui, ${str(field)}, ${ref}, ${tks.length}, ((cui_date){ ${od.join(', ')} }), ${whole(p.days, 21)}${o})`, 'on_click', (c) => `${c} >= 0`);
        }
        case 'waveform': {
          const pks = parseFloats(p.peaks, 128);
          if (!pks.length) return `${pad}/* waveform "${field}": no peaks */\n`;
          fields.push(`    float ${field};`);
          initNumber(floatLit);
          const pArr = `${prefix}_${field}_peaks`;
          arrays.push(`static const float ${pArr}[] = { ${pks.map(floatLit).join(', ')} };`);
          return wrap(`cui_waveform(ui, ${str(field)}, ${pArr}, ${pks.length}, &${ref}${o})`, 'on_change');
        }
        case 'now_playing': {
          fields.push(`    cui_now_playing ${field};`);
          const col = colorExpr(spec, 'art_color', p.art_color);
          inits.push(`    s->${field} = (cui_now_playing){ .title = ${str(p.title || '')}, .artist = ${str(p.artist || '')}${col ? `, .art_color = ${col}` : ''}, .position = ${floatLit(p.position ?? 0)}, .duration = ${floatLit(p.duration ?? 180)}, .playing = ${p.playing === true ? 'true' : 'false'} };`);
          return wrap(`cui_now_playing(ui, ${str(field)}, &${ref}${o})`, 'on_click', (c) => `${c} != 0`);
        }
        case 'image_compare':
          fields.push(`    cui_texture ${field}_before, ${field}_after;`, `    float ${field}_pos;`);
          inits.push(`    s->${field}_pos = ${floatLit(p.value ?? 0.5)};`);
          return wrap(`cui_image_compare(ui, ${str(field)}, ${ref}_before, ${ref}_after, &${ref}_pos${o})`, 'on_change');
        case 'image_viewer':
          fields.push(`    cui_texture ${field}_tex;`, `    cui_image_view ${field}_view;`);
          return `${pad}cui_image_viewer(ui, ${str(field)}, ${ref}_tex, ${whole(p.image_w, 640)}, ${whole(p.image_h, 400)}, &${ref}_view${o});\n`;
        case 'cropper':
          fields.push(`    cui_texture ${field}_tex;`, `    cui_rect ${field}_crop;`);
          return wrap(`cui_cropper(ui, ${str(field)}, ${ref}_tex, ${whole(p.image_w, 640)}, ${whole(p.image_h, 400)}, &${ref}_crop${o})`, 'on_change');
        case 'prop_float':
          fields.push(`    float ${field};`);
          initNumber(floatLit);
          return wrap(`cui_prop_float(ui, ${str(p.label || '')}, &${ref}${o})`, 'on_change');
        case 'prop_int':
          fields.push(`    int ${field};`);
          initNumber(whole);
          return wrap(`cui_prop_int(ui, ${str(p.label || '')}, &${ref}${o})`, 'on_change');
        case 'prop_text':
          fields.push(`    char ${field}[${TEXT_CAP}];`);
          if (p.value) { usesText = true; inits.push(`    snprintf(s->${field}, sizeof s->${field}, "%s", ${str(p.value)});`); }
          return wrap(`cui_prop_text(ui, ${str(p.label || '')}, ${ref}, sizeof ${ref}${o})`, 'on_change');
        case 'prop_bool':
          fields.push(`    bool ${field};`);
          if (p.value === true) inits.push(`    s->${field} = true;`);
          return wrap(`cui_prop_bool(ui, ${str(p.label || '')}, &${ref}${o})`, 'on_change');
        case 'prop_enum':
          fields.push(`    int ${field};`);
          initNumber(whole);
          return wrap(`cui_prop_enum(ui, ${str(p.label || '')}, ${itemsArg()}, &${ref}${o})`, 'on_change');
        case 'prop_color': {
          fields.push(`    cui_color ${field};`);
          const rgb = parseHex(p.value);
          if (rgb) inits.push(`    s->${field} = (cui_color){ ${rgb.join(', ')}, 255 };`);
          return wrap(`cui_prop_color(ui, ${str(p.label || '')}, &${ref}${o})`, 'on_change');
        }
        case 'prop_vec': {
          const cnt = Math.max(2, Math.min(4, whole(p.components, 3)));
          const vals = parseFloats(p.value, 4);
          fields.push(`    float ${field}[4];`);
          for (let k = 0; k < Math.min(cnt, vals.length); k++) {
            if (vals[k]) inits.push(`    s->${field}[${k}] = ${floatLit(vals[k])};`);
          }
          return wrap(`cui_prop_vec${cnt}(ui, ${str(p.label || '')}, ${ref}${o})`, 'on_change');
        }
        case 'log_view': {
          const lns = parseLogLines(p.lines);
          fields.push(`    cui_log_line ${field}_lines[64];`, `    char ${field}_text[4096];`, `    cui_log_buffer ${field};`);
          inits.push(`    cui_log_init(&s->${field}, s->${field}_lines, 64, s->${field}_text, sizeof s->${field}_text);`);
          lns.forEach((l, idx) => {
            inits.push(`    cui_log_append_text(&s->${field}, ${l.level}, ${num(idx * 1.25)}, ${str(l.message)}, -1);`);
          });
          return `${pad}cui_log_view(ui, ${str(field)}, &${ref}${o});\n`;
        }
        case 'terminal': {
          fields.push(`    char ${field}_text[4096];`, `    cui_terminal_line ${field}_lines[64];`, `    cui_terminal_buffer ${field};`);
          inits.push(`    cui_terminal_init(&s->${field}, s->${field}_text, sizeof s->${field}_text, s->${field}_lines, 64);`);
          if (p.output) inits.push(`    cui_terminal_write(&s->${field}, ${str(p.output)}, -1);`);
          const h = handlerCall(p, 'on_submit');
          const call = `cui_terminal(ui, ${str(field)}, &${ref}${o})`;
          return h ? `${pad}if (${call}.command) ${h}\n` : `${pad}${call};\n`;
        }
        case 'hex_view': {
          const bs = parseHexBytes(p.bytes);
          if (!bs.length) return `${pad}/* hex view "${field}": no bytes */\n`;
          fields.push(`    cui_hex_selection ${field};`);
          const dArr = `${prefix}_${field}_bytes`;
          arrays.push(`static const uint8_t ${dArr}[] = { ${bs.map((b) => '0x' + b.toString(16).padStart(2, '0')).join(', ')} };`);
          let extra = '';
          const baseVal = p.base ? Number(p.base) : 0;
          if (Number.isFinite(baseVal) && baseVal > 0) extra += `, .base = ${Math.trunc(baseVal)}ULL`;
          const rngs = parseHexRanges(p.ranges);
          if (rngs.length) {
            const rArr = `${prefix}_${field}_ranges`;
            const one = (r) => `{ .offset = ${r.offset}, .length = ${r.length}, .tone = ${r.tone}${r.label ? `, .label = ${str(r.label)}` : ''} }`;
            arrays.push(`static const cui_hex_range ${rArr}[] = {\n${rngs.map((r) => `    ${one(r)},`).join('\n')}\n};`);
            extra += `, .ranges = ${rArr}, .range_count = ${rngs.length}`;
          }
          const h = handlerCall(p, 'on_change');
          const call = `cui_hex_view(ui, ${str(field)}, ${dArr}, ${bs.length}, &${ref}${o}${extra})`;
          return h ? `${pad}if (${call}.selection_changed) ${h}\n` : `${pad}${call};\n`;
        }
        case 'flame_graph': {
          const sp = parseFlameSpans(p.spans);
          if (!sp.length) return `${pad}/* flame graph "${field}": no spans */\n`;
          fields.push(`    cui_flame_view ${field}_view;`, `    int ${field}_selected;`);
          inits.push(`    s->${field}_selected = -1;`);
          const sArr = `${prefix}_${field}_spans`;
          const one = (x) => `{ .name = ${str(x.name)}, .start = ${num(x.start)}, .end = ${num(x.end)}, .depth = ${x.depth} }`;
          arrays.push(`static const cui_flame_span ${sArr}[] = {\n${sp.map((x) => `    ${one(x)},`).join('\n')}\n};`);
          const h = handlerCall(p, 'on_click');
          const call = `cui_flame_graph(ui, ${str(field)}, ${sArr}, ${sp.length}, &${ref}_view, &${ref}_selected${o})`;
          return h ? `${pad}if (${call}.selection_changed) ${h}\n` : `${pad}${call};\n`;
        }
        case 'curve_editor': {
          const ks = parseCurveKeys(p.keys);
          fields.push(`    cui_curve_key ${field}[16];`, `    int ${field}_count;`);
          if (ks.length) {
            const kArr = `${prefix}_${field}_init`;
            const one = (k) => `{ .x = ${floatLit(k.x)}, .y = ${floatLit(k.y)}, .mode = ${k.mode} }`;
            arrays.push(`static const cui_curve_key ${kArr}[] = {\n${ks.map((k) => `    ${one(k)},`).join('\n')}\n};`);
            inits.push(`    memcpy(s->${field}, ${kArr}, sizeof ${kArr});`, `    s->${field}_count = ${ks.length};`);
          }
          const h = handlerCall(p, 'on_change');
          const call = `cui_curve_editor(ui, ${str(field)}, ${ref}, &${ref}_count, 16${o})`;
          return h ? `${pad}if (${call}.changed) ${h}\n` : `${pad}${call};\n`;
        }
        case 'gradient_editor': {
          const st = parseGradientStops(p.stops);
          fields.push(`    cui_gradient_stop ${field}[16];`, `    int ${field}_count;`);
          if (st.length) {
            const gArr = `${prefix}_${field}_init`;
            const one = (x) => `{ .pos = ${floatLit(x.pos)}, .color = { ${x.rgb.join(', ')}, 255 } }`;
            arrays.push(`static const cui_gradient_stop ${gArr}[] = {\n${st.map((x) => `    ${one(x)},`).join('\n')}\n};`);
            inits.push(`    memcpy(s->${field}, ${gArr}, sizeof ${gArr});`, `    s->${field}_count = ${st.length};`);
          }
          const h = handlerCall(p, 'on_change');
          const call = `cui_gradient_editor(ui, ${str(field)}, ${ref}, &${ref}_count, 16${o})`;
          return h ? `${pad}if (${call}.changed) ${h}\n` : `${pad}${call};\n`;
        }
        case 'timeline_editor': {
          const tr = parseTimelineTracks(p.tracks);
          if (!tr.length) return `${pad}/* timeline editor "${field}": no tracks */\n`;
          if (tr.some((t) => t.icon)) usesIcons = true;
          fields.push(`    cui_timeline_track ${field}_tracks[${tr.length}];`, `    cui_timeline_clip ${field}_clips[${tr.length}];`, `    float ${field}_time;`);
          if (Number(p.value)) inits.push(`    s->${field}_time = ${floatLit(p.value)};`);
          tr.forEach((t, k) => {
            if (t.hasClip) {
              inits.push(`    s->${field}_clips[${k}] = (cui_timeline_clip){ .start = ${floatLit(t.clipStart)}, .end = ${floatLit(t.clipEnd)}, .name = ${str(t.clipName)} };`);
            }
            inits.push(`    s->${field}_tracks[${k}] = (cui_timeline_track){ .name = ${str(t.name)}${t.icon ? `, .icon = ${iconMacro(t.icon)}` : ''}${t.hasClip ? `, .clips = &s->${field}_clips[${k}], .clip_count = 1` : ''} };`);
          });
          const h = handlerCall(p, 'on_change');
          const call = `cui_timeline_editor(ui, ${str(field)}, ${ref}_tracks, ${tr.length}, &${ref}_time${o})`;
          return h ? `${pad}if (${call}.changed) ${h}\n` : `${pad}${call};\n`;
        }
        case 'kv_editor': {
          const ps = parseKvPairs(p.pairs);
          fields.push(`    cui_kv_pair ${field}[32];`, `    int ${field}_count;`);
          if (ps.length) {
            const pArr = `${prefix}_${field}_init`;
            const one = (x) => `{ .key = ${str(x.key)}, .value = ${str(x.value)}, .enabled = ${x.enabled ? 'true' : 'false'}, .secret = ${x.secret ? 'true' : 'false'} }`;
            arrays.push(`static const cui_kv_pair ${pArr}[] = {\n${ps.map((x) => `    ${one(x)},`).join('\n')}\n};`);
            inits.push(`    memcpy(s->${field}, ${pArr}, sizeof ${pArr});`, `    s->${field}_count = ${ps.length};`);
          }
          return wrap(`cui_kv_editor(ui, ${str(field)}, ${ref}, &${ref}_count, 32${o})`, 'on_change');
        }
        case 'file_browser': {
          fields.push(`    char ${field}[${TEXT_CAP}];`);
          if (p.value) { usesText = true; inits.push(`    snprintf(s->${field}, sizeof s->${field}, "%s", ${str(p.value)});`); }
          const h = handlerCall(p, 'on_click');
          const call = `cui_file_browser(ui, ${str(field)}, ${ref}, sizeof ${ref}${o})`;
          return h ? `${pad}if (${call}.picked) ${h}\n` : `${pad}${call};\n`;
        }
        case 'file_picker':
          fields.push(`    bool ${field};`, `    char ${field}_path[${TEXT_CAP}];`);
          if (p.value === true) inits.push(`    s->${field} = true;`);
          return wrap(`cui_file_picker(ui, ${str(field)}, &${ref}, ${ref}_path, sizeof ${ref}_path${o})`, 'on_click');
        case 'problems': {
          const ds = parseDiagnostics(p.diagnostics);
          let arg = 'NULL, 0';
          if (ds.length) {
            const arr = `${prefix}_${field}_diags`;
            const one = (d) => `{ .severity = ${d.severity}, .message = ${str(d.message)}${d.file ? `, .file = ${str(d.file)}` : ''}${d.line ? `, .line = ${d.line}` : ''}${d.column ? `, .column = ${d.column}` : ''}${d.source ? `, .source = ${str(d.source)}` : ''}${d.code ? `, .code = ${str(d.code)}` : ''} }`;
            arrays.push(`static const cui_diagnostic ${arr}[] = {\n${ds.map((d) => `    ${one(d)},`).join('\n')}\n};`);
            arg = `${arr}, ${ds.length}`;
          }
          const h = handlerCall(p, 'on_click');
          const call = `cui_problems(ui, ${str(field)}, ${arg}${o})`;
          return h ? `${pad}if (${call}.activated >= 0) ${h}\n` : `${pad}${call};\n`;
        }
        case 'pipeline': {
          const stgs = lines(p.stages);
          const jobs = parsePipelineJobs(p.jobs);
          if (!stgs.length) return `${pad}/* pipeline "${field}": no stages */\n`;
          const sArr = `${prefix}_${field}_stages`;
          arrays.push(`static const char *const ${sArr}[] = { ${stgs.map(str).join(', ')} };`);
          let jArg = 'NULL, 0';
          if (jobs.length) {
            const jArr = `${prefix}_${field}_jobs`;
            const one = (j) => `{ .name = ${str(j.name)}, .stage = ${Math.min(j.stage, stgs.length - 1)}, .status = ${j.status}, .duration = ${floatLit(j.duration)}${j.allowFailure ? ', .allow_failure = true' : ''} }`;
            arrays.push(`static const cui_pipeline_job ${jArr}[] = {\n${jobs.map((j) => `    ${one(j)},`).join('\n')}\n};`);
            jArg = `${jArr}, ${jobs.length}`;
          }
          const h = handlerCall(p, 'on_click');
          const call = `cui_pipeline(ui, ${str(field)}, ${sArr}, ${stgs.length}, ${jArg}${o})`;
          return h ? `${pad}if (${call}.clicked >= 0) ${h}\n` : `${pad}${call};\n`;
        }
        case 'query_builder': {
          const flds = parseQueryFields(p.fields);
          const rls = parseQueryRules(p.rules);
          if (!flds.length) return `${pad}/* query builder "${field}": no fields */\n`;
          fields.push(`    cui_query_node ${field}[32];`, `    int ${field}_count;`);
          const fDefs = flds.map((fl, k) => {
            let ch = '';
            if (fl.choices.length) {
              const cArr = `${prefix}_${field}_ch_${k}`;
              arrays.push(`static const char *const ${cArr}[] = { ${fl.choices.map(str).join(', ')} };`);
              ch = `, .choices = ${cArr}, .choice_count = ${fl.choices.length}`;
            }
            return `    { .name = ${str(fl.name)}, .type = ${fl.type}${ch} },`;
          });
          const fArr = `${prefix}_${field}_fields`;
          arrays.push(`static const cui_query_field ${fArr}[] = {\n${fDefs.join('\n')}\n};`);
          const initNodes = [`    { .depth = 0, .group = true, .any = ${p.any === true ? 'true' : 'false'} },`];
          for (const r of rls) {
            initNodes.push(`    { .depth = 1, .group = false, .field = ${Math.min(r.field, flds.length - 1)}, .op = ${r.op}, .value = ${str(r.value)} },`);
          }
          const nArr = `${prefix}_${field}_init`;
          arrays.push(`static const cui_query_node ${nArr}[] = {\n${initNodes.join('\n')}\n};`);
          inits.push(`    memcpy(s->${field}, ${nArr}, sizeof ${nArr});`, `    s->${field}_count = ${initNodes.length};`);
          return wrap(`cui_query_builder(ui, ${str(field)}, ${fArr}, ${flds.length}, ${ref}, &${ref}_count, 32${o})`, 'on_change');
        }
        case 'schedule_picker': {
          fields.push(`    char ${field}[${TEXT_CAP}];`);
          if (p.value) { usesText = true; inits.push(`    snprintf(s->${field}, sizeof s->${field}, "%s", ${str(p.value)});`); }
          const nowVal = Math.trunc(Number(p.now) || 0);
          const nowOpt = nowVal ? `, .now = ${nowVal}LL` : '';
          const h = handlerCall(p, 'on_change');
          const call = `cui_schedule_picker(ui, ${str(field)}, ${ref}, sizeof ${ref}${nowOpt}${o})`;
          return h ? `${pad}if (${call}.changed) ${h}\n` : `${pad}${call};\n`;
        }
        case 'keymap': {
          const cats = lines(p.categories);
          const bds = parseKeymapBindings(p.bindings);
          let bArg = 'NULL, 0';
          if (bds.length) {
            const bArr = `${prefix}_${field}_bindings`;
            const one = (b) => `{ .combo = { ${b.mods}, ${b.key} }, .action = ${str(b.action)}, .category = ${b.category} }`;
            arrays.push(`static const cui_keymap_binding ${bArr}[] = {\n${bds.map((b) => `    ${one(b)},`).join('\n')}\n};`);
            bArg = `${bArr}, ${bds.length}`;
          }
          let catOpt = '';
          if (cats.length) {
            const cArr = `${prefix}_${field}_cats`;
            arrays.push(`static const char *const ${cArr}[] = { ${cats.map(str).join(', ')} };`);
            catOpt = `, .categories = ${cArr}, .category_count = ${cats.length}`;
          }
          const h = handlerCall(p, 'on_click');
          const call = `cui_keymap(ui, ${str(field)}, ${bArg}${catOpt}${o})`;
          return h ? `${pad}if (${call}.clicked != CUI_KEY_NONE) ${h}\n` : `${pad}${call};\n`;
        }
        case 'commit_graph': {
          const cms = parseCommits(p.commits);
          let arg = 'NULL, 0';
          if (cms.length) {
            const arr = `${prefix}_${field}_commits`;
            const one = (c) => `{ .hash = ${str(c.hash)}, .message = ${str(c.message)}, .author = ${str(c.author)}, .date = ${str(c.date)}${c.refs ? `, .refs = ${str(c.refs)}` : ''}, .parent = { ${c.p0}, ${c.p1} } }`;
            arrays.push(`static const cui_commit ${arr}[] = {\n${cms.map((c) => `    ${one(c)},`).join('\n')}\n};`);
            arg = `${arr}, ${cms.length}`;
          }
          const h = handlerCall(p, 'on_click');
          const call = `cui_commit_graph(ui, ${str(field)}, ${arg}${o})`;
          return h ? `${pad}if (${call}.clicked >= 0) ${h}\n` : `${pad}${call};\n`;
        }
        case 'graph_view': {
          const nds = parseGraphNodes(p.nodes);
          if (!nds.length) return `${pad}/* graph view "${field}": no nodes */\n`;
          const edg = parseGraphEdges(p.edges, nds.length);
          const nArr = `${prefix}_${field}_nodes`;
          const oneN = (x) => `{ .label = ${str(x.label)}${x.detail ? `, .detail = ${str(x.detail)}` : ''}${x.tone ? `, .tone = ${x.tone}` : ''} }`;
          arrays.push(`static const cui_graph_node ${nArr}[] = {\n${nds.map((x) => `    ${oneN(x)},`).join('\n')}\n};`);
          let eArg = 'NULL, 0';
          if (edg.length) {
            const eArr = `${prefix}_${field}_edges`;
            arrays.push(`static const cui_graph_edge ${eArr}[] = {\n${edg.map((e) => `    { .from = ${e.from}, .to = ${e.to} },`).join('\n')}\n};`);
            eArg = `${eArr}, ${edg.length}`;
          }
          const h = handlerCall(p, 'on_click');
          const call = `cui_graph_view(ui, ${str(field)}, ${nArr}, ${nds.length}, ${eArg}${o})`;
          return h ? `${pad}if (${call}.clicked >= 0) ${h}\n` : `${pad}${call};\n`;
        }
        case 'waterfall': {
          const reqs = parseNetRequests(p.requests);
          let arg = 'NULL, 0';
          if (reqs.length) {
            const arr = `${prefix}_${field}_reqs`;
            const one = (r) => `{ .name = ${str(r.name)}, .method = ${str(r.method)}, .status = ${r.status}, .type = ${str(r.type)}, .size = ${num(r.size)}, .start = ${num(r.start)}, .timing = { ${r.timing.map(floatLit).join(', ')} } }`;
            arrays.push(`static const cui_net_request ${arr}[] = {\n${reqs.map((r) => `    ${one(r)},`).join('\n')}\n};`);
            arg = `${arr}, ${reqs.length}`;
          }
          const h = handlerCall(p, 'on_click');
          const call = `cui_waterfall(ui, ${str(field)}, ${arg}${o})`;
          return h ? `${pad}if (${call}.clicked >= 0) ${h}\n` : `${pad}${call};\n`;
        }
        case 'trace_view': {
          const trs = lines(p.tracks);
          const sps = parseTraceSpans(p.spans);
          const mks = parseTraceMarkers(p.markers);
          if (!trs.length || !sps.length) return `${pad}/* trace view "${field}": no tracks or spans */\n`;
          fields.push(`    cui_trace_track ${field}_tracks[${trs.length}];`, `    cui_trace_view ${field}_view;`, `    int ${field}_selected;`);
          inits.push(`    s->${field}_selected = -1;`);
          trs.forEach((t, k) => inits.push(`    s->${field}_tracks[${k}] = (cui_trace_track){ .name = ${str(t)} };`));
          const sArr = `${prefix}_${field}_spans`;
          const oneS = (x) => `{ .name = ${str(x.name)}, .start = ${num(x.start)}, .end = ${num(x.end)}, .track = ${Math.min(x.track, trs.length - 1)}, .depth = ${x.depth} }`;
          arrays.push(`static const cui_trace_span ${sArr}[] = {\n${sps.map((x) => `    ${oneS(x)},`).join('\n')}\n};`);
          let mOpt = '';
          if (mks.length) {
            const mArr = `${prefix}_${field}_markers`;
            arrays.push(`static const cui_trace_marker ${mArr}[] = {\n${mks.map((m) => `    { .name = ${str(m.name)}, .time = ${num(m.time)}, .tone = ${m.tone} },`).join('\n')}\n};`);
            mOpt = `, .markers = ${mArr}, .marker_count = ${mks.length}`;
          }
          const h = handlerCall(p, 'on_click');
          const call = `cui_trace_view(ui, ${str(field)}, ${ref}_tracks, ${trs.length}, ${sArr}, ${sps.length}, &${ref}_view, &${ref}_selected${mOpt}${o})`;
          return h ? `${pad}if (${call}.selection_changed) ${h}\n` : `${pad}${call};\n`;
        }
        case 'regex_tester': {
          fields.push(`    char ${field}_pattern[${TEXT_CAP}];`, `    char ${field}_text[1024];`);
          if (p.pattern) { usesText = true; inits.push(`    snprintf(s->${field}_pattern, sizeof s->${field}_pattern, "%s", ${str(p.pattern)});`); }
          if (p.text) { usesText = true; inits.push(`    snprintf(s->${field}_text, sizeof s->${field}_text, "%s", ${str(p.text)});`); }
          const h = handlerCall(p, 'on_change');
          const call = `cui_regex_tester(ui, ${str(field)}, ${ref}_pattern, sizeof ${ref}_pattern, ${ref}_text, sizeof ${ref}_text${o})`;
          return h ? `${pad}if (${call}.valid) ${h}\n` : `${pad}${call};\n`;
        }
        case 'test_explorer': {
          const its = parseTestItems(p.items);
          let arg = 'NULL, 0';
          if (its.length) {
            const arr = `${prefix}_${field}_tests`;
            const one = (t) => `{ .name = ${str(t.name)}, .depth = ${t.depth}, .status = ${t.status}, .duration = ${floatLit(t.duration)}${t.message ? `, .message = ${str(t.message)}` : ''} }`;
            arrays.push(`static const cui_test_item ${arr}[] = {\n${its.map((t) => `    ${one(t)},`).join('\n')}\n};`);
            arg = `${arr}, ${its.length}`;
          }
          const h = handlerCall(p, 'on_click');
          const call = `cui_test_explorer(ui, ${str(field)}, ${arg}${o})`;
          return h ? `${pad}if (${call}.activated >= 0) ${h}\n` : `${pad}${call};\n`;
        }
        case 'stack_trace': {
          const fms = parseStackFrames(p.frames);
          let arg = 'NULL, 0';
          if (fms.length) {
            const arr = `${prefix}_${field}_frames`;
            const one = (f) => `{ .function = ${str(f.fn)}, .file = ${str(f.file)}${f.line ? `, .line = ${f.line}` : ''}${f.column ? `, .column = ${f.column}` : ''}${f.external ? ', .external = true' : ''} }`;
            arrays.push(`static const cui_stack_frame ${arr}[] = {\n${fms.map((f) => `    ${one(f)},`).join('\n')}\n};`);
            arg = `${arr}, ${fms.length}`;
          }
          const h = handlerCall(p, 'on_click');
          const call = `cui_stack_trace(ui, ${str(field)}, ${arg}${o})`;
          return h ? `${pad}if (${call}.clicked >= 0) ${h}\n` : `${pad}${call};\n`;
        }
        case 'request_bar': {
          const mOpt = spec.props.find((x) => x.key === 'method').options.find((x) => x[0] === p.method) || ['get', 'CUI_HTTP_GET'];
          fields.push(`    int ${field}_method;`, `    char ${field}_url[${TEXT_CAP}];`);
          if (mOpt[0] !== 'get') inits.push(`    s->${field}_method = ${mOpt[1]};`);
          if (p.url) { usesText = true; inits.push(`    snprintf(s->${field}_url, sizeof s->${field}_url, "%s", ${str(p.url)});`); }
          const h = handlerCall(p, 'on_submit');
          const call = `cui_request_bar(ui, ${str(field)}, &${ref}_method, ${ref}_url, sizeof ${ref}_url${o})`;
          return h ? `${pad}if (${call}.send) ${h}\n` : `${pad}${call};\n`;
        }
        case 'response_status':
          return `${pad}cui_response_status(ui, ${whole(p.status, 200)}, ${num(p.seconds ?? 0)}, ${num(p.bytes ?? 0)});\n`;
        case 'uptime': {
          const svs = parseUptimeServices(p.services);
          if (!svs.length) return `${pad}/* uptime "${field}": no services */\n`;
          const defs = svs.map((sv, k) => {
            const dArr = `${prefix}_${field}_d${k}`;
            arrays.push(`static const float ${dArr}[] = { ${sv.days.map(floatLit).join(', ')} };`);
            return `    { .name = ${str(sv.name)}, .days = ${dArr}, .day_count = ${sv.days.length} },`;
          });
          const sArr = `${prefix}_${field}_svcs`;
          arrays.push(`static const cui_uptime_service ${sArr}[] = {\n${defs.join('\n')}\n};`);
          const ld = parseDate(p.last_day);
          const ldOpt = ld ? `, .last_day = ((cui_date){ ${ld.join(', ')} })` : '';
          return `${pad}cui_uptime(ui, ${str(field)}, ${sArr}, ${svs.length}${ldOpt}${o});\n`;
        }
        case 'time_histogram': {
          const ser = parseTimeHistSeries(p.series);
          if (!ser.length) return `${pad}/* time histogram "${field}": no series */\n`;
          const buckets = ser.reduce((m, s) => Math.max(m, s.counts.length), 0);
          fields.push(`    double ${field}_start, ${field}_end;`);
          const defs = ser.map((s, k) => {
            const padded = Array.from({ length: buckets }, (_, j) => s.counts[j] ?? 0);
            const cArr = `${prefix}_${field}_s${k}`;
            arrays.push(`static const float ${cArr}[] = { ${padded.map(floatLit).join(', ')} };`);
            return `    { .name = ${str(s.name)}, .counts = ${cArr}, .tone = ${s.tone} },`;
          });
          const sArr = `${prefix}_${field}_series`;
          arrays.push(`static const cui_histogram_series ${sArr}[] = {\n${defs.join('\n')}\n};`);
          const h = handlerCall(p, 'on_change');
          const call = `cui_time_histogram(ui, ${str(field)}, ${num(p.start ?? 1795860000)}, ${num(p.bucket_seconds ?? 300)}, ${buckets}, ${sArr}, ${ser.length}, &${ref}_start, &${ref}_end${o})`;
          return h ? `${pad}if (${call}.selection_changed) ${h}\n` : `${pad}${call};\n`;
        }
        case 'coverage': {
          const fs = parseCoverageFiles(p.files);
          let arg = 'NULL, 0';
          if (fs.length) {
            const arr = `${prefix}_${field}_files`;
            const one = (f) => `{ .path = ${str(f.path)}, .lines = ${f.lines}, .lines_hit = ${f.linesHit}, .branches = ${f.branches}, .branches_hit = ${f.branchesHit}, .functions = ${f.functions}, .functions_hit = ${f.functionsHit} }`;
            arrays.push(`static const cui_coverage_file ${arr}[] = {\n${fs.map((f) => `    ${one(f)},`).join('\n')}\n};`);
            arg = `${arr}, ${fs.length}`;
          }
          const h = handlerCall(p, 'on_click');
          const call = `cui_coverage(ui, ${str(field)}, ${arg}${o})`;
          return h ? `${pad}if (${call}.activated >= 0) ${h}\n` : `${pad}${call};\n`;
        }
        case 'blame': {
          const cms = parseBlameCommits(p.commits);
          const lns = parseBlameLines(p.lines);
          if (!cms.length || !lns.length) return `${pad}/* blame "${field}": no commits or lines */\n`;
          const cArr = `${prefix}_${field}_commits`, lArr = `${prefix}_${field}_lines`, iArr = `${prefix}_${field}_lc`;
          const oneC = (c) => `{ .hash = ${str(c.hash)}, .author = ${str(c.author)}, .summary = ${str(c.summary)}, .time = ${c.time}LL }`;
          arrays.push(`static const cui_blame_commit ${cArr}[] = {\n${cms.map((c) => `    ${oneC(c)},`).join('\n')}\n};`);
          arrays.push(`static const char *const ${lArr}[] = {\n${lns.map((l) => `    ${str(l.code)},`).join('\n')}\n};`);
          arrays.push(`static const int ${iArr}[] = { ${lns.map((l) => Math.min(l.commit, cms.length - 1)).join(', ')} };`);
          const nowVal = Math.trunc(Number(p.now) || 0);
          const nowOpt = nowVal ? `, .now = ${nowVal}LL` : '';
          const h = handlerCall(p, 'on_click');
          const call = `cui_blame(ui, ${str(field)}, ${lArr}, ${iArr}, ${lns.length}, ${cArr}, ${cms.length}${nowOpt}${o})`;
          return h ? `${pad}if (${call}.clicked >= 0) ${h}\n` : `${pad}${call};\n`;
        }
        case 'feature_flags': {
          const envs = lines(p.envs).slice(0, 8);
          const flgs = parseFeatureFlags(p.flags);
          if (!envs.length || !flgs.length) return `${pad}/* feature flags "${field}": no envs or flags */\n`;
          fields.push(`    cui_feature_flag ${field}[${flgs.length}];`);
          const eArr = `${prefix}_${field}_envs`, fArr = `${prefix}_${field}_init`;
          arrays.push(`static const char *const ${eArr}[] = { ${envs.map(str).join(', ')} };`);
          const oneF = (f) => `{ .key = ${str(f.key)}, .description = ${str(f.description)}, .on = { ${f.on.map((b) => (b ? 'true' : 'false')).join(', ')} }, .rollout = { ${f.rollout.join(', ')} } }`;
          arrays.push(`static const cui_feature_flag ${fArr}[] = {\n${flgs.map((f) => `    ${oneF(f)},`).join('\n')}\n};`);
          inits.push(`    memcpy(s->${field}, ${fArr}, sizeof s->${field});`);
          const h = handlerCall(p, 'on_change');
          const call = `cui_feature_flags(ui, ${str(field)}, ${ref}, ${flgs.length}, ${eArr}, ${envs.length}${o})`;
          return h ? `${pad}if (${call}.flag >= 0) ${h}\n` : `${pad}${call};\n`;
        }
        case 'api_explorer': {
          const eps = parseApiEndpoints(p.endpoints);
          let arg = 'NULL, 0';
          if (eps.length) {
            const arr = `${prefix}_${field}_eps`;
            const one = (e) => `{ .method = ${str(e.method)}, .path = ${str(e.path)}, .summary = ${str(e.summary)}${e.tag ? `, .tag = ${str(e.tag)}` : ''}${e.deprecated ? ', .deprecated = true' : ''} }`;
            arrays.push(`static const cui_api_endpoint ${arr}[] = {\n${eps.map((e) => `    ${one(e)},`).join('\n')}\n};`);
            arg = `${arr}, ${eps.length}`;
          }
          const h = handlerCall(p, 'on_click');
          const call = `cui_api_explorer(ui, ${str(field)}, ${arg}${o})`;
          return h ? `${pad}if (${call}.try_it >= 0) ${h}\n` : `${pad}${call};\n`;
        }
        case 'format_bar': {
          fields.push(`    cui_text_format ${field};`);
          const al = spec.props.find((x) => x.key === 'align').options.find((x) => x[0] === p.align) || ['left', 'CUI_FORMAT_ALIGN_LEFT'];
          const li = spec.props.find((x) => x.key === 'list').options.find((x) => x[0] === p.list) || ['none', 'CUI_FORMAT_LIST_NONE'];
          const tn = TONE_MAP[p.color] || 'CUI_TONE_NEUTRAL';
          inits.push(`    s->${field} = (cui_text_format){ .color = ${tn}, .bold = ${p.bold === true ? 'true' : 'false'}, .underline = ${p.underline === true ? 'true' : 'false'}, .link = ${p.link === true ? 'true' : 'false'}, .style = ${whole(p.style, 0)}, .size = ${floatLit(p.size ?? 16)}, .align = ${al[1]}, .list = ${li[1]} };`);
          return wrap(`cui_format_bar(ui, ${str(field)}, &${ref}${o})`, 'on_change', (c) => `${c} != 0`);
        }
        case 'result_card':
          fields.push(`    cui_texture ${field};`);
          return wrap(`cui_result_card(ui, ${str(field)}, ${ref}, ${str(p.title || '')}${o})`, 'on_click');
        case 'selection_bar': {
          const acts = parseSelectionActions(p.actions);
          if (acts.some((a) => a.icon)) usesIcons = true;
          let arg = 'NULL, 0';
          if (acts.length) {
            const arr = `${prefix}_${field}_acts`;
            const one = (a) => `{ .icon = ${a.icon ? iconMacro(a.icon) : 'NULL'}, .label = ${str(a.label)}${a.tone ? `, .tone = ${a.tone}` : ''} }`;
            arrays.push(`static const cui_selection_action ${arr}[] = {\n${acts.map((a) => `    ${one(a)},`).join('\n')}\n};`);
            arg = `${arr}, ${acts.length}`;
          }
          return wrap(`cui_selection_bar(ui, ${str(field)}, ${whole(p.count, 0)}, ${arg}${o})`, 'on_click', (c) => `${c} >= 0`);
        }
        case 'live_cursors': {
          const us = parseLiveCursors(p.users);
          if (!us.length) return `${pad}/* live cursors "${field}": no users */\n`;
          const arr = `${prefix}_${field}_users`;
          const one = (u) => `{ .name = ${str(u.name)}${u.tone ? `, .tone = ${u.tone}` : ''}, .x = ${floatLit(u.x)}, .y = ${floatLit(u.y)}${u.says ? `, .says = ${str(u.says)}` : ''}${u.away ? ', .away = true' : ''} }`;
          arrays.push(`static const cui_live_user ${arr}[] = {\n${us.map((u) => `    ${one(u)},`).join('\n')}\n};`);
          return `${pad}cui_live_cursors(ui, ${str(field)}, ${arr}, ${us.length}${o});\n`;
        }
        case 'presence_pill': {
          const us = parsePresencePillUsers(p.users);
          if (!us.length) return `${pad}/* presence pill "${field}": no users */\n`;
          const arr = `${prefix}_${field}_users`;
          const one = (u) => `{ .name = ${str(u.name)}${u.tone ? `, .tone = ${u.tone}` : ''}${u.speaking ? ', .speaking = true' : ''}${u.away ? ', .away = true' : ''} }`;
          arrays.push(`static const cui_live_user ${arr}[] = {\n${us.map((u) => `    ${one(u)},`).join('\n')}\n};`);
          return `${pad}cui_presence_pill(ui, ${str(field)}, ${arr}, ${us.length}${o});\n`;
        }
        case 'selection_ring': {
          const col = colorExpr(spec, 'color', p.color) || 'CUI_COLOR_ACCENT';
          return `${pad}cui_selection_ring(ui, ${col}${o});\n`;
        }
        case 'canvas_controls':
          fields.push(`    cui_node_view ${field};`);
          return wrap(`cui_canvas_controls(ui, ${str(field)}, &${ref}${o})`, 'on_change', (c) => `${c} != 0`);
        case 'progress': return `${pad}cui_progress(ui, ${floatLit(p.value ?? 0)}${o});\n`;
        case 'badge': return `${pad}cui_badge(ui, ${str(p.text || '')}${o});\n`;
        case 'alert': return `${pad}cui_alert(ui, ${str(p.title || '')}${o});\n`;
      }
      return `${pad}/* "${n.type}" is not generated yet */\n`;
    }

    if (opts && opts.nodeId) {
      let target = doc.root;
      walk(doc.root, (n) => { if (n.id === opts.nodeId) target = n; });
      const body = emit(target, 0);
      const spec = C.byType[target.type];
      const title = spec ? spec.title : target.type;
      const dedent = (line) => line.replace(/^ {4}/, '');
      const parts = [`/* Selected: ${title} (${target.type}) */`];
      if (fields.length) parts.push(`/* State fields (in ${type}) */\n${fields.map(dedent).join('\n')}`);
      if (handlers.size) parts.push(`/* Event handlers */\n${[...handlers.keys()].map((h) => `void ${h}(cui_ctx *ui, ${type} *s);`).join('\n')}`);
      if (dataFunctions.length) parts.push(`/* Data callbacks */\n${dataFunctions.map((d) => `int ${d.rows}(${type} *s);\nconst char *${d.cell}(${type} *s, int row, int column);`).join('\n')}`);
      if (arrays.length) parts.push(`/* Static data */\n${arrays.join('\n')}`);
      if (inits.length) parts.push(`/* Init (in ${prefix}_ui_init) */\n${inits.map(dedent).join('\n')}`);
      parts.push(`/* Build (in ${prefix}_ui_build) */\n${body.replace(/\n+$/, '')}`);
      const snippet = parts.join('\n\n') + '\n';
      return { nodeId: target.id, type: target.type, title, fields, arrays, inits, handlers: [...handlers.keys()], dataFunctions, body, snippet };
    }

    const body = emit(doc.root, 1);
    const guard = `${prefix.toUpperCase()}_UI_H`;
    const headerName = `${baseName}.ui.h`, sourceName = `${baseName}.ui.c`;
    const banner = (what) => `/* Generated by the CUI designer from ${baseName}.cui.json. Do not edit: the designer\n * overwrites this file when the design is saved.${what ? '\n * ' + what : ''} */\n`;

    const header =
      banner('Write the event handlers in a file of your own.') +
      `#ifndef ${guard}\n#define ${guard}\n\n#include <cui/cui.h>\n\n` +
      `typedef struct ${type} {\n${fields.length ? fields.join('\n') : '    int unused;'}\n} ${type};\n\n` +
      (handlers.size ? `/* Events: called from ${prefix}_ui_build when they happen. */\n` +
        [...handlers.keys()].map((h) => `void ${h}(cui_ctx *ui, ${type} *s);`).join('\n') + '\n\n' : '') +
      (dataFunctions.length ? '/* Data: the rows of the tables whose data comes from code. Write these too. */\n' +
        dataFunctions.map((d) => `int ${d.rows}(${type} *s);\nconst char *${d.cell}(${type} *s, int row, int column);`).join('\n') + '\n\n' : '') +
      `/* Sets the values chosen in the designer. */\nvoid ${prefix}_ui_init(${type} *s);\n` +
      `/* Builds the UI; call it every frame. */\nvoid ${prefix}_ui_build(cui_ctx *ui, ${type} *s);\n\n#endif\n`;

    const usesState = /s->|\(\s*s\s*[,)]|,\s*s\s*\)/.test(body);
    const source =
      banner('') +
      `#include "${headerName}"\n` + (usesIcons ? '#include <cui/cui_icons.h>\n' : '') + (usesText ? '#include <stdio.h>\n' : '') +
      '#include <string.h>\n\n' +
      (arrays.length ? arrays.join('\n') + '\n\n' : '') +
      `void ${prefix}_ui_init(${type} *s) {\n    memset(s, 0, sizeof *s);\n${inits.join('\n')}${inits.length ? '\n' : ''}}\n\n` +
      `void ${prefix}_ui_build(cui_ctx *ui, ${type} *s) {\n${usesState ? '' : '    (void)s;\n'}${body}}\n`;

    return { headerName, sourceName, header, source, dataFunctions };
  }

  function generateNode(doc, baseName, nodeId) {
    return generate(doc, baseName, { nodeId });
  }

  // A new document: a padded column that fills the window.
  function newDocument(name) {
    return {
      cui_designer: 1,
      name: ident(name, 'screen'),
      preview: { width: 480, height: 360, theme: 'light', accent: 'neutral' },
      root: { id: 'n1', type: 'column', props: { pad: 24, gap: 12, width: 'fill', height: 'fill' }, children: [] },
    };
  }

  return { generate, generateNode, resolveNames, ident, isIdent, newDocument, walk, parseColumns, parseRows, parseHex, parseChoices, parseCommands, parseMeterParts, parseDocTabs, parseTabBar, parseFilters, parseTreeRows, parseSpark, parseIndexes, parseTime };
});
