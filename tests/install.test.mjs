import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const installer = fileURLToPath(new URL('../install.sh', import.meta.url));
const probe = `console.log(JSON.stringify({args: process.argv.slice(2), env: process.env}));`;

// Stand in for network/package/toolchain builds; run the actual installer, files and launcher.
function fixture(t, { omit, platform = 'Linux' } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'bili install '));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const app = join(home, '.local/share/cpa-bili');
  const bin = join(home, 'bin'); mkdirSync(bin);
  for (const name of ['bash', 'sh', 'dirname', 'mkdir', 'chmod', 'cp', 'mv', 'cat']) {
    const path = ['/bin', '/usr/bin'].map(dir => join(dir, name)).find(existsSync);
    symlinkSync(path, join(bin, name));
  }
  function tool(name, body) {
    if (name !== omit) writeFileSync(join(bin, name), '#!/bin/sh\nset -eu\n' + body + '\n', { mode: 0o700 });
  }
  tool('cc', 'exit 0'); tool('uname', `printf '%s\\n' ${platform}`);
  tool('go', `case "$1" in
    version) printf 'go version go1.26.10 fixture/fixture\\n';;
    build) [ "$(pwd -P)" = "$PLUGIN_SOURCE" ]; [ "$CGO_ENABLED" = 1 ]; shift; [ "$1" = -buildmode=c-shared ]; [ "$2" = -o ]; [ "$4" = . ]; printf 'fixture library' > "$3";;
    *) exit 61;; esac`);
  tool('npm', `if [ "$1" = --version ]; then printf '11.0.0\\n'; exit; fi
    case " $* " in *' billion-context@0.1.219 '*) ;; *) exit 62;; esac
    while [ "$1" != --prefix ]; do shift; done
    pkg="$2/node_modules/billion-context"; mkdir -p "$pkg/dist"; printf '%s\\n' "$PROBE" > "$pkg/dist/index.js"`);
  tool('node', `case "$1" in
    --version|-v) printf '%s\\n' "\${NODE_VERSION:-v24.22.0}";;
    */build-entry.mjs) [ -d "$2" ]; [ ! -e "$3" ]; [ "\${FAIL_PAIR:-0}" = 0 ] || exit 47; cp -R "$2" "$3"; printf 'paired' > "$3/marker";;
    *) exec "$REAL_NODE" "$@";; esac`);
  const env = { HOME: home, PATH: bin, PROBE: probe, REAL_NODE: process.execPath, PLUGIN_SOURCE: join(dirname(installer), 'plugin') };
  function run(file = installer, args = [], overrides = {}) {
    const r = spawnSync('/bin/bash', [file, ...args], { cwd: home, env: { ...env, ...overrides }, encoding: 'utf8' });
    if (r.error) throw r.error;
    return r;
  }
  return { app, home, run };
}

for (const kind of ['directory', 'dangling symlink']) test(`preserves an existing ${kind}`, t => {
  const { app, home, run } = fixture(t); mkdirSync(dirname(app), { recursive: true });
  if (kind === 'directory') { mkdirSync(app); writeFileSync(join(app, 'sentinel'), 'keep'); }
  else symlinkSync(join(home, 'absent'), app);
  const r = run(); assert.notEqual(r.status, 0); assert.match(r.stderr, /exist/i);
  if (kind === 'directory') assert.equal(readFileSync(join(app, 'sentinel'), 'utf8'), 'keep');
  else { assert.equal(readlinkSync(app), join(home, 'absent')); assert.equal(existsSync(join(home, 'absent')), false); }
});

test('reports a missing compiler before creating the destination', t => {
  const { app, run } = fixture(t, { omit: 'cc' }); const r = run();
  assert.notEqual(r.status, 0); assert.match(r.stderr, /compiler|\bcc\b/i); assert.equal(existsSync(app), false);
});

test('rejects the wrong Node version before installing anything', t => {
  const { app, run } = fixture(t); const r = run(installer, [], { NODE_VERSION: 'v22.23.2' });
  assert.notEqual(r.status, 0); assert.match(r.stderr, /Node.*24/i); assert.equal(existsSync(app), false);
});

test('does not deliver a launcher or report success after a failed paired build', t => {
  const { app, run } = fixture(t); const r = run(installer, [], { FAIL_PAIR: '1' });
  assert.equal(r.status, 47, r.stderr); assert.equal(existsSync(join(app, 'start-sidecar')), false);
  assert.doesNotMatch(r.stdout, /Installed in:/);
});

for (const [platform, lib] of [['Linux', 'so'], ['Darwin', 'dylib']]) test(`installs the pair and starts the isolated sidecar (${platform} fixture)`, t => {
  const { app, run } = fixture(t, { platform }); const result = run();
  assert.equal(result.status, 0, result.stderr); assert.ok(existsSync(join(app, 'start-sidecar')), 'installation provides a launcher');
  assert.equal(lstatSync(app).mode & 0o077, 0);
  assert.equal(readFileSync(join(app, 'plugins', `bili-executor.${lib}`), 'utf8'), 'fixture library');
  assert.ok(result.stdout.includes(join(app, 'plugins')));
  const policy = JSON.parse(readFileSync(join(app, 'bili.json'), 'utf8'));
  assert.ok(policy.providers['http://127.0.0.1:14081'].models['my-model'].context > 0);
  const pkg = join(app, 'runtime/node_modules/billion-context');
  assert.equal(readFileSync(join(pkg, 'dist/marker'), 'utf8'), 'paired');
  const launched = run(join(app, 'start-sidecar'), [], { ACP_HOST: '0.0.0.0', BILI_SESSIONS_DIR: '/other/store' });
  assert.equal(launched.status, 0, launched.stderr); const { args, env } = JSON.parse(launched.stdout);
  assert.deepEqual(args, ['start', '--port', '14001', '--no-auto-update']);
  assert.equal(env.ACP_HOST, '127.0.0.1'); assert.equal(env.BILI_CONFIG_FILE, join(app, 'bili.json'));
  assert.equal(env.BILI_SESSIONS_DIR, join(app, 'sessions'));
  for (const key of ['CONFIG', 'DATA', 'STATE', 'CACHE']) assert.equal(env[`XDG_${key}_HOME`], join(app, key.toLowerCase()));
});
