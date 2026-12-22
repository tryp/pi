import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { CacheMissAttribution } from "./cache-telemetry.ts";
import type { SessionEntry } from "./session-manager.ts";

/**
 * Default prompt-cache TTL used until real observations justify a change.
 * Anthropic's documented default is 5 minutes; providers differ in practice.
 */
export const CACHE_TTL_MS = 5 * 60 * 1000;

/** Bounds for a provider/model estimate; one minute avoids thrashing, 24 h caps bad data. */
export const CACHE_TTL_MIN_MS = 60_000;
export const CACHE_TTL_MAX_MS = 24 * 60 * 60 * 1000;

/**
 * Exploration is intentionally cheaper for small contexts: a cold trial costs
 * roughly one re-prefill proportional to the context tokens, so the extra TTL
 * granted to test a longer lifetime decays linearly as context grows.
 */
export const CACHE_TTL_EXPLORATION_MAX_MS = 15 * 60 * 1000;
export const CACHE_TTL_EXPLORATION_TOKEN_BUDGET = 32_000;
export const CACHE_TTL_WARM_QUANTILE = 0.9;
export const CACHE_TTL_COLD_SAFETY_FACTOR = 0.9;

const MAX_WARM_SAMPLES = 64;
const MAX_COLD_SAMPLES = 32;

export type CacheTtlSource = "default" | "warm" | "cold-cap";

export interface CacheTtlDecision {
	ttlMs: number;
	baseTtlMs: number;
	source: CacheTtlSource;
	explorationMs: number;
	explorationWeight: number;
	warmSamples: number;
	coldSamples: number;
}

interface ProviderModelTtlState {
	warmGapsMs: number[];
	coldGapsMs: number[];
}

function emptyDecision(): CacheTtlDecision {
	return {
		ttlMs: CACHE_TTL_MS,
		baseTtlMs: CACHE_TTL_MS,
		source: "default",
		explorationMs: 0,
		explorationWeight: 0,
		warmSamples: 0,
		coldSamples: 0,
	};
}

function boundedIdleMs(idleMs: number): number | undefined {
	if (!Number.isFinite(idleMs) || idleMs < 0) return undefined;
	return Math.min(CACHE_TTL_MAX_MS, Math.round(idleMs));
}

function quantile(sorted: readonly number[], q: number): number {
	if (sorted.length === 0) return CACHE_TTL_MS;
	const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * q) - 1));
	return sorted[index]!;
}

function appendBounded(values: number[], value: number, max: number): void {
	values.push(value);
	if (values.length > max) values.splice(0, values.length - max);
}

/**
 * Per (provider, model) adaptive TTL from real requests.
 *
 * A warm read at idle gap g proves the provider kept the prefix warm for at
 * least g (lower bound). A genuine provider-side cold miss at gap g proves it
 * did not keep it that long (upper bound), with a safety factor because misses
 * can also reflect provider eviction under load or routing changes.
 */
export class CacheTtlEstimator {
	private readonly states = new Map<string, ProviderModelTtlState>();

	private state(provider: string, model: string): ProviderModelTtlState {
		const key = `${provider}\u0000${model}`;
		let state = this.states.get(key);
		if (!state) {
			state = { warmGapsMs: [], coldGapsMs: [] };
			this.states.set(key, state);
		}
		return state;
	}

	recordWarm(provider: string, model: string, idleMs: number): void {
		const gap = boundedIdleMs(idleMs);
		if (gap === undefined) return;
		appendBounded(this.state(provider, model).warmGapsMs, gap, MAX_WARM_SAMPLES);
	}

	recordProviderCold(provider: string, model: string, idleMs: number): void {
		const gap = boundedIdleMs(idleMs);
		if (gap === undefined) return;
		appendBounded(this.state(provider, model).coldGapsMs, gap, MAX_COLD_SAMPLES);
	}

	decision(provider: string, model: string, estimatedTokens?: number): CacheTtlDecision {
		const state = this.states.get(`${provider}\u0000${model}`);
		const warmSamples = state?.warmGapsMs.length ?? 0;
		const coldSamples = state?.coldGapsMs.length ?? 0;
		if (warmSamples === 0 && coldSamples === 0) {
			return this.explore(emptyDecision(), estimatedTokens);
		}

		let baseTtlMs = CACHE_TTL_MS;
		let source: CacheTtlSource = "default";
		if (warmSamples > 0) {
			const warmP90 = quantile(
				[...state!.warmGapsMs].sort((a, b) => a - b),
				CACHE_TTL_WARM_QUANTILE,
			);
			if (warmP90 > baseTtlMs) {
				baseTtlMs = warmP90;
				source = "warm";
			}
		}
		if (coldSamples > 0) {
			const shortestCold = Math.min(...state!.coldGapsMs);
			const coldCap = Math.max(
				CACHE_TTL_MIN_MS,
				Math.min(CACHE_TTL_MAX_MS, Math.floor(shortestCold * CACHE_TTL_COLD_SAFETY_FACTOR)),
			);
			if (coldCap < baseTtlMs) {
				baseTtlMs = coldCap;
				source = "cold-cap";
			}
		}
		baseTtlMs = Math.max(CACHE_TTL_MIN_MS, Math.min(CACHE_TTL_MAX_MS, baseTtlMs));
		return this.explore(
			{
				ttlMs: baseTtlMs,
				baseTtlMs,
				source,
				explorationMs: 0,
				explorationWeight: 0,
				warmSamples,
				coldSamples,
			},
			estimatedTokens,
		);
	}

