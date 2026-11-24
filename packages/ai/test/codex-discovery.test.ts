import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InMemoryCredentialStore } from "../src/auth/credential-store.ts";
import type { OAuthCredential } from "../src/auth/types.ts";
import { createModels, type RefreshModelsContext } from "../src/models.ts";
import { InMemoryModelsStore, type ModelsStoreEntry } from "../src/models-store.ts";
import {
	codexCatalogDiscoveryStats,
	fetchCodexModels as fetchCodexModelsResult,
	firstTierBoundary,
	mergeCodexModels,
	resetCodexCatalogDiscoveryStats,
} from "../src/providers/codex-discovery.ts";
import { openaiCodexProvider } from "../src/providers/openai-codex.ts";
import type { Model } from "../src/types.ts";

const STATIC_MODEL: Model<"openai-codex-responses"> = {
	id: "gpt-5.6-luna",
	name: "Curated GPT-5.6-Luna",
	api: "openai-codex-responses",
	provider: "openai-codex",
	baseUrl: "https://chatgpt.com/backend-api",
	reasoning: true,
	input: ["text"],
	cost: {
		input: 1,
		output: 2,
		cacheRead: 0.1,
		cacheWrite: 0.1,
		tiers: [{ inputTokensAbove: 272_000, input: 2, output: 4, cacheRead: 0.2, cacheWrite: 0.2 }],
	},
	contextWindow: 272_000,
	maxTokens: 64_000,
};
const STORED_MODEL: Model<"openai-codex-responses"> = {
	...STATIC_MODEL,
	id: "gpt-5.3-codex-spark",
	name: "Stored GPT-5.3 Codex Spark",
};
const STATIC_MODELS = [STATIC_MODEL];
const OAUTH_CREDENTIAL: OAuthCredential = {
	type: "oauth",
	access: "test-access-token",
	refresh: "test-refresh-token",
	expires: Date.now() + 60_000,
	accountId: "test-account",
};
const RESPONSE = {
	models: [
		{
			slug: "gpt-6.1-sol",
			display_name: "GPT-6.1-Sol",
			description: "Latest workhorse model for coding and everyday work.",
			context_window: 500_000,
			input_modalities: ["text", "image"],
			support_verbosity: true,
			truncation_policy: { mode: "tokens", limit: 10_000 },
		},
		{
			slug: "gpt-5.6-luna",
			display_name: "GPT-5.6-Luna from backend",
			context_window: 300_000,
			input_modalities: ["text"],
		},
		{
			slug: "codex-auto-review",
			display_name: "Codex Auto Review",
			context_window: 272_000,
			input_modalities: ["text"],
		},
	],
};

beforeEach(() => resetCodexCatalogDiscoveryStats());
afterEach(() => vi.restoreAllMocks());

