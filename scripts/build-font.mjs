// Runs scripts/build-cjk-font.py using the resolved local Python interpreter.
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveToolchain } from './toolchain.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const script = path.join(HERE, 'build-cjk-font.py');
const { PYTHON, BUILD_DIR } = resolveToolchain();
const r = spawnSync(PYTHON, [script, ...process.argv.slice(2)], {
  stdio: 'inherit',
  env: { ...process.env, BUILD_DIR },
});
if (r.error) { console.error(r.error.message); process.exit(1); }
process.exit(r.status ?? 1);
