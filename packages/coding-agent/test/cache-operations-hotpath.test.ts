import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { expect, it, vi } from "vitest";

const createHmacCalls = vi.hoisted(() => [] as Array<{ algorithm: string; key: unknown }>);

vi.mock("node:crypto", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:crypto")>();
	return {
		...actual,
		createHmac: (algorithm: string, key: unknown, options?: unknown) => {
			createHmacCalls.push({ algorithm, key });
			return actual.createHmac(algorithm, key as string, options as never);
		},
	};
});

import { type CacheOperationObservation, createCacheOperationInstrumentation } from "../src/core/cache-operations.ts";

function wideMessage(): AgentMessage {
	return {
		role: "user",
		content: Array.from({ length: 120 }, (_, index) => ({
			type: "text",
			text: `chunk-${index}-${"x".repeat(32)}`,
		})),
	} as unknown as AgentMessage;
}

it("uses a string HMAC key and one stream per fingerprint instead of one HMAC per node", () => {
	createHmacCalls.length = 0;
	const records: CacheOperationObservation[] = [];
	const instrumentation = createCacheOperationInstrumentation((record) => records.push(record));
	const message = wideMessage();
	const list = [message];

	instrumentation.observeHandler(list, list, 0, 1);

	expect(records).toHaveLength(1);
	expect(records[0]).toMatchObject({ surface: "messages", reason: "unchanged" });
	expect(createHmacCalls.length).toBeGreaterThan(0);
	expect(createHmacCalls.length).toBe(1);
	expect(createHmacCalls.every((call) => typeof call.key === "string")).toBe(true);
});

it("reuses identical before/after references in observeFinal instead of hashing them twice", () => {
	createHmacCalls.length = 0;
	const records: CacheOperationObservation[] = [];
	const instrumentation = createCacheOperationInstrumentation((record) => records.push(record));
	const message = wideMessage();
	const context = {
		messages: [message],
		systemPrompt: "system prompt",
		tools: [{ name: "read", description: "Read a file", parameters: { type: "object" } }],
	};

	instrumentation.observeFinal(context, context, 1, "post_context");

	expect(records.map((record) => record.reason)).toEqual(["unchanged", "unchanged", "unchanged"]);
	// One message HMAC, one tool projection HMAC, one prompt HMAC, and one aggregate message digest.
	expect(createHmacCalls.length).toBe(4);
	expect(createHmacCalls.every((call) => typeof call.key === "string")).toBe(true);
});

it("keeps object property order significant and normalizes non-finite numbers like JSON", () => {
	const records: CacheOperationObservation[] = [];
	const instrumentation = createCacheOperationInstrumentation((record) => records.push(record));
	instrumentation.observeHandler(
		[{ role: "user", content: "x", metadata: { a: 1, b: 2 } }] as unknown as AgentMessage[],
		[{ role: "user", content: "x", metadata: { b: 2, a: 1 } }] as unknown as AgentMessage[],
		0,
		1,
	);
	instrumentation.observeHandler(
		[{ role: "user", content: "x", value: Number.NaN }] as unknown as AgentMessage[],
		[{ role: "user", content: "x", value: null }] as unknown as AgentMessage[],
		1,
		1,
	);
	instrumentation.observeHandler(
		[{ role: "user", content: "x", value: Number.POSITIVE_INFINITY }] as unknown as AgentMessage[],
		[{ role: "user", content: "x", value: null }] as unknown as AgentMessage[],
		2,
		1,
	);
	instrumentation.observeHandler(
		[{ role: "user", content: "x", value: null }] as unknown as AgentMessage[],
		[{ role: "user", content: "x", value: 0 }] as unknown as AgentMessage[],
		3,
		1,
	);
	expect(records.map((record) => record.reason)).toEqual([
		"history_rewrite",
		"unchanged",
		"unchanged",
		"history_rewrite",
	]);
});
