import type { AssistantMessage } from "@earendil-works/pi-ai";
import { Container, Spacer, Text } from "@earendil-works/pi-tui";
import { describe, expect, test, vi } from "vitest";
import type { CacheMiss } from "../src/core/cache-stats.ts";
import { getCacheMissLabel } from "../src/core/cache-stats.ts";
import type { SessionEntry } from "../src/core/session-manager.ts";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

const addCacheMissNotice = Reflect.get(InteractiveMode.prototype, "addCacheMissNotice") as (
	this: { chatContainer: Container; renderedEntryComponents: Map<string, Text> },
	miss: CacheMiss,
) => "adjacent" | "tail_fallback" | undefined;

describe("InteractiveMode cache-miss notices", () => {
	test("renders the live notice without persisting a duplicate diagnostic", () => {
		const previous: AssistantMessage = {
			role: "assistant",
			content: [],
			api: "anthropic-messages",
			provider: "test",
			model: "model",
			usage: {
				input: 0,
				output: 1,
				cacheRead: 0,
				cacheWrite: 100_000,
				totalTokens: 100_000,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0.375, total: 0.375 },
			},
			stopReason: "stop",
			timestamp: 0,
		};
		const current: AssistantMessage = {
			...previous,
			usage: {
				...previous.usage,
				cacheWrite: 51_000,
				totalTokens: 51_000,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0.19125, total: 0.19125 },
			},
			timestamp: 600_000,
		};
		const entries = [
			{ type: "message", id: "previous", parentId: null, timestamp: "", message: previous },
			{ type: "compaction", id: "c", parentId: "previous", timestamp: "", tokensBefore: 148_000 },
		] as SessionEntry[];
		const appendCustomEntry = vi.fn();
		const summary = new Text("Compaction summary", 1, 0);
		const chatContainer = new Container();
		chatContainer.addChild(summary);
		const fakeThis: {
			settingsManager: { getShowCacheMissNotices: () => boolean };
			sessionManager: { getEntries: () => SessionEntry[]; appendCustomEntry: typeof appendCustomEntry };
			session: { modelRuntime: { getModel: () => { cost: { cacheRead: number } } } };
			chatContainer: Container;
			renderedEntryComponents: Map<string, Text>;
			addCacheMissNotice: (miss: CacheMiss) => "adjacent" | "tail_fallback" | undefined;
		} = {
			settingsManager: { getShowCacheMissNotices: () => true },
			sessionManager: { getEntries: () => entries, appendCustomEntry },
			session: { modelRuntime: { getModel: () => ({ cost: { cacheRead: 0.3 } }) } },
			chatContainer,
			renderedEntryComponents: new Map([["c", summary]]),
			addCacheMissNotice: (miss) => addCacheMissNotice.call(fakeThis, miss),
		};
		const maybeShow = Reflect.get(InteractiveMode.prototype, "maybeShowCacheMissNotice") as (
			this: typeof fakeThis,
			message: AssistantMessage,
		) => void;

		initTheme("dark");
		maybeShow.call(fakeThis, current);

		expect(chatContainer.children[0]).toBe(summary);
		expect(chatContainer.children[1]).toBeInstanceOf(Spacer);
		expect(appendCustomEntry).not.toHaveBeenCalled();
	});

	test("renders compaction context separately from rebilled tokens immediately after its summary", () => {
		const chatContainer = new Container();
		const summary = new Text("Compaction summary", 1, 0);
		chatContainer.addChild(summary);
		const fakeThis = { chatContainer, renderedEntryComponents: new Map([["c", summary]]) };
		const miss: CacheMiss = {
			missedTokens: 51_000,
			missedCost: 0.17595,
			idleMs: 60_000,
			modelChanged: false,
			reason: "compaction",
			anchorEntryId: "c",
			contextBeforeTokens: 148_000,
			contextAfterTokens: 51_000,
		};

		initTheme("dark");
		const placement = addCacheMissNotice.call(fakeThis, miss);

		expect(placement).toBe("adjacent");
		expect(chatContainer.children[0]).toBe(summary);
		expect(chatContainer.children[1]).toBeInstanceOf(Spacer);
		const rendered = stripAnsi(chatContainer.render(120).join("\n"));
		expect(rendered).toContain("Cache miss after compaction: 51k tokens re-billed (~$0.18)");
		expect(rendered).toContain("Context after compaction: 148k -> 51k tokens");
	});

	test("passes the session attribution into the live notice label", () => {
		const previous: AssistantMessage = {
			role: "assistant",
			content: [],
			api: "anthropic-messages",
			provider: "test",
			model: "model",
			usage: {
				input: 0,
				output: 1,
				cacheRead: 0,
				cacheWrite: 100_000,
				totalTokens: 100_000,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0.375, total: 0.375 },
			},
			stopReason: "stop",
			timestamp: 0,
		};
		const current: AssistantMessage = {
			...previous,
			usage: {
				...previous.usage,
				input: 50_000,
				cacheWrite: 0,
				totalTokens: 50_000,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			timestamp: 10_000,
		};
		const entries = [
			{ type: "message", id: "previous", parentId: null, timestamp: "", message: previous },
		] as SessionEntry[];
		const attribution = { kind: "prefix_identical_provider_side" } as const;
		const chatContainer = new Container();
		let captured: CacheMiss | undefined;
		const fakeThis = {
			settingsManager: { getShowCacheMissNotices: () => true },
			sessionManager: { getEntries: () => entries, appendCustomEntry: vi.fn() },
			session: {
				modelRuntime: { getModel: () => ({ cost: { cacheRead: 0.3 } }) },
				getCacheMissAttribution: () => attribution,
			},
			chatContainer,
			renderedEntryComponents: new Map<string, Text>(),
			addCacheMissNotice: (miss: CacheMiss) => {
				captured = miss;
				return "tail_fallback" as const;
			},
		};
		const maybeShow = Reflect.get(InteractiveMode.prototype, "maybeShowCacheMissNotice") as (
			this: typeof fakeThis,
			message: AssistantMessage,
		) => void;

		initTheme("dark");
		maybeShow.call(fakeThis, current);

		expect(captured?.attribution).toEqual(attribution);
		expect(getCacheMissLabel(captured!)).toBe("Cache miss (prefix identical: provider eviction or routing)");
	});

	test("renders the first cached request after a cold start separately from unexplained misses", () => {
		const chatContainer = new Container();
		const miss: CacheMiss = {
			missedTokens: 30_706,
			missedCost: 0.004,
			idleMs: 11_000,
			modelChanged: false,
			reason: "warming",
			anchorEntryId: undefined,
		};

		initTheme("dark");
		addCacheMissNotice.call({ chatContainer, renderedEntryComponents: new Map() }, miss);

		expect(stripAnsi(chatContainer.render(120).join("\n"))).toContain(
			"Cache miss on first cached request after a cold start (no cache reported by provider yet): 31k tokens re-billed",
		);
	});

	test("falls back to the tail when the anchor is absent", () => {
		const chatContainer = new Container();
		const existing = new Text("Existing transcript", 1, 0);
		chatContainer.addChild(existing);
		const fakeThis = { chatContainer, renderedEntryComponents: new Map<string, Text>() };
		const miss: CacheMiss = {
			missedTokens: 105_000,
			missedCost: 0.36225,
			idleMs: 60_000,
			modelChanged: false,
			reason: "compaction",
			anchorEntryId: "missing",
			contextBeforeTokens: 148_000,
			contextAfterTokens: 51_000,
		};

		const placement = addCacheMissNotice.call(fakeThis, miss);

		expect(placement).toBe("tail_fallback");
		expect(chatContainer.children[0]).toBe(existing);
		expect(stripAnsi(chatContainer.render(120).join("\n"))).toContain("Context after compaction: 148k -> 51k tokens");
	});
});
