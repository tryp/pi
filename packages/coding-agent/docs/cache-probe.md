# Cache-state probe decision

The cache probe is an opt-in preflight for the existing cache-expiry compaction decision. It is considered only when a compaction decision is at stake, the prefix meets the existing 60,000-token minimum, and the idle gap is inside the configured uncertainty band: `CACHE_TTL_MS <= idleMs <= compaction.cacheExpiryProbeMaxIdleMs`. The TTL is 300,000 ms and the default maximum is 900,000 ms (15 minutes).

Outside the band we trust the measured idle/cache table rather than probing. Below the TTL, there is no cache-expiry compaction decision to make. Beyond 900 seconds, we assume cold and continue directly to the existing compaction decision without paying for a probe. The maximum is derived from the widest observed warm p99: 667 seconds for zai, with margin to 900 seconds. The setting defaults off (`compaction.cacheExpiryProbe: false`).

A probe reuses the current system prompt, tools, and message array, then appends one tiny request-local user message and requests at most one output token. It uses `toolChoice: "none"` and calls `completeSimple` directly, outside the agent loop.

## Cost model

Let `P` be the input-price cost of the full prefix. Rates are per million tokens and come from the selected model: `model.cost.cacheRead`, `model.cost.cacheWrite`, and `model.cost.input`. Anthropic's `usage.cacheWrite1h` is a reported subset of cache writes with a longer retention charge; it is not added a second time to total cache-write tokens. `Model.cost` does not expose a separate 1-hour write rate, so the reported split is retained in usage/telemetry pricing rather than invented in this probe gate.

| Case | Send blind | Probe plus send | Compaction | Decision |
| --- | --- | --- | --- | --- |
| Warm | about `0.1P` (cache read) | an extra about `0.1P` probe read on top of the real send | about `0.325P` for a 26% retained tail written at 1.25x | Probe can pay when it prevents an avoidable compaction. Anthropic documents that a cache read refreshes the TTL. |
| Cold | about `1.25P` (cache write) | probe writes at about `1.25P`, then the real request reads the warmed prefix | about `0.325P` for that retained tail | A cold probe is not cheaper than compaction; relative to a blind cold send, its prefix premium is the write multiplier, not two full-price writes. The probe is a bet that the cache is still warm. |
| No cache usage reported | Unknown | probe may be billed as a full write | Existing decision | Treat as inconclusive, fall back, and mark provider unsupported for this session. |

Price alone cannot decide whether a probe is worthwhile. The probe's warm read costs about `0.1P`, while a compaction can cost about `0.325P`, but if the cache is actually cold the probe pays a write and does not avoid the cold-path cost. The price sanity check therefore only rejects models where the probe read rate is not below the estimated retained-tail rewrite rate: `cacheRead < 0.26 * cacheWrite`. The deciding gate is the uncertain idle band, not a claim that the probe is always cheaper.

The 1-token response charge is additional; reasoning-capable models may still charge reasoning tokens. This is a residual risk and one reason the setting remains off by default.

## Evidence and assumptions

No live probe has been measured. The only implementation evidence is the faux-provider test suite; no provider billing, cache survival, or 1-token response behavior was measured here. The 667-second zai warm p99 is an existing observation used to choose the 900-second band ceiling, not a measurement of this probe.

Provider-doc assumptions: model rates reflect billing; Anthropic cache reads refresh TTL; `toolChoice: "none"` prevents tool selection on supporting adapters; and `maxTokens: 1` limits normal output. These claims are not live-verified by this change. Reasoning-token behavior and provider billing around a one-token cap may vary.

## Eligibility contract

The provider must (a) accept `toolChoice: "none"`, (b) report cache usage, and (c) return a usable usage block with the one-token request. The nine-API allowlist in code is declared based on adapter contracts, not verified per provider with live calls: Anthropic messages, OpenAI completions, OpenAI responses, OpenAI Codex responses, Google Generative AI, Google Vertex, Bedrock Converse, Mistral conversations, and pi-messages. Other APIs are refused before sending, with the unsupported capability named. A listed API that omits cache usage or ignores the token cap is marked unsupported for the rest of that session.

If any tool call leaks despite `toolChoice: "none"`, the response is discarded, never surfaced or executed, and recorded as an inconclusive `probe_tool_call_leak`.

## Safety and counters

The request-local context is cloned and does not enter session history, execute tools, or contribute to turn usage. Warm skips compaction with `skippedReason: "probe-warm"`; cold proceeds with existing behavior and records that the probe warmed the cache. Inconclusive, error, and unsupported results fall back to existing preflight behavior.

Counters are persisted as `cache_probe_counter` diagnostics: `probe_warm`, `probe_cold`, `probe_inconclusive`, `probe_tool_call_leak`, `probe_unsupported_provider`, `probe_error`, `probe_skipped_disabled`, `probe_skipped_small`, `probe_skipped_cost`, `probe_skipped_backoff`, and `probe_skipped_outside_band`.

## Head probe (opt-in, `cacheProbeHead`)

A full-prefix probe pays one cache read of the whole context. The head probe pays one cache read of
the conversation's first few thousand tokens instead, because cache matching is prefix-exact: pi
marks breakpoints on the system prompt, the last tool and the last conversation message
(`packages/ai/src/api/openai-completions.ts:1213-1216`), so truncating at a message boundary keeps
the system and tool breakpoints byte-identical to the real request and still reads the same entries.

| Probe | Prefix read | Cost at ~830k context, `cacheRead` $0.30/M |
| --- | --- | --- |
| Full prefix | 830k tokens | ~$0.25 |
| Head | 5k tokens | ~$0.0015 |

The information is deliberately asymmetric, and the gate is built around it:

| Head result | Meaning | Action |
| --- | --- | --- |
| cold | The earliest cached block is gone; entries in one prompt age and refresh together for the providers we use | Trust it: record `probe_head_cold`, compact, do **not** pay for the full probe |
| warm | **Not proof** the deep prefix survived: a tail-only or per-block provider can report head-warm while the large prefix is cold | Escalate to the full probe (`probe_head_escalated`) unless the model carries an earned `cacheProbeHeadTrusted` flag |
| inconclusive / leak / error | No usable answer | Escalate when inconclusive; otherwise fall back to existing behaviour |

A warm head never authorises skipping compaction on its own. `cacheProbeHeadTrusted` exists so a
provider can earn that trust by measurement, and **no provider has earned it**: the flag is
absent everywhere, so head-warm always escalates today.

A head cannot be built when the conversation is a single message, when its prefix is below
`MIN_HEAD_PROBE_TOKENS` (2,048), or when the first message alone already exceeds the 5k budget; all
three fall back to the full probe with `probe_head_failed`. That fallback is why the feature is safe
to leave enabled for a long first turn.
