#!/usr/bin/env node
// Routes the dashboard's update check/install to operator-approved private releases (see MANAGED-RELEASES.md).
// Install never downloads or runs a package manager: it records the selected approved version and restarts
// under managed-release.mjs, which verifies the release digest, health-checks it and rolls back on failure.
// Exact-source patch: runs after patch-mc-listener.mjs and patch-embedded-confirm.mjs.
import { chunk, distArg, isMain, patchTree } from "./patch-lib.mjs";
import * as core from "./managed-release.mjs";

// Server helpers, admin routes and the dashboard all live in the server chunk.
const SERVER_CHUNK = "KKNVCWT4";
export const PINS = {
  [chunk(SERVER_CHUNK)]: ["2043be425b64a60bef2184421c5e43b0a3013ab8737c63c73820231ca7df0cbb", "f795b01f28f7cd4d033c4c156da919f3b5f226d7e8ee0beda80e200cc20c58ea"],
};
export const MARKER = "/* bili-managed-release v1 */";
const MC_MARKER = "/* bili-mc-listener v3 */";

const EMBEDDED = ["__biliMrVersionOk", "__biliMrCompare", "__biliMrParseManifest", "__biliMrReadOnly", "__biliMrConfig", "__biliMrDigest", "__biliMrVerify", "__biliMrReadJson"];

const SERVER = String.raw`
function __biliMrInit(env){
  let cfg;
  try{cfg=__biliMrConfig(env)}catch(e){const error="managed releases are misconfigured: "+(e&&e.message);process.stderr.write("[managed] "+error+"\n");return{error}}
  if(!cfg)return null;
  const sup=Number(env.BILI_MANAGED_SUPERVISOR_PID);
  if(!Number.isInteger(sup)||sup<=1||sup!==process.ppid||!__biliMrVersionOk(env.BILI_MANAGED_RUNNING_VERSION))return{error:"this process was not started by the managed release launcher"};
  return{running:env.BILI_MANAGED_RUNNING_VERSION,supervisorPid:sup};
}
const __biliMr=__biliMrInit(process.env);
function __biliMrReply(res,status,body){
  if(res.headersSent){res.destroy();return}
  res.writeHead(status,{"content-type":"application/json","cache-control":"no-store"});
  res.end(JSON.stringify(body));
}
function __biliMrState(st){
  if(!__biliMr||!st||typeof st!=="object")return st;
  if(__biliMr.error)return{...st,managed:{enabled:false,error:__biliMr.error,approved:[]}};
  let cfg,req=null,out=null;
  try{cfg=__biliMrConfig(process.env)}catch(e){return{...st,managed:{enabled:false,error:"managed releases are misconfigured: "+e.message,approved:[]}}}
  const path=require("node:path");
  try{req=__biliMrReadJson(path.join(cfg.stateDir,"request.json"));out=__biliMrReadJson(path.join(cfg.stateDir,"outcome.json"))}catch{}
  const str=v=>typeof v==="string"?v:null;
  return{...st,managed:{enabled:true,scope:cfg.manifest.scope,running:__biliMr.running,pid:process.pid,supervisorPid:__biliMr.supervisorPid,default:cfg.manifest.default,
    approved:cfg.manifest.releases.map(r=>({version:r.version,notes:r.notes,current:r.version===__biliMr.running})),
    pending:req&&!req.corrupt?{requestId:str(req.requestId),version:str(req.version)}:null,
    lastOutcome:out&&!out.corrupt?{requestId:str(out.requestId),version:str(out.version),status:str(out.status),running:str(out.running),previous:str(out.previous),reason:str(out.reason),at:str(out.at)}:null}};
}
function __biliMrCheck(res){
  if(__biliMr.error)return __biliMrReply(res,409,{ok:false,error:__biliMr.error});
  let cfg;try{cfg=__biliMrConfig(process.env)}catch(e){return __biliMrReply(res,409,{ok:false,error:"managed releases are misconfigured: "+e.message})}
  const newer=cfg.manifest.releases.filter(r=>__biliMrCompare(r.version,__biliMr.running)>0);
  if(newer.length>0)return __biliMrReply(res,200,{ok:true,status:"update-available",candidate:newer[0].version,latest:newer[0].version,source:"managed"});
  __biliMrReply(res,200,{ok:true,status:"up-to-date",latest:__biliMr.running,source:"managed"});
}
let __biliMrInstalling=false;
async function __biliMrInstall(req,res,ctx,buf){
  // Same gate as handleAdminRoute, which this route no longer reaches.
  if(req.headers["x-bili-tunnel"]!==void 0||!isLoopbackAddress(req.socket.remoteAddress)||!isTrustedAdminOrigin(req.headers.origin,req.headers.host,adminTrustedHostnames(ctx.opts.host)))return __biliMcDeny(res,403,"management request origin does not match the local bili UI");
  let doc;try{doc=JSON.parse(buf.toString("utf8"))}catch{doc=void 0}
  if(!doc||typeof doc!=="object"||Array.isArray(doc)||Object.keys(doc).join(",")!=="version"||typeof doc.version!=="string")return __biliMcDeny(res,400,'expected JSON body {"version": "<x.y.z>"}');
  const version=doc.version.trim().replace(/^v/,"");
  if(!__biliMrVersionOk(version))return __biliMcDeny(res,400,'expected JSON body {"version": "<x.y.z>"}');
  if(__biliMr.error)return __biliMrReply(res,409,{ok:false,accepted:false,error:__biliMr.error});
  let cfg;try{cfg=__biliMrConfig(process.env)}catch(e){return __biliMrReply(res,409,{ok:false,accepted:false,error:"managed releases are misconfigured: "+e.message})}
  const entry=cfg.manifest.releases.find(r=>r.version===version);
  if(!entry)return __biliMrReply(res,404,{ok:false,accepted:false,error:"version "+version+" is not an approved managed release on this node"});
  if(version===__biliMr.running)return __biliMrReply(res,200,{ok:true,accepted:false,status:"current",version,activated:true});
  if(__biliMrInstalling)return __biliMrReply(res,200,{ok:true,already:true});
  __biliMrInstalling=true;
  try{await __biliMrVerify(cfg,entry)}catch(e){__biliMrInstalling=false;return __biliMrReply(res,409,{ok:false,accepted:false,error:"release failed verification: "+e.message})}
  const requestId=require("node:crypto").randomUUID();
  try{require("node:fs").writeFileSync(require("node:path").join(cfg.stateDir,"request.json"),JSON.stringify({requestId,version,requestedAt:new Date().toISOString()})+"\n",{flag:"wx",mode:0o600})}
  catch(e){__biliMrInstalling=false;return e&&e.code==="EEXIST"?__biliMrReply(res,200,{ok:true,already:true}):__biliMrReply(res,409,{ok:false,accepted:false,error:"could not record the install request"})}
  ctx.log("info","[managed] install of "+version+" requested ("+requestId+"); restarting under the launcher");
  // The launcher sees the request when this process exits, then activates or rolls back and records the outcome.
  res.once("finish",()=>setTimeout(()=>process.kill(process.pid,"SIGTERM"),250));
  __biliMrReply(res,200,{ok:true,accepted:true,status:"restarting",requestId,version,previous:__biliMr.running,activated:false});
}
`;

