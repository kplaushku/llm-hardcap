import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import Anthropic from '@anthropic-ai/sdk';
import OpenAI from 'openai';
import { audit } from './support/audit.ts';
import { newTenant, startGateway } from './support/gateway.ts';

const { url, pool, anthropic, openai } = await startGateway();
const claude = (apiKey: string) => new Anthropic({ apiKey, baseURL: url });
const gpt = (apiKey: string) => new OpenAI({ apiKey, baseURL: `${url}/v1` });
const messages = [{ role: 'user' as const, content: 'hi' }];
const message = { model: 'claude-opus-5-6', max_tokens: 1000, messages };
const completion = { model: 'gpt-6.2-sol', max_completion_tokens: 1000, messages };

afterEach(() => {
  for (const provider of [anthropic, openai]) {
    provider.script = {};
    provider.received.length = 0;
  }
});

test('the Anthropic SDK gets a message, plain and streamed', async () => {
  const client = claude((await newTenant(pool, '1')).key);
  const plain = await client.messages.create(message);
  const streamed = await client.messages.stream(message).finalMessage();
  assert.equal(plain.usage.output_tokens, 8);
  assert.equal(streamed.usage.output_tokens, 8);
  assert.deepEqual(streamed.content, plain.content);
});

test('the OpenAI SDK gets a completion, plain and streamed', async () => {
  const client = gpt((await newTenant(pool, '1')).key);
  const plain = await client.chat.completions.create(completion);
  let text = '';
  for await (const chunk of await client.chat.completions.create({ ...completion, stream: true })) {
    text += chunk.choices[0]?.delta.content ?? '';
    assert.equal(chunk.choices.length, 1);
  }
  assert.equal(text, plain.choices[0]?.message.content);
});

test('both SDKs report an exhausted budget at once, without retrying', async () => {
  const { key } = await newTenant(pool, '0.001');
  await assert.rejects(claude(key).messages.create(message), (error) => {
    assert.ok(error instanceof Anthropic.APIError);
    assert.equal(error.status, 402);
    assert.match(error.message, /lower max_tokens/);
    return true;
  });
  await assert.rejects(gpt(key).chat.completions.create(completion), (error) => {
    assert.ok(error instanceof OpenAI.APIError);
    assert.equal(error.status, 402);
    assert.match(error.message, /lower max_tokens/);
    return true;
  });
  const metrics = await (await fetch(`${url}/metrics`)).text();
  for (const path of ['/v1/messages', '/v1/chat/completions']) {
    assert.ok(metrics.includes(`hardcap_responses_total{path="${path}",status="402"} 1\n`), path);
  }
});

test('an SDK waits by itself for money that other requests hold', async () => {
  anthropic.script = { delay: 200 };
  const tenant = await newTenant(pool, '0.03');
  const client = claude(tenant.key);
  const answers = await Promise.all([client.messages.create(message), client.messages.create(message)]);
  assert.deepEqual(
    answers.map((answer) => answer.stop_reason),
    ['end_turn', 'end_turn'],
  );
  await audit(pool, tenant.id);
});
