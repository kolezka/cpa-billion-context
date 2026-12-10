#!/usr/bin/env node
// Adds an opt-in TLS 1.3 mutual-TLS listener on 127.0.0.1 that only dispatches
// an exact allowlist of browser write routes into Bili's own handleAdminRoute,
// plus the credential save that the 0.1.216 to 0.1.219 UI calls but their server never implemented.
// Exact-source patch on the 0.1.219 dist tree: the server chunk (KKNVCWT4) carries the helpers; validKey is
// exported from the credential store chunk (74GWUQYD) and validSummaryCredentialName comes from GMQIBOHH.
import { SHIM, addExport, chunk, distArg, isMain, patchTree, requireImported, requireOnce, requireUnused } from "./patch-lib.mjs";

const SERVER = "KKNVCWT4", STORE = "74GWUQYD", CONFIG = "GMQIBOHH";
export const PINS = {
  [chunk(STORE)]: ["1f3477924040f48985ed2bd1cb4e87b9b7c1e12061dbde2c11d7ca7e528a00df", "3b3638ab02a84086106f4afceddb98e27dd7c418b29b402b3d85c0b5ec39c1f7"],
  [chunk(SERVER)]: ["ddf1aa1a827062cca1e179b8bf5fed77411d8047c9e35e52db98a6ab8ea6eb51", "fd7623940d3d10cf846cfb97a9ad59f33c9668c4920222003edb1d4d2b0d4068"],
};
const ANCHOR = "const server=http2.createServer(dispatch);";
const REPLACEMENT =
  "const __biliMc=__biliMcLoad(process.env);" +
  "const server=http2.createServer(__biliMcHttpGuard(dispatch,__biliMc));" +
  "if(__biliMc)__biliMcListen(__biliMc,adminCtx,log2);";
export const MARKER = "/* bili-mc-listener v3 */";

