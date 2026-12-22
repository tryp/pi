import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentMessage, AgentTool } from "@earendil-works/pi-agent-core";
import { type Api, type AssistantMessage, createAssistantMessageEventStream, type Model } from "@earendil-works/pi-ai";
import type { Message } from "@earendil-works/pi-ai/compat";
import { Type } from "typebox";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	AgentSession,
	type AgentSessionEvent,
	CONTEXT_BORDERLINE_FRACTION,
	CONTEXT_GUARD_ERROR_MESSAGE,
	isContextGuardRefusal,
} from "../src/core/agent-session.ts";
import { AuthStorage } from "../src/core/auth-storage.ts";
import { CACHE_TTL_MS } from "../src/core/cache-stats.ts";
import { CacheTtlEstimator } from "../src/core/cache-ttl.ts";
import {
	estimateContextTokens,
	estimateToolSchemaTokens,
	resolveCompactionTrigger,
	shouldCompact,
} from "../src/core/compaction/compaction.ts";
import { DefaultResourceLoader } from "../src/core/resource-loader.ts";
import { createAgentSession } from "../src/core/sdk.ts";
import { type SessionEntry, SessionManager } from "../src/core/session-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { createModelRegistry, getModelRuntime } from "./model-runtime-test-utils.ts";

const now = Date.now();

function userMessage(text: string): AgentMessage {
	return { role: "user", content: [{ type: "text", text }], timestamp: now } as AgentMessage;
}

function guardRefusalMessage(estimated = 204_260, threshold = 170_000): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text: "" }],
		provider: "anthropic",
		model: "claude-sonnet-4-6",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "error",
		errorMessage: `${CONTEXT_GUARD_ERROR_MESSAGE} (estimated ${estimated} tokens, threshold ${threshold})`,
		timestamp: now,
	} as AssistantMessage;
}

function estimate(messages: AgentMessage[], tools: readonly unknown[] = []): number {
	return estimateContextTokens(messages).tokens + estimateToolSchemaTokens(tools);
}

/**
 * The pre-send gates under test are private: they are driven by the SDK and by
 * post-run handling, not called by extensions. Declaring the shape once keeps the
 * tests free of `any` while still exercising the real methods.
 */
type SessionInternals = {
	_checkCompaction(message: AssistantMessage, skipAbortedCheck?: boolean): Promise<boolean>;
	_runAutoCompaction(reason: "overflow" | "threshold" | "cache-expiry", willRetry: boolean): Promise<boolean>;
	_isRetryableError(message: AssistantMessage): boolean;
	_transportAbortRetryAllowed(): boolean;
	_transportAbortRetryHasCompactionBudget(): boolean;
	compactBeforeSubmit(): Promise<AgentMessage[] | undefined>;
	_probeCacheState(model: unknown): Promise<{ kind: string; reason?: string; tokens?: number }>;
	_resolveCompactionTrigger(
		settings: ReturnType<SettingsManager["getCompactionSettings"]>,
	): ReturnType<typeof resolveCompactionTrigger>;
	_compactionEventLimits(
		settings: ReturnType<SettingsManager["getCompactionSettings"]>,
		resolution: ReturnType<typeof resolveCompactionTrigger>,
	): Record<string, unknown>;
};

const internals = AgentSession.prototype as unknown as SessionInternals;

/**
 * Minimal session surface used by `_checkCompaction`, `compactBeforeSubmit`, and
 * `_transportAbortRetryAllowed`. Each test only provides what the method reads.
 */
function fakeSession(options: {
	messages: AgentMessage[];
	maxContextTokens?: number;
	enabled?: boolean;
	compactionCalls?: Array<[string, boolean]>;
	overflowRecoveryAttempted?: boolean;
	tools?: readonly unknown[];
	cacheExpiryPreflight?: boolean;
	cacheExpiryProbe?: boolean;
	cacheProbeHead?: boolean;
	cacheExpiryPreflightMinTokens?: number;
	probeResult?: { kind: "warm" | "cold" | "inconclusive" | "error" | "unsupported"; reason?: string; tokens?: number };
	probeResults?: Array<{ kind: "warm" | "cold" | "inconclusive" | "error" | "unsupported"; reason?: string; tokens?: number }>;
	probeCalls?: number[];
	headTrusted?: boolean;
	cacheReadRate?: number;
	hasExtensionCompactor?: boolean;
	priorRequestTimestamp?: number | null;
	alreadyCompacted?: boolean;
	isCompacting?: boolean;
	cacheTtlEstimator?: CacheTtlEstimator;
}) {
	const emitted: Array<Record<string, unknown>> = [];
	const failedEvents: Array<Record<string, unknown>> = [];
	const diagnostics: Array<Record<string, unknown>> = [];
	const priorRequest =
		options.priorRequestTimestamp == null
			? []
			: ([
					{
						type: "message",
						id: "prior-request",
						parentId: null,
						timestamp: options.priorRequestTimestamp,
						message: {
							role: "assistant",
							provider: "anthropic",
							model: "claude-sonnet-4-6",
							content: [{ type: "text", text: "previous" }],
							usage: {
								input: 1_000,
								cacheRead: 0,
								cacheWrite: 0,
								output: 0,
								totalTokens: 1_000,
								cost: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, total: 0 },
							},
							stopReason: "stop",
							timestamp: options.priorRequestTimestamp,
						},
					},
				] as unknown as SessionEntry[]);
	const session = {
		model: {
			provider: "anthropic",
			api: "anthropic-messages",
			id: "claude-sonnet-4-6",
			contextWindow: 200_000,
			cost: { input: 3, cacheRead: options.cacheReadRate ?? 0.3, cacheWrite: 3, output: 15 },
			...(options.headTrusted ? { cacheProbeHeadTrusted: true } : {}),
		},
		isCompacting: options.isCompacting ?? false,
		agent: { state: { messages: options.messages, tools: options.tools ?? [], systemPrompt: "system" } },
		sessionManager: { getBranch: () => priorRequest },
		_lastCacheMissReferenceTimestamp: () => options.priorRequestTimestamp ?? undefined,
		settingsManager: {
			getCompactionSettings: () => ({
				enabled: options.enabled ?? true,
				cacheExpiryProbe: options.cacheExpiryProbe ?? false,
				cacheProbeHead: options.cacheProbeHead ?? false,
				maxContextTokens: options.maxContextTokens,
				reserveTokens: 16_384,
				keepRecentTokens: 1,
				cacheExpiryPreflight: options.cacheExpiryPreflight ?? true,
				cacheExpiryPreflightMinTokens: options.cacheExpiryPreflightMinTokens ?? 60_000,
			}),
		},
		_appendDiagnostic: (data: Record<string, unknown>) => diagnostics.push(data),
		_extensionRunner: { hasHandlers: () => options.hasExtensionCompactor ?? false },
		_cacheExpiryPreflightOutcome: undefined as string | undefined,
		_cacheTtlEstimator: options.cacheTtlEstimator,
		_cacheProbeUnsupportedProviders: new Set<string>(),
		_cacheProbeAttempted: false,
		_probeCacheState: async () => {
			options.probeCalls?.push(1);
			const queued = options.probeResults?.shift();
			return queued ?? options.probeResult ?? { kind: "error", reason: "not stubbed" };
		},
		_emit: (event: Record<string, unknown>) => {
			emitted.push(event);
		},
		_lastPreSendCompactionMark: options.alreadyCompacted
			? {
					length: options.messages.length,
					lastMessage: options.messages[options.messages.length - 1] ?? null,
					// "Already compacted" means nothing was added since, so growth is zero.
					estimatedTokens: estimate(options.messages, options.tools ?? []),
				}
			: null,
		_emitSessionCompactFailed: async (event: Record<string, unknown>) => {
			failedEvents.push(event);
		},
		_overflowRecoveryAttempted: options.overflowRecoveryAttempted ?? false,
		_runAutoCompaction: async (reason: string, willRetry: boolean) => {
			options.compactionCalls?.push([reason, willRetry]);
			if (reason === "cache-expiry") session._cacheExpiryPreflightOutcome = "compacted";
			// Stand in for the real rewrite of agent state from the new session context.
			session.agent.state.messages = [userMessage("compacted")];
			return true;
		},
	};
	return { session, emitted, failedEvents, diagnostics };
}

/** Long conversation of small messages: big enough for the preflight, small enough for a 5k head. */
function manyMessages(): AgentMessage[] {
	return Array.from({ length: 200 }, (_, index) => userMessage(`${index}${"m".repeat(2_000)}`));
}

describe("context guard refusal classification", () => {
	it("recognizes the guard marker with and without the diagnostic suffix", () => {
		expect(isContextGuardRefusal(guardRefusalMessage())).toBe(true);
		expect(
			isContextGuardRefusal({ ...guardRefusalMessage(), errorMessage: CONTEXT_GUARD_ERROR_MESSAGE } as never),
		).toBe(true);
	});

	it("does not classify unrelated errors as a guard refusal", () => {
		const other = { ...guardRefusalMessage(), errorMessage: "This operation was aborted" } as AssistantMessage;
		expect(isContextGuardRefusal(other)).toBe(false);
		expect(isContextGuardRefusal({ ...guardRefusalMessage(), errorMessage: undefined } as never)).toBe(false);
	});
});

