# 2. Charge unknown outcomes in full

## Context

Four things leave the gateway without the final usage of a call: the client hangs up, the connection to the provider
breaks, the time limit passes, or the gateway is killed. The provider may have done the work all the same. Neither
Anthropic's nor OpenAI's documentation, read on 2026-12-29, says what is billed for a call whose client is gone.

The text that reached the client is no upper bound of what was generated. Anthropic bills thinking tokens
["whether or not the response shows them"](https://platform.claude.com/docs/en/build-with-claude/thinking/pricing), its
current models leave them out of the stream by default, and their number arrives with the last event. OpenAI bills
[reasoning tokens](https://developers.openai.com/api/docs/guides/reasoning) that are not visible either.

## Decision

A call with an unknown outcome is charged its worst case. If the stream had already reported the size of the prompt, the
prompt is charged exactly and the output up to its limit. Otherwise the whole hold is charged. The same goes for a hold
that expires, by whichever gateway finds it, and for the statuses 502, 504 and 52x, which can come from a proxy while the
provider keeps working.

A call is free only when the provider answered with another error, or when no connection to it was made.

## Consequences

A client that hangs up after ten words pays for `max_tokens`. A killed gateway turns all its calls in flight into their
worst case. Tenants pay for things they did not get, and the way to limit that is a `max_tokens` close to what they need.

If a provider bills for a request that it answered with a 500 or a 429, the ledger misses it.

## Alternatives considered

- Counting the bytes the client received. That is below the truth whenever the model thinks.
- Reading the stream to its end after the client has left. The charge would be exact, but the tenant pays for text that
  nobody reads, and nothing changes for a gateway that is killed.
- Giving the money back when a hold expires. That under-charges every call the provider did finish.
