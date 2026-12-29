import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as fc from 'fast-check';
import { anthropic } from '../src/anthropic.ts';
import { loadConfig, type Model } from '../src/config.ts';
import { type Demand, type JsonObject, textBytes, worstCase } from '../src/demand.ts';
import type { Format } from '../src/format.ts';
import { openai } from '../src/openai.ts';
import { cost } from '../src/pricing.ts';

const { models } = loadConfig('hardcap.json', { ANTHROPIC_API_KEY: 'a', OPENAI_API_KEY: 'o' });
const opus = models.get('claude-opus-5-6') as Model;
const sol = models.get('gpt-6.2-sol') as Model;

const measure = (format: Format, body: JsonObject) => format.measure(body, JSON.stringify(body));
const claude = (changes: JsonObject = {}) =>
  measure(anthropic, {
    model: 'm',
    max_tokens: 100,
    messages: [{ role: 'user', content: 'hi' }],
    ...changes,
  });
const gpt = (changes: JsonObject = {}) =>
  measure(openai, { model: 'm', messages: [{ role: 'user', content: 'hi' }], ...changes });
const user = (...content: JsonObject[]) => ({ messages: [{ role: 'user', content }] });

function heldForPrompt(model: Model, demand: Demand): number {
  const free = { ...demand, maxTokens: 0 };
  return Number((worstCase(model, free).cost * 1_000_000n) / (model.prices[0]?.input ?? 0n));
}

test("the bound covers Anthropic's one-tool example, which has more tokens than bytes", () => {
  const body = {
    model: 'claude-opus-5-6',
    max_tokens: 1024,
    tools: [
      {
        name: 'get_weather',
        description: 'Get the current weather in a given location',
        input_schema: {
          type: 'object',
          properties: {
            location: { type: 'string', description: 'The city and state, e.g. San Francisco, CA' },
          },
          required: ['location'],
        },
      },
    ],
    messages: [{ role: 'user', content: "What's the weather like in San Francisco?" }],
  };
  const demand = measure(anthropic, body);
  assert.ok(demand.textBytes < 403);
  assert.ok(heldForPrompt(opus, demand) >= 403);
});

test('text counts in its longest Unicode form', () => {
  assert.equal(Buffer.byteLength('\uFDFA'), 3);
  assert.ok(textBytes('\uFDFA') >= 15);
  assert.equal(Buffer.byteLength('\u{1D160}'.repeat(100)), 400);
  assert.ok(textBytes('\u{1D160}'.repeat(100)) >= 900);
  assert.deepEqual([textBytes('\u{1D160}\uFB01'), Buffer.byteLength('\u{1D160}\uFB01'.normalize('NFKC'))], [15, 14]);
});

test('no usage inside the bound costs more than the worst case', () => {
  const rate = fc.bigInt(0n, 100_000_000n);
  const tier = (threshold: number) =>
    fc.record({
      above_input_tokens: fc.constant(threshold),
      input: rate,
      output: rate,
      cache_read: rate,
      cache_write: rate,
      cache_write_long: rate,
    });
  const billable = {
    none: ['input', 'cache_read'],
    short: ['input', 'cache_read', 'cache_write'],
    long: ['input', 'cache_read', 'cache_write', 'cache_write_long'],
  } as const;
  fc.assert(
    fc.property(
      fc.tuple(tier(0), tier(300), tier(700)),
      fc.record({ textBytes: fc.nat(900), images: fc.nat(3), opaque: fc.boolean(), maxTokens: fc.nat(500) }),
      fc.constantFrom('none' as const, 'short' as const, 'long' as const),
      fc.nat(),
      (prices, sizes, cacheWrites, pick) => {
        const model = { ...opus, prices, context_window: 1000, overhead_tokens: 20, image_tokens: 50 };
        const { cost: held } = worstCase(model, { ...sizes, cacheWrites, choices: 2 });
        const most = sizes.opaque ? 1000 : Math.min(1000, sizes.textBytes + 20 + sizes.images * 50);
        for (const kind of billable[cacheWrites]) {
          const usage = {
            input: 0,
            cache_read: 0,
            cache_write: 0,
            cache_write_long: 0,
            output: 2 * sizes.maxTokens,
          };
          usage[kind] = pick % (most + 1);
          assert.ok(cost(prices, usage) <= held);
        }
      },
    ),
    { numRuns: 2000 },
  );
});

test('a cache write is held at the price of the lifetime the request asks for', () => {
  const plain = heldForPrompt(opus, claude());
  const cached = (ttl?: string) => {
    const cache_control = { type: 'ephemeral', ...(ttl && { ttl }) };
    return heldForPrompt(opus, claude(user({ type: 'text', text: 'hi', cache_control })));
  };
  assert.ok(cached() > plain * 1.2);
  assert.ok(cached('1h') > plain * 1.9);
  assert.equal(claude(user({ type: 'text', text: '"cache_control":{"ttl":"1h"}' })).cacheWrites, 'none');
});

