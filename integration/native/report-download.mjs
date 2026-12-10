import assert from 'node:assert/strict';
import {once} from 'node:events';
import {readFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {join} from 'node:path';

// Use two real Bili turns with a local fixture provider. No existing session is read or exported.
export async function verifyReportDownloads({sidecar,frame,page,home,endpoint,evidence,restartWithEvidence}) {
  const requested='mc-report-fixture'; let calls=0;
  const server=createServer(async (req,res)=>{
    if(req.method!=='POST'||req.url!=='/v1/messages') {res.writeHead(404).end(); return;}
    let body='';for await(const chunk of req) body+=chunk;
    if(JSON.parse(body).model!=='fixture') {res.writeHead(400).end();return;}
    calls++;
    const message={id:`msg_fixture_${calls}`,type:'message',role:'assistant',model:'fixture',content:[],stop_reason:null,stop_sequence:null,usage:{input_tokens:170,cache_read_input_tokens:12,cache_creation_input_tokens:8,output_tokens:0}};
    const events=[{type:'message_start',message},{type:'content_block_start',index:0,content_block:{type:'text',text:''}},{type:'content_block_delta',index:0,delta:{type:'text_delta',text:'REPORT_FIXTURE_OK'}},{type:'content_block_stop',index:0},{type:'message_delta',delta:{stop_reason:'end_turn',stop_sequence:null},usage:{output_tokens:4}},{type:'message_stop'}];
    res.writeHead(200,{'Content-Type':'text/event-stream'}).end(events.map(e=>`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(''));

  });
  server.listen(0,'127.0.0.1'); await once(server,'listening');
  let session;
  try {
    for (let turn=0;turn<(evidence?3:2);turn++){
    if(turn===2)await restartWithEvidence(session);
    const r=await fetch(`${sidecar}/bili/http://127.0.0.1:${server.address().port}/v1/messages`,{method:'POST',headers:{'Content-Type':'application/json','anthropic-version':'2023-06-01','x-acp-session':requested},body:JSON.stringify({model:'fixture',stream:true,max_tokens:512,messages:[{role:'user',content:'Test input for the Management Center report.'},...(turn?[{role:'assistant',content:'REPORT_FIXTURE_OK'},{role:'user',content:'Show this follow-up in the same fixture session.'}]:[])]})});
    assert.equal(r.status,200,'seed turn HTTP');const wire=await r.text();assert.match(wire,/REPORT_FIXTURE_OK/);assert.match(wire,/event: message_stop/);assert.equal(calls,turn+1);session=r.headers.get('x-bili-session');assert.ok(session?.includes(requested),'isolated Bili session identity');
    }
  } finally {await new Promise(done=>server.close(done));}
  const expected=`billion-context-report-${session.replace(/[^A-Za-z0-9._-]/g,'_')}`;
  const control=await fetch(`${sidecar}/__bili/session-report?format=md&lang=en&session=${encodeURIComponent(session)}`);
  assert.equal(control.status,200,'seeded sidecar can generate this report');assert.ok((await control.json()).md.includes(`- session id: ${session}`));
  const index=await fetch(`${sidecar}/__bili/sessions?q=${encodeURIComponent(session)}`);assert.equal(index.status,200);const rows=await index.json();assert.ok(rows.sessions.some(s=>s.id===session),'session list must include the fixture');
  await frame.locator('[data-nav="sessions"]').click();
  const responseTo = target => page.waitForResponse(r=>{const u=new URL(r.url());return u.pathname===endpoint && u.searchParams.get('target')===target;});
  const [detailRead]=await Promise.all([responseTo(`/__bili/sessions/${encodeURIComponent(session)}/detail`),frame.locator(`tr[title="${session}"]:visible`).click()]);
  assert.equal(detailRead.status(),200);const detail=await detailRead.json();assert.equal(detail.id,session);

  for(const [button,ext,format] of [['#sessrpt-md','md','md'],['#sessrpt-png','png','svg']]){
    const downloaded=page.waitForEvent('download',{timeout:10000}).catch(()=>null);
    const [reply]=await Promise.all([page.waitForResponse(r=>{
      const u=new URL(r.url());return u.pathname===endpoint&&u.searchParams.get('target')?.startsWith(`/__bili/session-report?format=${format}&`);
    }), frame.locator(button).click()]);
    assert.equal(reply.status(),200,'authenticated report read');
    const data=await reply.json();
    if(ext==='md')assert.ok(data.md.includes(`- session id: ${session}`));else assert.match(data.svg,/<svg\b/);
    const download=await downloaded;assert.ok(download,`${ext.toUpperCase()} file was not downloaded after successful report read`);
    assert.equal(download.suggestedFilename(),`${expected}.${ext}`);
    const path=join(home,`verified-report.${ext}`);await download.saveAs(path);const bytes=await readFile(path);
    if(ext==='md'){assert.equal(bytes.toString('utf8'),data.md);assert.match(data.md,/^# billion-context session report\n/);}
    else {assert.equal(bytes.subarray(0,8).toString('hex'),'89504e470d0a1a0a');const dimensions=await page.evaluate(async encoded=>{const data=Uint8Array.from(atob(encoded),c=>c.charCodeAt(0));const image=await createImageBitmap(new Blob([data],{type:'image/png'}));const result=[image.width,image.height];image.close();return result;},bytes.toString('base64'));assert.deepEqual(dimensions,[bytes.readUInt32BE(16),bytes.readUInt32BE(20)]);assert.ok(dimensions.every(n=>n>0));}
    console.log(`PASS: signed-in ${ext.toUpperCase()} button downloaded ${download.suggestedFilename()}, verified file content.`);
  }
  const savedText=async (kind,trigger,expectedText) => {
    const [download]=await Promise.all([page.waitForEvent('download',{timeout:10000}),trigger()]);
    assert.equal(download.suggestedFilename(),`billion-context-${kind}-${session.replace(/[^A-Za-z0-9._-]/g,'_')}.md`);
    const file=join(home,`verified-${kind}.md`);await download.saveAs(file);const expected=await expectedText;
    assert.ok(typeof expected==='string' && expected.trim().length>0);assert.equal(await readFile(file,'utf8'),expected);
    console.log(`PASS: ${kind} download equals the authenticated session response.`);
  };
  await frame.locator('button.det-tab[data-pane="overview"]').click();
  const cache=responseTo(`/__bili/cache-report?session=${encodeURIComponent(session)}`).then(async r=>{assert.equal(r.status(),200);const report=(await r.json()).reports.find(x=>x.id===session);return report?.report;});
  await savedText('cacherpt',()=>frame.locator('#cacherpt-dl').click(),cache);

  if(evidence){
    assert.ok(detail.conflicts?.some(e=>e.detail==='Synthetic conflict for the panel fixture'),'the real native sidecar restored the seeded conflict');const block=detail.blockDetails?.find(b=>b.summary==='Distinct synthetic compression block');assert.equal(block?.blockId,'b1');
    await frame.locator('button.det-tab[data-pane="blocks"]').click();await frame.locator('button.tree-mode[data-mode="list"]').click();await frame.locator('button.tree-mode[data-mode="tree"]').click();
    const [download]= await Promise.all([page.waitForEvent('download'),frame.locator('#blocks-dl').click()]);assert.equal(download.suggestedFilename(),`billion-context-blocks-${session}.md`);const dest=join(home,'verified-blocks.md');await download.saveAs(dest);const text=await readFile(dest,'utf8');assert.ok(text.includes('# billion-context compression blocks') && text.includes('- session id: '+session) && text.includes('## Block '+block.blockId) && text.includes(block.summary));console.log('PASS: stored compression block appeared in the tree/list and the downloaded Markdown.');
    const global=evidence==='all';if(global)await frame.locator('[data-nav="overview"]').click();else await frame.locator('button.det-tab[data-pane="overview"]').click();
    const path=global?'/__bili/conflicts/clear':'/__bili/conflicts/clear?session='+encodeURIComponent(session);const [cleared]=await Promise.all([page.waitForResponse(r=>new URL(r.url()).pathname===endpoint&&r.request().method()==='POST'&&r.request().postDataJSON()?.target===path),frame.locator(global?'#conflicts-clear-btn':'#session-conflicts-clear').click()]);assert.equal(cleared.status(),200);const result=await cleared.json();assert.ok(result.ok || result.events>0,JSON.stringify(result));const after=await fetch(sidecar+'/__bili/sessions/'+encodeURIComponent(session)+'/detail');assert.equal(after.status,200);assert.equal((await after.json()).conflicts?.length??0,0);console.log('PASS: '+evidence+' clear action removed the seeded conflict, independently read back.');
    if(global){await frame.locator('[data-nav="sessions"]').click();await frame.locator(`tr[title="${session}"]:visible`).click();}
  }
  await frame.locator('button.det-tab[data-pane="handoff"]').click();
  await savedText('handoff',()=>frame.locator('#handoff-dl').click(),detail.handoffMd);

}