const HELPERS = String.raw`
${MARKER}
const __BILI_MC_KEYS=["BILI_MC_PORT","BILI_MC_SERVER_CERT_FILE","BILI_MC_SERVER_KEY_FILE","BILI_MC_CA_FILE","BILI_MC_CLIENT_SHA256"];
const __BILI_MC_ROUTES=new Set(["PUT /__bili/config","PUT /__bili/external-summary/credential","POST /__bili/update/check","POST /__bili/update/install","POST /__bili/upstream/test","POST /__bili/notices/dismiss","POST /__bili/host-plugins/dismiss","POST /__bili/storage/split-brain/ack","POST /__bili/conflicts/clear"]);
const __BILI_MC_PACK=/^\/__bili\/packs\/user\/[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const __BILI_MC_BILI_PACK=/^\/__bili\/packs\/user\/([A-Za-z0-9][A-Za-z0-9._-]*)$/;
// The panel sends "?session=" + encodeURIComponent(id); ids look like "<base>|sub:<agent>".
const __BILI_MC_SESSION_MAX=512;
const __BILI_MC_MAX_BODY=65536;
const __BILI_MC_CREDENTIAL_PATH="/__bili/external-summary/credential";
// The only top-level fields a full-file save over this listener may add, change or remove.
// Everything else (listeners, trust, CAs, file paths, updater, logging, unknown keys) must stay byte-for-byte equal.
const __BILI_MC_EDITABLE_KEYS=new Set(["providers","models","compress","passthrough","billing","dsh","upstreamProxy","upstreamProxyMode","tiers","guardrails","imageBilling","imageRescale","imageTokenCap","maxContextLimit","modelContextLimit","preserveRecentMessages","nudgeGrowthTokens","emergencyThresholdPercent"]);
// Fields inside a provider entry that re-sign requests or change trust; providers stay editable otherwise.
const __BILI_MC_PROVIDER_LOCKED=["resign","caFile","tls","mitm"];
function __biliMcLoad(env){
  const present=__BILI_MC_KEYS.filter(k=>env[k]!==void 0);
  if(present.length===0)return null;
  const missing=__BILI_MC_KEYS.filter(k=>env[k]===void 0);
  if(missing.length>0)throw new Error("[mc] refusing to start: partial mTLS listener config, missing "+missing.join(","));
  const portText=env.BILI_MC_PORT;
  if(!/^[1-9][0-9]{0,4}$/.test(portText)||Number(portText)>65535)throw new Error("[mc] refusing to start: BILI_MC_PORT is not a port number");
  const pinText=env.BILI_MC_CLIENT_SHA256.replace(/:/g,"").toLowerCase();
  if(!/^[0-9a-f]{64}$/.test(pinText))throw new Error("[mc] refusing to start: BILI_MC_CLIENT_SHA256 is not a sha256 hex fingerprint");
  const fs=require("node:fs");const tls=require("node:tls");
  const read=(name,marker)=>{const file=env[name];if(!file||!file.startsWith("/"))throw new Error("[mc] refusing to start: "+name+" must be an absolute path");let text;try{text=fs.readFileSync(file,"utf8")}catch(e){throw new Error("[mc] refusing to start: cannot read "+name+" ("+(e&&e.code||"error")+")")}if(!text.includes(marker))throw new Error("[mc] refusing to start: "+name+" is not PEM ("+marker+")");return text};
  const cert=read("BILI_MC_SERVER_CERT_FILE","-----BEGIN CERTIFICATE-----");
  const key=read("BILI_MC_SERVER_KEY_FILE","PRIVATE KEY-----");
  const ca=read("BILI_MC_CA_FILE","-----BEGIN CERTIFICATE-----");
  try{tls.createSecureContext({cert,key,ca,minVersion:"TLSv1.3",maxVersion:"TLSv1.3"})}catch{throw new Error("[mc] refusing to start: server cert, key or CA is invalid or mismatched")}
  return{port:Number(portText),cert,key,ca,pin:Buffer.from(pinText,"hex")};
}
function __biliMcAllowed(method,url){
  if(typeof url!=="string"||url.length>1024)return false;
  const q=url.indexOf("?");const path=q<0?url:url.slice(0,q);const query=q<0?null:url.slice(q+1);
  if((method==="PUT"||method==="DELETE")&&__BILI_MC_PACK.test(path))return query===null&&!path.includes("..");
  if(!__BILI_MC_ROUTES.has(method+" "+path))return false;
  if(query===null)return true;
  if(path!=="/__bili/conflicts/clear")return false;
  if(!query.startsWith("session=")||query.includes("&"))return false;
  const raw=query.slice(8);let id;try{id=decodeURIComponent(raw)}catch{return false}
  // Only the panel's exact canonical encoding, so Bili's URLSearchParams decodes the same id.
  return id.length>0&&id.length<=__BILI_MC_SESSION_MAX&&encodeURIComponent(id)===raw&&!/[\u0000-\u001f\u007f]/.test(id);
}
function __biliMcHttpGuarded(method,url){
  if(typeof url!=="string")return false;
  if(__BILI_MC_ROUTES.has(method+" "+url))return true;
  if(method==="POST"&&url.startsWith("/__bili/conflicts/clear"))return true;
  return(method==="PUT"||method==="DELETE")&&__BILI_MC_BILI_PACK.test(url);
}
function __biliMcDeny(res,status,message){
  if(res.headersSent){res.destroy();return}
  res.writeHead(status,{"content-type":"application/json","cache-control":"no-store",connection:"close"});
  res.end(JSON.stringify({error:message}));
}
function __biliMcHttpGuard(dispatch,mc){
  return(req,res)=>{
    // 0.1.216 has no server route for this UI call, so stock HTTP would fall through to the upstream proxy.
    if(typeof req.url==="string"&&req.url.split("?",1)[0]===__BILI_MC_CREDENTIAL_PATH){__biliMcDeny(res,404,"not found");return}
    if(mc&&__biliMcHttpGuarded(req.method,req.url)){__biliMcDeny(res,403,"this management write is only accepted on the authenticated management listener");return}
    return dispatch(req,res);
  };
}
function __biliMcReadBody(req,len){
  if(len===0)return Promise.resolve(Buffer.alloc(0));
  return new Promise((resolve,reject)=>{
    const chunks=[];let size=0;
    const done=(err)=>{req.off("readable",onReadable);req.off("error",done);req.off("end",onEnd);if(err)reject(err);else resolve(Buffer.concat(chunks))};
    // Stop reading at Content-Length so "end" stays pending and the bytes can be unshifted for Bili.
    const onReadable=()=>{let c;while(size<len&&(c=req.read())!==null){chunks.push(c);size+=c.length}if(size>len)done(new Error("body exceeds content-length"));else if(size===len)done()};
    const onEnd=()=>done(size===len?void 0:new Error("body shorter than content-length"));
    req.on("readable",onReadable);req.on("error",done);req.on("end",onEnd);
  });
}
function __biliMcCanon(v){
  if(v===void 0)return"~unset";
  if(v===null||typeof v!=="object")return JSON.stringify(v);
  if(Array.isArray(v))return"["+v.map(__biliMcCanon).join(",")+"]";
  return"{"+Object.keys(v).filter(k=>v[k]!==void 0).sort().map(k=>JSON.stringify(k)+":"+__biliMcCanon(v[k])).join(",")+"}";
}
function __biliMcProviderLocks(providers){
  const out={};
  if(providers&&typeof providers==="object"&&!Array.isArray(providers))for(const[k,v]of Object.entries(providers))if(v&&typeof v==="object")for(const f of __BILI_MC_PROVIDER_LOCKED)if(v[f]!==void 0)out[k+"."+f]=v[f];
  return out;
}
// Returns the refused field names of a full-file save, or null when Bili should judge the body itself.
function __biliMcLockedChanges(buf){
  let body;try{body=JSON.parse(buf.toString("utf8"))}catch{return null}
  if(!body||typeof body!=="object"||Array.isArray(body)||!Object.prototype.hasOwnProperty.call(body,"file"))return null;
  if(typeof body.file!=="string")return null;
  let next;try{next=parseBiliConfig(body.file)}catch{return null}
  if(!next||typeof next!=="object"||Array.isArray(next))return null;
  // Fail closed: without a readable current file there is nothing to compare against.
  if(configParseError())return["(current config unreadable)"];
  const cur=loadConfigFile();
  const keys=new Set([...Object.keys(cur),...Object.keys(next)]);
  const changed=[...keys].filter(k=>!__BILI_MC_EDITABLE_KEYS.has(k)&&__biliMcCanon(cur[k])!==__biliMcCanon(next[k])).sort();
  const a=__biliMcProviderLocks(cur.providers),b=__biliMcProviderLocks(next.providers);
  for(const k of new Set([...Object.keys(a),...Object.keys(b)]))if(__biliMcCanon(a[k])!==__biliMcCanon(b[k]))changed.push("providers."+k);
  return changed;
}
function __biliMcCredentialRefs(){
  const out=new Set();
  for(const r of Object.values({...agentProviderRecipes(),...loadNamedProviders()}))if(r&&typeof r.credentialRef==="string")out.add(r.credentialRef);
  return out;
}
const __BILI_MC_STORE_ERRORS=new Set(["External summary credential store is locked or unavailable","External summary credential store is full","External summary credentials unavailable; repair the private store permissions or contents","Invalid external summary credential"]);
async function __biliMcCredential(req,res,ctx,buf){
  // Same gate as handleAdminRoute, applied here because this route has no Bili handler to inherit it from.
  if(req.headers["x-bili-tunnel"]!==void 0||!isLoopbackAddress(req.socket.remoteAddress)||!isTrustedAdminOrigin(req.headers.origin,req.headers.host,adminTrustedHostnames(ctx.opts.host)))return __biliMcDeny(res,403,"management request origin does not match the local bili UI");
  let doc;try{doc=JSON.parse(buf.toString("utf8"))}catch{doc=void 0}
  if(!doc||typeof doc!=="object"||Array.isArray(doc)||Object.keys(doc).sort().join(",")!=="key,name")return __biliMcDeny(res,400,'expected JSON body {"name": "<credential name>", "key": "<key>" | null}');
  if(typeof doc.name!=="string"||!validSummaryCredentialName(doc.name))return __biliMcDeny(res,400,"invalid credential name");
  if(doc.key!==null&&!validKey(doc.key))return __biliMcDeny(res,400,"invalid credential key");
  let refs;try{refs=__biliMcCredentialRefs()}catch{return __biliMcDeny(res,409,"provider recipes are unreadable")}
  if(!refs.has(doc.name))return __biliMcDeny(res,404,"no provider recipe uses this credential name");
  const store2=new SummaryCredentialStore;
  try{store2.set(doc.name,doc.key)}catch(e){const m=e&&e.message;return __biliMcDeny(res,409,__BILI_MC_STORE_ERRORS.has(m)?m:"credential store write failed")}
  const configured=store2.status("secret:"+doc.name)==="configured";
  res.writeHead(200,{"content-type":"application/json","cache-control":"no-store"});
  res.end(JSON.stringify({configured}));
}
function __biliMcInstallRefusal(res,buf){
  let version;try{const doc=JSON.parse(buf.toString("utf8"));if(doc&&typeof doc==="object"&&typeof doc.version==="string")version=doc.version.trim()}catch{}
  if(!version||!/^v?[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(version))return __biliMcDeny(res,400,'expected JSON body {"version": "<x.y.z>"}');
  // Bili's web install runs npm install -g even under --no-auto-update and would replace this patched bundle
  // with the stock vendor package, so it is refused before Bili's installer is called.
  res.writeHead(409,{"content-type":"application/json","cache-control":"no-store"});
  res.end(JSON.stringify({ok:false,accepted:false,error:"install requires a managed Bili release: this private runtime is updated only by deploying a verified private release"}));
}
async function __biliMcHandle(mc,ctx,req,res){
  const sock=req.socket;
  if(sock.authorized!==true)return __biliMcDeny(res,401,"client certificate required");
  const peer=typeof sock.getPeerCertificate==="function"?sock.getPeerCertificate(false):null;
  const fp=peer&&typeof peer.fingerprint256==="string"?Buffer.from(peer.fingerprint256.replace(/:/g,"").toLowerCase(),"hex"):Buffer.alloc(0);
  if(fp.length!==mc.pin.length||!require("node:crypto").timingSafeEqual(fp,mc.pin))return __biliMcDeny(res,403,"client certificate is not the pinned certificate");
  // Match the native dsh host: a pinned client identifies the caller, not the operator's opt-in.
  if(loadConfigFile().security?.adminRelay!==true)return __biliMcDeny(res,403,"Bili management relay disabled: security.adminRelay must be true in the sidecar configuration file");
  if(!__biliMcAllowed(req.method,req.url))return __biliMcDeny(res,404,"not found");
  if(req.headers["transfer-encoding"]!==void 0)return __biliMcDeny(res,411,"content-length required");
  if(req.headers.expect!==void 0)return __biliMcDeny(res,417,"expect is not supported");
  const len=req.headers["content-length"];
  if(len!==void 0&&(!/^[0-9]{1,6}$/.test(len)||Number(len)>__BILI_MC_MAX_BODY))return __biliMcDeny(res,413,"request body exceeds 65536 bytes");
  const path=req.url.split("?",1)[0];
  ctx.log("info","[mc] "+req.method+" "+path);
  const route=req.method+" "+path;
  if(route==="PUT "+__BILI_MC_CREDENTIAL_PATH||route==="POST /__bili/update/install"||route==="PUT /__bili/config"){
    if(len===void 0)return __biliMcDeny(res,411,"content-length required");
    const buf=await __biliMcReadBody(req,Number(len));
    if(route==="PUT "+__BILI_MC_CREDENTIAL_PATH)return __biliMcCredential(req,res,ctx,buf);
    if(route==="POST /__bili/update/install")return __biliMcInstallRefusal(res,buf);
    const changed=__biliMcLockedChanges(buf);
    if(changed!==null&&changed.length>0)return __biliMcDeny(res,403,"config save would change fields this listener may not edit ("+changed.join(",")+"); edit them on the host");
    if(buf.length>0)req.unshift(buf);
  }
  await handleAdminRoute(req,res,ctx);
  if(!res.writableEnded)__biliMcDeny(res,404,"not handled by this bili version");
}
function __biliMcListen(mc,ctx,log2){
  if(Number(ctx.opts.port)===mc.port)throw new Error("[mc] refusing to start: BILI_MC_PORT equals the HTTP listener port");
  const https=require("node:https");
  const srv=https.createServer({cert:mc.cert,key:mc.key,ca:mc.ca,requestCert:true,rejectUnauthorized:true,minVersion:"TLSv1.3",maxVersion:"TLSv1.3",ALPNProtocols:["http/1.1"]},(req,res)=>{
    __biliMcHandle(mc,ctx,req,res).catch(()=>{if(!res.writableEnded)__biliMcDeny(res,500,"management request failed")});
  });
  srv.headersTimeout=10000;srv.requestTimeout=30000;srv.keepAliveTimeout=5000;srv.maxHeadersCount=64;srv.maxRequestsPerSocket=100;
  srv.on("tlsClientError",()=>{});
  srv.on("error",err=>{
    // Exit rather than run on without the listener the operator configured.
    const line="[mc] authenticated management listener failed: "+(err&&err.code||"error")+"; exiting";
    log2("error",line);process.stderr.write(line+"\n");process.exit(78);
  });
  srv.listen(mc.port,"127.0.0.1",()=>log2("info","[mc] authenticated management listener on https://127.0.0.1:"+mc.port+" (TLS 1.3 mutual TLS, pinned client)"));
  return srv;
}
`;