test('a price tier counts only for prompts that could reach it', () => {
  const haiku = models.get('claude-haiku-5-5') as Model;
  const dollarsPerMillion = (text: string) => {
    const demand = claude({ max_tokens: 0, messages: [{ role: 'user', content: text }] });
    return Number(worstCase(haiku, demand).cost) / (demand.textBytes + haiku.overhead_tokens);
  };
  assert.equal(dollarsPerMillion('x'.repeat(90_000)).toFixed(3), '0.100');
  assert.equal(dollarsPerMillion('x'.repeat(110_000)).toFixed(3), '0.500');
});

test('an image counts by its token limit, not by the size of its data', () => {
  const image = (data: string) => ({
    type: 'image',
    source: { type: 'base64', media_type: 'image/png', data },
  });
  const small = claude(user(image('AAAA')));
  const nested = claude(user({ type: 'tool_result', tool_use_id: 't', content: [image('A'.repeat(4_000_000))] }));
  assert.equal(nested.images, 1);
  assert.ok(nested.textBytes < small.textBytes + 100);
  assert.ok(heldForPrompt(opus, small) >= 4784);
  const url = (link: string) => gpt(user({ type: 'image_url', image_url: { url: link } }));
  assert.equal(url(`data:image/png;base64,${'A'.repeat(4000)}`).textBytes, url('data:image/png;base64,').textBytes);
  assert.throws(() => worstCase(sol, url('https://example.com/a.png')), /image_tokens is not configured/);
});

test('text cannot be passed off as image data', () => {
  const source = { type: 'base64', media_type: 'image/png', data: 'please read this' };
  assert.throws(() => claude(user({ type: 'image', source })), /must be base64/);
  assert.throws(
    () => gpt(user({ type: 'image_url', image_url: { url: 'data:text/plain,read this' } })),
    /must be base64/,
  );
});

test('content whose length says nothing is held at the whole context window', () => {
  const window = opus.context_window;
  assert.equal(heldForPrompt(opus, claude(user({ type: 'document', source: { type: 'url', url: 'x' } }))), window);
  const thinking = { type: 'thinking', thinking: '', signature: 'EqQB' };
  assert.equal(heldForPrompt(opus, claude({ messages: [{ role: 'assistant', content: [thinking] }] })), window);
  assert.ok(gpt(user({ type: 'file', file: { file_id: 'f' } })).opaque);
});

test('the output bound follows the limit in the request, or the model when there is none', () => {
  assert.equal(worstCase(opus, claude({ max_tokens: 7 })).output, 7);
  assert.equal(worstCase(sol, gpt()).output, 128_000);
  assert.equal(worstCase(sol, gpt({ max_tokens: 10, max_completion_tokens: 30, n: 4 })).output, 120);
});

const refusals: [string, () => Demand, RegExp][] = [
  ['a request without max_tokens', () => claude({ max_tokens: undefined }), /max_tokens is required/],
  ['a max_tokens that is not a whole number', () => claude({ max_tokens: 1.5 }), /max_tokens must be a whole number/],
  ['a negative max_tokens', () => gpt({ max_tokens: -1 }), /max_tokens must be a whole number from 1 to 10000000/],
  ['more choices than the API allows', () => gpt({ n: 129 }), /n must be a whole number from 1 to 128/],
  ['fast mode', () => claude({ speed: 'fast' }), /^leave speed out:/],
  ['US-only inference', () => claude({ inference_geo: 'us' }), /^leave inference_geo out:/],
  ['a service tier with its own price', () => gpt({ service_tier: 'priority' }), /^leave service_tier out:/],
  ['a chat template', () => gpt({ chat_template: '{{ x }}' }), /^leave chat_template out:/],
  [
    'a tool that runs at the provider',
    () => claude({ tools: [{ type: 'web_search_20260318' }] }),
    /leave tools\[0\] out: .* not type web_search/,
  ],
  [
    'a hosted tool in a chat',
    () => gpt({ tools: [{ type: 'web_search' }] }),
    /leave tools\[0\] out: .* not type web_search/,
  ],
  [
    'an unknown block',
    () => claude(user({ type: 'container_upload' })),
    /leave messages\[0\]\.content\[0\] out: content of type container_upload/,
  ],
  [
    'an unknown block inside a tool result',
    () => claude(user({ type: 'tool_result', content: [{ type: 'x' }] })),
    /leave messages\[0\]\.content\[0\]\.content\[0\] out: content of type x/,
  ],
  ['audio', () => gpt(user({ type: 'input_audio' })), /content of type input_audio/],
  ['a type that is a name on every object', () => claude(user({ type: 'constructor' })), /content of type constructor/],
  [
    'content that is a single object',
    () => claude({ messages: [{ role: 'user', content: { type: 'image' } }] }),
    /must be a string or an array/,
  ],
  [
    'an unknown field of a message',
    () => claude({ messages: [{ role: 'user', content: 'x', clear_at: 'y' }] }),
    /leave messages\[0\]\.clear_at out/,
  ],
  ['messages that are not an array', () => gpt({ messages: 'hi' }), /messages must be an array/],
];

for (const [name, attempt, message] of refusals) {
  test(`refused: ${name}`, () => {
    assert.throws(attempt, { name: 'Error', status: 400, message });
  });
}
