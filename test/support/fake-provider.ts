import { once } from 'node:events';
import { createServer, type IncomingHttpHeaders, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { text } from 'node:stream/consumers';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

export interface Script {
  status?: number;
  prompt?: number;
  output?: number;
  usage?: object | null;
  delay?: number;
  pace?: number;
  gate?: Promise<unknown>;
  gateAt?: number;
  breakAfter?: number;
  sliceBytes?: number;
  omitDone?: boolean;
  omitTrailingBlankLine?: boolean;
}

export interface Received {
  path: string;
  headers: IncomingHttpHeaders;
  body: string;
  billed: { prompt: number; output: number };
  finished: Promise<boolean>;
}

export interface FakeProvider {
  url: string;
  received: Received[];
  script: Script;
  queue: Script[];
  close(): Promise<void>;
}

const sse = (data: object, event?: string) => `${event ? `event: ${event}\n` : ''}data: ${JSON.stringify(data)}\n\n`;

function anthropicAnswer(model: string, words: string[], usage: object | null, stream: boolean): string[] {
  const message = { id: 'msg_fake', type: 'message', role: 'assistant', model };
  const stop = { stop_reason: 'end_turn', stop_sequence: null };
  if (!stream) {
    return [JSON.stringify({ ...message, content: [{ type: 'text', text: words.join('') }], ...stop, usage })];
  }
  const { output_tokens, ...prompt } = { output_tokens: 0, ...usage };
  const named = (event: { type: string; [field: string]: unknown }) => sse(event, event.type);
  return [
    named({
      type: 'message_start',
      message: { ...message, content: [], stop_reason: null, usage: usage && { ...prompt, output_tokens: 1 } },
    }),
    named({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
    named({ type: 'ping' }),
    ...words.map((text) => named({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } })),
    named({ type: 'content_block_stop', index: 0 }),
    named({ type: 'message_delta', delta: stop, usage: usage && { output_tokens } }),
    named({ type: 'message_stop' }),
  ];
}

function openaiAnswer(
  model: string,
  words: string[],
  usage: object | null,
  stream: boolean,
  include: boolean,
  omitDone: boolean,
): string[] {
  const base = { id: 'chatcmpl-fake', created: 1767000000, model };
  if (!stream) {
    const choice = { index: 0, message: { role: 'assistant', content: words.join('') }, finish_reason: 'stop' };
    return [JSON.stringify({ ...base, object: 'chat.completion', choices: [choice], usage })];
  }
  const chunk = (choices: object[], reported: object | null = null) =>
    sse({ ...base, object: 'chat.completion.chunk', choices, ...(include && { usage: reported }) });
  const delta = (content: object, finish_reason: string | null = null) => [{ index: 0, delta: content, finish_reason }];
  return [
    chunk(delta({ role: 'assistant', content: '' })),
    ...words.map((content) => chunk(delta({ content }))),
    chunk(delta({}, 'stop')),
    ...(include && usage ? [chunk([], usage)] : []),
    ...(omitDone ? [] : ['data: [DONE]\n\n']),
  ];
}

export async function startFakeProvider(port = 0, script: Script = {}, host = '127.0.0.1'): Promise<FakeProvider> {
  const server = createServer(async (request, response) => {
    const body = await text(request);
    const { model, stream = false, stream_options } = JSON.parse(body);
    const now = provider.queue.shift() ?? provider.script;
    const billed = { prompt: now.prompt ?? Math.ceil(body.length / 4), output: now.output ?? 8 };
    const { promise: finished, resolve } = Promise.withResolvers<boolean>();
    response.on('close', () => resolve(response.writableFinished));
    provider.received.push({ path: request.url ?? '', headers: request.headers, body, billed, finished });

    if (now.delay) await sleep(now.delay);
    if (now.gateAt === undefined) await now.gate;
    if (now.breakAfter === 0) return request.socket.destroy();
    if (now.status) {
      const error = { type: 'error', error: { type: 'fake_error', message: `status ${now.status}, key sk-…abcd` } };
      response.writeHead(now.status, { 'content-type': 'application/json', 'retry-after': '7', 'x-account': 'secret' });
      return response.end(JSON.stringify(error));
    }
    const words = Array.from({ length: billed.output }, (_, i) => (i % 2 === 0 ? 'über ' : '日本 '));
    const anthropic = request.url === '/v1/messages';
    const usage =
      now.usage !== undefined
        ? now.usage
        : anthropic
          ? { input_tokens: billed.prompt, cache_read_input_tokens: 0, output_tokens: billed.output }
          : { prompt_tokens: billed.prompt, completion_tokens: billed.output };
    const answer = anthropic
      ? anthropicAnswer(model, words, usage, stream)
      : openaiAnswer(model, words, usage, stream, stream_options?.include_usage === true, now.omitDone === true);
    response.writeHead(200, { 'content-type': stream ? 'text/event-stream; charset=utf-8' : 'application/json' });
    await write(response, answer, now);
  });

  async function write(response: ServerResponse, parts: string[], now: Script): Promise<void> {
    if (now.omitTrailingBlankLine && parts.length > 0) {
      parts = [...parts.slice(0, -1), (parts[parts.length - 1] as string).replace(/\n\n$/, '\n')];
    }
    for (const [index, part] of parts.entries()) {
      if (index === now.breakAfter) {
        await sleep(20);
        return void response.socket?.destroy();
      }
      if (now.pace) await sleep(now.pace);
      if (index === now.gateAt) await now.gate;
      if (response.destroyed) return;
      const bytes = Buffer.from(part);
      const size = now.sliceBytes ?? bytes.length;
      for (let at = 0; at < bytes.length; at += size) {
        response.write(bytes.subarray(at, at + size));
        if (now.sliceBytes) await sleep(0);
      }
    }
    response.end();
  }

  const provider: FakeProvider = {
    url: '',
    received: [],
    script,
    queue: [],
    async close() {
      server.close();
      server.closeAllConnections();
      await once(server, 'close');
    },
  };
  server.listen(port, host);
  await once(server, 'listening');
  provider.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return provider;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const { url } = await startFakeProvider(
    Number(process.env.PORT ?? 9000),
    JSON.parse(process.env.SCRIPT ?? '{}'),
    process.env.HOST,
  );
  console.log(`fake provider listening on ${url}`);
}