describe("guard refusal recovery", () => {
	it("compacts and retries the interrupted turn instead of failing it", async () => {
		const calls: Array<[string, boolean]> = [];
		const { session } = fakeSession({
			messages: [userMessage("x".repeat(4_000))],
			maxContextTokens: 100,
			compactionCalls: calls,
		});

		const shouldContinue = await internals._checkCompaction.call(
			session as unknown as SessionInternals,
			guardRefusalMessage(),
		);

		expect(calls).toEqual([["threshold", true]]);
		expect(shouldContinue).toBe(true);
		expect(session._overflowRecoveryAttempted).toBe(true);
	});

	it("fails the turn instead of looping when the recovery already ran once", async () => {
		const calls: Array<[string, boolean]> = [];
		const { session, emitted } = fakeSession({
			messages: [userMessage("x".repeat(4_000))],
			maxContextTokens: 100,
			compactionCalls: calls,
			overflowRecoveryAttempted: true,
		});

		const shouldContinue = await internals._checkCompaction.call(
			session as unknown as SessionInternals,
			guardRefusalMessage(),
		);

		expect(calls).toEqual([]);
		expect(shouldContinue).toBe(false);
		expect(emitted).toHaveLength(1);
		expect(emitted[0]?.errorMessage).toContain("Context guard recovery failed after one recovery attempt");
	});

	it("leaves ordinary threshold compaction non-retrying", async () => {
		const calls: Array<[string, boolean]> = [];
		const { session } = fakeSession({
			messages: [userMessage("x".repeat(4_000))],
			maxContextTokens: 100,
			compactionCalls: calls,
		});

		const ordinaryError = { ...guardRefusalMessage(), errorMessage: "overloaded_error" } as AssistantMessage;
		const shouldContinue = await internals._checkCompaction.call(
			session as unknown as SessionInternals,
			ordinaryError,
		);

		expect(calls).toEqual([["threshold", false]]);
		expect(session._overflowRecoveryAttempted).toBe(false);
		expect(shouldContinue).toBe(true);
	});
});

describe("transport abort retry gate", () => {
	function gateAt(maxContextTokens: number | undefined, enabled = true) {
		const messages = [userMessage("m".repeat(400))];
		const { session } = fakeSession({ messages, maxContextTokens, enabled });
		const target = session as unknown as SessionInternals;
		// The gate delegates its budget question to a second private method, and a
		// plain-object fake does not inherit it from the prototype. Bind the real one
		// so this test still exercises production code rather than restating it.
		Object.assign(target, {
			_transportAbortRetryHasCompactionBudget: internals._transportAbortRetryHasCompactionBudget.bind(target),
		});
		return internals._transportAbortRetryAllowed.call(target);
	}

	it("allows a retry only when the failed request was comfortably under the limit", () => {
		const messages = [userMessage("m".repeat(400))];
		const size = estimate(messages);
		// Below the borderline: the request was not near the limit, so a transport
		// abort is a dropped connection rather than a size rejection.
		expect(gateAt(Math.ceil(size / CONTEXT_BORDERLINE_FRACTION) + 10)).toBe(true);
	});

	it("withholds the retry at or above the borderline", () => {
		const messages = [userMessage("m".repeat(400))];
		const size = estimate(messages);
		// At 0.9 x L > size: inside the band compactBeforeSubmit handles, so a
		// transport abort here is not retried even though it is under the hard limit.
		expect(gateAt(Math.ceil(size / 0.95))).toBe(false);
		// Over the hard limit.
		expect(gateAt(Math.floor(size / 2))).toBe(false);
	});

	it("uses the model-relative limit when no absolute cap is configured", () => {
		expect(gateAt(undefined)).toBe(true);
		expect(gateAt(170_000, false)).toBe(false);
	});
});