// Browser code lives inside a template literal: no backticks, "${" or backslashes below.
const AWAIT_FN = `    async function upAwaitManaged(r) {
        const want = String(r.version || "");
        const done = (msg, ok) => { showUpdateResult(msg, ok); return { ok: ok, msg: msg }; };
        showUpdateResult("Restarting Bili to apply v" + want + ", waiting for it to confirm...", true);
        const deadline = Date.now() + 240000;
        while (Date.now() < deadline) {
            await new Promise((ok) => setTimeout(ok, 2000));
            let st = null;
            try { st = await json(API_ROOT + "/update/state"); } catch (e) { continue; }
            const m = st && st.managed;
            const o = m && m.lastOutcome;
            if (!o || o.requestId !== r.requestId) continue;
            if (o.status === "activated" && m.running === want) return done("Activated v" + want + ": Bili restarted and now runs v" + m.running, true);
            return done("v" + want + " was not activated (" + String(o.reason || o.status) + "). Bili runs v" + String(m.running || "?"), false);
        }
        return done("No confirmation that v" + want + " was activated. Check the host before retrying.", false);
    }
`;

const PAIRS = [
  ["if(route===\"POST /__bili/update/install\")return __biliMcInstallRefusal(res,buf);",
   "if(route===\"POST /__bili/update/install\")return __biliMr?__biliMrInstall(req,res,ctx,buf):__biliMcInstallRefusal(res,buf);"],
  ["  await handleAdminRoute(req,res,ctx);\n  if(!res.writableEnded)__biliMcDeny(res,404,\"not handled by this bili version\");",
   "  if(__biliMr&&route===\"POST /__bili/update/check\")return __biliMrCheck(res);\n  await handleAdminRoute(req,res,ctx);\n  if(!res.writableEnded)__biliMcDeny(res,404,\"not handled by this bili version\");"],
  ["if(mc&&__biliMcHttpGuarded(req.method,req.url))", "if((mc||__biliMr)&&__biliMcHttpGuarded(req.method,req.url))"],
  ["res.end(JSON.stringify(await updateStateSnapshot(VERSION)));", "res.end(JSON.stringify(__biliMrState(await updateStateSnapshot(VERSION))));"],
  ["            upReleases = (cl && Array.isArray(cl.releases)) ? cl.releases.map((r) => String(r.tag || \"\")).filter(Boolean) : [];\n",
   "            upReleases = (cl && Array.isArray(cl.releases)) ? cl.releases.map((r) => String(r.tag || \"\")).filter(Boolean) : [];\n" +
   "            if (st && st.managed) upReleases = Array.isArray(st.managed.approved) ? st.managed.approved.map((r) => String(r.version || \"\")).filter(Boolean) : [];\n            upManagedOrder = st && st.managed ? upReleases : null;\n"],
  ["    async function upInstall(version) {", AWAIT_FN + "    async function upInstall(version) {"],
  ["            else if (r.ok) showUpdateResult(t(\"up.installed\", { v: version }), true);",
   "            else if (r.ok && r.status === \"restarting\") await upAwaitManaged(r);\n" +
   "            else if (r.ok && r.status === \"current\") showUpdateResult(\"v\" + version + \" is already running\", true);\n" +
   "            else if (r.ok) showUpdateResult(t(\"up.installed\", { v: version }), true);"],
  ["                            if (r && (r.ok || r.already)) btn.textContent = t(\"sys.update_done\", { version: u.version });",
   "                            if (r && r.status === \"restarting\") { btn.textContent = t(\"sys.updating\", {}); upAwaitManaged(r).then((x) => { btn.textContent = x.msg; btn.disabled = x.ok; }); }\n" +
   "                            else if (r && (r.ok || r.already)) btn.textContent = t(\"sys.update_done\", { version: u.version });"],
  ["    let upReleases = [];", "    let upReleases = [];\n    let upManagedOrder = null;"],
  ["    function upNewestVersion(notices) {", "    function upNewestVersion(notices) {\n        if (upManagedOrder) return upManagedOrder[0] || \"\";"],
  ["    function upCmpVer(a, b) {", "    function upCmpVer(a, b) {\n        if (upManagedOrder && upManagedOrder.includes(a) && upManagedOrder.includes(b)) return upManagedOrder.indexOf(b) - upManagedOrder.indexOf(a);"],
];

