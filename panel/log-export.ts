// Keep the native stream in the plugin and pass bounded pages across the host ABI.
export async function fetchLogExport(url: URL, init: RequestInit): Promise<Response> {
  const original = url.searchParams.get('target');
  if (!original?.startsWith('/__bili/logs?')) return fetch(url, init);
  const query = new URLSearchParams(original.slice(original.indexOf('?') + 1));
  if (query.get('raw') !== '1') return fetch(url, init);
  const chunks: Blob[] = [];
  let size = 0, incomplete = 0, first = true;
  const part = new URL(url); part.searchParams.set('target', '/__bili/panel-log-export?' + query);
  for (;;) {
    const response = await fetch(part, init);
    // A mixed-version fleet may still use the old buffered route for small downloads.
    if (first && response.status === 400 && (await response.clone().text()) === 'Unsupported panel read') return fetch(url, init);
    first = false;
    if (!response.ok) return response;
    const page = await response.json();
    if (typeof page.data !== 'string' || page.data.length > 700000 || typeof page.next !== 'string' || !/^(?:[A-Z2-7]{26})?$/.test(page.next) || !Number.isSafeInteger(page.incomplete) || page.incomplete < 0) throw Error('Invalid Bili log page');
    const bytes = Uint8Array.from(atob(page.data), c => c.charCodeAt(0));
    size += bytes.length;
    if (size > 512*1024*1024 || (page.next && !bytes.length)) throw Error('Invalid log export size');
    chunks.push(new Blob([bytes])); incomplete = Math.max(incomplete, page.incomplete);
    if (!page.next) break;
    part.searchParams.set('target','/__bili/panel-log-export?cursor=' + encodeURIComponent(page.next));
  }
  return new Response(new Blob(chunks, {type:'text/plain;charset=utf-8'}), {headers:incomplete ? {'x-bili-log-incomplete':String(incomplete)} : {}});
}
