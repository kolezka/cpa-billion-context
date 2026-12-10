// Manual integration test. All services use fresh state, loopback and fixture credentials.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {access, copyFile, mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {createHash} from 'node:crypto';
import {managementTLSFixture} from './management-tls-fixture.mjs';
import {verifyReportDownloads} from './report-download.mjs';
import {verifyLogDownloads} from './log-download.mjs';
import {addStoredEvidence} from './conditional-session.mjs';
import {setTimeout as delay} from 'node:timers/promises';

assert.equal(process.argv.length, 6, 'pass HOST_BIN PLUGIN_DIR MANAGEMENT_HTML BILI_PACKAGE');
const [host, plugins, html, bili] = process.argv.slice(2).map(p => resolve(p));
const entry = join(bili, 'dist/index.js');
await Promise.all([host, plugins, html, entry].map(p => access(p)));
const {chromium} = await import(process.env.PLAYWRIGHT_MODULE || 'playwright-core');
const home = await mkdtemp(join(tmpdir(), 'bili-panel-e2e-'));
const env = {PATH: process.env.PATH, HOME: home, XDG_CONFIG_HOME: join(home, 'config'), XDG_STATE_HOME: join(home, 'state'), XDG_CACHE_HOME: join(home, 'cache'), XDG_DATA_HOME: join(home, 'data')};
const children = [];
let browser, identities, fixtureProvider;
let fixtureProviderCalls = 0, reachabilityChecks = 0;
const trustedActions = process.env.TEST_BILI_MC_ACTIONS === '1';
function launch(bin, args, extra = {}) {
  const child = spawn(bin, args, {cwd: home, env: {...env, ...extra}, stdio: 'ignore'});
  const p={child,closed:once(child,'close')};children.push(p);return p;
}
async function port() {
  const server = createServer(); server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const p = server.address().port; await new Promise(done => server.close(done)); return p;
}
async function ready(url) {
  const end = Date.now() + 25000;
  while (!(await fetch(url).then(r => r.ok).catch(() => false))) {
    assert.ok(Date.now() < end, `startup timeout: ${url}`); await delay(100);
  }
}
try {
  const sidecarPort = await port(), sidecar = `http://127.0.0.1:${sidecarPort}`;
  const configFile = join(home,'bili-config.json');
  let seedConfig = {};
  if (trustedActions) {
    identities = await managementTLSFixture(home, await port());
    fixtureProvider = createServer(async (req,res) => {
      if(req.method === 'HEAD' && req.url === '/') { reachabilityChecks++; await delay(13000); res.writeHead(204).end(); return; }
      fixtureProviderCalls++; res.writeHead(503).end();
    });
    fixtureProvider.listen(0,'127.0.0.1'); await once(fixtureProvider,'listening');
    seedConfig = {
      security:{adminRelay:true},
      providers: {fixture: {baseUrl:`http://127.0.0.1:${fixtureProvider.address().port}`,api:'openai',credentialRef:'fixture',models:{demo:{}}}},
      compress: {externalSummary: {enabled:true,targets:['fixture/demo']}},
    };
  }
  seedConfig.billing={prices:{fixture:{input:0.5}}};
  if (trustedActions) {
    const noticeDir=join(home,'announcements');await mkdir(noticeDir);
    await writeFile(join(noticeDir,'fixture.json'),JSON.stringify({id:'mc-fixture-notice',kind:'new-feature',title:'MC synthetic announcement',desc:'Only for this test.',dismiss:'persistent'}));
    const packDir=join(env.XDG_CONFIG_HOME,'billion-context','packs');
    await mkdir(packDir,{recursive:true});
    await writeFile(join(packDir,'fixture.pack.json'),JSON.stringify({promptSections:{philosophy:'fixture'}}));
  }
  await writeFile(configFile,JSON.stringify(seedConfig));
  const evidence=process.env.TEST_BILI_CONDITIONAL_CONTROLS;
  if(evidence)assert.ok(['all','session'].includes(evidence)&&trustedActions);
  const startSidecar=()=>launch(process.execPath, [entry, 'start', '--port', String(sidecarPort), '--no-auto-update'], {BILI_CONFIG_FILE:configFile, BILI_RELEASE_NOTES_CHECK:'0', BILI_ADVISORY_CHECK:'0', BILI_SQLITE_AUTO_DOWNLOAD:'0', ...identities?.sidecar,...(evidence?{BILI_STORAGE_UNIFIED:'legacy',BILI_STORAGE_JSON_WRITER:'1'}:{}),...(trustedActions ? {ACP_UPSTREAM:`http://127.0.0.1:${fixtureProvider.address().port}`} : {})});
  let sidecarProc=startSidecar();
  const restartWithEvidence=async id=>{sidecarProc.child.kill('SIGTERM');const [code]=await sidecarProc.closed;assert.equal(code,0);await addStoredEvidence(home,id);sidecarProc=startSidecar();await ready(sidecar+'/__bili/health');};
  await ready(sidecar + '/__bili/health');
  async function inputPrice() {
    const r = await fetch(sidecar + '/__bili/pricing'); assert.equal(r.status, 200);
    return (await r.json()).models.find(m => m.model === 'fixture')?.override?.input;
  }
  assert.equal(await inputPrice(), 0.5);
  const pack = '/__bili/packs/user/fixture.pack';
  if (trustedActions) {
    const seeded=await fetch(sidecar+pack);assert.equal(seeded.status,200);assert.equal((await seeded.json()).name,'fixture.pack');
  }
  const auth = join(home, 'auth'), config = join(home, 'host.json'), hostPort = await port(), base = `http://127.0.0.1:${hostPort}`;
  await mkdir(auth); await mkdir(join(home, 'static'));
  await writeFile(join(auth, 'bili.json'), JSON.stringify({type: 'bili-executor', email: 'fixture@example.invalid'}));
  await copyFile(html, join(home, 'static/management.html'));
  await writeFile(config, JSON.stringify({'config-version': 8, server: {host: '127.0.0.1', port: hostPort, discovery: {enabled: false}}, management: {'disable-control-panel': false, 'disable-auto-update-panel': true}, oauth: {'auth-dir': auth}, access: {'api-keys': ['fixture-client']}, plugins: {enabled: true, dir: plugins, configs: {'bili-executor': {enabled: true}}}}));
  const scope = createHash('sha256').update('cli-proxy-api:caller-scope:v1\x00fixture-client').digest('hex');
  launch(host, ['-local-model', '-config', config], {...identities?.plugin, MANAGEMENT_PASSWORD: 'fixture-admin', BILI_SIDECAR_URL: sidecar, BILI_CALLER_SCOPE: scope});
  await ready(base + '/management.html');
  const endpoint = '/v0/management/plugins/bili-executor/panel';
  const action = {method: 'PUT', target: '/__bili/config', body: JSON.stringify({billing: {prices: {fixture: {input: 0.75}}}})};
  const unauthenticated = await fetch(base + endpoint, {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(action)});
  assert.equal(unauthenticated.status, 401); assert.equal(await inputPrice(), 0.5);
  const publicWrite = await fetch(base + '/v0/resource/plugins/bili-executor/ui', {method: 'POST', body: JSON.stringify(action)});
  assert.ok([404, 405].includes(publicWrite.status)); assert.equal(await inputPrice(), 0.5);
  browser = await chromium.launch({headless: true, executablePath: process.env.CHROME_BIN || undefined});
  const page = await browser.newPage({locale: 'zh-CN'}), errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.goto(base + '/management.html');
  await page.locator('button[aria-haspopup="listbox"]').click();
  await page.getByRole('option', {name: 'English', exact: true}).click();
  await page.locator('input[name="cpa-management-key"]').fill('fixture-admin');
  const remember = page.getByRole('checkbox'); if (await remember.count()) await remember.uncheck();
  await page.locator('button[type="submit"]').click();
  await page.getByRole('link', {name: 'Bili', exact: true}).click();
  const frame = page.frameLocator('iframe[title="Bili"]');
  // The nav markup exists before the dashboard has initialized. Wait for live overview data.
  await frame.getByText(`127.0.0.1:${sidecarPort}`, {exact: true}).first().waitFor({state: 'visible'});
  const overview = frame.locator('[data-nav="overview"]');
  // A fresh embedding can inherit the parent's English locale. Establish the Chinese starting state by a real click.
  const initial=await frame.locator('html').getAttribute('lang');assert.ok(['en','zh-CN'].includes(initial));
  if(initial==='en'){await frame.locator('#language-toggle').click();await frame.locator('html[lang="zh-CN"]').waitFor();}
  assert.equal(await frame.locator('html').getAttribute('lang'), 'zh-CN');
  await frame.locator('#language-toggle').click();
  await frame.locator('html[lang="en"]').waitFor();
  assert.equal((await overview.innerText()).trim(), 'Overview');
  await page.reload();
  // Remember is intentionally off: the locale must survive even when login does not.
  await page.locator('input[name="cpa-management-key"]').fill('fixture-admin');
  await page.locator('button[type="submit"]').click();
  await page.getByRole('link', {name: 'Bili', exact: true}).click();
  await frame.getByText(`127.0.0.1:${sidecarPort}`, {exact: true}).first().waitFor();
  assert.equal(await frame.locator('html').getAttribute('lang'), 'en');
  assert.equal((await overview.innerText()).trim(), 'Overview');
  console.log('PASS: mouse switch changed Chinese to English and English survived reload and fresh sign-in.');
  if(trustedActions){
    const notices=async()=>{const r=await fetch(sidecar+'/__bili/notices');assert.equal(r.status,200);return (await r.json()).notices.map(n=>n.id);};
    const id='mc-fixture-notice';assert.ok((await notices()).includes(id),'seeded announcement is visible to native Bili');
    const box=frame.locator('.banner[data-id="mc-fixture-notice"]');
    const [dismiss]=await Promise.all([page.waitForResponse(r=>new URL(r.url()).pathname===endpoint&&r.request().method()==='POST'&&r.request().postDataJSON()?.target==='/__bili/notices/dismiss'),box.locator('button.notice-dismiss').click()]);
    assert.equal(dismiss.status(),200);assert.equal((await dismiss.json()).ok,true);assert.ok(!(await notices()).includes(id));await box.waitFor({state:'hidden'});console.log('PASS: dismiss button removed the seeded announcement from both the dashboard and native readback.');
  }
  await page.evaluate(() => localStorage.setItem('bili-fixture-canary', 'parent-only'));
  assert.deepEqual(await frame.locator('html').evaluate(() => [self.origin, localStorage.getItem('bili-fixture-canary')]), ['null', null]);
  await frame.locator('[data-nav="config"]').click();
  const field = frame.locator('.price-row[data-model="fixture"] input[data-f="input"]');
  await field.waitFor({state: 'visible', timeout: 10000});
  assert.deepEqual(await field.evaluate(() => [location.href, self.origin]), ['about:srcdoc#/config', 'null']);
  assert.equal(await field.inputValue(), '0.5'); await field.fill('0.75');
  const [reply] = await Promise.all([page.waitForResponse(r => new URL(r.url()).pathname === endpoint && r.request().method() === 'POST', {timeout: 10000}), frame.locator('#save-pricing').click()]);
  assert.equal(reply.status(), 200); assert.deepEqual(reply.request().postDataJSON(), action);
  assert.equal(await inputPrice(), 0.75); assert.deepEqual(errors, []);
  if (trustedActions) {
    const sentAction = (method,target) => page.waitForResponse(r => {
      if (new URL(r.url()).pathname!==endpoint || r.request().method()!=='POST') return false;
      const action=r.request().postDataJSON(); return action?.method===method && action.target===target;
    });
    const timestamps=frame.locator('#quick-message-ts'); await timestamps.waitFor();
    assert.equal(await timestamps.isChecked(),true); await timestamps.uncheck();
    const [saved]=await Promise.all([sentAction('PUT','/__bili/config'),frame.locator('#save-quick').click()]);
    assert.equal(saved.status(),200,'authenticated full-file quick save');
    assert.equal(JSON.parse(await readFile(configFile,'utf8')).compress.messageTimestamps,false);
    assert.equal(await inputPrice(),0.75);
    await frame.locator('input[name="proxy-mode"][value="direct"]').check();
    const [proxy]=await Promise.all([sentAction('PUT','/__bili/config'),frame.locator('#save-upstream').click()]);
    assert.equal(proxy.status(),200);assert.equal((await (await fetch(sidecar+'/__bili/config')).json()).upstreamProxyMode,'direct');
    const upstreamURL=`http://127.0.0.1:${fixtureProvider.address().port}`;
    const beforeProbe=await fetch(sidecar+'/__bili/upstream');assert.equal(beforeProbe.status,200);const configured=await beforeProbe.json();assert.equal(configured.target,upstreamURL);assert.equal(configured.proxy,null);
    const [probe]=await Promise.all([sentAction('POST','/__bili/upstream/test'),frame.locator('#test-upstream').click()]);
    assert.equal(probe.status(),200,'13-second loopback HEAD through the complete Management Center path');const observed=await probe.json();assert.deepEqual([observed.ok,observed.target,observed.status,reachabilityChecks],[true,upstreamURL,204,1]);await frame.locator('#up-state.ok').filter({hasText:'204'}).waitFor();console.log('PASS: signed-in slow upstream check showed the actual 204 returned by the fixture.');
    const credential='/__bili/external-summary/credential';
    const readCredentialState=async () => {
      const cfg=await fetch(sidecar+'/__bili/config'); assert.equal(cfg.status,200);
      return (await cfg.json()).externalSummaryCredentialStatus['secret:fixture'];
    };
    assert.equal(await readCredentialState(),'missing');
    await frame.locator('#summary-key-fixture').fill('fixture-value-never-use');
    const [stored]=await Promise.all([sentAction('PUT',credential),frame.getByRole('button',{name:'Save Key',exact:true}).click()]);
    assert.equal(stored.status(),200);assert.equal((await stored.json()).configured,true);assert.equal(await readCredentialState(),'configured');
    assert.ok(!(await stored.text()).includes('fixture-value-never-use'));
    const keyDelete=frame.getByRole('button',{name:'Delete Key',exact:true}), confirm=frame.locator('dialog[open]');
    await keyDelete.click();await confirm.getByRole('button',{name:'Cancel',exact:true}).click();assert.equal(await readCredentialState(),'configured');
    await keyDelete.click(); const [forgotten]=await Promise.all([sentAction('PUT',credential),confirm.getByRole('button',{name:'Confirm',exact:true}).click()]);
    assert.equal(forgotten.status(),200);assert.equal((await forgotten.json()).configured,false);assert.equal(await readCredentialState(),'missing');
    const select=frame.locator('label[for="quick-pack"] + select');
    const createdPack='/__bili/packs/user/mc.fixture';
    for(const [phase,philosophy] of [['new','Preserve the synthetic heading.'],['edit','Preserve two synthetic headings.']]){
      if(phase==='new') {await frame.getByRole('button',{name:'New',exact:true}).click();await frame.getByPlaceholder('pack name (for new packs)').fill('mc.fixture');}
      else {await select.selectOption('mc.fixture');await frame.getByRole('button',{name:'Edit selected',exact:true}).click();}
      await frame.locator('textarea[rows="5"]:visible').fill(philosophy);
      const [write]=await Promise.all([sentAction('PUT',createdPack),frame.getByRole('button',{name:'Save this pack',exact:true}).click()]);
      assert.equal(write.status(),200);const again=await fetch(sidecar+createdPack);assert.equal(again.status,200);const persisted=JSON.parse((await again.json()).json);assert.equal(persisted.promptSections.philosophy,philosophy);
    }
    console.log('PASS: user pack created and edited through the dashboard; independently read back both versions.');
    await select.selectOption('fixture.pack'); const del=frame.getByRole('button',{name:/delete selected/i});
    await del.click(); const dialog=frame.locator('dialog[open]'); await dialog.getByRole('button',{name:'Cancel',exact:true}).click();
    assert.equal((await fetch(sidecar+pack)).status,200,'cancel must keep pack');
    await del.click(); const [deleted]=await Promise.all([sentAction('DELETE',pack),dialog.getByRole('button',{name:'Confirm',exact:true}).click()]);
    assert.equal(deleted.status(),200);assert.equal((await fetch(sidecar+pack)).status,404);
    assert.equal(fixtureProviderCalls,0);assert.deepEqual(errors,[]);console.log('PASS: quick save, proxy mode, credential save/removal, pack Cancel/Confirm: state verified; no provider calls.');
  }
  if(process.env.TEST_BILI_LOG_DOWNLOADS==='1') await verifyLogDownloads({sidecar,frame,page,home});
  if(process.env.TEST_BILI_REPORT_DOWNLOADS==='1') await verifyReportDownloads({sidecar,frame,page,home,endpoint,evidence,restartWithEvidence});
  if(trustedActions){
    // Out-of-band host opt-in must take effect on the next request in this same signed-in session.
    const probeAction={...action,body:JSON.stringify({billing:{prices:{fixture:{input:0.875}}}})};
    const send = () => page.request.post(base + endpoint, {headers:{Authorization:'Bearer fixture-admin'}, data:probeAction});
    const before = await readFile(configFile,'utf8');
    const current=JSON.parse(before);
    const initialPrice=await inputPrice(); assert.equal(initialPrice,0.75);
    try {
      for (const security of [undefined, {adminRelay:false}, {adminRelay:'true'}]) {
        await writeFile(configFile, JSON.stringify({...current,security}));
        const denied = await send(); assert.equal(denied.status(),403,'relay must require boolean true in the sidecar file');
        assert.equal(await inputPrice(),initialPrice);
      }
      await writeFile(configFile,JSON.stringify({...current,security:{adminRelay:true}}));
      const accepted=await send();assert.equal(accepted.status(),200);assert.equal(await inputPrice(),0.875);
      const enabledConfig=JSON.parse(await readFile(configFile,'utf8'));
      await writeFile(configFile, JSON.stringify({...enabledConfig,security:{adminRelay:false}}));
      const revoked=await send();assert.equal(revoked.status(),403);assert.equal(await inputPrice(),0.875);
    } finally { await writeFile(configFile,before); }
    console.log('PASS: missing, false and string true refused; boolean true persisted a write; revocation took effect without a restart.');
  }
  console.log('PASS: authenticated price change; unauthenticated and public writes refused.');
} finally {
  await browser?.close();
  for (const {child, closed} of children.reverse()) {
    child.kill('SIGTERM'); const timer = setTimeout(() => child.kill('SIGKILL'), 3000);
    try { await closed; } finally { clearTimeout(timer); }
  }
  if (fixtureProvider?.listening) await new Promise(done=>fixtureProvider.close(done));
  if (identities) await rm(identities.certDir,{recursive:true,force:true});
}
