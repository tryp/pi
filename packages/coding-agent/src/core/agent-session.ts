/**
 * AgentSession - Core abstraction for agent lifecycle and session management.
 *
 * This class is shared between all run modes (interactive, print, rpc).
 * It encapsulates:
 * - Agent state access
 * - Event subscription with automatic session persistence
 * - Model and thinking level management
 * - Compaction (manual and auto)
 * - Bash execution
 * - Session switching and branching
 *
 * Modes use this class and add their own I/O layer on top.
 */

import { readFileSync } from "node:fs";
import { basename, dirname } from "node:path";
import type {
	Agent,
	AgentEvent,
	AgentMessage,
	AgentState,
	AgentTool,
	PrepareNextTurnContext,
	ThinkingLevel,
} from "@earendil-works/pi-agent-core";
import type { CacheTelemetryObserver, Context, Model } from "@earendil-works/pi-ai";
import { contentText } from "@earendil-works/pi-ai";
import type {
	AssistantMessage,
	AuthResult,
	ImageContent,
	ProviderHeaders,
	TextContent,
	Usage,
} from "@earendil-works/pi-ai/compat";
import {
	clampThinkingLevel,
	cleanupSessionResources,
	completeSimple,
	getSupportedThinkingLevels,
	isContextOverflow,
	isRecoverableLength,
	isRequestSizeFailure,
	isRetryableAssistantError,
	isUnrecordedAbortFailure,
	modelsAreEqual,
	type RetryCallbacks,
	resetApiProviders,
	streamSimple,
} from "@earendil-works/pi-ai/compat";
import { getThemeByName, theme } from "../modes/interactive/theme/theme.ts";
import { stripFrontmatter } from "../utils/frontmatter.ts";
import { sleep } from "../utils/sleep.ts";
import { normalizeToolResultImages } from "../utils/tool-result-images.ts";
import { formatNoApiKeyFoundMessage, formatNoModelSelectedMessage } from "./auth-guidance.ts";
import { type BashResult, executeBashWithOperations } from "./bash-executor.ts";
import {
	buildHeadProbeContext,
	type CacheProbeResult,
	cacheProbeCapabilityFailure,
	cacheProbeWorthwhile,
	runCacheProbe,
} from "./cache-probe.ts";
import { detectCacheMiss, recordCacheMissDiagnostic } from "./cache-stats.ts";
import type { CacheMissAttribution } from "./cache-telemetry.ts";
import { CacheTtlEstimator, observeCacheTtlFromMessage, resolveCacheTtlDecision } from "./cache-ttl.ts";
import {
	type CompactionPreparation,
	type CompactionResult,
	calculateContextTokens,
	clampKeepRecentTokens,
	collectEntriesForBranchSummary,
	compact,
	DEFAULT_COMPACTION_SETTINGS,
	estimateContextTokens,
	estimateProviderContextTokens,
	generateBranchSummary,
	prepareCompaction,
	resolveCompactionTrigger,
	shouldCompact,
} from "./compaction/index.ts";
import { DEFAULT_THINKING_LEVEL, THINKING_LEVEL_OPTIONS } from "./defaults.ts";
import { exportSessionToHtml, type ToolHtmlRenderer } from "./export-html/index.ts";
import { createToolHtmlRenderer } from "./export-html/tool-renderer.ts";
import {
	type CompactionEventReason,
	type ContextUsage,
	type ExtensionCommandContextActions,
	type ExtensionErrorListener,
	type ExtensionMode,
	ExtensionRunner,
	type ExtensionUIContext,
	type InputSource,
	type MessageEndEvent,
	type MessageStartEvent,
	type MessageUpdateEvent,
	type ReplacedSessionContext,
	type SessionBeforeCompactResult,
	type SessionBeforeTreeResult,
	type SessionCompactFailedEvent,
	type SessionStartEvent,
	type ShutdownHandler,
	type ToolDefinition,
	type ToolExecutionEndEvent,
	type ToolExecutionStartEvent,
	type ToolExecutionUpdateEvent,
	type ToolInfo,
	type TreePreparation,
	type TurnEndEvent,
	type TurnStartEvent,
	wrapRegisteredTools,
} from "./extensions/index.ts";
import { emitSessionShutdownEvent } from "./extensions/runner.ts";
import type { BashExecutionMessage, CustomMessage } from "./messages.ts";
import { getModelChangeContextMetadata } from "./model-change-metadata.ts";
import { ModelRegistry } from "./model-registry.ts";
import type { ModelRuntime } from "./model-runtime.ts";
import { expandPromptTemplate, type PromptTemplate } from "./prompt-templates.ts";
import type { ResourceExtensionPaths, ResourceLoader } from "./resource-loader.ts";
import { exportSessionToJsonl } from "./session-export.ts";
import type {
	BranchSummaryEntry,
	CompactionEntry,
	ModelChangeReason,
	SessionEntry,
	SessionManager,
} from "./session-manager.ts";
import { getLatestCompactionEntry, REASONING_REJECTED_ENTRY } from "./session-manager.ts";
import { DEFAULT_SETTLE_WATCHDOG_MS } from "./session-watchdog.ts";
import type { SettingsManager } from "./settings-manager.ts";
import type { SlashCommandInfo } from "./slash-commands.ts";
import { createSyntheticSourceInfo, type SourceInfo } from "./source-info.ts";
import { type BuildSystemPromptOptions, buildSystemPrompt } from "./system-prompt.ts";
import { type BashOperations, createLocalBashOperations } from "./tools/bash.ts";
import { createAllToolDefinitions } from "./tools/index.ts";
import { createToolDefinitionFromAgentTool } from "./tools/tool-definition-wrapper.ts";
import { addUsageToTotals, createUsageTotals } from "./usage-totals.ts";

const DEFAULT_COMPACTION_EXIT_WAIT_MS = 120_000;
const PREFLIGHT_PARK_THRESHOLD_MS = 300_000;
const PENDING_PROMPT_LEAK_RECHECK_MS = 5_000;

/**
 * Tokens that must have been added since the last pre-send compaction before the
 * cache-expiry preflight may compact again.
 *
 * The preflight exists to avoid re-sending a large stale context, so repeating it
 * for a small append pays a summary and a rewritten prefix while saving nothing.
 * Measured on 1,000 sessions: growth between rapid compaction pairs is 52,432
 * assistant input tokens per turn at p50, while a delivery or wake adds hundreds
 * to a few thousand tokens. 10,000 sits between the two: a delivered message
 * cannot re-arm the preflight, and a real turn of work still can.
 */
const CACHE_EXPIRY_PREFLIGHT_MIN_GROWTH_TOKENS = 10_000;
/**
 * A repeat cache-expiry compaction must also have at least this fraction of the
 * last compacted context as new growth. On a 1M-window session a ~150k retained
 * tail otherwise re-compacts after an idle gap for a 30k regrowth (~16-20%),
 * paying a summary and an uncached prefix rewrite to shrink context modestly.
 */
const CACHE_EXPIRY_PREFLIGHT_MIN_GROWTH_FRACTION = 0.25;

type PreSendCompactionMark = { length: number; lastMessage: AgentMessage | null; estimatedTokens: number };

/**
 * Whether the message list since the last pre-send compaction is the same
 * compacted prefix plus appended content, and if so how many tokens that content
 * added. Reference identity is enough: the array is append-only between
 * compactions, so if the last compacted message is still at its index, everything
 * before it is unchanged. When the prefix did change, the repeat is not ours to
 * suppress and the caller proceeds as before.
 *
 * Module-level rather than a method so the tests can exercise it against the
 * partial session surfaces they build.
 */
export function preSendCompactionRepeat(
	mark: PreSendCompactionMark | null,
	messages: AgentMessage[],
	estimatedTokens: number,
): { prefixUnchanged: boolean; growthTokens: number; minGrowthTokens: number } {
	if (mark === null) {
		return {
			prefixUnchanged: false,
			growthTokens: 0,
			minGrowthTokens: CACHE_EXPIRY_PREFLIGHT_MIN_GROWTH_TOKENS,
		};
	}
	const minGrowthTokens = Math.max(
		CACHE_EXPIRY_PREFLIGHT_MIN_GROWTH_TOKENS,
		Math.ceil(mark.estimatedTokens * CACHE_EXPIRY_PREFLIGHT_MIN_GROWTH_FRACTION),
	);
	const anchored = mark.length > 0 && messages.length >= mark.length && messages[mark.length - 1] === mark.lastMessage;
	if (!anchored) return { prefixUnchanged: false, growthTokens: 0, minGrowthTokens };
	return {
		prefixUnchanged: true,
		growthTokens: Math.max(0, estimatedTokens - mark.estimatedTokens),
		minGrowthTokens,
	};
}

// ============================================================================
// Skill Block Parsing
// ============================================================================

/** Parsed skill block from a user message */
export interface ParsedSkillBlock {
	name: string;
	location: string;
	content: string;
	userMessage: string | undefined;
}

/**
 * Parse a skill block from message text.
 * Returns null if the text doesn't contain a skill block.
 */
export function parseSkillBlock(text: string): ParsedSkillBlock | null {
	const match = text.match(/^<skill name="([^"]+)" location="([^"]+)">\n([\s\S]*?)\n<\/skill>(?:\n\n([\s\S]+))?$/);
	if (!match) return null;
	return {
		name: match[1],
		location: match[2],
		content: match[3],
		userMessage: match[4]?.trim() || undefined,
	};
}

/** Session-specific events that extend the core AgentEvent */
export type AgentSessionEvent =
	| Exclude<AgentEvent, { type: "agent_end" }>
	| {
			type: "agent_end";
			messages: AgentMessage[];
			willRetry: boolean;
	  }
	| { type: "agent_settled" }
	| {
			type: "queue_update";
			steering: readonly string[];
			followUp: readonly string[];
	  }
	| { type: "compaction_start"; reason: CompactionEventReason }
	| { type: "entry_appended"; entry: SessionEntry }
	| { type: "session_info_changed"; name: string | undefined }
	| { type: "thinking_level_changed"; level: ThinkingLevel }
	| {
			type: "compaction_end";
			reason: CompactionEventReason;
			result: CompactionResult | undefined;
			aborted: boolean;
			willRetry: boolean;
			errorMessage?: string;
	  }
	| { type: "auto_retry_start"; attempt: number; maxAttempts: number; delayMs: number; errorMessage: string }
	| { type: "auto_retry_end"; success: boolean; attempt: number; finalError?: string }
	| {
			type: "summarization_retry_scheduled";
			attempt: number;
			maxAttempts: number;
			delayMs: number;
			errorMessage: string;
	  }
	| { type: "summarization_retry_attempt_start"; source: "branchSummary" }
	| {
			type: "summarization_retry_attempt_start";
			source: "compaction";
			reason: CompactionEventReason;
	  }
	| { type: "summarization_retry_finished" }
	| { type: "auto_retry_end"; success: boolean; attempt: number; finalError?: string }
	| { type: "bash_execution_update"; id?: string; delta: string };

/** Listener function for agent session events */
export type AgentSessionEventListener = (event: AgentSessionEvent) => void;

// ============================================================================
// Types
// ============================================================================

function withoutDeletedHeaders(headers: ProviderHeaders | undefined): Record<string, string> | undefined {
	return headers
		? Object.fromEntries(Object.entries(headers).filter((entry): entry is [string, string] => entry[1] !== null))
		: undefined;
}

export interface AgentSessionConfig {
	agent: Agent;
	sessionManager: SessionManager;
	settingsManager: SettingsManager;
	cwd: string;
	/** Models to cycle through with Ctrl+P (from --models flag) */
	scopedModels?: Array<{ model: Model<any>; thinkingLevel?: ThinkingLevel }>;
	/** Resource loader for extensions, skills, prompts, themes, context files, and system prompt */
	resourceLoader: ResourceLoader;
	/** SDK custom tools registered outside extensions */
	customTools?: ToolDefinition[];
	/** Canonical model/auth runtime used by coding-agent internals. */
	modelRuntime: ModelRuntime;
	/** Initial active built-in tool names. Default: [read, bash, edit, write] */
	initialActiveToolNames?: string[];
	/** Optional allowlist of tool names. When provided, only these tool names are exposed. */
	allowedToolNames?: string[];
	/** Optional denylist of tool names. When provided, these tool names are not exposed. */
	excludedToolNames?: string[];
	/**
	 * Override base tools (useful for custom runtimes).
	 *
	 * These are synthesized into minimal ToolDefinitions internally so AgentSession can keep
	 * a definition-first registry even when callers provide plain AgentTool instances.
	 */
	baseToolsOverride?: Record<string, AgentTool>;
	/** Mutable ref used by Agent to access the current ExtensionRunner */
	extensionRunnerRef?: { current?: ExtensionRunner };
	/** Optional per-session cache telemetry observer. */
	cacheTelemetry?: CacheTelemetryObserver;
	/** Latest completed request's content-free cache comparison, if recorded. */
	getCacheMissAttribution?: () => CacheMissAttribution | undefined;
	/** Drain and close the SDK-owned telemetry writer on disposal. */
	disposeCacheTelemetry?: () => Promise<void>;
	/** Private tool-result annotations are buffered until the next logical request is joined. */
	onCacheOperationAnnotation?: (annotation: unknown, handlerIndex: number, durationMs: number) => void;
	/** Session start event metadata emitted when extensions bind to this runtime. */
	sessionStartEvent?: SessionStartEvent;
	/** Ceiling in ms for the agent_settled extension emission. When exceeded the emission is abandoned, a pi.session_diagnostic entry (kind "agent_settle_watchdog") is appended, and settle completes so queued wake messages still flush. Default 30000; 0 disables. */
	settleWatchdogMs?: number;
}

export interface ExtensionBindings {
	uiContext?: ExtensionUIContext;
	mode?: ExtensionMode;
	commandContextActions?: ExtensionCommandContextActions;
	abortHandler?: () => void;
	shutdownHandler?: ShutdownHandler;
	onError?: ExtensionErrorListener;
}

/** Options for AgentSession.prompt() */
export interface PromptOptions {
	/** Whether to dispatch extension commands and expand skill commands and prompt templates (default: true) */
	expandPromptTemplates?: boolean;
	/** Image attachments */
	images?: ImageContent[];
	/** When streaming, how to queue the message: "steer" (interrupt) or "followUp" (wait). Required if streaming. */
	streamingBehavior?: "steer" | "followUp";
	/** Source of input for extension input event handlers. Defaults to "interactive". */
	source?: InputSource;
	/** Internal hook used by RPC mode to observe prompt preflight acceptance or rejection. */
	preflightResult?: (success: boolean) => void;
}

/** Options for model/thinking mutations. */
export interface ModelMutationOptions {
	/** Persist the new value to global defaults. Defaults to session-only. */
	persist?: boolean;
	/** Why this model was selected. Callers that do not know should leave it unset. */
	reason?: ModelChangeReason;
}

/** Result from cycleModel() */
export interface ModelCycleResult {
	model: Model<any>;
	thinkingLevel: ThinkingLevel;
	/** Whether cycling through scoped models (--models flag) or all available */
	isScoped: boolean;
}

/** Session statistics for /session command */
export interface SessionStats {
	sessionFile: string | undefined;
	sessionId: string;
	userMessages: number;
	assistantMessages: number;
	toolCalls: number;
	toolResults: number;
	totalMessages: number;
	tokens: {
		input: number;
		output: number;
		cacheRead: number;
		cacheWrite: number;
		total: number;
	};
	cost: number;
	contextUsage?: ContextUsage;
}

interface ToolDefinitionEntry {
	definition: ToolDefinition;
	sourceInfo: SourceInfo;
}

/** Queue APIs added after the oldest agent-core peer used by coding-agent. */
interface AgentQueueCompatibility {
	steer(message: AgentMessage, queueKey?: string): void;
	followUp(message: AgentMessage, queueKey?: string): void;
	cancelQueuedMessage?: (queueKey: string) => boolean;
}

function getAgentQueueCompatibility(agent: Agent): AgentQueueCompatibility {
	return agent as unknown as AgentQueueCompatibility;
}

export const CONTEXT_GUARD_ERROR_MESSAGE =
	"Context guard: estimated context exceeds maxContextTokens — compacting before retry";

/**
 * Fraction of `maxContextTokens` at which the pre-send gate compacts before the
 * request is built. At or above this line a request is close enough to the hard
 * limit that a transport abort is as likely to be a size rejection as a dropped
 * connection, so the gate compacts instead of submitting, and transport-abort
 * retries are withheld.
 */
export const CONTEXT_BORDERLINE_FRACTION = DEFAULT_COMPACTION_SETTINGS.borderlineFraction!;

export class ContextGuardError extends Error {
	constructor(estimatedTokens?: number, maxContextTokens?: number) {
		const details =
			estimatedTokens !== undefined && maxContextTokens !== undefined
				? ` (estimated ${estimatedTokens} tokens, threshold ${maxContextTokens})`
				: "";
		super(`${CONTEXT_GUARD_ERROR_MESSAGE}${details}`);
		this.name = "ContextGuardError";
	}
}

/**
 * Whether a failed assistant message is the pre-send guard refusing a request.
 *
 * A thrown {@link ContextGuardError} does not reach the session as an error: the
 * agent run converts it into an assistant message with `stopReason: "error"` and
 * the guard text as `errorMessage`. Post-run handling therefore classifies the
 * refusal from the message, the same way provider-reported context overflow is
 * classified. The match is a prefix so the `(estimated N tokens, threshold M)`
 * diagnostic suffix does not have to be reconstructed here.
 */
export function isContextGuardRefusal(message: AssistantMessage): boolean {
	return typeof message.errorMessage === "string" && message.errorMessage.startsWith(CONTEXT_GUARD_ERROR_MESSAGE);
}

// ============================================================================
// AgentSession Class
// ============================================================================

export class AgentSession {
	readonly agent: Agent;
	readonly sessionManager: SessionManager;
	readonly settingsManager: SettingsManager;
	readonly cacheTelemetry?: CacheTelemetryObserver;
	readonly getCacheMissAttribution?: () => CacheMissAttribution | undefined;
	private readonly _disposeCacheTelemetry?: () => Promise<void>;
	private _disposePromise?: Promise<void>;
	private readonly _onCacheOperationAnnotation?: (
		annotation: unknown,
		handlerIndex: number,
		durationMs: number,
	) => void;

	private _scopedModels: Array<{ model: Model<any>; thinkingLevel?: ThinkingLevel }>;
	private _settleWatchdogMs: number;

	// Event subscription state
	private _unsubscribeAgent?: () => void;
	private _eventListeners: AgentSessionEventListener[] = [];
	private _isAgentRunActive = false;
	private _isAgentSettling = false;
	private _idleWaitPromise: Promise<void> | undefined;
	private _resolveIdleWait: (() => void) | undefined;
	private _queuedMessageWakePending = false;
	private _queuedMessageWakeScheduled = false;
	private _queuedMessageWakeActive = false;
	private _queuedMessageWakeTimer: ReturnType<typeof setTimeout> | undefined;
	private _queuedMessageWakeGeneration = 0;
	private _agentSettlingWakeGeneration: number | undefined;
	private _queuedMessageWakePromise: Promise<void> | undefined;
	private _autonomousWakeQueueKeys = new Set<string>();
	private _autonomousWakeQueueMessages = new Map<AgentMessage, string>();
	private _nextAutonomousWakeQueueKey = 0;
	private _userPromptPending = false;
	private _userPromptPendingSince: number | undefined;
	private _userPromptPendingGeneration = 0;
	private _pendingPromptLeakTimer: ReturnType<typeof setTimeout> | undefined;
	private _pendingPromptLeakRecorded = false;
	private _preflightParkDiagnosticRecorded = false;
	private _wakeDeliveryCounts: Partial<
		Record<"nextTurn" | "streaming" | "settling" | "preflight_gap" | "idle", number>
	> = {};
	private _recordedCacheMissMessages = new WeakSet<AssistantMessage>();
	private _disposed = false;

	/** Tracks pending steering messages for UI display. Removed when delivered. */
	private _steeringMessages: string[] = [];
	/** Tracks pending follow-up messages for UI display. Removed when delivered. */
	private _followUpMessages: string[] = [];
	/** Messages queued to be included with the next user prompt as context ("asides"). */
	private _pendingNextTurnMessages: Array<{ message: CustomMessage; queueKey?: string }> = [];
	/** Context-only custom messages queued during a run, flushed once the current turn's tool results are in. */
	private _pendingCustomMessages: CustomMessage[] = [];

	// Compaction state
	private _compactionAbortController: AbortController | undefined = undefined;
	private _manualCompactionPending = false;
	/**
	 * Extension-requested compactions that have been scheduled and have not
	 * finished yet, whether or not they have started. A single slot is not enough:
	 * a second `ctx.compact()` would overwrite the first, and a waiter would then
	 * return while the first request was still writing its summary.
	 */
	private readonly _extensionCompactions = new Set<Promise<CompactionResult>>();
	/** Tail of the extension-compaction chain, so two hooks cannot race into `compact()`. */
	private _extensionCompactionTail: Promise<void> = Promise.resolve();
	/**
	 * Extension compactions reserved but not finished. Incremented synchronously so
	 * a prompt submitted in the gap between the idle wait and `compact()` cannot be
	 * truncated by the abort `compact()` starts with.
	 */
	private _extensionCompactionReservations = 0;
	private _autoCompactionAbortController: AbortController | undefined = undefined;
	private _overflowRecoveryAttempted = false;
	private _overflowRecoveryOutcome: "none" | "attempting" | "compacted" | "no-op" | "cancelled" | "failed" = "none";
	private _cacheProbeAttempted = false;
	private readonly _cacheTtlEstimator = new CacheTtlEstimator();
	private readonly _cacheProbeUnsupportedProviders = new Set<string>();
	private _cacheExpiryPreflightOutcome:
		| "compacted"
		| "declined-no-extension-compactor"
		| "cancelled"
		| "failed"
		| undefined = undefined;
	/**
	 * Message count at the last pre-send compaction, so a request that already
	 * compacted does not compact again until new messages arrive.
	 */
	/**
	 * What the last pre-send compaction left behind, used to decide whether a repeat
	 * compaction would rewrite the context for nothing.
	 *
	 * Identity is the compacted *prefix*, not its length: a delivery, job wake or
	 * subagent result appends a message, and comparing lengths made every one of
	 * those count as "new work" even when it added a few hundred tokens. Measured on
	 * 1,000 sessions: 3,717 pairs of compactions within 10 completed turns, 53% of
	 * the second ones cache-expiry, and 605 of 771 threshold repeats fired with zero
	 * completed turns. Growth between pair members is 52,432 input tokens/turn at
	 * p50, so a floor below that keeps real work eligible while a delivery is not.
	 */
	private _lastPreSendCompactionMark: PreSendCompactionMark | null = null;
	private _reportedDefaultCompactionWindows = new Set<string>();
	private _reportedReserveDominatedCompactionTriggers = new Set<string>();
	private _reportedReserveClampedCompactionTriggers = new Set<string>();

	// Branch summarization state
	private _branchSummaryAbortController: AbortController | undefined = undefined;

	// Retry state
	private _retryAbortController: AbortController | undefined = undefined;
	private _retryAttempt = 0;
	private _pendingAbortReason: "user" | "stream_inactivity" | undefined;
	/**
	 * Assistant messages already reported as unattributable aborts, so a message
	 * that reaches the retry decision twice is counted once.
	 */
	private readonly _reportedUnrecordedAborts = new WeakSet<AssistantMessage>();

	// Bash execution state
	private readonly _bashAbortControllers = new Set<AbortController>();
	private _pendingBashMessages: BashExecutionMessage[] = [];

	// Extension system
	private _extensionRunner!: ExtensionRunner;
	private _turnIndex = 0;

	private _resourceLoader: ResourceLoader;
	private _customTools: ToolDefinition[];
	private _baseToolDefinitions: Map<string, ToolDefinition> = new Map();
	private _cwd: string;
	private _extensionRunnerRef?: { current?: ExtensionRunner };

