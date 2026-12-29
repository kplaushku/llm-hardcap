import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as fc from 'fast-check';
import { formatUsd, parseUsd } from '../src/money.ts';

test('dollars are read as whole micro-dollars', () => {
  assert.equal(parseUsd('4'), 4_000_000n);
  assert.equal(parseUsd('0.10'), 100_000n);
  assert.equal(parseUsd('0.000001'), 1n);
});

test('amounts that are not exact to a micro-dollar are refused', () => {
  for (const text of ['', '.5', '-1', '1e3', '1.0000001', '1,5', ' 1', 'NaN']) {
    assert.throws(() => parseUsd(text), /is not an amount in dollars/, text);
  }
});

test('formatting and parsing are inverse', () => {
  fc.assert(fc.property(fc.bigInt(0n, 10n ** 15n - 1n), (micros) => parseUsd(formatUsd(micros)) === micros));
});
