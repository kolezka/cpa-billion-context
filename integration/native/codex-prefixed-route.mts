import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import type { ServerResponse } from 'node:http';
import { resolve } from 'node:path';
import { promisify } from 'node:util';

const answer = 'Codex routing fixture reply';

export function writeCodexReply(res: ServerResponse, model: string) {
  const item = {
    type: 'message',
    id: 'msg_fixture',
    role: 'assistant',
    status: 'completed',
    content: [{ type: 'output_text', text: answer, annotations: [] }],
  };
  const response = {
    object: 'response',
    id: 'resp_fixture',
    model,
    status: 'in_progress',
    output: [],
  };
  const events = [
    { type: 'response.created', response },
    {
      type: 'response.output_item.added',
      output_index: 0,
      item: { ...item, status: 'in_progress', content: [] },
    },
    {
      type: 'response.output_text.delta',
      item_id: item.id,
      output_index: 0,
      content_index: 0,
      delta: answer,
    },
    { type: 'response.output_item.done', output_index: 0, item },
    {
      type: 'response.completed',
      response: {
        ...response,
        status: 'completed',
        output: [item],
        usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
      },
    },
  ];
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.end(
    events
      .map(
        (event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`,
      )
      .join(''),
  );
}

export async function runCodex(
  binary: string,
  home: string,
  baseUrl: string,
  model: string,
) {
  const result = promisify(execFile)(
    resolve(binary),
    [
      'exec',
      '-s',
      'read-only',
      '--skip-git-repo-check',
      '--json',
      '-m',
      model,
      '-c',
      'model_provider="fixture"',
      '-c',
      'model_providers.fixture.name="fixture"',
      '-c',
      `model_providers.fixture.base_url=${JSON.stringify(baseUrl)}`,
      '-c',
      'model_providers.fixture.wire_api="responses"',
      '-c',
      'model_providers.fixture.env_key="FIXTURE_KEY"',
      'Reply with the fixture answer.',
    ],
    {
      cwd: home,
      timeout: 40000,
      env: {
        PATH: process.env.PATH,
        HOME: home,
        CODEX_HOME: home,
        FIXTURE_KEY: 'fixture-client',
      },
    },
  );
  result.child.stdin?.end();
  const { stdout } = await result;
  assert.ok(stdout.trim(), 'Codex did not emit JSONL');
  const events = stdout
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  assert.ok(
    events.some(
      (event) =>
        event.type === 'item.completed' &&
        event.item?.type === 'agent_message' &&
        event.item.text === answer,
    ),
    'missing fixture answer',
  );
  assert.equal(events.at(-1)?.type, 'turn.completed');
}
