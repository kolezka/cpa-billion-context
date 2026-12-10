import assert from 'node:assert/strict';
import {mkdtempSync, readFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {importChunks} from './tree-fixture.mjs';

// Exercise the resolver shipped in the compiled dist tree, not a reimplementation of its rules.
// Usage: node test/native-model-policy.mjs <patched billion-context dist directory> <model-policy.json>
const home = mkdtempSync(join(tmpdir(), 'bili-policy-'));
Object.assign(process.env, {HOME: home, XDG_DATA_HOME: home, XDG_STATE_HOME: home, XDG_CONFIG_HOME: home, XDG_CACHE_HOME: home});
const ctx = await importChunks(process.argv[2], {
  GMQIBOHH: ['findRoute', 'resolveConfiguredContextLimit', 'resolveConfiguredOutputLimit', 'withCallbackModelPolicy'],
  Z22UTLRN: ['resolveCompress'],
});
process.on('exit', () => { ctx.cleanup(); rmSync(home, {recursive: true, force: true}); });
const {providers} = JSON.parse(readFileSync(process.argv[3], 'utf8'));
const [lane] = Object.keys(providers);
assert.equal(Object.keys(providers).length, 1);
assert.ok(new URL(lane).hostname.endsWith('.invalid'), 'the release fixture must use a reserved .invalid hostname');
const rows = Object.entries(providers[lane].models);
assert.equal(rows.length, 12);
assert.equal(rows.filter(([name]) => name.startsWith('claude-')).length, 5);
assert.equal(rows.filter(([name]) => name.startsWith('gpt-')).length, 7);
assert.ok(rows.some(([name]) => name === 'claude-opus-5-5'));
const callback = 'http://127.0.0.1:41301/v1/messages';
const headers = {authorization: 'Bearer cpa-bili-callback-v1.' + 'a'.repeat(64)};
function scope(h = headers, url = callback, ip = '127.0.0.1', method = 'POST') {
  const req = {method, headers: h, socket: {remoteAddress: ip}};
  return ctx.withCallbackModelPolicy({routes: providers}, req, url).routes;
}
const scoped = scope();
assert.equal(ctx.findRoute(scoped, callback), undefined, 'a policy must not introduce a transport route');
for (const [name, decl] of rows) {
  const model = 'bc/' + name;
  const claude = name.startsWith('claude-');
  assert.equal(decl.context, claude ? 1000000 : 1050000);
  assert.equal(decl.output, claude ? 64000 : 128000);
  assert.equal(ctx.resolveConfiguredContextLimit(scoped, callback, model), decl.context, model + ' callback context');
  assert.equal(ctx.resolveConfiguredOutputLimit(scoped, callback, model), decl.output);
  const policy = ctx.resolveCompress(scoped, callback, model, {});
  assert.deepEqual(policy, ctx.resolveCompress(providers, lane + '/v1/messages', name, {}));
  assert.equal(policy.maxContextLimit, '20%');
  assert.equal(policy.promptPack, 'lean');
  assert.equal(policy.minPressureBenefitTokens, name === 'claude-opus-5-5' ? 50000 : undefined);
  for (const [routes, url, id] of [
    [scope({authorization: 'Bearer ordinary'}), callback, model],
    [scope(headers, callback, '192.0.2.10'), callback, model],
    [scope(headers, callback, '127.0.0.1', 'GET'), callback, model],
    [providers, callback, model], [scoped, callback, name], [scoped, callback, 'bc/unlisted'],
    [scoped, 'http://127.0.0.1:41302/v1/messages', model],
  ]) {
    assert.equal(ctx.resolveConfiguredContextLimit(routes, url, id), undefined);
    assert.equal(ctx.resolveCompress(routes, url, id, {}).promptPack, undefined);
  }
}
console.log('12 native callback policies match standalone settings; ordinary and unrelated routes unchanged');