describe("pre-send compaction gate", () => {
	it("compacts before submitting when the estimate is at or above the borderline", async () => {
		const messages = [userMessage("m".repeat(4_000))];
		const size = estimate(messages);
		const calls: Array<[string, boolean]> = [];
		const { session } = fakeSession({ messages, maxContextTokens: Math.ceil(size / 0.95), compactionCalls: calls });

		const compacted = await internals.compactBeforeSubmit.call(session as unknown as SessionInternals);

		expect(calls).toEqual([["threshold", false]]);
		expect(compacted).toEqual([userMessage("compacted")]);
	});

	it("does not compact when the estimate is below the borderline", async () => {
		const messages = [userMessage("m".repeat(4_000))];
		const size = estimate(messages);
		const calls: Array<[string, boolean]> = [];
		const { session } = fakeSession({ messages, maxContextTokens: Math.ceil(size / 0.5), compactionCalls: calls });

		const compacted = await internals.compactBeforeSubmit.call(session as unknown as SessionInternals);

		expect(calls).toEqual([]);
		expect(compacted).toBeUndefined();
	});

	it("does not compact twice for the same post-compaction message list", async () => {
		const messages = [userMessage("m".repeat(4_000))];
		const size = estimate(messages);
		const calls: Array<[string, boolean]> = [];
		const { session } = fakeSession({ messages, maxContextTokens: Math.ceil(size / 0.95), compactionCalls: calls });

		// The stub rewrites agent state, so the second call sees the post-compaction
		// list and must not compact again with no new messages.
		expect(await internals.compactBeforeSubmit.call(session as unknown as SessionInternals)).toEqual([
			userMessage("compacted"),
		]);
		expect(await internals.compactBeforeSubmit.call(session as unknown as SessionInternals)).toBeUndefined();
		expect(calls).toHaveLength(1);
	});

	it("allows a later attempt when a compaction changed nothing", async () => {
		const messages = [userMessage("m".repeat(4_000))];
		const size = estimate(messages);
		const calls: Array<[string, boolean]> = [];
		const { session } = fakeSession({ messages, maxContextTokens: Math.ceil(size / 0.95), compactionCalls: calls });
		// A compaction that returns without rewriting agent state (nothing left to
		// compact) must not latch: the next request has to be able to try again.
		session._runAutoCompaction = async (reason: string, willRetry: boolean) => {
			calls.push([reason, willRetry]);
			return false;
		};

		expect(await internals.compactBeforeSubmit.call(session as unknown as SessionInternals)).toBeUndefined();
		expect(await internals.compactBeforeSubmit.call(session as unknown as SessionInternals)).toBeUndefined();
		expect(calls).toHaveLength(2);
	});

	it("precompacts before submit when the cache expired and context exceeds the minimum", async () => {
		const messages = [userMessage("m".repeat(60_000 * 4))];
		const calls: Array<[string, boolean]> = [];
		const { session, diagnostics } = fakeSession({
			messages,
			cacheExpiryPreflight: true,
			hasExtensionCompactor: true,
			priorRequestTimestamp: Date.now() - CACHE_TTL_MS,
			compactionCalls: calls,
		});

		const compacted = await internals.compactBeforeSubmit.call(session as unknown as SessionInternals);

		expect(calls).toEqual([["cache-expiry", false]]);
		expect(compacted).toEqual([userMessage("compacted")]);
		const preflight = diagnostics.find((entry) => entry.kind === "cache_expiry_preflight");
		expect(preflight).toMatchObject({
			kind: "cache_expiry_preflight",
			idleMs: expect.any(Number),
			ttlMs: CACHE_TTL_MS,
			minTokens: 60_000,
			fired: true,
			skippedReason: null,
			tokensAfter: expect.any(Number),
			savedTokens: expect.any(Number),
			model: "claude-sonnet-4-6",
			provider: "anthropic",
		});
		expect(preflight?.savedTokens).toBeGreaterThan(0);
	});

	it("uses the dynamic provider/model TTL and records its provenance in preflight diagnostics", async () => {
		const messages = [userMessage("m".repeat(60_000 * 4))];
		const calls: Array<[string, boolean]> = [];
		const estimator = new CacheTtlEstimator();
		estimator.recordWarm("anthropic", "claude-sonnet-4-6", 600_000);
		const { session, diagnostics } = fakeSession({
			messages,
			cacheExpiryPreflight: true,
			hasExtensionCompactor: true,
			priorRequestTimestamp: Date.now() - 500_000,
			cacheTtlEstimator: estimator,
			compactionCalls: calls,
		});
		await internals.compactBeforeSubmit.call(session as unknown as SessionInternals);
		expect(calls).toEqual([]);
		expect(diagnostics.find((entry) => entry.kind === "cache_expiry_preflight")).toMatchObject({
			ttlMs: 600_000,
			baseTtlMs: 600_000,
			ttlSource: "warm",
			ttlExplorationMs: 0,
			ttlWarmSamples: 1,
			ttlColdSamples: 0,
			fired: false,
			skippedReason: "cache-live",
		});
	});

	it("probe-warm: suppresses cache-expiry compaction and does not alter history", async () => {
		const messages = [userMessage("m".repeat(60_000 * 4))];
		const calls: Array<[string, boolean]> = [];
		const probeCalls: number[] = [];
		const { session, diagnostics } = fakeSession({
			messages,
			cacheExpiryProbe: true,
			probeResult: { kind: "warm", tokens: 60_000 },
			probeCalls,
			hasExtensionCompactor: true,
			priorRequestTimestamp: Date.now() - CACHE_TTL_MS - 1,
			compactionCalls: calls,
		});

		await internals.compactBeforeSubmit.call(session as unknown as SessionInternals);

		expect(probeCalls).toHaveLength(1);
		expect(calls).toEqual([]);
		expect(session.agent.state.messages).toBe(messages);
		expect(diagnostics).toContainEqual(expect.objectContaining({ kind: "cache_expiry_preflight", fired: false, skippedReason: "probe-warm" }));
		await internals.compactBeforeSubmit.call(session as unknown as SessionInternals);
		expect(probeCalls).toHaveLength(1);
		expect(diagnostics).toContainEqual(expect.objectContaining({ counter: "probe_skipped_backoff" }));
	});

	it("probe-cold: records a warmed cache and continues to compaction", async () => {
		const messages = [userMessage("m".repeat(60_000 * 4))];
		const calls: Array<[string, boolean]> = [];
		const { session, diagnostics } = fakeSession({
			messages,
			cacheExpiryProbe: true,
			probeResult: { kind: "cold", tokens: 60_000 },
			hasExtensionCompactor: true,
			priorRequestTimestamp: Date.now() - CACHE_TTL_MS - 1,
			compactionCalls: calls,
		});

		await internals.compactBeforeSubmit.call(session as unknown as SessionInternals);

		expect(calls).toEqual([["cache-expiry", false]]);
		expect(diagnostics).toContainEqual(expect.objectContaining({ kind: "cache_expiry_preflight", probeWarmedCache: true }));
	});

	it("probe-inconclusive: falls back to existing compaction and marks provider unsupported", async () => {
		const calls: Array<[string, boolean]> = [];
		const { session, diagnostics } = fakeSession({
			messages: [userMessage("m".repeat(60_000 * 4))],
			cacheExpiryProbe: true,
			probeResult: { kind: "inconclusive", reason: "cache-usage-missing" },
			hasExtensionCompactor: true,
			priorRequestTimestamp: Date.now() - CACHE_TTL_MS - 1,
			compactionCalls: calls,
		});
		await internals.compactBeforeSubmit.call(session as unknown as SessionInternals);
		expect(calls).toEqual([["cache-expiry", false]]);
		expect(session._cacheProbeUnsupportedProviders.has("anthropic")).toBe(true);
		expect(diagnostics).toContainEqual(expect.objectContaining({ counter: "probe_inconclusive" }));
	});

	it("probe-error: falls back to existing compaction and records the error", async () => {
		const calls: Array<[string, boolean]> = [];
		const { session, diagnostics } = fakeSession({
			messages: [userMessage("m".repeat(60_000 * 4))],
			cacheExpiryProbe: true,
			probeResult: { kind: "error", reason: "offline" },
			hasExtensionCompactor: true,
			priorRequestTimestamp: Date.now() - CACHE_TTL_MS - 1,
			compactionCalls: calls,
		});
		await internals.compactBeforeSubmit.call(session as unknown as SessionInternals);
		expect(calls).toEqual([["cache-expiry", false]]);
		expect(diagnostics).toContainEqual(expect.objectContaining({ counter: "probe_error", detail: "offline" }));
	});

	it("probe-small: skips below the configured prefix size without calling the provider", async () => {
		const probeCalls: number[] = [];
		const { session, diagnostics } = fakeSession({
			messages: [userMessage("small context")],
			cacheExpiryProbe: true,
			cacheExpiryPreflightMinTokens: 60_000,
			probeCalls,
			hasExtensionCompactor: true,
			priorRequestTimestamp: Date.now() - CACHE_TTL_MS - 1,
		});
		await internals.compactBeforeSubmit.call(session as unknown as SessionInternals);
		expect(probeCalls).toHaveLength(0);
		expect(diagnostics).toContainEqual(expect.objectContaining({ counter: "probe_skipped_small" }));
	});

	it("probe-cost: skips when the probe read costs at least the compaction cost", async () => {
		const probeCalls: number[] = [];
		const { session, diagnostics } = fakeSession({
			messages: [userMessage("m".repeat(60_000 * 4))],
			cacheExpiryProbe: true,
			cacheReadRate: 3,
			probeCalls,
			hasExtensionCompactor: true,
			priorRequestTimestamp: Date.now() - CACHE_TTL_MS - 1,
		});
		await internals.compactBeforeSubmit.call(session as unknown as SessionInternals);
		expect(probeCalls).toHaveLength(0);
		expect(diagnostics).toContainEqual(expect.objectContaining({ counter: "probe_skipped_cost" }));
	});

	it("probe-outside-band: assumes cold and compacts without probing after 900 seconds", async () => {
		const probeCalls: number[] = [];
		const calls: Array<[string, boolean]> = [];
		const { session, diagnostics } = fakeSession({
			messages: [userMessage("m".repeat(60_000 * 4))],
			cacheExpiryProbe: true,
			probeCalls,
			hasExtensionCompactor: true,
			priorRequestTimestamp: Date.now() - 900_001,
			compactionCalls: calls,
		});
		await internals.compactBeforeSubmit.call(session as unknown as SessionInternals);
		expect(probeCalls).toHaveLength(0);
		expect(calls).toEqual([["cache-expiry", false]]);
		expect(diagnostics).toContainEqual(expect.objectContaining({ counter: "probe_skipped_outside_band" }));
	});

	it("probe-head-cold: skips the expensive full probe and still compacts", async () => {
		const probeCalls: number[] = [];
		const calls: Array<[string, boolean]> = [];
		const { session, diagnostics } = fakeSession({
			messages: manyMessages(),
			cacheExpiryProbe: true,
			cacheProbeHead: true,
			probeResults: [{ kind: "cold", tokens: 2_100 }],
			probeCalls,
			compactionCalls: calls,
			hasExtensionCompactor: true,
			priorRequestTimestamp: Date.now() - CACHE_TTL_MS - 1,
		});
		await internals.compactBeforeSubmit.call(session as unknown as SessionInternals);
		expect(probeCalls).toHaveLength(1);
		expect(calls).toEqual([["cache-expiry", false]]);
		expect(diagnostics).toContainEqual(expect.objectContaining({ counter: "probe_head_cold" }));
	});

	it("probe-head-warm-untrusted: escalates to the full probe instead of trusting the head", async () => {
		const probeCalls: number[] = [];
		const { session, diagnostics } = fakeSession({
			messages: manyMessages(),
			cacheExpiryProbe: true,
			cacheProbeHead: true,
			probeResults: [
				{ kind: "warm", tokens: 2_100 },
				{ kind: "warm", tokens: 120_000 },
			],
			probeCalls,
			hasExtensionCompactor: true,
			priorRequestTimestamp: Date.now() - CACHE_TTL_MS - 1,
		});
		await internals.compactBeforeSubmit.call(session as unknown as SessionInternals);
		expect(probeCalls).toHaveLength(2);
		expect(diagnostics).toContainEqual(expect.objectContaining({ counter: "probe_head_escalated" }));
	});

	it("probe-head-warm-full-cold: a warm head never authorises skipping compaction", async () => {
		const probeCalls: number[] = [];
		const calls: Array<[string, boolean]> = [];
		const { session } = fakeSession({
			messages: manyMessages(),
			cacheExpiryProbe: true,
			cacheProbeHead: true,
			probeResults: [
				{ kind: "warm", tokens: 2_100 },
				{ kind: "cold", tokens: 120_000 },
			],
			probeCalls,
			compactionCalls: calls,
			hasExtensionCompactor: true,
			priorRequestTimestamp: Date.now() - CACHE_TTL_MS - 1,
		});
		await internals.compactBeforeSubmit.call(session as unknown as SessionInternals);
		expect(probeCalls).toHaveLength(2);
		expect(calls).toEqual([["cache-expiry", false]]);
	});

	it("probe-head-warm-trusted: only the earned trust flag unlocks skipping compaction", async () => {
		const probeCalls: number[] = [];
		const calls: Array<[string, boolean]> = [];
		const { session, diagnostics } = fakeSession({
			messages: manyMessages(),
			cacheExpiryProbe: true,
			cacheProbeHead: true,
			headTrusted: true,
			probeResults: [{ kind: "warm", tokens: 2_100 }],
			probeCalls,
			compactionCalls: calls,
			hasExtensionCompactor: true,
			priorRequestTimestamp: Date.now() - CACHE_TTL_MS - 1,
		});
		await internals.compactBeforeSubmit.call(session as unknown as SessionInternals);
		expect(probeCalls).toHaveLength(1);
		expect(calls).toEqual([]);
		expect(diagnostics).toContainEqual(expect.objectContaining({ counter: "probe_head_warm_trusted" }));
	});

	it("probe-disabled: never calls the provider", async () => {
		const probeCalls: number[] = [];
		const { session } = fakeSession({
			messages: [userMessage("m".repeat(60_000 * 4))],
			hasExtensionCompactor: true,
			priorRequestTimestamp: Date.now() - CACHE_TTL_MS - 1,
			probeCalls,
		});
		await internals.compactBeforeSubmit.call(session as unknown as SessionInternals);
		expect(probeCalls).toHaveLength(0);
	});

	it("does not re-arm the cache-expiry preflight for a delivered message above the size floor", async () => {
		// Post-compaction context that is still above cacheExpiryPreflightMinTokens, i.e.
		// the p90 shape (retained tail 46k + summary 30k). Here a delivery that appends a
		// few hundred tokens used to change the message count and re-arm the preflight.
		const messages = [userMessage("m".repeat(60_000 * 4))];
		const calls: Array<[string, boolean]> = [];
		const { session, diagnostics } = fakeSession({
			messages,
			cacheExpiryPreflight: true,
			hasExtensionCompactor: true,
			priorRequestTimestamp: Date.now() - CACHE_TTL_MS,
			compactionCalls: calls,
		});
		const retained = userMessage("r".repeat(60_000 * 4));
		session._runAutoCompaction = async (reason: string, willRetry: boolean) => {
			calls.push([reason, willRetry]);
			session._cacheExpiryPreflightOutcome = "compacted";
			session.agent.state.messages = [retained];
			return true;
		};

		expect(await internals.compactBeforeSubmit.call(session as unknown as SessionInternals)).toEqual([retained]);
		expect(calls).toEqual([["cache-expiry", false]]);

		// A delivery arrives as a user message and appends. It is not new work.
		session.agent.state.messages = [...session.agent.state.messages, userMessage("New intercom message above.")];

		expect(await internals.compactBeforeSubmit.call(session as unknown as SessionInternals)).toBeUndefined();
		expect(calls).toHaveLength(1);
		expect(diagnostics.at(-1)).toMatchObject({
			fired: false,
			skippedReason: "below-growth-floor",
			prefixUnchanged: true,
			minGrowthTokens: 15_001,
		});
	});

	it("still compacts for cache expiry when real work was added since the last compaction", async () => {
		const messages = [userMessage("m".repeat(60_000 * 4))];
		const calls: Array<[string, boolean]> = [];
		const { session } = fakeSession({
			messages,
			cacheExpiryPreflight: true,
			hasExtensionCompactor: true,
			priorRequestTimestamp: Date.now() - CACHE_TTL_MS,
			compactionCalls: calls,
		});
		const retained = userMessage("r".repeat(60_000 * 4));
		session._runAutoCompaction = async (reason: string, willRetry: boolean) => {
			calls.push([reason, willRetry]);
			session._cacheExpiryPreflightOutcome = "compacted";
			session.agent.state.messages = [retained];
			return true;
		};

		expect(await internals.compactBeforeSubmit.call(session as unknown as SessionInternals)).toEqual([retained]);

		// Substantial new content: well above the growth floor.
		session.agent.state.messages = [...session.agent.state.messages, userMessage("w".repeat(80_000 * 4))];

		expect(await internals.compactBeforeSubmit.call(session as unknown as SessionInternals)).toEqual([retained]);
		expect(calls).toEqual([
			["cache-expiry", false],
			["cache-expiry", false],
		]);
	});

	it("requires scaled growth after a large retained tail before repeating cache-expiry", async () => {
		const messages = [userMessage("m".repeat(150_000 * 4))];
		const calls: Array<[string, boolean]> = [];
		const { session } = fakeSession({
			messages,
			cacheExpiryPreflight: true,
			hasExtensionCompactor: true,
			priorRequestTimestamp: Date.now() - CACHE_TTL_MS,
			compactionCalls: calls,
		});
		const retained = userMessage("r".repeat(150_000 * 4));
		session._runAutoCompaction = async (reason: string, willRetry: boolean) => {
			calls.push([reason, willRetry]);
			session._cacheExpiryPreflightOutcome = "compacted";
			session.agent.state.messages = [retained];
			return true;
		};

		expect(await internals.compactBeforeSubmit.call(session as unknown as SessionInternals)).toEqual([retained]);
		// 30k added on a 150k compacted context is only 20%, below the 25% floor.
		session.agent.state.messages = [...session.agent.state.messages, userMessage("w".repeat(30_000 * 4))];
		expect(await internals.compactBeforeSubmit.call(session as unknown as SessionInternals)).toBeUndefined();
		expect(calls).toEqual([["cache-expiry", false]]);
	});

	it("still compacts for cache expiry after enough new work following a large retained tail", async () => {
		const messages = [userMessage("m".repeat(150_000 * 4))];
		const calls: Array<[string, boolean]> = [];
		const { session } = fakeSession({
			messages,
			cacheExpiryPreflight: true,
			hasExtensionCompactor: true,
			priorRequestTimestamp: Date.now() - CACHE_TTL_MS,
			compactionCalls: calls,
		});
		const retained = userMessage("r".repeat(150_000 * 4));
		session._runAutoCompaction = async (reason: string, willRetry: boolean) => {
			calls.push([reason, willRetry]);
			session._cacheExpiryPreflightOutcome = "compacted";
			session.agent.state.messages = [retained];
			return true;
		};

		expect(await internals.compactBeforeSubmit.call(session as unknown as SessionInternals)).toEqual([retained]);
		session.agent.state.messages = [...session.agent.state.messages, userMessage("w".repeat(40_000 * 4))];
		expect(await internals.compactBeforeSubmit.call(session as unknown as SessionInternals)).toEqual([retained]);
		expect(calls).toEqual([
			["cache-expiry", false],
			["cache-expiry", false],
		]);
	});

	it("skips cache-expiry preflight without a session_before_compact handler", async () => {
		const messages = [userMessage("m".repeat(60_000 * 4))];
		const calls: Array<[string, boolean]> = [];
		const { session, diagnostics, emitted, failedEvents } = fakeSession({
			messages,
			priorRequestTimestamp: Date.now() - CACHE_TTL_MS,
			compactionCalls: calls,
		});

		await internals.compactBeforeSubmit.call(session as unknown as SessionInternals);

		expect(calls).toEqual([]);
		expect(emitted).toEqual([]);
		expect(failedEvents).toEqual([]);
		expect(diagnostics.find((entry) => entry.kind === "cache_expiry_preflight")).toMatchObject({
			kind: "cache_expiry_preflight",
			fired: false,
			skippedReason: "no-extension-compactor",
			tokensAfter: null,
			savedTokens: null,
		});
	});

	it("still runs threshold compaction when cache-expiry declines near the limit", async () => {
		const messages = [userMessage("m".repeat(60_000 * 4))];
		const size = estimate(messages);
		const calls: Array<[string, boolean]> = [];
		const { session, diagnostics } = fakeSession({
			messages,
			maxContextTokens: Math.ceil(size / 0.95),
			cacheExpiryPreflight: true,
			hasExtensionCompactor: true,
			priorRequestTimestamp: Date.now() - CACHE_TTL_MS,
			compactionCalls: calls,
		});
		session._runAutoCompaction = async (reason: string, willRetry: boolean) => {
			calls.push([reason, willRetry]);
			if (reason === "cache-expiry") {
				session._cacheExpiryPreflightOutcome = "declined-no-extension-compactor";
				return false;
			}
			session.agent.state.messages = [userMessage("threshold compacted")];
			return false;
		};

		const compacted = await internals.compactBeforeSubmit.call(session as unknown as SessionInternals);

		expect(calls).toEqual([
			["cache-expiry", false],
			["threshold", false],
		]);
		expect(compacted).toEqual([userMessage("threshold compacted")]);
		expect(diagnostics.find((entry) => entry.kind === "cache_expiry_preflight")).toMatchObject({
			fired: false,
			skippedReason: "no-extension-compactor",
			tokensAfter: null,
			savedTokens: null,
		});
	});

	it("does not route cache-expiry compaction through guard recovery or overflow handling", async () => {
		const diagnostics: Array<Record<string, unknown>> = [];
		const session = {
			model: undefined,
			settingsManager: { getCompactionSettings: () => ({ enabled: true, reserveTokens: 16_384 }) },
			_resolveCompactionTrigger: () => ({ hardLimit: 100_000, reserveTokens: 16_384 }),
			_compactionEventLimits: () => ({}),
			_overflowRecoveryOutcome: "none",
			_appendDiagnostic: (data: Record<string, unknown>) => diagnostics.push(data),
			_emit: () => {},
		};

		await internals._runAutoCompaction.call(session as unknown as SessionInternals, "cache-expiry", false);

		expect(session._overflowRecoveryOutcome).toBe("none");
		expect(diagnostics).toEqual([]);
	});

	it.each([
		{
			label: "cache live",
			options: { priorRequestTimestamp: Date.now() - CACHE_TTL_MS + 60_000 },
			reason: "cache-live",
		},
		{
			label: "below minimum tokens",
			options: { priorRequestTimestamp: Date.now() - CACHE_TTL_MS, cacheExpiryPreflightMinTokens: 100_000 },
			reason: "below-min-tokens",
		},
		{ label: "no prior request", options: { priorRequestTimestamp: null }, reason: "no-prior-request" },
		{
			label: "setting disabled",
			options: { priorRequestTimestamp: now - CACHE_TTL_MS, cacheExpiryPreflight: false },
			reason: "setting-disabled",
		},
		{
			label: "compaction disabled",
			options: { priorRequestTimestamp: Date.now() - CACHE_TTL_MS, enabled: false },
			reason: "compaction-disabled",
			enabled: true,
		},
		{
			// Renamed from "already-compacted": identity is now the compacted prefix plus
			// a growth floor, not an exact message count, so the reason states the rule
			// that actually fired.
			label: "below the growth floor",
			options: { priorRequestTimestamp: Date.now() - CACHE_TTL_MS, alreadyCompacted: true },
			reason: "below-growth-floor",
		},
		{
			label: "compaction in progress",
			options: { priorRequestTimestamp: Date.now() - CACHE_TTL_MS, isCompacting: true },
			reason: "compacting",
		},
	])(
		"records a declined preflight when $label",
		async ({
			options,
			reason,
			enabled,
		}: {
			label: string;
			options: {
				priorRequestTimestamp?: number | null;
				cacheExpiryPreflightMinTokens?: number;
				enabled?: boolean;
				alreadyCompacted?: boolean;
				isCompacting?: boolean;
			};
			reason: string;
			enabled?: boolean;
		}) => {
			const messages = [userMessage("m".repeat(60_000 * 4))];
			const calls: Array<[string, boolean]> = [];
			const { session, diagnostics } = fakeSession({
				messages,
				cacheExpiryPreflight: enabled ?? reason !== "setting-disabled",
				compactionCalls: calls,
				...options,
			});

			await internals.compactBeforeSubmit.call(session as unknown as SessionInternals);

			expect(calls).toEqual([]);
			expect(diagnostics).toHaveLength(1);
			expect(diagnostics[0]).toMatchObject({
				kind: "cache_expiry_preflight",
				fired: false,
				skippedReason: reason,
				tokensAfter: null,
				savedTokens: null,
			});
		},
	);
});

