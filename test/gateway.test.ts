import assert from 'node:assert/strict';
import { after, afterEach, mock, test } from 'node:test';
import pg from 'pg';
import type { Model } from '../src/config.ts';
import type { JsonObject } from '../src/demand.ts';
import { Ledger } from '../src/ledger.ts';
import { cost } from '../src/pricing.ts';
import { audit } from './support/audit.ts';
import type { FakeProvider } from './support/fake-provider.ts';
import { direct, newTenant, PROVIDER_KEY, send, startGateway, type TestTenant } from './support/gateway.ts';
import { until } from './support/until.ts';

const { url, listen, pool, config, log, anthropic, openai } = await startGateway();
const PROMPT = 'the prompt nobody but the provider may see';
const CLAUDE = '/v1/messages';
const GPT = '/v1/chat/completions';
const claude = (changes: JsonObject = {}) => ({
  model: 'claude-opus-5-6',
  max_tokens: 50,
  messages: [{ role: 'user', content: PROMPT }],
  ...changes,
});
const gpt = (changes: JsonObject = {}) => ({
  model: 'gpt-6.2-sol',
  max_completion_tokens: 50,
  messages: [{ role: 'user', content: PROMPT }],
  ...changes,
});

afterEach(() => {
  for (const provider of [anthropic, openai]) {
    provider.received.length = 0;
    provider.queue.length = 0;
    provider.script = {};
  }
});

const price = (name: string, prompt: number, output: number) => {
  const { prices } = config.models.get(name) as Model;
  return cost(prices, { input: prompt, cache_read: 0, cache_write: 0, cache_write_long: 0, output });
};

async function calls(tenant: TestTenant): Promise<{ model: string; held: bigint; charged: bigint; basis: string }[]> {
  const { rows } = await pool.query(
    'SELECT model, held_micros, charged_micros, basis FROM holds WHERE tenant_id = $1 ORDER BY id',
    [tenant.id],
  );
  return rows.map((row) => ({
    model: row.model,
    held: BigInt(row.held_micros),
    charged: BigInt(row.charged_micros ?? -1),
    basis: row.basis,
  }));
}

async function settled(tenant: TestTenant) {
  await until(async () => (await audit(pool, tenant.id)).open === 0);
  return calls(tenant);
}

const passThrough: [string, FakeProvider, string, JsonObject][] = [
  ['a Claude message', anthropic, CLAUDE, claude()],
  ['a Claude stream', anthropic, CLAUDE, claude({ stream: true })],
  ['a chat completion', openai, GPT, gpt()],
  ['a chat completion stream', openai, GPT, gpt({ stream: true, stream_options: { include_usage: true } })],
];
for (const [name, provider, path, body] of passThrough) {
  test(`${name} arrives byte for byte, and is charged by its usage`, async () => {
    provider.script = { prompt: 30, output: 12, sliceBytes: 31 };
    const tenant = await newTenant(pool, '1');
    const expected = await direct(provider, path, body);
    const response = await send(url + path, tenant, body);
    assert.equal(response.status, 200);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), expected);
    const charge = price(String(body.model), 30, 12);
    assert.deepEqual((await audit(pool, tenant.id)).spent, charge);
    assert.deepEqual(
      (await calls(tenant)).map((call) => [call.charged, call.basis]),
      [[charge, 'measured']],
    );
  });
}

test('a client that did not ask for usage in a stream gets no chunk without choices', async () => {
  const tenant = await newTenant(pool, '1');
  const answer = await (await send(url + GPT, tenant, gpt({ stream: true }))).text();
  const chunks = answer.trim().split('\n\n');
  assert.equal(chunks.pop(), 'data: [DONE]');
  for (const chunk of chunks) assert.equal(JSON.parse(chunk.slice(6)).choices.length, 1);
  assert.equal((await calls(tenant))[0]?.basis, 'measured');
});

test('a stream that closes after message_stop with no blank line still settles as measured', async () => {
  anthropic.script = { prompt: 30, output: 12, omitTrailingBlankLine: true };
  const tenant = await newTenant(pool, '1');
  const answer = await (await send(url + CLAUDE, tenant, claude({ stream: true }))).text();
  assert.ok(answer.endsWith('event: message_stop\ndata: {"type":"message_stop"}\n'));
  assert.deepEqual(
    (await calls(tenant)).map((call) => [call.charged, call.basis]),
    [[price('claude-opus-5-6', 30, 12), 'measured']],
  );
});

