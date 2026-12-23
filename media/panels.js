// The side panels: component palette, outline tree, property inspector and C code.
import { ctx, $, el, esc, status } from './ctx.js';
import { label, nodeById } from './model.js';

let palQuery = '', palGroup = '', palActiveIdx = -1, palVisible = [];
let outlineQuery = '', outlineMatches = [];
let lastCode = null;

export function updateFoldButton() {
  const btn = $('#pal-toggle-fold');
  if (!btn) return;
  const allFolded = ctx.GROUPS.every((g) => ctx.prefs.folded.includes(g));
  btn.textContent = allFolded ? 'Expand' : 'Fold';
  btn.title = allFolded ? 'Expand all component groups' : 'Collapse all component groups';
  btn.disabled = !!(palQuery.trim() || palGroup);
}

export function setPaletteFilter(query = '', group = '') {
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

export function insertComponent(type) {
  if (!ctx.doc || !ctx.byType[type]) return;
  const n = ctx.hooks.newNode(type), ip = ctx.hooks.insertionPoint();
  ctx.hooks.insertNode(n, ip.parent, ip.at);
  ctx.selected = n.id;
  ctx.hooks.changed();
}

function updateColumnsButton() {
  const btn = $('#pal-columns');
  if (!btn) return;
  btn.textContent = ctx.palColumns === 1 ? '1 col' : '2 cols';
  btn.title = ctx.palColumns === 1 ? 'Switch to two columns' : 'Switch to one column (long component names)';
}

export function initPaletteControls() {
  const search = $('#pal-search'), clear = $('#pal-clear'), sel = $('#pal-group'), foldBtn = $('#pal-toggle-fold'), colBtn = $('#pal-columns');
  updateColumnsButton();
  if (colBtn) colBtn.addEventListener('click', () => {
    ctx.palColumns = ctx.palColumns === 1 ? 2 : 1;
    ctx.prefs.palColumns = ctx.palColumns;
    ctx.savePrefs();
    updateColumnsButton();
    renderPalette();
  });
  if (sel) {
    sel.append(el('option', { value: '' }, `All groups (${ctx.GROUPS.length})`));
    for (const g of ctx.GROUPS) {
      const cnt = ctx.COMPONENTS.filter((c) => c.group === g).length;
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
      const allFolded = ctx.GROUPS.every((g) => ctx.prefs.folded.includes(g));
      ctx.prefs.folded = allFolded ? [] : [...ctx.GROUPS];
      ctx.savePrefs();
      renderPalette();
    });
  }
}

export function renderPalette() {
  const p = $('#palette'), folded = new Set(ctx.prefs.folded);
  p.classList.toggle('one-col', ctx.palColumns === 1);
  const res = ctx.filterPalette(ctx.COMPONENTS, ctx.GROUPS, { query: palQuery, group: palGroup });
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
                                    ctx.prefs.folded = [...p.querySelectorAll('.pal-group.folded')].map((b) => b.dataset.group);
                                    ctx.savePrefs();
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
        onpointerdown: (e) => ctx.hooks.startDrag(e, { type: c.type }),
      }, c.title));
    }
    box.append(head, grid);
    p.append(box);
  }
}

export function setOutlineFilter(query = '') {
  outlineQuery = String(query || '');
  const search = $('#outline-search');
  if (search && search.value !== outlineQuery) search.value = outlineQuery;
  renderOutline();
}

export function initOutlineControls() {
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
        const cur = outlineMatches.findIndex((n) => n.id === ctx.selected);
        const next = e.key === 'ArrowDown'
          ? (cur < 0 ? 0 : (cur + 1) % outlineMatches.length)
          : (cur <= 0 ? outlineMatches.length - 1 : cur - 1);
        ctx.hooks.select(outlineMatches[next].id);
        const selRow = $('#outline').querySelector('.tree-row.sel');
        if (selRow) selRow.scrollIntoView({ block: 'nearest' });
      } else if (e.key === 'Enter' && outlineMatches.length) {
        e.preventDefault();
        const pick = outlineMatches.find((n) => n.id === ctx.selected) || outlineMatches[0];
        if (pick) ctx.hooks.select(pick.id);
        const selRow = $('#outline').querySelector('.tree-row.sel');
        if (selRow) selRow.scrollIntoView({ block: 'nearest' });
      }
    });
  }
  if (clear) clear.addEventListener('click', () => { setOutlineFilter(''); if (search) search.focus(); });
}

