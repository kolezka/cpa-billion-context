// Called only after stopping the disposable sidecar that wrote the two-turn fixture.
import assert from 'node:assert/strict';
import {readdir,readFile,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
export async function addStoredEvidence(home,session){
  assert.equal(session,'mc-report-fixture');
  const base=join(home,'data/billion-context/sessions/anthropic');const files=(await readdir(base)).filter(f=>f.endsWith('.json'));
  assert.equal(files.length,1,'expected only our synthetic snapshot'); const file=join(base,files[0]);const document=JSON.parse(await readFile(file,'utf8')); const p=document.payload;
  assert.equal(p.id,session);assert.equal(document.id,session);assert.ok(p.stats.requests>=2);assert.equal(p.state.blocks.length,0);const ids=p.state.lastPassIds.slice(0,2);assert.equal(ids.length,2);
  p.metadata.conflictEvents=[{kind:'native-compaction-inferred',detail:'Synthetic conflict for the panel fixture',at:Date.now()}];
  p.state.blocks.push({blockId:'b1',tier:1,active:false,topic:'Fixture topic',summary:'Distinct synthetic compression block',compressedTokens:10,createdAt:Date.now(),startRef:p.state.messageRefs.byRaw[ids[0]],endRef:p.state.messageRefs.byRaw[ids[1]],directBlockIds:[],directMessageIds:ids,effectiveMessageIds:ids});p.state.nextBlockId=2;
  await writeFile(file,JSON.stringify(document));
}