	/**
	 * Track job IDs that have been reported as completed or killed in `jobs list` output.
	 * Used to filter stale entries so completed/killed jobs are only shown once.
	 */
	private _reportedCompletedOrKilledJobs: Set<string> = new Set();
	private _initialActiveToolNames?: string[];
	private _allowedToolNames?: Set<string>;
	private _excludedToolNames?: Set<string>;
	private _baseToolsOverride?: Record<string, AgentTool>;
	private _sessionStartEvent: SessionStartEvent;
	private _extensionUIContext?: ExtensionUIContext;
	private _extensionMode: ExtensionMode = "print";
	private _extensionCommandContextActions?: ExtensionCommandContextActions;
	private _extensionAbortHandler?: () => void;
	private _extensionShutdownHandler?: ShutdownHandler;
	private _extensionErrorListener?: ExtensionErrorListener;
	private _extensionErrorUnsubscriber?: () => void;

	private _modelRuntime: ModelRuntime;

	// Tool registry for extension getTools/setTools
	private _toolRegistry: Map<string, AgentTool> = new Map();
	private _toolDefinitions: Map<string, ToolDefinitionEntry> = new Map();
	private _toolPromptSnippets: Map<string, string> = new Map();
	private _toolPromptGuidelines: Map<string, string[]> = new Map();

	// Base system prompt (without extension appends) - used to apply fresh appends each turn
	private _baseSystemPrompt = "";
	private _baseSystemPromptOptions!: BuildSystemPromptOptions;
	private _systemPromptOverride?: string;

	constructor(config: AgentSessionConfig) {
		this.agent = config.agent;
		this.sessionManager = config.sessionManager;
		this.settingsManager = config.settingsManager;
		this.cacheTelemetry = config.cacheTelemetry;
		this.getCacheMissAttribution = config.getCacheMissAttribution;
		this._disposeCacheTelemetry = config.disposeCacheTelemetry;
		this._onCacheOperationAnnotation = config.onCacheOperationAnnotation;
		this._scopedModels = config.scopedModels ?? [];
		this._settleWatchdogMs = config.settleWatchdogMs ?? DEFAULT_SETTLE_WATCHDOG_MS;
		this._resourceLoader = config.resourceLoader;
		this._customTools = config.customTools ?? [];
		this._cwd = config.cwd;
		this._modelRuntime = config.modelRuntime;
		this._extensionRunnerRef = config.extensionRunnerRef;
		this._initialActiveToolNames = config.initialActiveToolNames;
		this._allowedToolNames = config.allowedToolNames ? new Set(config.allowedToolNames) : undefined;
		this._excludedToolNames = config.excludedToolNames ? new Set(config.excludedToolNames) : undefined;
		this._baseToolsOverride = config.baseToolsOverride;
		this._sessionStartEvent = config.sessionStartEvent ?? { type: "session_start", reason: "startup" };

		// Always subscribe to agent events for internal handling
		// (session persistence, extensions, auto-compaction, retry logic)
		this._unsubscribeAgent = this.agent.subscribe(this._handleAgentEvent);
		this._installAgentToolHooks();
		this._installAgentNextTurnRefresh();

		this._buildRuntime({
			activeToolNames: this._initialActiveToolNames,
			includeAllExtensionTools: true,
		});
	}

	get modelRuntime(): ModelRuntime {
		return this._modelRuntime;
	}

	private async _getRequiredRequestAuth(model: Model<any>): Promise<{
		model: Model<any>;
		apiKey?: string;
		headers?: Record<string, string>;
		env?: Record<string, string>;
	}> {
		let result: AuthResult | undefined;
		try {
			result = await this._modelRuntime.getAuth(model);
		} catch (error) {
			const cause = error instanceof Error ? error.cause : undefined;
			if (cause instanceof Error && cause.message === "authHeader requires a resolved API key") {
				throw new Error(formatNoApiKeyFoundMessage(model.provider));
			}
			throw error;
		}
		if (result && (result.auth.apiKey || result.auth.headers)) {
			const requestModel = result.auth.baseUrl ? { ...model, baseUrl: result.auth.baseUrl } : model;
			return {
				model: requestModel,
				apiKey: result.auth.apiKey,
				headers: withoutDeletedHeaders(result.auth.headers),
				env: result.env,
			};
		}

		const isOAuth = this._modelRuntime.isUsingOAuth(model.provider);
		if (isOAuth) {
			throw new Error(
				`Authentication failed for "${model.provider}". ` +
					`Credentials may have expired or network is unavailable. ` +
					`Run '/login ${model.provider}' to re-authenticate.`,
			);
		}
		throw new Error(formatNoApiKeyFoundMessage(model.provider));
	}

	private async _getSummarizationRequestAuth(model: Model<any>): Promise<{
		model: Model<any>;
		apiKey?: string;
		headers?: Record<string, string>;
		env?: Record<string, string>;
	}> {
		if ((this.agent.streamFunction as unknown) === streamSimple) {
			return this._getRequiredRequestAuth(model);
		}

		try {
			const result = await this._modelRuntime.getAuth(model);
			if (!result) return { model };
			const requestModel = result.auth.baseUrl ? { ...model, baseUrl: result.auth.baseUrl } : model;
			return {
				model: requestModel,
				apiKey: result.auth.apiKey,
				headers: withoutDeletedHeaders(result.auth.headers),
				env: result.env,
			};
		} catch {
			return { model };
		}
	}

	/**
	 * Install tool hooks once on the Agent instance.
	 *
	 * The callbacks read `this._extensionRunner` at execution time, so extension reload swaps in the
	 * new runner without reinstalling hooks. Extension-specific tool wrappers are still used to adapt
	 * registered tool execution to the extension context. Tool call and tool result interception now
	 * happens here instead of in wrappers.
	 */
	private _installAgentToolHooks(): void {
		this.agent.beforeToolCall = async ({ toolCall, args }) => {
			const runner = this._extensionRunner;
			if (!runner.hasHandlers("tool_call")) {
				return undefined;
			}

			try {
				return await runner.emitToolCall({
					type: "tool_call",
					toolName: toolCall.name,
					toolCallId: toolCall.id,
					input: args as Record<string, unknown>,
				});
			} catch (err) {
				if (err instanceof Error) {
					throw err;
				}
				throw new Error(`Extension failed, blocking execution: ${String(err)}`);
			}
		};

		this.agent.afterToolCall = async ({ toolCall, args, result, isError }) => {
			const runner = this._extensionRunner;
			const hookResult = runner.hasHandlers("tool_result")
				? await runner.emitToolResult(
						{
							type: "tool_result",
							toolName: toolCall.name,
							toolCallId: toolCall.id,
							input: args as Record<string, unknown>,
							content: result.content,
							details: result.details,
							isError,
							usage: result.usage,
						},
						this._onCacheOperationAnnotation,
					)
				: undefined;

			const content = hookResult?.content ?? result.content ?? [];
			// Runs after the extension hook so images injected or replaced by extensions are normalized too.
			const normalizedContent = await normalizeToolResultImages(content, {
				autoResizeImages: this.settingsManager.getImageAutoResize(),
			});

			if (!hookResult && normalizedContent === content) {
				return undefined;
			}

			return {
				content: normalizedContent,
				details: hookResult?.details,
				isError: hookResult?.isError ?? isError,
				usage: hookResult?.usage,
			};
		};
	}

	private _installAgentNextTurnRefresh(): void {
		const previousPrepareNextTurnWithContext =
			this.agent.prepareNextTurnWithContext ??
			(this.agent.prepareNextTurn
				? async (_turn: PrepareNextTurnContext, signal?: AbortSignal) => await this.agent.prepareNextTurn?.(signal)
				: undefined);
		this.agent.prepareNextTurnWithContext = async (turn, signal) => {
			const previousSnapshot = await previousPrepareNextTurnWithContext?.(turn, signal);
			const previousContext = previousSnapshot?.context ?? turn.context;

			return {
				...previousSnapshot,
				context: {
					...previousContext,
					systemPrompt: this.agent.state.systemPrompt,
					tools: this.agent.state.tools.slice(),
				},
				model: this.agent.state.model,
				thinkingLevel: this.agent.state.thinkingLevel,
			};
		};
	}

	// =========================================================================
	// Event Subscription
	// =========================================================================

	/** Emit an event to all listeners */
	private _emit(event: AgentSessionEvent): void {
		for (const l of this._eventListeners) {
			l(event);
		}
	}

	private _recordWakeDelivery(site: "nextTurn" | "streaming" | "settling" | "preflight_gap" | "idle"): void {
		this._wakeDeliveryCounts[site] = (this._wakeDeliveryCounts[site] ?? 0) + 1;
	}

	private _clearUserPromptPending(): void {
		this._userPromptPending = false;
		this._userPromptPendingSince = undefined;
		this._userPromptPendingGeneration++;
		if (this._pendingPromptLeakTimer !== undefined) {
			clearTimeout(this._pendingPromptLeakTimer);
			this._pendingPromptLeakTimer = undefined;
		}
		this._pendingPromptLeakRecorded = false;
		this._preflightParkDiagnosticRecorded = false;
	}

	private _schedulePendingPromptLeakCheck(): void {
		if (!this._userPromptPending || this._pendingPromptLeakTimer !== undefined || this._pendingPromptLeakRecorded)
			return;
		const generation = this._userPromptPendingGeneration;
		this._pendingPromptLeakTimer = setTimeout(() => {
			this._pendingPromptLeakTimer = undefined;
			if (
				!this._userPromptPending ||
				generation !== this._userPromptPendingGeneration ||
				this._pendingPromptLeakRecorded
			) {
				return;
			}
			this._pendingPromptLeakRecorded = true;
			this._appendDiagnostic({
				kind: "pending_prompt_leak",
				site: "agent_settled",
				pendingMs: Math.max(0, Date.now() - (this._userPromptPendingSince ?? Date.now())),
				deferredMs: PENDING_PROMPT_LEAK_RECHECK_MS,
			});
		}, PENDING_PROMPT_LEAK_RECHECK_MS);
		this._pendingPromptLeakTimer.unref?.();
	}

	private _appendDiagnostic(data: Record<string, unknown>): void {
		try {
			this.sessionManager.appendCustomEntry("pi.session_diagnostic", { timestamp: Date.now(), ...data });
		} catch {
			// Diagnostics must never interrupt the agent lifecycle.
		}
	}

	private _emitAutoRetryEnd(event: Extract<AgentSessionEvent, { type: "auto_retry_end" }>): void {
		this._appendDiagnostic({ kind: "auto_retry_end", ...event });
		this._emit(event);
	}

	private _emitQueueUpdate(): void {
		this._emit({
			type: "queue_update",
			steering: [...this._steeringMessages],
			followUp: [...this._followUpMessages],
		});
	}

	private async _emitSessionCompactFailed(event: Omit<SessionCompactFailedEvent, "type">): Promise<void> {
		if (this._extensionRunner.hasHandlers("session_compact_failed")) {
			await this._extensionRunner.emit({ type: "session_compact_failed", ...event });
		}
	}

	private _getIdleWaitPromise(): Promise<void> {
		if (!this._idleWaitPromise) {
			this._idleWaitPromise = new Promise((resolve) => {
				this._resolveIdleWait = resolve;
			});
		}
		return this._idleWaitPromise;
	}

	private _resolveIdleWaitIfIdle(): void {
		if (
			this._isAgentRunActive ||
			this._isAgentSettling ||
			this._queuedMessageWakePending ||
			this.agent.hasQueuedMessages() ||
			!this._resolveIdleWait
		) {
			return;
		}
		const resolve = this._resolveIdleWait;
		this._idleWaitPromise = undefined;
		this._resolveIdleWait = undefined;
		resolve();
	}

	/** Cancel a deferred autonomous wake and the messages that caused it. */
	private _cancelQueuedMessageWake(options?: { preserveActiveWake?: boolean }): void {
		const hadDeferredWake =
			this._queuedMessageWakePending ||
			this._queuedMessageWakeScheduled ||
			this._queuedMessageWakeActive ||
			this._queuedMessageWakeTimer !== undefined;
		const preserveActiveWake = options?.preserveActiveWake === true && this._queuedMessageWakeActive;
		if (!preserveActiveWake) {
			this._queuedMessageWakeGeneration++;
		}
		if (this._queuedMessageWakeTimer !== undefined) {
			clearTimeout(this._queuedMessageWakeTimer);
			this._queuedMessageWakeTimer = undefined;
		}
		this._queuedMessageWakeScheduled = false;
		this._queuedMessageWakePending = false;
		if (!preserveActiveWake) {
			this._queuedMessageWakeActive = false;
		}
		if (hadDeferredWake) {
			const queueAgent = getAgentQueueCompatibility(this.agent);
			if (queueAgent.cancelQueuedMessage) {
				for (const queueKey of this._autonomousWakeQueueKeys) {
					queueAgent.cancelQueuedMessage(queueKey);
				}
			} else {
				// Older agent-core versions cannot cancel by queue key. Clear the
				// shared queues to remove autonomous messages, then restore the
				// user-visible steering/follow-up messages we still track here.
				const steering = [...this._steeringMessages];
				const followUp = [...this._followUpMessages];
				this.agent.clearAllQueues();
				for (const text of steering) {
					queueAgent.steer({ role: "user", content: [{ type: "text", text }], timestamp: Date.now() });
				}
				for (const text of followUp) {
					queueAgent.followUp({ role: "user", content: [{ type: "text", text }], timestamp: Date.now() });
				}
			}
			this._autonomousWakeQueueKeys.clear();
			this._autonomousWakeQueueMessages.clear();
		}
		this._resolveIdleWaitIfIdle();
	}

	/**
	 * Wake an idle session when a trigger-turn message arrived after the agent
	 * loop performed its final queue drain. Defer the wake so it cannot re-enter
	 * the agent from an agent_settled handler.
	 */
	private _scheduleQueuedMessageWake(): void {
		if (
			this._disposed ||
			this._isAgentRunActive ||
			!this._queuedMessageWakePending ||
			this._queuedMessageWakeScheduled ||
			this._isAgentSettling ||
			this._userPromptPending
		) {
			return;
		}

		this._queuedMessageWakeScheduled = true;
		const generation = this._queuedMessageWakeGeneration;
		this._queuedMessageWakeTimer = setTimeout(() => {
			this._queuedMessageWakeTimer = undefined;
			this._queuedMessageWakeScheduled = false;
			if (
				this._disposed ||
				generation !== this._queuedMessageWakeGeneration ||
				this._isAgentRunActive ||
				this._isAgentSettling
			)
				return;
			if (!this.agent.hasQueuedMessages()) {
				this._queuedMessageWakePending = false;
				this._resolveIdleWaitIfIdle();
				return;
			}

			this._queuedMessageWakePending = false;
			const wakePromise = this._runQueuedMessages(generation);
			this._queuedMessageWakePromise = wakePromise;
			void wakePromise.then(
				() => {
					if (this._queuedMessageWakePromise === wakePromise) this._queuedMessageWakePromise = undefined;
				},
				(error: unknown) => {
					this._extensionRunner.emitError({
						extensionPath: "<runtime>",
						event: "queued_message_wakeup",
						error: error instanceof Error ? error.message : String(error),
					});
					if (this._queuedMessageWakePromise === wakePromise) this._queuedMessageWakePromise = undefined;
				},
			);
		}, 0);
	}

	private async _runQueuedMessages(generation: number): Promise<void> {
		if (
			this._disposed ||
			this._isAgentRunActive ||
			generation !== this._queuedMessageWakeGeneration ||
			!this.agent.hasQueuedMessages()
		) {
			return;
		}

		this._queuedMessageWakeActive = true;
		this._isAgentRunActive = true;
		try {
			while (!this._disposed && generation === this._queuedMessageWakeGeneration && this.agent.hasQueuedMessages()) {
				await this.agent.continue();
				if (this._disposed || generation !== this._queuedMessageWakeGeneration) break;
				while (await this._handlePostAgentRun()) {
					if (this._disposed || generation !== this._queuedMessageWakeGeneration) break;
					await this.agent.continue();
					if (this._disposed || generation !== this._queuedMessageWakeGeneration) break;
				}
			}
		} finally {
			this._queuedMessageWakeActive = false;
			this._flushPendingBashMessages();
			this._flushPendingCustomMessages();
			await this._emitAgentSettled(generation);
		}
	}

	private async _emitAgentSettled(wakeGeneration?: number): Promise<void> {
		const settlementGeneration = wakeGeneration ?? this._queuedMessageWakeGeneration;
		const runner = this._extensionRunner;
		this._isAgentSettling = true;
		this._agentSettlingWakeGeneration = settlementGeneration;
		this._isAgentRunActive = false;
		try {
			if (this._settleWatchdogMs > 0) {
				// Only agent_settled is bounded: a hang here parks the session's idle/wake state
				// machine (isIdle stays true while settling), so every followUp wake path silently
				// parks with it. Other emissions that hang block only their calling operation.
				const budgetMs = this._settleWatchdogMs;
				const emission = runner.emit({ type: "agent_settled" });
				let timer: ReturnType<typeof setTimeout> | undefined;
				let timedOut: boolean;
				try {
					timedOut = await Promise.race([
						emission.then(() => false),
						new Promise<boolean>((resolve) => {
							timer = setTimeout(() => resolve(true), budgetMs);
						}),
					]);
				} finally {
					if (timer !== undefined) clearTimeout(timer);
				}
				if (timedOut) {
					// An abandoned handler may still run to completion later; its post-settle side effects belong to the handler.
					void emission.catch(() => undefined);
					// Attribute only a handler of THIS emission: the shared active-emit slot may have
					// been overwritten by a nested emit while this one was hung.
					const active = runner.getActiveEmit();
					const hungHandler = active && active.event === "agent_settled" ? active : undefined;
					this._appendDiagnostic({
						kind: "agent_settle_watchdog",
						event: "agent_settled",
						waitedMs: budgetMs,
						...(hungHandler ? { hungHandler } : {}),
					});
				} else if (runner === this._extensionRunner) {
					this._emit({ type: "agent_settled" });
				}
			} else {
				await runner.emit({ type: "agent_settled" });
				if (runner === this._extensionRunner) this._emit({ type: "agent_settled" });
			}
		} finally {
			this._schedulePendingPromptLeakCheck();
			this._isAgentSettling = false;
			this._agentSettlingWakeGeneration = undefined;
			this._resolveIdleWaitIfIdle();
			// An abort during an async settlement handler invalidates the settlement's
			// generation. Reschedule any ordinary queues after the handler returns even
			// when that generation no longer matches; autonomous messages were removed
			// by _cancelQueuedMessageWake before this point.
			this._scheduleQueuedMessageWake();
		}
	}

	// Track last assistant message for auto-compaction check
	private _lastAssistantMessage: AssistantMessage | undefined = undefined;

	/** Internal handler for agent events - shared by subscribe and reconnect */
	private _handleAgentEvent = async (event: AgentEvent): Promise<void> => {
		if (event.type === "agent_end" && Object.keys(this._wakeDeliveryCounts).length > 0) {
			// Flush once per agent turn so queued wake deliveries are not lost from diagnostics.
			this._appendDiagnostic({ kind: "wake_delivery", counts: { ...this._wakeDeliveryCounts } });
			this._wakeDeliveryCounts = {};
		}
		if (event.type === "message_start" && event.message.role === "custom") {
			this._queuedMessageWakePending = false;
			const queueKey = this._autonomousWakeQueueMessages.get(event.message);
			if (queueKey !== undefined) {
				this._autonomousWakeQueueMessages.delete(event.message);
				this._autonomousWakeQueueKeys.delete(queueKey);
			}
		}

		// When a user message starts, check if it's from either queue and remove it BEFORE emitting
		// This ensures the UI sees the updated queue state
		if (event.type === "message_start" && event.message.role === "user") {
			this._overflowRecoveryAttempted = false;
			this._overflowRecoveryOutcome = "none";
			// Deliberately no mark reset here. A delivery or wake arrives as a user
			// message, so clearing the mark on every message_start was the second way a
			// trivial append re-armed the compaction that rewrites the prefix.
			const messageText = contentText(event.message.content, "");
			if (messageText) {
				// Check steering queue first
				const steeringIndex = this._steeringMessages.indexOf(messageText);
				if (steeringIndex !== -1) {
					this._steeringMessages.splice(steeringIndex, 1);
					this._emitQueueUpdate();
				} else {
					// Check follow-up queue
					const followUpIndex = this._followUpMessages.indexOf(messageText);
					if (followUpIndex !== -1) {
						this._followUpMessages.splice(followUpIndex, 1);
						this._emitQueueUpdate();
					}
				}
			}
		}

		if (event.type === "stream_inactivity") {
			const model = this.agent.state.model;
			this._appendDiagnostic({
				kind: "stream_inactivity",
				timeoutMs: event.timeoutMs,
				elapsedMs: event.elapsedMs,
				phase: event.phase,
				provider: model.provider,
				model: model.id,
			});
		}

		// Emit to extensions first
		await this._emitExtensionEvent(event);

		// Notify all listeners
		this._emit(event.type === "agent_end" ? { ...event, willRetry: this._willRetryAfterAgentEnd(event) } : event);
		if (event.type === "stream_inactivity" && this.settingsManager.getOnStreamInactivity() === "abort") {
			this._pendingAbortReason = "stream_inactivity";
			this.agent.abort();
		}

		// Handle session persistence
		if (event.type === "message_end") {
			// Check if this is a custom message from extensions
			if (event.message.role === "custom") {
				// Persist as CustomMessageEntry
				this.sessionManager.appendCustomMessageEntry(
					event.message.customType,
					event.message.content,
					event.message.display,
					event.message.details,
				);
			} else if (
				event.message.role === "user" ||
				event.message.role === "assistant" ||
				event.message.role === "toolResult"
			) {
				// Filter stale completed/killed jobs from `jobs list` output
				if (event.message.role === "toolResult") {
					this._filterStaleJobListEntries(event.message);
				}
				// Detect before persistence so this message is not compared with itself.
				const cacheMissEntries =
					event.message.role === "assistant" &&
					(event.message as AssistantMessage).stopReason !== "aborted" &&
					!this._recordedCacheMissMessages.has(event.message as AssistantMessage)
						? this.sessionManager.getEntries()
						: undefined;
				const cacheMissAttribution = cacheMissEntries ? this.getCacheMissAttribution?.() : undefined;
				const assistantForCache = event.message as AssistantMessage;
				const assistantPromptTokens =
					(cacheMissEntries ? assistantForCache.usage.input : 0) +
					(cacheMissEntries ? assistantForCache.usage.cacheRead : 0) +
					(cacheMissEntries ? assistantForCache.usage.cacheWrite : 0);
				const cacheTtlDecision = cacheMissEntries
					? resolveCacheTtlDecision(
							this._cacheTtlEstimator,
							{ provider: assistantForCache.provider, model: assistantForCache.model },
							assistantPromptTokens > 0 ? assistantPromptTokens : undefined,
						)
					: undefined;
				const cacheMiss = cacheMissEntries
					? detectCacheMiss(
							cacheMissEntries,
							assistantForCache,
							this.modelRuntime,
							cacheMissAttribution,
							cacheTtlDecision?.ttlMs,
						)
					: undefined;
				if (cacheMissEntries) {
					observeCacheTtlFromMessage(
						this._cacheTtlEstimator,
						cacheMissEntries,
						assistantForCache,
						cacheMissAttribution,
					);
				}
				if (event.message.role === "assistant")
					this._recordedCacheMissMessages.add(event.message as AssistantMessage);
				// Regular LLM message - persist as SessionMessageEntry
				this.sessionManager.appendMessage(event.message);
				if (cacheMiss) {
					// detectCacheMiss already applies the noise floor; keep core persistence aligned with the UI notice.
					const lastEntry = this.sessionManager.getEntries().at(-1);
					cacheMiss.anchorEntryId = lastEntry?.id;
					recordCacheMissDiagnostic(this.sessionManager, cacheMiss, "core", "core");
				}
			}
			// Other message types (bashExecution, compactionSummary, branchSummary) are persisted elsewhere

			// Track assistant message for auto-compaction (checked on agent_end)
			if (event.message.role === "assistant") {
				this._lastAssistantMessage = event.message;

				const assistantMsg = event.message as AssistantMessage;
				if (assistantMsg.stopReason === "aborted") {
					this._appendDiagnostic({
						kind: "turn_aborted",
						reason: this._pendingAbortReason ?? "unknown",
						contentTypes: assistantMsg.content.map((content) => content.type),
						toolCallIds: assistantMsg.content
							.filter(
								(content): content is Extract<AssistantMessage["content"][number], { type: "toolCall" }> =>
									content.type === "toolCall",
							)
							.map((content) => content.id),
						provider: assistantMsg.provider,
						model: assistantMsg.model,
					});
					this._pendingAbortReason = undefined;
				}
				if (assistantMsg.stopReason !== "error" && assistantMsg.stopReason !== "length") {
					this._overflowRecoveryAttempted = false;
					this._overflowRecoveryOutcome = "none";
				}

				// Reset retry counter immediately on successful assistant response
				// This prevents accumulation across multiple LLM calls within a turn
				if (assistantMsg.stopReason !== "error" && this._retryAttempt > 0) {
					this._emitAutoRetryEnd({
						type: "auto_retry_end",
						success: true,
						attempt: this._retryAttempt,
					});
					this._retryAttempt = 0;
				}
			}
		}

		// A turn ends after its assistant message and every tool result has been appended,
		// so this is the first point in the run where a context-only custom message can be
		// inserted without landing between a tool call and its result. Flushing after the
		// extension and listener dispatch above also picks up messages that turn_end
		// handlers queued.
		if (event.type === "turn_end") {
			this._cacheProbeAttempted = false;
			this._flushPendingCustomMessages();
		}
	};

