// Resolves the local toolchain and build output directory for this checkout.
// CC / WASM_LD / PYTHON / BUILD_DIR in the environment always take precedence;
// otherwise the well-known portable locations are probed before falling back to PATH.
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..');
const DATA_ROOT = path.parse(REPO_ROOT).root;   // D:\ when the repo lives on D:

function firstExisting(files) {
  for (const f of files) {
    if (f && fs.existsSync(f)) return f;
  }
  return null;
}

function localPythonCandidates() {
  const base = path.join(os.homedir(), 'AppData', 'Local', 'Python');
  if (!fs.existsSync(base)) return [];
  return fs.readdirSync(base)
    .filter((d) => /^pythoncore-\d/.test(d))
    .sort()
    .reverse()
    .map((d) => path.join(base, d, 'python.exe'))
    .filter((f) => fs.existsSync(f));
}

function resolveToolchain() {
  const software = path.join(DATA_ROOT, 'Software');
  const cc = process.env.CC || firstExisting([
    path.join(software, 'llvm-mingw64', 'mingw64', 'bin', 'clang.exe'),
    path.join(software, 'wasi-sdk-35.0', 'bin', 'clang.exe'),
    path.join('C:', 'Program Files', 'LLVM', 'bin', 'clang.exe'),
  ]) || 'clang';

  const wasmLd = process.env.WASM_LD || firstExisting([
    path.join(software, 'llvm-mingw64', 'mingw64', 'bin', 'wasm-ld.exe'),
    path.join(software, 'wasi-sdk-35.0', 'bin', 'wasm-ld.exe'),
    path.join('C:', 'Program Files', 'LLVM', 'bin', 'wasm-ld.exe'),
  ]) || 'wasm-ld';

  const python = process.env.PYTHON || firstExisting(localPythonCandidates()) || 'python3';

  const buildDir = process.env.BUILD_DIR
    ? path.resolve(process.env.BUILD_DIR)
    : firstExisting([path.join(DATA_ROOT, 'builder', 'cuidesigner')])
      || path.join(REPO_ROOT, 'build');

  return { REPO_ROOT, CC: cc, WASM_LD: wasmLd, PYTHON: python, BUILD_DIR: buildDir };
}

module.exports = { REPO_ROOT, resolveToolchain };

if (require.main === module) {
  const t = resolveToolchain();
  for (const k of ['CC', 'WASM_LD', 'PYTHON', 'BUILD_DIR']) console.log(`${k}=${t[k]}`);
}
