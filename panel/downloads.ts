// Keep file creation in the signed-in page. The opaque dashboard cannot navigate or download by itself.
const exportNames = {
  'sessrpt-md': /^billion-context-report-[A-Za-z0-9._-]+\.md$/,
  'sessrpt-png': /^billion-context-report-[A-Za-z0-9._-]+\.png$/,
  'blocks-dl': /^billion-context-blocks-[A-Za-z0-9._-]+\.md$/,
  'cacherpt-dl': /^billion-context-cacherpt-[A-Za-z0-9._-]+\.md$/,
  'handoff-dl': /^billion-context-handoff-[A-Za-z0-9._-]+\.md$/,
  'log-dl': /^billion-context-log\.txt$/,
  'log-dl-all': /^billion-context-full-log\.txt$/,
};
type ExportId = keyof typeof exportNames;
export const downloadBootstrap = `
  const exportIds = new Set(${JSON.stringify(Object.keys(exportNames))});
  const files = new Map();
  const createURL=URL.createObjectURL.bind(URL), revokeURL=URL.revokeObjectURL.bind(URL);
  URL.createObjectURL = object => {const url=createURL(object); if(object instanceof Blob) files.set(url,object); return url;};
  URL.revokeObjectURL = url => {files.delete(url);revokeURL(url);};
  document.addEventListener('click', event => {
    if (!(event.target instanceof Element)) return;
    const button=event.target.closest('button');
    const send=detail=>parent.postMessage({channel:'bili-panel-v2',ticket,...detail},'*');
    if(event.isTrusted && button && exportIds.has(button.id)) send({exportId:button.id});
    const anchor=event.target.closest('a[download]');
    if(anchor) {event.preventDefault(); const blob=files.get(anchor.href); if(blob) send({exportName:anchor.download,blob});}
  },true);
`;
export function downloadReceiver() {
  let pending: {id:ExportId; until:number}|undefined;
  return async (m:{exportId?:unknown;exportName?:unknown;blob?:unknown}) => {
    if(typeof m.exportId==='string') {
      pending=Object.prototype.hasOwnProperty.call(exportNames,m.exportId) && navigator.userActivation?.isActive ? {id:m.exportId as ExportId,until:Date.now()+(m.exportId==='log-dl-all'||m.exportId==='log-dl'?330000:30000)}:undefined;
      return;
    }
    const offer=pending; pending=undefined;
    const {blob,exportName:name}=m;
    if(!offer || Date.now()>offer.until || typeof name!=='string' || name.length>600 || !exportNames[offer.id].test(name) || !(blob instanceof Blob) || (!blob.size && offer.id!=='log-dl' && offer.id!=='log-dl-all')) return;
    const png=offer.id==='sessrpt-png';
    if(blob.size>(png?32:offer.id==='log-dl-all'||offer.id==='log-dl'?512:8)*1024*1024) return;
    const magic=png?new Uint8Array(await blob.slice(0,8).arrayBuffer()):[];
    if(png && (blob.type!=='image/png' || ![137,80,78,71,13,10,26,10].every((v,i)=>magic[i]===v))) return;
    const kind=png?'image/png':name.endsWith('.md')?'text/markdown;charset=utf-8':'text/plain;charset=utf-8';
    const url=URL.createObjectURL(blob.slice(0,blob.size,kind));const a=document.createElement('a');a.href=url;a.download=name;document.body.appendChild(a);a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(url),4000);
  };
}
