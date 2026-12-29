# 4. One reservation per provider call

## Context

A model can have fallbacks. The first plan was one hold for the whole request, as large as the most expensive candidate.
That works when the first provider refuses the request. When the first call times out it does not: that call may be
billed, and the fallback is billed as well.

## Decision

Every call takes its own hold, and settles it before the next candidate is tried. A refusal by the provider gives the
money back. A call with an unknown outcome is charged as decision 2 says, and the fallback has to fit in what is left. A
row in `holds` is one call, with the model whose prices applied.

A fallback is tried only while the client has received nothing.

## Consequences

Two more statements when a provider fails, and none otherwise. Between two holds another request can take the money, so a
request that was admitted can still end with a 402 or a 429.

When a provider hangs, every timeout costs the tenant money. A breaker limits that: after five failures in a row a
provider gets one call every 30 seconds until one succeeds. Its state is in memory, so every gateway finds out by itself.

## Alternatives considered

- One hold for the sum of all candidates. It is correct, and it refuses requests for the sake of calls that are almost
  never made.