it("recovers a refusal that crosses the limit only once tool schemas are counted", async () => {
	const messages = [userMessage("m".repeat(4_000))];
	// A tool schema large enough that the messages-only estimate stays under the limit
	// while the estimate the guard actually uses goes over it. This is the common shape
	// of a refusal: the guard fires the moment the estimate crosses the line, so the
	// overshoot is usually smaller than the tool schemas.
	const tools = [{ name: "t", description: "x".repeat(4_000), parameters: {} }];
	const messagesOnly = estimateContextTokens(messages).tokens;
	const schemaTokens = estimateToolSchemaTokens(tools);
	expect(schemaTokens).toBeGreaterThan(0);
	const maxContextTokens = messagesOnly + 1;
	expect(messagesOnly).toBeLessThanOrEqual(maxContextTokens);
	expect(messagesOnly + schemaTokens).toBeGreaterThan(maxContextTokens);

	const calls: Array<[string, boolean]> = [];
	const { session } = fakeSession({ messages, tools, maxContextTokens, compactionCalls: calls });

	// Before this threshold counted tool schemas, `shouldCompact` was false here and the
	// refusal was silently unhandled: no compaction, no event, and a message promising one.
	const handled = await internals._checkCompaction.call(
		session as unknown as SessionInternals,
		guardRefusalMessage(messagesOnly + schemaTokens, maxContextTokens),
	);
	expect(handled).toBe(true);
	expect(calls).toEqual([["threshold", true]]);
});

