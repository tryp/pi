import { describe, expect, it, vi } from "vitest";
import type { Api, AssistantMessage, Context, Model } from "@earendil-works/pi-ai";
import { cacheProbeCapabilityFailure, runCacheProbe } from "../src/core/cache-probe.ts";

function model(api = "anthropic-messages"): Model<Api> {
	return {
		provider: "anthropic",
		api,
		id: "test-model",
		name: "Test model",
		contextWindow: 128_000,
		maxTokens: 1_000,
		cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3 },
	} as Model<Api>;
}

function answer(overrides: Partial<AssistantMessage> = {}): AssistantMessage {
	return {
		role: "assistant",
		api: "anthropic-messages",
		provider: "anthropic",
		model: "test-model",
		content: [{ type: "text", text: "ok" }],
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: 1,
		...overrides,
	};
}

const context: Context = {
	systemPrompt: "system",
	messages: [{ role: "user", content: "original", timestamp: 1 }],
	tools: [{ name: "tool", description: "tool", parameters: { type: "object", properties: {} } }],
};

describe("cache probe contract", () => {
	it("probe-warm: sends a cloned prefix, no tools choice, and never mutates history", async () => {
		const originalMessages = [...context.messages];
		const complete = vi.fn(async (_model, requestContext, options) => {
			expect(requestContext.messages).toHaveLength(2);
			expect(requestContext.messages[0]).toEqual(context.messages[0]);
			expect(requestContext.tools).toBe(context.tools);
			expect(options).toMatchObject({ maxTokens: 1, toolChoice: "none" });
			return answer({ usage: { ...answer().usage, cacheRead: 10_000 } });
		});
		const result = await runCacheProbe(model(), context, {}, complete);
		expect(result.kind).toBe("warm");
		expect(context.messages).toEqual(originalMessages);
		expect(complete).toHaveBeenCalledTimes(1);
	});

	it("probe-cold: reports cold without mutating turn context", async () => {
		const complete = vi.fn(async () => answer({ usage: { ...answer().usage, cacheWrite: 10_000 } }));
		const result = await runCacheProbe(model(), context, {}, complete);
		expect(result.kind).toBe("cold");
		expect(context.messages).toHaveLength(1);
	});

	it("probe-tool-call-leak: discards a returned tool call as inconclusive", async () => {
		const complete = vi.fn(async () => answer({ content: [{ type: "toolCall", id: "x", name: "tool", arguments: {} }] }));
		const result = await runCacheProbe(model(), context, {}, complete);
		expect(result).toEqual({ kind: "inconclusive", reason: "tool-call-leak" });
	});

	it("probe-inconclusive: missing cache usage is not classified warm or cold", async () => {
		const complete = vi.fn(async () => answer());
		const result = await runCacheProbe(model(), context, {}, complete);
		expect(result).toEqual({ kind: "inconclusive", reason: "cache-usage-missing" });
	});

	it("probe-unsupported: refuses unknown tool-choice APIs before calling provider", async () => {
		const complete = vi.fn(async () => answer());
		expect(cacheProbeCapabilityFailure(model("unknown-api"))).toContain("toolChoice:none unsupported");
		const result = await runCacheProbe(model("unknown-api"), context, {}, complete);
		expect(result.kind).toBe("unsupported");
		expect(complete).not.toHaveBeenCalled();
	});
});
