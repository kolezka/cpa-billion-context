// Optional end-to-end arm of managed-release.test.mjs. All state and mTLS identities belong to its disposable fixture.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {createHash} from 'node:crypto';
import {mkdir, copyFile, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {setTimeout as wait} from 'node:timers/promises';

export async function verifyManagedBrowser({home, identities, hostPort, httpPort, mcPort, state, oldVersion, nextVersion}) {
  const root=`http://127.0.0.1:${hostPort}`, sidecar=`http://127.0.0.1:${httpPort}`;
  const {chromium}=await import(process.env.PLAYWRIGHT_MODULE || 'playwright-core');
  const auth=join(home,'auth'), config=join(home,'config.json'), staticDir=join(home,'static');
  await mkdir(auth); await mkdir(staticDir); await copyFile(process.env.MC_TEST_HTML,join(staticDir,'management.html'));
  await writeFile(join(auth,'fixture.json'),JSON.stringify({type:'bili-executor',email:'fixture@example.invalid'}));
  await writeFile(config,JSON.stringify({'config-version':8,server:{host:'127.0.0.1',port:hostPort,discovery:{enabled:false}},management:{'disable-auto-update-panel':true},oauth:{'auth-dir':auth},access:{'api-keys':['fixture-client']},plugins:{enabled:true,dir:process.env.MC_TEST_PLUGIN_DIR,configs:{'bili-executor':{enabled:true}}}}));
  const scope=createHash('sha256').update('cli-proxy-api:caller-scope:v1'+String.fromCharCode(0)+'fixture-client').digest('hex');
  const child=spawn(process.env.MC_TEST_HOST,['-local-model','-config',config],{cwd:home,stdio:'ignore',env:{PATH:'/usr/bin:/bin',HOME:home,MANAGEMENT_PASSWORD:'fixture-admin',BILI_CALLER_SCOPE:scope,BILI_SIDECAR_URL:sidecar,BILI_MC_PORT:String(mcPort),BILI_MC_CA_FILE:join(identities,'ca.crt'),BILI_MC_CLIENT_CERT_FILE:join(identities,'client.crt'),BILI_MC_CLIENT_KEY_FILE:join(identities,'client.key')}});
  const closed=once(child,'close'); let browser;
  try {
    const end=Date.now()+25000;while(!await fetch(root+'/management.html').then(r=>r.ok).catch(()=>false)){assert.ok(Date.now()<end,'isolated host startup');await wait(150);}
    browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_BIN});
    const page=await browser.newPage({locale:'en-US'});await page.route('**/*',r=>new URL(r.request().url()).hostname==='127.0.0.1'?r.continue():r.abort());page.setDefaultTimeout(12000);
    await page.goto(root+'/management.html');await page.locator('input[name="cpa-management-key"]').fill('fixture-admin');await page.locator('button[type="submit"]').click();await page.getByRole('link',{name:'Bili',exact:true}).click();
    const frame=page.frameLocator('iframe[title="Bili"]');await frame.getByText(`127.0.0.1:${httpPort}`,{exact:true}).first().waitFor();await frame.locator('[data-nav="updates"]').click();
    const running=frame.locator('#up-running'), result=frame.locator('#up-result');await running.filter({hasText:oldVersion}).waitFor();
    const action=async(target,click)=>{const endpoint='/v0/management/plugins/bili-executor/panel';const [reply]=await Promise.all([page.waitForResponse(r=>new URL(r.url()).pathname===endpoint&&r.request().method()==='POST'&&r.request().postDataJSON()?.target==='/__bili/update/'+target),click()]);assert.equal(reply.status(),200, 'protected '+target+' status');return reply.json();};
    const traces=[];page.on('response',async res=>{try{const u=new URL(res.url());if(u.pathname.endsWith('/bili-executor/panel') && u.searchParams.get('target')==='/__bili/update/state'){const x=await res.json().catch(()=>({}));traces.push([res.status(),x.managed?.running,x.managed?.lastOutcome?.status]);}}catch{}});page.on('pageerror', e=>traces.push(['pageerror',e.message]));
    let before=await state(httpPort);
    const check=await action('check',()=>frame.locator('#up-check').click());assert.deepEqual([check.source,check.candidate,check.status],['managed',nextVersion,'update-available']);console.log('Browser: Check selected the approved test release.');
    async function verifyInstall(reply,version){assert.equal(reply.status,'restarting');assert.equal(reply.activated,false);try { await result.filter({hasText:'Activated v'+version+':'}).waitFor({timeout:245000}); } catch(err) { const st=await state(httpPort).catch(e=>({error:e.message}));throw Error(JSON.stringify({reply,stateError:st.error,actual:st.managed?.running,outcome:st.managed?.lastOutcome,notice:await result.textContent({timeout:1000}).catch(()=>null),traces:traces.slice(-12)}),{cause:err}); }await running.filter({hasText:version}).waitFor();const current=await state(httpPort);assert.equal(current.managed.lastOutcome.requestId,reply.requestId);assert.equal(current.managed.lastOutcome.status,'activated');assert.equal(current.managed.running,version);assert.notEqual(current.managed.pid,before.managed.pid);assert.equal(current.managed.supervisorPid,before.managed.supervisorPid);before=current;console.log('Browser: activation, outcome and new PID agree for '+version);}
    await verifyInstall(await action('install',()=>frame.locator('#up-upgrade-now').click()),nextVersion);
    const older=frame.locator('#up-select'),install=frame.locator('#up-install'),dialog=frame.locator('dialog[open]');await older.selectOption(oldVersion);await install.click();await dialog.waitFor({timeout:4000});await dialog.getByRole('button').first().click();assert.equal((await state(httpPort)).managed.pid,before.managed.pid);
    await install.click();await dialog.waitFor();await verifyInstall(await action('install',()=>dialog.getByRole('button').last().click()),oldVersion);
  } finally {await browser?.close();if(child.exitCode===null&&child.signalCode===null)child.kill('SIGTERM');const timer=setTimeout(()=>child.kill('SIGKILL'),3000);try{await closed;}finally{clearTimeout(timer);}}
}
