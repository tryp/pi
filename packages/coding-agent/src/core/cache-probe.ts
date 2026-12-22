import { completeSimple, type Api, type Context, type Model } from "@earendil-works/pi-ai/compat";
import { estimateProviderContextTokens } from "./compaction/compaction.ts";

export type CacheProbeResult =
	| { kind: "warm"; tokens: number }
	| { kind: "cold"; tokens: number }
	| { kind: "inconclusive"; reason: string }
	| { kind: "unsupported"; reason: string }
	| { kind: "error"; reason: string };

export interface CacheProbeOptions {
	apiKey?: string;
	headers?: Record<string, string>;
	env?: Record<string, string>;
}

const TOOL_CHOICE_NONE_APIS = new Set([
	"anthropic-messages",
	"openai-completions",
	"openai-responses",
	"openai-codex-responses",
	"google-generative-ai",
	"google-vertex",
	"bedrock-converse-stream",
	"mistral-conversations",
	"pi-messages",
]);

/** Providers outside this explicit list are refused before a request is sent. */
export function cacheProbeCapabilityFailure(model: Model<Api>): string | undefined {
	if (!TOOL_CHOICE_NONE_APIS.has(model.api)) return `toolChoice:none unsupported by api ${model.api}`;
	return undefined;
}

export function predictedCacheProbeCost(model: Model<Api>, prefixTokens: number): number {
	return (prefixTokens * model.cost.cacheRead) / 1_000_000;
}

const COMPACTION_RETAINED_TAIL_FRACTION = 0.26;
export const MIN_HEAD_PROBE_TOKENS = 2_048;

/** Return the largest message-boundary prefix within budget, without changing shared breakpoints. */
export function buildHeadProbeContext(
	messages: Context["messages"],
	systemPrompt: string,
	tools: Context["tools"],
	headTokenBudget: number,
): { context: Context; tokens: number } | undefined {
	let head: Context["messages"] = [];
	let tokens = estimateProviderContextTokens(head, systemPrompt, tools).tokens;
	for (const message of messages) {
		const candidate = [...head, message];
		const candidateTokens = estimateProviderContextTokens(candidate, systemPrompt, tools).tokens;
		if (candidateTokens > headTokenBudget) break;
		head = candidate;
		tokens = candidateTokens;
	}
	if (head.length < 2 || tokens < MIN_HEAD_PROBE_TOKENS) return undefined;
	return { context: { systemPrompt, messages: head, tools }, tokens };
}

/** Keep a narrow price sanity check; idle age, not price alone, is the decision variable. */
export function cacheProbeWorthwhile(model: Model<Api>, prefixTokens: number): boolean {
	const probeReadCost = predictedCacheProbeCost(model, prefixTokens);
	const compactedTailWriteCost =
		(prefixTokens * COMPACTION_RETAINED_TAIL_FRACTION * model.cost.cacheWrite) / 1_000_000;
	return probeReadCost < compactedTailWriteCost;
}

export async function runCacheProbe(
	model: Model<Api>,
	context: Context,
	options: CacheProbeOptions = {},
	complete: typeof completeSimple = completeSimple,
): Promise<CacheProbeResult> {
	const unsupported = cacheProbeCapabilityFailure(model);
	if (unsupported) return { kind: "unsupported", reason: unsupported };
	try {
		const message = await complete(
			model,
			{
				systemPrompt: context.systemPrompt,
					messages: [...context.messages, { role: "user", content: "Cache probe.", timestamp: Date.now() }],
					tools: context.tools,
				},
			{ ...options, maxTokens: 1, toolChoice: "none" },
		);
		if (message.content.some((part) => part.type === "toolCall")) {
			return { kind: "inconclusive", reason: "tool-call-leak" };
		}
		if (!message.usage) return { kind: "inconclusive", reason: "usage-block-missing" };
		const { cacheRead, cacheWrite, output } = message.usage;
		if (!Number.isFinite(cacheRead) || !Number.isFinite(cacheWrite) || !Number.isFinite(output)) {
			return { kind: "inconclusive", reason: "cache-usage-missing" };
		}
		if (output > 1) return { kind: "unsupported", reason: "maxTokens:1 not honored" };
		if (cacheRead <= 0 && cacheWrite <= 0) return { kind: "inconclusive", reason: "cache-usage-missing" };
		if (cacheRead > 0) return { kind: "warm", tokens: cacheRead };
		return { kind: "cold", tokens: cacheWrite };
	} catch (error) {
		return { kind: "error", reason: error instanceof Error ? error.message : String(error) };
	}
}