it("recovers a refusal even when the newest usage predates the last compaction", async () => {
	const calls: Array<[string, boolean]> = [];
	const { session } = fakeSession({ messages: [], maxContextTokens: 100, compactionCalls: calls });
	// A kept pre-compaction message carrying usage: the stale-usage heuristic would skip
	// compaction for a provider-reported error, but a refusal is a fresh local signal and
	// must still be recovered.
	session.agent.state.messages = [
		{
			...userMessage("m".repeat(4_000)),
			role: "assistant",
			usage: { input: 9_000, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 9_001 },
			timestamp: 1,
		} as never,
	];
	session.sessionManager.getBranch = () => [{ type: "compaction", timestamp: new Date(5).toISOString() }] as never;

	const handled = await internals._checkCompaction.call(session as unknown as SessionInternals, guardRefusalMessage());
	expect(handled).toBe(true);
	expect(calls).toEqual([["threshold", true]]);
});

describe("guard refusal is never retried", () => {
	it("vetoes the refusal even when its threshold digits collide with an HTTP status pattern", () => {
		const session = {
			model: { provider: "anthropic", id: "claude-sonnet-4-6", contextWindow: 200_000 },
			agent: { state: { messages: [], tools: [] } },
			settingsManager: {
				getCompactionSettings: () => ({ enabled: true, maxContextTokens: 5_000, reserveTokens: 16_384 }),
			},
			_transportAbortRetryAllowed: () => true,
		} as unknown as SessionInternals;
		// The shared retryable pattern matches a bare `500`, which is a substring of
		// the `threshold 5000` suffix, so the guard refusal would otherwise be retried
		// four times with backoff for a request that was never sent.
		expect(internals._isRetryableError.call(session, guardRefusalMessage(10_034, 5_000))).toBe(false);
	});
});

