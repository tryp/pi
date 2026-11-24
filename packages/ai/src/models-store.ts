import type { Api, Model } from "./types.ts";

/** Non-secret provenance for Codex's version-scoped account catalog. */
export interface CodexDiscoveryMetadata {
	/** Last validated official stable release; checkedAt is Unix epoch milliseconds, independent of catalog freshness. */
	release?: { version: string; checkedAt: number };
	clientVersion: string;
	versionSource: "registry" | "cache" | "stale-cache" | "fallback";
	catalogStatus: "success" | "retained";
	/** Sanitized diagnostic, never response bodies or credentials. */
	error?: string;
}

export interface ModelsStoreEntry {
	models: readonly Model<Api>[];
	/** Unix epoch milliseconds from the remote catalog's Last-Modified header. */
	lastModified?: number;
	/** Unix epoch milliseconds of the last successful remote catalog check. */
	checkedAt?: number;
	/**
	 * Opaque validator from the remote catalog's ETag header, stored verbatim
	 * (quotes included) and echoed back as If-None-Match.
	 */
	etag?: string;
	codex?: CodexDiscoveryMetadata;
}

export interface ModelsStoreOperationOptions {
	signal?: AbortSignal;
}

/** Persistent model catalogs keyed by provider ID. */
export interface ModelsStore {
	read(providerId: string, options?: ModelsStoreOperationOptions): Promise<ModelsStoreEntry | undefined>;
	write(providerId: string, entry: ModelsStoreEntry, options?: ModelsStoreOperationOptions): Promise<void>;
	delete(providerId: string, options?: ModelsStoreOperationOptions): Promise<void>;
}

export class InMemoryModelsStore implements ModelsStore {
	private readonly entries = new Map<string, ModelsStoreEntry>();

	async read(providerId: string, options?: ModelsStoreOperationOptions): Promise<ModelsStoreEntry | undefined> {
		options?.signal?.throwIfAborted();
		const entry = this.entries.get(providerId);
		return entry ? structuredClone(entry) : undefined;
	}

	async write(providerId: string, entry: ModelsStoreEntry, options?: ModelsStoreOperationOptions): Promise<void> {
		options?.signal?.throwIfAborted();
		this.entries.set(providerId, structuredClone(entry));
	}

	async delete(providerId: string, options?: ModelsStoreOperationOptions): Promise<void> {
		options?.signal?.throwIfAborted();
		this.entries.delete(providerId);
	}
}
