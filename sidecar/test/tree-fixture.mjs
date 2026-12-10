// Imports chunks of a billion-context dist tree for tests. Names the shipped chunk does not export are
// exported from a private temporary copy, so tests exercise the shipped code without editing the tree.
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const exported = (text) => new Set([...text.matchAll(/export\{([^}]*)\}/g)].flatMap((m) => m[1].split(',').map((e) => e.trim().split(/\s+as\s+/).pop())));

// wants: {chunkId: [names]}; returns {names..., cleanup()}.
export async function importChunks(dist, wants) {
  const dir = mkdtempSync(join(tmpdir(), 'bili-tree-'));
  try {
    cpSync(dist, join(dir, 'dist'), { recursive: true, verbatimSymlinks: true });
    for (const [id, names] of Object.entries(wants)) {
      const file = join(dir, 'dist', 'chunks', `bili-${id}.js`);
      const text = readFileSync(file, 'utf8');
      const have = exported(text);
      const extra = names.filter((n) => !have.has(n));
      for (const n of extra) if (!new RegExp(`(?:function\\*?|class|var|let|const)\\s+${n}\\b`).test(text)) throw new Error(`bili-${id}.js does not define ${n}`);
      if (extra.length) writeFileSync(file, text + `export{${extra.join(',')}};\n`);
    }
    const out = {};
    for (const [id, names] of Object.entries(wants)) {
      const m = await import(pathToFileURL(join(dir, 'dist', 'chunks', `bili-${id}.js`)));
      for (const n of names) { if (m[n] === undefined) throw new Error(`bili-${id}.js: ${n} is undefined`); out[n] = m[n]; }
    }
    out.cleanup = () => rmSync(dir, { recursive: true, force: true });
    return out;
  } catch (e) {
    rmSync(dir, { recursive: true, force: true });
    throw e;
  }
}
