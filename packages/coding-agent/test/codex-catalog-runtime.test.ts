import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { listModels } from "../src/cli/list-models.ts";
import { AuthStorage } from "../src/core/auth-storage.ts";
import { ModelRegistry } from "../src/core/model-registry.ts";
import { ModelRuntime } from "../src/core/model-runtime.ts";
import { FileModelsStore } from "../src/core/models-store.ts";
import { allowNetwork } from "./test-network-env.ts";

const registryUrl = "https://registry.npmjs.org/@openai%2fcodex/latest";
const catalog = {
	models: [
		{ slug: "gpt-6.2-sol", context_window: 500_000 },
		{ slug: "gpt-6.2-astra", context_window: 272_000 },
	],
};
const dirs: string[] = [];

function storePath(): string {
	const dir = mkdtempSync(join(tmpdir(), "pi-codex-catalog-"));
	dirs.push(dir);
	return join(dir, "models-store.json");
}

async function runtime(path: string): Promise<ModelRuntime> {
	return ModelRuntime.create({
		credentials: AuthStorage.inMemory({
			"openai-codex": {
				type: "oauth",
				access: "test-access",
				refresh: "test-refresh",
				accountId: "test-account",
				expires: Date.now() + 60_000,
			},
		}),
		modelsPath: null,
		modelsStore: new FileModelsStore(path),
		allowModelNetwork: false,
	});
}

function mockCatalog() {
	return vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
		if (String(url) === registryUrl) return Response.json({ name: "@openai/codex", version: "0.172.0" });
		if (String(url) === "https://chatgpt.com/backend-api/codex/models?client_version=0.172.0")
			return Response.json(catalog);
		throw new Error("Unexpected discovery request");
	});
}

