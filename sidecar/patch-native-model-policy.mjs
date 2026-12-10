import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { addExport, addImport, chunk, distArg, isMain, patchTree, replaceOnce, requireImported, requireUnused } from './patch-lib.mjs';

// Build input identifying this pinned release profile, not a live transport destination.
const profile = JSON.parse(readFileSync(new URL('./test/fixtures/model-policy.json', import.meta.url), 'utf8'));
const [lane] = Object.keys(profile.providers);
assert.equal(Object.keys(profile.providers).length, 1);
assert.match(lane, /^https?:\/\/[a-zA-Z0-9.:-]+$/);

// The policy lives next to resolveModelEntry in the config chunk (GMQIBOHH), beside callbackLedgerHeaders from
// patch-callback-accounting. resolveCompress (Z22UTLRN) and handleRequest (KKNVCWT4) import what they use.
const CONFIG = 'GMQIBOHH', LEDGER = 'Z22UTLRN', SERVER = 'KKNVCWT4';
export const PINS = {
  [chunk(CONFIG)]: ['3b5dfffd7f15783d5cf1f7eb6f184743bcc0c9436f8bf9315c3e5d60d32bf937', '27a9fb845e17448bae6b4b36ea2b841bdfa95b49fed53825173dd6ab7e30c892'],
  [chunk(LEDGER)]: ['3a807def68d26d5ca028a204ad02284bb13fc436e772bf422c1aa7ed0c20d7fe', '3a61510e1ac7f5439b31c6d1d073ff78e4b7173c40c6fc7489c34944c1cd6aa5'],
  [chunk(SERVER)]: ['892b529b3a75be397f6bca68e3d7f009ade9b0d83ccb2d4d9da1c7ae9e2ce1f8', 'ddf1aa1a827062cca1e179b8bf5fed77411d8047c9e35e52db98a6ab8ea6eb51'],
};
const NEW = ['callbackPolicyOrigin', 'callbackPolicyLane', 'loggedCallbackPolicy', 'withCallbackModelPolicy', 'callbackModelPolicy'];

export function patchNativeModelPolicy(dist) {
  patchTree(dist, 'patch-native-model-policy', PINS, (t) => {
    let g = t[chunk(CONFIG)];
    requireUnused(g, NEW, chunk(CONFIG));
    for (const n of ['isLoopbackAddress', 'callbackLedgerHeaders', 'resolveMinPressureBenefit', 'findRoute', 'resolveModelEntryOnModels'])
      if (!g.includes(`function ${n}(`)) throw new Error(`${chunk(CONFIG)}: ${n} is not defined here`);
    const start = 'function resolveModelEntry(routes,upstreamUrl,model){';
    g = replaceOnce(g, start, `const callbackPolicyOrigin = Symbol('CLIProxyAPI request model policy');
const callbackPolicyLane = '${lane}';
const loggedCallbackPolicy = new Map();
function withCallbackModelPolicy(opts, req, url) {
  if (!opts.routes[callbackPolicyLane] || req.method !== 'POST' || !isLoopbackAddress(req.socket.remoteAddress) || callbackLedgerHeaders(req.headers, url) === req.headers) return opts;
  return {...opts, routes: {...opts.routes, [callbackPolicyOrigin]: new URL(url).origin}};
}
function callbackModelPolicy(routes, url, model) {
  const origin = routes[callbackPolicyOrigin];
  if (!origin || typeof url !== 'string' || !(url === origin || url.startsWith(origin + '/')) || typeof model !== 'string' || !model.startsWith('bc/')) return;
  const lane = routes[callbackPolicyLane];
  const name = model.slice(3);
  if (!lane?.models || !Object.hasOwn(lane.models, name)) return;
  const row = lane.models[name];
  // Transport, credentials and arbitrary lane operations must never inherit this policy.
  return {entry: {context: row.context, output: row.output}, routeCompress: {maxContextLimit: lane.compress?.maxContextLimit, promptPack: lane.compress?.promptPack}, modelCompress: {minPressureBenefitTokens: row.compress?.minPressureBenefitTokens}};
}
` + start);
    g = replaceOnce(g, 'return resolveModelEntryOnModels(findRoute(routes,upstreamUrl)?.models,model)',
      'const actual=findRoute(routes,upstreamUrl);if(!actual){const policy=callbackModelPolicy(routes,upstreamUrl,model);if(policy)return{entry:policy.entry}}return resolveModelEntryOnModels(actual?.models,model)');
    t[chunk(CONFIG)] = addExport(g, ['callbackPolicyLane', 'callbackModelPolicy', 'withCallbackModelPolicy', 'loggedCallbackPolicy', 'resolveMinPressureBenefit']);

    let z = t[chunk(LEDGER)];
    for (const n of ['findRoute']) requireImported(z, n, CONFIG, chunk(LEDGER));
    if (!z.includes('function mergeCompress(')) throw new Error(`${chunk(LEDGER)}: mergeCompress is not defined here`);
    z = addImport(z, ['callbackModelPolicy'], CONFIG, chunk(LEDGER));
    t[chunk(LEDGER)] = replaceOnce(z, 'function resolveCompress(routes,upstreamUrl,model,global2){const route=findRoute(routes,upstreamUrl);return mergeCompress(',
      'function resolveCompress(routes,upstreamUrl,model,global2){const route=findRoute(routes,upstreamUrl);if(!route){const policy=callbackModelPolicy(routes,upstreamUrl,model);if(policy)return mergeCompress(global2,policy.routeCompress,policy.modelCompress)}return mergeCompress(');

    let k = t[chunk(SERVER)];
    for (const n of ['findRouteKey', 'resolveConfiguredOutputLimit']) requireImported(k, n, CONFIG, chunk(SERVER));
    k = addImport(k, ['callbackPolicyLane', 'callbackModelPolicy', 'withCallbackModelPolicy', 'loggedCallbackPolicy', 'resolveMinPressureBenefit'], CONFIG, chunk(SERVER));
    k = replaceOnce(k, '`${opts.upstream}${urlPath}`;const declaredProtocol=req.method', '`${opts.upstream}${urlPath}`;opts=withCallbackModelPolicy(opts,req,providerDestUrl);const declaredProtocol=req.method');
    k = replaceOnce(k, 'const routeKey=findRouteKey(opts.routes,embeddedUrl);const providerKeys=', 'const routeKey=findRouteKey(opts.routes,embeddedUrl)??(callbackModelPolicy(opts.routes,embeddedUrl,model)?callbackPolicyLane:void 0);const providerKeys=');
    t[chunk(SERVER)] = replaceOnce(k, 'reqSurfacePack=surfaceRes.packName}}let prepared=', `reqSurfacePack=surfaceRes.packName;
if(callbackModelPolicy(opts.routes,embeddedUrl,model)){
  const observation=JSON.stringify({model,window:reqConfig.modelContextLimit,output:resolveConfiguredOutputLimit(opts.routes,embeddedUrl,model),pressure:reqConfig.nudge.maxContextLimitPct,pack:reqSurfacePack,floor:resolveMinPressureBenefit(reqConfig.modelContextLimit,reqConfig.nudge),explicitFloor:compressCfg.minPressureBenefitTokens??null});
  if(loggedCallbackPolicy.get(model)!==observation){if(loggedCallbackPolicy.size>=32)loggedCallbackPolicy.clear();loggedCallbackPolicy.set(model,observation);log2("info","[cliproxy-model-policy] "+observation)}
}}}let prepared=`);
    return t;
  });
}

if (isMain(import.meta)) patchNativeModelPolicy(distArg('patch-native-model-policy'));
