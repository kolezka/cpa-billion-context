import { expect, test } from 'bun:test';
import { documentPreferences, embeddedBootstrap, externalTarget, handleControl, readPreferences, safeFragment, storePreference, type ControlDeps } from './embedded-controls';

function memoryStore() {
  const data = new Map<string, string>();
  return {data, getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => { data.set(k, v); }, removeItem: (k: string) => { data.delete(k); }};
}
function deps(over: Partial<ControlDeps> = {}) {
  const calls = {confirm: [] as string[], alert: [] as string[], open: [] as string[], copy: [] as string[]};
  const d: ControlDeps = {
    confirm: m => { calls.confirm.push(m); return true; },
    alert: m => { calls.alert.push(m); },
    open: u => { calls.open.push(u); },
    writeClipboard: async t => { calls.copy.push(t); },
    activated: () => true,
    store: {local: memoryStore(), session: memoryStore()},
    ...over,
  };
  return {d, calls};
}
function port() {
  const sent: unknown[] = []; let closed = false;
  return {sent, closed: () => closed, port: {postMessage: (m: unknown) => sent.push(m), close: () => { closed = true; }} as unknown as MessagePort};
}

test('external links are limited to the pages native Bili links to', () => {
  for (const ok of [
    'https://github.com/ranxianglei/billion-context',
    'https://github.com/ranxianglei/billion-context/releases',
    'https://github.com/ranxianglei/billion-context/discussions/12',
    'https://github.com/ranxianglei/billion-context/blob/master/docs/configuration.md',
    'https://github.com/ranxianglei/billion-context/blob/master/docs/configuration.md#pricing',
    'https://github.com/ranxianglei/billion-context/issues/new?title=x&body=y',
  ]) expect(externalTarget(ok)?.url).toBe(ok);
  for (const bad of [
    'http://github.com/ranxianglei/billion-context',
    'https://github.com.evil.test/ranxianglei/billion-context',
    'https://user:pw@github.com/ranxianglei/billion-context',
    'https://github.com:444/ranxianglei/billion-context',
    'https://github.com/ranxianglei/billion-context-evil',
    'https://github.com/ranxianglei/billion-context/settings',
    'https://github.com/ranxianglei/billion-context/releases?x=1',
    'https://github.com/ranxianglei/billion-context/issues/new?assignees=x',
    'https://github.com/ranxianglei/billion-context/blob/master/docs/../../x.md',
    'https://example.com/',
    'javascript:alert(1)',
    '/__bili/diagnostics',
    42,
  ]) expect(externalTarget(bad)).toBeNull();
  expect(externalTarget('https://github.com/ranxianglei/billion-context/issues/new?body=abc')?.diagnostics).toBe(9);
});

test('open asks first, warns about diagnostics and honours a refusal', async () => {
  const yes = deps();
  expect(await handleControl({open: 'https://github.com/ranxianglei/billion-context/releases'}, [], yes.d)).toBe(true);
  expect(yes.calls.open).toEqual(['https://github.com/ranxianglei/billion-context/releases']);
  expect(yes.calls.confirm[0]).not.toContain('diagnostics');
  const issue = deps({confirm: m => { issue.calls.confirm.push(m); return false; }});
  await handleControl({open: 'https://github.com/ranxianglei/billion-context/issues/new?body=secret-ish'}, [], issue.d);
  expect(issue.calls.confirm[0]).toContain('Bili diagnostics');
  expect(issue.calls.open).toEqual([]);
  const blocked = deps();
  await handleControl({open: 'https://example.com/x'}, [], blocked.d);
  expect(blocked.calls.confirm).toEqual([]); expect(blocked.calls.open).toEqual([]); expect(blocked.calls.alert.length).toBe(1);
});

