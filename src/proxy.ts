import { once } from 'node:events';
import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from 'node:http';
import type { Breaker } from './breaker.ts';
import type { Config, Model } from './config.ts';
import { isObject, type JsonObject, worstCase } from './demand.ts';
import { EventCutter, eventData } from './events.ts';
import { type Format, parseJson, type StreamReader } from './format.ts';
import type { Basis, Ledger } from './ledger.ts';
import type { Metrics } from './metrics.ts';
import { formatUsd, type Micros } from './money.ts';
import { cost } from './pricing.ts';
import { Refusal } from './refusal.ts';
import type { Tenant } from './tenants.ts';
import { type Answer, call, type UpstreamFailure } from './upstream.ts';

/** Headers passed to the client. The others describe the operator's account. */
const PASSED_HEADERS = 'content-type cache-control request-id x-request-id retry-after x-should-retry'.split(' ');

export interface Context {
  config: Config;
  ledger: Pick<Ledger, 'hold' | 'settle' | 'balance'>;
  breakers: Map<string, Breaker>;
  metrics: Metrics;
  log: (entry: object) => void;
}

export interface Exchange {
  format: Format;
  tenant: Tenant;
  model: Model;
  body: JsonObject;
  request: IncomingMessage;
  response: ServerResponse;
}

export async function proxy(context: Context, exchange: Exchange): Promise<void> {
  const { config } = context;
  const { model, response } = exchange;
  let problem: Refusal | Answer | undefined;
  for (const name of [model.name, ...model.fallback]) {
    // AbortSignal.timeout stays in memory until the deadline
    const controller = new AbortController();
    const stop = () => controller.abort();
    const deadline = setTimeout(stop, config.requestTimeoutMs);
    response.on('close', stop);
    try {
      problem = await attempt(context, exchange, config.models.get(name) as Model, controller.signal);
    } finally {
      clearTimeout(deadline);
      response.off('close', stop);
    }
    if (!problem) return;
  }
  if (problem instanceof Refusal) throw problem;
  if (problem) respond(response, problem);
}

