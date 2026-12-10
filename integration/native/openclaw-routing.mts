import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';

import { runCodex, writeCodexReply } from './codex-prefixed-route.mts';

const [hostBin, pluginDir, biliPackage] = process.argv
  .slice(2)
  .map((arg) => resolve(arg));
assert.ok(
  biliPackage,
  'usage: openclaw-routing.mts HOST PLUGIN_DIR BILI_PACKAGE',
);
const home = await mkdtemp(join(tmpdir(), 'bc-openclaw-'));
const env = {
  PATH: process.env.PATH,
  HOME: home,
  XDG_STATE_HOME: join(home, 'state'),
  XDG_CACHE_HOME: join(home, 'cache'),
  XDG_CONFIG_HOME: join(home, 'config'),
  XDG_DATA_HOME: join(home, 'data'),
};
const translatedMessages = process.argv[5] === 'anthropic-from-openai';
const translatedResponses = process.argv[5] === 'anthropic-from-responses';
const nativeAnthropic = process.argv[5] === 'anthropic';
const anthropic = nativeAnthropic || translatedMessages || translatedResponses;
const model = nativeAnthropic ? 'opus-5.5' : 'gpt-fixture';
const codex = process.env.PARITY_CODEX_BIN;
assert.ok(
  !codex || (!anthropic && !process.env.PARITY_CLAUDE_BIN),
  'select one client and protocol',
);
const endpoint = anthropic
  ? '/v1/messages'
  : codex
    ? '/v1/responses'
    : '/v1/chat/completions';