test('a stream that closes after [DONE] with no blank line still settles as measured', async () => {
  openai.script = { prompt: 30, output: 12, omitTrailingBlankLine: true };
  const tenant = await newTenant(pool, '1');
  const answer = await (await send(url + GPT, tenant, gpt({ stream: true }))).text();
  assert.ok(answer.endsWith('data: [DONE]\n'));
  assert.deepEqual(
    (await calls(tenant)).map((call) => [call.charged, call.basis]),
    [[price('gpt-6.2-sol', 30, 12), 'measured']],
  );
});

test('a usage-only chunk that closes the stream with no blank line stays hidden, and its prompt count is charged', async () => {
  openai.script = { prompt: 30, output: 12, omitDone: true, omitTrailingBlankLine: true };
  const tenant = await newTenant(pool, '1');
  const answer = await (await send(url + GPT, tenant, gpt({ stream: true }))).text();
  for (const chunk of answer.trim().split('\n\n')) assert.equal(JSON.parse(chunk.slice(6)).choices.length, 1);
  // no [DONE], so the output is still charged at the most it could have been
  assert.deepEqual(
    (await calls(tenant)).map((call) => [call.charged, call.basis]),
    [[price('gpt-6.2-sol', 30, 50), 'worst_case']],
  );
});

test('the provider receives numbers as they were written, and every field once', async () => {
  const tenant = await newTenant(pool, '1');
  const body = `{"model":"claude-opus-5-6","max_tokens":999999,"max_tokens":9,"temperature":1.0,"messages":[
    {"role":"assistant","content":[{"type":"tool_use","id":"t","name":"n","input":{"id":12345678901234567890}}]}]}`;
  assert.equal((await send(url + CLAUDE, tenant, {}, { body })).status, 200);
  const sent = anthropic.received[0]?.body ?? '';
  assert.match(sent, /^\{"model":"claude-opus-5-6","max_tokens":9,"temperature":1\.0,/);
  assert.match(sent, /"id":12345678901234567890/);
});

test('each side sees only the headers meant for it', async () => {
  const tenant = await newTenant(pool, '1');
  anthropic.script = { status: 400 };
  const headers = {
    authorization: `Bearer ${tenant.key}`,
    'anthropic-version': '2026-10-21',
    'anthropic-workspace-id': 'wrkspc_other',
  };
  const response = await send(url + CLAUDE, tenant, claude(), { headers });
  const received = anthropic.received[0]?.headers;
  assert.equal(received?.['x-api-key'], PROVIDER_KEY);
  assert.equal(received?.['anthropic-version'], '2026-10-21');
  assert.equal(received?.authorization, undefined);
  assert.equal(received?.['anthropic-workspace-id'], undefined);
  assert.equal(response.headers.get('retry-after'), '7');
  assert.equal(response.headers.get('x-account'), null);
  assert.equal(response.headers.get('request-id'), null);
});

test('a hold outlives the longest call it can belong to', async () => {
  const tenant = await newTenant(pool, '1');
  await send(url + CLAUDE, tenant, claude());
  const { rows } = await pool.query(
    'SELECT extract(epoch FROM expires_at - opened_at)::int AS seconds FROM holds WHERE tenant_id = $1',
    [tenant.id],
  );
  assert.equal(rows[0].seconds * 1000, 2 * config.requestTimeoutMs);
});

test('usage that is missing is charged as the worst case', async () => {
  for (const [provider, path, body] of [
    [anthropic, CLAUDE, claude()],
    [anthropic, CLAUDE, claude({ stream: true })],
    [openai, GPT, gpt()],
    [openai, GPT, gpt({ stream: true })],
  ] as const) {
    provider.script = { usage: null };
    const tenant = await newTenant(pool, '1');
    await (await send(url + path, tenant, body)).text();
    const [call] = await calls(tenant);
    assert.equal(call?.basis, 'worst_case');
    assert.equal(call?.charged, call?.held);
  }
});

test('a call that costs more than was held is charged what it cost, and counted', async () => {
  anthropic.script = { prompt: 100_000, output: 10 };
  const tenant = await newTenant(pool, '1');
  await (await send(url + CLAUDE, tenant, claude())).text();
  const [call] = await calls(tenant);
  assert.equal(call?.charged, price('claude-opus-5-6', 100_000, 10));
  assert.ok(call && call.charged > call.held);
  const metrics = await (await fetch(`${url}/metrics`)).text();
  assert.match(metrics, /^hardcap_bound_exceeded_total\{model="claude-opus-5-6"\} 1$/m);
});

test('a client that leaves a stream aborts the call and pays for all the output it allowed', async () => {
  anthropic.script = { prompt: 30, output: 40, gate: new Promise(() => {}), gateAt: 5 };
  const tenant = await newTenant(pool, '1');
  const client = new AbortController();
  const response = await send(url + CLAUDE, tenant, claude({ stream: true }), { signal: client.signal });
  await response.body?.getReader().read();
  client.abort();
  assert.deepEqual(
    (await settled(tenant)).map((call) => [call.charged, call.basis]),
    [[price('claude-opus-5-6', 30, 50), 'worst_case']],
  );
  assert.equal(await anthropic.received[0]?.finished, false);
});

test('clients that leave before the answer are charged the whole hold, and do not count against the provider', async () => {
  anthropic.script = { gate: new Promise(() => {}) };
  const tenant = await newTenant(pool, '1');
  const client = new AbortController();
  const asked = Array.from({ length: 5 }, () => send(url + CLAUDE, tenant, claude(), { signal: client.signal }));
  await until(() => anthropic.received.length === 5);
  client.abort();
  await Promise.all(asked.map((response) => assert.rejects(response)));
  await settled(tenant);
  anthropic.script = {};
  assert.equal((await send(url + CLAUDE, tenant, claude())).status, 200);
  assert.deepEqual(
    (await settled(tenant)).map((call) => [call.model, call.basis, call.charged === call.held]),
    [...Array(5).fill(['claude-opus-5-6', 'worst_case', true]), ['claude-opus-5-6', 'measured', false]],
  );
});

test('a stream that breaks at the provider breaks for the client, and is not tried elsewhere', async () => {
  anthropic.script = { prompt: 30, output: 40, breakAfter: 10 };
  const tenant = await newTenant(pool, '1');
  const response = await send(url + CLAUDE, tenant, claude({ stream: true }));
  await assert.rejects(response.text());
  assert.deepEqual(
    (await settled(tenant)).map((call) => [call.charged, call.basis]),
    [[price('claude-opus-5-6', 30, 50), 'worst_case']],
  );
  assert.equal(anthropic.received.length, 1);
});

test('a provider that refuses is not charged for, and the fallback answers', async () => {
  anthropic.queue = [{ status: 529 }];
  const tenant = await newTenant(pool, '1');
  const response = await send(url + CLAUDE, tenant, claude());
  assert.equal(((await response.json()) as JsonObject).model, 'claude-opus-5-5');
  assert.deepEqual(
    (await calls(tenant)).map((call) => [call.model, call.basis]),
    [
      ['claude-opus-5-6', 'not_billed'],
      ['claude-opus-5-5', 'measured'],
    ],
  );
  assert.equal((await calls(tenant))[0]?.charged, 0n);
});

for (const [name, script] of [
  ['breaks before it answers', { breakAfter: 0 }],
  ['takes longer than the time limit', { gate: new Promise(() => {}) }],
  ['is cut off by a proxy in front of the provider', { status: 504 }],
] as const) {
  test(`a call that ${name} may have been billed, so it is charged as well as the fallback`, async () => {
    anthropic.queue = [script];
    const tenant = await newTenant(pool, '1');
    const { requestTimeoutMs } = config;
    if ('gate' in script) config.requestTimeoutMs = 500;
    assert.equal((await send(url + CLAUDE, tenant, claude())).status, 200);
    config.requestTimeoutMs = requestTimeoutMs;
    const [first, second] = await calls(tenant);
    assert.deepEqual([first?.basis, second?.basis], ['worst_case', 'measured']);
    assert.equal(first?.charged, first?.held);
    await audit(pool, tenant.id);
  });
}

test('an error that a fallback cannot help with goes straight to the client', async () => {
  anthropic.script = { status: 400 };
  const tenant = await newTenant(pool, '1');
  const response = await send(url + CLAUDE, tenant, claude());
  assert.equal(response.status, 400);
  assert.match(await response.text(), /fake_error/);
  assert.equal(anthropic.received.length, 1);
  assert.equal((await audit(pool, tenant.id)).spent, 0n);
});

test('when every candidate fails, the client gets the last error', async () => {
  anthropic.script = { status: 429 };
  const response = await send(url + CLAUDE, await newTenant(pool, '1'), claude());
  assert.deepEqual([response.status, response.headers.get('retry-after')], [429, '7']);
  assert.equal(anthropic.received.length, 2);
});

test("a provider that rejects the gateway's key is not quoted to the client", async () => {
  openai.script = { status: 401 };
  const response = await send(url + GPT, await newTenant(pool, '1'), gpt());
  assert.equal(response.status, 502);
  const { error } = (await response.json()) as { error: { message: string } };
  assert.equal(error.message, `provider "openai" rejects the gateway's own key: tell whoever runs the gateway`);
});

test('a provider that keeps failing is left alone, then probed once', async () => {
  mock.timers.enable({ apis: ['Date'], now: Date.now() });
  after(() => mock.timers.reset());
  const tenant = await newTenant(pool, '1');
  const ask = async (who = tenant) => (await send(url + GPT, who, gpt())).status;
  openai.script = {};
  assert.equal(await ask(), 200);
  openai.script = { status: 500 };
  for (let i = 0; i < 5; i++) assert.equal(await ask(), 500);
  assert.equal(await ask(), 503);
  assert.equal(openai.received.length, 6);

  mock.timers.tick(30_000);
  assert.equal(await ask(await newTenant(pool, '0')), 402);
  assert.equal(await ask(), 500);
  assert.equal(await ask(), 503);
  assert.equal(openai.received.length, 7);

  mock.timers.tick(30_000);
  openai.script = { gate: new Promise(() => {}) };
  const client = new AbortController();
  const left = send(url + GPT, tenant, gpt(), { signal: client.signal });
  await until(() => openai.received.length === 8);
  client.abort();
  await assert.rejects(left);
  await settled(tenant);

  const gate = Promise.withResolvers<void>();
  openai.script = { gate: gate.promise };
  const statuses: number[] = [];
  const asked = Array.from({ length: 3 }, async () => statuses.push(await ask()));
  await until(() => statuses.length === 2);
  gate.resolve();
  await Promise.all(asked);
  assert.deepEqual(statuses, [503, 503, 200]);
  assert.equal(await ask(), 200);
  mock.timers.reset();
});

test('a provider that cannot be reached is not charged for', async () => {
  const model = config.models.get('claude-sonnet-5-6') as Model;
  const { provider } = model;
  model.provider = { ...provider, base_url: 'http://127.0.0.1:1' };
  const tenant = await newTenant(pool, '1');
  assert.equal((await send(url + CLAUDE, tenant, claude({ model: 'claude-sonnet-5-6' }))).status, 502);
  model.provider = provider;
  assert.deepEqual(
    (await calls(tenant)).map((call) => [call.charged, call.basis]),
    [[0n, 'not_billed']],
  );
});

test('a request that can never fit gets a 402, one that has to wait gets a 429', async () => {
  const body = claude({ max_tokens: 1000 });
  const poor = await send(url + CLAUDE, await newTenant(pool, '0.02'), body);
  assert.equal(poor.status, 402);
  const { error } = (await poor.json()) as { error: { type: string; message: string } };
  assert.equal(error.type, 'billing_error');
  assert.match(error.message, /could cost 0\.02\d+ dollars and 0\.020000 of the budget is left: lower max_tokens/);

  const gate = Promise.withResolvers<void>();
  anthropic.script = { gate: gate.promise };
  const tenant = await newTenant(pool, '0.04');
  const first = send(url + CLAUDE, tenant, body);
  await until(() => anthropic.received.length === 1);
  const second = await send(url + CLAUDE, tenant, body);
  assert.deepEqual([second.status, second.headers.get('retry-after')], [429, '1']);
  assert.match(await second.text(), /requests in flight hold 0\.02\d+ of the budget: retry/);
  gate.resolve();
  assert.equal((await first).status, 200);
  assert.equal((await send(url + CLAUDE, tenant, body)).status, 200);
});

test('while the ledger cannot take holds, nothing is sent to a provider', async () => {
  class NoHolds extends Ledger {
    override hold = () => Promise.reject(new Error('the database is down'));
  }
  const response = await send((await listen(new NoHolds(pool))) + CLAUDE, await newTenant(pool, '1'), claude());
  assert.deepEqual([response.status, response.headers.get('retry-after')], [503, '1']);
  assert.equal(anthropic.received.length, 0);
});

test('without a database the gateway says that it is not healthy, and lets nobody in', async () => {
  const database = new pg.Pool({ connectionString: 'postgres://127.0.0.1:1/nothing' });
  const address = await listen(new Ledger(database), database);
  assert.equal((await fetch(`${address}/healthz`)).status, 503);
  assert.equal((await send(address + CLAUDE, await newTenant(pool, '1'), claude())).status, 503);
  assert.equal(anthropic.received.length, 0);
});

test('a hold that cannot be settled does not cost the client its answer, and is charged in full later', async () => {
  class NoSettling extends Ledger {
    override settle = () => Promise.reject(new Error('the database is down'));
  }
  const tenant = await newTenant(pool, '1');
  const response = await send((await listen(new NoSettling(pool))) + CLAUDE, tenant, claude({ stream: true }));
  assert.match(await response.text(), /message_stop/);
  const { held, open } = await audit(pool, tenant.id);
  assert.equal(open, 1);
  await pool.query("UPDATE holds SET expires_at = now() - interval '1 minute' WHERE tenant_id = $1", [tenant.id]);
  await new Ledger(pool).expire();
  assert.deepEqual(await audit(pool, tenant.id), { spent: held, held: 0n, open: 0 });
});

test('of 100 requests at once, no more reach the provider than the budget can pay for', async () => {
  anthropic.script = { prompt: 20, output: 50, delay: 50 };
  const tenant = await newTenant(pool, '0.05');
  const statuses = await Promise.all(
    Array.from({ length: 100 }, async () => {
      const response = await send(url + CLAUDE, tenant, claude({ stream: true }));
      await response.text();
      return response.status;
    }),
  );
  await settled(tenant);
  const { spent } = await audit(pool, tenant.id);
  const billed = anthropic.received.reduce((sum, { billed: { prompt, output } }) => {
    return sum + price('claude-opus-5-6', prompt, output);
  }, 0n);
  assert.equal(spent, billed);
  assert.ok(billed <= 50_000n);
  assert.equal(statuses.filter((status) => status === 200).length, anthropic.received.length);
  assert.ok(anthropic.received.length >= 5 && anthropic.received.length < 100);
});

const malformed: [string, string | Buffer, number, RegExp][] = [
  ['a body that is not JSON', '{"model":', 400, /must be a JSON object in UTF-8/],
  [
    'a body that is not UTF-8',
    Buffer.from([0x7b, 0x22, 0xff, 0x22, 0x3a, 0x31, 0x7d]),
    400,
    /must be a JSON object in UTF-8/,
  ],
  ['an array', '[]', 400, /must be a JSON object in UTF-8/],
  ['a body without a model', '{}', 404, /there is no model "undefined" here/],
  [
    'a model of the other API',
    JSON.stringify(gpt()),
    404,
    /no model "gpt-6\.2-sol" here for \/v1\/messages, only claude-opus-5-6, claude-/,
  ],
  ['a field with an unknown price', JSON.stringify(claude({ speed: 'fast' })), 400, /leave speed out/],
  ['a body over 32 MB', 'x'.repeat(33 * 1024 * 1024), 413, /the body is over 33554432 bytes/],
];
for (const [name, body, status, message] of malformed) {
  test(`${name} is refused before any money is held`, async () => {
    const tenant = await newTenant(pool, '1');
    const response = await send(url + CLAUDE, tenant, {}, { body });
    assert.equal(response.status, status);
    assert.match(((await response.json()) as { error: { message: string } }).error.message, message);
    assert.deepEqual([await calls(tenant), anthropic.received], [[], []]);
  });
}

test('without a tenant key there is nothing to see', async () => {
  const attempts: Record<string, string>[] = [{}, { 'x-api-key': 'hc_wrong' }, { authorization: 'Basic abc' }];
  for (const headers of attempts) {
    assert.equal((await fetch(`${url}/v1/budget`, { headers })).status, 401);
    assert.equal((await fetch(url + CLAUDE, { method: 'POST', headers, body: '{}' })).status, 401);
  }
  assert.equal((await fetch(`${url}/v1/models`)).status, 404);
});

test('a tenant can read its own budget', async () => {
  anthropic.script = { prompt: 1000, output: 50 };
  const tenant = await newTenant(pool, '0.10');
  await (await send(url + CLAUDE, tenant, claude())).text();
  const budget = await fetch(`${url}/v1/budget`, { headers: { authorization: `Bearer ${tenant.key}` } });
  const { tenant: _name, ...amounts } = (await budget.json()) as JsonObject;
  assert.deepEqual(amounts, {
    limit_usd: '0.100000',
    spent_usd: '0.005000',
    held_usd: '0.000000',
    available_usd: '0.095000',
  });
});

test('health and metrics need no key', async () => {
  assert.deepEqual(await (await fetch(`${url}/healthz`)).json(), { status: 'ok' });
  const metrics = await (await fetch(`${url}/metrics`)).text();
  assert.match(metrics, /^# TYPE hardcap_responses_total counter$/m);
  assert.match(metrics, /^hardcap_calls_total\{model="claude-opus-5-6",basis="measured"\} \d+$/m);
  assert.match(metrics, /^hardcap_responses_total\{path="\/v1\/messages",status="499"\} \d+$/m);
});

test('no log line or metric holds a key or a prompt', async () => {
  const written = JSON.stringify(log) + (await (await fetch(`${url}/metrics`)).text());
  assert.ok(log.length > 30);
  for (const secret of [PROVIDER_KEY, 'hc_', PROMPT, 'über']) assert.ok(!written.includes(secret), secret);
});
