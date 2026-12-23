// Resolves and (when needed) fetches the pinned CUI source tree.
// Resolution order:
//   1. CUI_DIR environment variable (local checkout for offline/parallel work)
//   2. Cached GitHub archive in build/cui/<rev> matching cui.json
'use strict';

const { createHash } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } = require('node:fs');
const path = require('node:path');
const { resolveToolchain } = require('./toolchain.js');

const REPO_ROOT = path.resolve(__dirname, '..');
const BUILD_DIR = resolveToolchain().BUILD_DIR;
const MANIFEST_PATH = path.join(REPO_ROOT, 'cui.json');
const API_JSON_PATH = path.join(BUILD_DIR, 'cui-api.json');
const EXPECTED_API_SCHEMA_VERSION = 1;

function readCuiManifest() {
  const data = JSON.parse(readFileSync(MANIFEST_PATH, 'utf8'));
  if (!data.repo || !data.rev) {
    throw new Error(`Invalid cui.json: expected "repo" and "rev" fields in ${MANIFEST_PATH}`);
  }
  return data;
}

function validateCuiDir(dir, sourceLabel) {
  const required = [
    'include/cui/cui.h',
    'include/cui/cui_icons.h',
    'src/cui_internal.h',
    'web/host/web_host.h',
    'tools/export_api.py',
  ];
  for (const rel of required) {
    if (!existsSync(path.join(dir, rel))) {
      throw new Error(`Invalid CUI directory (${sourceLabel}): missing ${rel} in ${dir}`);
    }
  }
  return dir;
}