afterEach(() => {
	vi.restoreAllMocks();
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("Codex catalog runtime consumption", () => {
	it("CLI listing discovers a new release on a cold start and exposes account windows through registry", async () => {
		allowNetwork();
		const path = storePath();
		const fetch = mockCatalog();
		const modelRuntime = await runtime(path);
		expect(fetch).not.toHaveBeenCalled();
		const log = vi.spyOn(console, "log").mockImplementation(() => {});
		const warn = vi.spyOn(console, "error").mockImplementation(() => {});
		await listModels(modelRuntime, "6.2", new AbortController().signal);
		expect(log.mock.calls.flat().join("\n")).toMatch(/openai-codex\s+gpt-6\.2-sol\s+500K/);
		expect(warn).not.toHaveBeenCalled();
		const registry = new ModelRegistry(modelRuntime);
		expect(registry.find("openai-codex", "gpt-6.2-astra")).toMatchObject({
			contextWindow: 272_000,
			contextWindowSource: "backend",
		});
		expect(registry.find("openai-codex", "gpt-6.2-sol")).toMatchObject({
			contextWindow: 500_000,
			contextWindowSource: "backend",
		});
		expect(registry.getAvailable().map((model) => model.id)).toContain("gpt-6.2-sol");
		expect((await new FileModelsStore(path).read("openai-codex"))?.codex).toMatchObject({
			clientVersion: "0.172.0",
			catalogStatus: "success",
		});
	});

	it("offline cold and warm CLI listing never fetch, and warm restore preserves discovered models", async () => {
		const path = storePath();
		const fetch = mockCatalog();
		vi.spyOn(console, "log").mockImplementation(() => {});
		vi.spyOn(console, "error").mockImplementation(() => {});
		await listModels(await runtime(path));
		expect(fetch).not.toHaveBeenCalled();
		allowNetwork();
		await listModels(await runtime(path));
		expect(fetch.mock.calls.filter(([url]) => String(url).includes("codex"))).toHaveLength(2);
		fetch.mockClear();
		vi.stubEnv("PI_OFFLINE", "1");
		const offline = await runtime(path);
		await listModels(offline);
		expect(offline.getModel("openai-codex", "gpt-6.2-sol")?.contextWindow).toBe(500_000);
		expect(fetch).not.toHaveBeenCalled();
	});

	it("persists release metadata across a separate process and reuses it without registry I/O", async () => {
		allowNetwork();
		const path = storePath();
		const fetch = mockCatalog();
		await (await runtime(path)).refresh({ providers: ["openai-codex"] });
		const first = await new FileModelsStore(path).read("openai-codex");
		// Exercise actual JSON serialization and an independent process, not shared in-memory state.
		const script = join(dirs[dirs.length - 1], "read-store.mjs");
		const storeModule = fileURLToPath(new URL("../src/core/models-store.ts", import.meta.url));
		const discoveryModule = fileURLToPath(new URL("../../ai/src/providers/codex-discovery.ts", import.meta.url));
		writeFileSync(
			script,
			`
import { FileModelsStore } from ${JSON.stringify(storeModule)};
import { fetchCodexModels } from ${JSON.stringify(discoveryModule)};
const store = new FileModelsStore(process.argv[2]);
const stored = await store.read('openai-codex');
const requests = [];
globalThis.fetch = async (url) => {
  requests.push(String(url));
  if (String(url) !== 'https://chatgpt.com/backend-api/codex/models?client_version=0.172.0') throw new Error('Unexpected request');
  return Response.json(${JSON.stringify(catalog)});
};
const result = await fetchCodexModels({ stored, allowNetwork: true, signal: new AbortController().signal,
  credential: { type: 'oauth', access: 'child-access', accountId: 'child-account' } }, []);
if (result.error) throw result.error;
await store.write('openai-codex', result.persist);
console.log(JSON.stringify({ entry: result.persist, requests }));
`,
		);
		const { entry: reloaded, requests } = JSON.parse(
			execFileSync(process.execPath, [script, path], { encoding: "utf8" }),
		);
		expect(reloaded.models).toEqual(first?.models);
		expect(reloaded.codex.release).toEqual(first?.codex?.release);
		expect(reloaded.codex.versionSource).toBe("cache");
		expect(requests).toEqual(["https://chatgpt.com/backend-api/codex/models?client_version=0.172.0"]);
		fetch.mockClear();
		await (await runtime(path)).refresh({ providers: ["openai-codex"] });
		expect(fetch).toHaveBeenCalledTimes(1);
		expect(String(fetch.mock.calls[0][0])).toContain("client_version=0.172.0");
		expect(JSON.stringify(reloaded)).not.toMatch(/test-access|test-refresh|test-account/);
	});

	it("CLI warns on catalog failure and retains the successful timestamp and usable persisted models", async () => {
		allowNetwork();
		const path = storePath();
		const fetch = mockCatalog();
		const modelRuntime = await runtime(path);
		await modelRuntime.refresh({ providers: ["openai-codex"] });
		const before = await new FileModelsStore(path).read("openai-codex");
		fetch.mockResolvedValue(new Response("sensitive response", { status: 503 }));
		const log = vi.spyOn(console, "log").mockImplementation(() => {});
		const warn = vi.spyOn(console, "error").mockImplementation(() => {});
		await listModels(modelRuntime, "6.2");
		expect(warn.mock.calls.flat().join("\n")).toContain("HTTP 503 (client 0.172.0)");
		expect(warn.mock.calls.flat().join("\n")).not.toContain("sensitive");
		expect(log.mock.calls.flat().join("\n")).toContain("gpt-6.2-sol");
		expect((await new FileModelsStore(path).read("openai-codex"))?.checkedAt).toBe(before?.checkedAt);
	});

	it("CLI cancellation warns and still lists cached models without reusing the aborted signal", async () => {
		allowNetwork();
		const path = storePath();
		const fetch = mockCatalog();
		const modelRuntime = await runtime(path);
		await modelRuntime.refresh({ providers: ["openai-codex"] });
		const before = readFileSync(path, "utf8");
		const controller = new AbortController();
		fetch.mockImplementation(async () => {
			controller.abort();
			return Response.json(catalog);
		});
		const log = vi.spyOn(console, "log").mockImplementation(() => {});
		const warn = vi.spyOn(console, "error").mockImplementation(() => {});
		await listModels(modelRuntime, "6.2", controller.signal);
		expect(warn.mock.calls.flat().join("\n")).toContain("showing cached models");
		expect(log.mock.calls.flat().join("\n")).toContain("gpt-6.2-sol");
		expect(readFileSync(path, "utf8")).toBe(before);
	});

	it("a superseded registry request cannot publish metadata or replace a newer catalog", async () => {
		allowNetwork();
		const path = storePath();
		let finishOld: ((response: Response) => void) | undefined;
		let started: (() => void) | undefined;
		const pending = new Promise<void>((resolve) => {
			started = resolve;
		});
		const fetch = mockCatalog();
		fetch.mockImplementationOnce(
			async () =>
				new Promise<Response>((resolve) => {
					finishOld = resolve;
					started?.();
				}),
		);
		const modelRuntime = await runtime(path);
		const old = modelRuntime.refresh({ providers: ["openai-codex"] });
		await pending;
		await modelRuntime.refresh({ providers: ["openai-codex"], force: true });
		const stored = readFileSync(path, "utf8");
		finishOld?.(Response.json({ name: "@openai/codex", version: "0.163.0" }));
		await old;
		await new Promise((resolve) => setImmediate(resolve));
		expect(readFileSync(path, "utf8")).toBe(stored);
		expect(modelRuntime.getModel("openai-codex", "gpt-6.2-sol")).toBeDefined();
		expect(fetch).toHaveBeenCalledTimes(3);
	});
});
