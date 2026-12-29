import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { loadConfig } from '../src/config.ts';
import { formatUsd } from '../src/money.ts';
import { cost, type Usage } from '../src/pricing.ts';

const KEYS = { ANTHROPIC_API_KEY: 'a', OPENAI_API_KEY: 'o' };
const shipped = loadConfig('hardcap.json', KEYS);
const usage = (tokens: Partial<Usage>): Usage => ({
  input: 0,
  cache_read: 0,
  cache_write: 0,
  cache_write_long: 0,
  output: 0,
  ...tokens,
});

function price(model: string, tokens: Partial<Usage>): string {
  return formatUsd(cost(shipped.models.get(model)?.prices ?? [], usage(tokens)));
}

test('the shipped prices reproduce the worked example of the Claude price list', () => {
  assert.equal(price('claude-opus-5-6', { input: 50_000, output: 15_000 }), '0.500000');
  assert.equal(price('claude-opus-5-6', { input: 10_000, cache_read: 40_000, output: 15_000 }), '0.348000');
});

test('a prompt over the threshold is billed at the higher tier as a whole', () => {
  assert.equal(price('claude-haiku-5-5', { input: 60_000, cache_read: 40_000 }), '0.006400');
  assert.equal(price('claude-haiku-5-5', { input: 60_001, cache_read: 40_000 }), '0.032001');
  assert.equal(price('gpt-6.2-sol', { input: 272_001, output: 1_000 }), '1.103004');
});

test('a fraction of a micro-dollar is charged as a whole one', () => {
  assert.equal(price('claude-haiku-5-5', { cache_read: 1 }), '0.000001');
});

test('base_url_env replaces the address, and a missing key is reported by name', () => {
  const env = { ...KEYS, OPENAI_BASE_URL: 'http://vllm:8000/' };
  assert.equal(loadConfig('hardcap.json', env).providers.get('openai')?.baseUrl, 'http://vllm:8000');
  assert.throws(
    () => loadConfig('hardcap.json', { OPENAI_API_KEY: 'o' }),
    /provider "anthropic" needs ANTHROPIC_API_KEY/,
  );
});

const directory = mkdtempSync(join(tmpdir(), 'hardcap-'));
after(() => rmSync(directory, { recursive: true }));

const PRICES = { input: '1', output: '2', cache_read: '1', cache_write: '1', cache_write_long: '1' };
const PROVIDERS = {
  a: { format: 'anthropic', base_url: 'http://localhost' },
  o: { format: 'openai', base_url: 'http://localhost' },
};
const model = (changes: object = {}) => ({
  provider: 'a',
  context_window: 1000,
  max_output_tokens: 100,
  prices: [PRICES],
  ...changes,
});

const mistakes: [string, object, RegExp][] = [
  [
    'a price that is a number',
    { m: model({ prices: [{ ...PRICES, input: 1.5 }] }) },
    /models\.m\.prices\.0\.input: .*string/,
  ],
  [
    'a price that is not exact',
    { m: model({ prices: [{ ...PRICES, input: '1.0000001' }] }) },
    /at most six decimals/,
  ],
  [
    'a missing price',
    { m: model({ prices: [{ ...PRICES, cache_write_long: undefined }] }) },
    /cache_write_long/,
  ],
  ['a misspelled field', { m: model({ contxt_window: 5 }) }, /contxt_window/],
  ['no prices', { m: model({ prices: [] }) }, /models\.m\.prices/],
  [
    'tiers out of order',
    {
      m: model({
        prices: [PRICES, { ...PRICES, above_input_tokens: 9 }, { ...PRICES, above_input_tokens: 9 }],
      }),
    },
    /must rise/,
  ],
  [
    'a first tier with a threshold',
    { m: model({ prices: [{ ...PRICES, above_input_tokens: 9 }] }) },
    /first tier/,
  ],
  ['an unknown provider', { m: model({ provider: 'x' }) }, /model "m": no provider "x"/],
  ['an unknown fallback', { m: model({ fallback: ['x'] }) }, /model "m": no model "x" to fall back to/],
  [
    'a fallback that speaks another format',
    { m: model({ fallback: ['n'] }), n: model({ provider: 'o' }) },
    /never translated/,
  ],
];

for (const [name, models, message] of mistakes) {
  test(`the configuration refuses ${name}`, () => {
    const path = join(directory, 'config.json');
    writeFileSync(path, JSON.stringify({ providers: PROVIDERS, models }));
    assert.throws(() => loadConfig(path, {}), message);
  });
}
