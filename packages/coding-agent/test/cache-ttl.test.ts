import type { AssistantMessage } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import {
	CACHE_TTL_COLD_SAFETY_FACTOR,
	CACHE_TTL_EXPLORATION_MAX_MS,
	CACHE_TTL_EXPLORATION_TOKEN_BUDGET,
	CACHE_TTL_MIN_MS,
	CACHE_TTL_MS,
	CacheTtlEstimator,
	isCacheTtlEligibleAttribution,
	observeCacheTtlFromMessage,
	previousCacheRequest,
	resolveCacheTtlDecision,
} from "../src/core/cache-ttl.ts";
import type { SessionEntry } from "../src/core/session-manager.ts";

function assistant(options: {
	input?: number;
	cacheRead?: number;
	cacheWrite?: number;
	provider?: string;
	model?: string;
	timestamp?: number;
	stopReason?: AssistantMessage["stopReason"];
}): AssistantMessage {
	return {
		role: "assistant",
		content: [],
		api: "anthropic-messages",
		provider: options.provider ?? "test",
		model: options.model ?? "test-model",
		usage: {
			input: options.input ?? 0,
			output: 1,
			cacheRead: options.cacheRead ?? 0,
			cacheWrite: options.cacheWrite ?? 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: options.stopReason ?? "stop",
		timestamp: options.timestamp ?? 0,
	} as AssistantMessage;
}

function entry(message: AssistantMessage, id = "x"): SessionEntry {
	return { type: "message", id, parentId: null, timestamp: "", message } as SessionEntry;
}

describe("cache TTL estimator", () => {
	it("starts at 300s without observations", () => {
		const estimator = new CacheTtlEstimator();
		expect(estimator.decision("provider", "model")).toMatchObject({
			ttlMs: CACHE_TTL_MS,
			baseTtlMs: CACHE_TTL_MS,
			source: "default",
			explorationMs: 0,
			warmSamples: 0,
			coldSamples: 0,
		});
	});

	it("raises from warm gaps using the recent p90 and bounds the window", () => {
		const estimator = new CacheTtlEstimator();
		for (const gap of [60_000, 120_000, 180_000, 240_000, 300_000, 360_000, 420_000, 480_000, 540_000, 600_000]) {
			estimator.recordWarm("provider", "model", gap);
		}
		const decision = estimator.decision("provider", "model");
		expect(decision.ttlMs).toBe(540_000);
		expect(decision.source).toBe("warm");
		expect(decision.warmSamples).toBe(10);

		for (let index = 0; index < 100; index++) estimator.recordWarm("provider", "model", 600_000 + index);
		expect(estimator.decision("provider", "model").warmSamples).toBe(64);
	});

	it("caps a warm estimate by the shortest provider-side cold gap with safety factor and floor", () => {
		const estimator = new CacheTtlEstimator();
		estimator.recordWarm("provider", "model", 900_000);
		estimator.recordProviderCold("provider", "model", 600_000);
		const capped = estimator.decision("provider", "model");
		expect(capped.baseTtlMs).toBe(Math.floor(600_000 * CACHE_TTL_COLD_SAFETY_FACTOR));
		expect(capped.source).toBe("cold-cap");

		estimator.recordProviderCold("provider", "model", 10_000);
		expect(estimator.decision("provider", "model").baseTtlMs).toBe(CACHE_TTL_MIN_MS);
		estimator.clear();
		expect(estimator.decision("provider", "model").baseTtlMs).toBe(CACHE_TTL_MS);
	});

	it("explores longer TTLs only while the context cost is small", () => {
		const estimator = new CacheTtlEstimator();
		const small = estimator.decision("provider", "model", 4_000);
		const medium = estimator.decision("provider", "model", 16_000);
		const atBudget = estimator.decision("provider", "model", CACHE_TTL_EXPLORATION_TOKEN_BUDGET);
		const large = estimator.decision("provider", "model", 400_000);

		expect(small.ttlMs).toBeGreaterThan(medium.ttlMs);
		expect(medium.ttlMs).toBeGreaterThan(atBudget.ttlMs);
		expect(atBudget.ttlMs).toBe(CACHE_TTL_MS);
		expect(large.ttlMs).toBe(CACHE_TTL_MS);
		expect(small.ttlMs).toBeLessThanOrEqual(CACHE_TTL_MS + CACHE_TTL_EXPLORATION_MAX_MS);
		expect(small.explorationMs).toBeGreaterThan(0);
		expect(large.explorationMs).toBe(0);
	});

	it("bounds exploration by a multiple of a cold-capped base so small contexts do not hide strong evidence", () => {
		const estimator = new CacheTtlEstimator();
		estimator.recordProviderCold("provider", "model", 100_000);
		const base = estimator.decision("provider", "model").baseTtlMs;
		expect(base).toBeLessThan(CACHE_TTL_MS);
		const explored = estimator.decision("provider", "model", 1_000);
		expect(explored.ttlMs).toBeLessThanOrEqual(base * 3);
	});

	it("resolves the default without an estimator and uses the model key when present", () => {
		expect(resolveCacheTtlDecision(undefined, { provider: "provider", id: "model" }, 1_000)).toMatchObject({
			ttlMs: CACHE_TTL_MS,
			explorationMs: 0,
		});
		const estimator = new CacheTtlEstimator();
		expect(resolveCacheTtlDecision(estimator, { provider: "provider", id: "model" }, 16_000).ttlMs).toBeGreaterThan(
			CACHE_TTL_MS,
		);
	});
});

describe("cache TTL observation wiring", () => {
	it("records warm gaps only from the same model with an eligible prefix attribution and skips errors/aborts", () => {
		const estimator = new CacheTtlEstimator();
		const previous = assistant({ input: 10_000, timestamp: 1_000 });
		const warm = assistant({ cacheRead: 10_000, timestamp: 121_000 });
		const eligible = { kind: "prefix_unchanged_client_side" as const, evidence: "operations" as const };
		expect(observeCacheTtlFromMessage(estimator, [entry(previous)], warm, eligible)).toEqual({
			kind: "warm",
			idleMs: 120_000,
		});
		expect(estimator.decision("test", "test-model").warmSamples).toBe(1);

		for (const attribution of [
			undefined,
			{ kind: "resumed_session_uncompared" as const },
			{ kind: "system_prompt_changed" as const },
		]) {
			expect(observeCacheTtlFromMessage(estimator, [entry(previous)], warm, attribution)).toBeUndefined();
		}
		expect(
			observeCacheTtlFromMessage(
				estimator,
				[entry(previous)],
				assistant({ cacheRead: 10_000, timestamp: 200_000, model: "other" }),
				eligible,
			),
		).toBeUndefined();
		expect(
			observeCacheTtlFromMessage(
				estimator,
				[entry(previous)],
				assistant({ cacheRead: 10_000, timestamp: 200_000, stopReason: "error" }),
				eligible,
			),
		).toBeUndefined();
		expect(estimator.decision("test", "test-model").warmSamples).toBe(1);
	});

	it("records provider-side cold gaps and drops client-caused or unclassified misses", () => {
		const estimator = new CacheTtlEstimator();
		const previous = assistant({ cacheRead: 10_000, timestamp: 1_000 });
		const cold = assistant({ input: 10_000, timestamp: 121_000 });
		for (const attribution of [
			{ kind: "system_prompt_changed" as const },
			{ kind: "tools_changed" as const, changedTools: 1 },
			{ kind: "messages_rewritten" as const, reasons: ["rewrite"] },
			{ kind: "resumed_session_uncompared" as const },
			{ kind: "unknown" as const },
		]) {
			expect(observeCacheTtlFromMessage(estimator, [entry(previous)], cold, attribution)).toBeUndefined();
		}
		expect(estimator.decision("test", "test-model").coldSamples).toBe(0);
		for (const attribution of [
			{ kind: "prefix_unchanged_client_side" as const, evidence: "operations" as const },
			{ kind: "prefix_identical_provider_side" as const },
		]) {
			expect(isCacheTtlEligibleAttribution(attribution)).toBe(true);
			expect(observeCacheTtlFromMessage(estimator, [entry(previous)], cold, attribution)).toEqual({
				kind: "provider-cold",
				idleMs: 120_000,
			});
		}
		expect(estimator.decision("test", "test-model").coldSamples).toBe(2);
	});

	it("returns the previous valid request and resets at a branch summary", () => {
		const warm = assistant({ cacheRead: 10_000, timestamp: 50_000 });
		expect(previousCacheRequest([entry(assistant({ input: 10_000, timestamp: 1_000 }))])).toMatchObject({
			provider: "test",
			model: "test-model",
			timestamp: 1_000,
			promptTokens: 10_000,
		});
		expect(
			previousCacheRequest([
				{
					type: "branch_summary",
					id: "s",
					parentId: null,
					timestamp: "",
					summary: "",
					fromId: "x",
				} as SessionEntry,
			]),
		).toBeUndefined();
		expect(
			previousCacheRequest([
				entry(warm),
				entry(assistant({ input: 10_000, timestamp: 1_000, stopReason: "aborted" })),
			])?.timestamp,
		).toBe(50_000);
	});
});
