import assert from 'node:assert/strict';
import {appendFile, mkdir, readFile, realpath} from 'node:fs/promises';
import {dirname,join} from 'node:path';

export async function verifyLogDownloads({sidecar,frame,page,home}) {
  const meta=await fetch(sidecar+'/__bili/logs?lines=1'); assert.equal(meta.status,200);
  const {path}=await meta.json();assert.ok(path.startsWith(home+'/'));
  await mkdir(dirname(path),{recursive:true});assert.ok((await realpath(dirname(path))).startsWith(home+'/'));
  const line='export fixture line '+'.'.repeat(1000)+'\n';
  const payload='BILI_LARGE_LOG_START\n'+line.repeat(8500)+'BILI_LARGE_LOG_END';
  await appendFile(path,'\n'+payload+'\n');
  await frame.locator('[data-nav="logs"]').click();await frame.locator('#log-search').fill('NO_MATCH_1147E91B');
  for(const [id,all] of [['#log-dl',false],['#log-dl-all',true]]){
    const promise=page.waitForEvent('download',{timeout:25000});const [f]=await Promise.all([promise,frame.locator(id).click()]);
    assert.equal(f.suggestedFilename(),all?'billion-context-full-log.txt':'billion-context-log.txt');const out=join(home,all?'all.txt':'empty.txt');await f.saveAs(out);const b=await readFile(out);
    if (all) {assert.ok(b.length>8*1024*1024);assert.ok(b.includes(Buffer.from(payload)),'full UTF-8 fixture log');}
    else assert.equal(b.length,0,'empty search gives an empty file');
  }
  console.log('PASS: empty filtered and complete >8 MiB log downloaded via real panel buttons.');
}