describe("pre-send gate end to end", () => {
	let tempDir: string;
	let cwd: string;
	let agentDir: string;

	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "pi-context-guard-"));
		cwd = join(tempDir, "project");
		agentDir = join(tempDir, "agent");
		mkdirSync(cwd, { recursive: true });
		mkdirSync(agentDir, { recursive: true });
	});

	afterEach(() => {
		vi.restoreAllMocks();
		if (tempDir) rmSync(tempDir, { recursive: true, force: true });
	});

	async function createRecoverySession(
		options: {
			beforeCompact?: "cancel" | "non-reducing" | "nothing" | "compaction";
			maxContextTokens?: number | null;
			cacheExpiryPreflight?: boolean;
			cacheExpiryPreflightMinTokens?: number;
		} = {},
	) {
		const api: Api = "openai-completions";
		const model: Model<Api> = {
			id: "capture-model",
			name: "Capture Model",
			api,
			provider: "capture-provider",
			baseUrl: "https://capture.invalid/v1",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128_000,
			maxTokens: 4_096,
		};
		const settingsManager = SettingsManager.inMemory({
			compaction: {
				enabled: true,
				...(options.maxContextTokens === null ? {} : { maxContextTokens: options.maxContextTokens ?? 20_000 }),
				keepRecentTokens: 20_000,
				cacheExpiryPreflightMinTokens: options.cacheExpiryPreflightMinTokens ?? 60_000,
				cacheExpiryPreflight: options.cacheExpiryPreflight ?? true,
			},
		});
		const authStorage = AuthStorage.create(join(agentDir, "auth.json"));
		await authStorage.modify(model.provider, async () => ({ type: "api_key", key: "test-api-key" }));
		const modelRegistry = await createModelRegistry(authStorage, join(agentDir, "models.json"));
		const hookCalls: number[] = [];
		const failedEvents: Array<{ reason: string; aborted?: boolean; willRetry: boolean; errorMessage?: string }> = [];
		const resourceLoader = new DefaultResourceLoader({
			cwd,
			agentDir,
			settingsManager,
			extensionFactories: [
				(pi) => {
					if (options.beforeCompact) {
						pi.on("session_before_compact", async (event) => {
							hookCalls.push(1);
							if (options.beforeCompact === "cancel") return { cancel: true };
							if (options.beforeCompact === "nothing") return undefined;
							const firstKeptEntryId =
								options.beforeCompact === "non-reducing"
									? (event.branchEntries.find((entry) => entry.type === "message")?.id ??
										event.preparation.firstKeptEntryId)
									: event.preparation.firstKeptEntryId;
							return {
								compaction: {
									summary: "test recovery summary",
									firstKeptEntryId,
									tokensBefore: event.preparation.tokensBefore,
								},
							};
						});
					}
					pi.on("session_compact_failed", async (event) => {
						failedEvents.push({
							reason: event.reason,
							aborted: event.aborted,
							willRetry: event.willRetry,
							errorMessage: event.errorMessage,
						});
					});
				},
			],
		});
		await resourceLoader.reload();
		const { session } = await createAgentSession({
			cwd,
			agentDir,
			model,
			modelRuntime: getModelRuntime(modelRegistry),
			settingsManager,
			resourceLoader,
			sessionManager: SessionManager.inMemory(cwd),
		});
		const compactionEndEvents: Extract<AgentSessionEvent, { type: "compaction_end" }>[] = [];
		session.subscribe((event) => {
			if (event.type === "compaction_end") compactionEndEvents.push(event);
		});
		return { session, modelRegistry, model, hookCalls, failedEvents, compactionEndEvents };
	}

	function appendHistory(
		session: AgentSession,
		model: Model<Api>,
		timestamp = now,
		userText = "history to summarize",
	): string {
		const firstMessageId = session.sessionManager.appendMessage({ ...userMessage(userText), timestamp } as Message);
		session.sessionManager.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: "prior answer" }],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: { input: 1_000, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 1_000 },
			stopReason: "stop",
			timestamp,
		} as Message);
		return firstMessageId;
	}

	it("feeds assistant message_end observations into the dynamic cache TTL estimator", async () => {
		const { session, modelRegistry, model } = await createRecoverySession({
			beforeCompact: "compaction",
			maxContextTokens: null,
			cacheExpiryPreflight: true,
			cacheExpiryPreflightMinTokens: 1,
		});
		try {
			session.sessionManager.appendMessage({
				role: "assistant",
				content: [{ type: "text", text: "prior" }],
				api: model.api,
				provider: model.provider,
				model: model.id,
				usage: { input: 1_000, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 1_000 },
				stopReason: "stop",
				timestamp: 1_000,
			} as Message);
			expect(session.getCacheTtlMs(400_000)).toBe(CACHE_TTL_MS);
			const warm = {
				role: "assistant",
				content: [{ type: "text", text: "warm" }],
				api: model.api,
				provider: model.provider,
				model: model.id,
				usage: { input: 1_000, output: 0, cacheRead: 10_000, cacheWrite: 0, totalTokens: 11_000 },
				stopReason: "stop",
				timestamp: 601_000,
			} as Message;
			Object.defineProperty(session, "getCacheMissAttribution", {
				configurable: true,
				value: () => ({ kind: "prefix_unchanged_client_side", evidence: "operations" }),
			});
			await (session as unknown as { _handleAgentEvent(event: unknown): Promise<void> })._handleAgentEvent({
				type: "message_end",
				message: warm,
			});
			expect(session.getCacheTtlMs(400_000)).toBe(600_000);
			expect(session.getCacheTtlMs(16_000)).toBeGreaterThan(600_000);
		} finally {
			session.dispose();
			modelRegistry.unregisterProvider(model.provider);
		}
	});

	it("declines cache-expiry without an extension summary and never calls the default summariser", async () => {
		const { session, modelRegistry, model, failedEvents, compactionEndEvents } = await createRecoverySession({
			beforeCompact: "nothing",
			maxContextTokens: null,
			cacheExpiryPreflight: true,
			cacheExpiryPreflightMinTokens: 1,
		});
		try {
			const largeText = "m".repeat(240_000);
			appendHistory(session, model, Date.now() - CACHE_TTL_MS - 1, largeText);
			session.agent.state.messages = [userMessage(largeText)];
			session.settingsManager.applyOverrides({
				compaction: { keepRecentTokens: 1, cacheExpiryPreflight: true, cacheExpiryPreflightMinTokens: 1 },
			});
			const messagesBefore = session.agent.state.messages;
			const compactionsBefore = session.sessionManager
				.getEntries()
				.filter((entry) => entry.type === "compaction").length;
			const defaultCompaction = vi.fn();
			Object.defineProperty(session, "_runDefaultCompaction", { configurable: true, value: defaultCompaction });

			await internals.compactBeforeSubmit.call(session as unknown as SessionInternals);

			const diagnostic = session.sessionManager
				.getEntries()
				.filter((entry) => entry.type === "custom" && entry.customType === "pi.session_diagnostic")
				.map((entry) => (entry as { data: Record<string, unknown> }).data)
				.find((data) => data.kind === "cache_expiry_preflight");
			expect(defaultCompaction).not.toHaveBeenCalled();
			expect(session.agent.state.messages).toBe(messagesBefore);
			expect(session.sessionManager.getEntries().filter((entry) => entry.type === "compaction")).toHaveLength(
				compactionsBefore,
			);
			expect(compactionEndEvents).toMatchObject([
				{ reason: "cache-expiry", result: undefined, aborted: true, willRetry: false },
			]);
			expect(failedEvents).toEqual([]);
			expect(diagnostic).toMatchObject({
				fired: false,
				skippedReason: "no-extension-compactor",
				tokensAfter: null,
				savedTokens: null,
			});
		} finally {
			session.dispose();
			modelRegistry.unregisterProvider(model.provider);
		}
	});

	it("uses an extension summary for cache-expiry without calling the default summariser", async () => {
		const { session, modelRegistry, model } = await createRecoverySession({
			beforeCompact: "compaction",
			maxContextTokens: null,
			cacheExpiryPreflight: true,
			cacheExpiryPreflightMinTokens: 1,
		});
		try {
			const largeText = "m".repeat(240_000);
			appendHistory(session, model, Date.now() - CACHE_TTL_MS - 1, largeText);
			session.agent.state.messages = [userMessage(largeText)];
			session.settingsManager.applyOverrides({
				compaction: { keepRecentTokens: 1, cacheExpiryPreflight: true, cacheExpiryPreflightMinTokens: 1 },
			});
			const defaultCompaction = vi.fn();
			Object.defineProperty(session, "_runDefaultCompaction", { configurable: true, value: defaultCompaction });

			const compacted = await internals.compactBeforeSubmit.call(session as unknown as SessionInternals);

			const diagnostic = session.sessionManager
				.getEntries()
				.filter((entry) => entry.type === "custom" && entry.customType === "pi.session_diagnostic")
				.map((entry) => (entry as { data: Record<string, unknown> }).data)
				.find((data) => data.kind === "cache_expiry_preflight");
			expect(defaultCompaction).not.toHaveBeenCalled();
			expect(compacted).toBe(session.agent.state.messages);
			expect(session.sessionManager.getEntries().some((entry) => entry.type === "compaction")).toBe(true);
			expect(diagnostic).toMatchObject({
				fired: true,
				skippedReason: null,
				tokensAfter: expect.any(Number),
				savedTokens: expect.any(Number),
			});
		} finally {
			session.dispose();
			modelRegistry.unregisterProvider(model.provider);
		}
	});

	it("still uses the default summariser for threshold compaction without an extension handler", async () => {
		const { session, modelRegistry, model } = await createRecoverySession({ maxContextTokens: null });
		try {
			const firstKeptEntryId = appendHistory(session, model, now, "m".repeat(240_000));
			session.settingsManager.applyOverrides({ compaction: { keepRecentTokens: 1 } });
			const defaultCompaction = vi.fn().mockResolvedValue({
				summary: "default threshold summary",
				firstKeptEntryId,
				tokensBefore: 60_000,
				usage: undefined,
				details: undefined,
			});
			Object.defineProperty(session, "_runDefaultCompaction", { configurable: true, value: defaultCompaction });

			await internals._runAutoCompaction.call(session as unknown as SessionInternals, "threshold", false);

			expect(defaultCompaction).toHaveBeenCalledOnce();
			expect(session.sessionManager.getEntries().some((entry) => entry.type === "compaction")).toBe(true);
		} finally {
			session.dispose();
			modelRegistry.unregisterProvider(model.provider);
		}
	});

	it("emits stable model identity and window fields for a discovered model", async () => {
		const { session, modelRegistry, model } = await createRecoverySession();
		try {
			model.contextWindowSource = "backend";
			const settings = session.settingsManager.getCompactionSettings();
			const resolution = internals._resolveCompactionTrigger.call(session as unknown as SessionInternals, settings);
			const payload = internals._compactionEventLimits.call(
				session as unknown as SessionInternals,
				settings,
				resolution,
			);
			expect(Object.keys(payload)).toEqual([
				"provider",
				"model",
				"contextWindow",
				"contextWindowSource",
				"effectiveContextWindow",
				"effectiveBudget",
				"firstCostTierBoundary",
				"costTierBoundarySource",
				"triggerTokens",
				"triggerBasis",
				"triggerFraction",
				"reserveTokens",
				"effectiveReserveTokens",
				"reserveClampApplied",
				"capApplied",
				"capValue",
				"capSource",
				"windowSource",
			]);
			expect(payload).toMatchObject({
				provider: "capture-provider",
				model: "capture-model",
				contextWindow: 128_000,
				contextWindowSource: "backend",
			});
		} finally {
			session.dispose();
			modelRegistry.unregisterProvider(model.provider);
		}
	});

	it("records only structurally reserve-dominated triggers and deduplicates each budget", async () => {
		const { session, modelRegistry, model } = await createRecoverySession({ maxContextTokens: null });
		model.cost = { input: 1, output: 1, cacheRead: 1, cacheWrite: 1 };
		const settings = session.settingsManager.getCompactionSettings();
		const reserveClampDiagnostics = () =>
			session.sessionManager
				.getEntries()
				.filter((entry) => entry.type === "custom" && entry.customType === "pi.session_diagnostic")
				.map((entry) => (entry as { data: Record<string, unknown> }).data)
				.filter((data) => data.kind === "compaction_trigger_reserve_clamped");
		const reserveDiagnostics = () =>
			session.sessionManager
				.getEntries()
				.filter((entry) => entry.type === "custom" && entry.customType === "pi.session_diagnostic")
				.map((entry) => (entry as { data: Record<string, unknown> }).data)
				.filter((data) => data.kind === "compaction_trigger_reserve_dominated");
		const resolve = (contextWindow: number) => {
			model.contextWindow = contextWindow;
			return internals._resolveCompactionTrigger.call(session as unknown as SessionInternals, settings);
		};
		try {
			const ordinary = resolve(131_072);
			expect(ordinary.triggerBasis).toBe("reserve");
			expect(ordinary.trigger).toBe(114_688);
			expect(reserveDiagnostics()).toHaveLength(0);

			const small = resolve(24_000);
			expect(small.trigger).toBe(7_616);
			expect(small.triggerBasis).toBe("reserve");
			expect(reserveDiagnostics()).toHaveLength(1);
			expect(reserveDiagnostics()[0]).toMatchObject({
				contextWindow: 24_000,
				budget: 24_000,
				reserveTokens: 16_384,
				fractionCandidate: 21_120,
				reserveCandidate: 7_616,
				triggerTokens: 7_616,
			});
			resolve(24_000);
			expect(reserveDiagnostics()).toHaveLength(1);

			const thirtyTwoK = resolve(32_000);
			expect(thirtyTwoK.trigger).toBe(15_616);
			expect(thirtyTwoK.triggerBasis).toBe("reserve");
			expect(reserveDiagnostics()).toHaveLength(2);

			const halfBudget = resolve(32_768);
			expect(halfBudget.triggerBasis).toBe("reserve");
			expect(halfBudget.trigger).toBe(16_384);
			expect(reserveDiagnostics()).toHaveLength(2);

			const exhaustedBudget = resolve(16_384);
			expect(exhaustedBudget.trigger).toBe(14_417);
			expect(exhaustedBudget.reserveClampApplied).toBe(true);
			expect(reserveClampDiagnostics()).toHaveLength(1);
			expect(reserveClampDiagnostics()[0]).toMatchObject({
				kind: "compaction_trigger_reserve_clamped",
				cause: "window_below_reserve",
				budget: 16_384,
				reserveTokens: 16_384,
				effectiveReserveTokens: 1_967,
				triggerTokens: 14_417,
			});
			resolve(16_384);
			expect(reserveClampDiagnostics()).toHaveLength(1);
		} finally {
			session.dispose();
			modelRegistry.unregisterProvider(model.provider);
		}
	});

	function recoveryDiagnostics(session: AgentSession): Array<{ kind?: string; outcome?: string }> {
		return session.sessionManager
			.getEntries()
			.filter((entry) => entry.type === "custom" && entry.customType === "pi.session_diagnostic")
			.map((entry) => (entry as { data: { kind?: string; outcome?: string } }).data);
	}

	it("reports a single oversized current prompt as a bounded no-op, not a completed retry", async () => {
		const { session, modelRegistry, compactionEndEvents, failedEvents } = await createRecoverySession();
		const currentPrompt = userMessage("x".repeat(800_000));
		session.sessionManager.appendMessage(currentPrompt as Message);
		session.agent.state.messages = [currentPrompt];
		try {
			const shouldContinue = await internals._checkCompaction.call(
				session as unknown as SessionInternals,
				guardRefusalMessage(200_000, 20_000),
			);
			expect(shouldContinue).toBe(false);
			expect(recoveryDiagnostics(session)).toContainEqual(
				expect.objectContaining({ kind: "context_guard_recovery", outcome: "no-op" }),
			);
			const terminalEvent = compactionEndEvents.at(-1);
			expect(terminalEvent?.errorMessage).toContain("no conversation history can be reduced");
			expect(terminalEvent?.errorMessage).toContain("single oversized prompt or fixed context");
			expect(failedEvents).toEqual([
				expect.objectContaining({
					reason: "threshold",
					aborted: false,
					willRetry: false,
					errorMessage: terminalEvent?.errorMessage,
				}),
			]);
			expect(
				await internals._checkCompaction.call(
					session as unknown as SessionInternals,
					guardRefusalMessage(200_001, 20_000),
				),
			).toBe(false);
			expect(compactionEndEvents.at(-1)?.errorMessage).toContain("No conversation history could be reduced");
			expect(compactionEndEvents.at(-1)?.errorMessage).not.toContain("after compaction and retry");
			expect(
				recoveryDiagnostics(session).filter((diagnostic) => diagnostic.kind === "context_guard_recovery"),
			).toHaveLength(1);
			expect(session.sessionManager.getEntries().filter((entry) => entry.type === "compaction")).toHaveLength(0);
			expect(session.agent.state.messages).toEqual([currentPrompt]);
		} finally {
			session.dispose();
			modelRegistry.unregisterProvider("capture-provider");
		}
	});

	it("records cancellation and reports it without continuing", async () => {
		const { session, modelRegistry, model, hookCalls, compactionEndEvents, failedEvents } =
			await createRecoverySession({
				beforeCompact: "cancel",
			});
		appendHistory(session, model);
		try {
			const shouldContinue = await internals._runAutoCompaction.call(
				session as unknown as SessionInternals,
				"threshold",
				true,
			);
			expect(shouldContinue).toBe(false);
			expect(hookCalls).toHaveLength(1);
			expect(recoveryDiagnostics(session)).toContainEqual(
				expect.objectContaining({ kind: "context_guard_recovery", outcome: "cancelled" }),
			);
			expect(compactionEndEvents.at(-1)).toMatchObject({ aborted: true, willRetry: false });
			expect(failedEvents).toEqual([
				expect.objectContaining({ reason: "threshold", aborted: true, willRetry: false }),
			]);
		} finally {
			session.dispose();
			modelRegistry.unregisterProvider("capture-provider");
		}
	});

	it("records a pre-start auth failure with matching terminal event and failure hook", async () => {
		const { session, modelRegistry, model, compactionEndEvents, failedEvents } = await createRecoverySession();
		vi.spyOn(
			session as unknown as {
				_getSummarizationRequestAuth(model: Model<Api>): Promise<{ model: Model<Api> }>;
			},
			"_getSummarizationRequestAuth",
		).mockRejectedValue(new Error("auth unavailable in test"));
		appendHistory(session, model);
		try {
			const shouldContinue = await internals._runAutoCompaction.call(
				session as unknown as SessionInternals,
				"threshold",
				true,
			);
			expect(shouldContinue).toBe(false);
			const diagnostic = recoveryDiagnostics(session).find(
				(entry) => entry.kind === "context_guard_recovery" && entry.outcome === "failed",
			);
			expect(diagnostic).toBeDefined();
			const terminalEvent = compactionEndEvents.at(-1);
			expect(terminalEvent?.errorMessage).toContain("Context guard recovery failed");
			expect(failedEvents).toEqual([
				expect.objectContaining({
					reason: "threshold",
					aborted: false,
					willRetry: false,
					errorMessage: terminalEvent?.errorMessage,
				}),
			]);
		} finally {
			session.dispose();
			modelRegistry.unregisterProvider("capture-provider");
		}
	});

	it("bounds a non-reducing extension compaction and repeated guard notifications", async () => {
		const { session, modelRegistry, model, hookCalls, compactionEndEvents, failedEvents } =
			await createRecoverySession({
				beforeCompact: "non-reducing",
			});
		const firstMessageId = appendHistory(session, model);
		session.agent.state.messages = [userMessage("short local history")];
		try {
			const shouldContinue = await internals._checkCompaction.call(session as unknown as SessionInternals, {
				...guardRefusalMessage(200_000, 20_000),
				timestamp: Date.now() + 3_600_000,
			});
			const repeatedNotification = await internals._checkCompaction.call(session as unknown as SessionInternals, {
				...guardRefusalMessage(200_000, 20_000),
				timestamp: Date.now() + 3_600_000,
			});
			const anotherNotification = await internals._checkCompaction.call(session as unknown as SessionInternals, {
				...guardRefusalMessage(200_000, 20_000),
				timestamp: Date.now() + 3_600_000,
			});
			expect(shouldContinue).toBe(true);
			expect(repeatedNotification).toBe(false);
			expect(anotherNotification).toBe(false);
			expect(hookCalls).toHaveLength(1);
			const compactionEntry = session.sessionManager.getEntries().find((entry) => entry.type === "compaction");
			expect(compactionEntry).toMatchObject({ firstKeptEntryId: firstMessageId });
			expect(recoveryDiagnostics(session).filter((entry) => entry.kind === "context_guard_recovery")).toHaveLength(
				1,
			);
			expect(recoveryDiagnostics(session)).toContainEqual(
				expect.objectContaining({ kind: "context_guard_recovery", outcome: "compacted" }),
			);
			expect(compactionEndEvents.filter((event) => event.result !== undefined && event.willRetry)).toHaveLength(1);
			expect(compactionEndEvents.at(-1)?.errorMessage).toContain("context remained over the limit");
			expect(failedEvents).toHaveLength(2);
			expect(failedEvents.at(-1)?.errorMessage).toBe(compactionEndEvents.at(-1)?.errorMessage);
		} finally {
			session.dispose();
			modelRegistry.unregisterProvider("capture-provider");
		}
	});

	it("forces a real cut below keepRecentTokens when guard recovery has short history", async () => {
		const api: Api = "openai-completions";
		const model: Model<Api> = {
			id: "capture-model",
			name: "Capture Model",
			api,
			provider: "capture-provider",
			baseUrl: "https://capture.invalid/v1",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 272_000,
			maxTokens: 4_096,
		};
		const settingsManager = SettingsManager.inMemory({
			compaction: { enabled: true, maxContextTokens: 170_000, keepRecentTokens: 20_000 },
		});
		const authStorage = AuthStorage.create(join(agentDir, "auth.json"));
		await authStorage.modify(model.provider, async () => ({ type: "api_key", key: "test-api-key" }));
		const modelRegistry = await createModelRegistry(authStorage, join(agentDir, "models.json"));
		let actualRequestSystemPrompt: string | undefined;
		modelRegistry.registerProvider(model.provider, {
			api,
			streamSimple: (_requestModel, context) => {
				actualRequestSystemPrompt = context.systemPrompt;
				const stream = createAssistantMessageEventStream();
				stream.end({
					role: "assistant",
					content: [{ type: "text", text: "ok" }],
					api,
					provider: model.provider,
					model: model.id,
					usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
					stopReason: "stop",
					timestamp: Date.now(),
				} as AssistantMessage);
				return stream;
			},
		});
		let preparationTokens: number | undefined;
		let compactEvent: import("../src/core/extensions/types.ts").SessionBeforeCompactEvent | undefined;
		const resourceLoader = new DefaultResourceLoader({
			cwd,
			agentDir,
			settingsManager,
			extensionFactories: [
				(pi) => {
					pi.on("session_before_compact", async (event) => {
						compactEvent = event;
						preparationTokens = event.preparation.tokensBefore;
						return {
							compaction: {
								summary: "short-history recovery",
								firstKeptEntryId: event.preparation.firstKeptEntryId,
								tokensBefore: event.preparation.tokensBefore,
							},
						};
					});
				},
			],
		});
		await resourceLoader.reload();
		const { session } = await createAgentSession({
			cwd,
			agentDir,
			model,
			modelRuntime: getModelRuntime(modelRegistry),
			settingsManager,
			resourceLoader,
			sessionManager: SessionManager.inMemory(cwd),
		});
		const guardSpy = vi.spyOn(session, "guardContextForRequest");

		try {
			await session.prompt("x".repeat(12_000));
			expect(actualRequestSystemPrompt).toEqual(expect.any(String));
			expect(actualRequestSystemPrompt).not.toBe("");
			expect(guardSpy.mock.calls[0]?.[0]).toMatchObject({ systemPrompt: actualRequestSystemPrompt });
			const historyTokens = estimateContextTokens(session.agent.state.messages).tokens;
			expect(historyTokens).toBeLessThan(20_000);
			expect(historyTokens).toBeGreaterThan(1_000);

			const handled = await internals._checkCompaction.call(
				session as unknown as SessionInternals,
				guardRefusalMessage(200_000, 170_000),
			);

			expect(handled).toBe(true);
			expect(preparationTokens).toBeGreaterThan(0);
			const trigger = resolveCompactionTrigger(model, model.contextWindow, settingsManager.getCompactionSettings());
			expect(trigger.uncappedTrigger).toBe(239_360);
			expect(trigger.trigger).toBe(170_000);
			expect(trigger.capApplied).toBe(true);
			expect(trigger.capValue).toBe(170_000);
			expect(
				shouldCompact(trigger.trigger + 1, model.contextWindow, settingsManager.getCompactionSettings(), model),
			).toBe(true);
			expect(compactEvent).toMatchObject({
				effectiveContextWindow: 272_000,
				effectiveBudget: 272_000,
				firstCostTierBoundary: null,
				triggerTokens: trigger.trigger,
				triggerBasis: trigger.triggerBasis,
				triggerFraction: settingsManager.getCompactionSettings().triggerFraction,
				reserveTokens: trigger.reserveTokens,
				capApplied: true,
				capValue: 170_000,
				windowSource: "static",
			});
			const eventLimits = session as unknown as {
				_compactionEventLimits: (settings: ReturnType<SettingsManager["getCompactionSettings"]>) => {
					windowSource: string;
					triggerTokens: number;
					triggerBasis: "fraction" | "reserve" | "absolute_cap" | "fraction_cap";
					costTierBoundarySource: "tiers" | "flat" | "pricing_unknown";
				};
			};
			expect(eventLimits._compactionEventLimits(settingsManager.getCompactionSettings()).windowSource).toBe(
				"static",
			);
			(session.model as unknown as Model<Api> & { contextWindowSource?: "backend" }).contextWindowSource = "backend";
			expect(eventLimits._compactionEventLimits(settingsManager.getCompactionSettings()).windowSource).toBe(
				"backend",
			);
			const capDiagnostics = session.sessionManager
				.getEntries()
				.filter((entry) => entry.type === "custom" && entry.customType === "pi.session_diagnostic")
				.map((entry) => (entry as { data: Record<string, unknown> }).data);
			expect(capDiagnostics).toContainEqual(
				expect.objectContaining({
					kind: "compaction_trigger_capped_by_absolute",
					capValue: 170_000,
					derivedTrigger: 239_360,
					triggerTokens: 170_000,
				}),
			);
			const missingWindowModel = session.model as Model<Api> & { contextWindowSource?: "backend" };
			missingWindowModel.contextWindow = 0;
			const fallbackLimits = eventLimits._compactionEventLimits(settingsManager.getCompactionSettings());
			expect(fallbackLimits).toMatchObject({ windowSource: "default", triggerTokens: 170_000 });
			const diagnosticsAfterFallback = session.sessionManager
				.getEntries()
				.filter((entry) => entry.type === "custom" && entry.customType === "pi.session_diagnostic")
				.map((entry) => (entry as { data: Record<string, unknown> }).data);
			expect(diagnosticsAfterFallback).toContainEqual(
				expect.objectContaining({ kind: "compaction_context_window_fallback", contextWindow: 128_000 }),
			);
			expect(session.sessionManager.getEntries().some((entry) => entry.type === "compaction")).toBe(true);

			// A model whose provider publishes no pricing cannot be clamped against a cost tier, so the
			// host must record that rather than let the unclamped trigger read as a flat price.
			const unpricedModel = session.model as Model<Api> & { costSource?: "unknown" | "known" };
			unpricedModel.contextWindow = 500_000;
			unpricedModel.cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
			unpricedModel.costSource = undefined;
			const unpricedLimits = eventLimits._compactionEventLimits(settingsManager.getCompactionSettings());
			expect(unpricedLimits.costTierBoundarySource).toBe("pricing_unknown");
			const unpricedDiagnostics = session.sessionManager
				.getEntries()
				.filter((entry) => entry.type === "custom" && entry.customType === "pi.session_diagnostic")
				.map((entry) => (entry as { data: Record<string, unknown> }).data);
			expect(unpricedDiagnostics).toContainEqual(
				expect.objectContaining({
					kind: "compaction_trigger_pricing_unknown",
					costTierBoundarySource: "pricing_unknown",
				}),
			);
		} finally {
			session.dispose();
			modelRegistry.unregisterProvider(model.provider);
		}
	});

	it("compacts mid-turn, so the follow-up request is built from compacted state", async () => {
		const api: Api = "openai-completions";
		const model: Model<Api> = {
			id: "capture-model",
			name: "Capture Model",
			api,
			provider: "capture-provider",
			baseUrl: "https://capture.invalid/v1",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128_000,
			maxTokens: 4_096,
		};
		const settingsManager = SettingsManager.inMemory({
			compaction: { enabled: true, maxContextTokens: 5_000, keepRecentTokens: 1 },
		});

		const authStorage = AuthStorage.create(join(agentDir, "auth.json"));
		await authStorage.modify(model.provider, async () => ({ type: "api_key", key: "test-api-key" }));
		const modelRegistry = await createModelRegistry(authStorage, join(agentDir, "models.json"));

		function reply(message: Partial<AssistantMessage>): ReturnType<typeof createAssistantMessageEventStream> {
			const stream = createAssistantMessageEventStream();
			stream.end({
				role: "assistant",
				content: [{ type: "text", text: "ok" }],
				api,
				provider: model.provider,
				model: model.id,
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "stop",
				timestamp: Date.now(),
				...message,
			} as AssistantMessage);
			return stream;
		}

		const requestSizes: number[] = [];
		let callCount = 0;
		modelRegistry.registerProvider(model.provider, {
			api,
			streamSimple: (_model, context) => {
				requestSizes.push(JSON.stringify(context.messages).length);
				callCount++;
				if (callCount === 1) {
					return reply({
						content: [{ type: "toolCall", id: "call-big", name: "big", arguments: {} }],
						stopReason: "toolUse",
					});
				}
				return reply({});
			},
		});

		const bigTool: AgentTool = {
			name: "big",
			label: "Big",
			description: "Returns a large tool result",
			parameters: Type.Object({}),
			execute: async () => ({ content: [{ type: "text", text: "r".repeat(40_000) }], details: {} }),
		};

		// Keep the budget independent of installed prompts, context files, and extensions.
		const resourceLoader = new DefaultResourceLoader({
			cwd,
			agentDir,
			settingsManager,
			noExtensions: true,
			noSkills: true,
			noContextFiles: true,
			systemPrompt: "Offline mid-turn compaction regression.",
		});
		await resourceLoader.reload();
		const { session } = await createAgentSession({
			cwd,
			agentDir,
			model,
			modelRuntime: getModelRuntime(modelRegistry),
			settingsManager,
			resourceLoader,
			sessionManager: SessionManager.inMemory(cwd),
		});

		try {
			session.agent.state.tools = [bigTool];
			await session.prompt("go");

			const compactionEntries = session.sessionManager.getEntries().filter((entry) => entry.type === "compaction");
			expect(compactionEntries.length).toBeGreaterThan(0);
			// The tool result pushed the context over the limit inside the turn, where
			// post-run handling cannot reach, so only the pre-send gate could have
			// compacted here. The requests are: the tool-call round, the compaction's own
			// summarization call, then the follow-up - which must be built from compacted
			// state rather than re-sending the 40k-char tool result.
			expect(requestSizes[0]).toBeLessThan(2_000);
			expect(requestSizes.length).toBeGreaterThan(1);
			expect(requestSizes[requestSizes.length - 1]).toBeLessThan(2_000);
		} finally {
			await session.dispose();
			modelRegistry.unregisterProvider(model.provider);
		}
	});
});