describe("openai-codex dynamic discovery", () => {
	it("maps returned account catalog entries into codex models", async () => {
		vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify(RESPONSE), { status: 200 }));
		const models = await fetchCodexModels(context(), STATIC_MODELS);
		const latest = models.find((model) => model.id === "gpt-6.1-sol");
		expect(latest).toMatchObject({
			id: "gpt-6.1-sol",
			name: "GPT-6.1-Sol",
			api: "openai-codex-responses",
			provider: "openai-codex",
			baseUrl: "https://chatgpt.com/backend-api",
			reasoning: true,
			input: ["text", "image"],
			contextWindow: 500_000,
		});
		// The backend publishes no price at all, so the join fills it from the catalog row for the
		// same id under the aliased vendor, and marks where it came from.
		expect(latest?.costSource).toBe("catalog:openai");
		expect(latest?.cost.input).toBeGreaterThan(0);
		expect(firstTierBoundary(latest!)).toBe(272_000);
		expect(models.map((model) => model.id)).toContain("codex-auto-review");
	});

	it("uses account capacity but retains curated name, price, maxTokens, and stored model metadata", async () => {
		vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify(RESPONSE), { status: 200 }));
		const models = await fetchCodexModels(context({ stored: { models: [STORED_MODEL] } }), STATIC_MODELS);
		expect(models.map((model) => model.id)).toEqual([
			"gpt-5.6-luna",
			"gpt-5.3-codex-spark",
			"gpt-6.1-sol",
			"codex-auto-review",
		]);
		expect(models[0]).toMatchObject({
			name: "Curated GPT-5.6-Luna",
			contextWindow: 300_000,
			cost: STATIC_MODEL.cost,
			maxTokens: STATIC_MODEL.maxTokens,
		});
		expect(models[0]?.cost.tiers).toEqual(STATIC_MODEL.cost.tiers);
		expect(firstTierBoundary(models[0]!)).toBe(272_000);
		expect(models[1]).toEqual(STORED_MODEL);
		// Two producers, one array: the join reports ids with no curated row (gpt-6.1-sol, whose
		// catalog price row implies a different window) and the curated loop reports the rest.
		expect(codexCatalogDiscoveryStats.drift).toEqual([
			{ modelId: "gpt-6.1-sol", backendContextWindow: 500_000, curatedContextWindow: 1_050_000 },
			{ modelId: "gpt-5.6-luna", backendContextWindow: 300_000, curatedContextWindow: 272_000 },
		]);
	});

	it("keeps curated capacity when backend omits or supplies invalid context_window", () => {
		const backend: Model<"openai-codex-responses">[] = [
			{ ...STATIC_MODEL, contextWindow: 128_000 },
			{ ...STATIC_MODEL, id: "other", contextWindow: 128_000 },
		];
		const result = mergeCodexModels(STATIC_MODELS, [], backend, new Map());
		expect(result.find((model) => model.id === STATIC_MODEL.id)?.contextWindow).toBe(272_000);
	});

	it("uses the validated cached release and sends account-scoped authorization", async () => {
		const fetch = vi
			.spyOn(globalThis, "fetch")
			.mockResolvedValue(new Response(JSON.stringify(RESPONSE), { status: 200 }));
		await fetchCodexModels(context(), STATIC_MODELS);
		expect(fetch).toHaveBeenCalledWith(
			"https://chatgpt.com/backend-api/codex/models?client_version=0.172.0",
			expect.objectContaining({
				headers: {
					Authorization: "Bearer test-access-token",
					"chatgpt-account-id": "test-account",
					originator: "pi",
				},
			}),
		);
	});

	it("counts and preserves curated catalog when network is disabled", async () => {
		const fetch = vi.spyOn(globalThis, "fetch");
		await expect(fetchCodexModels(context({ allowNetwork: false }), STATIC_MODELS)).resolves.toEqual(STATIC_MODELS);
		expect(fetch).not.toHaveBeenCalled();
		expect(codexCatalogDiscoveryStats).toMatchObject({ skippedNoNetwork: 1, fallbackRetained: 1 });
	});

	it("counts aborted refreshes without fetching", async () => {
		const controller = new AbortController();
		controller.abort();
		const fetch = vi.spyOn(globalThis, "fetch");
		await expect(fetchCodexModels(context({ signal: controller.signal }), STATIC_MODELS)).resolves.toEqual(
			STATIC_MODELS,
		);
		expect(fetch).not.toHaveBeenCalled();
		expect(codexCatalogDiscoveryStats).toMatchObject({ aborted: 1, fallbackRetained: 1 });
	});

	it.each([401, 500])("counts HTTP %s and retains curated/stored models", async (status) => {
		vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("", { status }));
		await expect(fetchCodexModels(context({ stored: { models: [STORED_MODEL] } }), STATIC_MODELS)).resolves.toEqual([
			STATIC_MODEL,
			STORED_MODEL,
		]);
		expect(codexCatalogDiscoveryStats.httpFailed).toBe(1);
		expect(codexCatalogDiscoveryStats.httpFailedStatuses[String(status)]).toBe(1);
		expect(codexCatalogDiscoveryStats.fallbackRetained).toBe(1);
	});

	it("distinguishes a 200 empty version-gated catalog from transport failures", async () => {
		vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({ models: [] }), { status: 200 }));
		await expect(fetchCodexModels(context(), STATIC_MODELS)).resolves.toEqual(STATIC_MODELS);
		expect(codexCatalogDiscoveryStats).toMatchObject({ emptyVersionGated: 1, fallbackRetained: 1, httpFailed: 0 });
	});

	it("counts malformed JSON as an exception and retains curated models", async () => {
		vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("not json", { status: 200 }));
		await expect(fetchCodexModels(context(), STATIC_MODELS)).resolves.toEqual(STATIC_MODELS);
		expect(codexCatalogDiscoveryStats).toMatchObject({ exception: 1, fallbackRetained: 1 });
	});

	it("counts missing credential and missing account id separately", async () => {
		const fetch = vi.spyOn(globalThis, "fetch");
		await expect(fetchCodexModels(context({ credential: undefined }), STATIC_MODELS)).resolves.toEqual(STATIC_MODELS);
		await expect(
			fetchCodexModels(context({ credential: { ...OAUTH_CREDENTIAL, accountId: "" } }), STATIC_MODELS),
		).resolves.toEqual(STATIC_MODELS);
		expect(fetch).not.toHaveBeenCalled();
		expect(codexCatalogDiscoveryStats).toMatchObject({
			skippedNoCredential: 1,
			skippedNoAccountId: 1,
			fallbackRetained: 2,
		});
	});

	it("retains the curated catalog after a rejected network request", async () => {
		vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("network unavailable"));
		await expect(fetchCodexModels(context({ stored: { models: [STORED_MODEL] } }), STATIC_MODELS)).resolves.toEqual([
			STATIC_MODEL,
			STORED_MODEL,
		]);
		expect(codexCatalogDiscoveryStats).toMatchObject({ exception: 1, fallbackRetained: 1 });
	});

	it("passes refresh abort signal to fetch and counts an in-flight abort", async () => {
		const controller = new AbortController();
		const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
			controller.abort();
			return new Response(JSON.stringify(RESPONSE), { status: 200 });
		});
		await expect(fetchCodexModels(context({ signal: controller.signal }), STATIC_MODELS)).resolves.toEqual(
			STATIC_MODELS,
		);
		expect(fetch).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ signal: controller.signal }));
		expect(codexCatalogDiscoveryStats.aborted).toBe(1);
	});
});

