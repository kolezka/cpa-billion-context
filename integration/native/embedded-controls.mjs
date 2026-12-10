#!/usr/bin/env node
// Browser check for the embedded Bili controls: preferences, language links, copy and external links.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createHash} from 'node:crypto';
import {once} from 'node:events';
import {copyFile, mkdir, mkdtemp, rm, writeFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';

const [host, plugins, html, bili] = process.argv.slice(2).map(p => resolve(p));
if (!bili) throw new Error('usage: embedded-controls.mjs <cli-proxy-api> <plugin-dir> <management.html> <bili-package>');
const {chromium} = await import(process.env.PLAYWRIGHT_MODULE || 'playwright-core');

const home = await mkdtemp(join(tmpdir(), 'bili-embedded-controls-'));
const children = [];
const loopback = /^(https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?\/|about:|data:)/;
// Children get a dead proxy so any accidental egress fails instead of leaving the host.
const env = {...process.env, HOME: home, XDG_CONFIG_HOME: join(home, 'config'), XDG_DATA_HOME: join(home, 'data'), XDG_CACHE_HOME: join(home, 'cache'),
  NODE_USE_ENV_PROXY: '1', HTTPS_PROXY: 'http://127.0.0.1:9', HTTP_PROXY: 'http://127.0.0.1:9', NO_PROXY: '127.0.0.1,localhost'};

function launch(bin, args, extra = {}) {
  const child = spawn(bin, args, {cwd: home, env: {...env, ...extra}, stdio: 'ignore'});
  children.push(child);
  return child;
}
async function port() {
  const s = createServer().listen(0, '127.0.0.1'); await once(s, 'listening');
  const p = s.address().port; await new Promise(done => s.close(done)); return p;
}
async function ready(url) {
  for (let i = 0; i < 150; i++) { try { if ((await fetch(url)).ok) return; } catch {} await delay(200); }
  throw new Error(`not ready: ${url}`);
}
async function seedSession(sidecar) {
  const server = createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/v1/messages') { res.writeHead(404).end(); return; }
    for await (const _ of req);
    const message = {id: 'msg_embedded', type: 'message', role: 'assistant', model: 'fixture', content: [], stop_reason: null, stop_sequence: null, usage: {input_tokens: 40, output_tokens: 0}};
    const events = [{type: 'message_start', message}, {type: 'content_block_start', index: 0, content_block: {type: 'text', text: ''}}, {type: 'content_block_delta', index: 0, delta: {type: 'text_delta', text: 'EMBEDDED_FIXTURE_OK'}}, {type: 'content_block_stop', index: 0}, {type: 'message_delta', delta: {stop_reason: 'end_turn', stop_sequence: null}, usage: {output_tokens: 3}}, {type: 'message_stop'}];
    res.writeHead(200, {'Content-Type': 'text/event-stream'}).end(events.map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(''));
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  try {
    const r = await fetch(`${sidecar}/bili/http://127.0.0.1:${server.address().port}/v1/messages`, {method: 'POST',
      headers: {'Content-Type': 'application/json', 'anthropic-version': '2023-06-01', 'x-acp-session': 'embedded-controls-fixture'},
      body: JSON.stringify({model: 'fixture', stream: true, max_tokens: 64, messages: [{role: 'user', content: 'Synthetic embedded controls session.'}]})});
    assert.equal(r.status, 200, 'seed turn HTTP'); assert.match(await r.text(), /EMBEDDED_FIXTURE_OK/);
    const id = r.headers.get('x-bili-session'); assert.ok(id?.includes('embedded-controls-fixture'), 'synthetic session id'); return id;
  } finally { await new Promise(done => server.close(done)); }
}

let browser;
const evidence = [];
const pass = name => { evidence.push(name); console.log(`ok - ${name}`); };
try {
  const sidecarPort = await port(), hostPort = await port();
  const sidecar = `http://127.0.0.1:${sidecarPort}`, base = `http://127.0.0.1:${hostPort}`;
  for (const d of ['config', 'data', 'cache', 'auth', 'static']) await mkdir(join(home, d), {recursive: true});
  const biliConfig = join(home, 'bili-config.json');
  await writeFile(biliConfig, JSON.stringify({billing: {prices: {fixture: {input: 0.5}}}}));
  launch(process.execPath, [join(bili, 'dist/index.js'), 'start', '--port', String(sidecarPort), '--no-auto-update'],
    {BILI_CONFIG_FILE: biliConfig, BILI_RELEASE_NOTES_CHECK: '0', BILI_ADVISORY_CHECK: '0', BILI_SQLITE_AUTO_DOWNLOAD: '0'});
  await ready(`${sidecar}/__bili/health`);
  const config = join(home, 'host.json');
  await writeFile(config, JSON.stringify({'config-version': 8, server: {host: '127.0.0.1', port: hostPort, discovery: {enabled: false}},
    management: {'disable-control-panel': false, 'disable-auto-update-panel': true}, oauth: {'auth-dir': join(home, 'auth')},
    access: {'api-keys': ['fixture-client']}, plugins: {enabled: true, dir: plugins, configs: {'bili-executor': {enabled: true}}}}));
  await writeFile(join(home, 'auth', 'bili.json'), JSON.stringify({type: 'bili-executor', email: 'fixture@example.invalid'}));
  await copyFile(html, join(home, 'static', 'management.html'));
  const scope = createHash('sha256').update('cli-proxy-api:caller-scope:v1\x00fixture-client').digest('hex');
  launch(host, ['-local-model', '-config', config], {MANAGEMENT_PASSWORD: 'fixture-admin', BILI_SIDECAR_URL: sidecar, BILI_CALLER_SCOPE: scope});
  await ready(`${base}/management.html`);
  const session = await seedSession(sidecar);

  browser = await chromium.launch({executablePath: process.env.CHROME_BIN || undefined, headless: true});
  const context = await browser.newContext();
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], {origin: base});
  const outside = [];
  await context.route('**/*', route => {
    const req = route.request(), url = req.url();
    if (loopback.test(url)) return route.continue();
    outside.push({url, referer: req.headers().referer || ''});
    if (url.startsWith('https://github.com/')) return route.fulfill({status: 200, contentType: 'text/html', body: '<title>GitHub stub</title>'});
    return route.abort();
  });
  const page = await context.newPage();
  const dialogs = [];
  let nextDialog = 'dismiss';
  page.on('dialog', d => { dialogs.push({type: d.type(), message: d.message()}); return d.type() === 'confirm' && nextDialog === 'accept' ? d.accept() : d.dismiss(); });

  await page.goto(`${base}/management.html`);
  await page.locator('button[aria-haspopup="listbox"]').first().click();
  await page.getByRole('option', {name: 'English'}).click();
  await page.locator('input[name="cpa-management-key"]').fill('fixture-admin');
  const remember = page.getByRole('checkbox');
  if (await remember.count() && await remember.first().isChecked()) await remember.first().uncheck();
  await page.locator('button[type="submit"]').click();
  await page.getByRole('link', {name: 'Bili'}).click();
  const frame = async () => (await page.locator('iframe[title="Bili"]').elementHandle()).contentFrame();
  const settled = async () => {
    const f = await frame();
    await f.waitForFunction(() => document.readyState === 'complete' && document.querySelector('#language-toggle'), null, {timeout: 30000});
    return f;
  };
  const go = async hash => { const f = await settled(); await f.evaluate(h => { location.hash = h; }, hash); return f; };
  const parentStore = () => page.evaluate(() => ({local: {...localStorage}, session: {...sessionStorage}}));
  const toggleLanguage = async () => {
    const old = await settled();
    await old.evaluate(() => { window.__fixtureOldDocument = true; });
    await old.locator('#language-toggle').click();
    for (let i = 0; i < 100; i++) {
      const f = await frame();
      if (!(await f.evaluate(() => window.__fixtureOldDocument === true).catch(() => true))) return;
      await delay(100);
    }
    throw new Error('language toggle did not render a new document');
  };
  let f = await settled();
  await f.waitForFunction(p => document.body.innerText.includes(`127.0.0.1:${p}`), sidecarPort, {timeout: 30000});

  // Language toggle re-renders the document and keeps the current safe route.
  await go('#/config');
  const startLang = (await parentStore()).local['cliproxy.bili.language'] || 'en';
  await toggleLanguage();
  f = await settled();
  assert.equal(await f.evaluate(() => location.hash), '#/config', 'language toggle keeps #/config');
  assert.notEqual((await parentStore()).local['cliproxy.bili.language'], startLang, 'language preference stored by parent');
  assert.match(f.url(), /^about:srcdoc(#|$)/);
  await toggleLanguage(); f = await settled();
  assert.equal((await parentStore()).local['cliproxy.bili.language'], startLang);
  pass('language toggle stores language and keeps #/config');

  // Blog article language links switch language in place and keep the article route.
  f = await go('#/blog/meet-bili');
  await f.locator('a.bl-back[href*="?lang=zh"]').first().click();
  f = await settled();
  await f.waitForFunction(() => location.hash === '#/blog/meet-bili');
  assert.match(f.url(), /^about:srcdoc(#|$)/, 'blog link did not navigate the frame away');
  assert.equal((await parentStore()).local['cliproxy.bili.language'], 'zh-CN', 'blog 中文 link selects zh-CN');
  await f.locator('a.bl-back[href*="?lang=en"]').first().click();
  f = await settled();
  await f.waitForFunction(() => location.hash === '#/blog/meet-bili');
  assert.equal((await parentStore()).local['cliproxy.bili.language'], 'en', 'blog EN link selects en');
  pass('blog language links switch language and keep #/blog/meet-bili');

  // Session tree mode: the toggle only renders when a session has compression blocks, which this synthetic
  // session lacks, so drive the same sessionStorage call the native setMode() makes.
  f = await go('#/sessions');
  await f.evaluate(() => sessionStorage.setItem('bili-tree-mode', 'list'));
  assert.equal((await parentStore()).session['cliproxy.bili.pref.bili-tree-mode'], 'list', 'tree mode stored in parent sessionStorage');
  await f.evaluate(() => sessionStorage.setItem('bili-tree-mode', 'graph'));
  assert.equal((await parentStore()).session['cliproxy.bili.pref.bili-tree-mode'], 'list', 'unknown tree mode rejected');
  await toggleLanguage(); await toggleLanguage();
  f = await settled();
  assert.equal(await f.evaluate(() => sessionStorage.getItem('bili-tree-mode')), 'list');
  pass('tree mode preference persists across re-render (storage path; button needs compression blocks)');

  // Session detail pane and title copy.
  f = await go(`#/session/${encodeURIComponent(session)}`);
  await f.locator('.det-tab[data-pane="blocks"]').click();
  assert.equal((await parentStore()).session['cliproxy.bili.pref.bili-det-pane'], 'blocks');
  await toggleLanguage(); await toggleLanguage(); f = await settled();
  assert.equal(await f.evaluate(() => sessionStorage.getItem('bili-det-pane')), 'blocks');
  pass('session detail pane persists across re-render');
  await f.locator('.det-tab[data-pane="overview"]').click();
  await page.evaluate(() => navigator.clipboard.writeText('SENTINEL'));
  assert.equal(await f.evaluate(() => typeof navigator.clipboard.readText), 'undefined', 'frame cannot read clipboard');
  f = await go('#/config');
  await f.locator('#copy-cfg-file').click();
  await page.waitForFunction(async () => (await navigator.clipboard.readText()) !== 'SENTINEL', null, {timeout: 5000});
  const copied = await page.evaluate(() => navigator.clipboard.readText());
  assert.ok(copied.length > 0 && copied.length < 4096, 'config path copied');
  pass(`config path copy writes clipboard (${JSON.stringify(copied.slice(0, 60))})`);
  // Playwright evaluate runs with a user gesture, so schedule the write after transient activation expires.
  await f.evaluate(() => { window.__unprompted = new Promise(done => setTimeout(() => navigator.clipboard.writeText('UNPROMPTED').then(() => done('written'), e => done(String(e?.message || e))), 6500)); });
  const unprompted = await f.evaluate(() => window.__unprompted);
  assert.notEqual(unprompted, 'written', 'copy without a click is refused');
  assert.notEqual(await page.evaluate(() => navigator.clipboard.readText()), 'UNPROMPTED');
  pass(`copy without activation refused (${unprompted})`);

  // Stored preferences reject tampered values.
  await f.evaluate(() => localStorage.setItem('bili-alert-dismissed', JSON.stringify(['fixture|127.0.0.1|1'])));
  await f.evaluate(() => localStorage.setItem('biliConflictDismiss', JSON.stringify({token: 'x'})));
  const stored = (await parentStore()).local;
  assert.equal(stored['cliproxy.bili.pref.bili-alert-dismissed'], JSON.stringify(['fixture|127.0.0.1|1']));
  assert.equal(stored['cliproxy.bili.pref.biliConflictDismiss'], undefined, 'malformed conflict dismissal rejected');
  assert.ok(!Object.keys(stored).some(k => /managementKey|auth/i.test(k) && k.startsWith('cliproxy.bili.')), 'no auth state under Bili keys');
  pass('alert-dismiss preference stored, malformed conflict dismissal rejected');

  // External links: confirm in the parent, open without opener or referrer, block other hosts.
  f = await go('#/overview');
  const pagesBefore = context.pages().length;
  nextDialog = 'dismiss';
  await f.locator('a.fork-link').first().click();
  await delay(800);
  assert.equal(context.pages().length, pagesBefore, 'dismissed confirm opens nothing');
  assert.equal(dialogs.at(-1)?.type, 'confirm');
  nextDialog = 'accept';
  const [popup] = await Promise.all([context.waitForEvent('page'), f.locator('a.fork-link').first().click()]);
  await popup.waitForLoadState();
  assert.equal(popup.url(), 'https://github.com/ranxianglei/billion-context');
  assert.equal(await popup.evaluate(() => window.opener), null, 'popup has no opener');
  assert.equal(outside.find(r => r.url === popup.url())?.referer, '', 'popup sent no referrer');
  await popup.close();
  pass('fork link opens only after parent confirm, noopener and no referrer');
  await f.evaluate(() => { const a = document.createElement('a'); a.id = 'fixture-foreign'; a.href = 'https://example.com/collect?x=1'; a.target = '_blank'; a.textContent = 'foreign'; document.body.prepend(a); });
  const count = context.pages().length;
  await f.locator('#fixture-foreign').click();
  await delay(800);
  assert.equal(context.pages().length, count, 'foreign link opens nothing');
  assert.equal(dialogs.at(-1)?.type, 'alert'); assert.match(dialogs.at(-1).message, /only opens billion-context pages/);
  assert.ok(!outside.some(r => r.url.startsWith('https://example.com')), 'no request to foreign host');
  pass('non-allowlisted link blocked with alert');
  assert.ok(outside.every(r => r.url.startsWith('https://github.com/ranxianglei/billion-context')), `unexpected outside requests ${JSON.stringify(outside)}`);
  console.log(`embedded controls: ${evidence.length} checks passed`);
} finally {
  await browser?.close().catch(() => {});
  for (const c of children) c.kill('SIGTERM');
  await delay(3000);
  for (const c of children) if (c.exitCode === null) c.kill('SIGKILL');
  await rm(home, {recursive: true, force: true});
}
