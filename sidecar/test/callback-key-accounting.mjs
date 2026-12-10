import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {createServer} from 'node:http';
import {mkdir,mkdtemp,rm,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createHash} from 'node:crypto';
import {setTimeout as wait} from 'node:timers/promises';
const root=await mkdtemp(join(tmpdir(),'bili-accounting-fixture-'));
const pkg=process.argv[2];assert.ok(pkg);
let calls=0;const allowed=new Set();
const provider=createServer(async(req,res)=>{if(req.url!='/v1/messages'||!allowed.has(req.headers.authorization))return res.writeHead(403).end();let raw='';for await(const c of req)raw+=c;const b=JSON.parse(raw);assert.equal(b.model,'fixture');calls++;
 const message={id:'msg_fixture_'+calls,type:'message',role:'assistant',model:'fixture',content:[],stop_reason:null,stop_sequence:null,usage:{input_tokens:170,cache_read_input_tokens:12,cache_creation_input_tokens:8,output_tokens:0}};
 const es=[{type:'message_start',message},{type:'content_block_start',index:0,content_block:{type:'text',text:''}},{type:'content_block_delta',index:0,delta:{type:'text_delta',text:'FIXTURE_OK'}},{type:'content_block_stop',index:0},{type:'message_delta',delta:{stop_reason:'end_turn',stop_sequence:null},usage:{output_tokens:4}},{type:'message_stop'}];res.writeHead(200,{'Content-Type':'text/event-stream'}).end(es.map(e=>`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(''))});
provider.listen(0,'127.0.0.1');await once(provider,'listening');const up=`http://127.0.0.1:${provider.address().port}`;
const tmp=createServer();tmp.listen(0,'127.0.0.1');await once(tmp,'listening');const port=tmp.address().port;await new Promise(r=>tmp.close(r));const origin=`http://127.0.0.1:${port}`;
function walk(v,path,out){if(!v||typeof v!=='object')return;for(const [k,x] of Object.entries(v)){const name=path+'.'+k;if(k==='keySwitches'&&(typeof x==='number'||typeof x?.count==='number'))out.push({name,count:typeof x==='number'?x:x.count});else if(!Array.isArray(x))walk(x,name,out);}}
async function arm(name,rotate,callback=false){const home=await mkdtemp(join(root,'fixture-'));const config=join(home,'bili.json');await writeFile(config,'{}');
 // A fresh models.dev cache keeps startup from fetching the registry over the network.
 const registry=join(home,'billion-context');await mkdir(registry,{recursive:true});await writeFile(join(registry,'models-dev.json'),JSON.stringify({models:{fixture:{id:'fixture'}},costs:{fixture:{input:1,output:1}}}));const before=calls;allowed.clear();let id;const child=spawn(process.execPath,[pkg,'start','--port',String(port),'--no-auto-update'],{env:{PATH:process.env.PATH,HOME:home,XDG_STATE_HOME:home,XDG_DATA_HOME:home,XDG_CONFIG_HOME:home,XDG_CACHE_HOME:home,XDG_RUNTIME_DIR:home,TMPDIR:home,ACP_HOST:'127.0.0.1',ACP_AUTO_UPDATE:'0',BILI_CONFIG_FILE:config,BILI_SQLITE_AUTO_DOWNLOAD:'0',BILI_RELEASE_NOTES_CHECK:'0',BILI_ADVISORY_CHECK:'0'},stdio:'ignore'});const closed=once(child,'close');try{
 let ready=false;for(let i=0;i<200;i++){try{ready=(await (await fetch(origin+'/__bili/health')).json()).ok===true;}catch{}if(ready)break;await wait(100);}assert.ok(ready,'fixture sidecar health');const messages=[];
 for(let turn=0;turn<4;turn++){const nonce=createHash('sha256').update('test-only:'+turn).digest('hex');const token=callback?'Bearer cpa-bili-callback-v1.'+nonce:'Bearer synthetic-local-'+(rotate?turn:0);allowed.add(token);messages.push({role:'user',content:'Synthetic turn '+turn});const r=await fetch(origin+'/bili/'+up+'/v1/messages',{method:'POST',headers:{Authorization:token,'anthropic-version':'2023-06-01','content-type':'application/json','x-acp-session':'metric-control'},body:JSON.stringify({model:'fixture',stream:true,max_tokens:512,messages})});assert.equal(r.status,200);const wire=await r.text();assert.ok(wire.includes('FIXTURE_OK')&&wire.includes('event: message_stop'));const next=r.headers.get('x-bili-session');assert.ok(next);if(id)assert.equal(next,id);id=next;messages.push({role:'assistant',content:'FIXTURE_OK'});}
 assert.equal(calls-before,4);const res=await fetch(origin+'/__bili/sessions/'+encodeURIComponent(id)+'/detail');assert.equal(res.status,200);const detail=await res.json();assert.equal(detail.id,id);let out=[];walk(detail,'detail',out);
 const li=await fetch(origin+'/__bili/sessions?q='+encodeURIComponent(id));assert.equal(li.status,200);const row=(await li.json()).sessions.find(s=>s.id===id);assert.ok(row);walk(row,'row',out); const report=await fetch(origin+'/__bili/cache-report?session='+encodeURIComponent(id));assert.equal(report.status,200);const cr=await report.json();for(const v of cr.reports??[])walk(v,'report',out);
 console.log(JSON.stringify({arm:name,completed:calls-before,distinctPresentedCredentials:allowed.size,measured:out,summaryKeys:Object.keys(row).filter(k=>/switch|ledger/i.test(k))}));assert.ok(out.length,'missing decoded ledger count');return out[0].count;
}finally{child.kill('SIGTERM');const timer=setTimeout(()=>child.kill('SIGKILL'),3500);await closed;clearTimeout(timer);}}
try{const same=await arm('stable',false);const rotating=await arm('per-turn',true);assert.equal(same,0);assert.equal(rotating,3);const transport=await arm('plugin callback',true,true);assert.equal(transport,0,'callback credentials are not model-provider account switches');}finally{await new Promise(r=>provider.close(r));await rm(root,{recursive:true,force:true});}