	private _willRetryAfterAgentEnd(event: Extract<AgentEvent, { type: "agent_end" }>): boolean {
		const settings = this.settingsManager.getRetrySettings();
		if (!settings.enabled || this._retryAttempt >= settings.maxRetries) {
			return false;
		}

		for (let i = event.messages.length - 1; i >= 0; i--) {
			const message = event.messages[i];
			if (message.role === "assistant") {
				return this._isRetryableError(message as AssistantMessage);
			}
		}
		return false;
	}

	/** Find the last assistant message in agent state (including aborted ones) */
	private _findLastAssistantMessage(): AssistantMessage | undefined {
		const messages = this.agent.state.messages;
		for (let i = messages.length - 1; i >= 0; i--) {
			const msg = messages[i];
			if (msg.role === "assistant") {
				return msg as AssistantMessage;
			}
		}
		return undefined;
	}

	private _replaceMessageInPlace(target: AgentMessage, replacement: AgentMessage): void {
		// Agent-core stores the finalized message object in its state before emitting message_end.
		// SessionManager persistence happens later in _handleAgentEvent() with event.message.
		// Mutating this object in place keeps agent state, later turn/agent events, listeners,
		// and the eventual SessionManager.appendMessage(event.message) persistence in sync.
		if (target === replacement) {
			return;
		}

		const targetRecord = target as unknown as Record<string, unknown>;
		for (const key of Object.keys(targetRecord)) {
			delete targetRecord[key];
		}
		Object.assign(targetRecord, replacement);
	}

	/**
	 * Filter stale completed/killed job entries from `jobs list` tool output.
	 * Once a job has been reported as completed or killed, subsequent `jobs list`
	 * calls should hide it to reduce noise. A compact summary line is added instead.
	 */
	private _filterStaleJobListEntries(message: { toolName?: string; content: (TextContent | ImageContent)[] }): void {
		if (message.toolName !== "jobs") return;
		if (!Array.isArray(message.content)) return;

		// Build the full text from content blocks
		const textParts: string[] = [];
		for (const block of message.content) {
			if (block.type === "text") {
				textParts.push(block.text);
			}
		}
		if (textParts.length === 0) return;

		const lines = textParts.join("").split("\n");
		const filteredLines: string[] = [];
		let hiddenCount = 0;

		// Match job status lines: "  job-XXX-YYY: ... - ✅ completed" or "  - ❌/🛑/⏹ killed"
		const jobLineRe = /^\s*(job-\d+-\d+):.*[-]\s+(✅\s*completed|❌\s+killed|🛑\s+killed|⏹\s+killed)/;

		for (const line of lines) {
			const match = line.match(jobLineRe);
			if (match) {
				const jobId = match[1];
				if (this._reportedCompletedOrKilledJobs.has(jobId)) {
					// Already reported — suppress this line
					hiddenCount++;
					continue;
				}
				// First time seeing this completed/killed job — record it
				this._reportedCompletedOrKilledJobs.add(jobId);
			}
			filteredLines.push(line);
		}

		if (hiddenCount === 0) return;

		// Add a compact summary line if we hid something
		// Insert it after the header, before the first job entry
		// For now just add at the beginning of output
		const summary = `  (${hiddenCount} previously reported completed/killed job${hiddenCount > 1 ? "s" : ""} hidden)\n`;

		// Rebuild the content
		const newText = summary + filteredLines.join("\n");
		for (const block of message.content) {
			if (block.type === "text") {
				block.text = newText;
				break;
			}
		}
	}

	/** Emit extension events based on agent events */
	private async _emitExtensionEvent(event: AgentEvent): Promise<void> {
		if (event.type === "agent_start") {
			this._turnIndex = 0;
			await this._extensionRunner.emit({ type: "agent_start" });
		} else if (event.type === "agent_end") {
			await this._extensionRunner.emit({ type: "agent_end", messages: event.messages });
		} else if (event.type === "turn_start") {
			const extensionEvent: TurnStartEvent = {
				type: "turn_start",
				turnIndex: this._turnIndex,
				timestamp: Date.now(),
			};
			await this._extensionRunner.emit(extensionEvent);
		} else if (event.type === "turn_end") {
			const extensionEvent: TurnEndEvent = {
				type: "turn_end",
				turnIndex: this._turnIndex,
				message: event.message,
				toolResults: event.toolResults,
			};
			await this._extensionRunner.emit(extensionEvent);
			this._turnIndex++;
		} else if (event.type === "message_start") {
			const extensionEvent: MessageStartEvent = {
				type: "message_start",
				message: event.message,
			};
			await this._extensionRunner.emit(extensionEvent);
		} else if (event.type === "message_update") {
			const extensionEvent: MessageUpdateEvent = {
				type: "message_update",
				message: event.message,
				assistantMessageEvent: event.assistantMessageEvent,
			};
			await this._extensionRunner.emit(extensionEvent);
		} else if (event.type === "message_end") {
			const extensionEvent: MessageEndEvent = {
				type: "message_end",
				message: event.message,
			};
			const replacement = await this._extensionRunner.emitMessageEnd(extensionEvent);
			if (replacement) {
				// Untyped extension handlers can return messages with null/missing content;
				// normalize so it never enters agent state or session history.
				const normalized =
					(replacement.role === "user" ||
						replacement.role === "assistant" ||
						replacement.role === "toolResult" ||
						replacement.role === "custom") &&
					replacement.content == null
						? ({ ...replacement, content: [] } as AgentMessage)
						: replacement;
				this._replaceMessageInPlace(event.message, normalized);
			}
		} else if (event.type === "tool_execution_start") {
			const extensionEvent: ToolExecutionStartEvent = {
				type: "tool_execution_start",
				toolCallId: event.toolCallId,
				toolName: event.toolName,
				args: event.args,
			};
			await this._extensionRunner.emit(extensionEvent);
		} else if (event.type === "tool_execution_update") {
			const extensionEvent: ToolExecutionUpdateEvent = {
				type: "tool_execution_update",
				toolCallId: event.toolCallId,
				toolName: event.toolName,
				args: event.args,
				partialResult: event.partialResult,
			};
			await this._extensionRunner.emit(extensionEvent);
		} else if (event.type === "tool_execution_end") {
			const extensionEvent: ToolExecutionEndEvent = {
				type: "tool_execution_end",
				toolCallId: event.toolCallId,
				toolName: event.toolName,
				result: event.result,
				isError: event.isError,
			};
			await this._extensionRunner.emit(extensionEvent);
		}
	}

	/**
	 * Subscribe to agent events.
	 * Session persistence is handled internally (saves messages on message_end).
	 * Multiple listeners can be added. Returns unsubscribe function for this listener.
	 */
	subscribe(listener: AgentSessionEventListener): () => void {
		this._eventListeners.push(listener);

		// Return unsubscribe function for this specific listener
		return () => {
			const index = this._eventListeners.indexOf(listener);
			if (index !== -1) {
				this._eventListeners.splice(index, 1);
			}
		};
	}

	/** Disconnect from agent events during disposal. */
	private _disconnectFromAgent(): void {
		if (this._unsubscribeAgent) {
			this._unsubscribeAgent();
			this._unsubscribeAgent = undefined;
		}
	}

	/**
	 * Remove all listeners and disconnect from agent.
	 * Await this when completely done with the session to drain private telemetry.
	 * Listener removal remains synchronous; repeated calls share the completion barrier.
	 */
	dispose(): Promise<void> {
		if (this._disposePromise) return this._disposePromise;
		this._disposed = true;
		this._cancelQueuedMessageWake();
		// Disposal never resumes queued work. Clear both the agent queues and their
		// UI bookkeeping so waitForIdle cannot be held open by stale user messages.
		this.clearQueue();
		this._pendingNextTurnMessages = [];
		this._pendingCustomMessages = [];
		try {
			this.abortRetry();
			this.abortCompaction();
			this.abortBranchSummary();
			this.abortBash();
			this.agent.abort();
		} catch {
			// Dispose must succeed even if an abort hook throws.
		}

		this._extensionRunner.invalidate(
			"This extension ctx is stale after session replacement or reload. Do not use a captured pi or command ctx after ctx.newSession(), ctx.fork(), ctx.switchSession(), or ctx.reload(). For newSession, fork, and switchSession, move post-replacement work into withSession and use the ctx passed to withSession. For reload, do not use the old ctx after await ctx.reload().",
		);
		this._disconnectFromAgent();
		this._eventListeners = [];
		cleanupSessionResources(this.sessionId);
		this._disposePromise = this._disposeCacheTelemetry
			? this.agent
					.waitForIdle()
					.catch(() => undefined)
					.then(this._disposeCacheTelemetry)
					.catch(() => undefined)
			: Promise.resolve();
		return this._disposePromise;
	}

	// =========================================================================
	// Read-only State Access
	// =========================================================================

	/** Full agent state */
	get state(): AgentState {
		return this.agent.state;
	}

	/** Current model (may be undefined if not yet selected) */
	get model(): Model<any> | undefined {
		return this.agent.state.model;
	}

	/** Current thinking level */
	get thinkingLevel(): ThinkingLevel {
		return this.agent.state.thinkingLevel;
	}

	/** Whether the session is currently processing an agent run or post-run continuation. */
	get isStreaming(): boolean {
		return this._isAgentRunActive;
	}

	/** Whether the session has no active agent run, retry, auto-compaction, or queued continuation. */
	get isIdle(): boolean {
		return !this._isAgentRunActive;
	}

	/** Current effective system prompt (includes any per-turn extension modifications) */
	get systemPrompt(): string {
		return this.agent.state.systemPrompt;
	}

	/** Current retry attempt (0 if not retrying) */
	get retryAttempt(): number {
		return this._retryAttempt;
	}

	/**
	 * Get the names of currently active tools.
	 * Returns the names of tools currently set on the agent.
	 */
	getActiveToolNames(): string[] {
		return this.agent.state.tools.map((t) => t.name);
	}

	/**
	 * Get all configured tools with name, description, parameter schema, prompt guidelines, and source metadata.
	 */
	getAllTools(): ToolInfo[] {
		return Array.from(this._toolDefinitions.values()).map(({ definition, sourceInfo }) => ({
			name: definition.name,
			description: definition.description,
			parameters: definition.parameters,
			promptGuidelines: definition.promptGuidelines,
			sourceInfo,
		}));
	}

	getToolDefinition(name: string): ToolDefinition | undefined {
		return this._toolDefinitions.get(name)?.definition;
	}

	/**
	 * Set active tools by name.
	 * Only tools in the registry can be enabled. Unknown tool names are ignored.
	 * Also rebuilds the system prompt to reflect the new tool set.
	 * Changes take effect on the next agent turn.
	 */
	setActiveToolsByName(toolNames: string[]): void {
		const tools: AgentTool[] = [];
		const validToolNames: string[] = [];
		for (const name of toolNames) {
			const tool = this._toolRegistry.get(name);
			if (tool) {
				tools.push(tool);
				validToolNames.push(name);
			}
		}
		this.agent.state.tools = tools;

		// Rebuild base system prompt with new tool set
		this._baseSystemPrompt = this._rebuildSystemPrompt(validToolNames);
		this.agent.state.systemPrompt = this._systemPromptOverride ?? this._baseSystemPrompt;
	}

	/** Whether compaction or branch summarization is currently running */
	get isCompacting(): boolean {
		return (
			this._autoCompactionAbortController !== undefined ||
			this._compactionAbortController !== undefined ||
			this._branchSummaryAbortController !== undefined
		);
	}

	/**
	 * Record reasoning items the provider refused to verify.
	 *
	 * The set is persisted rather than dropped from the session so the item stays
	 * inspectable, while `buildSessionContext` stops resubmitting it.
	 */
	appendReasoningRejection(info: {
		reasoningItemIds: string[];
		code: string;
		provider: string;
		model: string;
		transport: string;
		at: number;
	}): void {
		if (!Array.isArray(info?.reasoningItemIds) || info.reasoningItemIds.length === 0) return;
		this.sessionManager.appendCustomEntry(REASONING_REJECTED_ENTRY, {
			reasoningItemIds: info.reasoningItemIds,
			code: info.code,
			provider: info.provider,
			model: info.model,
			transport: info.transport,
			at: info.at,
		});
	}

	private _modelChangeContextMetadata(model: Model<any>) {
		return getModelChangeContextMetadata(model, this.settingsManager.getCompactionSettings());
	}

	private _appendModelChange(model: Model<any>, previousModel?: Model<any>, reason?: ModelChangeReason): void {
		const nextMetadata = this._modelChangeContextMetadata(model);
		const change = previousModel
			? {
					fromProvider: previousModel.provider,
					fromModelId: previousModel.id,
					reason: reason ?? "unknown",
					...nextMetadata,
				}
			: nextMetadata;
		this.sessionManager.appendModelChange(model.provider, model.id, change);
		if (!previousModel) return;

		const previousMetadata = this._modelChangeContextMetadata(previousModel);
		if (previousMetadata.effectiveContextLimit > nextMetadata.effectiveContextLimit) {
			this._appendDiagnostic({
				kind: "model_switch",
				fromProvider: previousModel.provider,
				fromModel: previousModel.id,
				toProvider: model.provider,
				toModel: model.id,
				fromEffectiveContextLimit: previousMetadata.effectiveContextLimit,
				toEffectiveContextLimit: nextMetadata.effectiveContextLimit,
				fromCompactionTriggerThreshold: previousMetadata.compactionTriggerThreshold,
				toCompactionTriggerThreshold: nextMetadata.compactionTriggerThreshold,
				fromEffectiveContextLimitSource: previousMetadata.effectiveContextLimitSource,
				toEffectiveContextLimitSource: nextMetadata.effectiveContextLimitSource,
				fromPricingAvailability: previousMetadata.pricingAvailability,
				toPricingAvailability: nextMetadata.pricingAvailability,
			});
		}
	}

	private _resolveCompactionTrigger(settings: ReturnType<SettingsManager["getCompactionSettings"]>) {
		const model = this.model;
		const resolution = resolveCompactionTrigger(model, model?.contextWindow ?? 0, settings);
		if (resolution.usedDefaultWindow) {
			const key = `${model?.provider ?? "unknown"}/${model?.id ?? "unknown"}`;
			if (!this._reportedDefaultCompactionWindows.has(key)) {
				this._reportedDefaultCompactionWindows.add(key);
				this._appendDiagnostic({
					kind: "compaction_context_window_fallback",
					provider: model?.provider,
					model: model?.id,
					contextWindow: resolution.contextWindow,
				});
			}
		}
		if (resolution.reserveClampApplied) {
			const key = JSON.stringify([model?.provider ?? "unknown", model?.id ?? "unknown", resolution.budget]);
			if (!this._reportedReserveClampedCompactionTriggers.has(key)) {
				this._reportedReserveClampedCompactionTriggers.add(key);
				this._appendDiagnostic({
					kind: "compaction_trigger_reserve_clamped",
					cause: resolution.zeroTriggerCause,
					provider: model?.provider,
					model: model?.id,
					contextWindow: resolution.contextWindow,
					contextWindowSource: resolution.usedDefaultWindow
						? "default"
						: ((
								model as
									| (Model<any> & { contextWindowSource?: "backend" | "stored" | "static" | "default" })
									| undefined
							)?.contextWindowSource ?? "static"),
					budget: resolution.budget,
					reserveTokens: resolution.reserveTokens,
					effectiveReserveTokens: resolution.effectiveReserveTokens,
					triggerTokens: resolution.trigger,
				});
			}
		}
		// Record only structurally reserve-dominated budgets: once output reserve exceeds half
		// the context budget, it has grown too large for the fractional trigger to be meaningful.
		if (resolution.triggerBasis === "reserve" && resolution.reserveTokens > resolution.budget / 2) {
			const key = JSON.stringify([
				model?.provider ?? "unknown",
				model?.id ?? "unknown",
				resolution.budget,
				resolution.trigger,
			]);
			if (!this._reportedReserveDominatedCompactionTriggers.has(key)) {
				this._reportedReserveDominatedCompactionTriggers.add(key);
				this._appendDiagnostic({
					kind: "compaction_trigger_reserve_dominated",
					triggerBasis: resolution.triggerBasis,
					provider: model?.provider,
					model: model?.id,
					contextWindow: resolution.contextWindow,
					firstCostTierBoundary: resolution.firstCostTierBoundary,
					costTierBoundarySource: resolution.costTierBoundarySource,
					budget: resolution.budget,
					reserveTokens: resolution.reserveTokens,
					fractionCandidate: Math.floor(resolution.budget * resolution.triggerFraction),
					reserveCandidate: resolution.budget - resolution.reserveTokens,
					triggerTokens: resolution.trigger,
				});
			}
		}
		return resolution;
	}

	private _compactionEventLimits(
		settings: ReturnType<SettingsManager["getCompactionSettings"]>,
		resolution = this._resolveCompactionTrigger(settings),
	) {
		const windowSource = resolution.usedDefaultWindow
			? "default"
			: ((
					this.model as
						| (Model<any> & { contextWindowSource?: "backend" | "stored" | "static" | "default" })
						| undefined
				)?.contextWindowSource ?? "static");
		if (resolution.costTierBoundarySource === "pricing_unknown") {
			// The cost-tier clamp is the guard against stepping into a provider's higher price band.
			// A model whose provider publishes no pricing cannot be clamped, so record that fact where
			// analysis can query it instead of leaving the unclamped trigger to look like a flat price.
			this._appendDiagnostic({
				kind: "compaction_trigger_pricing_unknown",
				provider: this.model?.provider,
				model: this.model?.id,
				contextWindow: resolution.contextWindow,
				contextWindowSource: windowSource,
				message: `No published pricing for ${this.model ? `${this.model.provider}/${this.model.id}` : "this model"}; the cost-tier clamp cannot apply, so the trigger is window-derived (${resolution.trigger} of ${resolution.contextWindow}).`,
				effectiveContextWindow: resolution.contextWindow,
				effectiveBudget: resolution.budget,
				triggerTokens: resolution.trigger,
				triggerBasis: resolution.triggerBasis,
				triggerFraction: resolution.triggerFraction,
				costTierBoundarySource: resolution.costTierBoundarySource,
			});
		}
		if (resolution.capApplied) {
			const absolute = resolution.capSource === "absolute";
			const capName = absolute ? "maxContextTokens" : "maxContextFraction";
			this._appendDiagnostic({
				kind: absolute ? "compaction_trigger_capped_by_absolute" : "compaction_trigger_capped_by_fraction",
				provider: this.model?.provider,
				model: this.model?.id,
				contextWindow: resolution.contextWindow,
				contextWindowSource: windowSource,
				triggerBasis: resolution.triggerBasis,
				message: `Compaction trigger capped by ${capName}=${resolution.capValue}; derived trigger=${resolution.uncappedTrigger}, effective trigger=${resolution.trigger}.`,
				capValue: resolution.capValue,
				capSource: resolution.capSource,
				derivedTrigger: resolution.uncappedTrigger,
				triggerTokens: resolution.trigger,
			});
		}
		return {
			provider: this.model?.provider,
			model: this.model?.id,
			contextWindow: resolution.contextWindow,
			contextWindowSource: windowSource,
			effectiveContextWindow: resolution.contextWindow,
			effectiveBudget: resolution.budget,
			firstCostTierBoundary: resolution.firstCostTierBoundary,
			costTierBoundarySource: resolution.costTierBoundarySource,
			triggerTokens: resolution.trigger,
			triggerBasis: resolution.triggerBasis,
			triggerFraction: resolution.triggerFraction,
			reserveTokens: resolution.reserveTokens,
			effectiveReserveTokens: resolution.effectiveReserveTokens,
			reserveClampApplied: resolution.reserveClampApplied,
			capApplied: resolution.capApplied,
			capValue: resolution.capValue,
			capSource: resolution.capSource,
			windowSource,
		};
	}

	guardContextForRequest(
		contextOrMessages:
			| AgentMessage[]
			| { messages: AgentMessage[]; systemPrompt?: string; tools?: readonly unknown[] },
	): void {
		const settings = this.settingsManager.getCompactionSettings();
		if (!settings.enabled || this.isCompacting) return;
		const { hardLimit } = resolveCompactionTrigger(this.model, this.model?.contextWindow ?? 0, settings);
		// The array form remains accepted for direct session callers that do not
		// have the provider Context object; use session overhead in that case. The
		// SDK passes the full, possibly extension-transformed request context.
		const context = Array.isArray(contextOrMessages)
			? {
					messages: contextOrMessages,
					systemPrompt: this.agent?.state.systemPrompt,
					tools: this.agent?.state.tools,
				}
			: contextOrMessages;
		const estimatedTokens = estimateProviderContextTokens(
			context.messages,
			context.systemPrompt,
			context.tools,
		).tokens;
		if (estimatedTokens > hardLimit) {
			throw new ContextGuardError(estimatedTokens, hardLimit);
		}
	}

	/** Last successful request timestamp, using cache-miss attribution's criteria. */
	private _lastCacheMissReferenceTimestamp(): number | undefined {
		const branch = this.sessionManager.getBranch();
		for (let index = branch.length - 1; index >= 0; index--) {
			const entry = branch[index];
			// Cache-miss attribution resets its prior request at a branch summary.
			if (entry.type === "branch_summary") return undefined;
			if (entry.type !== "message" || entry.message.role !== "assistant") continue;
			const message = entry.message;
			if (message.stopReason === "error" || message.stopReason === "aborted") continue;
			const usage = message.usage;
			if (usage.input + usage.cacheRead + usage.cacheWrite <= 0) continue;
			return Number.isFinite(message.timestamp) ? message.timestamp : undefined;
		}
		return undefined;
	}