describe("Codex official stable release freshness", () => {
	const registryUrl = "https://registry.npmjs.org/@openai%2fcodex/latest";
	const newCatalog = {
		models: [
			{ slug: "gpt-6.2-sol", context_window: 500_000 },
			{ slug: "gpt-6.2-astra", context_window: 272_000 },
		],
	};
	const now = 1_800_000_000_000;

	beforeEach(() => vi.spyOn(Date, "now").mockReturnValue(now));

	function releaseStore(version = "0.171.0", checkedAt = now): ModelsStoreEntry {
		return {
			models: [STORED_MODEL],
			checkedAt: now - 1000,
			codex: {
				release: { version, checkedAt },
				clientVersion: version,
				versionSource: "registry",
				catalogStatus: "success",
			},
		};
	}

	it("advances a nonempty old account catalog after release TTL, without a pin assertion", async () => {
		let stable = "0.171.0";
		const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
			if (String(url) === registryUrl) return Response.json({ name: "@openai/codex", version: stable });
			return Response.json(String(url).endsWith("=0.172.0") ? newCatalog : RESPONSE);
		});
		const old = await fetchCodexModelsResult(context({ stored: undefined }), STATIC_MODELS);
		expect(old.models.some((model) => model.id === "gpt-6.1-sol")).toBe(true);
		expect(old.models.some((model) => model.id === "gpt-6.2-sol")).toBe(false);
		stable = "0.172.0";
		const warm = await fetchCodexModelsResult(context({ stored: old.persist }), STATIC_MODELS);
		expect(warm.models.some((model) => model.id === "gpt-6.2-sol")).toBe(false);
		expect(fetch.mock.calls.filter(([url]) => String(url) === registryUrl)).toHaveLength(1);
		vi.spyOn(Date, "now").mockReturnValue(now + 6 * 60 * 60 * 1000);
		const updated = await fetchCodexModelsResult(context({ stored: warm.persist }), STATIC_MODELS);
		expect(updated.models.find((model) => model.id === "gpt-6.2-sol")).toMatchObject({
			contextWindow: 500_000,
			contextWindowSource: "backend",
		});
		expect(updated.models.find((model) => model.id === "gpt-6.2-astra")).toMatchObject({
			contextWindow: 272_000,
			contextWindowSource: "backend",
		});
		expect(updated.persist?.codex).toMatchObject({
			clientVersion: "0.172.0",
			versionSource: "registry",
			catalogStatus: "success",
		});
		expect(fetch.mock.calls.filter(([url]) => String(url) === registryUrl)).toHaveLength(2);
	});

	it("reuses persisted validated release across refreshes and force bypasses freshness", async () => {
		const fetch = vi
			.spyOn(globalThis, "fetch")
			.mockImplementation(async (url) =>
				Response.json(String(url) === registryUrl ? { name: "@openai/codex", version: "0.172.0" } : newCatalog),
			);
		const first = await fetchCodexModelsResult(context({ stored: releaseStore() }), STATIC_MODELS);
		expect(fetch).toHaveBeenCalledTimes(1);
		expect(first.persist?.codex?.versionSource).toBe("cache");
		const forced = await fetchCodexModelsResult(context({ stored: first.persist, force: true }), STATIC_MODELS);
		expect(forced.persist?.codex?.clientVersion).toBe("0.172.0");
		expect(fetch.mock.calls.filter(([url]) => String(url) === registryUrl)).toHaveLength(1);
		expect(fetch.mock.calls.find(([url]) => String(url) === registryUrl)?.[1]).not.toHaveProperty("headers");
	});

	it.each([undefined, -1, Number.NaN, Number.POSITIVE_INFINITY, now + 1])(
		"rejects corrupt/future cache timestamp %s",
		async (checkedAt) => {
			const stored = releaseStore();
			stored.codex!.release!.checkedAt = checkedAt as number;
			const fetch = vi
				.spyOn(globalThis, "fetch")
				.mockImplementation(async (url) =>
					Response.json(String(url) === registryUrl ? { name: "@openai/codex", version: "0.172.0" } : newCatalog),
				);
			const result = await fetchCodexModelsResult(context({ stored }), STATIC_MODELS);
			expect(result.persist?.codex?.clientVersion).toBe("0.172.0");
			expect(fetch).toHaveBeenCalledTimes(2);
		},
	);

	it.each([
		{ name: "impostor", version: "0.172.0" },
		{ name: "@openai/codex", version: "0.173.0-beta.1" },
		{ name: "@openai/codex", version: "999999999999999999.0.0" },
		{},
	])("rejects invalid registry metadata and exposes known-compatible fallback: %j", async (metadata) => {
		vi.spyOn(globalThis, "fetch").mockImplementation(async (url) =>
			Response.json(String(url) === registryUrl ? metadata : newCatalog),
		);
		const result = await fetchCodexModelsResult(context({ stored: undefined }), STATIC_MODELS);
		expect(result.persist?.codex).toMatchObject({
			clientVersion: "0.172.0",
			versionSource: "fallback",
			catalogStatus: "success",
		});
		expect(result.persist?.codex?.release).toBeUndefined();
		expect(result.error?.message).toContain("known-compatible 0.172.0");
	});

	it("reports registry failure while using a last validated stale release", async () => {
		vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
			if (String(url) === registryUrl) throw new Error("secret response body must not escape");
			return Response.json(RESPONSE);
		});
		const result = await fetchCodexModelsResult(
			context({ stored: releaseStore("0.171.0", now - 7 * 60 * 60 * 1000) }),
			STATIC_MODELS,
		);
		expect(result.persist?.codex?.versionSource).toBe("stale-cache");
		expect(result.error?.message).toContain("last validated 0.171.0");
		expect(JSON.stringify(result.persist)).not.toContain("secret");
	});

	it("keeps successful catalog timestamp on HTTP failure but persists resolved release", async () => {
		vi.spyOn(globalThis, "fetch").mockImplementation(async (url) =>
			String(url) === registryUrl
				? Response.json({ name: "@openai/codex", version: "0.172.0" })
				: new Response("private body", { status: 503 }),
		);
		const stored = releaseStore();
		const result = await fetchCodexModelsResult(context({ stored, force: true }), STATIC_MODELS);
		expect(result.persist?.checkedAt).toBe(stored.checkedAt);
		expect(result.persist?.codex).toMatchObject({ release: { version: "0.172.0" }, catalogStatus: "retained" });
		expect(result.models).toEqual([STATIC_MODEL, STORED_MODEL]);
		expect(result.error?.message).toContain("HTTP 503");
		expect(JSON.stringify(result)).not.toContain("private body");
	});

	it.each(["registry", "catalog"])("does not publish after cancellation during %s JSON parsing", async (phase) => {
		const controller = new AbortController();
		vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
			const registry = String(url) === registryUrl;
			return {
				ok: true,
				json: async () => {
					if (registry === (phase === "registry")) controller.abort();
					return registry ? { name: "@openai/codex", version: "0.172.0" } : newCatalog;
				},
			} as Response;
		});
		const result = await fetchCodexModelsResult(
			context({ stored: undefined, signal: controller.signal }),
			STATIC_MODELS,
		);
		expect(result.persist).toBeUndefined();
		expect(result.models).toEqual(STATIC_MODELS);
	});

	it("returns errors through Models.refresh and never stamps failed account fetch as fresh", async () => {
		const credentials = new InMemoryCredentialStore();
		await credentials.modify("openai-codex", async () => ({ ...OAUTH_CREDENTIAL, expires: now + 60_000 }));
		const store = new InMemoryModelsStore();
		await store.write("openai-codex", releaseStore());
		const models = createModels({ credentials, modelsStore: store });
		models.setProvider(openaiCodexProvider());
		vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("private", { status: 500 }));
		const result = await models.refresh();
		expect(result.errors.get("openai-codex")?.message).toContain("HTTP 500");
		expect((await store.read("openai-codex"))?.checkedAt).toBe(now - 1000);
		expect(models.getModel("openai-codex", STORED_MODEL.id)).toBeDefined();
	});
});

async function fetchCodexModels(ctx: RefreshModelsContext, models: readonly Model<"openai-codex-responses">[]) {
	return (
		await fetchCodexModelsResult(
			{ ...ctx, stored: { ...ctx.stored, models: ctx.stored?.models ?? [], codex: context().stored?.codex } },
			models,
		)
	).models;
}

function context(overrides: Partial<RefreshModelsContext> = {}): RefreshModelsContext {
	return {
		credential: OAUTH_CREDENTIAL,
		stored: {
			models: [],
			codex: {
				release: { version: "0.172.0", checkedAt: Date.now() },
				clientVersion: "0.172.0",
				versionSource: "registry",
				catalogStatus: "success",
			},
		},
		publish: async () => true,
		allowNetwork: true,
		force: undefined,
		signal: new AbortController().signal,
		...overrides,
	};
}
