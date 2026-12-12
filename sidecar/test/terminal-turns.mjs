import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';

const entry = resolve(process.argv[2]);
const nonce = randomBytes(32).toString('hex');

function reply(kind, n) {
  const tool = kind.startsWith('missing') || kind === 'localTool';
  const block = tool ? { type: 'tool_use', id: `tool_${n}`, name: kind === 'localTool' ? 'lookup' : 'decompress', input: {} }
    : kind === 'thought' ? { type: 'thinking', thinking: '' } : { type: 'text', text: '' };
  const delta = tool ? { type: 'input_json_delta', partial_json: JSON.stringify(kind === 'localTool' ? {} : { blockId: kind === 'missingOther' ? 'b1234' : 'b9999', full: kind === 'missingFull' }) }
    : kind === 'thought' ? { type: 'thinking_delta', thinking: 'fixture' } : { type: 'text_delta', text: 'FIXTURE_OK' };
  const events = [
    { type: 'message_start', message: { id: `msg_${n}`, type: 'message', role: 'assistant', model: 'fixture', content: [], stop_reason: null, usage: { input_tokens: 80, output_tokens: 0 } } },
    { type: 'content_block_start', index: 0, content_block: block },
    { type: 'content_block_delta', index: 0, delta },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: tool ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 4 } },
    { type: 'message_stop' },
  ];
  return events.map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join('');
}

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}

test('terminal Messages outcomes through the paired sidecar', async t => {
  const home = await mkdtemp(join(tmpdir(), 'bili-terminal-turns-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  let script, calls;
  const provider = createServer(async (req, res) => {
    for await (const _ of req) { /* drain the request */ }
    calls.push(req.headers['x-cpa-bili-turn']);
    res.writeHead(200, { 'Content-Type': 'text/event-stream' }).end(reply(script[calls.length - 1] ?? 'text', calls.length));
  });
  const upstream = `http://127.0.0.1:${await listen(provider)}`;
  t.after(() => new Promise(done => provider.close(done)));
  const reservation = createServer();
  const port = await listen(reservation);
  await new Promise(done => reservation.close(done));
  const origin = `http://127.0.0.1:${port}`;
  await mkdir(join(home, 'billion-context'));
  await writeFile(join(home, 'billion-context/models-dev.json'), JSON.stringify({ models: { fixture: { id: 'fixture' } }, costs: {} }));
  await writeFile(join(home, 'bili.json'), '{}');
  const child = spawn(process.execPath, [entry, 'start', '--port', String(port), '--no-auto-update'], {
    env: { PATH: process.env.PATH, HOME: home, XDG_STATE_HOME: home, XDG_DATA_HOME: home, XDG_CACHE_HOME: home, XDG_CONFIG_HOME: home, XDG_RUNTIME_DIR: home, TMPDIR: home, ACP_HOST: '127.0.0.1', ACP_AUTO_UPDATE: '0', BILI_CONFIG_FILE: join(home, 'bili.json'), BILI_SQLITE_AUTO_DOWNLOAD: '0', BILI_RELEASE_NOTES_CHECK: '0', BILI_ADVISORY_CHECK: '0' }, stdio: 'ignore',
  });
  const closed = once(child, 'close');
  t.after(async () => { child.kill(); const timer = setTimeout(() => child.kill('SIGKILL'), 3500); try { await closed; } finally { clearTimeout(timer); } });
  let ready = false;
  for (let i = 0; i < 200 && child.exitCode === null; i++) {
    try { ready = (await (await fetch(origin + '/__bili/health')).json()).ok === true; } catch (e) { if (e.cause?.code !== 'ECONNREFUSED') throw e; }
    if (ready) break;
    await wait(100);
  }
  assert.ok(ready, 'Bili must be running before testing terminal events');
  for (const [name, steps, header, want, reason] of [
    ['empty retry', ['thought', 'thought'], nonce, 'error', /empty|no visible/i],
    ['identical decompress failure', ['missing', 'missing'], nonce, 'error', /decompress/i],
    ['same failure with different arguments', ['missing', 'missingFull'], nonce, 'error', /decompress/i],
    ['empty turn recovers', ['thought', 'text'], nonce, 'text'],
    ['decompress recovers', ['missing', 'text'], nonce, 'text'],
    ['different decompression failures still allow recovery', ['missing', 'missingOther', 'text'], nonce, 'text'],
    ['client tool after retry', ['thought', 'localTool'], nonce, 'tool_use'],
    ['ordinary sidecar route', ['thought', 'thought'], undefined, 'end_turn'],
    ['ordinary decompress recovery', ['missing', 'missingFull', 'text'], undefined, 'text'],
  ]) await t.test(name, async () => {
    script = steps; calls = [];
    const r = await fetch(`${origin}/bili/anthropic/${upstream}/v1/messages`, {
      method: 'POST', signal: AbortSignal.timeout(20000),
      headers: { 'content-type': 'application/json', 'anthropic-version': '2023-06-01', 'x-claude-code-session-id': randomUUID(), ...(header && { 'x-cpa-bili-turn': header }) },
      body: JSON.stringify({ model: 'fixture', stream: true, max_tokens: 512, messages: [{ role: 'user', content: 'Use the requested fixture.' }], tools: [{ name: 'lookup', description: 'fixture client tool', input_schema: { type: 'object', properties: {} } }] }),
    });
    assert.equal(r.status, 200);
    const events = (await r.text()).split('\n').filter(l => l.startsWith('data: ')).map(l => JSON.parse(l.slice(6)));
    assert.ok(calls.every(h => h === header), 'unexpected callback identity');
    assert.equal(calls.length, steps.length, 'forwarded requests on this route');
    if (want === 'error') {
      assert.equal(events.at(-1)?.type, 'error');
      assert.match(events.at(-1).error.message, reason);
      assert.ok(!events.some(e => e.type === 'message_stop'));
    } else {
      assert.equal(events.at(-1)?.type, 'message_stop');
      assert.equal(events.findLast(e => e.type === 'message_delta')?.delta.stop_reason, want === 'tool_use' ? 'tool_use' : 'end_turn');
      if (want === 'text') assert.ok(events.some(e => e.delta?.text?.includes('FIXTURE_OK')));
      if (want === 'tool_use') assert.ok(events.some(e => e.content_block?.name === 'lookup'));
    }
  });
});
