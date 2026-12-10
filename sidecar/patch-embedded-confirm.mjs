import {chunk, distArg, isMain, patchTree} from './patch-lib.mjs';

// The dashboard HTML is a template string in the server chunk.
const SERVER = 'KKNVCWT4';
export const PINS = {
  [chunk(SERVER)]: ['fd7623940d3d10cf846cfb97a9ad59f33c9668c4920222003edb1d4d2b0d4068', '2043be425b64a60bef2184421c5e43b0a3013ab8737c63c73820231ca7df0cbb'],
};

// This function is embedded in Bili's browser bundle. Keep it self-contained.
export async function confirmDashboardAction(message) {
  if (self === top) return window.confirm(message);
  const dialog = document.createElement('dialog');
  if (typeof dialog.showModal !== 'function') return false;
  const label = document.createElement('p');
  label.textContent = message;
  const cancel = document.createElement('button'), accept = document.createElement('button');
  const chinese = document.documentElement.lang === 'zh-CN';
  cancel.textContent = chinese ? '取消' : 'Cancel';
  accept.textContent = chinese ? '确认' : 'Confirm';
  cancel.type = accept.type = 'button';
  dialog.append(label, cancel, accept);
  document.body.append(dialog);
  return new Promise(resolve => {
    let approved = false;
    dialog.addEventListener('close', () => { dialog.remove(); resolve(approved); }, {once:true});
    cancel.addEventListener('click', () => dialog.close());
    accept.addEventListener('click', () => { approved = true; dialog.close(); });
    try { dialog.showModal(); cancel.focus(); } catch { dialog.remove(); resolve(false); }
  });
}

export function patchEmbeddedConfirm(source) {
  const anchor = '    function t(key, vars) {';
  const marker = '    ' + confirmDashboardAction.toString() + '\n' + anchor;
  const pairs = [
    [anchor, marker],
    ['return packUserDir !== "" && String(packSources[name] || "").startsWith(packUserDir);',
     'return packUserDir !== "" && String(packSources[name] || "") === "file:" + packUserDir + name + ".json";'],
    ['!window.confirm(t("up.rollback_confirm", { v: version }))', '!(await confirmDashboardAction(t("up.rollback_confirm", { v: version })))'],
    ['typeof confirm === "function" && !confirm(t("cfg.q_pack_confirm_del", { name }))', '!(await confirmDashboardAction(t("cfg.q_pack_confirm_del", { name })))'],
    ['() => { if (confirm(t("summary.key_delete") + "?")) saveKey(del, null); }', 'async () => { if (await confirmDashboardAction(t("summary.key_delete") + "?")) await saveKey(del, null); }'],
  ];
  if (pairs.every(([,after]) => source.split(after).length === 2)) return source;
  for (const [before,after] of pairs) {
    if (source.split(before).length !== 2 || source.includes(after)) throw Error('Unexpected Bili dashboard version: confirmation patch does not match');
    source = source.replace(before, () => after);
  }
  return source;
}

export function patchEmbeddedConfirmTree(dist) {
  patchTree(dist, 'patch-embedded-confirm', PINS, (t) => {
    const out = patchEmbeddedConfirm(t[chunk(SERVER)]);
    if (out === t[chunk(SERVER)]) throw Error('chunk already carries the confirmation patch');
    t[chunk(SERVER)] = out;
    return t;
  });
}

if (isMain(import.meta)) patchEmbeddedConfirmTree(distArg('patch-embedded-confirm'));
