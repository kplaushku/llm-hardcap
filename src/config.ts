import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { parseUsd } from './money.ts';

const tokens = z.int().positive().max(100_000_000);

const dollars = z.string().transform((text, context) => {
  try {
    return parseUsd(text);
  } catch (error) {
    context.addIssue({ code: 'custom', message: (error as Error).message });
    return z.NEVER;
  }
});

const tier = z.strictObject({
  above_input_tokens: tokens.or(z.literal(0)).default(0),
  input: dollars,
  output: dollars,
  cache_read: dollars,
  cache_write: dollars,
  cache_write_long: dollars,
});

const providerEntry = z.strictObject({
  format: z.enum(['anthropic', 'openai']),
  base_url: z.url({ protocol: /^https?$/ }),
  /** Environment variable that overrides base_url. */
  base_url_env: z.string().optional(),
  api_key_env: z.string().optional(),
});

const modelEntry = z.strictObject({
  provider: z.string(),
  /** Source of the prices, informational. */
  source: z.string().optional(),
  /** Model name sent to the provider, if different. */
  upstream_model: z.string().optional(),
  context_window: tokens,
  max_output_tokens: tokens,
  /** Max tokens per image. Images are refused without it. */
  image_tokens: tokens.optional(),
  /** Tokens the provider adds to the prompt. */
  overhead_tokens: tokens.default(1024),
  fallback: z.array(z.string()).default([]),
  prices: z
    .array(tier)
    .nonempty()
    .refine(
      (tiers) =>
        tiers.every(
          (t, i) => (i === 0 ? 0 : (tiers[i - 1]?.above_input_tokens ?? 0) + 1) <= t.above_input_tokens,
        ) && tiers[0]?.above_input_tokens === 0,
      'the first tier has no above_input_tokens, and it must rise from one tier to the next',
    ),
});

const file = z.strictObject({
  request_timeout_seconds: z.int().positive().max(86_400).default(1800),
  providers: z.record(z.string(), providerEntry),
  models: z.record(z.string(), modelEntry),
});

export interface Provider {
  name: string;
  format: 'anthropic' | 'openai';
  baseUrl: string;
  apiKey: string | undefined;
}

export type Model = Omit<z.infer<typeof modelEntry>, 'provider' | 'fallback'> & {
  name: string;
  provider: Provider;
  fallback: Model[];
};

export interface Config {
  requestTimeoutMs: number;
  providers: Map<string, Provider>;
  models: Map<string, Model>;
}

export function loadConfig(path: string, env: NodeJS.ProcessEnv): Config {
  const fail = (problem: string): never => {
    throw new Error(`${path}: ${problem}`);
  };
  let json: unknown;
  try {
    json = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    return fail(`cannot be read as JSON: ${(error as Error).message}`);
  }
  const parsed = file.safeParse(json);
  if (!parsed.success) {
    return fail(parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('\n  '));
  }

  const providers = new Map<string, Provider>();
  for (const [name, entry] of Object.entries(parsed.data.providers)) {
    const apiKey = entry.api_key_env && env[entry.api_key_env];
    if (entry.api_key_env && !apiKey) {
      fail(`provider "${name}" needs ${entry.api_key_env}: set it, or remove the provider and its models`);
    }
    const baseUrl = (entry.base_url_env && env[entry.base_url_env]) || entry.base_url;
    providers.set(name, { name, format: entry.format, baseUrl: baseUrl.replace(/\/+$/, ''), apiKey });
  }

  const models = new Map<string, Model>();
  for (const [name, entry] of Object.entries(parsed.data.models)) {
    const provider =
      providers.get(entry.provider) ?? fail(`model "${name}": no provider "${entry.provider}"`);
    models.set(name, { ...entry, name, provider, fallback: [] });
  }
  for (const [name, model] of models) {
    model.fallback = (parsed.data.models[name]?.fallback ?? []).map((other) => {
      const target = models.get(other) ?? fail(`model "${name}": no model "${other}" to fall back to`);
      if (target.provider.format !== model.provider.format) {
        fail(
          `model "${name}" cannot fall back to "${other}": requests are never translated to another format`,
        );
      }
      return target;
    });
  }
  return { requestTimeoutMs: parsed.data.request_timeout_seconds * 1000, providers, models };
}
