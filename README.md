# llm-hardcap

[![ci](https://github.com/kplaushku/llm-hardcap/actions/workflows/ci.yml/badge.svg)](https://github.com/kplaushku/llm-hardcap/actions/workflows/ci.yml)

Gateway for the Anthropic and OpenAI APIs that enforces a hard budget per tenant.

Before a request is forwarded, the gateway reserves its maximum cost in PostgreSQL. Spend stays below the limit with
concurrent requests and when the gateway is killed during a stream.

- Compatible with the official Anthropic and OpenAI SDKs, streaming included
- Fallback to other models and circuit breaker per provider
- Prometheus metrics
- Supports OpenAI-compatible servers such as vLLM

## Quick start

Requires Docker with Compose. The setup contains a fake provider, an API key is not needed.

```console
$ git clone https://github.com/kplaushku/llm-hardcap && cd llm-hardcap
$ docker compose up --build --detach --wait
$ KEY=$(docker compose exec gateway node src/admin.ts create demo 0.05)
$ BODY='{"model": "claude-opus-5-6", "max_tokens": 200, "messages": [{"role": "user", "content": "hello"}]}'
$ curl -s localhost:8080/v1/messages -H "x-api-key: $KEY" -d "$BODY" | jq .usage
{
  "input_tokens": 23,
  "cache_read_input_tokens": 0,
  "output_tokens": 100
}
$ curl -s localhost:8080/v1/budget -H "x-api-key: $KEY"
{"tenant":"demo","limit_usd":"0.050000","spent_usd":"0.002092","held_usd":"0.000000","available_usd":"0.047908"}
$ BODY='{"model": "claude-opus-5-6", "max_tokens": 4000, "messages": [{"role": "user", "content": "hello"}]}'
$ curl -s localhost:8080/v1/messages -H "x-api-key: $KEY" -d "$BODY" | jq -r .error.message
this request could cost 0.084464 dollars and 0.047908 of the budget is left: lower max_tokens, shorten the prompt or have the budget raised
```

Set `HARDCAP_PORT` to use another port. `docker compose down` removes everything.

## Usage

Run the gateway with a PostgreSQL database and the keys of the providers:

```sh
npm ci --omit=dev
export DATABASE_URL=postgres://user:password@host/database
export ANTHROPIC_API_KEY=... OPENAI_API_KEY=...
npm start
```

Clients set the base URL of their SDK to the gateway (with `/v1` for OpenAI) and use the key of the tenant as API key.

| Command                                         | Description                         |
| ----------------------------------------------- | ----------------------------------- |
| `npm run admin -- create <tenant> <dollars>`    | Creates a tenant and prints its key |
| `npm run admin -- set-limit <tenant> <dollars>` | Changes the budget                  |
| `npm run admin -- rotate-key <tenant>`          | Replaces the key                    |
| `npm run admin -- list`                         | Lists the budgets                   |

| Endpoint                       | Description          |
| ------------------------------ | -------------------- |
| `POST /v1/messages`            | Anthropic format     |
| `POST /v1/chat/completions`    | OpenAI format        |
| `GET /v1/budget`               | Budget of the tenant |
| `GET /metrics`, `GET /healthz` | Monitoring           |

A request that does not fit into the budget returns 402. If it would fit after the running requests have finished, it
returns 429 with `retry-after`.

## Configuration

| Variable         | Description                                            |
| ---------------- | ------------------------------------------------------ |
| `DATABASE_URL`   | PostgreSQL connection                                  |
| `HARDCAP_CONFIG` | Path of the configuration file, default `hardcap.json` |
| `HOST`, `PORT`   | Listen address, default port 8080                      |

[hardcap.json](hardcap.json) contains the providers and models with their prices per million tokens. A model on a vLLM
server, with `vllm` as the name of a provider:

```json
"llama": {
  "provider": "vllm",
  "context_window": 131072,
  "max_output_tokens": 131072,
  "fallback": ["llama-small"],
  "prices": [
    { "input": "0.15", "output": "0.60", "cache_read": "0.15", "cache_write": "0.15", "cache_write_long": "0.15" }
  ]
}
```

## How it works

A single SQL statement reserves the maximum cost of a call if it fits into the budget. A second one settles the
reservation when the call ends.

| Result of the call                        | Charge                                      |
| ----------------------------------------- | ------------------------------------------- |
| Completed with a usage report             | Reported tokens                             |
| Interrupted by client, network or timeout | Reported prompt tokens and the output limit |
| No usage report, or status 502, 504, 52x  | Full reservation                            |
| Gateway terminated during the call        | Full reservation, after it expires          |
| Rejected by the provider or never sent    | Nothing                                     |

The maximum cost is derived from the length of the request in bytes, the published limits for images and `max_tokens`.
Requests with fields or content types whose cost is unknown are refused.

The design decisions are in [docs/decisions](docs/decisions).

## Benchmark

`npm run bench`: 200 clients share a budget of 0.50 dollars. The fake provider answers after 500 ms, each request costs
0.007 dollars.

|                                | Requests | Spent | Over the limit | Duration |
| ------------------------------ | -------: | ----: | -------------: | -------: |
| check before, charge after     |      208 | 1.456 |         191.2% |    1.1 s |
| reservation, `max_tokens` 1000 |       67 | 0.469 |           0.0% |    7.6 s |

Added latency:

|                             |     p50 |     p99 |
| --------------------------- | ------: | ------: |
| 1 client                    |  1.7 ms |  3.0 ms |
| 20 clients, one tenant each |  5.6 ms |  9.0 ms |
| 20 clients, one tenant      | 11.7 ms | 20.4 ms |

Apple M5, Node 26.4, PostgreSQL 18 in Docker. One tenant reached between 558 and 1,816 calls per second, depending on the
load of the machine.

## Limitations

- Not tested against the real providers. Formats and prices follow the official documentation.
- Interrupted requests are charged at their maximum. A `max_tokens` close to the expected length keeps the difference
  small.
- Unknown fields and beta headers are refused. Claude Code and server-side tools such as web search do not work.
- PDFs and conversations with thinking blocks reserve the price of a full context window.
- One budget per tenant, without monthly reset, teams or rate limits.
- Settled reservations are not deleted.
- No TLS. It has to be terminated in front of the gateway.

## Related projects

- [LiteLLM](https://github.com/BerriAI/litellm) supports many providers and can
  [reserve budgets](https://docs.litellm.ai/docs/proxy/budget_reservation) in Redis.
- [Bifrost](https://github.com/maximhq/bifrost) and [Portkey](https://github.com/Portkey-AI/gateway) are gateways with
  budget checks before the request.

## License

[MIT](LICENSE)