	/**
	 * Pre-send gate: compact before the request is built when the context is close
	 * to the hard limit, so the request is submitted from compacted state instead
	 * of being refused by {@link guardContextForRequest} or trimmed. When the opt-in
	 * cache-expiry preflight is enabled, it also compacts an eligible large context
	 * after the previous request's prompt-cache TTL has elapsed.
	 *
	 * Uses the guard's provider-context estimate: usage already includes request
	 * overhead; without usage, system prompt and tool schemas are estimated once.
	 * Extensions can still change the final request context after this gate.
	 *
	 * Best effort by construction: this calls the same `prepareCompaction` the
	 * manual path uses, and that returns `undefined` when the branch ends inside an
	 * in-progress turn, where the only valid cut point is the turn start and there
	 * is nothing left to summarize. Measured in a live session at 10,242 estimated
	 * tokens against an 8,000 limit: the gate declined, the guard refused, and the
	 * refusal's own compaction then succeeded, because the failed assistant message
	 * supplies the turn boundary preparation needs. The turn continued and completed.
	 * The gate is therefore an optimization that avoids refusal in the common case,
	 * not the mechanism that guarantees recovery - the guard's refusal path is.
	 *
	 * @returns The compacted message list when a compaction ran, so the caller can
	 * build the request from it; `undefined` when no compaction was needed or the
	 * compaction did not change the message list.
	 */
	async compactBeforeSubmit(): Promise<AgentMessage[] | undefined> {
		const settings = this.settingsManager.getCompactionSettings();
		const cacheExpiryPreflight = settings.cacheExpiryPreflight ?? false;
		const cacheExpiryPreflightMinTokens =
			settings.cacheExpiryPreflightMinTokens ?? DEFAULT_COMPACTION_SETTINGS.cacheExpiryPreflightMinTokens!;
		const cacheExpiryProbeMaxIdleMs =
			settings.cacheExpiryProbeMaxIdleMs ?? DEFAULT_COMPACTION_SETTINGS.cacheExpiryProbeMaxIdleMs!;
		const messages = this.agent.state.messages;
		const estimatedTokens = estimateProviderContextTokens(
			messages,
			this.agent.state.systemPrompt,
			this.agent.state.tools,
		).tokens;
		const cacheTtlDecision = resolveCacheTtlDecision(this._cacheTtlEstimator, this.model, estimatedTokens);
		const cacheTtlMs = cacheTtlDecision.ttlMs;
		const lastRequestTimestamp = this._lastCacheMissReferenceTimestamp();
		const idleMs = lastRequestTimestamp === undefined ? null : Math.max(0, Date.now() - lastRequestTimestamp);
		if (
			settings.cacheExpiryProbe &&
			cacheExpiryPreflight &&
			idleMs !== null &&
			idleMs >= cacheTtlMs &&
			idleMs <= cacheExpiryProbeMaxIdleMs &&
			estimatedTokens < cacheExpiryPreflightMinTokens &&
			settings.enabled &&
			!this.isCompacting &&
			this._extensionRunner.hasHandlers("session_before_compact")
		) {
			this._appendDiagnostic({ kind: "cache_probe_counter", counter: "probe_skipped_small", detail: null });
		}

		let skippedReason:
			| "setting-disabled"
			| "no-prior-request"
			| "cache-live"
			| "below-min-tokens"
			| "probe-warm"
			| "compaction-disabled"
			| "compacting"
			| "below-growth-floor"
			| "no-extension-compactor"
			| null = null;
		if (!cacheExpiryPreflight) skippedReason = "setting-disabled";
		else if (idleMs === null) skippedReason = "no-prior-request";
		else if (idleMs < cacheTtlMs) skippedReason = "cache-live";
		else if (estimatedTokens < cacheExpiryPreflightMinTokens) skippedReason = "below-min-tokens";
		else if (!settings.enabled) skippedReason = "compaction-disabled";
		else if (this.isCompacting) skippedReason = "compacting";
		else {
			const repeat = preSendCompactionRepeat(this._lastPreSendCompactionMark, messages, estimatedTokens);
			// One reason, not two: an exact-zero-growth case is unreachable because the
			// estimate includes the system prompt, so a strict zero is estimate jitter
			// rather than a distinguishable state.
			if (repeat.prefixUnchanged && repeat.growthTokens < repeat.minGrowthTokens) {
				skippedReason = "below-growth-floor";
			}
		}
		if (skippedReason === null && !this._extensionRunner.hasHandlers("session_before_compact")) {
			skippedReason = "no-extension-compactor";
		}

		let probeResult: string | null = null;
		if (skippedReason === null) {
			const countProbe = (counter: string, detail?: string) =>
				this._appendDiagnostic({ kind: "cache_probe_counter", counter, detail: detail ?? null });
			const model = this.model;
			if (!settings.cacheExpiryProbe) {
				countProbe("probe_skipped_disabled");
			} else if (this._cacheProbeAttempted) {
				countProbe("probe_skipped_backoff");
			} else if (!model) {
				countProbe("probe_unsupported_provider", "no selected model");
			} else if (idleMs === null || idleMs > cacheExpiryProbeMaxIdleMs) {
				countProbe("probe_skipped_outside_band");
			} else {
				const unsupportedReason = cacheProbeCapabilityFailure(model);
				const worthProbing = cacheProbeWorthwhile(model, estimatedTokens);
				if (unsupportedReason) {
					countProbe("probe_unsupported_provider", unsupportedReason);
					this._cacheProbeUnsupportedProviders.add(model.provider);
				} else if (this._cacheProbeUnsupportedProviders.has(model.provider)) {
					countProbe("probe_unsupported_provider", "provider previously returned no cache usage");
				} else if (!worthProbing) {
					countProbe("probe_skipped_cost");
				} else {
					this._cacheProbeAttempted = true;
					try {
						const context: Context = {
							systemPrompt: this.agent.state.systemPrompt,
							messages: this.agent.state.messages as Context["messages"],
							tools: this.agent.state.tools,
						};
						const trusted =
							(model as Model<any> & { cacheProbeHeadTrusted?: boolean }).cacheProbeHeadTrusted === true;
						let result: CacheProbeResult;
						let headTokens: number | null = null;
						let headOutcome: string | null = null;
						let escalated = false;
						let headUsage: number | null = null;
						if (settings.cacheProbeHead) {
							const head = buildHeadProbeContext(
								context.messages,
								context.systemPrompt ?? "",
								context.tools,
								5_000,
							);
							if (head) {
								headTokens = head.tokens;
								const headResult = await this._probeCacheState(model, head.context);
								headOutcome = headResult.kind;
								headUsage = "tokens" in headResult ? headResult.tokens : null;
								if (headResult.kind === "cold") {
									countProbe("probe_head_cold", `tokens=${head.tokens};cacheWrite=${headResult.tokens}`);
									result = headResult;
								} else if (headResult.kind === "warm" && trusted) {
									countProbe(
										"probe_head_warm_trusted",
										`tokens=${head.tokens};cacheRead=${headResult.tokens}`,
									);
									result = headResult;
								} else if (headResult.kind === "warm" || headResult.kind === "inconclusive") {
									escalated = true;
									countProbe("probe_head_escalated", `outcome=${headResult.kind};tokens=${head.tokens}`);
									result = await this._probeCacheState(model, context);
								} else {
									countProbe("probe_head_failed", `outcome=${headResult.kind}`);
									result = headResult;
								}
							} else {
								headOutcome = "unavailable";
								countProbe("probe_head_failed", "prefix below minimum or fewer than two messages");
								escalated = true;
								result = await this._probeCacheState(model, context);
							}
						} else {
							// Head probing disabled: the full-prefix probe decides, as before.
							result = await this._probeCacheState(model, context);
						}
						this._appendDiagnostic({
							kind: "cache_probe_head",
							headPrefixTokens: headTokens,
							outcome: headOutcome,
							escalated,
							headUsageTokens: headUsage,
							fullUsageTokens: "tokens" in result ? result.tokens : null,
						});
						probeResult = result.kind;
						if (result.kind === "warm") countProbe("probe_warm", `cacheRead=${result.tokens}`);
						else if (result.kind === "cold") countProbe("probe_cold", `cacheWrite=${result.tokens}`);
						else if (result.kind === "inconclusive") {
							countProbe(
								result.reason === "tool-call-leak" ? "probe_tool_call_leak" : "probe_inconclusive",
								result.reason,
							);
							if (result.reason === "cache-usage-missing" || result.reason === "usage-block-missing")
								this._cacheProbeUnsupportedProviders.add(model.provider);
						} else if (result.kind === "unsupported") {
							countProbe("probe_unsupported_provider", result.reason);
							this._cacheProbeUnsupportedProviders.add(model.provider);
						} else countProbe("probe_error", result.reason);
					} catch (error) {
						probeResult = "error";
						countProbe("probe_error", error instanceof Error ? error.message : String(error));
					}
				}
			}
		}
		if (probeResult === "warm") skippedReason = "probe-warm";

		let fired = false;
		let tokensAfter: number | null = null;
		let savedTokens: number | null = null;
		if (skippedReason === null) {
			this._cacheExpiryPreflightOutcome = undefined;
			// This is deliberately a distinct reason: it is neither threshold recovery
			// nor a caller compaction that should schedule a continuation.
			await this._runAutoCompaction("cache-expiry", false);
			if (this._cacheExpiryPreflightOutcome === "declined-no-extension-compactor") {
				skippedReason = "no-extension-compactor";
			} else {
				fired = true;
			}
			const compacted = this.agent.state.messages;
			if (fired && compacted !== messages) {
				this._cacheProbeAttempted = false;
				tokensAfter = estimateProviderContextTokens(
					compacted,
					this.agent.state.systemPrompt,
					this.agent.state.tools,
				).tokens;
				this._lastPreSendCompactionMark = {
					length: compacted.length,
					lastMessage: compacted[compacted.length - 1] ?? null,
					estimatedTokens: tokensAfter,
				};
				savedTokens = estimatedTokens - tokensAfter;
			}
		}
		const repeat = preSendCompactionRepeat(this._lastPreSendCompactionMark, messages, estimatedTokens);
		this._appendDiagnostic({
			kind: "cache_expiry_preflight",
			idleMs,
			ttlMs: cacheTtlMs,
			baseTtlMs: cacheTtlDecision.baseTtlMs,
			ttlSource: cacheTtlDecision.source,
			ttlExplorationMs: cacheTtlDecision.explorationMs,
			ttlWarmSamples: cacheTtlDecision.warmSamples,
			ttlColdSamples: cacheTtlDecision.coldSamples,
			estimatedTokens,
			minTokens: cacheExpiryPreflightMinTokens,
			fired,
			skippedReason,
			tokensAfter,
			savedTokens,
			prefixUnchanged: repeat.prefixUnchanged,
			growthTokensSinceCompaction: repeat.growthTokens,
			minGrowthTokens: repeat.minGrowthTokens,
			model: this.model?.id ?? null,
			provider: this.model?.provider ?? null,
			probeWarmedCache: probeResult === "cold",
		});

		if (fired && tokensAfter !== null) return this.agent.state.messages;
		if (!settings.enabled || this.isCompacting) return undefined;
		const { trigger, borderlineFraction } = resolveCompactionTrigger(
			this.model,
			this.model?.contextWindow ?? 0,
			settings,
		);
		if (repeat.prefixUnchanged && repeat.growthTokens < repeat.minGrowthTokens) return undefined;
		if (estimatedTokens < borderlineFraction * trigger) return undefined;

		// `_runAutoCompaction` rewrites agent state from the new session context, so a
		// changed array identity is the reliable "a compaction ran" signal: its return
		// value only reports whether the caller should continue the turn. The latch is
		// set only on success, so a compaction that changed nothing does not suppress
		// the next attempt.
		await this._runAutoCompaction("threshold", false);
		const compacted = this.agent.state.messages;
		if (compacted === messages) return undefined;
		this._lastPreSendCompactionMark = {
			length: compacted.length,
			lastMessage: compacted[compacted.length - 1] ?? null,
			estimatedTokens: estimateProviderContextTokens(
				compacted,
				this.agent.state.systemPrompt,
				this.agent.state.tools,
			).tokens,
		};
		return compacted;
	}

	private async _probeCacheState(model: Model<any>, overrideContext?: Context): Promise<CacheProbeResult> {
		const auth = await this._getRequiredRequestAuth(model);
		const context: Context = overrideContext ?? {
			systemPrompt: this.agent.state.systemPrompt,
			messages: this.agent.state.messages as Context["messages"],
			tools: this.agent.state.tools,
		};
		return runCacheProbe(auth.model, context, auth, completeSimple);
	}

	/**
	 * Whether a transport abort may be retried: only when the request that failed
	 * was comfortably under the context budget. At or above
	 * {@link CONTEXT_BORDERLINE_FRACTION} the abort may be a size rejection, and
	 * re-sending the same request would fail the same way, so the retry is withheld
	 * and {@link compactBeforeSubmit} handles the band instead. When the limit
	 * cannot be evaluated (compaction disabled or no threshold configured) the
	 * retry is withheld too: without a budget there is no way to know the request
	 * was small, and an unbounded retry of an oversized request is the failure mode
	 * this gate exists to prevent.
	 */
	private _transportAbortRetryAllowed(): boolean {
		const settings = this.settingsManager.getCompactionSettings();
		if (!this._transportAbortRetryHasCompactionBudget()) return false;
		const { trigger, borderlineFraction } = resolveCompactionTrigger(
			this.model,
			this.model?.contextWindow ?? 0,
			settings,
		);
		const estimatedTokens = estimateProviderContextTokens(
			this.agent.state.messages,
			this.agent.state.systemPrompt,
			this.agent.state.tools,
		).tokens;
		// This now answers only whether a size-class failure may be retried without
		// compacting first. Structured transport drops are handled independently.
		return estimatedTokens < borderlineFraction * trigger;
	}

	private _transportAbortRetryHasCompactionBudget(): boolean {
		const settings = this.settingsManager.getCompactionSettings();
		if (!settings.enabled) return false;
		const hasModelWindow = typeof this.model?.contextWindow === "number" && this.model.contextWindow > 0;
		const hasExplicitLimit =
			(typeof settings.maxContextTokens === "number" && settings.maxContextTokens > 0) ||
			(typeof settings.maxContextFraction === "number" && settings.maxContextFraction > 0);
		if (!hasModelWindow && !hasExplicitLimit) return false;
		const { trigger } = resolveCompactionTrigger(this.model, this.model?.contextWindow ?? 0, settings);
		return Number.isFinite(trigger) && trigger > 0;
	}

	private async _prepareSizeFailureRetry(message: AssistantMessage): Promise<boolean> {
		if (this._retryAttempt > 0 || this._overflowRecoveryAttempted) return false;
		const retrySettings = this.settingsManager.getRetrySettings();
		if (!retrySettings.enabled || retrySettings.maxRetries < 1) return false;
		if (this._transportAbortRetryAllowed()) return false;
		if (!this._transportAbortRetryHasCompactionBudget()) return false;

		const originalMessages = this.agent.state.messages;
		const lastMessage = originalMessages[originalMessages.length - 1];
		if (lastMessage?.role === "assistant") {
			this.agent.state.messages = originalMessages.slice(0, -1);
		}
		let compacted: AgentMessage[] | undefined;
		try {
			compacted = await this.compactBeforeSubmit();
		} catch (error) {
			this.agent.state.messages = originalMessages;
			throw error;
		}
		if (!compacted) {
			this.agent.state.messages = originalMessages;
			return false;
		}
		this._overflowRecoveryAttempted = true;
		return this._prepareRetry(message);
	}

	/** All messages including custom types like BashExecutionMessage */
	get messages(): AgentMessage[] {
		return this.agent.state.messages;
	}

	/** Current steering mode */
	get steeringMode(): "all" | "one-at-a-time" {
		return this.agent.steeringMode;
	}

	/** Current follow-up mode */
	get followUpMode(): "all" | "one-at-a-time" {
		return this.agent.followUpMode;
	}

	/** Current session file path, or undefined if sessions are disabled */
	get sessionFile(): string | undefined {
		return this.sessionManager.getSessionFile();
	}

	/** Current session ID */
	get sessionId(): string {
		return this.sessionManager.getSessionId();
	}

	/** Current session display name, if set */
	get sessionName(): string | undefined {
		return this.sessionManager.getSessionName();
	}

	/** Scoped models for cycling (from --models flag) */
	get scopedModels(): ReadonlyArray<{ model: Model<any>; thinkingLevel?: ThinkingLevel }> {
		return this._scopedModels;
	}

	/** Update scoped models for cycling */
	setScopedModels(scopedModels: Array<{ model: Model<any>; thinkingLevel?: ThinkingLevel }>): void {
		this._scopedModels = scopedModels;
	}

	/** File-based prompt templates */
	get promptTemplates(): ReadonlyArray<PromptTemplate> {
		return this._resourceLoader.getPrompts().prompts;
	}

	private _normalizePromptSnippet(text: string | undefined): string | undefined {
		if (!text) return undefined;
		const oneLine = text
			.replace(/[\r\n]+/g, " ")
			.replace(/\s+/g, " ")
			.trim();
		return oneLine.length > 0 ? oneLine : undefined;
	}

	private _normalizePromptGuidelines(guidelines: string[] | undefined): string[] {
		if (!guidelines || guidelines.length === 0) {
			return [];
		}

		const unique = new Set<string>();
		for (const guideline of guidelines) {
			const normalized = guideline.trim();
			if (normalized.length > 0) {
				unique.add(normalized);
			}
		}
		return Array.from(unique);
	}

	private _rebuildSystemPrompt(toolNames: string[]): string {
		const validToolNames = toolNames.filter((name) => this._toolRegistry.has(name));
		const toolSnippets: Record<string, string> = {};
		const promptGuidelines: string[] = [];
		for (const name of validToolNames) {
			const snippet = this._toolPromptSnippets.get(name);
			if (snippet) {
				toolSnippets[name] = snippet;
			}

			const toolGuidelines = this._toolPromptGuidelines.get(name);
			if (toolGuidelines) {
				promptGuidelines.push(...toolGuidelines);
			}
		}

		const loaderSystemPrompt = this._resourceLoader.getSystemPrompt();
		const loaderAppendSystemPrompt = this._resourceLoader.getAppendSystemPrompt();
		const appendSystemPrompt =
			loaderAppendSystemPrompt.length > 0 ? loaderAppendSystemPrompt.join("\n\n") : undefined;
		const loadedSkills = this._resourceLoader.getSkills().skills;
		const loadedContextFiles = this._resourceLoader.getAgentsFiles().agentsFiles;

		this._baseSystemPromptOptions = {
			cwd: this._cwd,
			skills: loadedSkills,
			contextFiles: loadedContextFiles,
			contextFilesMaxBytes: this.settingsManager.getContextFilesMaxBytes(),
			contextFilesMaxLines: this.settingsManager.getContextFilesMaxLines(),
			customPrompt: loaderSystemPrompt,
			appendSystemPrompt,
			selectedTools: validToolNames,
			toolSnippets,
			promptGuidelines,
		};
		return buildSystemPrompt(this._baseSystemPromptOptions);
	}

	// =========================================================================
	// Prompting
	// =========================================================================

	private async _runAgentPrompt(messages: AgentMessage | AgentMessage[]): Promise<void> {
		this._isAgentRunActive = true;
		try {
			await this.agent.prompt(messages);
			while (await this._handlePostAgentRun()) {
				await this.agent.continue();
			}
		} finally {
			this._flushPendingBashMessages();
			this._flushPendingCustomMessages();
			await this._emitAgentSettled();
		}
	}

	private async _handlePostAgentRun(): Promise<boolean> {
		const msg = this._lastAssistantMessage;
		this._lastAssistantMessage = undefined;
		if (!msg) {
			return this.agent.hasQueuedMessages();
		}

		// A size rejection must never be sent again unchanged. Near the threshold,
		// compact first and continue only if the conversation actually changed.
		// This is separate from transport retries: a dropped transport is safe to
		// retry regardless of context size, while an explicit size rejection is not.
		if (this._isRequestSizeFailure(msg)) {
			if (await this._prepareSizeFailureRetry(msg)) return true;
			return this.agent.hasQueuedMessages();
		}

		if (this._isRetryableError(msg) && (await this._prepareRetry(msg))) {
			return true;
		}

		if (msg.stopReason === "error" && this._retryAttempt > 0) {
			this._emitAutoRetryEnd({
				type: "auto_retry_end",
				success: false,
				attempt: this._retryAttempt,
				finalError: msg.errorMessage,
			});
			this._retryAttempt = 0;
		}

		if (await this._checkCompaction(msg)) {
			return true;
		}

		// The agent loop drains both queues before emitting agent_end. Any messages
		// here were queued by agent_end extension handlers and need a continuation.
		return this.agent.hasQueuedMessages();
	}

	/**
	 * Send a prompt to the agent.
	 * - Handles extension commands (registered via pi.registerCommand) immediately, even during streaming
	 * - Expands file-based prompt templates by default
	 * - During streaming, queues via steer() or followUp() based on streamingBehavior option
	 * - Validates model and API key before sending (when not streaming)
	 * @throws Error if streaming and no streamingBehavior specified
	 * @throws Error if no model selected or no API key available (when not streaming)
	 */
	async prompt(text: string, options?: PromptOptions): Promise<void> {
		const expandPromptTemplates = options?.expandPromptTemplates ?? true;
		const preflightResult = options?.preflightResult;
		let messages: AgentMessage[] | undefined;

		try {
			// Handle extension commands first (execute immediately, even during streaming)
			// Extension commands manage their own LLM interaction via pi.sendMessage()
			if (expandPromptTemplates && text.startsWith("/")) {
				const handled = await this._tryExecuteExtensionCommand(text);
				if (handled) {
					// Extension command executed, no prompt to send
					preflightResult?.(true);
					return;
				}
			}

			// An extension-requested compaction is reserved but may still be waiting for
			// the session to settle. `compact()` aborts whatever operation is current,
			// so submitting now would truncate this prompt; wait for the request
			// instead of racing it.
			if (!this.isStreaming && !this._isAgentSettling) {
				await this._awaitReservedExtensionCompaction();
			}

			if (this._compactionAbortController !== undefined) {
				throw new Error(
					"Cannot submit a prompt while compaction is in progress. Wait for compaction to finish and retry.",
				);
			}

			// A user prompt takes precedence over an autonomous completion wake. Mark it
			// before any asynchronous input processing can let the wake run.
			this._userPromptPending = true;
			this._userPromptPendingSince = Date.now();
			this._userPromptPendingGeneration++;
			this._pendingPromptLeakRecorded = false;
			this._preflightParkDiagnosticRecorded = false;
			// Keep an active wake continuation valid so it can deliver this prompt if it
			// gets queued while the current continuation is still running.
			this._cancelQueuedMessageWake({ preserveActiveWake: true });

			// Emit input event for extension interception (before skill/template expansion)
			let currentText = text;
			let currentImages = options?.images;
			if (this._extensionRunner.hasHandlers("input")) {
				const inputResult = await this._extensionRunner.emitInput(
					currentText,
					currentImages,
					options?.source ?? "interactive",
					this.isStreaming ? options?.streamingBehavior : undefined,
				);
				if (inputResult.action === "handled") {
					this._clearUserPromptPending();
					this._scheduleQueuedMessageWake();
					preflightResult?.(true);
					return;
				}
				if (inputResult.action === "transform") {
					currentText = inputResult.text;
					currentImages = inputResult.images ?? currentImages;
				}
			}

			// Expand skill commands (/skill:name args) and prompt templates (/template args)
			let expandedText = currentText;
			if (expandPromptTemplates) {
				expandedText = this._expandSkillCommand(expandedText);
				expandedText = expandPromptTemplate(expandedText, [...this.promptTemplates]);
			}

			// If streaming, queue via steer() or followUp() based on option
			if (this.isStreaming) {
				if (!options?.streamingBehavior) {
					throw new Error(
						"Agent is already processing. Specify streamingBehavior ('steer' or 'followUp') to queue the message.",
					);
				}
				if (options.streamingBehavior === "followUp") {
					await this._queueFollowUp(expandedText, currentImages);
				} else {
					await this._queueSteer(expandedText, currentImages);
				}
				preflightResult?.(true);
				return;
			}

			// Flush any pending bash and custom messages before the new prompt
			this._flushPendingBashMessages();
			this._flushPendingCustomMessages();

			// Validate model
			if (!this.model) {
				throw new Error(formatNoModelSelectedMessage());
			}

			const hasConfiguredAuth =
				this._modelRuntime.hasConfiguredAuth(this.model.provider) ||
				(await this._modelRuntime.checkAuth(this.model.provider)) !== undefined;
			if (!hasConfiguredAuth) {
				const isOAuth = this._modelRuntime.isUsingOAuth(this.model.provider);
				if (isOAuth) {
					throw new Error(
						`Authentication failed for "${this.model.provider}". ` +
							`Credentials may have expired or network is unavailable. ` +
							`Run '/login ${this.model.provider}' to re-authenticate.`,
					);
				}
				throw new Error(formatNoApiKeyFoundMessage(this.model.provider));
			}

			// Check if we need to compact before sending (catches aborted responses).
			// The user's new prompt is sent below, so do not call agent.continue() here.
			const lastAssistant = this._findLastAssistantMessage();
			if (lastAssistant) {
				await this._checkCompaction(lastAssistant, false);
			}

			// Build messages array (custom message if any, then user message)
			messages = [];

			// Add user message
			const userContent: (TextContent | ImageContent)[] = [{ type: "text", text: expandedText }];
			if (currentImages) {
				userContent.push(...currentImages);
			}
			messages.push({
				role: "user",
				content: userContent,
				timestamp: Date.now(),
			});

			// Inject any pending "nextTurn" messages as context alongside the user message
			for (const { message } of this._pendingNextTurnMessages) {
				messages.push(message);
			}
			this._pendingNextTurnMessages = [];

			// Emit before_agent_start extension event
			const result = await this._extensionRunner.emitBeforeAgentStart(
				expandedText,
				currentImages,
				this._baseSystemPrompt,
				this._baseSystemPromptOptions,
			);
			// Add all custom messages from extensions
			if (result?.messages) {
				for (const msg of result.messages) {
					messages.push({
						role: "custom",
						customType: msg.customType,
						// Untyped extensions can pass null/missing content; normalize at ingestion.
						content: msg.content ?? [],
						display: msg.display,
						details: msg.details,
						timestamp: Date.now(),
					});
				}
			}
			// Re-derive for each user prompt (including plan-mode changes), then keep fixed
			// across internal turns and queued wakes so the provider's cacheable prefix stays stable.
			if (result?.systemPrompt !== undefined) {
				this._systemPromptOverride = result.systemPrompt;
				this.agent.state.systemPrompt = result.systemPrompt;
			} else {
				// Ensure we're using the base prompt (in case previous turn had modifications)
				this._systemPromptOverride = undefined;
				this.agent.state.systemPrompt = this._baseSystemPrompt;
			}
		} catch (error) {
			preflightResult?.(false);
			throw error;
		} finally {
			this._clearUserPromptPending();
			this._scheduleQueuedMessageWake();
		}

		if (!messages) return;

		preflightResult?.(true);
		try {
			if (this.isStreaming || this._isAgentSettling) {
				// A second wake can win during preflight and trigger "Agent is already processing a prompt".
				// Queued AgentMessages are persisted by _handleAgentEvent on message_end, as when run directly.
				const queueAgent = getAgentQueueCompatibility(this.agent);
				for (const message of messages) {
					if (options?.streamingBehavior === "followUp") {
						queueAgent.followUp(message);
					} else {
						queueAgent.steer(message);
					}
				}
				this._queuedMessageWakePending = true;
				return;
			}
			await this._runAgentPrompt(messages);
		} finally {
			this._clearUserPromptPending();
			this._scheduleQueuedMessageWake();
		}
	}

