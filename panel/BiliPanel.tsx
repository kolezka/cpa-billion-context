import { useEffect, useRef, useState } from 'react';
import { useAuthStore } from '@/stores';
import { answerFrame } from './bridge';
import { fetchLogExport } from './log-export';
import { downloadBootstrap, downloadReceiver } from './downloads';
import { browserDeps, documentPreferences, embeddedBootstrap, handleControl, readPreferences, safeFragment } from './embedded-controls';

const channel = 'bili-panel-v2';
const preferenceKey = 'cliproxy.bili.language';
type Language = 'en' | 'zh-CN';
function isLanguage(value: unknown): value is Language { return value === 'en' || value === 'zh-CN'; }
let sessionLanguage: Language | null = null;
function readLanguage(): Language | null {
  try {
    const saved = localStorage.getItem(preferenceKey);
    if (isLanguage(saved)) return saved;
  } catch { /* Browser storage is optional. */ }
  return sessionLanguage;
}
const bootstrap = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; connect-src 'none'; form-action 'none'; base-uri 'none'"><script>
(() => {
  const ticket = 'BILI_DOCUMENT_NONCE';
  ${downloadBootstrap}
  // The opaque frame cannot use Web Storage. Expose only Bili's locale and view state, never parent storage.
  let language = 'BILI_DOCUMENT_LANGUAGE';
  ${embeddedBootstrap}
  // Bili reloads srcdoc immediately after saving. Let the parent recreate it with the chosen locale instead.
  document.addEventListener('click', event => {
    if (!(event.target instanceof Element) || !event.target.closest('#language-toggle')) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    window.localStorage.setItem('bili-language', document.documentElement.lang === 'en' ? 'zh-CN' : 'en');
  }, true);
  // Fragment links in srcdoc resolve against the parent document, not the Bili dashboard.
  document.addEventListener('click', event => {
    const href = event.target instanceof Element && event.target.closest('a')?.getAttribute('href');
    if (typeof href !== 'string' || !href.startsWith('#/')) return;
    event.preventDefault();
    location.hash = href;
  });
  window.fetch = (input, options = {}) => {
    const method = String(options.method || 'GET').toUpperCase();
    const body = options.body == null ? null : options.body;
    if (typeof body !== 'string' && body !== null) return Promise.resolve(new Response(JSON.stringify({error:'Bili panel request bodies must be JSON text.'}), {status:400}));
    const pipe = new MessageChannel();
    return new Promise(resolve => {pipe.port1.onmessage = e => {pipe.port1.close(); resolve(new Response([204,205,304].includes(e.data.status)?null:e.data.body,{status:e.data.status,headers:e.data.headers}));}; parent.postMessage({channel:'bili-panel-v2',ticket,method,target:String(input),body}, '*', [pipe.port2]);});
  };
})();</script>`;

export function BiliPanel({className}: {className: string}) {
  const apiBase = useAuthStore(s => s.apiBase);
  const key = useAuthStore(s => s.managementKey);
  const frame = useRef<HTMLIFrameElement>(null);
  const [html, setHtml] = useState('');
  const [error, setError] = useState('');
  useEffect(() => {
    const ac = new AbortController(); setHtml(''); setError('');
    const ticket = Array.from(crypto.getRandomValues(new Uint8Array(32)), b => b.toString(16).padStart(2,'0')).join('');
    let documentSource = '';
    const acceptDownload = downloadReceiver();
    function renderDocument(language: Language | null, fragment = '') {
      const script = bootstrap.replace('BILI_DOCUMENT_NONCE',ticket).replace('BILI_DOCUMENT_LANGUAGE',language || '')
        .replace('BILI_DOCUMENT_PREFERENCES', () => documentPreferences(readPreferences())).replace('BILI_DOCUMENT_FRAGMENT', () => safeFragment(fragment));
      setHtml(documentSource.replace(/<head>/i, () => '<head>' + script));
    }
    // Writes go to a separate protected route; the plugin allowlists each operation and body.
    async function call(method: string, target: string, body: string | null) {
      const base = new URL(apiBase, location.href);
      if (base.origin !== location.origin || !key) throw Error('Open the Management Center on the CLIProxyAPI origin and sign in.');
      const url = new URL('/v0/management/plugins/bili-executor/panel', base);
      const init: RequestInit = {headers:{Authorization:`Bearer ${key}`}, cache:'no-store', redirect:'error', signal:ac.signal};
      if (method === 'GET') url.searchParams.set('target', target);
      else Object.assign(init, {method:'POST', headers:{Authorization:`Bearer ${key}`, 'Content-Type':'application/json'}, body:JSON.stringify({method,target,body})});
      return fetchLogExport(url, init);
    }
    async function receive(e: MessageEvent) {
      if (!frame.current || e.source !== frame.current.contentWindow || e.origin !== 'null' || e.data?.channel !== channel || e.data.ticket !== ticket) return;
      if (e.ports.length === 0 && ('exportId' in e.data || 'exportName' in e.data)) { await acceptDownload(e.data); return; }
      if (e.data.preference === 'language' && e.ports.length === 0 && isLanguage(e.data.value)) {
        const next = e.data.value;
        sessionLanguage = next;
        try { localStorage.setItem(preferenceKey, next); } catch { /* Keep the choice in memory. */ }
        renderDocument(next, safeFragment(e.data.fragment));
        return;
      }
      if (await handleControl(e.data, e.ports, browserDeps())) return;
      if (e.ports.length !== 1) return;
      await answerFrame(e.data, e.ports[0], call, () => ac.signal.aborted);
    }
    window.addEventListener('message', receive);
    void (async () => {try {
      const r = await call('GET', '/__bili/', null); if (!r.ok) throw Error(`Bili: HTTP ${r.status}`);
      const doc = await r.text(); if (!/<head>/i.test(doc) || !/<title>billion-context<\/title>/i.test(doc)) throw Error('Unexpected Bili document');
      if (!ac.signal.aborted) { documentSource = doc; renderDocument(readLanguage()); }
    } catch (err) { if (!ac.signal.aborted) setError(String(err)); }})();
    return () => {ac.abort(); window.removeEventListener('message',receive);};
  }, [apiBase,key]);
  if (error) return <p role="alert">{error}</p>;
  return html ? <iframe className={className} ref={frame} style={{marginTop: 'var(--header-height, 80px)', height: 'calc(100% - var(--header-height, 80px))'}} title="Bili" sandbox="allow-scripts" referrerPolicy="no-referrer" srcDoc={html}/> : <p>Loading Bili…</p>;
}