export function renderOutline() {
  const o = $('#outline');
  if (!o || !ctx.doc) return;
  const res = ctx.filterOutline(ctx.doc.root, { query: outlineQuery, byType: ctx.byType, names: ctx.names });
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
    const spec = ctx.byType[n.type], t = n.props.label || n.props.text || n.props.title || n.props.name || '';
    const cls = 'tree-row' + (n.id === ctx.selected ? ' sel' : '') + (res.active ? (matched ? ' match' : ' ancestor') : '');
    const full = (spec ? spec.title : n.type) + (t ? ` · ${String(t)}` : '');
    const r = el('div', { class: cls, role: 'treeitem', 'data-id': n.id, title: full, style: `padding-left:${4 + depth * 14}px`,
                          onpointerdown: (e) => { ctx.hooks.select(n.id); if (n !== ctx.doc.root) ctx.hooks.startDrag(e, { node: n }); } },
                 spec ? spec.title : n.type, t ? el('span', { class: 'kind' }, ` ${String(t).slice(0, 28)}`) : null);
    o.append(r);
  }
}

export function setCodeScope(scope) {
  ctx.codeScope = scope === 'selected' ? 'selected' : 'all';
  ctx.prefs.codeScope = ctx.codeScope;
  ctx.savePrefs();
  document.querySelectorAll('[data-code-scope]').forEach((b) => b.classList.toggle('on', b.dataset.codeScope === ctx.codeScope));
  renderCode();
}

export function renderCode() {
  if (!ctx.doc) return;
  const selMode = ctx.codeScope === 'selected';
  const copyH = $('#copy-h'), copyC = $('#copy-c'), copyAll = $('#copy-all');
  if (copyH) copyH.hidden = selMode;
  if (copyC) copyC.hidden = selMode;
  if (copyAll) copyAll.textContent = selMode ? 'Copy' : 'Copy all';
  try {
    if (selMode) {
      const targetId = (ctx.selected && nodeById(ctx.selected)) ? ctx.selected : ctx.doc.root.id;
      const g = ctx.generateNode(ctx.doc, ctx.hooks.baseName(), targetId);
      lastCode = g;
      $('#code').textContent = g.snippet;
    } else {
      const g = ctx.generate(ctx.doc, ctx.hooks.baseName());
      lastCode = g;
      $('#code').textContent = `/* ${g.headerName} */\n${g.header}\n/* ${g.sourceName} */\n${g.source}`;
    }
  } catch (e) { lastCode = null; $('#code').textContent = String(e); }
}

export async function copyCode(part) {
  if (!lastCode) return;
  const selMode = ctx.codeScope === 'selected';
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
    // Typing "-" or "1e" yields NaN: keep the previous value until the number is complete.
    if (typeof val === 'number' && Number.isNaN(val)) return;
    if (val === '' || val === undefined || val === false) delete p[prop.key];
    else p[prop.key] = val;
    ctx.hooks.changed({ keepPanel: true, typing });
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
      const fields = ctx.order.filter((k) => ctx.byType[k.type] && (ctx.byType[k.type].modal || ctx.byType[k.type].popover || ctx.byType[k.type].trigger)).map((k) => [ctx.names.get(k.id), label(k)]);
      if (v && !fields.some(([f]) => f === v)) fields.push([v, `${v} (not in this design)`]);
      input = el('select', { onchange: (e) => set(e.target.value) }, el('option', { value: '' }, 'none'),
                 ...fields.map(([f, t]) => el('option', { value: f }, `${t} (${f})`)));
      input.value = v ?? '';
      break;
    }
    case 'textfield': {   // the state field of a text field in this design
      const fields = ctx.order.filter((k) => ctx.byType[k.type] && ctx.byType[k.type].state === 'text').map((k) => [ctx.names.get(k.id), label(k)]);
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
      const placeholder = prop.key === 'bind' ? ctx.names.get(n.id) || '' : 'function name';
      input = el('input', { type: 'text', value: v ?? '', placeholder, spellcheck: 'false',
                            oninput: (e) => { const ok = !e.target.value || ctx.isIdent(e.target.value); e.target.classList.toggle('bad', !ok); if (ok) set(e.target.value, true); } });
      break;
    }
    default:
      input = el('input', { type: 'text', value: v ?? '', list: prop.kind === 'icon' ? 'icons' : prop.kind === 'size' ? 'sizes' : null,
                            placeholder: prop.kind === 'size' ? 'fit' : prop.kind === 'icon' ? 'none' : '', spellcheck: 'false',
                            oninput: (e) => set(e.target.value, true) });
  }
  return el('label', { class: 'field' + (prop.kind === 'multiline' ? ' top' : '') }, el('span', { title: prop.key }, prop.label), input);
}