test('preferences accept only native view state', () => {
  const store = {local: memoryStore(), session: memoryStore()};
  expect(storePreference('bili-tree-mode', 'session', 'list', store)).toBe(true);
  expect(storePreference('bili-det-pane', 'session', 'blocks', store)).toBe(true);
  expect(storePreference('bili-alert-dismissed', 'local', JSON.stringify(['tls|h:1|5']), store)).toBe(true);
  expect(storePreference('biliConflictDismiss', 'local', JSON.stringify({lastAt: 1, events: 2, at: 3}), store)).toBe(true);
  for (const [name, scope, value] of [
    ['bili-tree-mode', 'local', 'list'], ['bili-tree-mode', 'session', 'graph'], ['bili-det-pane', 'session', 'x'],
    ['cpa-management-key', 'local', 'k'], ['cliproxy.bili.language', 'local', 'en'], ['__proto__', 'local', '{}'],
    ['bili-alert-dismissed', 'local', '{"a":1}'], ['bili-alert-dismissed', 'local', JSON.stringify(Array(65).fill('a'))],
    ['biliConflictDismiss', 'local', JSON.stringify({lastAt: 1, events: 2, at: 3, token: 4})], ['biliConflictDismiss', 'local', JSON.stringify({lastAt: '1', events: 2, at: 3})],
  ] as const) expect(storePreference(name, scope, value, store)).toBe(false);
  expect([...store.local.data.keys(), ...store.session.data.keys()].sort()).toEqual(['cliproxy.bili.pref.bili-alert-dismissed', 'cliproxy.bili.pref.bili-det-pane', 'cliproxy.bili.pref.bili-tree-mode', 'cliproxy.bili.pref.biliConflictDismiss']);
  store.session.data.set('cliproxy.bili.pref.bili-det-pane', 'tampered');
  expect(readPreferences(store).session).toEqual({'bili-tree-mode': 'list', 'bili-det-pane': 'blocks'});
  expect(storePreference('bili-tree-mode', 'session', null, store)).toBe(true);
  expect(store.session.data.has('cliproxy.bili.pref.bili-tree-mode')).toBe(false);
});

test('copy writes only after a click and reports failure', async () => {
  const ok = deps(), p1 = port();
  expect(await handleControl({copy: 'report'}, [p1.port], ok.d)).toBe(true);
  expect(ok.calls.copy).toEqual(['report']); expect(p1.sent).toEqual([{ok: true}]); expect(p1.closed()).toBe(true);
  const idle = deps({activated: () => false}), p2 = port();
  await handleControl({copy: 'report'}, [p2.port], idle.d);
  expect(idle.calls.copy).toEqual([]); expect(p2.sent).toEqual([{ok: false, error: 'Copy needs a click in the panel.'}]);
  const broken = deps({writeClipboard: async () => { throw new Error('denied'); }}), p3 = port();
  await handleControl({copy: 'report'}, [p3.port], broken.d);
  expect(p3.sent).toEqual([{ok: false, error: 'Copy failed: denied'}]); expect(broken.calls.alert).toEqual(['Copy failed: denied']);
  const odd = deps(), p4 = port();
  await handleControl({copy: {}}, [p4.port], odd.d);
  expect(odd.calls.copy).toEqual([]); expect((p4.sent[0] as {ok: boolean}).ok).toBe(false);
});

test('bridge and language messages pass through', async () => {
  const d = deps().d;
  expect(await handleControl({method: 'GET', target: '/__bili/'}, [port().port], d)).toBe(false);
  expect(await handleControl({preference: 'language', value: 'en'}, [], d)).toBe(false);
});

test('fragments cannot leave the router or the script string', () => {
  expect(safeFragment('#/blog/2026-11-intro')).toBe('#/blog/2026-11-intro');
  expect(safeFragment('#/session/abc%2Fdef')).toBe('#/session/abc%2Fdef');
  for (const bad of ["#/x';alert(1)//", '#/x\\', '#/x</script>', 'https://x', '#x', '?lang=en#/blog/a', null]) expect(safeFragment(bad)).toBe('');
});

test('frame bootstrap compiles with embedded values', () => {
  const prefs = documentPreferences({local: {'bili-alert-dismissed': '["</script>"]'}, session: {}});
  expect(prefs).not.toContain('</script>');
  const code = embeddedBootstrap.replace('BILI_DOCUMENT_PREFERENCES', () => prefs).replace('BILI_DOCUMENT_FRAGMENT', () => '#/blog/a');
  expect(() => new Function('ticket', 'language', code)).not.toThrow();
});
