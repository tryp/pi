/**
 * No-inference live freshness gate for the public CLI discovery path.
 * Usage: node scripts/verify-codex-catalog.mjs --pi /path/to/dist/cli.js [--auth /path/to/auth.json]
 * Uses an isolated Codex-only agent directory; never prints credentials or raw subprocess output.
 * No private timeout: SIGINT/SIGTERM cancel both fetches and the CLI child.
 */
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

class VerificationFailure extends Error {}

export function verifyCatalog(stable, accountModels, stored, listing) {
	if (stored?.codex?.clientVersion !== stable || stored?.codex?.catalogStatus !== "success" || stored?.codex?.error) {
		throw new VerificationFailure("Runtime did not discover a successful catalog using the current official stable release");
	}
	const byId = new Map((stored.models ?? []).map((model) => [model.id, model]));
	const listed = new Set(listing.split("\n").map((line) => line.trim().split(/\s+/)).filter(([provider]) => provider === "openai-codex").map(([, id]) => id));
	const missing = accountModels.filter((model) => !byId.has(model.slug) || !listed.has(model.slug));
	if (missing.length) throw new VerificationFailure(`Account catalog models missing from runtime/CLI: ${missing.length}`);
	const wrongWindows = accountModels.filter((model) => typeof model.context_window === "number" && model.context_window > 0 &&
		(byId.get(model.slug)?.contextWindow !== model.context_window || byId.get(model.slug)?.contextWindowSource !== "backend"));
	if (wrongWindows.length) throw new VerificationFailure(`Runtime disagrees with account context windows: ${wrongWindows.length}`);
	return { officialStable: stable, effectiveVersion: stored.codex.clientVersion, accountModels: accountModels.length, verifiedModels: accountModels.length };
}

async function main() {
	const args = process.argv.slice(2);
	function flag(name, fallback) {
		const index = args.indexOf(name);
		if (index < 0) return fallback;
		if (!args[index + 1] || args[index + 1].startsWith("--")) throw new Error(`Missing value for ${name}`);
		return resolve(args[index + 1]);
	}
	const pi = flag("--pi", resolve("packages/coding-agent/dist/cli.js"));
	const authPath = flag("--auth", join(homedir(), ".pi", "agent", "auth.json"));
	const credential = JSON.parse(readFileSync(authPath, "utf8"))["openai-codex"];
	if (credential?.type !== "oauth" || !credential.access || !credential.accountId || !(credential.expires > Date.now())) {
		throw new VerificationFailure("An unexpired Codex OAuth credential with account ID is required; refresh/login before verification");
	}
	const controller = new AbortController();
	const cancel = () => controller.abort();
	process.once("SIGINT", cancel);
	process.once("SIGTERM", cancel);
	const dir = mkdtempSync(join(tmpdir(), "pi-codex-verify-"));
	try {
		const release = await fetch("https://registry.npmjs.org/@openai%2fcodex/latest", { signal: controller.signal });
		if (!release.ok) throw new Error("Official stable release lookup failed");
		const metadata = await release.json();
		if (metadata.name !== "@openai/codex" || !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(metadata.version)) {
			throw new Error("Invalid official stable release metadata");
		}
		const response = await fetch(`https://chatgpt.com/backend-api/codex/models?client_version=${metadata.version}`, {
			headers: { Authorization: `Bearer ${credential.access}`, "chatgpt-account-id": credential.accountId, originator: "pi" },
			signal: controller.signal,
		});
		if (!response.ok) throw new Error(`Account catalog HTTP ${response.status}`);
		const catalog = await response.json();
		const accountModels = Array.isArray(catalog.models) ? catalog.models.filter((model) => typeof model.slug === "string" && model.slug.trim()) : [];
		if (!accountModels.length) throw new Error("Current stable account catalog is empty");
		writeFileSync(join(dir, "auth.json"), JSON.stringify({ "openai-codex": credential }), { mode: 0o600 });
		// No inherited provider credentials or home-directory profiles: only the same Codex account.
		const env = { PATH: process.env.PATH, HOME: dir, PI_CODING_AGENT_DIR: dir, NO_COLOR: "1" };
		for (const key of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE"]) {
			if (process.env[key]) env[key] = process.env[key];
		}
		const listing = await new Promise((resolveListing, reject) => {
			const child = spawn(process.execPath, [pi, "--no-extensions", "--no-session", "--list-models", "openai-codex"], {
				env, signal: controller.signal, stdio: ["ignore", "pipe", "ignore"],
			});
			let output = "";
			let failure;
			child.stdout.on("data", (chunk) => {
				if (failure) return;
				output += String(chunk);
				if (output.length > 4 * 1024 * 1024) {
					failure = new VerificationFailure("CLI listing exceeded verification output bound");
					child.kill("SIGTERM");
				}
			});
			child.once("error", () => { failure = new VerificationFailure("CLI verification could not run or was cancelled"); });
			// Wait for the child to close before deleting its isolated auth/cache directory.
			child.once("close", (code) => failure || code !== 0 ? reject(failure ?? new VerificationFailure("CLI listing failed")) : resolveListing(output));
		});
		const stored = JSON.parse(readFileSync(join(dir, "models-store.json"), "utf8"))["openai-codex"];
		console.log(JSON.stringify(verifyCatalog(metadata.version, accountModels, stored, listing)));
	} finally {
		process.removeListener("SIGINT", cancel);
		process.removeListener("SIGTERM", cancel);
		rmSync(dir, { recursive: true, force: true });
	}
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
	main().catch((error) => {
		// Only our bounded diagnostics are printable; transport/JSON errors can carry private data.
		console.error(error instanceof VerificationFailure ? error.message : "Codex catalog verification failed (release/account/transport failure)");
		process.exitCode = 1;
	});
}
