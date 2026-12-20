import { createModelRegistry, getModelRuntime } from "./model-runtime-test-utils.ts";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent } from "@earendil-works/pi-agent-core";
import {
	type AssistantMessage,
	type AssistantMessageEvent,
	EventStream,
	getModel,
	type Message,
} from "@earendil-works/pi-ai/compat";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentSession } from "../src/core/agent-session.ts";
import { AuthStorage } from "../src/core/auth-storage.ts";
import type { CacheMissAttribution } from "../src/core/cache-telemetry.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { createTestExtensionsResult, createTestResourceLoader } from "./utilities.ts";

class MockAssistantStream extends EventStream<AssistantMessageEvent, AssistantMessage> {
	constructor() {
		super(
			(event) => event.type === "done" || event.type === "error",
			(event) => {
				if (event.type === "done") return event.message;
				if (event.type === "error") return event.error;
				throw new Error("Unexpected event type");
			},
		);
	}
}

function createAssistantMessage(text: string, usageOverrides: Partial<AssistantMessage["usage"]> = {}): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "mock",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			...usageOverrides,
		},
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

function deferred() {
	let resolve!: () => void;
	const promise = new Promise<void>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

async function waitFor(predicate: () => boolean, description: string): Promise<void> {
	const deadline = Date.now() + 2_000;
	while (!predicate() && Date.now() < deadline) {
		await new Promise((resolve) => setTimeout(resolve, 1));
	}
	expect(predicate(), `timed out waiting for ${description}`).toBe(true);
}

function messageTexts(messages: readonly unknown[]): string[] {
	return messages.flatMap((message) => {
		if (typeof message !== "object" || message === null || !("content" in message)) return [];
		const content = message.content;
		if (typeof content === "string") return [content];
		if (!Array.isArray(content)) return [];
		return content.flatMap((part) => {
			if (typeof part === "object" && part !== null && "type" in part && part.type === "text" && "text" in part) {
				return [String(part.text)];
			}
			return [];
		});
	});
}

describe("AgentSession wake/prompt preflight race", () => {
	let session: AgentSession | undefined;
	let tempDir: string;
	let preflightGates: ReturnType<typeof deferred>[];
	let enteredPreflights: number;
	let firstProviderResponse: ReturnType<typeof deferred>;
	let providerCalls: string[][];

	beforeEach(async () => {
		tempDir = join(tmpdir(), `pi-wake-race-${Date.now()}`);
		mkdirSync(tempDir, { recursive: true });
		preflightGates = [];
		enteredPreflights = 0;
		firstProviderResponse = deferred();
		providerCalls = [];
	});

	afterEach(async () => {
		vi.useRealTimers();
		for (const gate of preflightGates) gate.resolve();
		firstProviderResponse.resolve();
		session?.dispose();
		session = undefined;
		if (tempDir && existsSync(tempDir)) rmSync(tempDir, { recursive: true });
	});

	async function createSession(
		preflightCount: number,
		cacheMissTokens = 0,
		onPromptContext?: (isIdle: () => boolean) => void,
		getCacheMissAttribution?: () => CacheMissAttribution | undefined,
	) {
		preflightGates = Array.from({ length: preflightCount }, () => deferred());
		const model = getModel("anthropic", "claude-fable-5")!;
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model, systemPrompt: "Test", tools: [] },
			convertToLlm: (messages) =>
				messages.flatMap((message) => {
					if (message.role !== "custom") return [message as Message];
					const text =
						typeof message.content === "string" ? message.content : JSON.stringify(message.content);
					return [
						{
							role: "user",
							content: [{ type: "text", text: `[${message.customType}] ${text}` }],
							timestamp: message.timestamp,
						} as Message,
					];
				}),
			streamFn: (_model, context) => {
				providerCalls.push(messageTexts(context.messages));
				const callIndex = providerCalls.length - 1;
				const stream = new MockAssistantStream();
				queueMicrotask(async () => {
					stream.push({ type: "start", partial: createAssistantMessage("") });
					if (callIndex === 0) await firstProviderResponse.promise;
					const usage =
						cacheMissTokens === 0
							? {}
							: callIndex === 0
								? { cacheWrite: cacheMissTokens }
								: { input: cacheMissTokens };
					stream.push({ type: "done", reason: "stop", message: createAssistantMessage("Done", usage) });
				});
				return stream;
			},
		});
		const sessionManager = SessionManager.inMemory();
		const settingsManager = SettingsManager.create(tempDir, tempDir);
		const authStorage = AuthStorage.create(join(tempDir, "auth.json"));
		await authStorage.modify("anthropic", async () => ({ type: "api_key", key: "test-key" }));
		const modelRegistry = await createModelRegistry(authStorage, tempDir);
		const modelRuntime = getModelRuntime(modelRegistry);
		Object.assign(modelRuntime, { hasConfiguredAuth: () => true, checkAuth: async () => true });
		const extensionsResult = await createTestExtensionsResult([
			(pi) => {
				pi.on("before_agent_start", async (_event, ctx) => {
					onPromptContext?.(ctx.isIdle);
					const gate = preflightGates[enteredPreflights++];
					if (gate) await gate.promise;
				});
			},
		]);
		session = new AgentSession({
			agent,
			sessionManager,
			settingsManager,
			cwd: tempDir,
			modelRuntime,
			resourceLoader: createTestResourceLoader({ extensionsResult }),
			...(getCacheMissAttribution ? { getCacheMissAttribution } : {}),
		});
		return session;
	}

	it("extension isIdle excludes prompt preflight and returns true after prompt settles", async () => {
		let isIdle: (() => boolean) | undefined;
		const currentSession = await createSession(1, 0, (getIsIdle) => { isIdle = getIsIdle; });
		const prompt = currentSession.prompt("pending prompt");
		await waitFor(() => enteredPreflights === 1, "the prompt's before_agent_start hook");
		expect(isIdle?.()).toBe(false);
		preflightGates[0]!.resolve();
		firstProviderResponse.resolve();
		await prompt;
		expect(isIdle?.()).toBe(true);
	});

	it("triggerTurn wake landing in a pending prompt preflight does not throw and is delivered", async () => {
		const currentSession = await createSession(1);
		const prompt = currentSession.prompt("user message");
		await waitFor(() => enteredPreflights === 1, "the user prompt's before_agent_start hook");

		// A pending user prompt has precedence: the wake queues for its run, not a competing run.
		const wake = currentSession.sendCustomMessage(
			{ customType: "tau-autonomous-wake", content: "wake", display: false },
			{ triggerTurn: true },
		);
		const secondWake = currentSession.sendCustomMessage(
			{ customType: "tau-autonomous-wake", content: "second wake", display: false },
			{ triggerTurn: true },
		);
		preflightGates[0]!.resolve();
		// The first provider call is deliberately held open; release it before awaiting the
		// prompt, since prompt() resolves only after its provider run and queued wake drain finish.
		firstProviderResponse.resolve();

		try {
			await expect(prompt).resolves.toBeUndefined();
			await expect(wake).resolves.toBeUndefined();
			await expect(secondWake).resolves.toBeUndefined();
		} finally {
			firstProviderResponse.resolve();
			await Promise.allSettled([prompt, wake, secondWake]);
		}
		await waitFor(
			() => providerCalls.some((texts) => texts.some((text) => text.includes("wake"))),
			"the wake message reaching the provider",
		);
		expect(providerCalls.some((texts) => texts.some((text) => text.includes("user message")))).toBe(true);
		const wakeDiagnostics = currentSession.sessionManager
			.getEntries()
			.filter((entry) => entry.type === "custom" && entry.customType === "pi.session_diagnostic")
			.map((entry) => entry.type === "custom" ? entry.data : undefined)
			.filter((data): data is { kind: string; counts?: Record<string, number> } =>
				typeof data === "object" && data !== null && "kind" in data && data.kind === "wake_delivery",
			);
		expect(wakeDiagnostics).toHaveLength(1);
		expect(wakeDiagnostics[0]?.counts?.preflight_gap).toBe(2);
	});

	it("follow-up prompt settling clears pending state so later autonomous wakes run", async () => {
		const currentSession = await createSession(0);
		const firstPrompt = currentSession.prompt("first user message");
		await waitFor(() => providerCalls.length === 1, "the first prompt's provider request");
		const queuedPrompt = currentSession.prompt("queued user message", { streamingBehavior: "followUp" });
		await queuedPrompt;
		expect((currentSession as unknown as { _userPromptPending: boolean })._userPromptPending).toBe(false);
		let wake: Promise<void> | undefined;
		const unsubscribe = currentSession.subscribe((event) => {
			if (event.type === "agent_settled" && !wake) {
				queueMicrotask(() => {
					wake = currentSession.sendCustomMessage(
						{ customType: "tau-autonomous-wake", content: "autonomous wake", display: false },
						{ triggerTurn: true, deliverAs: "followUp" },
					);
				});
			}
		});
		firstProviderResponse.resolve();
		await firstPrompt;
		unsubscribe();
		await wake;
		await waitFor(
			() => providerCalls.some((texts) => texts.some((text) => text.includes("autonomous wake"))),
			"the post-settle autonomous wake's provider request",
		);
	});

	it("a second user prompt that loses the preflight race queues instead of throwing", async () => {
		const currentSession = await createSession(2);
		const firstPrompt = currentSession.prompt("first user message");
		await waitFor(() => enteredPreflights === 1, "the first prompt's before_agent_start hook");
		const secondPrompt = currentSession.prompt("second user message");
		await waitFor(() => enteredPreflights === 2, "the second prompt's before_agent_start hook");

		preflightGates[0]!.resolve();
		await waitFor(() => providerCalls.length === 1, "the first prompt's provider request");
		preflightGates[1]!.resolve();

		try {
			await expect(secondPrompt).resolves.toBeUndefined();
		} finally {
			firstProviderResponse.resolve();
			await Promise.allSettled([firstPrompt, secondPrompt]);
		}
		await firstPrompt;
		await waitFor(() => providerCalls.length >= 2, "the queued second prompt's provider request");
		const delivered = [...providerCalls.flat(), ...messageTexts(currentSession.messages)];
		expect(delivered).toContain("first user message");
		expect(delivered).toContain("second user message");
	});

	it("defers the pending-prompt leak witness and records it only if the episode persists", async () => {
		vi.useFakeTimers();
		const currentSession = await createSession(0);
		Object.assign(currentSession, {
			_userPromptPending: true,
			_userPromptPendingSince: Date.now() - 25,
		});
		const emitSettled = (currentSession as unknown as { _emitAgentSettled: () => Promise<void> })._emitAgentSettled.bind(currentSession);
		await emitSettled();
		const getLeakDiagnostics = () => currentSession.sessionManager
			.getEntries()
			.filter((entry) => entry.type === "custom" && entry.customType === "pi.session_diagnostic")
			.map((entry) => entry.type === "custom" ? entry.data : undefined)
			.filter((data): data is { kind: string; site?: string; pendingMs?: number; deferredMs?: number } =>
				typeof data === "object" && data !== null && "kind" in data && data.kind === "pending_prompt_leak",
			);
		expect(getLeakDiagnostics()).toHaveLength(0);
		await vi.advanceTimersByTimeAsync(4_999);
		expect(getLeakDiagnostics()).toHaveLength(0);
		await vi.advanceTimersByTimeAsync(1);
		expect(getLeakDiagnostics()).toEqual([
			{
				timestamp: expect.any(Number),
				kind: "pending_prompt_leak",
				site: "agent_settled",
				pendingMs: expect.any(Number),
				deferredMs: 5_000,
			},
		]);
	});

	it("cancels a deferred leak witness when a prompt overlapping settlement completes", async () => {
		const currentSession = await createSession(1);
		const prompt = currentSession.prompt("healthy prompt overlapping settlement");
		await waitFor(() => enteredPreflights === 1, "the prompt preflight hook");
		vi.useFakeTimers();
		const emitSettled = (currentSession as unknown as { _emitAgentSettled: () => Promise<void> })._emitAgentSettled.bind(currentSession);
		await emitSettled();
		preflightGates[0]!.resolve();
		firstProviderResponse.resolve();
		await prompt;
		await vi.advanceTimersByTimeAsync(5_000);
		const diagnostics = currentSession.sessionManager
			.getEntries()
			.filter((entry) => entry.type === "custom" && entry.customType === "pi.session_diagnostic")
			.map((entry) => entry.type === "custom" ? entry.data : undefined)
			.filter((data): data is { kind: string } =>
				typeof data === "object" && data !== null && "kind" in data && data.kind === "pending_prompt_leak",
			);
		expect(diagnostics).toHaveLength(0);
	});

	it("records one preflight park diagnostic per pending prompt episode", async () => {
		const currentSession = await createSession(0);
		Object.assign(currentSession, {
			_userPromptPending: true,
			_userPromptPendingSince: Date.now() - 300_001,
		});
		const wake = () => currentSession.sendCustomMessage(
			{ customType: "tau-autonomous-wake", content: "parked wake", display: false },
			{ triggerTurn: true, deliverAs: "followUp" },
		);
		await wake();
		await wake();
		const getParked = () => currentSession.sessionManager
			.getEntries()
			.filter((entry) => entry.type === "custom" && entry.customType === "pi.session_diagnostic")
			.map((entry) => entry.type === "custom" ? entry.data : undefined)
			.filter((data): data is { kind: string; site?: string; parked?: boolean; pendingPromptMs?: number } =>
				typeof data === "object" && data !== null && "kind" in data && data.kind === "wake_delivery" && "site" in data && data.site === "preflight_gap",
			);
		expect(getParked()).toEqual([
			{ timestamp: expect.any(Number), kind: "wake_delivery", site: "preflight_gap", parked: true, pendingPromptMs: expect.any(Number) },
		]);
		(currentSession as unknown as { _clearUserPromptPending: () => void })._clearUserPromptPending();
		Object.assign(currentSession, { _userPromptPending: true, _userPromptPendingSince: Date.now() - 300_001 });
		await wake();
		expect(getParked()).toHaveLength(2);
	});

	it("records one dropped settling wake when its generation is stale", async () => {
		const currentSession = await createSession(0);
		Object.assign(currentSession, {
			_isAgentSettling: true,
			_agentSettlingWakeGeneration: 1,
			_queuedMessageWakeGeneration: 2,
		});
		await currentSession.sendCustomMessage(
			{ customType: "tau-autonomous-wake", content: "stale wake", display: false },
			{ triggerTurn: true, deliverAs: "followUp" },
		);
		const diagnostics = currentSession.sessionManager
			.getEntries()
			.filter((entry) => entry.type === "custom" && entry.customType === "pi.session_diagnostic")
			.map((entry) => entry.type === "custom" ? entry.data : undefined)
			.filter((data): data is { kind: string; dropped?: boolean; site?: string; deliverAs?: string | null } =>
				typeof data === "object" && data !== null && "kind" in data && data.kind === "wake_delivery",
			);
		expect(diagnostics).toEqual([{ timestamp: expect.any(Number), kind: "wake_delivery", dropped: true, site: "settling", deliverAs: "followUp" }]);
	});

	it("records a dropped disposed wake", async () => {
		const currentSession = await createSession(0);
		currentSession.dispose();
		await currentSession.sendCustomMessage(
			{ customType: "tau-autonomous-wake", content: "disposed wake", display: false },
			{ triggerTurn: true, deliverAs: "followUp" },
		);
		const diagnostics = currentSession.sessionManager
			.getEntries()
			.filter((entry) => entry.type === "custom" && entry.customType === "pi.session_diagnostic")
			.map((entry) => entry.type === "custom" ? entry.data : undefined)
			.filter((data): data is { kind: string; dropped?: boolean; site?: string } =>
				typeof data === "object" && data !== null && "kind" in data && data.kind === "wake_delivery",
			);
		expect(diagnostics).toEqual([{ timestamp: expect.any(Number), kind: "wake_delivery", dropped: true, site: "disposed", deliverAs: "followUp" }]);
	});

	it("core records cache misses only above the noise floor without a TUI", async () => {
		for (const [missedTokens, expectedCount] of [[2_048, 1], [512, 0]] as const) {
			const currentSession = await createSession(0, missedTokens);
			firstProviderResponse.resolve();
			await currentSession.prompt("first user message");
			await currentSession.prompt("second user message");
			const notices = currentSession.sessionManager
				.getEntries()
				.filter((entry) => entry.type === "custom" && entry.customType === "pi.session_diagnostic")
				.map((entry) => (entry.type === "custom" ? entry.data : undefined))
				.filter(
					(data): data is { kind: string; recordedBy?: string } =>
						typeof data === "object" && data !== null && "kind" in data && data.kind === "cache_miss_notice",
				);
			expect(notices).toHaveLength(expectedCount);
			if (expectedCount > 0) expect(notices[0]?.recordedBy).toBe("core");
			currentSession.dispose();
			session = undefined;
		}
	});

	it("core cache-miss diagnostics carry the session attribution the UI labels", async () => {
		const attribution: CacheMissAttribution = { kind: "prefix_identical_provider_side" };
		const currentSession = await createSession(0, 2_048, undefined, () => attribution);
		firstProviderResponse.resolve();
		await currentSession.prompt("first user message");
		await currentSession.prompt("second user message");
		const notices = currentSession.sessionManager
			.getEntries()
			.filter((entry) => entry.type === "custom" && entry.customType === "pi.session_diagnostic")
			.map((entry) => (entry.type === "custom" ? entry.data : undefined))
			.filter(
				(data): data is { kind: string; attribution?: CacheMissAttribution } =>
					typeof data === "object" && data !== null && "kind" in data && data.kind === "cache_miss_notice",
			);
		expect(notices).toHaveLength(1);
		expect(notices[0]?.attribution).toEqual(attribution);
		currentSession.dispose();
		session = undefined;
	});

	it("idle triggerTurn still starts a new run", async () => {
		const currentSession = await createSession(0);
		let sawAgentEnd = false;
		currentSession.subscribe((event) => {
			if (event.type === "agent_end") sawAgentEnd = true;
		});
		const wake = currentSession.sendCustomMessage(
			{ customType: "tau-autonomous-wake", content: "idle wake", display: false },
			{ triggerTurn: true },
		);
		await waitFor(() => providerCalls.length === 1, "the idle wake's provider request");
		firstProviderResponse.resolve();
		await wake;
		await waitFor(() => providerCalls.length >= 1, "the wake's provider request");
		expect(currentSession.messages.some((message) => message.role === "custom" && message.customType === "tau-autonomous-wake")).toBe(
			true,
		);
		expect(sawAgentEnd).toBe(true);
		const wakeDiagnostics = currentSession.sessionManager
			.getEntries()
			.filter((entry) => entry.type === "custom" && entry.customType === "pi.session_diagnostic")
			.map((entry) => entry.type === "custom" ? entry.data : undefined)
			.filter((data): data is { kind: string; counts?: Record<string, number> } =>
				typeof data === "object" && data !== null && "kind" in data && data.kind === "wake_delivery",
			);
		expect(wakeDiagnostics).toEqual([
			{ timestamp: expect.any(Number), kind: "wake_delivery", counts: { idle: 1 } },
		]);
	});

	it("records and rethrows a rejected idle triggerTurn delivery", async () => {
		const currentSession = await createSession(0);
		const failure = new Error("Agent is already processing a prompt");
		Object.defineProperty(currentSession, "_runAgentPrompt", { value: async () => { throw failure; } });

		await expect(
			currentSession.sendCustomMessage(
				{ customType: "tau-autonomous-wake", content: "rejected wake", display: false },
				{ triggerTurn: true, deliverAs: "followUp" },
			),
		).rejects.toBe(failure);

		const diagnostics = currentSession.sessionManager
			.getEntries()
			.filter((entry) => entry.type === "custom" && entry.customType === "pi.session_diagnostic")
			.map((entry) => entry.type === "custom" ? entry.data : undefined)
			.filter((data): data is { kind: string; dropped?: boolean; site?: string; deliverAs?: string | null; error?: string } =>
				typeof data === "object" && data !== null && "kind" in data && data.kind === "wake_delivery",
			);
		expect(diagnostics).toEqual([
			{
				timestamp: expect.any(Number),
				kind: "wake_delivery",
				dropped: true,
				site: "idle",
				deliverAs: "followUp",
				error: failure.message,
			},
		]);
	});
});