function resolvePython() {
  const candidates = [resolveToolchain().PYTHON];
  for (const bin of candidates) {
    try {
      const out = execFileSync(bin, ['-c', 'import sys; print(sys.version_info[:2] >= (3, 8))'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
      if (out === 'True') return bin;
    } catch {
      // try next candidate
    }
  }
  throw new Error('Python 3.8+ is required to run CUI tools/export_api.py (set PYTHON to override).');
}

function exportCuiApi(cuiDir = resolveCuiDir(), outPath = API_JSON_PATH, { force = false } = {}) {
  const script = path.join(cuiDir, 'tools', 'export_api.py');
  const inputs = [
    script,
    path.join(cuiDir, 'web', 'tools', 'gen_catalog.py'),
    path.join(cuiDir, 'CMakeLists.txt'),
    path.join(cuiDir, 'include', 'cui', 'cui.h'),
    path.join(cuiDir, 'include', 'cui', 'cui_app.h'),
    path.join(cuiDir, 'include', 'cui', 'cui_render.h'),
    path.join(cuiDir, 'include', 'cui', 'cui_icons.h'),
    path.join(cuiDir, 'docs', 'components.md'),
    path.join(cuiDir, 'docs', 'components-more.md'),
    path.join(cuiDir, 'docs', 'icons.md'),
  ];

  let stale = force || !existsSync(outPath);
  if (!stale) {
    const outMtime = statSync(outPath).mtimeMs;
    for (const file of inputs) {
      if (existsSync(file) && statSync(file).mtimeMs > outMtime) {
        stale = true;
        break;
      }
    }
  }

  if (stale) {
    mkdirSync(path.dirname(outPath), { recursive: true });
    const python = resolvePython();
    execFileSync(python, [script, '-o', outPath], { stdio: 'inherit' });
  }
  return outPath;
}

function readCuiApi(apiPath = API_JSON_PATH) {
  if (!existsSync(apiPath)) {
    throw new Error(`CUI API metadata not found at ${apiPath}. Run "npm run build" first.`);
  }
  const api = JSON.parse(readFileSync(apiPath, 'utf8'));
  if (api.schema_version !== EXPECTED_API_SCHEMA_VERSION) {
    throw new Error(
      `Unsupported cui-api.json schema_version ${api.schema_version} (expected ${EXPECTED_API_SCHEMA_VERSION})`
    );
  }
  return api;
}

function getCachedCuiDir(manifest = readCuiManifest()) {
  return path.join(BUILD_DIR, 'cui', manifest.rev);
}

// Local sibling checkout (../CUI), used by default when present so the dev branch is picked up.
function localSiblingCuiDir() {
  const sibling = path.resolve(REPO_ROOT, '..', 'CUI');
  return existsSync(sibling) ? validateCuiDir(sibling, 'local sibling CUI') : null;
}

// Synchronous lookup used by test scripts after `npm run build` (or with CUI_DIR).
function resolveCuiDir() {
  if (process.env.CUI_DIR && process.env.CUI_DIR.trim()) {
    return validateCuiDir(path.resolve(process.env.CUI_DIR.trim()), 'CUI_DIR');
  }
  const local = localSiblingCuiDir();
  if (local) return local;
  const manifest = readCuiManifest();
  const cached = getCachedCuiDir(manifest);
  const marker = path.join(cached, '.cui-ready');
  if (existsSync(marker) && readFileSync(marker, 'utf8').trim() === manifest.rev) {
    return validateCuiDir(cached, `cache ${manifest.rev.slice(0, 12)}`);
  }
  throw new Error(
    `CUI source not found at ${cached}. Run "npm run build" to fetch pinned CUI (${manifest.rev.slice(0, 12)}) or set CUI_DIR.`
  );
}

// Ensures the pinned CUI sources are available locally, fetching from GitHub if not cached.
async function ensureCuiDir() {
  if (process.env.CUI_DIR && process.env.CUI_DIR.trim()) {
    const dir = validateCuiDir(path.resolve(process.env.CUI_DIR.trim()), 'CUI_DIR');
    console.log(`cui: using local CUI_DIR=${dir}`);
    return dir;
  }
  const local = localSiblingCuiDir();
  if (local) {
    console.log(`cui: using local CUI=${local}`);
    return local;
  }

  const manifest = readCuiManifest();
  const cached = getCachedCuiDir(manifest);
  const marker = path.join(cached, '.cui-ready');
  if (existsSync(marker) && readFileSync(marker, 'utf8').trim() === manifest.rev) {
    return validateCuiDir(cached, `cache ${manifest.rev.slice(0, 12)}`);
  }

  const baseRepo = manifest.repo.replace(/\.git$/, '').replace(/\/+$/, '');
  const archiveUrl = `${baseRepo}/archive/${manifest.rev}.tar.gz`;
  console.log(`cui: fetching ${archiveUrl}`);

  const response = await fetch(archiveUrl, { redirect: 'follow' });
  if (!response.ok) {
    throw new Error(`Failed to fetch CUI archive (${response.status} ${response.statusText}): ${archiveUrl}`);
  }
  const archiveBytes = Buffer.from(await response.arrayBuffer());
  const actualSha256 = createHash('sha256').update(archiveBytes).digest('hex');

  if (manifest.sha256 && manifest.sha256.toLowerCase() !== actualSha256) {
    throw new Error(
      `SHA-256 mismatch for CUI archive ${manifest.rev}:\n  expected: ${manifest.sha256}\n  actual:   ${actualSha256}`
    );
  }

  const cacheParent = path.dirname(cached);
  mkdirSync(cacheParent, { recursive: true });
  const stamp = `${process.pid}-${Date.now()}`;
  const archivePath = path.join(cacheParent, `${manifest.rev}-${stamp}.tar.gz`);
  const stagingDir = path.join(cacheParent, `.tmp-${manifest.rev}-${stamp}`);

  try {
    writeFileSync(archivePath, archiveBytes);
    mkdirSync(stagingDir, { recursive: true });
    execFileSync('tar', ['-xzf', archivePath, '--strip-components=1', '-C', stagingDir], { stdio: 'inherit' });
    validateCuiDir(stagingDir, `fetched ${manifest.rev.slice(0, 12)}`);
    writeFileSync(path.join(stagingDir, '.cui-ready'), `${manifest.rev}\n`, 'utf8');
    if (existsSync(cached)) rmSync(cached, { recursive: true, force: true });
    renameSync(stagingDir, cached);
    console.log(`cui: cached ${manifest.rev.slice(0, 12)} (sha256=${actualSha256})`);
    return cached;
  } finally {
    if (existsSync(archivePath)) rmSync(archivePath, { force: true });
    if (existsSync(stagingDir)) rmSync(stagingDir, { recursive: true, force: true });
  }
}

module.exports = {
  REPO_ROOT,
  API_JSON_PATH,
  EXPECTED_API_SCHEMA_VERSION,
  readCuiManifest,
  getCachedCuiDir,
  resolveCuiDir,
  ensureCuiDir,
  exportCuiApi,
  readCuiApi,
};

if (require.main === module) {
  ensureCuiDir().then(
    (dir) => console.log(dir),
    (err) => {
      console.error(err.message || err);
      process.exit(1);
    }
  );
}
