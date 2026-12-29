# 3. Upper bound from the request size

## Context

A hold needs an upper bound of the prompt's tokens before the call. An estimate will not do, because a tenant can write
the prompt that breaks it.

A token stands for at least one byte, so text has no more tokens than bytes. Two things break a plain byte count:

- Providers add tokens. Anthropic's
  [example with one tool](https://platform.claude.com/docs/en/build-with-claude/token-counting) is 363 bytes of JSON and
  403 tokens.
- A tokenizer can normalise Unicode first, and that can make text longer. The
  [last tokenizer Anthropic published](https://github.com/anthropics/anthropic-tokenizer-typescript) turns U+FDFA, which
  is 3 bytes, into 15 tokens.

## Decision

The bound is the length of the JSON that is sent, in the longest of its raw, NFC and NFKC forms, plus `overhead_tokens`
for what the provider adds. That is 1024 by default. The largest tool preamble in Anthropic's
[price list](https://platform.claude.com/docs/en/about-claude/pricing#tool-use-pricing) is 804. Image data is left out,
and each image counts as `image_tokens`, a maximum that the provider publishes.

The length says nothing about a PDF, or about thinking blocks that are sent back to the model. Anthropic
[counts those](https://platform.claude.com/docs/en/build-with-claude/thinking/reference/context-and-caching) at the
length of the full thinking even when their text is empty. Such a request is held at the model's context window, which no
prompt can exceed because the provider rejects it.

A field of the request or of a message, a type of content, a type of tool and a beta header are refused by name when they
are not on a list of known ones. Otherwise features with a price of their own, such as web search, fast mode or US-only
inference, would pass without being counted.

The prompt is held at the dearest price it can get. That is the price of a cache write if a Claude request asks for one,
and always in the OpenAI format, where newer models write to the cache without being asked.

## Consequences

Anthropic puts a million tokens at about
[2.5 million characters](https://platform.claude.com/docs/en/models/overview), so the prompt's part of a hold is some two
and a half times too high until the call ends. An agent that sends thinking blocks back to Claude Opus 5.6 needs more
than four dollars of budget free for every call. New API features do not work until someone reads what they cost and adds
them to the list.

The bound rests on what tokenizers and providers do today. If a provider reports more than was held, the ledger records
the real cost, and `hardcap_bound_exceeded_total` goes up.

## Alternatives considered

- A tokenizer. Anthropic publishes none for its current models, and calls the answer of its token counting endpoint an
  estimate.
- Passing unknown fields through, as [Claude Code asks of gateways](https://code.claude.com/docs/en/llm-gateway-protocol).
  Clients would keep working, and the next feature with a price would pass the limit without a trace.
