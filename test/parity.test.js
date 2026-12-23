// Verifies 1:1 parity across components.js, codegen.js, native/designer.c,
// media/designer.js, schemas/cui.schema.json, build/dsg_icons.inc, samples/*.cui.json,
// and CUI's machine-readable API metadata (build/cui-api.json).
// Run: node test/parity.test.js
'use strict';
const fs = require('fs');
const path = require('path');
const assert = require('assert');

const HERE = path.resolve(__dirname, '..');
const { list: COMPONENTS, byType, groups: GROUPS } = require('../media/components.js');
const { readCuiApi } = require('../scripts/cui.js');

const api = readCuiApi();
const cSrc = fs.readFileSync(path.join(HERE, 'native/designer.c'), 'utf8');
const codegenSrc = fs.readFileSync(path.join(HERE, 'media/codegen.js'), 'utf8');
const ctxJsSrc = fs.readFileSync(path.join(HERE, 'media/ctx.js'), 'utf8');

// 1. JS <-> C 1:1 parity
const kindMatch = cSrc.match(/dsg_kind_names\[[^\]]*\]\s*=\s*\{([\s\S]*?)\};/);
assert.ok(kindMatch, 'dsg_kind_names found in native/designer.c');
const cNames = [...kindMatch[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]);
const jsNames = COMPONENTS.map((c) => c.type);
const onlyJs = jsNames.filter((t) => !cNames.includes(t));
const onlyC = cNames.filter((t) => !jsNames.includes(t));
assert.deepStrictEqual(onlyJs, [], 'every JS component exists in native/designer.c');
assert.deepStrictEqual(onlyC, [], 'every C kind exists in media/components.js');
assert.strictEqual(new Set(jsNames).size, jsNames.length, 'no duplicate component types in components.js');
assert.strictEqual(new Set(cNames).size, cNames.length, 'no duplicate kind names in designer.c');

// 2. Every component's group is listed in GROUPS
const groupSet = new Set(GROUPS);
for (const c of COMPONENTS) {
  assert.ok(groupSet.has(c.group), `unknown group "${c.group}" on ${c.type}`);
}

// 3. JSON Schema component types and preview accents match components.js and cui-api.json
const schema = JSON.parse(fs.readFileSync(path.join(HERE, 'schemas/cui.schema.json'), 'utf8'));
const schemaTypes = schema.definitions.node.properties.type.enum;
assert.deepStrictEqual(schemaTypes, jsNames, 'schemas/cui.schema.json enum matches media/components.js');

const apiAccents = api.enums.cui_accent.values
  .map((v) => v.name)
  .filter((n) => !n.endsWith('_COUNT'))
  .map((n) => n.replace(/^CUI_ACCENT_/, '').toLowerCase());
assert.deepStrictEqual(
  schema.properties.preview.properties.accent.enum,
  apiAccents,
  'schemas/cui.schema.json preview.accent matches cui_accent in cui-api.json'
);
const jsAccentsMatch = ctxJsSrc.match(/const ACCENTS\s*=\s*\[([^\]]+)\]/);
assert.ok(jsAccentsMatch, 'ACCENTS found in media/ctx.js');
const jsAccents = [...jsAccentsMatch[1].matchAll(/'([^']+)'/g)].map((m) => m[1]);
assert.deepStrictEqual(jsAccents, apiAccents, 'media/ctx.js ACCENTS matches cui_accent in cui-api.json');

// 4. Icons in build/dsg_icons.inc, defaults, and samples match cui-api.json
const iconInc = path.join(HERE, 'build/dsg_icons.inc');
assert.ok(fs.existsSync(iconInc), 'build/dsg_icons.inc exists (run npm run build first)');
const incIcons = [...fs.readFileSync(iconInc, 'utf8').matchAll(/"([^"]+)"/g)].map((m) => m[1]);
const apiIcons = api.icons.map((i) => i.name.replace(/^CUI_ICON_/, '').toLowerCase());
assert.deepStrictEqual(incIcons, apiIcons, 'build/dsg_icons.inc matches api.icons in cui-api.json');
const validIcons = new Set(apiIcons);
for (const c of COMPONENTS) {
  if (c.defaults && c.defaults.icon) {
    assert.ok(validIcons.has(c.defaults.icon), `invalid default icon "${c.defaults.icon}" on ${c.type}`);
  }
}

