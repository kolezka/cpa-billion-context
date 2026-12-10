export type FramePort = {postMessage(message: {status: number; body: string | Blob; headers?:Record<string,string>}): void; close(): void};
export type PanelCall = (method: string, target: string, body: string | null) => Promise<{status: number; text(): Promise<string>; blob?(): Promise<Blob>; headers?: Headers}>;

const maxTargetLength = 8192;
const maxBodyLength = 65536;

// Call only after the frame source, origin, channel and nonce checks pass: every request then gets one reply,
// so the frame's fetch shim never hangs. The plugin repeats all checks on the server.
export async function answerFrame(data: {method?: unknown; target?: unknown; body?: unknown}, port: FramePort, call: PanelCall, aborted: () => boolean) {
  const reply = (status: number, body: string | Blob, headers?:Record<string,string>) => { if (!aborted()) port.postMessage(headers?{status,body,headers}:{status,body}); port.close(); };
  const fail = (status: number, error: string) => reply(status, JSON.stringify({error}));
  const {method, target} = data;
  const body = data.body ?? null;
  if (typeof method !== 'string' || !/^[A-Z]{3,7}$/.test(method)) return fail(400, 'Unsupported panel method');
  if (typeof target !== 'string' || !target.startsWith('/__bili/')) return fail(400, 'Unsupported panel target');
  if (target.length > maxTargetLength) return fail(413, 'Panel target is too long');
  if (body !== null && typeof body !== 'string') return fail(400, 'Panel action body must be text');
  if (body !== null && method === 'GET') return fail(400, 'Panel reads take no body');
  if (body !== null && body.length > maxBodyLength) return fail(413, 'Panel action is too large');
  try {
    const r = await call(method, target, body);
    if (method === 'GET' && target.startsWith('/__bili/logs?') && new URLSearchParams(target.slice(target.indexOf('?') + 1)).get('raw') === '1' && r.status === 200 && r.blob) {
      const n=r.headers?.get('x-bili-log-incomplete');
      return reply(r.status, await r.blob(), n && /^[1-9][0-9]{0,8}$/.test(n) ? {'x-bili-log-incomplete':n} : undefined);
    }
    return reply(r.status, await r.text());
  } catch {
    return fail(502, 'Bili unavailable');
  }
}
