import {
  addMessages,
  allowOnly,
  allowTools,
  isObject,
  type PartKind,
  textBytes,
  wholeNumber,
} from './demand.ts';
import { type Format, parseJson, tokenCount, validUsage } from './format.ts';

// Fields that are not listed are refused, they can change the price.
// https://github.com/openai/openai-openapi
const BODY = new Set(
  `model messages max_tokens max_completion_tokens n stream stream_options stop temperature top_p seed logprobs
   top_logprobs logit_bias frequency_penalty presence_penalty response_format reasoning_effort verbosity tools tool_choice
   parallel_tool_calls functions function_call metadata store user safety_identifier prompt_cache_key
   prompt_cache_options prompt_cache_retention
   top_k min_p repetition_penalty`.split(/\s+/),
);
const MESSAGE = new Set(
  'role content name tool_calls tool_call_id function_call refusal reasoning reasoning_content'.split(' '),
);

const PARTS = new Map<unknown, PartKind>([
  ['text', 'text'],
  ['refusal', 'text'],
  ['file', 'opaque'],
  [
    'image_url',
    ({ image_url }) => {
      const url = isObject(image_url) ? image_url.url : undefined;
      return typeof url === 'string' && url.startsWith('data:') ? url.slice(url.indexOf(',') + 1) : undefined;
    },
  ],
]);

export const openai: Format = {
  path: '/v1/chat/completions',

  headers: (apiKey) => ({ ...(apiKey && { authorization: `Bearer ${apiKey}` }) }),

  outgoing(body) {
    if (body.stream !== true) return body;
    const options = isObject(body.stream_options) ? body.stream_options : {};
    return { ...body, stream_options: { ...options, include_usage: true } };
  },

  measure(body, payload) {
    allowOnly(BODY, body);
    allowTools(body.tools, ['function', 'custom']);
    // servers differ in which of the two they obey
    const limits = ['max_completion_tokens', 'max_tokens']
      .map((name) => wholeNumber(body[name], name, 1))
      .filter((limit) => limit !== undefined);
    const demand = {
      textBytes: textBytes(payload),
      images: 0,
      opaque: false,
      // newer models cache prompts by default
      cacheWrites: payload.includes('"ttl":"12h"') ? ('long' as const) : ('short' as const),
      maxTokens: limits.length > 0 ? Math.max(...limits) : undefined,
      choices: wholeNumber(body.n, 'n', 1) ?? 1,
    };
    addMessages(demand, body.messages, MESSAGE, PARTS);
    return demand;
  },

  usage(reported, demand) {
    if (!isObject(reported)) return undefined;
    const details = isObject(reported.prompt_tokens_details) ? reported.prompt_tokens_details : {};
    const read = tokenCount(details.cached_tokens);
    const written = tokenCount(details.cache_write_tokens);
    const long = demand.cacheWrites === 'long' ? written : 0;
    return validUsage({
      input: tokenCount(reported.prompt_tokens ?? Number.NaN) - read - written,
      cache_read: read,
      cache_write: written - long,
      cache_write_long: long,
      output: tokenCount(reported.completion_tokens ?? Number.NaN),
    });
  },

  stream(body) {
    const asked = isObject(body.stream_options) && body.stream_options.include_usage === true;
    return {
      reported: undefined,
      complete: false,
      read(data) {
        if (data === '[DONE]') this.complete = true;
        const chunk = parseJson(data);
        if (!isObject(chunk) || !isObject(chunk.usage)) return true;
        this.reported = chunk.usage;
        // clients that did not ask for usage may read choices[0]
        return asked || !Array.isArray(chunk.choices) || chunk.choices.length > 0;
      },
    };
  },
};