// 5. 100% component coverage across samples/*.cui.json and valid sample icons
const samplesDir = path.join(HERE, 'samples');
const sampleFiles = fs.readdirSync(samplesDir).filter((f) => f.endsWith('.cui.json'));
const used = new Set();
function walk(n, file) {
  used.add(n.type);
  if (n.props && n.props.icon) {
    assert.ok(validIcons.has(n.props.icon), `invalid icon "${n.props.icon}" in ${file} (${n.id})`);
  }
  for (const ch of n.children || []) walk(ch, file);
}
for (const f of sampleFiles) {
  const doc = JSON.parse(fs.readFileSync(path.join(samplesDir, f), 'utf8'));
  walk(doc.root, f);
}
const uncovered = jsNames.filter((t) => !used.has(t));
assert.deepStrictEqual(uncovered, [], 'every component is exercised by at least one sample');

// 6. CUI API parity for CUI_COLOR_* tokens and cui_spinner_style enum across JS, codegen.js, and designer.c
const apiColors = api.colors.filter((c) => c.params === null && c.token !== null).map((c) => c.name);
const jsColorOpts = byType.column.props.find((p) => p.key === 'bg').options.filter(([k]) => k !== '');
const jsColorNames = jsColorOpts.map(([k]) => k);
const jsColorConsts = jsColorOpts.map(([, v]) => v);
assert.deepStrictEqual(jsColorConsts, apiColors, 'components.js COLOR matches CUI_COLOR_* tokens in cui-api.json');

const cColorNamesMatch = cSrc.match(/dsg_color_names\[\]\s*=\s*\{([\s\S]*?)\};/);
const cColorsMatch = cSrc.match(/static const cui_color colors\[\]\s*=\s*\{([\s\S]*?)\};/);
assert.ok(cColorNamesMatch && cColorsMatch, 'dsg_color_names and colors found in native/designer.c');
const cColorNames = [...cColorNamesMatch[1].matchAll(/"([^"]*)"/g)].map((m) => m[1]).filter(Boolean);
const cColorConsts = [...cColorsMatch[1].matchAll(/\bCUI_COLOR_[A-Z0-9_]+\b/g)].map((m) => m[0]);
assert.deepStrictEqual(cColorNames, jsColorNames, 'designer.c dsg_color_names matches components.js COLOR keys');
assert.deepStrictEqual(cColorConsts, apiColors, 'designer.c colors[] matches CUI_COLOR_* tokens in cui-api.json');

const colorMapMatch = codegenSrc.match(/const COLOR_MAP\s*=\s*\{([\s\S]*?)\};/);
assert.ok(colorMapMatch, 'COLOR_MAP found in media/codegen.js');
const codegenColorConsts = [...colorMapMatch[1].matchAll(/'(CUI_COLOR_[A-Z0-9_]+)'/g)].map((m) => m[1]);
assert.deepStrictEqual(codegenColorConsts, apiColors, 'codegen.js COLOR_MAP matches CUI_COLOR_* tokens in cui-api.json');

const apiSpinners = api.enums.cui_spinner_style.values.map((v) => v.name);
const jsSpinnerOpts = byType.spinner.props.find((p) => p.key === 'style').options;
const jsSpinnerNames = jsSpinnerOpts.map(([k]) => k);
const jsSpinnerConsts = jsSpinnerOpts.map(([, v]) => v);
assert.deepStrictEqual(jsSpinnerConsts, apiSpinners, 'components.js SPINNER_STYLE matches cui_spinner_style in cui-api.json');

const cSpinnerNamesMatch = cSrc.match(/dsg_spinner_names\[\]\s*=\s*\{([\s\S]*?)\};/);
const cSpinnerStylesMatch = cSrc.match(/dsg_spinner_styles\[\]\s*=\s*\{([\s\S]*?)\};/);
assert.ok(cSpinnerNamesMatch && cSpinnerStylesMatch, 'dsg_spinner_names and dsg_spinner_styles found in native/designer.c');
const cSpinnerNames = [...cSpinnerNamesMatch[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]);
const cSpinnerConsts = [...cSpinnerStylesMatch[1].matchAll(/\bCUI_SPINNER_[A-Z0-9_]+\b/g)].map((m) => m[0]);
assert.deepStrictEqual(cSpinnerNames, jsSpinnerNames, 'designer.c dsg_spinner_names matches components.js SPINNER_STYLE keys');
assert.deepStrictEqual(cSpinnerConsts, apiSpinners, 'designer.c dsg_spinner_styles matches cui_spinner_style in cui-api.json');