export function patchMcListener(dist) {
  patchTree(dist, "patch-mc-listener", PINS, (t) => {
    const s = t[chunk(STORE)];
    requireOnce(s, ["var SummaryCredentialStore=class{", "status(reference,env=process.env){", "set(name,key){", "function validKey(value){"], chunk(STORE));
    t[chunk(STORE)] = addExport(s, ["validKey"]);
    let k = t[chunk(SERVER)];
    if (k.includes(MARKER)) throw new Error("chunk already carries the mc listener patch");
    requireOnce(k, [ANCHOR, "async function handleAdminRoute(req,res,ctx){", "const adminCtx={opts,core,config,log:log2", "function configParseError(",
      "function isTrustedAdminOrigin(", "function adminTrustedHostnames("], chunk(SERVER));
    for (const [n, from] of [["SummaryCredentialStore", STORE], ["parseBiliConfig", CONFIG], ["loadConfigFile", CONFIG], ["loadNamedProviders", CONFIG],
      ["isLoopbackAddress", CONFIG], ["agentProviderRecipes", "Z22UTLRN"]]) requireImported(k, n, from, chunk(SERVER));
    if (k.indexOf("const adminCtx={") > k.indexOf(ANCHOR)) throw new Error("adminCtx is not defined before the server");
    requireUnused(k, ["validKey", "validSummaryCredentialName"], chunk(SERVER));
    if (!k.startsWith(SHIM)) throw new Error("expected the createRequire shim at the top of the server chunk");
    // Imports and helpers go right after the shim so the helper consts are initialised before any startup code runs.
    k = SHIM + `import{validKey}from"./bili-${STORE}.js";import{validSummaryCredentialName}from"./bili-${CONFIG}.js";\n` + HELPERS.trimStart() + k.slice(SHIM.length);
    t[chunk(SERVER)] = k.replace(ANCHOR, () => REPLACEMENT);
    return t;
  });
}

if (isMain(import.meta)) patchMcListener(distArg("patch-mc-listener"));
