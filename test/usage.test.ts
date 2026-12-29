import assert from 'node:assert/strict';
import { test } from 'node:test';
import { anthropic } from '../src/anthropic.ts';
import type { Demand } from '../src/demand.ts';
import type { StreamReader } from '../src/format.ts';
import { openai } from '../src/openai.ts';

const demand: Demand = {
  textBytes: 0,
  images: 0,
  opaque: false,
  cacheWrites: 'short',
  maxTokens: 1,
  choices: 1,
};
const follow = (reader: StreamReader, events: (object | string)[]) =>
  events.map((event) => reader.read(typeof event === 'string' ? event : JSON.stringify(event)));

test('Claude: message_delta counts replace those of message_start, except where they are null', () => {
  const reader = anthropic.stream({});
  const start = {
    input_tokens: 2048,
    cache_read_input_tokens: 1800,
    cache_creation_input_tokens: 248,
    cache_creation: { ephemeral_5m_input_tokens: 148, ephemeral_1h_input_tokens: 100 },
    output_tokens: 1,
  };
  follow(reader, [{ type: 'message_start', message: { usage: start } }, { type: 'ping' }]);
  assert.equal(reader.complete, false);
  follow(reader, [
    { type: 'message_delta', usage: { output_tokens: 90, input_tokens: null } },
    { type: 'message_delta', usage: { output_tokens: 503 } },
    { type: 'message_stop' },
  ]);
  assert.equal(reader.complete, true);
  assert.deepEqual(anthropic.usage(reader.reported, demand), {
    input: 2048,
    cache_read: 1800,
    cache_write: 148,
    cache_write_long: 100,
    output: 503,
  });
});

test('Claude: cache writes without a breakdown cost what the request asked for', () => {
  const reported = { input_tokens: 1, output_tokens: 1, cache_creation_input_tokens: 9 };
  assert.equal(anthropic.usage(reported, demand)?.cache_write, 9);
  assert.equal(anthropic.usage(reported, { ...demand, cacheWrites: 'long' })?.cache_write_long, 9);
});

test('OpenAI: cached and cache-written tokens are part of prompt_tokens', () => {
  const reported = {
    prompt_tokens: 1000,
    completion_tokens: 50,
    prompt_tokens_details: { cached_tokens: 600, cache_write_tokens: 300 },
  };
  assert.deepEqual(openai.usage(reported, demand), {
    input: 100,
    cache_read: 600,
    cache_write: 300,
    cache_write_long: 0,
    output: 50,
  });
});

test('OpenAI: the usage chunk is requested always, and shown only to a client that asked for it', () => {
  const chunks = [
    { choices: [{ delta: { content: 'x' } }], usage: null },
    { choices: [], usage: { prompt_tokens: 1 } },
    '[DONE]',
  ];
  const silent = openai.stream({ stream: true });
  assert.deepEqual(follow(silent, chunks), [true, false, true]);
  assert.deepEqual([silent.complete, silent.reported], [true, { prompt_tokens: 1 }]);
  assert.deepEqual(follow(openai.stream({ stream_options: { include_usage: true } }), chunks), [
    true,
    true,
    true,
  ]);
  assert.deepEqual(openai.outgoing({ stream: true, stream_options: { include_obfuscation: false } }), {
    stream: true,
    stream_options: { include_obfuscation: false, include_usage: true },
  });
  assert.deepEqual(openai.outgoing({ model: 'm' }), { model: 'm' });
});

test('usage that makes no sense counts as missing', () => {
  for (const reported of [
    undefined,
    null,
    'x',
    [],
    {},
    { input_tokens: 5 },
    { input_tokens: -1, output_tokens: 1 },
    { input_tokens: 1.5, output_tokens: 1 },
    { input_tokens: '5', output_tokens: 1 },
    {
      input_tokens: 1,
      output_tokens: 1,
      cache_creation_input_tokens: 1,
      cache_creation: { ephemeral_1h_input_tokens: 2 },
    },
  ]) {
    assert.equal(anthropic.usage(reported, demand), undefined, JSON.stringify(reported));
  }
  const tooMuchCached = {
    prompt_tokens: 1,
    completion_tokens: 1,
    prompt_tokens_details: { cached_tokens: 2 },
  };
  assert.equal(openai.usage(tooMuchCached, demand), undefined);
});

test('events that are not JSON are passed on and ignored', () => {
  for (const reader of [anthropic.stream({}), openai.stream({})]) {
    assert.deepEqual(follow(reader, ['', 'keep-alive', '[1]', '{"type":"new_event"}']), [
      true,
      true,
      true,
      true,
    ]);
    assert.equal(reader.complete, false);
  }
});

test('a beta is let through only when its effect on the cost is known', () => {
  const headers = (beta: string) =>
    anthropic.headers('k', { 'anthropic-beta': beta, 'anthropic-version': 'v' });
  assert.deepEqual(headers('thinking-binding-controls-2026-08-01'), {
    'x-api-key': 'k',
    'anthropic-version': 'v',
    'anthropic-beta': 'thinking-binding-controls-2026-08-01',
  });
  for (const beta of [
    'fast-mode-2026-02-01',
    ',fast-mode-2026-02-01',
    'thinking-binding-controls-2026-08-01, x',
  ]) {
    assert.throws(() => headers(beta), /is not supported: a beta can change what a request costs/, beta);
  }
});