	/**
	 * Try to execute an extension command. Returns true if command was found and executed.
	 */
	private async _tryExecuteExtensionCommand(text: string): Promise<boolean> {
		// Parse command name and args
		const spaceIndex = text.indexOf(" ");
		const commandName = spaceIndex === -1 ? text.slice(1) : text.slice(1, spaceIndex);
		const args = spaceIndex === -1 ? "" : text.slice(spaceIndex + 1);

		const command = this._extensionRunner.getCommand(commandName);
		if (!command) return false;

		// Get command context from extension runner (includes session control methods)
		const ctx = this._extensionRunner.createCommandContext();

		try {
			await command.handler(args, ctx);
			return true;
		} catch (err) {
			// Emit error via extension runner
			this._extensionRunner.emitError({
				extensionPath: `command:${commandName}`,
				event: "command",
				error: err instanceof Error ? err.message : String(err),
			});
			return true;
		}
	}

	/**
	 * Expand skill commands (/skill:name args) to their full content.
	 * Returns the expanded text, or the original text if not a skill command or skill not found.
	 * Emits errors via extension runner if file read fails.
	 */
	private _expandSkillCommand(text: string): string {
		if (!text.startsWith("/skill:")) return text;

		const spaceIndex = text.indexOf(" ");
		const skillName = spaceIndex === -1 ? text.slice(7) : text.slice(7, spaceIndex);
		const args = spaceIndex === -1 ? "" : text.slice(spaceIndex + 1).trim();

		const skill = this.resourceLoader.getSkills().skills.find((s) => s.name === skillName);
		if (!skill) return text; // Unknown skill, pass through

		try {
			const content = readFileSync(skill.filePath, "utf-8");
			const body = stripFrontmatter(content).trim();
			const skillBlock = `<skill name="${skill.name}" location="${skill.filePath}">\nReferences are relative to ${skill.baseDir}.\n\n${body}\n</skill>`;
			return args ? `${skillBlock}\n\n${args}` : skillBlock;
		} catch (err) {
			// Emit error like extension commands do
			this._extensionRunner.emitError({
				extensionPath: skill.filePath,
				event: "skill_expansion",
				error: err instanceof Error ? err.message : String(err),
			});
			return text; // Return original on error
		}
	}

	/**
	 * Queue a steering message while the agent is running.
	 * Delivered after the current assistant turn finishes executing its tool calls,
	 * before the next LLM call.
	 * Expands skill commands and prompt templates. Errors on extension commands.
	 * @param images Optional image attachments to include with the message
	 * @throws Error if text is an extension command
	 */
	async steer(text: string, images?: ImageContent[]): Promise<void> {
		// Check for extension commands (cannot be queued)
		if (text.startsWith("/")) {
			this._throwIfExtensionCommand(text);
		}

		// Expand skill commands and prompt templates
		let expandedText = this._expandSkillCommand(text);
		expandedText = expandPromptTemplate(expandedText, [...this.promptTemplates]);

		await this._queueSteer(expandedText, images);
	}

	/**
	 * Queue a follow-up message to be processed after the agent finishes.
	 * Delivered only when agent has no more tool calls or steering messages.
	 * Expands skill commands and prompt templates. Errors on extension commands.
	 * @param images Optional image attachments to include with the message
	 * @throws Error if text is an extension command
	 */
	async followUp(text: string, images?: ImageContent[]): Promise<void> {
		// Check for extension commands (cannot be queued)
		if (text.startsWith("/")) {
			this._throwIfExtensionCommand(text);
		}

		// Expand skill commands and prompt templates
		let expandedText = this._expandSkillCommand(text);
		expandedText = expandPromptTemplate(expandedText, [...this.promptTemplates]);

		await this._queueFollowUp(expandedText, images);
	}

	/**
	 * Internal: Queue a steering message (already expanded, no extension command check).
	 */
	private async _queueSteer(text: string, images?: ImageContent[]): Promise<void> {
		this._steeringMessages.push(text);
		this._emitQueueUpdate();
		const content: (TextContent | ImageContent)[] = [{ type: "text", text }];
		if (images) {
			content.push(...images);
		}
		this.agent.steer({
			role: "user",
			content,
			timestamp: Date.now(),
		});
	}

	/**
	 * Internal: Queue a follow-up message (already expanded, no extension command check).
	 */
	private async _queueFollowUp(text: string, images?: ImageContent[]): Promise<void> {
		this._followUpMessages.push(text);
		this._emitQueueUpdate();
		const content: (TextContent | ImageContent)[] = [{ type: "text", text }];
		if (images) {
			content.push(...images);
		}
		this.agent.followUp({
			role: "user",
			content,
			timestamp: Date.now(),
		});
	}

	/**
	 * Throw an error if the text is an extension command.
	 */
	private _throwIfExtensionCommand(text: string): void {
		const spaceIndex = text.indexOf(" ");
		const commandName = spaceIndex === -1 ? text.slice(1) : text.slice(1, spaceIndex);
		const command = this._extensionRunner.getCommand(commandName);

		if (command) {
			throw new Error(
				`Extension command "/${commandName}" cannot be queued. Use prompt() or execute the command when not streaming.`,
			);
		}
	}

	/**
	 * Send a custom message to the session. Creates a CustomMessageEntry.
	 *
	 * Handles five cases:
	 * - Streaming: queues message, processed when loop pulls from queue
	 * - Streaming + triggerTurn false: appended to state/session once the current turn ends
	 * - Prompt preflight pending + triggerTurn: queues onto the pending run or its wake continuation
	 * - Not streaming + triggerTurn: appends to state/session, starts new turn
	 * - Not streaming + no trigger: appends to state/session, no turn
	 *
	 * @param message Custom message with customType, content, display, details
	 * @param options.triggerTurn If true and not streaming, triggers a new LLM turn
	 * @param options.deliverAs Delivery mode: "steer", "followUp", or "nextTurn"
	 * @param options.queueKey Optional caller-owned key used to cancel queued delivery
	 */
	async sendCustomMessage<T = unknown>(
		message: Pick<CustomMessage<T>, "customType" | "content" | "display" | "details">,
		options?: {
			triggerTurn?: boolean;
			deliverAs?: "steer" | "followUp" | "nextTurn";
			queueKey?: string;
		},
	): Promise<void> {
		if (this._disposed) {
			if (options?.triggerTurn) {
				this._appendDiagnostic({
					kind: "wake_delivery",
					dropped: true,
					site: "disposed",
					deliverAs: options.deliverAs ?? null,
				});
			}
			return;
		}
		const appMessage = {
			role: "custom" as const,
			customType: message.customType,
			// Untyped extensions can pass null/missing content; normalize at ingestion.
			content: message.content ?? [],
			display: message.display,
			details: message.details,
			timestamp: Date.now(),
		} satisfies CustomMessage<T>;
		if (options?.deliverAs === "nextTurn") {
			if (options.triggerTurn !== false) this._recordWakeDelivery("nextTurn");
			this._pendingNextTurnMessages.push({ message: appMessage, queueKey: options.queueKey });
		} else if (this.isStreaming && options?.triggerTurn !== false) {
			this._recordWakeDelivery("streaming");
			const queueAgent = getAgentQueueCompatibility(this.agent);
			if (options?.deliverAs === "followUp") {
				queueAgent.followUp(appMessage, options?.queueKey);
			} else {
				queueAgent.steer(appMessage, options?.queueKey);
			}
		} else if (this._isAgentSettling && options?.triggerTurn) {
			if (
				this._disposed ||
				this._agentSettlingWakeGeneration === undefined ||
				this._agentSettlingWakeGeneration !== this._queuedMessageWakeGeneration
			) {
				this._appendDiagnostic({
					kind: "wake_delivery",
					dropped: true,
					site: "settling",
					deliverAs: options.deliverAs ?? null,
				});
				return;
			}
			this._recordWakeDelivery("settling");
			const queueKey =
				options.queueKey ??
				`agent-session-autonomous-wake-${this._queuedMessageWakeGeneration}-${this._nextAutonomousWakeQueueKey++}`;
			const queueAgent = getAgentQueueCompatibility(this.agent);
			if (options?.deliverAs === "followUp") {
				queueAgent.followUp(appMessage, queueKey);
			} else {
				queueAgent.steer(appMessage, queueKey);
			}
			this._autonomousWakeQueueKeys.add(queueKey);
			this._autonomousWakeQueueMessages.set(appMessage, queueKey);
			this._queuedMessageWakePending = true;
		} else if (options?.triggerTurn && this._userPromptPending) {
			const pendingPromptMs = Math.max(0, Date.now() - (this._userPromptPendingSince ?? Date.now()));
			if (pendingPromptMs >= PREFLIGHT_PARK_THRESHOLD_MS && !this._preflightParkDiagnosticRecorded) {
				this._preflightParkDiagnosticRecorded = true;
				this._appendDiagnostic({
					kind: "wake_delivery",
					site: "preflight_gap",
					parked: true,
					pendingPromptMs,
				});
			}
			this._recordWakeDelivery("preflight_gap");
			// A second wake in the prompt preflight gap used to throw "Agent is already processing a prompt".
			const wakeGeneration = this._queuedMessageWakeGeneration;
			const autonomousQueueKey =
				wakeGeneration === undefined
					? undefined
					: (options.queueKey ??
						`agent-session-autonomous-wake-${wakeGeneration}-${this._nextAutonomousWakeQueueKey++}`);
			const queueKey = options.queueKey ?? autonomousQueueKey;
			const queueAgent = getAgentQueueCompatibility(this.agent);
			if (options.deliverAs === "followUp") {
				queueAgent.followUp(appMessage, queueKey);
			} else {
				queueAgent.steer(appMessage, queueKey);
			}
			if (autonomousQueueKey !== undefined) {
				this._autonomousWakeQueueKeys.add(autonomousQueueKey);
				this._autonomousWakeQueueMessages.set(appMessage, autonomousQueueKey);
				this._queuedMessageWakePending = true;
			}
		} else if (options?.triggerTurn) {
			this._recordWakeDelivery("idle");
			try {
				await this._runAgentPrompt(appMessage);
			} catch (error) {
				this._appendDiagnostic({
					kind: "wake_delivery",
					dropped: true,
					site: "idle",
					deliverAs: options.deliverAs ?? null,
					error: error instanceof Error ? error.message : String(error),
				});
				throw error;
			}
		} else if (this.isStreaming) {
			// Appending now would put the message between an assistant tool call and its
			// result, which providers that validate message order reject on replay. Defer
			// to the end of the turn. Nothing is emitted yet: message events must not
			// describe messages the session tree does not contain.
			this._pendingCustomMessages.push(appMessage);
		} else {
			this._appendCustomMessage(appMessage);
		}
	}

	private _appendCustomMessage(appMessage: CustomMessage): void {
		this.agent.state.messages.push(appMessage);
		this.sessionManager.appendCustomMessageEntry(
			appMessage.customType,
			appMessage.content,
			appMessage.display,
			appMessage.details,
		);
		this._emit({ type: "message_start", message: appMessage });
		this._emit({ type: "message_end", message: appMessage });
	}

	/**
	 * Append custom messages queued while the agent was running.
	 * Called once the current turn's tool results are in agent state and session history.
	 */
	private _flushPendingCustomMessages(): void {
		if (this._pendingCustomMessages.length === 0) return;

		const pending = this._pendingCustomMessages;
		this._pendingCustomMessages = [];
		for (const appMessage of pending) {
			this._appendCustomMessage(appMessage);
		}
	}

	/** Cancel queued custom messages sent with a caller-owned key. */
	cancelQueuedMessage(queueKey: string): boolean {
		const cancelledByAgent = getAgentQueueCompatibility(this.agent).cancelQueuedMessage?.(queueKey) ?? false;
		const remaining = this._pendingNextTurnMessages.filter((entry) => entry.queueKey !== queueKey);
		const cancelledNextTurn = remaining.length !== this._pendingNextTurnMessages.length;
		this._pendingNextTurnMessages = remaining;
		return cancelledByAgent || cancelledNextTurn;
	}

	/**
	 * Send a user message to the agent. Always triggers a turn.
	 * When the agent is streaming, use deliverAs to specify how to queue the message.
	 *
	 * @param content User message content (string or content array)
	 * @param options.deliverAs Delivery mode when streaming: "steer" or "followUp"
	 * @param options.expandPromptTemplates Whether to dispatch extension commands and expand skill commands and prompt templates. Default: false.
	 */
	async sendUserMessage(
		content: string | (TextContent | ImageContent)[],
		options?: { deliverAs?: "steer" | "followUp"; expandPromptTemplates?: boolean },
	): Promise<void> {
		// Normalize content to text string + optional images
		let text: string;
		let images: ImageContent[] | undefined;

		if (typeof content === "string") {
			text = content;
		} else if (Array.isArray(content)) {
			const textParts: string[] = [];
			images = [];
			for (const part of content) {
				if (part.type === "text") {
					textParts.push(part.text);
				} else {
					images.push(part);
				}
			}
			text = textParts.join("\n");
			if (images.length === 0) images = undefined;
		} else {
			// Defensive: non-iterable content from extension callers
			text = String(content);
			images = undefined;
		}

		await this.prompt(text, {
			expandPromptTemplates: options?.expandPromptTemplates ?? false,
			streamingBehavior: options?.deliverAs,
			images,
			source: "extension",
		});
	}

	/**
	 * Clear all queued messages and return them.
	 * Useful for restoring to editor when user aborts.
	 * @returns Object with steering and followUp arrays
	 */
	clearQueue(): { steering: string[]; followUp: string[] } {
		const steering = [...this._steeringMessages];
		const followUp = [...this._followUpMessages];
		this._steeringMessages = [];
		this._followUpMessages = [];
		this._pendingNextTurnMessages = [];
		this.agent.clearAllQueues();
		this._emitQueueUpdate();
		return { steering, followUp };
	}

	/** Number of pending messages (includes both steering and follow-up) */
	get pendingMessageCount(): number {
		return this._steeringMessages.length + this._followUpMessages.length;
	}

	/** Get pending steering messages (read-only) */
	getSteeringMessages(): readonly string[] {
		return this._steeringMessages;
	}

	/** Get pending follow-up messages (read-only) */
	getFollowUpMessages(): readonly string[] {
		return this._followUpMessages;
	}

	get resourceLoader(): ResourceLoader {
		return this._resourceLoader;
	}

	/**
	 * Abort current operation and wait for agent to become idle.
	 */
	async abort(): Promise<void> {
		const wakeWasPending =
			this._queuedMessageWakePending ||
			this._queuedMessageWakeScheduled ||
			this._queuedMessageWakeActive ||
			this._queuedMessageWakeTimer !== undefined;
		const wakePromise = this._queuedMessageWakePromise;
		const wakeWasActive = this._queuedMessageWakeActive;
		const settlementWasActive = this._isAgentSettling;
		this._cancelQueuedMessageWake();
		if (settlementWasActive) this._queuedMessageWakePending = true;
		this.abortRetry();
		if (this.isStreaming) this._pendingAbortReason = "user";
		this.agent.abort();

		// An active wake owns the continuation that is currently running. Wait for
		// its settlement before restarting ordinary user queues; otherwise the old
		// wake can race the replacement continuation after its generation is stale.
		if (wakeWasActive && wakePromise) await wakePromise.catch(() => undefined);
		if ((wakeWasPending || settlementWasActive) && this.agent.hasQueuedMessages()) {
			this._queuedMessageWakePending = true;
			this._scheduleQueuedMessageWake();
		}
		await this.waitForIdle();
	}

	async waitForIdle(): Promise<void> {
		if (this.isIdle && !this._isAgentSettling && !this._queuedMessageWakePending && !this.agent.hasQueuedMessages()) {
			return;
		}
		await this._getIdleWaitPromise();
	}

	// =========================================================================
	// Model Management
	// =========================================================================

	private async _emitModelSelect(
		nextModel: Model<any>,
		previousModel: Model<any> | undefined,
		source: "set" | "cycle" | "restore",
	): Promise<void> {
		if (modelsAreEqual(previousModel, nextModel)) return;
		await this._extensionRunner.emit({
			type: "model_select",
			model: nextModel,
			previousModel,
			source,
		});
	}

	/**
	 * Set model directly.
	 * Validates that auth is configured and saves to the session transcript.
	 * Persists to global defaults only when options.persist is true.
	 * @throws Error if no auth is configured for the model
	 */
	async setModel(model: Model<any>, options: ModelMutationOptions = {}): Promise<void> {
		const previousModel = this.model;
		if (modelsAreEqual(previousModel, model)) {
			if (options.persist) {
				this.settingsManager.setDefaultModelAndProvider(model.provider, model.id);
				this._addPersistedDefaultToNonEmptyScope(model);
			}
			this.setThinkingLevel(this._getThinkingLevelForModelSwitch(model));
			return;
		}
		if (!(await this._modelRuntime.checkAuth(model.provider))) {
			throw new Error(`No API key for ${model.provider}/${model.id}`);
		}

		const thinkingLevel = this._getThinkingLevelForModelSwitch(model);
		this.agent.state.model = model;
		this._appendModelChange(model, previousModel, options.reason ?? "unknown");
		if (options.persist) {
			this.settingsManager.setDefaultModelAndProvider(model.provider, model.id);
			this._addPersistedDefaultToNonEmptyScope(model);
		}

		// Apply thinking level for the new model.
		// Per-model thinking level overrides take priority over the global default.
		// Model persistence does not implicitly rewrite the global thinking default.
		this.setThinkingLevel(thinkingLevel);

		await this._emitModelSelect(model, previousModel, "set");
	}

	private _addPersistedDefaultToNonEmptyScope(model: Model<any>): void {
		if (this._scopedModels.length === 0) return;
		if (this._scopedModels.some((scoped) => modelsAreEqual(scoped.model, model))) return;

		this._scopedModels = [...this._scopedModels, { model }];

		const enabledModels = this.settingsManager.getEnabledModels();
		if (!enabledModels?.length) return;

		const modelReference = `${model.provider}/${model.id}`;
		if (enabledModels.some((pattern) => pattern.toLowerCase() === modelReference.toLowerCase())) return;
		this.settingsManager.setEnabledModels([...enabledModels, modelReference]);
	}

	/**
	 * Cycle to next/previous model.
	 * Uses scoped models (from --models flag) if available, otherwise all available models.
	 * @param direction - "forward" (default) or "backward"
	 * @returns The new model info, or undefined if only one model available
	 */
	async cycleModel(
		direction: "forward" | "backward" = "forward",
		options: ModelMutationOptions = {},
	): Promise<ModelCycleResult | undefined> {
		if (this._scopedModels.length > 0) {
			return this._cycleScopedModel(direction, options);
		}
		return this._cycleAvailableModel(direction, options);
	}

	private async _cycleScopedModel(
		direction: "forward" | "backward",
		options: ModelMutationOptions,
	): Promise<ModelCycleResult | undefined> {
		const availableIds = new Set(
			this._modelRuntime.getAvailableSnapshot().map((model) => `${model.provider}\0${model.id}`),
		);
		const scopedModels = this._scopedModels.filter((scoped) =>
			availableIds.has(`${scoped.model.provider}\0${scoped.model.id}`),
		);
		if (scopedModels.length <= 1) return undefined;

		const currentModel = this.model;
		let currentIndex = scopedModels.findIndex((sm) => modelsAreEqual(sm.model, currentModel));

		if (currentIndex === -1) currentIndex = 0;
		const len = scopedModels.length;
		const nextIndex = direction === "forward" ? (currentIndex + 1) % len : (currentIndex - 1 + len) % len;
		const next = scopedModels[nextIndex];
		const thinkingLevel = this._getThinkingLevelForModelSwitch(next.model, next.thinkingLevel);

		// Apply model
		this.agent.state.model = next.model;
		this._appendModelChange(next.model, currentModel, options.reason ?? "manual");
		if (options.persist) {
			this.settingsManager.setDefaultModelAndProvider(next.model.provider, next.model.id);
			this._addPersistedDefaultToNonEmptyScope(next.model);
		}

		// Apply thinking level for the new model.
		// - Explicit scoped model thinking level overrides defaults
		// - Per-model thinking level overrides take priority over the global default
		// setThinkingLevel clamps to model capabilities.
		// Model persistence does not implicitly rewrite the global thinking default.
		this.setThinkingLevel(thinkingLevel);

		await this._emitModelSelect(next.model, currentModel, "cycle");

		return { model: next.model, thinkingLevel: this.thinkingLevel, isScoped: true };
	}

	private async _cycleAvailableModel(
		direction: "forward" | "backward",
		options: ModelMutationOptions,
	): Promise<ModelCycleResult | undefined> {
		const availableModels = this._modelRuntime.getAvailableSnapshot();
		if (availableModels.length <= 1) return undefined;

		const currentModel = this.model;
		let currentIndex = availableModels.findIndex((m) => modelsAreEqual(m, currentModel));

		if (currentIndex === -1) currentIndex = 0;
		const len = availableModels.length;
		const nextIndex = direction === "forward" ? (currentIndex + 1) % len : (currentIndex - 1 + len) % len;
		const nextModel = availableModels[nextIndex];

		const thinkingLevel = this._getThinkingLevelForModelSwitch(nextModel);
		this.agent.state.model = nextModel;
		this._appendModelChange(nextModel, currentModel, options.reason ?? "manual");
		if (options.persist) {
			this.settingsManager.setDefaultModelAndProvider(nextModel.provider, nextModel.id);
			this._addPersistedDefaultToNonEmptyScope(nextModel);
		}

		// Apply thinking level for the new model.
		// Model persistence does not implicitly rewrite the global thinking default.
		this.setThinkingLevel(thinkingLevel);

		await this._emitModelSelect(nextModel, currentModel, "cycle");

		return { model: nextModel, thinkingLevel: this.thinkingLevel, isScoped: false };
	}

