// Generates C from samples/*.cui.json and checks it compiles against cui.h
// (clang -fsyntax-only, warnings as errors). Run: node test/codegen.test.js
'use strict';
const fs = require('fs'), path = require('path'), os = require('os'), assert = require('assert'), { execFileSync } = require('child_process');
const { generate, generateNode } = require('../media/codegen.js');
const { resolveCuiDir } = require('../scripts/cui.js');
const { resolveToolchain } = require('../scripts/toolchain.js');
const CC = resolveToolchain().CC;
const root = resolveCuiDir();
const out = fs.mkdtempSync(path.join(os.tmpdir(), 'cui-designer-'));
let failed = 0;
for (const f of fs.readdirSync(path.join(__dirname, '../samples')).filter((f) => f.endsWith('.cui.json'))) {
  const base = f.replace(/\.cui\.json$/, '');
  const g = generate(JSON.parse(fs.readFileSync(path.join(__dirname, '../samples', f), 'utf8')), base);
  fs.writeFileSync(path.join(out, g.headerName), g.header);
  fs.writeFileSync(path.join(out, g.sourceName), g.source);
  try {
    execFileSync(CC, ['-std=c99', '-fsyntax-only', '-Wall', '-Wextra', '-Werror', '-I', path.join(root, 'include'), path.join(out, g.sourceName)], { stdio: 'pipe' });
    console.log(`ok   ${f} -> ${g.sourceName}`);
  } catch (e) {
    failed++;
    console.log(`FAIL ${f}\n${e.stderr}`);
  }
}
console.log(`generated files in ${out}`);

// Selected-component code generation (generateNode)
const loginDoc = JSON.parse(fs.readFileSync(path.join(__dirname, '../samples/login.cui.json'), 'utf8'));
const firstBtn = (() => {
  let found = null;
  (function find(n) { if (!found && n.type === 'button') found = n; for (const c of n.children || []) find(c); })(loginDoc.root);
  return found;
})();
assert.ok(firstBtn, 'login sample has a button');
const btnSnap = generateNode(loginDoc, 'login', firstBtn.id);
assert.strictEqual(btnSnap.type, 'button');
assert.match(btnSnap.snippet, /\/\* Selected: Button \(button\) \*\//);
assert.match(btnSnap.snippet, /cui_button\(/);
assert.doesNotMatch(btnSnap.snippet, /cui_heading\(/, 'selected leaf does not include sibling code');

// Cross-document reference: button opening a dialog outside the selected node still emits modal open code
const overlaysDoc = JSON.parse(fs.readFileSync(path.join(__dirname, '../samples/overlays.cui.json'), 'utf8'));
const openerBtn = (() => {
  let found = null;
  (function find(n) { if (!found && n.type === 'button' && n.props && n.props.opens) found = n; for (const c of n.children || []) find(c); })(overlaysDoc.root);
  return found;
})();
assert.ok(openerBtn, 'overlays sample has a button with opens');
const openerSnap = generateNode(overlaysDoc, 'overlays', openerBtn.id);
assert.match(openerSnap.snippet, new RegExp(`s->${openerBtn.props.opens} = true;|cui_popover_open\\(ui, "${openerBtn.props.opens}"\\)`));

// Static data arrays & init are included for complex selected widgets
const devtoolsDoc = JSON.parse(fs.readFileSync(path.join(__dirname, '../samples/devtools.cui.json'), 'utf8'));
const flameNode = (() => {
  let found = null;
  (function find(n) { if (!found && n.type === 'flame_graph') found = n; for (const c of n.children || []) find(c); })(devtoolsDoc.root);
  return found;
})();
assert.ok(flameNode, 'devtools sample has a flame_graph');
const flameSnap = generateNode(devtoolsDoc, 'devtools', flameNode.id);
assert.ok(flameSnap.fields.length >= 2 && flameSnap.arrays.length >= 1 && flameSnap.inits.length >= 1);
assert.match(flameSnap.snippet, /\/\* State fields \(in devtools_ui\) \*\//);
assert.match(flameSnap.snippet, /\/\* Static data \*\//);
assert.match(flameSnap.snippet, /\/\* Init \(in devtools_ui_init\) \*\//);
assert.match(flameSnap.snippet, /cui_flame_graph\(/);

// Unknown nodeId falls back cleanly to root
const fallbackSnap = generateNode(loginDoc, 'login', 'nonexistent_id');
assert.strictEqual(fallbackSnap.nodeId, loginDoc.root.id);

// Newer CUI_COLOR_* tokens and cui_spinner_style values compile cleanly against cui.h
const driftDoc = {
  cui_designer: 1,
  name: 'drift_check',
  preview: { width: 480, height: 360, theme: 'dark', accent: 'blue' },
  root: {
    id: 'n1', type: 'column', props: { bg: 'surface_raised', gap: 8, pad: 12 },
    children: [
      { id: 'n2', type: 'row', props: { bg: 'border_subtle' }, children: [] },
      { id: 'n3', type: 'row', props: { bg: 'border_strong' }, children: [] },
      { id: 'n4', type: 'row', props: { bg: 'accent_strong' }, children: [] },
      { id: 'n5', type: 'row', props: { bg: 'accent_foreground' }, children: [] },
      { id: 'n6', type: 'row', props: { bg: 'hover' }, children: [] },
      { id: 'n7', type: 'row', props: { bg: 'scrim' }, children: [] },
      { id: 'n8', type: 'spinner', props: { style: 'fill_drain', color: 'accent_strong' } },
      { id: 'n9', type: 'spinner', props: { style: 'upload', color: 'surface_raised' } },
      { id: 'n10', type: 'spinner', props: { style: 'download', color: 'border_strong' } },
      { id: 'n11', type: 'spinner', props: { style: 'transfer', color: 'hover' } },
      { id: 'n12', type: 'spinner', props: { style: 'scan', color: 'scrim' } },
      { id: 'n13', type: 'spinner', props: { style: 'spiral', color: 'accent_foreground' } },
      { id: 'n14', type: 'spinner', props: { style: 'plasma', color: 'border_subtle' } },
    ],
  },
};
const driftGen = generate(driftDoc, 'drift_check');
fs.writeFileSync(path.join(out, driftGen.headerName), driftGen.header);
fs.writeFileSync(path.join(out, driftGen.sourceName), driftGen.source);
execFileSync(CC, ['-std=c99', '-fsyntax-only', '-Wall', '-Wextra', '-Werror', '-I', path.join(root, 'include'), path.join(out, driftGen.sourceName)], { stdio: 'pipe' });
assert.match(driftGen.source, /CUI_SPINNER_FILL_DRAIN/);
assert.match(driftGen.source, /CUI_SPINNER_PLASMA/);
assert.match(driftGen.source, /CUI_COLOR_SURFACE_RAISED/);
assert.match(driftGen.source, /CUI_COLOR_SCRIM/);

console.log('ok   generateNode: selected leaf, cross-doc opens binding, static arrays + init, root fallback, extended colors & spinner styles');
process.exit(failed ? 1 : 0);