// 7. Full CUI call resolution for media/codegen.js and native/designer.c
const codegenCalls = [...new Set([...codegenSrc.matchAll(/\b(cui_[a-z0-9_]+)\s*\(/g)].map((m) => m[1]))];
const unknownCodegenCalls = codegenCalls.filter((fn) => !api.calls[fn]);
assert.deepStrictEqual(unknownCodegenCalls, [], 'every cui_* call emitted by media/codegen.js exists in api.calls');

const designerCalls = [...new Set([...cSrc.matchAll(/\b(cui_[a-z0-9_]+)\s*\(/g)].map((m) => m[1]))];
const unknownDesignerCalls = designerCalls.filter((fn) => !api.calls[fn] && !api.functions[fn]);
assert.deepStrictEqual(unknownDesignerCalls, [], 'every cui_* call in native/designer.c exists in api.calls or api.functions');

// 8. Component option fields, enum constants, and documentation coverage against cui-api.json
const COMPONENT_CALL_ALIAS = {
  grid: 'cui_box',
  reorder_list: 'cui_reorder_begin',
  otp: 'cui_otp_input',
  money: 'cui_money_input',
  date_range: 'cui_date_range_picker',
  prop_vec: 'cui_prop_vec3',
  node_card: 'cui_node_begin',
};

const apiColorSet = new Set(apiColors);
const allUnnamedEnumValues = new Set(api.unnamed_enums.flatMap((e) => e.values.map((v) => v.name)));
const allEnumValues = new Set([
  ...Object.values(api.enums).flatMap((e) => e.values.map((v) => v.name)),
  ...allUnnamedEnumValues,
]);

let checkedOptionFields = 0;
let checkedEnumProps = 0;
for (const c of COMPONENTS) {
  const callName =
    COMPONENT_CALL_ALIAS[c.type] ||
    (api.calls[`cui_${c.type}`] ? `cui_${c.type}` : `cui_${c.type}_begin`);
  const call = api.calls[callName];
  assert.ok(call, `component "${c.type}" maps to CUI call "${callName}" in api.calls`);

  const page = call.page ? api.pages[call.page] : null;
  assert.ok(
    Boolean(call.doc || (page && page.summary)),
    `component "${c.type}" (${callName}) has header doc or page summary in cui-api.json`
  );

  const optsStruct = call.opts_struct ? api.opts_structs[call.opts_struct] : null;
  const fieldMap = optsStruct ? new Map(optsStruct.fields.map((f) => [f.name, f])) : new Map();
  const paramNames = new Set(call.params.map((p) => p.name));

  for (const p of c.props) {
    if (p.kind === 'enum' && Array.isArray(p.options)) {
      const cConsts = p.options.map(([, v]) => v).filter((v) => /^CUI_[A-Z0-9_]+$/.test(v));
      for (const cn of cConsts) {
        assert.ok(
          allEnumValues.has(cn) || apiColorSet.has(cn),
          `unknown CUI constant "${cn}" on ${c.type}.${p.key}`
        );
      }
    }
    if (!p.c) continue;
    checkedOptionFields++;
    if (!fieldMap.has(p.c)) {
      assert.ok(
        paramNames.has(p.c),
        `option "${p.c}" on ${c.type}.${p.key} missing from ${call.opts_struct || callName}`
      );
      continue;
    }
    const field = fieldMap.get(p.c);
    if (p.kind === 'enum' && Array.isArray(p.options)) {
      const cConsts = p.options.map(([, v]) => v).filter((v) => /^CUI_[A-Z0-9_]+$/.test(v));
      if (cConsts.length === 0) continue;
      checkedEnumProps++;
      if (field.type === 'cui_color') {
        for (const cn of cConsts) {
          assert.ok(apiColorSet.has(cn), `"${cn}" on ${c.type}.${p.key} is not a CUI_COLOR_* token`);
        }
      } else if (api.enums[field.type]) {
        const valid = new Set(api.enums[field.type].values.map((v) => v.name));
        for (const cn of cConsts) {
          assert.ok(valid.has(cn), `"${cn}" on ${c.type}.${p.key} is not in enum ${field.type}`);
        }
      } else {
        assert.strictEqual(field.type, 'int', `unexpected field type "${field.type}" for enum prop ${c.type}.${p.key}`);
        for (const cn of cConsts) {
          assert.ok(allEnumValues.has(cn), `"${cn}" on ${c.type}.${p.key} is not in api.enums / api.unnamed_enums`);
        }
      }
    }
  }
}

console.log(
  `ok   parity (cui-api.json v${api.schema_version} / CUI ${api.cui_version}): ` +
  `${jsNames.length} JS == ${cNames.length} C == ${schemaTypes.length} schema, ` +
  `${codegenCalls.length} codegen calls, ${designerCalls.length} C calls, ` +
  `${checkedOptionFields} option fields, ${checkedEnumProps} typed enums, ` +
  `${validIcons.size} icons, ${apiColors.length} colors, ${apiSpinners.length} spinner styles, ` +
  `${apiAccents.length} accents, 100% covered across ${sampleFiles.length} samples`
);
