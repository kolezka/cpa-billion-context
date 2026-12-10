// Client-side controls for the opaque Bili frame: UI preferences, language links, copy and external links.
// The frame has no storage, clipboard or popup rights. The parent grants each one narrowly.

type Scope = 'local' | 'session';
type Store = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
export type Preferences = Record<Scope, Record<string, string>>;

const printable = /^[^\u0000-\u001f\u007f]{1,300}$/;
function parse(value: string): unknown { try { return JSON.parse(value); } catch { return undefined; } }
// Only Bili's own view state. The values mirror what native Bili writes; nothing here carries auth or content.
const specs: Record<string, {scope: Scope; valid(value: string): boolean}> = {
  'bili-alert-dismissed': {scope: 'local', valid: value => {
    const list = parse(value);
    return Array.isArray(list) && list.length <= 64 && list.every(item => typeof item === 'string' && printable.test(item));
  }},
  biliConflictDismiss: {scope: 'local', valid: value => {
    const saved = parse(value);
    if (!saved || typeof saved !== 'object' || Array.isArray(saved)) return false;
    const keys = Object.keys(saved).sort();
    return keys.join() === 'at,events,lastAt' && keys.every(key => Number.isFinite((saved as Record<string, unknown>)[key]));
  }},
  'bili-tree-mode': {scope: 'session', valid: value => value === 'tree' || value === 'list'},
  'bili-det-pane': {scope: 'session', valid: value => value === 'overview' || value === 'blocks' || value === 'handoff'},
};
const storageKey = (name: string) => 'cliproxy.bili.pref.' + name;
const memory: Preferences = {local: {}, session: {}};

function stores(): Record<Scope, Store | null> {
  const get = (scope: Scope) => { try { return scope === 'local' ? window.localStorage : window.sessionStorage; } catch { return null; } };
  return {local: get('local'), session: get('session')};
}

export function readPreferences(from: Record<Scope, Store | null> = stores()): Preferences {
  const out: Preferences = {local: {...memory.local}, session: {...memory.session}};
  for (const [name, spec] of Object.entries(specs)) {
    let value: string | null = null;
    try { value = from[spec.scope]?.getItem(storageKey(name)) ?? null; } catch { /* Keep the in-memory value. */ }
    if (value !== null && spec.valid(value)) out[spec.scope][name] = value;
  }
  return out;
}

// Returns false for any name, scope or value native Bili would not write.
export function storePreference(name: unknown, scope: unknown, value: unknown, to: Record<Scope, Store | null> = stores()): boolean {
  if (typeof name !== 'string' || !Object.prototype.hasOwnProperty.call(specs, name)) return false;
  const spec = specs[name];
  if (scope !== spec.scope || (value !== null && (typeof value !== 'string' || !spec.valid(value)))) return false;
  if (value === null) delete memory[spec.scope][name]; else memory[spec.scope][name] = value;
  try {
    if (value === null) to[spec.scope]?.removeItem(storageKey(name)); else to[spec.scope]?.setItem(storageKey(name), value);
  } catch { /* The choice lasts for this page only. */ }
  return true;
}

// Fragments stay inside the frame router. The character set also keeps them inert in a script string.
export function safeFragment(value: unknown): string {
  return typeof value === 'string' && /^#\/[A-Za-z0-9._~%!*+,;=:@/-]{0,512}$/.test(value) ? value : '';
}