	private explore(base: CacheTtlDecision, estimatedTokens?: number): CacheTtlDecision {
		if (estimatedTokens === undefined || !Number.isFinite(estimatedTokens) || estimatedTokens <= 0) return base;
		const weight = Math.max(
			0,
			Math.min(1, (CACHE_TTL_EXPLORATION_TOKEN_BUDGET - estimatedTokens) / CACHE_TTL_EXPLORATION_TOKEN_BUDGET),
		);
		if (weight <= 0) return base;
		const ceiling = Math.min(
			CACHE_TTL_MAX_MS,
			Math.max(base.baseTtlMs, Math.min(CACHE_TTL_EXPLORATION_MAX_MS, Math.round(base.baseTtlMs * 3))),
		);
		const explorationMs = Math.max(0, Math.round((ceiling - base.baseTtlMs) * weight));
		const ttlMs = Math.max(CACHE_TTL_MIN_MS, Math.min(CACHE_TTL_MAX_MS, base.baseTtlMs + explorationMs));
		return { ...base, ttlMs, explorationMs, explorationWeight: weight };
	}

	clear(): void {
		this.states.clear();
	}
}

/**
 * Only observations whose client prefix was confirmed unchanged train the TTL.
 * Client-caused changes, resumed sessions without a predecessor comparison, and
 * unclassified/telemetry-unavailable requests are dropped so a partial warm read
 * or an unexplained miss cannot masquerade as provider TTL evidence.
 */
export function isCacheTtlEligibleAttribution(attribution: CacheMissAttribution | undefined): boolean {
	return (
		attribution?.kind === "prefix_unchanged_client_side" || attribution?.kind === "prefix_identical_provider_side"
	);
}

export function defaultCacheTtlDecision(estimatedTokens?: number): CacheTtlDecision {
	return new CacheTtlEstimator().decision("", "", estimatedTokens);
}

export function resolveCacheTtlDecision(
	estimator: CacheTtlEstimator | undefined,
	model: { provider: string; model?: string; id?: string } | undefined,
	estimatedTokens?: number,
): CacheTtlDecision {
	if (!estimator || !model) return emptyDecision();
	const modelId = model.model ?? model.id ?? "";
	if (!modelId) return emptyDecision();
	return estimator.decision(model.provider, modelId, estimatedTokens);
}

export interface PreviousCacheRequest {
	provider: string;
	model: string;
	timestamp: number;
	promptTokens: number;
}

export function previousCacheRequest(entries: readonly SessionEntry[]): PreviousCacheRequest | undefined {
	for (let index = entries.length - 1; index >= 0; index--) {
		const entry = entries[index]!;
		if (entry.type === "branch_summary") return undefined;
		if (entry.type !== "message" || entry.message.role !== "assistant") continue;
		const message = entry.message;
		if (message.stopReason === "error" || message.stopReason === "aborted") continue;
		const usage = message.usage;
		const promptTokens = usage.input + usage.cacheRead + usage.cacheWrite;
		if (promptTokens <= 0) continue;
		return {
			provider: message.provider,
			model: message.model,
			timestamp: message.timestamp,
			promptTokens,
		};
	}
	return undefined;
}

export interface CacheTtlObservation {
	kind: "warm" | "provider-cold";
	idleMs: number;
}

/**
 * Feed one completed request into the per-provider/model estimator. Only
 * same-model predecessors count; client-caused and unclassified misses are
 * dropped so a system-prompt rewrite cannot masquerade as provider expiry.
 */
export function observeCacheTtlFromMessage(
	estimator: CacheTtlEstimator,
	entries: readonly SessionEntry[],
	message: AssistantMessage,
	attribution?: CacheMissAttribution,
): CacheTtlObservation | undefined {
	if (message.stopReason === "error" || message.stopReason === "aborted") return undefined;
	const previous = previousCacheRequest(entries);
	if (!previous) return undefined;
	if (previous.provider !== message.provider || previous.model !== message.model) return undefined;
	const idleMs = Math.max(0, message.timestamp - previous.timestamp);
	const promptTokens = message.usage.input + message.usage.cacheRead + message.usage.cacheWrite;
	if (promptTokens <= 0) return undefined;
	if (!isCacheTtlEligibleAttribution(attribution)) return undefined;
	if (message.usage.cacheRead > 0) {
		estimator.recordWarm(message.provider, message.model, idleMs);
		return { kind: "warm", idleMs };
	}
	if (message.usage.cacheRead === 0) {
		estimator.recordProviderCold(message.provider, message.model, idleMs);
		return { kind: "provider-cold", idleMs };
	}
	return undefined;
}
