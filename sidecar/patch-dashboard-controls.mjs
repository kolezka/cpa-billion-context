#!/usr/bin/env node
// Dashboard controls for the paired 0.1.219 build. Runs after patch-mc-listener.mjs and patch-embedded-confirm.mjs.
// 1. Full-file config saves on the mTLS listener: JSONC duplicate or reserved keys fail closed (400), and the
//    Quick controls debug, promptCache.routing and rollout.features.pluginFullResendWatermark become editable.
//    Every other locked field is still refused, now with a per-field reason the dashboard shows in its toast.
// 2. Session tree refresh: the UI re-encoded the already-encoded location.hash id ("a%7Cb" -> "a%257Cb").
import {chunk, distArg, isMain, patchTree, requireImported} from './patch-lib.mjs';

// Every anchor is in the server chunk; parseBiliConfig and loadConfigFile are imported there from GMQIBOHH.
const SERVER = 'KKNVCWT4';
export const PINS = {
  [chunk(SERVER)]: ['f795b01f28f7cd4d033c4c156da919f3b5f226d7e8ee0beda80e200cc20c58ea', '2addd8930f0dde83f3b8918feb3bd7bc2c4f68c457c0db7617b8c79112468221'],
};

const MARKER = '/* bili-dashboard-controls v1 */';

export const HELPERS = String.raw`
${MARKER}
const __BILI_DC_RESERVED=new Set(["__proto__","constructor","prototype"]);
// Bili's JSONC parser keeps the last duplicate and lets "__proto__" reach a prototype, so the text itself is checked.
function __biliDcKeyProblem(text){
  const stack=[];let i=0;const n=text.length;
  while(i<n){
    const c=text[i];
    if(c==="/"&&text[i+1]==="/"){const e=text.indexOf("\n",i);i=e<0?n:e;continue}
    if(c==="/"&&text[i+1]==="*"){const e=text.indexOf("*/",i+2);if(e<0)return"(unterminated comment)";i=e+2;continue}
    if(c==='"'){
      let j=i+1;while(j<n&&text[j]!=='"'){if(text[j]==="\\")j++;j++}
      if(j>=n)return"(unterminated string)";
      const top=stack[stack.length-1];
      if(top&&top.obj&&top.wantKey){
        let key;try{key=JSON.parse(text.slice(i,j+1))}catch{return"(invalid key string)"}
        const path=top.path?top.path+"."+key:key;
        if(__BILI_DC_RESERVED.has(key))return path;
        if(top.keys.has(key))return path;
        top.keys.add(key);top.wantKey=false;top.last=key;
      }
      i=j+1;continue;
    }
    if(c==="{"||c==="["){const top=stack[stack.length-1];const base=top?(top.obj?(top.path?top.path+".":"")+top.last:top.path+"[]"):"";stack.push({obj:c==="{",wantKey:c==="{",keys:new Set,path:base,last:""});i++;continue}
    if(c==="}"||c==="]"){stack.pop();i++;continue}
    if(c===","){const top=stack[stack.length-1];if(top&&top.obj)top.wantKey=true;i++;continue}
    i++;
  }
  return null;
}
const __biliDcPlain=v=>v!==null&&typeof v==="object"&&!Array.isArray(v);
function __biliDcWithout(v,key){const o={...v};delete o[key];return o}
// Each safe Quick field returns null when the change is allowed, else the reason it is not.
const __BILI_DC_SAFE={
  debug:(cur,next)=>next===void 0||typeof next==="boolean"?null:"must be true or false",
  promptCache:(cur,next)=>{
    const a=cur===void 0?{}:cur,b=next===void 0?{}:next;
    if(!__biliDcPlain(a)||!__biliDcPlain(b))return"must be an object";
    if(b.routing!==void 0&&!["auto","enabled","disabled"].includes(b.routing))return"routing must be auto, enabled or disabled";
    return __biliMcCanon(__biliDcWithout(a,"routing"))===__biliMcCanon(__biliDcWithout(b,"routing"))?null:"only promptCache.routing may change here";
  },
  rollout:(cur,next)=>{
    const a=cur===void 0?{}:cur,b=next===void 0?{}:next;
    if(!__biliDcPlain(a)||!__biliDcPlain(b))return"must be an object";
    const fa=a.features===void 0?{}:a.features,fb=b.features===void 0?{}:b.features;
    if(!__biliDcPlain(fa)||!__biliDcPlain(fb))return"rollout.features must be an object";
    const w=fb.pluginFullResendWatermark;
    if(w!==void 0&&typeof w!=="boolean")return"pluginFullResendWatermark must be true, false or unset";
    const same=__biliMcCanon(__biliDcWithout(a,"features"))===__biliMcCanon(__biliDcWithout(b,"features"))&&__biliMcCanon(__biliDcWithout(fa,"pluginFullResendWatermark"))===__biliMcCanon(__biliDcWithout(fb,"pluginFullResendWatermark"));
    return same?null:"only rollout.features.pluginFullResendWatermark may change here";
  },
};
const __BILI_DC_REASON={
  mitm:"TLS interception: these domains are decrypted with the local MITM CA",
  security:"admin relay and access trust",host:"listener address",port:"listener address",
  upstream:"upstream target URL",proxy:"outbound proxy",network:"TLS trust store",
  update:"update source",autoUpdate:"update source",native:"native attach URL",
  logFile:"file path","(current config unreadable)":"fix the current config on the host first",diagnostics:"request body capture",resign:"request re-signing",
};
function __biliDcReason(field){
  if(field.startsWith("providers."))return"provider TLS, CA or re-signing setting";
  return __BILI_DC_REASON[field]||"not editable from the panel";
}
// Returns null to hand the request to Bili, else [status, message].
function __biliDcConfigRefusal(buf){
  let body;try{body=JSON.parse(buf.toString("utf8"))}catch{body=void 0}
  if(!__biliDcPlain(body))return[400,"config change must be a JSON object"];
  const keys=Object.keys(body).sort().join(",");
  if(keys!=="file"&&keys!=="billing"&&keys!=="passthrough"&&keys!=="upstreamProxy,upstreamProxyMode")return[403,"use the full-file editor for this configuration change"];
  if(keys==="file"&&typeof body.file!=="string")return[400,"config file must be text"];
  const isFile=keys==="file";
  let next,cur;
  if(isFile){
    const problem=__biliDcKeyProblem(body.file);
    if(problem!==null)return[400,"config text repeats or reserves a key: "+problem+"; each key may appear once"];
    try{next=parseBiliConfig(body.file)}catch(e){return[400,"config text is not valid JSON/JSONC"+(e&&typeof e.message==="string"?" ("+e.message+")":"")]}
  }
  const changed=__biliMcLockedChanges(buf);
  if(changed===null||changed.length===0)return null;
  if(isFile&&__biliDcPlain(next)&&!configParseError())cur=loadConfigFile();
  const refused=[],why=[];
  for(const field of changed){
    const safe=cur?__BILI_DC_SAFE[field]:void 0;
    const reason=safe?safe(cur[field],next[field]):__biliDcReason(field);
    if(reason===null)continue;
    refused.push(field);why.push(field+": "+reason);
  }
  if(refused.length===0)return null;
  return[403,"config save would change fields this listener may not edit ("+refused.join(",")+"); edit them on the host. Why: "+why.join("; ")];
}
`;

