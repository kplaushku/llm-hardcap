import type { Micros } from './money.ts';

const KINDS = ['input', 'cache_read', 'cache_write', 'cache_write_long', 'output'] as const;
type Kind = (typeof KINDS)[number];

export type Usage = Record<Kind, number>;

/** Micro-dollars per million tokens. The highest tier reached applies to the whole request. */
export type Tier = Record<Kind, Micros> & { above_input_tokens: number };

export function cost(tiers: readonly Tier[], usage: Usage): Micros {
  const prompt = usage.input + usage.cache_read + usage.cache_write + usage.cache_write_long;
  const tier = tiers.findLast((candidate) => prompt > candidate.above_input_tokens) ?? tiers[0];
  if (!tier) throw new Error('a model needs at least one price tier');
  return perMillion(KINDS.reduce((total, kind) => total + BigInt(usage[kind]) * tier[kind], 0n));
}

/** Rounds up. */
export function perMillion(amount: bigint): Micros {
  return (amount + 999_999n) / 1_000_000n;
}
