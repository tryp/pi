# Cache-state probe decision

The cache probe is an opt-in preflight for the existing cache-expiry compaction decision. It is sent only after the configured cache TTL has elapsed and the existing preflight has decided that the context is large enough to consider compaction. It reuses the current system prompt, messages and tools, then appends one tiny user message and requests at most one output token. It does not enter the agent loop or session history.

## Cost model

All prices are per million tokens and come from the selected model's `model.cost.cacheRead` and `model.cost.cacheWrite` rates (with `model.cost.input` used for the avoided full-input estimate). When Anthropic reports `usage.cacheWrite1h`, it is a subset of cache writes with a longer retention charge and must be accounted for separately by pricing/telemetry; it is not added a second time to total cache writes. The 1-token response cost is additional and negligible for this comparison; reasoning-capable models may still charge reasoning tokens, so the default-off setting is important.

| State before probe | Probe prefix charge | Following real request | Approximate effect vs sending blind |
| --- | --- | --- | --- |
| Warm | `prefix tokens * cacheRead` | Reads the prefix; Anthropic documents that a cache read refreshes the cache TTL | Probe costs an extra prefix read. It is only worthwhile when it avoids a compaction that would rewrite/re-bill context or otherwise materially damage retained context. |
| Cold | `prefix tokens * cacheWrite` | Reads the prefix warmed by the probe | The probe writes the prefix and the real request reads it; relative to a blind cold request, the premium is the write multiplier, not two full-price requests. |
| No reported cache usage | Cannot distinguish warm from cold | Unknown | Do not probe that provider again in this session; fall back to the existing preflight decision. |

The configured cost gate compares the conservative probe estimate (the larger of cache-read and cache-write rate times the estimated prefix) with the full-input cost of the context whose preflight decision would be changed. If the probe estimate is not lower, it is skipped. This is a guardrail, not a provider billing guarantee.

## Evidence and assumptions

Measured locally: no live provider measurements were made for this feature. The implementation checks the returned normalized usage for positive cache-read or cache-write tokens and records the observed count. It rejects missing/zero cache usage as inconclusive and rejects output exceeding the requested one token.

Provider-doc assumptions: provider cache rates and cache behavior are represented by the model's published rate fields; Anthropic cache reads refresh TTL; `toolChoice: "none"` disables tool selection for supported adapters; `maxTokens: 1` limits normal generated output. These assumptions are not independently verified against live APIs here. Reasoning-token behavior and provider billing around a 1-token cap can differ, so probe output and reasoning cost remain a risk.

## Eligibility contract

A provider is eligible only when its adapter accepts `toolChoice: "none"`, returns cache usage in the normalized usage block, and returns a usable usage block with the one-token request. The implementation's explicit API capability list currently admits Anthropic messages, OpenAI completions/responses (including Codex responses), Google Generative AI/Vertex, Bedrock Converse, Mistral conversations, and pi-messages adapters for a runtime probe. Other APIs are marked unsupported before a request, with the failed `toolChoice:none` capability named. A listed provider that omits cache usage is marked unsupported for the remainder of that session. A provider that ignores the token limit is also marked unsupported.

If a response contains a tool call despite `toolChoice: "none"`, the response is discarded and never surfaced or executed. It is recorded as `probe_tool_call_leak` and treated as inconclusive.

## Safety and counters

The probe uses `completeSimple` directly, not the agent loop. Its cloned context plus trailing probe user message is request-local. It cannot append to session history, execute tools, or contribute to turn usage. The preflight never compacts because of a probe result: warm skips compaction; cold, inconclusive, errors and unsupported cases retain today's preflight behavior. Probe usage is represented only by cache-probe diagnostic counters.

Counters are persisted as `cache_probe_counter` diagnostics: `probe_warm`, `probe_cold`, `probe_inconclusive`, `probe_tool_call_leak`, `probe_unsupported_provider`, `probe_error`, `probe_skipped_disabled`, `probe_skipped_small`, `probe_skipped_cost`, and `probe_skipped_backoff`. The setting `compaction.cacheExpiryProbe` defaults to `false`.
