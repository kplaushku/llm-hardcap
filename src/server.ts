import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { Pool } from 'pg';
import { anthropic } from './anthropic.ts';
import { Breaker } from './breaker.ts';
import { isObject, type JsonObject } from './demand.ts';
import { Metrics } from './metrics.ts';
import { formatUsd } from './money.ts';
import { openai } from './openai.ts';
import { type Context, proxy } from './proxy.ts';
import { Refusal } from './refusal.ts';
import { findTenant, type Tenant } from './tenants.ts';

const MAX_BODY_BYTES = 32 * 1024 * 1024;
const FORMATS = { anthropic, openai };
const ERROR_TYPES: Record<number, string> = {
  400: 'invalid_request_error',
  401: 'authentication_error',
  402: 'billing_error',
  404: 'not_found_error',
  413: 'request_too_large',
  429: 'rate_limit_error',
};

export function createGateway({ pool, ...rest }: Omit<Context, 'breakers' | 'metrics'> & { pool: Pool }): Server {
  const { config, ledger, log } = rest;
  const metrics = new Metrics();
  const breakers = new Map([...config.providers.keys()].map((name) => [name, new Breaker()]));

  async function passThrough(name: keyof typeof FORMATS, request: IncomingMessage, response: ServerResponse) {
    const tenant = await authenticate(pool, request);
    const body = parseBody(await readBody(request));
    const model = config.models.get(String(body.model));
    if (model?.provider.format !== name) {
      const known = [...config.models.values()].filter(({ provider }) => provider.format === name);
      const names = known.map((other) => other.name).join(', ');
      throw new Refusal(404, `there is no model "${body.model}" here for ${FORMATS[name].path}, only ${names}`);
    }
    await proxy({ ...rest, breakers, metrics }, { format: FORMATS[name], tenant, model, body, request, response });
  }

  const routes: Record<string, (request: IncomingMessage, response: ServerResponse) => Promise<void>> = {
    [`POST ${anthropic.path}`]: (request, response) => passThrough('anthropic', request, response),
    [`POST ${openai.path}`]: (request, response) => passThrough('openai', request, response),
    'GET /v1/budget': async (request, response) => {
      const tenant = await authenticate(pool, request);
      const { limit, spent, held } = await ledger.balance(tenant.id);
      const left = limit - spent - held;
      sendJson(response, 200, {
        tenant: tenant.name,
        limit_usd: formatUsd(limit),
        spent_usd: formatUsd(spent),
        held_usd: formatUsd(held),
        available_usd: formatUsd(left > 0n ? left : 0n),
      });
    },
    'GET /healthz': async (_request, response) => {
      await pool.query('SELECT 1');
      sendJson(response, 200, { status: 'ok' });
    },
    'GET /metrics': async (_request, response) => {
      response.writeHead(200, { 'content-type': 'text/plain; version=0.0.4' }).end(metrics.render());
    },
  };

  return createServer(async (request, response) => {
    const path = request.url?.split('?')[0] ?? '';
    const route = routes[`${request.method} ${path}`];
    response.on('close', () => {
      const status = response.writableFinished ? response.statusCode : 499;
      metrics.count('hardcap_responses_total', { path: route ? path : 'other', status: `${status}` });
    });
    try {
      if (!route) throw new Refusal(404, `there is no ${request.method} ${path} here`);
      await route(request, response);
    } catch (error) {
      if (error instanceof Refusal) return refuse(response, error);
      log({ path, message: (error as Error).message });
      refuse(
        response,
        new Refusal(503, 'the budget could not be checked, so nothing was sent to a provider: retry', 1),
      );
    }
  });
}

async function authenticate(pool: Pool, request: IncomingMessage): Promise<Tenant> {
  const bearer = /^Bearer (.+)$/i.exec(request.headers.authorization ?? '')?.[1];
  const key = request.headers['x-api-key']?.toString() ?? bearer;
  const tenant = key && (await findTenant(pool, key));
  if (!tenant) throw new Refusal(401, "send a tenant's key, in x-api-key or as a bearer token");
  return tenant;
}

async function readBody(request: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    // drain, so that the client sees the answer
    if (size <= MAX_BODY_BYTES) chunks.push(chunk);
  }
  if (size > MAX_BODY_BYTES) throw new Refusal(413, `the body is over ${MAX_BODY_BYTES} bytes`);
  return Buffer.concat(chunks);
}

function parseBody(raw: Buffer): JsonObject {
  let body: unknown;
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(raw);
    // keeps the spelling of numbers such as 1.0 or 64-bit ids
    body = JSON.parse(text, (_key, value, { source }) =>
      typeof value === 'number' && source !== undefined && String(value) !== source ? JSON.rawJSON(source) : value,
    );
  } catch {
    body = undefined;
  }
  if (!isObject(body)) throw new Refusal(400, 'the body must be a JSON object in UTF-8');
  return body;
}

/** error shape that both SDKs understand */
function refuse(response: ServerResponse, { status, message, retryAfterSeconds }: Refusal): void {
  if (response.headersSent) {
    response.destroy();
    return;
  }
  if (retryAfterSeconds) response.setHeader('retry-after', retryAfterSeconds);
  sendJson(response, status, { type: 'error', error: { type: ERROR_TYPES[status] ?? 'api_error', message } });
}

function sendJson(response: ServerResponse, status: number, body: object): void {
  response.writeHead(status, { 'content-type': 'application/json' }).end(`${JSON.stringify(body)}\n`);
}