export function initPropControls() {
  const search = $('#prop-search');
  if (search) search.addEventListener('input', (e) => {
    ctx.propQuery = e.target.value;
    renderPanel();
  });
}

export function renderPanel() {
  const panel = $('#props');
  panel.replaceChildren();
  const n = (ctx.selected && nodeById(ctx.selected)) || ctx.doc.root;
  const spec = ctx.byType[n.type];
  panel.append(el('div', { class: 'title' }, el('b', {}, spec ? spec.title : n.type), el('code', {}, n.type)));
  if (n !== ctx.doc.root) {
    panel.append(el('div', { class: 'actions' },
      el('button', { onclick: () => ctx.hooks.act('up'), title: 'Alt+↑' }, '↑'), el('button', { onclick: () => ctx.hooks.act('down'), title: 'Alt+↓' }, '↓'),
      el('button', { onclick: () => ctx.hooks.act('duplicate'), title: 'Ctrl+D' }, 'Duplicate'),
      el('button', { onclick: () => ctx.hooks.act('wrap-row') }, 'Wrap in row'), el('button', { onclick: () => ctx.hooks.act('wrap-column') }, 'Wrap in column'),
      el('button', { onclick: () => ctx.hooks.act('delete'), title: 'Del' }, 'Delete')));
  }
  if (spec && spec.note) panel.append(el('p', { class: 'note' }, spec.note));
  const q = ctx.propQuery.trim().toLowerCase();
  const props = spec ? spec.props.filter((p) => !q || p.key.toLowerCase().includes(q) || String(p.label).toLowerCase().includes(q)) : [];
  if (spec && q && props.length === 0) panel.append(el('p', { class: 'note' }, `No properties match "${ctx.propQuery.trim()}".`));
  for (const prop of props) panel.append(field(prop, n));
  if (spec && spec.state) {
    const f = ctx.names.get(n.id);
    const parts = (spec.state === 'range' ? ['_low', '_high'] : spec.values || ['']).map((x) => `s->${f}${x}`);
    const where = parts.length > 1 ? `Its values live in ${parts.join(' and ')}.` : `Its value lives in ${parts[0]}.`;
    panel.append(el('p', { class: 'note' }, spec.stateNote ? `${where} ${spec.stateNote}` : where));
  }
  if (n === ctx.doc.root) {
    panel.append(el('h3', {}, 'Design'));
    const name = el('input', { type: 'text', value: ctx.doc.name || '', placeholder: ctx.hooks.baseName(), spellcheck: 'false',
                               oninput: (e) => { const ok = !e.target.value || ctx.isIdent(e.target.value); e.target.classList.toggle('bad', !ok); if (ok) { ctx.doc.name = e.target.value || undefined; ctx.hooks.changed({ keepPanel: true, typing: true }); } } });
    panel.append(el('label', { class: 'field' }, el('span', {}, 'C prefix'), name));
    panel.append(el('p', { class: 'note' }, 'The generated header declares a state struct <prefix>_ui and the functions <prefix>_ui_init and <prefix>_ui_build.'));
  }
}
