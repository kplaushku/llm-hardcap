import type { Model } from './config.ts';
import type { Micros } from './money.ts';
import { perMillion } from './pricing.ts';
import { Refusal } from './refusal.ts';

export type JsonObject = Record<string, unknown>;

/** Upper bounds for what a request can be billed. */
export interface Demand {
  textBytes: number;
  images: number;
  opaque: boolean;
  cacheWrites: 'none' | 'short' | 'long';
  maxTokens: number | undefined;
  choices: number;
}

export type PartKind = 'text' | 'opaque' | ((part: JsonObject) => unknown);
type PartKinds = ReadonlyMap<unknown, PartKind>;

export function worstCase(model: Model, demand: Demand): { output: number; cost: Micros } {
  if (demand.images > 0 && model.image_tokens === undefined) {
    throw new Refusal(400, `images are not accepted for "${model.name}": its image_tokens is not configured`);
  }
  const counted = demand.textBytes + model.overhead_tokens + demand.images * (model.image_tokens ?? 0);
  // the provider rejects longer prompts
  const prompt = demand.opaque ? model.context_window : Math.min(counted, model.context_window);
  const output = demand.choices * (demand.maxTokens ?? model.max_output_tokens);
  let highest = 0n;
  for (const tier of model.prices) {
    if (tier.above_input_tokens >= prompt) continue;
    const rates = [tier.input, tier.cache_read];
    if (demand.cacheWrites !== 'none') rates.push(tier.cache_write);
    if (demand.cacheWrites === 'long') rates.push(tier.cache_write_long);
    for (const rate of rates) {
      const cost = perMillion(BigInt(prompt) * rate + BigInt(output) * tier.output);
      if (cost > highest) highest = cost;
    }
  }
  return { output, cost: highest };
}

/** Bytes bound tokens, but NFKC can make text longer (U+FDFA: 3 bytes, 15 tokens). */
export function textBytes(text: string): number {
  const bytes = Buffer.byteLength(text);
  if (bytes === text.length) return bytes;
  return Math.max(bytes, Buffer.byteLength(text.normalize('NFC')), Buffer.byteLength(text.normalize('NFKC')));
}

export function addMessages(
  demand: Demand,
  messages: unknown,
  fields: ReadonlySet<string>,
  kinds: PartKinds,
) {
  if (!Array.isArray(messages)) throw new Refusal(400, 'messages must be an array');
  for (const [index, message] of messages.entries()) {
    if (!isObject(message)) throw new Refusal(400, `messages[${index}] must be an object`);
    allowOnly(fields, message, `messages[${index}].`);
    addContent(demand, message.content, `messages[${index}].content`, kinds);
  }
}

export function addContent(demand: Demand, content: unknown, where: string, kinds: PartKinds): void {
  if (content === undefined || content === null || typeof content === 'string') return;
  if (!Array.isArray(content)) throw new Refusal(400, `${where} must be a string or an array`);
  for (const [index, part] of content.entries()) {
    const at = `${where}[${index}]`;
    if (!isObject(part)) throw new Refusal(400, `${at} must be an object`);
    const kind = kinds.get(part.type);
    if (!kind)
      throw new Refusal(
        400,
        `${at} has type ${part.type}, which is not supported: its cost has no known bound`,
      );
    if (kind === 'opaque') demand.opaque = true;
    if (typeof kind === 'function') {
      demand.images += 1;
      // images are billed by size, not by their data
      const data = kind(part);
      if (data === undefined) continue;
      if (typeof data !== 'string' || !/^[A-Za-z0-9+/]*={0,2}$/.test(data)) {
        throw new Refusal(400, `the image data in ${at} must be base64 without line breaks`);
      }
      demand.textBytes -= data.length;
    }
    if (part.type === 'tool_result') addContent(demand, part.content, `${at}.content`, kinds);
  }
}

export function allowTools(tools: unknown, types: readonly unknown[]): void {
  if (tools === undefined || tools === null) return;
  if (!Array.isArray(tools)) throw new Refusal(400, 'tools must be an array');
  for (const [index, tool] of tools.entries()) {
    const type = isObject(tool) ? tool.type : tool;
    if (!types.includes(type)) {
      throw new Refusal(
        400,
        `tools[${index}] has type ${type}, which is not supported: only tools you run yourself are`,
      );
    }
  }
}

/** Unknown fields can have a price, so they are refused. */
export function allowOnly(known: ReadonlySet<string>, object: JsonObject, where = ''): void {
  for (const field of Object.keys(object)) {
    if (!known.has(field)) {
      throw new Refusal(
        400,
        `${where}${field} is not supported: this gateway does not know what it can cost`,
      );
    }
  }
}

export function wholeNumber(value: unknown, field: string, minimum: number): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= minimum) return value;
  throw new Refusal(400, `${field} must be a whole number of at least ${minimum}`);
}

export function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
