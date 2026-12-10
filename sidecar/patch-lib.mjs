// Shared fail-closed helpers for the 0.1.219 patch chain. Each patch edits named files of a
// billion-context dist/ tree, pins every touched file's input and output sha256 and writes nothing
// unless all of them match.
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

export const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
export const chunk = (id) => `chunks/bili-${id}.js`;
// esbuild's per-chunk header; chunks that use require() carry it exactly once at offset 0.
export const SHIM = "import { createRequire as __biliCreateRequire } from 'node:module';\nconst require = __biliCreateRequire(import.meta.url);\n";

export function replaceOnce(text, before, after, what = before) {
  const n = text.split(before).length - 1;
  if (n !== 1) throw new Error(`anchor count ${n}, expected 1: ${String(what).slice(0, 100)}`);
  return text.replace(before, () => after);
}

export function requireOnce(text, needed, file) {
  for (const s of needed) {
    const n = text.split(s).length - 1;
    if (n !== 1) throw new Error(`${file}: expected exactly one ${s.slice(0, 100)}, found ${n}`);
  }
}

// New bindings must not shadow or collide with anything the chunk already names.
export function requireUnused(text, names, file) {
  for (const n of names) if (new RegExp(`(?<![\\w$])${n.replace(/\$/g, '\\$')}(?![\\w$])`).test(text)) throw new Error(`${file}: ${n} is already used`);
}

export function addImport(text, names, fromId, file) {
  requireUnused(text, names, file);
  if (!text.startsWith(SHIM)) throw new Error(`${file}: expected the createRequire shim at the top`);
  return SHIM + `import{${names.join(',')}}from"./bili-${fromId}.js";\n` + text.slice(SHIM.length);
}

// The name must be imported unaliased from that chunk, so it means the same binding as in the stock module.
export function requireImported(text, name, fromId, file) {
  for (const m of text.matchAll(new RegExp(`import\\{([^}]*)\\}from"\\./bili-${fromId}\\.js"`, 'g'))) if (m[1].split(',').includes(name)) return;
  throw new Error(`${file}: ${name} is not imported from bili-${fromId}.js`);
}

export function addExport(text, names) {
  if (!text.endsWith('\n')) throw new Error('expected a trailing newline');
  for (const m of text.matchAll(/export\{([^}]*)\}/g)) for (const e of m[1].split(',')) {
    const n = e.trim().split(/\s+as\s+/).pop();
    if (names.includes(n)) throw new Error(`${n} is already exported`);
  }
  return text + `export{${names.join(',')}};\n`;
}

// pins: {relPath: [inputSha, outputSha]}; edit(texts) returns the new text for every pinned file.
export function patchTree(dist, name, pins, edit) {
  const texts = {};
  for (const [rel, [want]] of Object.entries(pins)) {
    const p = join(dist, rel);
    if (!lstatSync(p).isFile()) throw new Error(`${name}: ${rel} is not a regular file`);
    const bytes = readFileSync(p);
    if (sha(bytes) !== want) throw new Error(`${name}: unexpected ${rel} sha256 ${sha(bytes)}; refusing to patch`);
    texts[rel] = bytes.toString('utf8');
  }
  const out = edit({ ...texts });
  const bad = [];
  for (const [rel, [, want]] of Object.entries(pins)) {
    if (typeof out[rel] !== 'string' || out[rel] === texts[rel]) throw new Error(`${name}: ${rel} was not changed`);
    const got = sha(Buffer.from(out[rel]));
    if (got !== want) bad.push(`${rel} ${got}`);
  }
  if (Object.keys(out).some((rel) => !(rel in pins))) throw new Error(`${name}: edited an unpinned file`);
  if (bad.length) throw new Error(`${name}: unexpected output sha256: ${bad.join(', ')}`);
  for (const rel of Object.keys(pins)) {
    const p = join(dist, rel), tmp = `${p}.${name}.pending`;
    writeFileSync(tmp, out[rel], { flag: 'wx', mode: lstatSync(p).mode & 0o777 });
    renameSync(tmp, p);
  }
  console.log(`${name}: patched ${Object.keys(pins).join(', ')}`);
}

export const isMain = (meta) => process.argv[1] && meta.url === pathToFileURL(process.argv[1]).href;

export function distArg(name) {
  const dist = process.argv[2];
  if (!dist || process.argv.length !== 3) throw new Error(`usage: ${name}.mjs <billion-context dist directory>`);
  return dist;
}

// Read-only pinned input: a file the patch depends on but does not change.
export function readPinned(dist, rel, want, name) {
  const bytes = readFileSync(join(dist, rel));
  if (sha(bytes) !== want) throw new Error(`${name}: unexpected ${rel} sha256 ${sha(bytes)}; refusing to patch`);
  return bytes.toString('utf8');
}
