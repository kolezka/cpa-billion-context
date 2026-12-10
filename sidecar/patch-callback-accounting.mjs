import { addExport, addImport, chunk, distArg, isMain, patchTree, replaceOnce, requireUnused } from './patch-lib.mjs';

// Only the cache ledger uses this view; the authenticated request, keepalive and throttle keys are unchanged.
export function callbackLedgerHeaders(headers, upstream) {
  if (!headers) return headers;
  const entries = Object.entries(headers);
  const auth = entries.find(([name]) => name.toLowerCase() === 'authorization')?.[1];
  if (typeof auth !== 'string' || !/^Bearer cpa-bili-callback-v1\.[0-9a-f]{64}$/.test(auth)) return headers;
  let url;
  try { url = new URL(upstream); } catch { return headers; }
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port || url.username || url.password) return headers;
  const token = auth.slice(7);
  return Object.fromEntries(entries.filter(([name, value]) =>
    !['authorization', 'x-api-key', 'api-key', 'x-goog-api-key'].includes(name.toLowerCase()) || (value !== auth && value !== token)));
}

// callbackLedgerHeaders lives in bili-GMQIBOHH.js (the config chunk every other chunk already imports), so the
// model policy can use it there without an import cycle. The ledger lives in bili-Z22UTLRN.js; both forwarders
// (74GWUQYD, KKNVCWT4) import ledgerPeer from it.
const CONFIG = 'GMQIBOHH', LEDGER = 'Z22UTLRN';
export const PINS = {
  [chunk(CONFIG)]: ['8e3f75600cc231e03bd40b83a3d28f39974f400f75d7c6c1a6ab3248e93ea028', '3b5dfffd7f15783d5cf1f7eb6f184743bcc0c9436f8bf9315c3e5d60d32bf937'],
  [chunk(LEDGER)]: ['d27277213520d5060b590c0f8b1b10db9357723f5380e6812286a5d64f52c125', '3a807def68d26d5ca028a204ad02284bb13fc436e772bf422c1aa7ed0c20d7fe'],
  [chunk('74GWUQYD')]: ['e67504333096960b3e37617aad35512d0477466a287d32290daa788a2e6548e5', '1f3477924040f48985ed2bd1cb4e87b9b7c1e12061dbde2c11d7ca7e528a00df'],
  [chunk('KKNVCWT4')]: ['dc185ae0db77487587b36664ae37951ac5fea07d1938dc6cd9bde55e6ce12740', '892b529b3a75be397f6bca68e3d7f009ade9b0d83ccb2d4d9da1c7ae9e2ce1f8'],
};

export function patchCallbackAccounting(dist) {
  patchTree(dist, 'patch-callback-accounting', PINS, (t) => {
    requireUnused(t[chunk(CONFIG)], ['callbackLedgerHeaders'], chunk(CONFIG));
    t[chunk(CONFIG)] = addExport(replaceOnce(t[chunk(CONFIG)], 'function resolveModelEntry(routes,upstreamUrl,model){',
      callbackLedgerHeaders.toString() + '\nfunction resolveModelEntry(routes,upstreamUrl,model){'), ['callbackLedgerHeaders']);
    let z = addImport(t[chunk(LEDGER)], ['callbackLedgerHeaders'], CONFIG, chunk(LEDGER));
    requireUnused(z, ['ledgerPeer'], chunk(LEDGER));
    for (const [before, after] of [
      ['function noteForwardedBody(session,body,msgs,keyFp,effFp){', 'function noteForwardedBody(session,body,msgs,identity,effFp){const {keyFp,localCallback}=identity;'],
      ['keyFp:keyFp??(samePayload?prior.keyFp:void 0)', 'localCallback,keyFp:keyFp??(samePayload&&!localCallback&&!prior.localCallback?prior.keyFp:void 0)'],
      ['upstream:s.upstream,keyFp:curKeyFp', 'upstream:pendingCapture(session).sentBody?.localCallback?void 0:s.upstream,keyFp:curKeyFp'],
      ['function credentialFingerprint(headers){', 'function ledgerPeer(headers,upstream){const providerHeaders=callbackLedgerHeaders(headers,upstream);return {keyFp:credentialFingerprint(providerHeaders),localCallback:providerHeaders!==headers}}\nfunction credentialFingerprint(headers){'],
    ]) z = replaceOnce(z, before, after);
    t[chunk(LEDGER)] = addExport(z, ['ledgerPeer']);
    t[chunk('74GWUQYD')] = replaceOnce(addImport(t[chunk('74GWUQYD')], ['ledgerPeer'], LEDGER, chunk('74GWUQYD')),
      'credentialFingerprint(requestOptions.headers),generationParamFp(wireObj)', 'ledgerPeer(requestOptions.headers,ctx.upstreamOrigin),generationParamFp(wireObj)');
    t[chunk('KKNVCWT4')] = replaceOnce(addImport(t[chunk('KKNVCWT4')], ['ledgerPeer'], LEDGER, chunk('KKNVCWT4')),
      'credentialFingerprint(headers),generationParamFp(sentParsed)', 'ledgerPeer(headers,upstreamUrl),generationParamFp(sentParsed)');
    return t;
  });
}

if (isMain(import.meta)) patchCallbackAccounting(distArg('patch-callback-accounting'));