const GUARD_BEFORE = `    const changed=__biliMcLockedChanges(buf);
    if(changed!==null&&changed.length>0)return __biliMcDeny(res,403,"config save would change fields this listener may not edit ("+changed.join(",")+"); edit them on the host");
`;
const GUARD_AFTER = `    const refusal=__biliDcConfigRefusal(buf);
    if(refusal!==null)return __biliMcDeny(res,refusal[0],refusal[1]);
`;
// Remove credential fragments before formatting the log line, rather than relying on export-time filtering.
const HEADER_BEFORE = 'CREDENTIAL_HEADER_RE.test(k)?safePrefix(s,8)+"..."+safeSuffix(s,4)+` (${s.length} chars)`:safePrefix(s,60)';
const HEADER_AFTER = 'CREDENTIAL_HEADER_RE.test(k)?"<redacted>":safePrefix(s,60)';
const TREE_BEFORE = 'json(API_ROOT + "/sessions/" + encodeURIComponent(m[1]) + "/tree")';
const TREE_AFTER = 'json(API_ROOT + "/sessions/" + encodeURIComponent((function (v) { try { return decodeURIComponent(v); } catch (e) { return v; } })(m[1])) + "/tree")';
const HELPER_ANCHOR = 'async function __biliMcHandle(mc,ctx,req,res){';

export function patchDashboardControls(source) {
  if (source.includes(MARKER)) throw Error('chunk already carries the dashboard controls patch');
  for (const n of ['parseBiliConfig', 'loadConfigFile']) requireImported(source, n, 'GMQIBOHH', chunk(SERVER));
  for (const needed of ['/* bili-mc-listener v3 */', 'async function confirmDashboardAction(message)', 'function configParseError(']) {
    if (source.split(needed).length !== 2) throw Error(`expected exactly one ${needed}; run after patch-mc-listener.mjs and patch-embedded-confirm.mjs`);
  }
  for (const [before, after] of [[GUARD_BEFORE, GUARD_AFTER], [HEADER_BEFORE, HEADER_AFTER], [TREE_BEFORE, TREE_AFTER], [HELPER_ANCHOR, HELPERS.trimStart() + HELPER_ANCHOR]]) {
    if (source.split(before).length !== 2) throw Error('Unexpected Bili chunk: dashboard controls patch does not match');
    source = source.replace(before, () => after);
  }
  return source;
}

export function patchDashboardControlsTree(dist) {
  patchTree(dist, 'patch-dashboard-controls', PINS, (t) => {
    t[chunk(SERVER)] = patchDashboardControls(t[chunk(SERVER)]);
    return t;
  });
}

if (isMain(import.meta)) patchDashboardControlsTree(distArg('patch-dashboard-controls'));