	// =========================================================================
	// Thinking Level Management
	// =========================================================================

	/**
	 * Set thinking level.
	 * Clamps to model capabilities based on available thinking levels.
	 * Saves the clamped level to the session transcript only if the level actually changes.
	 * Persists the requested level to global defaults only when options.persist is true.
	 */
	setThinkingLevel(level: ThinkingLevel, options: ModelMutationOptions = {}): void {
		const availableLevels = this.getAvailableThinkingLevels();
		const effectiveLevel = availableLevels.includes(level) ? level : this._clampThinkingLevel(level, availableLevels);

		// Only persist if actually changing
		const previousLevel = this.agent.state.thinkingLevel;
		const isChanging = effectiveLevel !== previousLevel;

		this.agent.state.thinkingLevel = effectiveLevel;

		if (options.persist) {
			this.settingsManager.setDefaultThinkingLevel(level);
		}

		if (isChanging) {
			this.sessionManager.appendThinkingLevelChange(effectiveLevel);
			this._emit({ type: "thinking_level_changed", level: effectiveLevel });
			void this._extensionRunner.emit({
				type: "thinking_level_select",
				level: effectiveLevel,
				previousLevel,
			});
		}
	}

	/**
	 * Cycle to next thinking level.
	 * @returns New level, or undefined if model doesn't support thinking
	 */
	cycleThinkingLevel(options: ModelMutationOptions = {}): ThinkingLevel | undefined {
		if (!this.supportsThinking()) return undefined;

		const levels = this.getAvailableThinkingLevels();
		const currentIndex = levels.indexOf(this.thinkingLevel);
		const nextIndex = (currentIndex + 1) % levels.length;
		const nextLevel = levels[nextIndex];

		this.setThinkingLevel(nextLevel, options);
		return nextLevel;
	}

	/**
	 * Get available thinking levels for current model.
	 * The provider will clamp to what the specific model supports internally.
	 */
	getAvailableThinkingLevels(): ThinkingLevel[] {
		if (!this.model) return [...THINKING_LEVEL_OPTIONS];
		return getSupportedThinkingLevels(this.model) as ThinkingLevel[];
	}

	/**
	 * Check if current model supports thinking/reasoning.
	 */
	supportsThinking(): boolean {
		return !!this.model?.reasoning;
	}

	private _getThinkingLevelForModelSwitch(targetModel?: Model<any>, explicitLevel?: ThinkingLevel): ThinkingLevel {
		if (explicitLevel !== undefined) {
			return explicitLevel;
		}
		// Per-model default takes priority when switching to a model that has one
		if (targetModel) {
			const perModel = this.settingsManager.getModelThinkingLevel(targetModel.provider, targetModel.id);
			if (perModel !== undefined) {
				return perModel;
			}
		}
		return this.settingsManager.getDefaultThinkingLevel() ?? this.thinkingLevel ?? DEFAULT_THINKING_LEVEL;
	}

	private _clampThinkingLevel(level: ThinkingLevel, _availableLevels: ThinkingLevel[]): ThinkingLevel {
		return this.model ? (clampThinkingLevel(this.model, level) as ThinkingLevel) : "off";
	}

	// =========================================================================
	// Queue Mode Management
	// =========================================================================

	private syncQueueModesFromSettings(): void {
		this.agent.steeringMode = this.settingsManager.getSteeringMode();
		this.agent.followUpMode = this.settingsManager.getFollowUpMode();
	}

	/**
	 * Set steering message mode.
	 * Saves to settings.
	 */
	setSteeringMode(mode: "all" | "one-at-a-time"): void {
		this.agent.steeringMode = mode;
		this.settingsManager.setSteeringMode(mode);
	}

	/**
	 * Set follow-up message mode.
	 * Saves to settings.
	 */
	setFollowUpMode(mode: "all" | "one-at-a-time"): void {
		this.agent.followUpMode = mode;
		this.settingsManager.setFollowUpMode(mode);
	}

	// =========================================================================
	// Compaction
	// =========================================================================

	/** Generate Pi's built-in compaction summary for manual and automatic compaction. */
	private async _runDefaultCompaction(
		preparation: CompactionPreparation,
		requestModel: Model<any>,
		apiKey: string | undefined,
		headers: Record<string, string> | undefined,
		customInstructions: string | undefined,
		signal: AbortSignal,
		env: Record<string, string> | undefined,
		reason: CompactionEventReason,
	): Promise<CompactionResult> {
		return compact(
			preparation,
			requestModel,
			apiKey,
			headers,
			customInstructions,
			signal,
			this.thinkingLevel,
			this.agent.streamFunction,
			env,
			this.settingsManager.getRetrySettings(),
			this._summarizationRetryCallbacks({ source: "compaction", reason }),
			undefined, // sessionId
		);
	}

	/**
	 * Manually compact the session context.
	 *
	 * This is the manual entry point used by `/compact`, RPC, and extensions. It is
	 * separate from automatic threshold/overflow compaction, which enters through
	 * `_checkCompaction()` and `_runAutoCompaction()`. After preparation and the
	 * `session_before_compact` hook, both paths call the lower-level `compact()`
	 * function imported from `./compaction/index.ts`, unless the hook cancels or
	 * supplies a custom result.
	 *
	 * Aborts the current agent operation first. Manual compaction never retries or
	 * continues the interrupted agent turn. Callers that must not abort a live run
	 * (an extension requesting a compaction from a turn-scoped hook) should wait for
	 * idle first; the extension API does that in `ctx.compact()`.
	 *
	 * @param customInstructions Optional instructions for the compaction summary
	 * @param options `reason` records who asked: a user (`manual`, the default) or an
	 * extension (`extension`). It is reported on every event this compaction emits.
	 */
	async compact(
		customInstructions?: string,
		options?: { reason?: Extract<CompactionEventReason, "manual" | "extension"> },
	): Promise<CompactionResult> {
		const reason = options?.reason ?? "manual";
		if (this._manualCompactionPending || this.isCompacting) throw new Error("Compaction already in progress");
		// Reserve before abort's first await without marking the session busy:
		// abort waits for idle, so reserving the controller here would deadlock.
		this._manualCompactionPending = true;
		try {
			await this.abort();
		} finally {
			this._manualCompactionPending = false;
		}
		this._compactionAbortController = new AbortController();
		this._emit({ type: "compaction_start", reason });
		// This records whether session_before_compact supplied the summary payload; it persists as `fromHook`.
		// Distinct from `reason: "extension"`, which records who requested compaction.
		let fromExtension = false;

		try {
			if (!this.model) {
				throw new Error(formatNoModelSelectedMessage());
			}

			const { model: requestModel, apiKey, headers, env } = await this._getSummarizationRequestAuth(this.model);

			const pathEntries = this.sessionManager.getBranch();
			const settings = this.settingsManager.getCompactionSettings();
			const resolution = this._resolveCompactionTrigger(settings);
			const compactionLimits = this._compactionEventLimits(settings, resolution);
			const effectiveSettings = {
				...settings,
				reserveTokens: resolution.reserveTokens,
				keepRecentTokens: clampKeepRecentTokens(settings.keepRecentTokens, resolution.hardLimit),
			};

			const preparation = prepareCompaction(pathEntries, effectiveSettings);
			if (!preparation) {
				// Check why we can't compact
				const lastEntry = pathEntries[pathEntries.length - 1];
				if (lastEntry?.type === "compaction") {
					throw new Error("Already compacted");
				}
				throw new Error("Nothing to compact (session too small)");
			}

			let extensionCompaction: CompactionResult | undefined;

			if (this._extensionRunner.hasHandlers("session_before_compact")) {
				const result = (await this._extensionRunner.emit({
					type: "session_before_compact",
					preparation,
					branchEntries: pathEntries,
					customInstructions,
					reason,
					willRetry: false,
					signal: this._compactionAbortController.signal,
					...compactionLimits,
				})) as SessionBeforeCompactResult | undefined;

				if (result?.cancel) {
					throw new Error("Compaction cancelled");
				}

				if (result?.compaction) {
					extensionCompaction = result.compaction;
					fromExtension = true;
				}
			}

			let summary: string;
			let firstKeptEntryId: string;
			let tokensBefore: number;
			let usage: Usage | undefined;
			let details: unknown;

			if (extensionCompaction) {
				// Extension provided compaction content
				summary = extensionCompaction.summary;
				firstKeptEntryId = extensionCompaction.firstKeptEntryId;
				tokensBefore = extensionCompaction.tokensBefore;
				usage = extensionCompaction.usage;
				details = extensionCompaction.details;
			} else {
				// Shared default summary generator, also used by automatic compaction.
				const result = await this._runDefaultCompaction(
					preparation,
					requestModel,
					apiKey,
					headers,
					customInstructions,
					this._compactionAbortController.signal,
					env,
					reason,
				);
				summary = result.summary;
				firstKeptEntryId = result.firstKeptEntryId;
				tokensBefore = result.tokensBefore;
				usage = result.usage;
				details = result.details;
			}

			if (this._compactionAbortController.signal.aborted) {
				throw new Error("Compaction cancelled");
			}

			this.sessionManager.appendCompaction(summary, firstKeptEntryId, tokensBefore, details, fromExtension, usage);
			const newEntries = this.sessionManager.getEntries();
			const sessionContext = this.sessionManager.buildSessionContext();
			this.agent.state.messages = sessionContext.messages;
			const estimatedTokensAfter = estimateProviderContextTokens(
				sessionContext.messages,
				this.agent.state.systemPrompt,
				this.agent.state.tools,
			).tokens;

			// Get the saved compaction entry for the extension event
			const savedCompactionEntry = newEntries.find((e) => e.type === "compaction" && e.summary === summary) as
				| CompactionEntry
				| undefined;

			if (this._extensionRunner && savedCompactionEntry) {
				await this._extensionRunner.emit({
					type: "session_compact",
					compactionEntry: savedCompactionEntry,
					fromExtension,
					reason,
					willRetry: false,
					...compactionLimits,
				});
			}

			const compactionResult: CompactionResult = {
				summary,
				firstKeptEntryId,
				tokensBefore,
				estimatedTokensAfter,
				usage,
				details,
			};
			// compaction_end listeners may submit queued prompts, so expose idle state before notifying them.
			this._compactionAbortController = undefined;
			this._emit({
				type: "compaction_end",
				reason,
				result: compactionResult,
				aborted: false,
				willRetry: false,
			});
			return compactionResult;
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			const aborted = message === "Compaction cancelled" || (error instanceof Error && error.name === "AbortError");
			const errorMessage = aborted ? undefined : `Compaction failed: ${message}`;
			this._compactionAbortController = undefined;
			this._emit({
				type: "compaction_end",
				reason,
				result: undefined,
				aborted,
				willRetry: false,
				errorMessage,
			});
			await this._emitSessionCompactFailed({
				reason,
				errorMessage,
				aborted,
				willRetry: false,
				fromExtension,
			});
			throw error;
		} finally {
			this._compactionAbortController = undefined;
		}
	}

	/**
	 * Resolve once no extension-requested compaction is pending.
	 *
	 * An extension may request a compaction from a turn-scoped hook, so the
	 * request can outlive the `prompt()` call that triggered it. Headless modes
	 * await this before disposing: exiting mid-compaction drops the summary the
	 * run asked for and leaves the transcript uncompacted.
	 */
	async waitForPendingCompaction(): Promise<void> {
		while (this._extensionCompactions.size > 0) {
			const pending = [...this._extensionCompactions];
			await Promise.all(pending.map((promise) => promise.catch(() => undefined)));
			for (const promise of pending) {
				this._extensionCompactions.delete(promise);
			}
		}
	}

	/**
	 * Wait for extension-requested compactions before headless disposal, unless a
	 * run is still in flight. A timed-out wait aborts the active compaction and
	 * returns its duration and remaining pending count for the caller to report.
	 * `PI_COMPACTION_EXIT_WAIT_MS=0` disables the deadline.
	 *
	 * A live run is cancelled by disposal anyway, and waiting for it to become idle
	 * first would block shutdown on the run; a compaction requested by the turn
	 * that just ended is the case this exists for.
	 */
	async waitForPendingCompactionBeforeExit(): Promise<
		{ timedOut: false } | { timedOut: true; waitedMs: number; pending: number } | undefined
	> {
		if (!this.isIdle) return undefined;
		if (this._extensionCompactions.size === 0) return { timedOut: false };

		const configuredWait = process.env.PI_COMPACTION_EXIT_WAIT_MS;
		const configuredWaitMs = configuredWait?.trim() ? Number(configuredWait) : Number.NaN;
		const waitMs =
			Number.isFinite(configuredWaitMs) && configuredWaitMs >= 0
				? configuredWaitMs
				: DEFAULT_COMPACTION_EXIT_WAIT_MS;
		if (waitMs === 0) {
			await this.waitForPendingCompaction();
			return { timedOut: false };
		}

		// This is an escape hatch for a stuck extension hook, not a compaction
		// latency bound. The 1,463 observed compaction entries do not provide a
		// clean duration: time from the prior message to the entry is dominated by
		// idle gaps (p50 0s, p99 3,288s), so 120s is deliberately not presented as
		// a measured percentile. The provider request has its own retry budget.
		while (this._extensionCompactions.size > 0) {
			const pendingCompaction = this._extensionCompactions.values().next().value;
			if (!pendingCompaction) break;
			const startedAt = Date.now();
			let timer: ReturnType<typeof setTimeout> | undefined;
			try {
				const timedOut = await Promise.race([
					pendingCompaction.catch(() => undefined).then(() => false),
					new Promise<boolean>((resolve) => {
						timer = setTimeout(() => resolve(true), waitMs);
					}),
				]);
				if (timedOut) {
					const waitedMs = Date.now() - startedAt;
					const pending = this._extensionCompactions.size;
					this.abortCompaction();
					this._appendDiagnostic({ kind: "exit_compaction_wait_timeout", waitedMs, pending });
					return { timedOut: true, waitedMs, pending };
				}
				this._extensionCompactions.delete(pendingCompaction);
			} finally {
				if (timer !== undefined) clearTimeout(timer);
			}
		}
		return { timedOut: false };
	}

	/**
	 * Schedule an extension-requested compaction.
	 *
	 * Reserved synchronously, then run once the session is idle and every earlier
	 * extension request has finished. `compact()` starts by aborting the current
	 * operation, and an extension asks for a compaction from a turn-scoped hook
	 * while the turn that fired the hook is still in flight; the abort is what
	 * killed the calling run. Requests are serialized because `compact()` refuses to
	 * run concurrently with itself.
	 */
	private _requestExtensionCompaction(customInstructions?: string): Promise<CompactionResult> {
		this._extensionCompactionReservations += 1;
		const previous = this._extensionCompactionTail;
		const scheduled = (async () => {
			try {
				await previous.catch(() => undefined);
				while (
					!this.isIdle ||
					this._isAgentSettling ||
					this._queuedMessageWakePending ||
					this.agent.hasQueuedMessages()
				) {
					await this.waitForIdle();
				}
				return await this.compact(customInstructions, { reason: "extension" });
			} finally {
				this._extensionCompactionReservations -= 1;
			}
		})();
		this._extensionCompactionTail = scheduled.then(
			() => undefined,
			() => undefined,
		);
		this._extensionCompactions.add(scheduled);
		void scheduled.then(
			() => this._extensionCompactions.delete(scheduled),
			() => this._extensionCompactions.delete(scheduled),
		);
		return scheduled;
	}

	/**
	 * Wait for a reserved extension compaction before letting a prompt start a run.
	 *
	 * Skipped while a run or its settlement is in flight: there the reservation's
	 * own idle wait already accounts for queued input, and awaiting would deadlock a
	 * hook that delivers a message from inside the run it belongs to.
	 */
	private async _awaitReservedExtensionCompaction(): Promise<void> {
		if (this._extensionCompactionReservations === 0) return;
		await this.waitForPendingCompaction();
	}

	/**
	 * Cancel in-progress compaction (manual or auto).
	 */
	abortCompaction(): void {
		this._compactionAbortController?.abort();
		this._autoCompactionAbortController?.abort();
	}

	/**
	 * Cancel in-progress branch summarization.
	 */
	abortBranchSummary(): void {
		this._branchSummaryAbortController?.abort();
	}

	/**
	 * Dispatch automatic compaction after `agent_end` or before prompt submission.
	 * Manual compaction does not call this method; it enters through `compact()`.
	 *
	 * Automatic cases:
	 * 1. Overflow with retry: a context-overflow error or recoverable length stop;
	 *    remove the failed assistant message, compact, and retry the turn once.
	 * 2. Overflow without retry: a successful response exceeded the configured
	 *    context window; compact but preserve the completed response.
	 * 3. Threshold without retry: valid or estimated context usage crossed the
	 *    configured threshold; compact without retrying the completed response.
	 *
	 * Each case calls `_runAutoCompaction()`. After preparation and the
	 * `session_before_compact` hook, that method calls the lower-level `compact()`
	 * function imported from `./compaction/index.ts`, unless the hook cancels or
	 * supplies a custom result.
	 *
	 * @param assistantMessage The assistant message to check
	 * @param skipAbortedCheck If false, include aborted messages (for pre-prompt check). Default: true
	 * @returns Whether the post-run loop should call `agent.continue()` for overflow recovery or queued messages
	 */
	private async _checkCompaction(assistantMessage: AssistantMessage, skipAbortedCheck = true): Promise<boolean> {
		const settings = this.settingsManager.getCompactionSettings();
		if (!settings.enabled) return false;

		// Skip if message was aborted (user cancelled) - unless skipAbortedCheck is false
		if (skipAbortedCheck && assistantMessage.stopReason === "aborted") return false;

		const contextWindow = this.model?.contextWindow ?? 0;

		// Skip overflow check if the message came from a different model.
		// This handles the case where user switched from a smaller-context model (e.g. opus)
		// to a larger-context model (e.g. codex) - the overflow error from the old model
		// shouldn't trigger compaction for the new model.
		const sameModel =
			this.model && assistantMessage.provider === this.model.provider && assistantMessage.model === this.model.id;

		// Skip compaction checks if this assistant message is older than the latest
		// compaction boundary. This prevents a stale pre-compaction usage/error
		// from retriggering compaction on the first prompt after compaction.
		const compactionEntry = getLatestCompactionEntry(this.sessionManager.getBranch());
		const assistantIsFromBeforeCompaction =
			compactionEntry !== null && assistantMessage.timestamp <= new Date(compactionEntry.timestamp).getTime();
		if (assistantIsFromBeforeCompaction) {
			return false;
		}

		// Automatic cases 1 and 2: context overflow.
		// A length stop is recoverable when output ended below the model's original desired limit,
		// independent of the configured context size or any context-clamped provider request limit.
		const contextOverflow = sameModel && isContextOverflow(assistantMessage, contextWindow);
		const recoverableLength = sameModel && isRecoverableLength(assistantMessage, this.model?.maxTokens ?? 0);
		if (contextOverflow || recoverableLength) {
			const willRetry = assistantMessage.stopReason !== "stop";

			// Case 2: the response completed successfully. Compact, but do not retry because
			// agent.continue() cannot continue from a completed assistant response.
			if (!willRetry) {
				return await this._runAutoCompaction("overflow", false);
			}

			if (this._overflowRecoveryAttempted) {
				const errorMessage = contextOverflow
					? "Context overflow recovery failed after one compact-and-retry attempt. Try reducing context or switching to a larger-context model."
					: "Truncated response recovery failed after one compact-and-retry attempt.";
				this._emit({
					type: "compaction_end",
					reason: "overflow",
					result: undefined,
					aborted: false,
					willRetry: false,
					errorMessage,
				});
				await this._emitSessionCompactFailed({
					reason: "overflow",
					errorMessage,
					aborted: false,
					willRetry: false,
					fromExtension: false,
				});
				return false;
			}

			// Case 1: remove the failed or truncated message from agent state, compact, and
			// retry once. The message remains in session history but is excluded from retry context.
			this._overflowRecoveryAttempted = true;
			const messages = this.agent.state.messages;
			if (messages.length > 0 && messages[messages.length - 1].role === "assistant") {
				this.agent.state.messages = messages.slice(0, -1);
			}
			return await this._runAutoCompaction("overflow", willRetry);
		}

		// Case 3: threshold compaction without retry.
		// For error messages or all-zero usage messages, estimate from the last valid response.
		// This ensures sessions that hit persistent API errors (e.g. 529) or malformed zero-usage
		// responses can still compact and do not reset context accounting.
		let contextTokens: number;
		// A guard refusal is a fresh, local, estimate-based signal, so the stale-usage
		// heuristic below (which exists to stop a *provider-reported* pre-compaction
		// usage from re-triggering compaction) must not apply to it: it would silently
		// skip the recovery the refusal's own message promises.
		const guardRefusal = isContextGuardRefusal(assistantMessage);
		const directContextTokens = assistantMessage.usage ? calculateContextTokens(assistantMessage.usage) : 0;
		if (assistantMessage.stopReason === "error" || directContextTokens === 0) {
			const messages = this.agent.state.messages;
			const estimate = estimateContextTokens(messages);
			// Without provider usage, estimate.tokens is the pure message-size estimate.
			// Only usage-backed estimates need the stale pre-compaction check.
			if (estimate.lastUsageIndex !== null && !guardRefusal) {
				// Verify the usage source is post-compaction. Kept pre-compaction messages
				// have stale usage reflecting the old (larger) context and would falsely
				// trigger compaction right after one just finished.
				const usageMsg = messages[estimate.lastUsageIndex];
				if (
					compactionEntry &&
					usageMsg.role === "assistant" &&
					(usageMsg as AssistantMessage).timestamp <= new Date(compactionEntry.timestamp).getTime()
				) {
					return false;
				}
			}
			// Guard refusals use the request-budget estimate. Preserve the established
			// message-only threshold for ordinary provider errors (issue #8328).
			contextTokens = guardRefusal
				? estimateProviderContextTokens(messages, this.agent.state.systemPrompt, this.agent.state.tools).tokens
				: estimate.tokens;
		} else {
			contextTokens = directContextTokens;
		}
		if ((guardRefusal && settings.enabled) || shouldCompact(contextTokens, contextWindow, settings, this.model)) {
			// A recognized pre-send context guard is authoritative: extension-transformed
			// system prompts/tools may differ from the agent state re-estimate below.
			// A pre-send context guard deliberately fails the request so compaction can
			// replace the oversized context before the interrupted turn continues. That
			// continuation is the entire point of the guard: without it the turn dies on
			// a request that was never sent.
			if (guardRefusal && this._overflowRecoveryAttempted) {
				const outcome = this._overflowRecoveryOutcome;
				const detail =
					outcome === "no-op"
						? "No conversation history could be reduced."
						: outcome === "cancelled"
							? "The recovery compaction was canceled."
							: outcome === "failed"
								? "The recovery compaction failed."
								: outcome === "compacted"
									? "The context remained over the limit after compaction and retry."
									: "The prior recovery attempt did not record a completed compaction.";
				const errorMessage = `Context guard recovery failed after one recovery attempt. ${detail} Try reducing context or switching to a larger-context model.`;
				this._emit({
					type: "compaction_end",
					reason: "threshold",
					result: undefined,
					aborted: false,
					willRetry: false,
					errorMessage,
				});
				await this._emitSessionCompactFailed({
					reason: "threshold",
					errorMessage,
					aborted: false,
					willRetry: false,
					fromExtension: false,
				});
				return false;
			}
			if (guardRefusal) {
				this._overflowRecoveryAttempted = true;
				this._overflowRecoveryOutcome = "attempting";
			}
			return await this._runAutoCompaction("threshold", guardRefusal);
		}
		return false;
	}