const repository = '/ranxianglei/billion-context';
// Exactly the GitHub pages native Bili links to. Markdown and blog content cannot widen this.
export function externalTarget(value: unknown): {url: string; diagnostics: number} | null {
  let url: URL;
  try { url = new URL(String(value)); } catch { return null; }
  if (url.protocol !== 'https:' || url.hostname !== 'github.com' || url.port || url.username || url.password) return null;
  const rest = url.pathname.startsWith(repository) ? url.pathname.slice(repository.length) : null;
  if (rest === null) return null;
  if (rest === '/issues/new') {
    if (url.hash || [...url.searchParams.keys()].some(key => key !== 'title' && key !== 'body' && key !== 'labels')) return null;
    return {url: url.href, diagnostics: url.search.length};
  }
  const page = rest === '' || rest === '/' || rest === '/releases' || /^\/discussions\/[1-9][0-9]{0,8}$/.test(rest) || /^\/blob\/master\/docs\/[A-Za-z0-9._-]+\.md$/.test(rest);
  if (!page || url.search || (url.hash && !/^#[A-Za-z0-9_-]{1,100}$/.test(url.hash))) return null;
  return {url: url.href, diagnostics: 0};
}

export type ControlDeps = {
  confirm(message: string): boolean;
  alert(message: string): void;
  open(url: string): void;
  writeClipboard(text: string): Promise<void>;
  activated(): boolean;
  store?: Record<Scope, Store | null>;
};

export const browserDeps = (): ControlDeps => ({
  confirm: message => window.confirm(message),
  alert: message => window.alert(message),
  open: url => { window.open(url, '_blank', 'noopener,noreferrer'); },
  writeClipboard: text => navigator.clipboard.writeText(text),
  activated: () => navigator.userActivation?.isActive !== false,
});

const maxCopy = 4 * 1024 * 1024;
// Handles one verified frame message. Returns true when the message was a control message.
export async function handleControl(data: Record<string, unknown>, ports: readonly MessagePort[], deps: ControlDeps): Promise<boolean> {
  if ('copy' in data) {
    if (ports.length !== 1) return true;
    const reply = (ok: boolean, error?: string) => { ports[0].postMessage(ok ? {ok} : {ok, error}); ports[0].close(); };
    if (typeof data.copy !== 'string' || data.copy.length > maxCopy) { reply(false, 'Copy text is invalid or too large.'); return true; }
    if (!deps.activated()) { reply(false, 'Copy needs a click in the panel.'); return true; }
    try { await deps.writeClipboard(data.copy); reply(true); } catch (err) {
      const error = 'Copy failed: ' + (err instanceof Error ? err.message : String(err));
      reply(false, error); deps.alert(error);
    }
    return true;
  }
  if (ports.length !== 0) return false;
  if ('open' in data) {
    const target = externalTarget(data.open);
    if (!target) { deps.alert('The Bili panel only opens billion-context pages on GitHub. This link was blocked.'); return true; }
    const note = target.diagnostics
      ? `\n\nThe address contains about ${target.diagnostics} characters of Bili diagnostics. GitHub receives them when the page opens. Nothing is posted until you submit the issue.`
      : '';
    if (deps.confirm(`Open this page in a new tab?\n\n${target.url.length > 200 ? target.url.slice(0, 200) + '…' : target.url}${note}`)) deps.open(target.url);
    return true;
  }
  if ('preference' in data && data.preference !== 'language') {
    storePreference(data.preference, data.scope, data.value, deps.store);
    return true;
  }
  return false;
}

// Runs inside the frame bootstrap. It expects `ticket` and `language` in scope.
export const embeddedBootstrap = `
  const prefs = BILI_DOCUMENT_PREFERENCES;
  const allowed = {local: ['bili-alert-dismissed', 'biliConflictDismiss'], session: ['bili-tree-mode', 'bili-det-pane']};
  function post(message, transfer) { parent.postMessage(Object.assign({channel:'bili-panel-v2', ticket}, message), '*', transfer || []); }
  function requestLanguage(value, fragment) { language = value; post({preference:'language', value, fragment}); }
  function storage(scope) {
    const values = prefs[scope];
    return Object.freeze({
      getItem(name) {
        if (scope === 'local' && name === 'bili-language') return language || null;
        return Object.prototype.hasOwnProperty.call(values, name) ? values[name] : null;
      },
      setItem(name, value) {
        value = String(value);
        if (scope === 'local' && name === 'bili-language') { if (value === 'en' || value === 'zh-CN') requestLanguage(value, location.hash); return; }
        if (allowed[scope].indexOf(name) < 0) return;
        values[name] = value; post({preference:name, scope, value});
      },
      removeItem(name) {
        if (allowed[scope].indexOf(name) < 0) return;
        delete values[name]; post({preference:name, scope, value:null});
      },
      clear() {}, key() { return null; }, get length() { return 0; },
    });
  }
  Object.defineProperty(window, 'localStorage', {value: storage('local')});
  Object.defineProperty(window, 'sessionStorage', {value: storage('session')});
  const fragment = 'BILI_DOCUMENT_FRAGMENT';
  // srcdoc URLs resolve against the opaque parent, so replaceState throws; a fragment navigation stays in this document.
  if (fragment) location.hash = fragment;
  // Write only, through the parent. There is no read path.
  Object.defineProperty(navigator, 'clipboard', {value: Object.freeze({writeText(text) {
    return new Promise((resolve, reject) => {
      const pipe = new MessageChannel();
      pipe.port1.onmessage = e => { pipe.port1.close(); if (e.data && e.data.ok === true) resolve(); else reject(new Error((e.data && e.data.error) || 'Copy failed')); };
      post({copy: String(text)}, [pipe.port2]);
    });
  }})});
  // Native Bili falls back to execCommand and then reports success either way. Keep one honest path.
  const execCommand = document.execCommand.bind(document);
  document.execCommand = (command, ...rest) => String(command).toLowerCase() === 'copy' ? false : execCommand(command, ...rest);
  document.addEventListener('click', event => {
    const link = event.target instanceof Element ? event.target.closest('a[href]') : null;
    if (!link) return;
    const href = link.getAttribute('href') || '';
    // Blog EN and Chinese links are ?lang= pins. In srcdoc they would navigate to the parent page.
    const pin = /^\\?lang=(en|zh|zh-CN)(#\\/blog\\/[^#?\\s]*)$/.exec(href);
    if (pin) { event.preventDefault(); event.stopImmediatePropagation(); requestLanguage(pin[1] === 'en' ? 'en' : 'zh-CN', pin[2]); return; }
    if (/^https?:/i.test(href)) { event.preventDefault(); event.stopImmediatePropagation(); post({open: href}); }
  }, true);
`;

export function documentPreferences(prefs: Preferences): string {
  // Embedded in a script: escape "<" so stored text cannot close the element.
  return JSON.stringify(prefs).replace(/</g, '\\u003c');
}