export function patchManagedRelease(text) {
  if (text.includes(MARKER)) throw new Error("chunk already carries the managed release patch");
  if (text.split(MC_MARKER).length !== 2) throw new Error("chunk must carry the mc listener patch exactly once");
  for (const p of [AWAIT_FN, PAIRS[4][1], PAIRS[6][1], PAIRS[7][1]]) if (/[`\\]|\$\{/.test(p)) throw new Error("browser patch text must not contain backticks, backslashes or ${");
  let out = text;
  for (const [from, to] of PAIRS) {
    const n = out.split(from).length - 1;
    if (n !== 1) throw new Error(`anchor count ${n}, expected 1: ${from.slice(0, 80)}`);
    out = out.replace(from, () => to);
  }
  const helpers = MARKER + "\n" + EMBEDDED.map((n) => core[n].toString()).join("\n") + "\n" + SERVER.trimStart();
  return out.replace(MC_MARKER, () => helpers + MC_MARKER);
}

export function patchManagedReleaseTree(dist) {
  patchTree(dist, "patch-managed-release", PINS, (t) => {
    t[chunk(SERVER_CHUNK)] = patchManagedRelease(t[chunk(SERVER_CHUNK)]);
    return t;
  });
}

if (isMain(import.meta)) patchManagedReleaseTree(distArg("patch-managed-release"));
