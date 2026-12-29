import {
  addContent,
  addMessages,
  allowOnly,
  allowTools,
  type Demand,
  isObject,
  type PartKind,
  textBytes,
  wholeNumber,
} from './demand.ts';
import { type Format, parseJson, tokenCount, validUsage } from './format.ts';
import { Refusal } from './refusal.ts';

// Fields that are not listed are refused, they can change the price.
// https://platform.claude.com/docs/en/api/messages/create
const BODY = new Set(
  `model max_tokens messages system stream stop_sequences temperature top_p top_k metadata thinking output_config tools
   tool_choice cache_control service_tier diagnostics`.split(/\s+/),
);
const MESSAGE = new Set(['role', 'content']);

/** opaque: billed by something the request does not show. */
const PARTS = new Map<unknown, PartKind>([
  ['text', 'text'],
  ['tool_use', 'text'],
  ['tool_result', 'text'],
  ['image', ({ source }) => (isObject(source) && source.type === 'base64' ? source.data : undefined)],
  ['document', 'opaque'],
  ['search_result', 'opaque'],
  ['thinking', 'opaque'],
  ['redacted_thinking', 'opaque'],
]);

const BETAS = new Set(['thinking-binding-controls-2026-08-01']);

export const anthropic: Format = {
  path: '/v1/messages',

  headers(apiKey, incoming) {
    const version = incoming['anthropic-version']?.toString();
    const beta = incoming['anthropic-beta']?.toString();
    const names = beta?.split(',').map((name) => name.trim()) ?? [];
    const unknown = names.find((name) => name !== '' && !BETAS.has(name));
    if (unknown) {
      throw new Refusal(
        400,
        `anthropic-beta ${unknown} is not supported: a beta can change what a request costs`,
      );
    }
    return {
      ...(apiKey && { 'x-api-key': apiKey }),
      ...(version && { 'anthropic-version': version }),
      ...(beta && { 'anthropic-beta': beta }),
    };
  },

  outgoing: (body) => body,

  measure(body, payload) {
    allowOnly(BODY, body);
    allowTools(body.tools, [undefined, null, 'custom']);
    const maxTokens = wholeNumber(body.max_tokens, 'max_tokens', 0);
    if (maxTokens === undefined)
      throw new Refusal(400, 'max_tokens is required: it bounds the cost of the answer');
    // quotes inside strings are escaped, so this only matches keys
    const caches = payload.includes('"cache_control":');
    const demand: Demand = {
      textBytes: textBytes(payload),
      images: 0,
      opaque: false,
      cacheWrites: !caches ? 'none' : payload.includes('"ttl":"1h"') ? 'long' : 'short',
      maxTokens,
      choices: 1,
    };
    addContent(demand, body.system, 'system', PARTS);
    addMessages(demand, body.messages, MESSAGE, PARTS);
    return demand;
  },

  usage(reported, demand) {
    if (!isObject(reported)) return undefined;
    const written = tokenCount(reported.cache_creation_input_tokens);
    const split = isObject(reported.cache_creation) ? reported.cache_creation : undefined;
    const long = split
      ? tokenCount(split.ephemeral_1h_input_tokens)
      : demand.cacheWrites === 'long'
        ? written
        : 0;
    return validUsage({
      input: tokenCount(reported.input_tokens ?? Number.NaN),
      cache_read: tokenCount(reported.cache_read_input_tokens),
      cache_write: written - long,
      cache_write_long: long,
      output: tokenCount(reported.output_tokens ?? Number.NaN),
    });
  },

  // https://platform.claude.com/docs/en/build-with-claude/streaming
  stream: () => ({
    reported: {},
    complete: false,
    read(data) {
      const event = parseJson(data);
      if (!isObject(event)) return true;
      const usage =
        event.type === 'message_start' && isObject(event.message) ? event.message.usage : event.usage;
      if (isObject(usage)) {
        const counts = Object.entries(usage).filter(([, count]) => count !== null);
        this.reported = { ...(this.reported as object), ...Object.fromEntries(counts) };
      }
      if (event.type === 'message_stop') this.complete = true;
      return true;
    },
  }),
};
