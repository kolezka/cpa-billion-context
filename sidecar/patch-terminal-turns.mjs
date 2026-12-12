import { chunk, distArg, isMain, patchTree, replaceOnce, requireUnused } from './patch-lib.mjs';

const LOOP = chunk('74GWUQYD');
const PINS = { [LOOP]: ['3b3638ab02a84086106f4afceddb98e27dd7c418b29b402b3d85c0b5ec39c1f7', '552a9013161d5eacf3bcb13f2282b19fd75e95503163c2e47fcccbe219ad54ac'] };

export function patchTerminalTurns(dist) {
  patchTree(dist, 'patch-terminal-turns', PINS, t => {
    let s = t[LOOP];
    requireUnused(s, ['pairedMessages', 'priorDecompressErrors', 'decompressErrors', 'retriedEmptyEnd', 'terminalEmptyEnd'], LOOP);
    // The current Go adapter sends its per-turn nonce separately from the caller credential.
    s = replaceOnce(s, 'let degenerateRetried=false;const seenMarkers=', String.raw`let degenerateRetried=false;
const pairedMessages=ctx.protocol==='anthropic' && /^http:\/\/127(?:\.\d{1,3}){3}(?::\d+)?$/.test(ctx.upstreamOrigin) && /^[a-f0-9]{64}$/.test(requestOptions.headers?.['x-cpa-bili-turn'] ?? '');
let priorDecompressErrors;
const seenMarkers=`);
    s = replaceOnce(s, 'let sawThinking=false;let forwardedFraming=', 'let retriedEmptyEnd=false,terminalEmptyEnd=false;let sawThinking=false;let forwardedFraming=');
    // Set this only after the actual empty-turn retry has opened, not on a draft-tail or failed retry.
    const retry = 'roundBody=retryBody;settleAttemptUsage();continue}catch(e){if(e instanceof UpstreamHttpError){ctx.log(`[acp-loop] round ${round}: degenerate retry failed';
    s = replaceOnce(s, retry, 'retriedEmptyEnd=pairedMessages&&finishReason==="end_turn";' + retry);
    const double = 'log("warn",`[acp-loop] degenerate-turn DOUBLE-degenerate:';
    s = replaceOnce(s, double, `if(retriedEmptyEnd&&finishReason==='end_turn'){terminalEmptyEnd=true;ctx.log('[acp-loop] empty end_turn after retry; ending with a client error')}else ` + double);
    // Preserve usage attribution for the last attempt before terminating the stream.
    s = replaceOnce(s, 'let resolvedText=assistantText;', `if(terminalEmptyEnd){yield adapter.emitError('Model returned no visible text or tool call after one empty-turn retry.');return}let resolvedText=assistantText;`);
    s = replaceOnce(s, 'const proxyResults=[];const streamedMarkers=', 'const proxyResults=[];const decompressErrors=[];const streamedMarkers=');
    s = replaceOnce(s, 'proxyResults.push({name:call.name,', `if(pairedMessages&&call.name==='decompress'&&result.outcome==='failure')decompressErrors.push(result.text);proxyResults.push({name:call.name,`);
    // Compare typed failures, not rendered markers or raw arguments. A successful or mixed round resets the guard.
    s = replaceOnce(s, 'if(round>=MAX_LOOP_ROUNDS){', `if(pairedMessages){
  if(decompressErrors.length>0&&decompressErrors.length===proxyResults.length){
    if(priorDecompressErrors&&decompressErrors.every(e=>priorDecompressErrors.has(e))){
      ctx.log('[acp-loop] repeated decompress failure; ending without another model request');
      yield adapter.emitError('Repeated decompress failure: no requested block was recovered.');return
    }
    priorDecompressErrors=new Set(decompressErrors)
  }else priorDecompressErrors=undefined
}if(round>=MAX_LOOP_ROUNDS){`);
    t[LOOP] = s;
    return t;
  });
}

if (isMain(import.meta)) patchTerminalTurns(distArg('patch-terminal-turns'));