	/**
	 * Execute threshold, overflow, or cache-expiry preflight compaction. Manual compaction uses
	 * `AgentSession.compact()` instead. All paths call the lower-level `compact()`
	 * function imported from `./compaction/index.ts` after preparation and extension
	 * interception.
	 *
	 * @param reason Automatic trigger selected by `_checkCompaction()` or cache-expiry preflight
	 * @param willRetry Whether to continue the interrupted turn after overflow compaction
	 * @returns Whether the post-run loop should call `agent.continue()`
	 */
	private async _runAutoCompaction(
		reason: "overflow" | "threshold" | "cache-expiry",
		willRetry: boolean,
	): Promise<boolean> {
		const settings = this.settingsManager.getCompactionSettings();
		const resolution = this._resolveCompactionTrigger(settings);
		const compactionLimits = this._compactionEventLimits(settings, resolution);
		const effectiveSettings = {
			...settings,
			reserveTokens: resolution.reserveTokens,
			keepRecentTokens: clampKeepRecentTokens(settings.keepRecentTokens, resolution.hardLimit),
		};
		const isGuardRecovery = reason === "threshold" && willRetry;
		let started = false;
		let fromExtension = false;

		try {
			if (!this.model) {
				if (isGuardRecovery) {
					const errorMessage = "Context guard recovery could not run because no model is selected.";
					this._overflowRecoveryOutcome = "failed";
					this._appendDiagnostic({ kind: "context_guard_recovery", outcome: "failed", reason, errorMessage });
					this._emit({
						type: "compaction_end",
						reason,
						result: undefined,
						aborted: false,
						willRetry: false,
						errorMessage,
					});
					await this._emitSessionCompactFailed({
						reason,
						errorMessage,
						aborted: false,
						willRetry: false,
						fromExtension: false,
					});
				}
				return false;
			}

			const { model: requestModel, apiKey, headers, env } = await this._getSummarizationRequestAuth(this.model);

			const pathEntries = this.sessionManager.getBranch();

			// Guard accounting includes transformed request context, while the normal
			// keep target is based only on message content. Use an aggressive cut for this
			// one bounded recovery attempt so short histories can still be summarized.
			const preparationSettings = isGuardRecovery
				? { ...effectiveSettings, keepRecentTokens: 0 }
				: effectiveSettings;
			const preparation = prepareCompaction(pathEntries, preparationSettings);
			if (!preparation) {
				if (isGuardRecovery) {
					const errorMessage =
						"Context guard recovery could not compact: no conversation history can be reduced. A single oversized prompt or fixed context cannot be recovered by compaction.";
					this._overflowRecoveryOutcome = "no-op";
					this._appendDiagnostic({ kind: "context_guard_recovery", outcome: "no-op", reason, errorMessage });
					this._emit({
						type: "compaction_end",
						reason,
						result: undefined,
						aborted: false,
						willRetry: false,
						errorMessage,
					});
					await this._emitSessionCompactFailed({
						reason,
						errorMessage,
						aborted: false,
						willRetry: false,
						fromExtension: false,
					});
				}
				return false;
			}

			this._emit({ type: "compaction_start", reason });
			this._autoCompactionAbortController = new AbortController();
			started = true;

			let extensionCompaction: CompactionResult | undefined;

			if (this._extensionRunner.hasHandlers("session_before_compact")) {
				const extensionResult = (await this._extensionRunner.emit({
					type: "session_before_compact",
					preparation,
					branchEntries: pathEntries,
					customInstructions: undefined,
					reason,
					willRetry,
					signal: this._autoCompactionAbortController.signal,
					...compactionLimits,
				})) as SessionBeforeCompactResult | undefined;

				if (extensionResult?.cancel) {
					if (reason === "cache-expiry") this._cacheExpiryPreflightOutcome = "cancelled";
					if (isGuardRecovery) {
						this._overflowRecoveryOutcome = "cancelled";
						this._appendDiagnostic({ kind: "context_guard_recovery", outcome: "cancelled", reason });
					}
					this._emit({
						type: "compaction_end",
						reason,
						result: undefined,
						aborted: true,
						willRetry: false,
					});
					await this._emitSessionCompactFailed({
						reason,
						aborted: true,
						willRetry: false,
						fromExtension: false,
					});
					return false;
				}

				if (extensionResult?.compaction) {
					extensionCompaction = extensionResult.compaction;
					fromExtension = true;
				}
			}

			if (reason === "cache-expiry" && !extensionCompaction) {
				this._cacheExpiryPreflightOutcome = "declined-no-extension-compactor";
				this._emit({
					type: "compaction_end",
					reason,
					result: undefined,
					aborted: true,
					willRetry: false,
				});
				return false;
			}

			let summary: string;
			let firstKeptEntryId: string;
			let tokensBefore: number;
			let usage: Usage | undefined;
			let details: unknown;

			if (extensionCompaction) {
				// Extension provided compaction content
				summary = extensionCompaction.summary;
				firstKeptEntryId = extensionCompaction.firstKeptEntryId;
				tokensBefore = extensionCompaction.tokensBefore;
				usage = extensionCompaction.usage;
				details = extensionCompaction.details;
			} else {
				// Shared default summary generator, also used by manual compaction.
				const compactResult = await this._runDefaultCompaction(
					preparation,
					requestModel,
					apiKey,
					headers,
					undefined,
					this._autoCompactionAbortController.signal,
					env,
					reason,
				);
				summary = compactResult.summary;
				firstKeptEntryId = compactResult.firstKeptEntryId;
				tokensBefore = compactResult.tokensBefore;
				usage = compactResult.usage;
				details = compactResult.details;
			}

			if (this._autoCompactionAbortController.signal.aborted) {
				if (reason === "cache-expiry") this._cacheExpiryPreflightOutcome = "cancelled";
				if (isGuardRecovery) {
					this._overflowRecoveryOutcome = "cancelled";
					this._appendDiagnostic({ kind: "context_guard_recovery", outcome: "cancelled", reason });
				}
				this._emit({
					type: "compaction_end",
					reason,
					result: undefined,
					aborted: true,
					willRetry: false,
				});
				await this._emitSessionCompactFailed({
					reason,
					aborted: true,
					willRetry: false,
					fromExtension,
				});
				return false;
			}

			this.sessionManager.appendCompaction(summary, firstKeptEntryId, tokensBefore, details, fromExtension, usage);
			const newEntries = this.sessionManager.getEntries();
			const sessionContext = this.sessionManager.buildSessionContext();
			this.agent.state.messages = sessionContext.messages;
			const estimatedTokensAfter = estimateProviderContextTokens(
				sessionContext.messages,
				this.agent.state.systemPrompt,
				this.agent.state.tools,
			).tokens;

			// Get the saved compaction entry for the extension event
			const savedCompactionEntry = newEntries.find((e) => e.type === "compaction" && e.summary === summary) as
				| CompactionEntry
				| undefined;

			if (this._extensionRunner && savedCompactionEntry) {
				await this._extensionRunner.emit({
					type: "session_compact",
					compactionEntry: savedCompactionEntry,
					fromExtension,
					reason,
					willRetry,
					...compactionLimits,
				});
			}

			const result: CompactionResult = {
				summary,
				firstKeptEntryId,
				tokensBefore,
				estimatedTokensAfter,
				usage,
				details,
			};
			this._emit({ type: "compaction_end", reason, result, aborted: false, willRetry });
			if (reason === "cache-expiry") this._cacheExpiryPreflightOutcome = "compacted";
			if (isGuardRecovery) {
				this._overflowRecoveryOutcome = "compacted";
				this._appendDiagnostic({ kind: "context_guard_recovery", outcome: "compacted", reason, tokensBefore });
			}

			if (willRetry) {
				const messages = this.agent.state.messages;
				const lastMsg = messages[messages.length - 1];
				// The overflow response was persisted on message_end before _checkCompaction() removed it
				// from agent state. Rebuilding state from the new compaction can restore that kept entry,
				// leaving an assistant as the final message. agent.continue() rejects that state, so remove
				// the retriable error or truncated-length response again before continuing the interrupted turn.
				if (lastMsg?.role === "assistant" && (lastMsg.stopReason === "error" || lastMsg.stopReason === "length")) {
					this.agent.state.messages = messages.slice(0, -1);
				}
				return true;
			}

			// After threshold compaction, only continue if the agent can resume.
			// If the last message is assistant and there are no queued steer/followup
			// messages, continue() would throw. Let the turn end normally instead.
			const msgs = this.agent.state.messages;
			const last = msgs[msgs.length - 1];
			if (last?.role !== "assistant" || this.agent.hasQueuedMessages()) {
				return true;
			}
			return false;
		} catch (error) {
			if (reason === "cache-expiry") this._cacheExpiryPreflightOutcome = "failed";
			const errorMessage = error instanceof Error ? error.message : "compaction failed";
			if (started || isGuardRecovery) {
				const formattedErrorMessage = isGuardRecovery
					? `Context guard recovery failed: ${errorMessage}`
					: reason === "overflow"
						? `Context overflow recovery failed: ${errorMessage}`
						: `Auto-compaction failed: ${errorMessage}`;
				if (isGuardRecovery) {
					this._overflowRecoveryOutcome = "failed";
					this._appendDiagnostic({
						kind: "context_guard_recovery",
						outcome: "failed",
						reason,
						errorMessage: formattedErrorMessage,
					});
				}
				this._emit({
					type: "compaction_end",
					reason,
					result: undefined,
					aborted: false,
					willRetry: false,
					errorMessage: formattedErrorMessage,
				});
				await this._emitSessionCompactFailed({
					reason,
					errorMessage: formattedErrorMessage,
					aborted: false,
					willRetry: false,
					fromExtension,
				});
			}
			return false;
		} finally {
			this._autoCompactionAbortController = undefined;
		}
	}

	/**
	 * Toggle auto-compaction setting.
	 */
	setAutoCompactionEnabled(enabled: boolean): void {
		this.settingsManager.setCompactionEnabled(enabled);
	}

	/** Whether auto-compaction is enabled */
	get autoCompactionEnabled(): boolean {
		return this.settingsManager.getCompactionEnabled();
	}

	async bindExtensions(bindings: ExtensionBindings): Promise<void> {
		if (bindings.uiContext !== undefined) {
			this._extensionUIContext = bindings.uiContext;
		}
		if (bindings.mode !== undefined) {
			this._extensionMode = bindings.mode;
		}
		if (bindings.commandContextActions !== undefined) {
			this._extensionCommandContextActions = bindings.commandContextActions;
		}
		if (bindings.abortHandler !== undefined) {
			this._extensionAbortHandler = bindings.abortHandler;
		}
		if (bindings.shutdownHandler !== undefined) {
			this._extensionShutdownHandler = bindings.shutdownHandler;
		}
		if (bindings.onError !== undefined) {
			this._extensionErrorListener = bindings.onError;
		}

		this._applyExtensionBindings(this._extensionRunner);
		await this._extensionRunner.emit(this._sessionStartEvent);
		await this.extendResourcesFromExtensions(this._sessionStartEvent.reason === "reload" ? "reload" : "startup");
	}

	private async extendResourcesFromExtensions(reason: "startup" | "reload"): Promise<void> {
		if (!this._extensionRunner.hasHandlers("resources_discover")) {
			return;
		}

		const { skillPaths, promptPaths, themePaths } = await this._extensionRunner.emitResourcesDiscover(
			this._cwd,
			reason,
		);

		if (skillPaths.length === 0 && promptPaths.length === 0 && themePaths.length === 0) {
			return;
		}

		const extensionPaths: ResourceExtensionPaths = {
			skillPaths: this.buildExtensionResourcePaths(skillPaths),
			promptPaths: this.buildExtensionResourcePaths(promptPaths),
			themePaths: this.buildExtensionResourcePaths(themePaths),
		};

		this._resourceLoader.extendResources(extensionPaths);
		this._baseSystemPrompt = this._rebuildSystemPrompt(this.getActiveToolNames());
		this.agent.state.systemPrompt = this._systemPromptOverride ?? this._baseSystemPrompt;
	}

	private buildExtensionResourcePaths(entries: Array<{ path: string; extensionPath: string }>): Array<{
		path: string;
		metadata: { source: string; scope: "temporary"; origin: "top-level"; baseDir?: string };
	}> {
		return entries.map((entry) => {
			const source = this.getExtensionSourceLabel(entry.extensionPath);
			const baseDir = entry.extensionPath.startsWith("<") ? undefined : dirname(entry.extensionPath);
			return {
				path: entry.path,
				metadata: {
					source,
					scope: "temporary",
					origin: "top-level",
					baseDir,
				},
			};
		});
	}

	private getExtensionSourceLabel(extensionPath: string): string {
		if (extensionPath.startsWith("<")) {
			return `extension:${extensionPath.replace(/[<>]/g, "")}`;
		}
		const base = basename(extensionPath);
		const name = base.replace(/\.(ts|js)$/, "");
		return `extension:${name}`;
	}

	private _applyExtensionBindings(runner: ExtensionRunner): void {
		runner.setUIContext(this._extensionUIContext, this._extensionMode);
		runner.bindCommandContext(this._extensionCommandContextActions);

		this._extensionErrorUnsubscriber?.();
		this._extensionErrorUnsubscriber = this._extensionErrorListener
			? runner.onError(this._extensionErrorListener)
			: undefined;
	}

	private _refreshCurrentModelFromRegistry(): void {
		const currentModel = this.model;
		if (!currentModel) {
			return;
		}

		const refreshedModel = this._modelRuntime.getModel(currentModel.provider, currentModel.id);
		if (!refreshedModel || refreshedModel === currentModel) {
			return;
		}

		this.agent.state.model = refreshedModel;
	}

	private _bindExtensionCore(runner: ExtensionRunner): void {
		const getCommands = (): SlashCommandInfo[] => {
			const extensionCommands: SlashCommandInfo[] = runner.getRegisteredCommands().map((command) => ({
				name: command.invocationName,
				description: command.description,
				source: "extension",
				sourceInfo: command.sourceInfo,
			}));

			const templates: SlashCommandInfo[] = this.promptTemplates.map((template) => ({
				name: template.name,
				description: template.description,
				source: "prompt",
				sourceInfo: template.sourceInfo,
			}));

			const skills: SlashCommandInfo[] = this._resourceLoader.getSkills().skills.map((skill) => ({
				name: `skill:${skill.name}`,
				description: skill.description,
				source: "skill",
				sourceInfo: skill.sourceInfo,
			}));

			return [...extensionCommands, ...templates, ...skills];
		};

		runner.bindCore(
			{
				sendMessage: (message, options) => {
					this.sendCustomMessage(message, options).catch((err) => {
						runner.emitError({
							extensionPath: "<runtime>",
							event: "send_message",
							error: err instanceof Error ? err.message : String(err),
						});
					});
				},
				cancelQueuedMessage: (queueKey) => this.cancelQueuedMessage(queueKey),
				sendUserMessage: (content, options) => {
					this.sendUserMessage(content, options).catch((err) => {
						runner.emitError({
							extensionPath: "<runtime>",
							event: "send_user_message",
							error: err instanceof Error ? err.message : String(err),
						});
					});
				},
				appendEntry: (customType, data) => {
					const entryId = this.sessionManager.appendCustomEntry(customType, data);
					const entry = this.sessionManager.getEntry(entryId);
					if (entry) {
						this._emit({ type: "entry_appended", entry });
					}
				},
				setSessionName: (name) => {
					this.setSessionName(name);
				},
				getSessionName: () => {
					return this.sessionManager.getSessionName();
				},
				setLabel: (entryId, label) => {
					this.sessionManager.appendLabelChange(entryId, label);
				},
				getActiveTools: () => this.getActiveToolNames(),
				getAllTools: () => this.getAllTools(),
				setActiveTools: (toolNames) => this.setActiveToolsByName(toolNames),
				refreshTools: () => this._refreshToolRegistry(),
				getCommands,
				setModel: async (model, options) => {
					if (!this._modelRuntime.hasConfiguredAuth(model.provider)) return false;
					await this.setModel(model, options);
					return true;
				},
				getThinkingLevel: () => this.thinkingLevel,
				setThinkingLevel: (level) => this.setThinkingLevel(level),
			},
			{
				getModel: () => this.model,
				getScopedModels: () => this._scopedModels,
				// A pending user prompt is exactly the state where a triggerTurn send queues
				// instead of running, which is what makes an idle report here a silent park.
				isIdle: () => this.isIdle && !this._userPromptPending,
				isProjectTrusted: () => this.settingsManager.isProjectTrusted(),
				getSignal: () => this.agent.signal,
				abort: () => {
					if (this._extensionAbortHandler) {
						this._extensionAbortHandler();
						return;
					}
					void this.abort();
				},
				hasPendingMessages: () => this.pendingMessageCount > 0,
				shutdown: () => {
					this._extensionShutdownHandler?.();
				},
				getContextUsage: () => this.getContextUsage(),
				compact: (options) => {
					// An extension may ask for a compaction from a turn-scoped hook
					// (`turn_end`, `agent_end`) while the run that hook belongs to is
					// still in flight. `compact()` starts by aborting the current
					// operation, and in a headless run that abort rejects the very
					// `prompt()` the hook was called from: print mode then exits 1
					// with "This operation was aborted" and the caller reports a
					// failed step although every turn completed. Let the run settle
					// and compact against a quiet session instead.
					const scheduled = this._requestExtensionCompaction(options?.customInstructions);
					void scheduled.then(
						(result) => options?.onComplete?.(result),
						(error: unknown) => options?.onError?.(error instanceof Error ? error : new Error(String(error))),
					);
				},
				getSystemPrompt: () => this.systemPrompt,
				getSystemPromptOptions: () => this._baseSystemPromptOptions,
			},
			{
				registerProvider: (name, config) => {
					this._modelRuntime.registerProvider(name, config);
					this._refreshCurrentModelFromRegistry();
				},
				registerNativeProvider: (provider) => {
					this._modelRuntime.registerNativeProvider(provider);
					this._refreshCurrentModelFromRegistry();
				},
				unregisterProvider: (name) => {
					this._modelRuntime.unregisterProvider(name);
					this._refreshCurrentModelFromRegistry();
				},
			},
		);
	}

	private _refreshToolRegistry(options?: { activeToolNames?: string[]; includeAllExtensionTools?: boolean }): void {
		const previousRegistryNames = new Set(this._toolRegistry.keys());
		const previousActiveToolNames = this.getActiveToolNames();
		const allowedToolNames = this._allowedToolNames;
		const excludedToolNames = this._excludedToolNames;
		const isAllowedTool = (name: string): boolean =>
			(!allowedToolNames || allowedToolNames.has(name)) && !excludedToolNames?.has(name);

		const registeredTools = this._extensionRunner.getAllRegisteredTools();
		const allCustomTools = [
			...registeredTools,
			...this._customTools.map((definition) => ({
				definition,
				sourceInfo: createSyntheticSourceInfo(`<sdk:${definition.name}>`, { source: "sdk" }),
			})),
		].filter((tool) => isAllowedTool(tool.definition.name));
		const definitionRegistry = new Map<string, ToolDefinitionEntry>(
			Array.from(this._baseToolDefinitions.entries())
				.filter(([name]) => isAllowedTool(name))
				.map(([name, definition]) => [
					name,
					{
						definition,
						sourceInfo: createSyntheticSourceInfo(`<builtin:${name}>`, { source: "builtin" }),
					},
				]),
		);
		for (const tool of allCustomTools) {
			definitionRegistry.set(tool.definition.name, {
				definition: tool.definition,
				sourceInfo: tool.sourceInfo,
			});
		}
		this._toolDefinitions = definitionRegistry;
		this._toolPromptSnippets = new Map(
			Array.from(definitionRegistry.values())
				.map(({ definition }) => {
					const snippet = this._normalizePromptSnippet(definition.promptSnippet);
					return snippet ? ([definition.name, snippet] as const) : undefined;
				})
				.filter((entry): entry is readonly [string, string] => entry !== undefined),
		);
		// Merge extension-contributed prompt guidelines into tool definitions.
		// Extensions use registerToolPromptGuidelines to add relative guidance
		// about core tools (e.g., LSP guidelines for the read tool).
		const extensionContributions = this._extensionRunner.getToolPromptGuidelineContributions();
		this._toolPromptGuidelines = new Map(
			Array.from(definitionRegistry.values())
				.map(({ definition }) => {
					const own = this._normalizePromptGuidelines(definition.promptGuidelines);
					const contributed = extensionContributions.get(definition.name) ?? [];
					const guidelines = this._normalizePromptGuidelines([...own, ...contributed]);
					return guidelines.length > 0 ? ([definition.name, guidelines] as const) : undefined;
				})
				.filter((entry): entry is readonly [string, string[]] => entry !== undefined),
		);
		const runner = this._extensionRunner;
		const wrappedExtensionTools = wrapRegisteredTools(allCustomTools, runner);
		const wrappedBuiltInTools = wrapRegisteredTools(
			Array.from(this._baseToolDefinitions.values())
				.filter((definition) => isAllowedTool(definition.name))
				.map((definition) => ({
					definition,
					sourceInfo: createSyntheticSourceInfo(`<builtin:${definition.name}>`, { source: "builtin" }),
				})),
			runner,
		);

		const toolRegistry = new Map(wrappedBuiltInTools.map((tool) => [tool.name, tool]));
		for (const tool of wrappedExtensionTools as AgentTool[]) {
			toolRegistry.set(tool.name, tool);
		}
		this._toolRegistry = toolRegistry;

		const nextActiveToolNames = (
			options?.activeToolNames ? [...options.activeToolNames] : [...previousActiveToolNames]
		).filter((name) => isAllowedTool(name));

		if (allowedToolNames) {
			for (const toolName of this._toolRegistry.keys()) {
				if (allowedToolNames.has(toolName)) {
					nextActiveToolNames.push(toolName);
				}
			}
		} else if (options?.includeAllExtensionTools) {
			for (const tool of wrappedExtensionTools) {
				nextActiveToolNames.push(tool.name);
			}
		} else if (!options?.activeToolNames) {
			for (const toolName of this._toolRegistry.keys()) {
				if (!previousRegistryNames.has(toolName)) {
					nextActiveToolNames.push(toolName);
				}
			}
		}

		this.setActiveToolsByName([...new Set(nextActiveToolNames)]);
	}

	private _buildRuntime(options: {
		activeToolNames?: string[];
		flagValues?: Map<string, boolean | string>;
		includeAllExtensionTools?: boolean;
	}): void {
		const autoResizeImages = this.settingsManager.getImageAutoResize();
		const shellCommandPrefix = this.settingsManager.getShellCommandPrefix();
		const shellPath = this.settingsManager.getShellPath();
		const baseToolDefinitions = this._baseToolsOverride
			? Object.fromEntries(
					Object.entries(this._baseToolsOverride).map(([name, tool]) => [
						name,
						createToolDefinitionFromAgentTool(tool),
					]),
				)
			: createAllToolDefinitions(this._cwd, {
					read: { autoResizeImages },
					bash: { commandPrefix: shellCommandPrefix, shellPath },
				});

		this._baseToolDefinitions = new Map(
			Object.entries(baseToolDefinitions).map(([name, tool]) => [name, tool as ToolDefinition]),
		);

		const extensionsResult = this._resourceLoader.getExtensions();
		if (options.flagValues) {
			for (const [name, value] of options.flagValues) {
				extensionsResult.runtime.flagValues.set(name, value);
			}
		}

		this._extensionRunner = new ExtensionRunner(
			extensionsResult.extensions,
			extensionsResult.runtime,
			this._cwd,
			this.sessionManager,
			new ModelRegistry(this._modelRuntime),
		);
		if (this._extensionRunnerRef) {
			this._extensionRunnerRef.current = this._extensionRunner;
		}
		this._bindExtensionCore(this._extensionRunner);
		this._applyExtensionBindings(this._extensionRunner);

		const defaultActiveToolNames = this._baseToolsOverride
			? Object.keys(this._baseToolsOverride)
			: ["read", "bash", "edit", "write"];
		const baseActiveToolNames = options.activeToolNames ?? defaultActiveToolNames;
		this._refreshToolRegistry({
			activeToolNames: baseActiveToolNames,
			includeAllExtensionTools: options.includeAllExtensionTools,
		});
	}

