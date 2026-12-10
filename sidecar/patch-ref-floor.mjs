import { chunk, distArg, isMain, patchTree, replaceOnce } from './patch-lib.mjs';

// Build-only backport for the pinned proxy tree. Re-evaluate on every upstream upgrade.
// REF_FLOOR_RAW_ID lives unexported in bili-Z22UTLRN.js, so the other chunks use its literal value.
const FLOOR = '"bili:ref-floor"';
export const PINS = {
  [chunk('RHD2IKIY')]: ['25ed02397afc5c3cb966c39f35b7f456f1dcd0fe295348f841e75d9e61f9b3e1', '9ba8149a895c013498d32a3b9a17e3ea1e1777ef9f55fce785b0b06a6072c1ec'],
  [chunk('74GWUQYD')]: ['b80c2cf7b12032c21cff15350667774a494d866321af6cd036326f5051b6f8b8', 'e67504333096960b3e37617aad35512d0477466a287d32290daa788a2e6548e5'],
};

export function patchRefFloor(dist) {
  patchTree(dist, 'patch-ref-floor', PINS, (t) => {
    const z = t[chunk('RHD2IKIY')];
    // Replay projection and lazy SQLite recovery must not count the floor as a live reference.
    t[chunk('RHD2IKIY')] = replaceOnce(replaceOnce(z,
      'byRaw[r.rawId]=r.ref;if(r.ref!=="BLOCKED"&&byRef[r.ref]===void 0)',
      `byRaw[r.rawId]=r.ref;if(r.rawId!==${FLOOR}&&r.ref!=="BLOCKED"&&byRef[r.ref]===void 0)`),
      "COUNT(DISTINCT ref) FROM refs WHERE session_id = ? AND ref <> 'BLOCKED'",
      "COUNT(DISTINCT ref) FROM refs WHERE session_id = ? AND ref <> 'BLOCKED' AND raw_id <> 'bili:ref-floor'");
    // Fork reconciliation seeds from the child's forward keys; applyForkAdoption reserves the parent's high-water mark.
    t[chunk('74GWUQYD')] = replaceOnce(t[chunk('74GWUQYD')],
      'for(const raw of rawIds){const ref=parent.state.messageRefs.byRaw[raw];',
      `for(const raw of rawIds){if(raw===${FLOOR})continue;const ref=parent.state.messageRefs.byRaw[raw];`);
    return t;
  });
}

if (isMain(import.meta)) patchRefFloor(distArg('patch-ref-floor'));
