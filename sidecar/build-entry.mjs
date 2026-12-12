import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, lstatSync, mkdtempSync, renameSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { __biliMrDigest } from './managed-release.mjs';

// Tree digests use the managed launcher's algorithm: every entry's type, path, exec bit and content hash.
const STOCK = 'sha256:eb88cb50df35695a908a101d08fa2b66695e6ed773c6c5ec92e11045d36769ce';
const PAIRED = 'sha256:be9f42e303d5c40cc96b8bc182203e9487290891ffbb473be3c62c9506aad88d';
const PATCHES = ['ref-floor', 'callback-accounting', 'native-model-policy', 'mc-listener', 'embedded-confirm', 'managed-release', 'dashboard-controls', 'terminal-turns'];

const [input, output, ...rest] = process.argv.slice(2);
if (!input || !output || rest.length) throw Error('usage: build-entry.sh <stock billion-context dist directory> <new output directory>');
const exists = (p) => { try { lstatSync(p); return true; } catch (e) { if (e.code === 'ENOENT') return false; throw e; } };
if (exists(output)) throw Error(`${output} already exists`);
assert.ok(lstatSync(input).isDirectory(), 'input must be a real directory, not a symlink');
assert.equal(await __biliMrDigest(resolve(input)), STOCK, 'expected upstream billion-context 0.1.219 dist');
const here = dirname(fileURLToPath(import.meta.url));
const dir = mkdtempSync(join(dirname(resolve(output)), '.bili-build-'));
const dist = join(dir, 'dist');
try {
  cpSync(input, dist, { recursive: true, verbatimSymlinks: true, errorOnExist: true, force: false });
  assert.equal(await __biliMrDigest(dist), STOCK, 'copy differs from the stock tree');
  for (const patch of PATCHES) execFileSync(process.execPath, [join(here, `patch-${patch}.mjs`), dist], { stdio: 'inherit' });
  const actual = await __biliMrDigest(dist);
  assert.equal(actual, PAIRED, 'unexpected paired runtime');
  for (const f of ['index.js', ...['RHD2IKIY', '74GWUQYD', 'Z22UTLRN', 'GMQIBOHH', 'KKNVCWT4'].map((c) => `chunks/bili-${c}.js`)])
    execFileSync(process.execPath, ['--check', join(dist, f)], { stdio: 'inherit' });
  // Publish only a complete, verified tree; never replace an existing path.
  if (exists(output)) throw Error(`${output} appeared during the build`);
  renameSync(dist, output);
  console.log(`${actual}  ${output}`);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
