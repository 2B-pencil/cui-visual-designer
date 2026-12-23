// Builds the designer's preview module: CUI compiled to WebAssembly with plain
// clang + wasm-ld, plus the designer's interpreter (native/designer.c).
// Output: media/designer.wasm and media/runtime.js.
import { execFile, execFileSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { availableParallelism } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { API_JSON_PATH, ensureCuiDir, exportCuiApi, readCuiApi, REPO_ROOT } from './cui.js';
import { resolveToolchain } from './toolchain.js';

const execFileAsync = promisify(execFile);
const toolchain = resolveToolchain();

const CLEAN = process.argv.includes('--clean');
const CC = toolchain.CC;
const WASM_LD = toolchain.WASM_LD;
const JOBS = Math.max(1, Number(process.env.JOBS) || availableParallelism() || 4);

const OUT = toolchain.BUILD_DIR;
const OBJ = path.join(OUT, 'obj');
const MEDIA = path.join(REPO_ROOT, 'media');

function mtimeMs(file) {
  return statSync(file).mtimeMs;
}

function needsCompile(src, obj, headerDeps) {
  if (!existsSync(obj)) return true;
  const objTime = mtimeMs(obj);
  if (mtimeMs(src) > objTime) return true;
  for (const dep of headerDeps) {
    if (existsSync(dep) && mtimeMs(dep) > objTime) return true;
  }
  return false;
}

async function runTool(bin, args) {
  try {
    await execFileAsync(bin, args, { maxBuffer: 16 * 1024 * 1024 });
  } catch (err) {
    const stderr = err.stderr ? String(err.stderr).trim() : '';
    const stdout = err.stdout ? String(err.stdout).trim() : '';
    const detail = [stderr, stdout].filter(Boolean).join('\n') || err.message;
    throw new Error(`${bin} failed:\n${detail}`);
  }
}

async function runPool(tasks, concurrency) {
  let cursor = 0;
  async function worker() {
    while (cursor < tasks.length) {
      const idx = cursor++;
      await tasks[idx]();
    }
  }
  const workers = Array.from({ length: Math.min(concurrency, tasks.length) }, () => worker());
  await Promise.all(workers);
}

function generateIconsInc(icons, outPath) {
  const lines = icons.map((icon) => {
    const shortName = icon.name.replace(/^CUI_ICON_/, '').toLowerCase();
    return `{ "${shortName}", ${icon.name} },`;
  });
  const next = lines.join('\n') + '\n';
  if (!existsSync(outPath) || readFileSync(outPath, 'utf8') !== next) {
    writeFileSync(outPath, next, 'utf8');
  }
}

async function main() {
  const cuiDir = await ensureCuiDir();
  const webDir = path.join(cuiDir, 'web');

  mkdirSync(OUT, { recursive: true });
  mkdirSync(MEDIA, { recursive: true });

  // Reset object directory whenever the CUI source/branch changes or --clean is requested.
  let cuiRev = '';
  try {
    cuiRev = execFileSync('git', ['-C', cuiDir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  } catch {
    // Non-git CUI checkout (cached archive): fall back to the path alone.
  }
  const sourceStamp = `${cuiDir}\n${cuiRev}\n`;
  const sourceStampPath = path.join(OBJ, '.cui-source');
  const prevSource = existsSync(sourceStampPath) ? readFileSync(sourceStampPath, 'utf8') : '';
  const sourceChanged = CLEAN || prevSource !== sourceStamp;
  if (sourceChanged) {
    rmSync(OBJ, { recursive: true, force: true });
  }
  mkdirSync(OBJ, { recursive: true });
  writeFileSync(sourceStampPath, sourceStamp, 'utf8');

  const apiPath = exportCuiApi(cuiDir, API_JSON_PATH, { force: sourceChanged });
  const api = readCuiApi(apiPath);

  const iconsHeaderPath = path.join(cuiDir, 'include/cui/cui_icons.h');
  const iconsIncPath = path.join(OUT, 'dsg_icons.inc');
  generateIconsInc(api.icons, iconsIncPath);

  const cflags = [
    '--target=wasm32',
    '-Os',
    '-std=c99',
    '-g0',
    '-mbulk-memory',
    '-mnontrapping-fptoint',
    '-msign-ext',
    '-msimd128',
    '-fno-stack-protector',
    '-fno-exceptions',
    '-ffunction-sections',
    '-fdata-sections',
    '-isystem',
    path.join(webDir, 'shim/include'),
    '-I',
    path.join(cuiDir, 'include'),
    '-I',
    path.join(cuiDir, 'src'),
    '-I',
    path.join(webDir, 'host'),
    '-I',
    OUT,
    '-Wno-unused-function',
    '-Wno-unused-variable',
    '-Wno-unused-but-set-variable',
    '-Wno-c11-extensions',
  ];

  const ldflags = [
    '--no-entry',
    '--gc-sections',
    '--strip-all',
    '-z',
    'stack-size=4194304',
    '--initial-memory=16777216',
    '--max-memory=4294967296',
  ];

  const headerDeps = [
    path.join(cuiDir, 'include/cui/cui.h'),
    path.join(cuiDir, 'src/cui_internal.h'),
    path.join(webDir, 'host/web_host.h'),
  ];

  const srcDir = path.join(cuiDir, 'src');
  const libSources = readdirSync(srcDir)
    .filter((f) => /^cui_.*\.c$/.test(f))
    .sort()
    .map((f) => path.join(srcDir, f));
  libSources.push(path.join(srcDir, 'render/cui_render_sw.c'));

  const jobs = [];
  const libObjs = [];
  for (const src of libSources) {
    const base = path.basename(src, '.c');
    const obj = path.join(OBJ, `lib_${base}.o`);
    libObjs.push(obj);
    if (needsCompile(src, obj, headerDeps)) {
      jobs.push(() => runTool(CC, [...cflags, '-c', src, '-o', obj]));
    }
  }

  const libcSrc = path.join(webDir, 'shim/libc.c');
  const libcObj = path.join(OBJ, 'libc.o');
  if (needsCompile(libcSrc, libcObj, headerDeps)) {
    jobs.push(() => runTool(CC, [...cflags, '-fno-builtin', '-c', libcSrc, '-o', libcObj]));
  }

  const webHostSrc = path.join(webDir, 'host/web_host.c');
  const webHostObj = path.join(OBJ, 'web_host.o');
  if (needsCompile(webHostSrc, webHostObj, headerDeps)) {
    jobs.push(() => runTool(CC, [...cflags, '-c', webHostSrc, '-o', webHostObj]));
  }

  const designerSrc = path.join(REPO_ROOT, 'native/designer.c');
  const designerObj = path.join(OBJ, 'designer.o');
  if (needsCompile(designerSrc, designerObj, [...headerDeps, iconsHeaderPath, iconsIncPath])) {
    jobs.push(() => runTool(CC, [...cflags, '-Wall', '-Wextra', '-c', designerSrc, '-o', designerObj]));
  }

  if (jobs.length > 0) {
    await runPool(jobs, JOBS);
  }

  const wasmOut = path.join(MEDIA, 'designer.wasm');
  await runTool(WASM_LD, [...ldflags, designerObj, webHostObj, ...libObjs, libcObj, '-o', wasmOut]);

  copyFileSync(path.join(webDir, 'site/js/runtime.js'), path.join(MEDIA, 'runtime.js'));

  const kb = Math.floor(statSync(wasmOut).size / 1024);
  console.log(`media/designer.wasm ${kb} KB`);
}

main().catch((err) => {
  console.error(err.message || err);
  process.exit(1);
});
