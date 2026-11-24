import assert from "node:assert/strict";
import { test } from "node:test";
import { verifyCatalog } from "./verify-codex-catalog.mjs";

const account = [{ slug: "gpt-6.2-sol", context_window: 500_000 }, { slug: "gpt-6.2-astra", context_window: 272_000 }];
const stored = {
	codex: { clientVersion: "0.172.0", catalogStatus: "success" },
	models: account.map((model) => ({ id: model.slug, contextWindow: model.context_window, contextWindowSource: "backend" })),
};
const listing = "provider model context\nopenai-codex gpt-6.2-sol 500K\nopenai-codex gpt-6.2-astra 272K\n";

test("live gate rejects a frozen version even when the old catalog is nonempty", () => {
	assert.throws(() => verifyCatalog("0.172.0", account, { ...stored, codex: { clientVersion: "0.163.0", catalogStatus: "success" } }, listing), /current official stable/);
});

test("live gate requires account models in both persisted runtime and public CLI listing", () => {
	assert.throws(() => verifyCatalog("0.172.0", account, stored, "openai-codex old-model 128K"), /missing/);
	assert.throws(() => verifyCatalog("0.172.0", account, { ...stored, models: [] }, listing), /missing/);
});

test("live gate preserves provider authoritative context windows", () => {
	assert.throws(() => verifyCatalog("0.172.0", account, { ...stored, models: stored.models.map((model) => ({ ...model, contextWindow: 1_100_000 })) }, listing), /context windows/);
	assert.equal(verifyCatalog("0.172.0", account, stored, listing).verifiedModels, 2);
});
