import http from 'node:http';
import https from 'node:https';
import { buffer } from 'node:stream/consumers';

const CONNECT_TIMEOUT_MS = 10_000;

export class UpstreamFailure extends Error {
  /** False if the request cannot have reached the provider. */
  readonly sent: boolean;

  constructor(cause: NodeJS.ErrnoException, sent: boolean) {
    super(cause.message || cause.code, { cause });
    this.sent = sent;
  }
}

export interface Answer {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
  stream?: http.IncomingMessage;
}

/** No redirects, they would leak the provider key, and no retries. */
export function call(
  url: string,
  headers: Record<string, string | undefined>,
  payload: string,
  signal: AbortSignal,
): Promise<Answer> {
  const secure = url.startsWith('https:');
  let sent = false;
  return new Promise<Answer>((resolve, reject) => {
    const request = (secure ? https : http).request(url, { method: 'POST', signal });
    for (const [name, value] of Object.entries(headers)) if (value) request.setHeader(name, value);
    request.setHeader('content-type', 'application/json');
    request.on('socket', (socket) => {
      sent = !socket.connecting;
      if (sent) return;
      const timer = setTimeout(() => request.destroy(new Error('connecting took too long')), CONNECT_TIMEOUT_MS);
      request.once('close', () => clearTimeout(timer));
      socket.once(secure ? 'secureConnect' : 'connect', () => {
        clearTimeout(timer);
        sent = true;
      });
    });
    request.on('error', reject);
    request.on('response', (response) => {
      const { statusCode: status = 0, headers } = response;
      if (status === 200 && headers['content-type']?.startsWith('text/event-stream')) {
        resolve({ status, headers, body: Buffer.alloc(0), stream: response });
      } else {
        buffer(response).then((body) => resolve({ status, headers, body }), reject);
      }
    });
    request.end(payload);
  }).catch((error) => {
    throw new UpstreamFailure(error, sent);
  });
}