	async reload(options?: { beforeSessionStart?: () => void | Promise<void> }): Promise<void> {
		const wakePromise = this._queuedMessageWakePromise;
		const wakeWasActive = this._queuedMessageWakeActive;
		this._cancelQueuedMessageWake();
		if (wakeWasActive) this.agent.abort();
		// A settlement handler may itself request reload. Waiting for the wake promise
		// there would deadlock that handler; the captured runner prevents stale events.
		if (wakePromise && !this._isAgentSettling) await wakePromise;
		const oldRunner = this._extensionRunner;
		const previousFlagValues = oldRunner.getFlagValues();
		await emitSessionShutdownEvent(oldRunner, { type: "session_shutdown", reason: "reload" });
		oldRunner.invalidate();
		await this.settingsManager.reload();
		this.syncQueueModesFromSettings();
		resetApiProviders();
		await this._resourceLoader.reload();
		this._buildRuntime({
			activeToolNames: this.getActiveToolNames(),
			flagValues: previousFlagValues,
			includeAllExtensionTools: true,
		});

		const hasBindings =
			this._extensionUIContext ||
			this._extensionCommandContextActions ||
			this._extensionShutdownHandler ||
			this._extensionErrorListener;
		if (hasBindings) {
			await options?.beforeSessionStart?.();
			await this._extensionRunner.emit({ type: "session_start", reason: "reload" });
			await this.extendResourcesFromExtensions("reload");
		}

		// The cancelled wake only owns autonomous messages. Preserve ordinary user
		// queue entries and restart their delivery after the replacement runner is ready.
		if (this.agent.hasQueuedMessages()) {
			this._queuedMessageWakePending = true;
			this._scheduleQueuedMessageWake();
		}
	}

	// =========================================================================
	// Auto-Retry
	// =========================================================================

	/**
	 * Whether the failure was an explicit request-size rejection. Delegates to the
	 * shared classifier so the size wording lives in one place: a second copy here
	 * drifted the moment the status list changed.
	 */
	private _isRequestSizeFailure(message: AssistantMessage): boolean {
		return isRequestSizeFailure(message);
	}

	private _isTransportAbortFailure(message: AssistantMessage): boolean {
		const diagnostic = [...(message.diagnostics ?? [])]
			.reverse()
			.find((entry) => entry.type === "provider_request_failure");
		const details = diagnostic?.details;
		return details?.failureCode === "abort_transport" && details?.retryVerdict === "retry";
	}

	/**
	 * Check if an error is retryable (overloaded, rate limit, server errors).
	 * Context overflow errors are NOT retryable (handled by compaction instead).
	 */
	private _isRetryableError(message: AssistantMessage): boolean {
		// Context overflow is handled by compaction, not retry.
		if (isContextOverflow(message, this.model?.contextWindow ?? 0)) return false;
		// A guard refusal is likewise handled by compaction (see `_checkCompaction`),
		// and it must be vetoed here rather than left to the message patterns: the
		// refusal carries an `(estimated N tokens, threshold M)` suffix, and the
		// shared retryable pattern matches a bare `500` inside a threshold like
		// `5000`, which would retry a request that was never sent.
		if (isContextGuardRefusal(message)) return false;
		// An abort-shaped failure with no recorded origin is the class the origin
		// work exists to remove. It stays non-retryable (the wording says an abort
		// happened, not who aborted it), but it is counted: a silent "not retryable"
		// verdict is how a gap in origin recording would stay invisible.
		if (isUnrecordedAbortFailure(message) && !this._reportedUnrecordedAborts.has(message)) {
			this._reportedUnrecordedAborts.add(message);
			this._appendDiagnostic({
				kind: "unrecorded_abort_failure",
				api: message.api,
				provider: message.provider,
				model: message.model,
				errorMessage: message.errorMessage.slice(0, 200),
			});
		}
		if (this._isTransportAbortFailure(message)) {
			// A structured transport drop is retried at any context size, but only
			// once and only when compaction has a usable trigger. This keeps the
			// existing no-compaction/no-threshold safety gate intact.
			if (this._retryAttempt > 0 || !this._transportAbortRetryHasCompactionBudget()) return false;
			return isRetryableAssistantError(message, { retryTransportAborts: true });
		}
		return isRetryableAssistantError(message);
	}

	/**
	 * Retry policy + callbacks shared by compaction and branch-summary summarization calls.
	 * Uses the same `settings.retry` budget/backoff as agent-turn retries so a single transient
	 * stream drop no longer fails the whole operation. `source` carries the context
	 * the TUI needs to render the retry and recreate the underlying indicator.
	 */
	private _summarizationRetryCallbacks(
		source: { source: "branchSummary" } | { source: "compaction"; reason: CompactionEventReason },
	): RetryCallbacks {
		return {
			onRetryScheduled: (attempt, maxAttempts, delayMs, errorMessage) => {
				this._emit({
					type: "summarization_retry_scheduled",
					attempt,
					maxAttempts,
					delayMs,
					errorMessage,
				});
			},
			onRetryAttemptStart: () => {
				this._emit({
					type: "summarization_retry_attempt_start",
					...source,
				});
			},
			onRetryFinished: () => {
				this._emit({ type: "summarization_retry_finished" });
			},
		};
	}

	/**
	 * Prepare a retryable error for continuation with exponential backoff.
	 * @returns true if the caller should continue the agent, false otherwise
	 */
	private async _prepareRetry(message: AssistantMessage): Promise<boolean> {
		const settings = this.settingsManager.getRetrySettings();
		if (!settings.enabled) {
			return false;
		}

		this._retryAttempt++;

		if (this._retryAttempt > settings.maxRetries) {
			// Preserve the completed attempt count so post-run handling can emit the final failure.
			this._retryAttempt--;
			return false;
		}

		const delayMs = settings.baseDelayMs * 2 ** (this._retryAttempt - 1);

		const retryStart = {
			type: "auto_retry_start" as const,
			attempt: this._retryAttempt,
			maxAttempts: settings.maxRetries,
			delayMs,
			errorMessage: message.errorMessage || "Unknown error",
		};
		this._appendDiagnostic({ kind: "auto_retry_start", ...retryStart });
		this._emit(retryStart);

		// Remove error message from agent state (keep in session for history)
		const messages = this.agent.state.messages;
		if (messages.length > 0 && messages[messages.length - 1].role === "assistant") {
			this.agent.state.messages = messages.slice(0, -1);
		}

		// Wait with exponential backoff (abortable)
		this._retryAbortController = new AbortController();
		try {
			await sleep(delayMs, this._retryAbortController.signal);
		} catch {
			// Aborted during sleep - emit end event so UI can clean up
			const attempt = this._retryAttempt;
			this._retryAttempt = 0;
			this._emitAutoRetryEnd({
				type: "auto_retry_end",
				success: false,
				attempt,
				finalError: "Retry cancelled",
			});
			return false;
		} finally {
			this._retryAbortController = undefined;
		}

		return true;
	}

	/**
	 * Cancel in-progress retry.
	 */
	abortRetry(): void {
		this._retryAbortController?.abort();
	}

	/** Whether auto-retry is currently in progress */
	get isRetrying(): boolean {
		return this._retryAbortController !== undefined;
	}

	/** Whether auto-retry is enabled */
	get autoRetryEnabled(): boolean {
		return this.settingsManager.getRetryEnabled();
	}

	/**
	 * Toggle auto-retry setting.
	 */
	setAutoRetryEnabled(enabled: boolean): void {
		this.settingsManager.setRetryEnabled(enabled);
	}

	// =========================================================================
	// Bash Execution
	// =========================================================================

	/**
	 * Execute a bash command.
	 * Adds result to agent context and session.
	 * @param command The bash command to execute
	 * @param onChunk Optional streaming callback for output
	 * @param options.excludeFromContext If true, command output won't be sent to LLM (!! prefix)
	 * @param options.id Optional identifier included in bash execution update events
	 * @param options.operations Custom BashOperations for remote execution
	 */
	async executeBash(
		command: string,
		onChunk?: (chunk: string) => void,
		options?: { excludeFromContext?: boolean; id?: string; operations?: BashOperations },
	): Promise<BashResult> {
		const abortController = new AbortController();
		this._bashAbortControllers.add(abortController);

		// Apply command prefix if configured (e.g., "shopt -s expand_aliases" for alias support)
		const prefix = this.settingsManager.getShellCommandPrefix();
		const shellPath = this.settingsManager.getShellPath();
		const resolvedCommand = prefix ? `${prefix}\n${command}` : command;

		try {
			const result = await executeBashWithOperations(
				resolvedCommand,
				this.sessionManager.getCwd(),
				options?.operations ?? createLocalBashOperations({ shellPath }),
				{
					onChunk: (delta) => {
						onChunk?.(delta);
						this._emit({ type: "bash_execution_update", id: options?.id, delta });
					},
					signal: abortController.signal,
				},
			);

			this.recordBashResult(command, result, options);
			return result;
		} finally {
			this._bashAbortControllers.delete(abortController);
		}
	}

	/**
	 * Record a bash execution result in session history.
	 * Used by executeBash and by extensions that handle bash execution themselves.
	 */
	recordBashResult(command: string, result: BashResult, options?: { excludeFromContext?: boolean }): void {
		const bashMessage: BashExecutionMessage = {
			role: "bashExecution",
			command,
			output: result.output,
			exitCode: result.exitCode,
			cancelled: result.cancelled,
			truncated: result.truncated,
			fullOutputPath: result.fullOutputPath,
			timestamp: Date.now(),
			excludeFromContext: options?.excludeFromContext,
		};

		// If agent is streaming, defer adding to avoid breaking tool_use/tool_result ordering
		if (this.isStreaming) {
			// Queue for later - will be flushed on agent_end
			this._pendingBashMessages.push(bashMessage);
		} else {
			// Add to agent state immediately
			this.agent.state.messages.push(bashMessage);

			// Save to session
			this.sessionManager.appendMessage(bashMessage);
		}
	}

	/**
	 * Cancel running bash command.
	 */
	abortBash(): void {
		for (const abortController of [...this._bashAbortControllers]) {
			abortController.abort();
		}
	}

	/** Whether a bash command is currently running */
	get isBashRunning(): boolean {
		return this._bashAbortControllers.size > 0;
	}

	/** Whether there are pending bash messages waiting to be flushed */
	get hasPendingBashMessages(): boolean {
		return this._pendingBashMessages.length > 0;
	}

	/**
	 * Flush pending bash messages to agent state and session.
	 * Called after agent turn completes to maintain proper message ordering.
	 */
	private _flushPendingBashMessages(): void {
		if (this._pendingBashMessages.length === 0) return;

		for (const bashMessage of this._pendingBashMessages) {
			// Add to agent state
			this.agent.state.messages.push(bashMessage);

			// Save to session
			this.sessionManager.appendMessage(bashMessage);
		}

		this._pendingBashMessages = [];
	}

	// =========================================================================
	// Session Management
	// =========================================================================

	/**
	 * Set a display name for the current session.
	 */
	setSessionName(name: string): void {
		this.sessionManager.appendSessionInfo(name);
		const event = { type: "session_info_changed", name: this.sessionManager.getSessionName() } as const;
		this._emit(event);
		void this._extensionRunner.emit(event);
	}

	// =========================================================================
	// Tree Navigation
	// =========================================================================

	/**
	 * Navigate to a different node in the session tree.
	 * Unlike fork() which creates a new session file, this stays in the same file.
	 *
	 * @param targetId The entry ID to navigate to
	 * @param options.summarize Whether user wants to summarize abandoned branch
	 * @param options.customInstructions Custom instructions for summarizer
	 * @param options.replaceInstructions If true, customInstructions replaces the default prompt
	 * @param options.label Label to attach to the branch summary entry
	 * @returns Result with editorText (if user message) and cancelled status
	 */
	async navigateTree(
		targetId: string,
		options: { summarize?: boolean; customInstructions?: string; replaceInstructions?: boolean; label?: string } = {},
	): Promise<{ editorText?: string; cancelled: boolean; aborted?: boolean; summaryEntry?: BranchSummaryEntry }> {
		if (this.isStreaming) {
			throw new Error("Wait for the current response to finish before navigating the session tree.");
		}

		const oldLeafId = this.sessionManager.getLeafId();

		// No-op if already at target
		if (targetId === oldLeafId) {
			return { cancelled: false };
		}

		// Model required for summarization
		if (options.summarize && !this.model) {
			throw new Error("No model available for summarization");
		}

		const targetEntry = this.sessionManager.getEntry(targetId);
		if (!targetEntry) {
			throw new Error(`Entry ${targetId} not found`);
		}

		// Collect entries to summarize (from old leaf to common ancestor)
		const { entries: entriesToSummarize, commonAncestorId } = collectEntriesForBranchSummary(
			this.sessionManager,
			oldLeafId,
			targetId,
		);

		// Prepare event data - mutable so extensions can override
		let customInstructions = options.customInstructions;
		let replaceInstructions = options.replaceInstructions;
		let label = options.label;

		const preparation: TreePreparation = {
			targetId,
			oldLeafId,
			commonAncestorId,
			entriesToSummarize,
			userWantsSummary: options.summarize ?? false,
			customInstructions,
			replaceInstructions,
			label,
		};

		// Set up abort controller for summarization
		this._branchSummaryAbortController = new AbortController();

		try {
			let extensionSummary: { summary: string; details?: unknown; usage?: Usage } | undefined;
			let fromExtension = false;

			// Emit session_before_tree event
			if (this._extensionRunner.hasHandlers("session_before_tree")) {
				const result = (await this._extensionRunner.emit({
					type: "session_before_tree",
					preparation,
					signal: this._branchSummaryAbortController.signal,
				})) as SessionBeforeTreeResult | undefined;

				if (result?.cancel) {
					return { cancelled: true };
				}

				if (result?.summary && options.summarize) {
					extensionSummary = result.summary;
					fromExtension = true;
				}

				// Allow extensions to override instructions and label
				if (result?.customInstructions !== undefined) {
					customInstructions = result.customInstructions;
				}
				if (result?.replaceInstructions !== undefined) {
					replaceInstructions = result.replaceInstructions;
				}
				if (result?.label !== undefined) {
					label = result.label;
				}
			}

			// Run default summarizer if needed
			let summaryText: string | undefined;
			let summaryDetails: unknown;
			let summaryUsage: Usage | undefined;
			if (options.summarize && entriesToSummarize.length > 0 && !extensionSummary) {
				const model = this.model!;
				const { model: requestModel, apiKey, headers, env } = await this._getSummarizationRequestAuth(model);
				const branchSummarySettings = this.settingsManager.getBranchSummarySettings();
				const result = await generateBranchSummary(entriesToSummarize, {
					model: requestModel,
					apiKey,
					headers,
					env,
					signal: this._branchSummaryAbortController.signal,
					customInstructions,
					replaceInstructions,
					reserveTokens: branchSummarySettings.reserveTokens,
					streamFn: this.agent.streamFunction,
					retry: this.settingsManager.getRetrySettings(),
					callbacks: this._summarizationRetryCallbacks({ source: "branchSummary" }),
				});
				if (result.aborted) {
					return { cancelled: true, aborted: true };
				}
				if (result.error) {
					throw new Error(result.error);
				}
				summaryText = result.summary;
				summaryUsage = result.usage;
				summaryDetails = {
					readFiles: result.readFiles || [],
					modifiedFiles: result.modifiedFiles || [],
				};
			} else if (extensionSummary) {
				summaryText = extensionSummary.summary;
				summaryDetails = extensionSummary.details;
				summaryUsage = extensionSummary.usage;
			}

			// Determine the new leaf position based on target type
			let newLeafId: string | null;
			let editorText: string | undefined;

			if (targetEntry.type === "message" && targetEntry.message.role === "user") {
				// User message: leaf = parent (null if root), text goes to editor
				newLeafId = targetEntry.parentId;
				editorText = contentText(targetEntry.message.content, "");
			} else if (targetEntry.type === "custom_message") {
				// Custom message: leaf = parent (null if root), text goes to editor
				newLeafId = targetEntry.parentId;
				editorText = contentText(targetEntry.content, "");
			} else {
				// Non-user message: leaf = selected node
				newLeafId = targetId;
			}

			// Switch leaf (with or without summary)
			// Summary is attached at the navigation target position (newLeafId), not the old branch
			let summaryEntry: BranchSummaryEntry | undefined;
			if (summaryText) {
				// Create summary at target position (can be null for root)
				const summaryId = this.sessionManager.branchWithSummary(
					newLeafId,
					summaryText,
					summaryDetails,
					fromExtension,
					summaryUsage,
				);
				summaryEntry = this.sessionManager.getEntry(summaryId) as BranchSummaryEntry;

				// Attach label to the summary entry
				if (label) {
					this.sessionManager.appendLabelChange(summaryId, label);
				}
			} else if (newLeafId === null) {
				// No summary, navigating to root - reset leaf
				this.sessionManager.resetLeaf();
			} else {
				// No summary, navigating to non-root
				this.sessionManager.branch(newLeafId);
			}

			// Attach label to target entry when not summarizing (no summary entry to label)
			if (label && !summaryText) {
				this.sessionManager.appendLabelChange(targetId, label);
			}

			// Update agent state
			const sessionContext = this.sessionManager.buildSessionContext();
			this.agent.state.messages = sessionContext.messages;

			// Emit session_tree event
			await this._extensionRunner.emit({
				type: "session_tree",
				newLeafId: this.sessionManager.getLeafId(),
				oldLeafId,
				summaryEntry,
				fromExtension: summaryText ? fromExtension : undefined,
			});

			// Emit to custom tools

			return { editorText, cancelled: false, summaryEntry };
		} finally {
			this._branchSummaryAbortController = undefined;
		}
	}

	/**
	 * Get all user messages from session for fork selector.
	 */
	getUserMessagesForForking(): Array<{ entryId: string; text: string }> {
		const entries = this.sessionManager.getEntries();
		const result: Array<{ entryId: string; text: string }> = [];

		for (const entry of entries) {
			if (entry.type !== "message") continue;
			if (entry.message.role !== "user") continue;

			const text = contentText(entry.message.content, "");
			if (text) {
				result.push({ entryId: entry.id, text });
			}
		}

		return result;
	}

	/**
	 * Get session statistics. Aggregates over ALL session entries (including
	 * history that was compacted away), so token/cost totals reflect what was
	 * actually billed across the session.
	 */
	getSessionStats(): SessionStats {
		let userMessages = 0;
		let assistantMessages = 0;
		let toolResults = 0;
		let totalMessages = 0;
		let toolCalls = 0;
		const usageTotals = createUsageTotals();

		for (const entry of this.sessionManager.getEntries()) {
			if ((entry.type === "branch_summary" || entry.type === "compaction") && entry.usage) {
				addUsageToTotals(usageTotals, entry.usage);
			}
			if (entry.type !== "message") continue;
			totalMessages++;
			const message = entry.message;
			if (message.role === "user") {
				userMessages++;
			} else if (message.role === "toolResult") {
				toolResults++;
				if (message.usage) {
					addUsageToTotals(usageTotals, message.usage);
				}
			} else if (message.role === "assistant") {
				assistantMessages++;
				const assistantMsg = message as AssistantMessage;
				if (Array.isArray(assistantMsg.content)) {
					toolCalls += assistantMsg.content.filter((c) => c.type === "toolCall").length;
				}
				addUsageToTotals(usageTotals, assistantMsg.usage);
			}
		}

		return {
			sessionFile: this.sessionFile,
			sessionId: this.sessionId,
			userMessages,
			assistantMessages,
			toolCalls,
			toolResults,
			totalMessages,
			tokens: {
				input: usageTotals.input,
				output: usageTotals.output,
				cacheRead: usageTotals.cacheRead,
				cacheWrite: usageTotals.cacheWrite,
				total: usageTotals.input + usageTotals.output + usageTotals.cacheRead + usageTotals.cacheWrite,
			},
			cost: usageTotals.cost,
			contextUsage: this.getContextUsage(),
		};
	}

	getCacheTtlMs(estimatedTokens?: number): number {
		return resolveCacheTtlDecision(this._cacheTtlEstimator, this.model, estimatedTokens).ttlMs;
	}

	getContextUsage(): ContextUsage | undefined {
		const model = this.model;
		if (!model) return undefined;

		const contextWindow = model.contextWindow ?? 0;
		if (contextWindow <= 0) return undefined;

		// After compaction, the last assistant usage reflects pre-compaction context size.
		// We can only trust usage from an assistant that responded after the latest compaction.
		// If no such assistant exists, context token count is unknown until the next LLM response.
		const branchEntries = this.sessionManager.getBranch();
		const latestCompaction = getLatestCompactionEntry(branchEntries);

		if (latestCompaction) {
			// Check if there's a valid assistant usage after the compaction boundary
			const compactionIndex = branchEntries.lastIndexOf(latestCompaction);
			let hasPostCompactionUsage = false;
			for (let i = branchEntries.length - 1; i > compactionIndex; i--) {
				const entry = branchEntries[i];
				if (entry.type === "message" && entry.message.role === "assistant") {
					const assistant = entry.message;
					if (assistant.stopReason !== "aborted" && assistant.stopReason !== "error") {
						const contextTokens = calculateContextTokens(assistant.usage);
						if (contextTokens > 0) {
							hasPostCompactionUsage = true;
							break;
						}
					}
				}
			}

			if (!hasPostCompactionUsage) {
				return { tokens: null, contextWindow, percent: null };
			}
		}

		const estimate = estimateContextTokens(this.messages);
		const percent = (estimate.tokens / contextWindow) * 100;

		return {
			tokens: estimate.tokens,
			contextWindow,
			percent,
		};
	}

	/**
	 * Export session to HTML.
	 * @param outputPath Optional output path (defaults to session directory)
	 * @param options Optional export presentation settings
	 * @returns Path to exported file
	 */
	async exportToHtml(outputPath?: string, options: { themeName?: string } = {}): Promise<string> {
		const themeName = [options.themeName, this.settingsManager.getTheme()].find(
			(candidate) => candidate !== undefined && getThemeByName(candidate) !== undefined,
		);

		// Create tool renderer if we have an extension runner (for custom tool HTML rendering)
		const toolRenderer: ToolHtmlRenderer = createToolHtmlRenderer({
			getToolDefinition: (name) => this.getToolDefinition(name),
			theme,
			cwd: this.sessionManager.getCwd(),
		});

		return await exportSessionToHtml(this.sessionManager, this.state, {
			outputPath,
			themeName,
			toolRenderer,
		});
	}

	/**
	 * Export the current session branch to a JSONL file.
	 * Writes the session header followed by all entries on the current branch path.
	 * @param outputPath Target file path. If omitted, generates a timestamped file in cwd.
	 * @returns The resolved output file path.
	 */
	exportToJsonl(outputPath?: string): string {
		return exportSessionToJsonl(this.sessionManager, outputPath);
	}

	// =========================================================================
	// Utilities
	// =========================================================================

	/**
	 * Get text content of last assistant message.
	 * Useful for /copy command.
	 * @returns Text content, or undefined if no assistant message exists
	 */
	getLastAssistantText(): string | undefined {
		const lastAssistant = this.messages
			.slice()
			.reverse()
			.find((m) => {
				if (m.role !== "assistant") return false;
				const msg = m as AssistantMessage;
				// Skip aborted messages with no content
				if (!Array.isArray(msg.content)) return false;
				if (msg.stopReason === "aborted" && msg.content.length === 0) return false;
				return true;
			});

		if (!lastAssistant) return undefined;
		const content = (lastAssistant as AssistantMessage).content;
		if (!Array.isArray(content)) return undefined;

		let text = "";
		for (const block of content) {
			if (block.type === "text") {
				text += block.text;
			}
		}

		return text.trim() || undefined;
	}

	// =========================================================================
	// Extension System
	// =========================================================================

	createReplacedSessionContext(): ReplacedSessionContext {
		const context = Object.defineProperties(
			{},
			Object.getOwnPropertyDescriptors(this._extensionRunner.createCommandContext()),
		) as ReplacedSessionContext;
		context.sendMessage = (message, options) => this.sendCustomMessage(message, options);
		context.sendUserMessage = (content, options) => this.sendUserMessage(content, options);
		return context;
	}

	/**
	 * Check if extensions have handlers for a specific event type.
	 */
	hasExtensionHandlers(eventType: string): boolean {
		return this._extensionRunner.hasHandlers(eventType);
	}

	/**
	 * Get the extension runner (for setting UI context and error handlers).
	 */
	get extensionRunner(): ExtensionRunner {
		return this._extensionRunner;
	}
}
