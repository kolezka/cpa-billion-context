import { expect, test } from 'bun:test';
import { answerFrame } from './bridge';

function fakePort() {
  const sent: {status: number; body: string}[] = [];
  let closed = false;
  return {sent, closed: () => closed, port: {postMessage: (m: {status: number; body: string}) => sent.push(m), close: () => { closed = true; }}};
}

const ok = async () => ({status: 200, text: async () => '{"ok":true}'});

test('a trusted frame gets a bounded JSON error for every rejected request', async () => {
  const cases: [unknown, number][] = [
    [{method: 'put', target: '/__bili/config', body: '{}'}, 400],
    [{method: 42, target: '/__bili/config', body: null}, 400],
    [{method: 'POST', target: 'https://evil.invalid/', body: null}, 400],
    [{method: 'POST', target: 7, body: null}, 400],
    [{method: 'GET', target: '/__bili/' + 'a'.repeat(8192), body: null}, 413],
    [{method: 'PUT', target: '/__bili/config', body: {passthrough: null}}, 400],
    [{method: 'GET', target: '/__bili/config', body: 'x'}, 400],
    [{method: 'PUT', target: '/__bili/config', body: 'x'.repeat(65537)}, 413],
  ];
  for (const [data, status] of cases) {
    const p = fakePort();
    let called = false;
    await answerFrame(data as any, p.port, async (...a) => { called = true; return ok(); }, () => false);
    expect(called).toBe(false);
    expect(p.sent.length).toBe(1);
    expect(p.sent[0].status).toBe(status);
    expect(typeof JSON.parse(p.sent[0].body).error).toBe('string');
    expect(p.closed()).toBe(true);
  }
});

test('valid requests are forwarded and answered once', async () => {
  const p = fakePort();
  const calls: unknown[] = [];
  await answerFrame({method: 'PUT', target: '/__bili/config', body: '{"passthrough":null}'}, p.port, async (...a) => { calls.push(a); return ok(); }, () => false);
  expect(calls).toEqual([['PUT', '/__bili/config', '{"passthrough":null}']]);
  expect(p.sent).toEqual([{status: 200, body: '{"ok":true}'}]);
  expect(p.closed()).toBe(true);
});

test('a failed host call still answers the frame', async () => {
  const p = fakePort();
  await answerFrame({method: 'GET', target: '/__bili/overview'}, p.port, async () => { throw Error('down'); }, () => false);
  expect(p.sent.length).toBe(1);
  expect(p.sent[0].status).toBe(502);
  expect(p.closed()).toBe(true);
});