const providerEndpoint = translatedResponses ? '/v1/responses' : translatedMessages ? '/v1/chat/completions' : endpoint;
const api = anthropic ? 'anthropic-messages' : 'openai-completions';
const received: string[] = [];
const accountProbe = process.env.PARITY_CALLBACK_KEY_ACCOUNTING === '1';
const providerCredentials = new Set<string>();
const provider = createServer(async (req, res) => {
  if (accountProbe) {
    const credential = req.headers['x-api-key'] ?? req.headers.authorization;
    assert.ok(credential === 'fixture-upstream' || credential === 'Bearer fixture-upstream');
    providerCredentials.add(credential);
  }
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk);
  received.push(
    `${req.url?.split('?')[0]}:${JSON.parse(Buffer.concat(chunks).toString()).model}`,
  );
  if (codex || translatedResponses) return writeCodexReply(res, model);
  if (nativeAnthropic) {
    const events = [
      {
        type: 'message_start',
        message: {
          id: 'msg_fixture',
          type: 'message',
          role: 'assistant',
          model,
          content: [],
          usage: accountProbe ? {input_tokens:170, cache_read_input_tokens:12,cache_creation_input_tokens:8,output_tokens:0} : { input_tokens: 1, output_tokens: 0 },
        },
      },
      {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'text', text: '' },
      },
      {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'text_delta', text: 'ok' },
      },
      { type: 'content_block_stop', index: 0 },
      {
        type: 'message_delta',
        delta: { stop_reason: 'end_turn' },
        usage: { output_tokens: 1 },
      },
      { type: 'message_stop' },
    ];
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(
      events
        .map(
          (event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`,
        )
        .join(''),
    );
    return;
  }
  const frame = {
    id: 'fixture',
    object: 'chat.completion.chunk',
    model,
    choices: [
      {
        index: 0,
        delta: { role: 'assistant', content: 'ok' },
        finish_reason: 'stop',
      },
    ],
  };
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.end(`data: ${JSON.stringify(frame)}\n\ndata: [DONE]\n\n`);
});
async function listen(server: Server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return address.port;
}
async function vacantPort() {
  const server = createServer();
  const port = await listen(server);
  await new Promise<void>((done, fail) =>
    server.close((err) => (err ? fail(err) : done())),
  );
  return port;
}
async function ready(check: () => Promise<boolean>) {
  const until = Date.now() + 15000;
  while (!(await check().catch(() => false))) {
    assert.ok(Date.now() < until, `startup timeout: ${home}`);
    await delay(100);
  }
}
const cleanup: (() => Promise<void>)[] = [];
function launch(bin: string, args: string[], extra: NodeJS.ProcessEnv = {}) {
  const child = spawn(bin, args, {
    cwd: home,
    env: { ...env, ...extra },
    stdio: 'ignore',
  });
  const closed = once(child, 'close');
  cleanup.unshift(async () => {
    child.kill();
    const force = setTimeout(() => child.kill('SIGKILL'), 2000);
    try {
      await closed;
    } finally {
      clearTimeout(force);
    }
  });
}
try {
  const providerPort = await listen(provider);
  const sidecarPort = await vacantPort();
  const sidecar = `http://127.0.0.1:${sidecarPort}`;
  launch(process.execPath, [
    join(biliPackage, 'dist/index.js'),
    'start',
    '--port',
    String(sidecarPort),
    '--no-auto-update',
  ]);
  await ready(async () => (await fetch(`${sidecar}/__bili/health`)).ok);
  const port = await vacantPort();
  const baseUrl = `http://127.0.0.1:${port}/v1`;
  const authDir = join(home, 'auth');
  await mkdir(authDir);
  await writeFile(
    join(authDir, 'bili.json'),
    JSON.stringify({ type: 'bili-executor', email: 'fixture@example.invalid' }),
  );
  const config = {
    'config-version': 8,
    server: { host: '127.0.0.1', port, discovery: { enabled: false } },
    management: { 'disable-control-panel': true },
    oauth: { 'auth-dir': authDir },
    access: { 'api-keys': ['fixture-client'] },
    'api-keys': {
      [nativeAnthropic ? 'claude' : codex || translatedResponses ? 'codex' : 'openai-compatibility']: [
        {
          name: 'fixture-provider',
          'base-url': `http://127.0.0.1:${providerPort}${nativeAnthropic ? '' : '/v1'}`,
          keys: [{ 'api-key': 'fixture-upstream' }],
          models: [{ name: model }],
        },
      ],
    },
    plugins: {
      enabled: true,
      dir: pluginDir,
      configs: { 'bili-executor': { enabled: true } },
    },
  };
  const path = join(home, 'host.yaml');
  await writeFile(path, JSON.stringify(config));
  launch(hostBin, ['-local-model', '-config', path], {
    BILI_EXPERIMENTAL_RESPONSES: codex ? '1' : '0',
    BILI_EXPERIMENTAL_RESPONSES_STREAM: codex ? '1' : '0',
    BILI_EXPERIMENTAL_MESSAGES_JSON: '1',
    BILI_EXPERIMENTAL_MESSAGES_STREAM: '1',
    BILI_SIDECAR_URL: sidecar,
    BILI_CALLER_SCOPE:
      '4bc4225375004b0b779a820c24e3452a714cb86940ee61ae3b76182b97f25b1c',
  });
  await ready(async () => {
    const list = await (
      await fetch(`${baseUrl}/models`, {
        headers: { authorization: 'Bearer fixture-client' },
      })
    ).json();
    const ids = list.data.map((entry: { id: string }) => entry.id);
    return ids.includes(model) && ids.includes(`bc/${model}`);
  });
  async function sidecarForwards() {
    const log = await readFile(
      join(env.XDG_STATE_HOME, 'billion-context/bili.log'),
      'utf8',
    );
    return log
      .split('\n')
      .filter(
        (line) => line.includes('forward POST →') && line.includes(endpoint),
      ).length;
  }
  if (accountProbe) {
    assert.ok(nativeAnthropic);
    const messages: { role: string; content: string }[] = [];
    for (let turn = 0; turn < 4; turn++) {
      messages.push({role:'user', content:`Fixture accounting question ${turn}`});
      const reply = await fetch(`http://127.0.0.1:${port}/v1/messages`, {
        method:'POST', headers:{'content-type':'application/json','x-api-key':'fixture-client','anthropic-version':'2023-06-01'},
        body:JSON.stringify({model:`bc/${model}`,stream:true,max_tokens:512,messages,
          metadata:{user_id:JSON.stringify({device_id:'fixture-device',account_uuid:'',session_id:'1c8bd730-7765-44b2-bead-bea56bc99c21'})}}),
      });
      assert.equal(reply.status, 200);
      const body=await reply.text();
      assert.ok(body.includes('event: message_stop') && body.includes('"text":"ok"'));
      messages.push({role:'assistant',content:'ok'});
    }
    assert.equal(providerCredentials.size, 1);
    assert.equal(received.length,4);
    assert.equal(await sidecarForwards(),4);
    const list=await fetch(`${sidecar}/__bili/sessions`); assert.equal(list.status,200);
    const {sessions}=await list.json(); assert.equal(sessions.length,1,'fixture needs four turns in the same session');
    const detail=await fetch(`${sidecar}/__bili/sessions/${encodeURIComponent(sessions[0].id)}/detail`);assert.equal(detail.status,200);
    const {ledger}=await detail.json(); const switches=ledger.keySwitches;
    const keySwitches=typeof switches==='number'?switches:switches?.count;assert.equal(typeof keySwitches,'number');
    const switchMetrics=Object.fromEntries(Object.entries(ledger).filter(([name]) => /switch/i.test(name)));
    console.log(JSON.stringify({model,turns:received.length,distinctProviderCredentials:providerCredentials.size,keySwitches,switchMetrics}));
    assert.equal(keySwitches,0,'per-turn callback must not be counted as a provider-key switch');
    assert.equal(ledger.upstreamSwitches.count,0,'temporary callback ports are not provider endpoints');
    assert.equal(ledger.keySwitches.missedTokens,0);
    assert.equal(ledger.upstreamSwitches.missedTokens,0);
  } else for (const id of [`bc/${model}`, model]) {
    const before = await sidecarForwards();
    const start = received.length;
    if (codex) {
      await runCodex(codex, home, baseUrl, id);
    } else if (process.env.PARITY_CLAUDE_BIN) {
      assert.ok(anthropic, 'Claude Code requires the anthropic fixture');
      const { stdout } = await promisify(execFile)(
        process.env.PARITY_CLAUDE_BIN,
        [
          '--bare',
          '-p',
          '--model',
          id,
          '--tools',
          '',
          '--strict-mcp-config',
          '--no-session-persistence',
          '--output-format',
          'json',
          'Reply ok.',
        ],
        {
          cwd: home,
          timeout: 40000,
          env: {
            ...env,
            CLAUDE_CONFIG_DIR: join(home, 'claude'),
            CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
            ANTHROPIC_API_KEY: 'fixture-client',
            ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`,
          },
        },
      );
      assert.equal(JSON.parse(stdout).result, 'ok');
    } else {
      const clientConfig = join(home, 'openclaw.json');
      await writeFile(
        clientConfig,
        JSON.stringify({
          agents: { defaults: { model: { primary: `cliproxyapi/${id}` } } },
          models: {
            providers: {
              cliproxyapi: {
                baseUrl: anthropic ? baseUrl.slice(0, -3) : baseUrl,
                apiKey: 'fixture-client',
                api,
                models: [{ id, name: id }],
              },
            },
          },
        }),
      );
      const { stdout } = await promisify(execFile)(
        'openclaw',
        [
          'models',
          'status',
          '--probe',
          '--probe-provider',
          'cliproxyapi',
          '--json',
        ],
        {
          env: {
            ...env,
            OPENCLAW_CONFIG_PATH: clientConfig,
            OPENCLAW_STATE_DIR: home,
          },
          timeout: 30000,
        },
      );
      const report = JSON.parse(stdout);
      assert.equal(
        report.auth.probes.results[0].status,
        'ok',
        JSON.stringify(report.auth.probes.results),
      );
    }
    assert.deepEqual(received.slice(start), [`${providerEndpoint}:${model}`]);
    const forwardedByBili = (await sidecarForwards()) - before;
    assert.equal(forwardedByBili, id === model ? 0 : 1);
    console.log({ id, providerModel: model, forwardedByBili });
  }
} finally {
  for (const stop of cleanup) await stop();
  provider.close();
}