/** Holds the worst case, makes the call and settles. Returns the problem if the next model should be tried. */
async function attempt(
  { config, ledger, breakers, metrics, log }: Context,
  { format, tenant, body, request, response }: Exchange,
  model: Model,
  signal: AbortSignal,
): Promise<Refusal | Answer | undefined> {
  const { provider } = model;
  // send what was measured, duplicate keys could be parsed differently
  const outgoing = format.outgoing(body);
  const payload = JSON.stringify({ ...outgoing, model: model.upstream_model ?? model.name });
  const headers = format.headers(provider.apiKey, request.headers);
  const demand = format.measure(outgoing, payload);
  const most = worstCase(model, demand);

  const breaker = breakers.get(provider.name) as Breaker;
  const wait = Math.ceil(breaker.enter() / 1000);
  if (wait > 0) return new Refusal(503, `provider "${provider.name}" keeps failing: retry in ${wait} seconds`, wait);

  const hold = await ledger.hold(tenant.id, model.name, most.cost, 2 * config.requestTimeoutMs);
  if (!hold) {
    breaker.leave();
    throw await overBudget(ledger, tenant, most.cost);
  }
  const start = Date.now();

  const settle = async (charge: Micros, basis: Basis) => {
    const labels = { model: model.name, basis };
    metrics.count('hardcap_calls_total', labels);
    metrics.count('hardcap_charged_micros_total', labels, Number(charge));
    if (charge > hold.amount) metrics.count('hardcap_bound_exceeded_total', { model: model.name });
    // if this fails the hold stays open and is charged in full later
    const problem = await ledger.settle(hold, charge, basis).then(
      (first) => (first ? undefined : 'the hold had expired'),
      (error: Error) => error.message,
    );
    const amounts = { held_usd: formatUsd(hold.amount), charged_usd: formatUsd(charge) };
    log({ tenant: tenant.name, ...labels, ...amounts, ms: Date.now() - start, not_settled: problem });
  };
  const charge = (reported: unknown, complete: boolean) => {
    const usage = format.usage(reported, demand);
    // cut short: the output is unknown, hidden thinking is billed too
    if (usage && !complete) usage.output = most.output;
    return settle(usage ? cost(model.prices, usage) : hold.amount, usage && complete ? 'measured' : 'worst_case');
  };

  let answer: Answer;
  try {
    answer = await call(provider.base_url + format.path, headers, payload, signal);
  } catch (error) {
    const { sent, message } = error as UpstreamFailure;
    await (sent ? settle(hold.amount, 'worst_case') : settle(0n, 'not_billed'));
    if (response.destroyed) {
      breaker.leave();
      return undefined;
    }
    breaker.failed();
    log({ provider: provider.name, message });
    return new Refusal(502, `provider "${provider.name}" did not answer: retry, or use another model`);
  }

  const { status, stream } = answer;
  if (stream) {
    breaker.succeeded();
    response.writeHead(status, passedHeaders(answer.headers)).flushHeaders();
    const reader = format.stream(body);
    const intact = await relay(stream, response, reader, signal);
    await charge(reader.reported, reader.complete);
    if (intact) response.end();
    else response.destroy();
    return undefined;
  }
  if (status >= 200 && status < 300) {
    breaker.succeeded();
    const message = parseJson(answer.body.toString());
    await charge(isObject(message) ? message.usage : undefined, true);
    respond(response, answer);
    return undefined;
  }

  // these can come from a proxy, the provider may have billed the request
  const outcomeUnknown = status === 502 || status === 504 || (status >= 520 && status < 528);
  await (outcomeUnknown ? settle(hold.amount, 'worst_case') : settle(0n, 'not_billed'));
  const rejectedKey = status === 401 || status === 403;
  if (rejectedKey || status >= 500) breaker.failed();
  else breaker.succeeded();
  // the provider's message can quote parts of the key
  if (rejectedKey)
    return new Refusal(502, `provider "${provider.name}" rejects the gateway's own key: tell whoever runs the gateway`);
  if (status === 429 || status >= 500) return answer;
  respond(response, answer);
  return undefined;
}

async function overBudget(ledger: Context['ledger'], tenant: Tenant, amount: Micros): Promise<Refusal> {
  const { limit, spent, held } = await ledger.balance(tenant.id);
  const worst = `this request could cost ${formatUsd(amount)} dollars`;
  if (spent + amount > limit) {
    const left = formatUsd(limit > spent ? limit - spent : 0n);
    const advice = 'lower max_tokens, shorten the prompt or have the budget raised';
    return new Refusal(402, `${worst} and ${left} of the budget is left: ${advice}`);
  }
  return new Refusal(429, `${worst}, and requests in flight hold ${formatUsd(held)} of the budget: retry`, 1);
}

async function relay(stream: IncomingMessage, response: ServerResponse, reader: StreamReader, signal: AbortSignal) {
  const cutter = new EventCutter();
  try {
    for await (const chunk of stream) {
      const visible = cutter.push(chunk).filter((event) => reader.read(eventData(event)));
      if (visible.length > 0 && !response.write(visible.join(''), 'latin1')) await once(response, 'drain', { signal });
    }
    const visible = cutter.finish().filter((event) => reader.read(eventData(event)));
    if (visible.length > 0) response.write(visible.join(''), 'latin1');
    return true;
  } catch {
    return false;
  }
}

function respond(response: ServerResponse, { status, headers, body }: Answer): void {
  response.writeHead(status, { ...passedHeaders(headers), 'content-length': `${body.length}` }).end(body);
}

function passedHeaders(headers: IncomingHttpHeaders): Record<string, string> {
  return Object.fromEntries(
    PASSED_HEADERS.flatMap((name) => (headers[name] ? [[name, headers[name].toString()]] : [])),
  );
}
