/*
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 524cc47fa90e521e9c3fa65d09bba87c1b5c7e2a:
 * posthog-js packages/browser-common/src/feature-flags.ts
 * (`PostHogFeatureFlags`), the feature flags client browser-next installs.
 *
 * Changed for Plovent:
 * - It asks Plovent's `/flags` for v3 (FLAGS.md §3), and keeps v3's records:
 *   one typed value per flag, its reason and its metadata. posthog-js asks
 *   for `?v=2` and keeps `variant ?? enabled` with a payload beside it; that
 *   legacy record is not read here, nor v1's.
 * - `$feature_flag_called` also carries the Rules v2 contract's context
 *   (`feature_flag_called_context.schema.json`): its reason code
 *   (`$feature_flag_reason_code`), the config version, and the deciding
 *   rule's id and type, the experiment, the variant's key
 *   (`$feature_flag_variant`) and the holdout where the server's metadata has
 *   them. Its response is only a boolean or a non-empty string, as the
 *   contract's first event release has it: a number or an object is `true`,
 *   as PostHog's SDKs report one, and a flag without a value `false`.
 * - A server-rendered page's bootstrap applies only while the client is the
 *   visitor it was evaluated for (`FlagsBootstrap.distinctId`).
 * - Not ported: early access features and survey flags (both parked on
 *   Plovent since 2026-10-08), client-side overrides (they serve PostHog's
 *   toolbar), remote config payloads, posthog-js's cross-tab persistence hook
 *   and its browser-v1 facade's reloading callbacks.
 */

import type { ApiResponse, Client, Disposable } from "../common/index.ts";
import {
	isStatusZeroFailureCircuitBreakerTripped,
	updateStatusZeroFailureCount,
} from "./request-reachability.ts";
import type {
	FeatureFlagResult,
	FeatureFlagsReloadResult,
	FlagMetadata,
	FlagReadOptions,
	FlagReason,
	FlagRecord,
	FlagsBootstrap,
	FlagsResponse,
	FlagValue,
	IsEnabledOptions,
	JsonType,
} from "./types.ts";

/** How the client is configured; read afresh on each use, as upstream's config source is. */
export interface FeatureFlagsConfig {
	readonly bootstrap: FlagsBootstrap;
	readonly remoteRequestsDisabled: boolean;
	readonly featureFlagsDisabled: boolean;
	readonly deduplicateCallsPerSession: boolean;
	readonly cacheTtlMs?: number | undefined;
	readonly refreshIntervalMs?: number | undefined;
	readonly idleRefreshBackoff: boolean;
	readonly requestTimeoutMs: number;
	readonly requestMaxRetries?: number | undefined;
	readonly evaluationContexts: readonly string[];
	readonly flagKeys?: readonly string[] | undefined;
}

export interface FeatureFlagsConfigSource {
	get(): Readonly<FeatureFlagsConfig>;
}

export const PERSISTENCE_ACTIVE_FEATURE_FLAGS = "$active_feature_flags";
export const PERSISTENCE_FEATURE_FLAG_DETAILS = "$feature_flag_details";
export const PERSISTENCE_FEATURE_FLAG_ERRORS = "$feature_flag_errors";
export const PERSISTENCE_FEATURE_FLAG_EVALUATED_AT = "$feature_flag_evaluated_at";
export const PERSISTENCE_FEATURE_FLAG_REQUEST_ID = "$feature_flag_request_id";
export const PERSISTENCE_MINIMAL_FLAG_CALLED_EVENTS = "$minimal_flag_called_events";
export const ENABLED_FEATURE_FLAGS = "$enabled_feature_flags";
export const STORED_GROUP_PROPERTIES_KEY = "$stored_group_properties";
export const STORED_PERSON_PROPERTIES_KEY = "$stored_person_properties";
export const FLAG_CALL_REPORTED = "$flag_call_reported";
export const FLAG_CALL_REPORTED_SESSION_ID = "$flag_call_reported_session_id";

const FLAG_TIMEOUT_MSG = "\" failed. Feature flags didn't load in time.";
// Mirrors the event retry queue's status-0 budget: repeated requests that die
// before any HTTP response while the browser reports itself online are usually
// deterministically blocked (ad blocker, CORS, extension). Stop periodic /flags
// refreshes after this many consecutive failures until connectivity changes.
const MAX_CONSECUTIVE_FLAGS_STATUS_ZERO_FAILURES = 3;

// Gateway statuses worth a second attempt. A status-0 response here is usually
// an ad blocker, an extension or CORS, which is precisely why
// MAX_CONSECUTIVE_FLAGS_STATUS_ZERO_FAILURES exists. Retrying those would just add a
// second doomed request for the users who are already worst served.
//
// The exception is a timeout, which the browser can tell apart by its AbortError and
// which is genuinely transient, so that one case is retried alongside 502/504.
const RETRYABLE_FLAGS_HTTP_STATUSES = [502, 504];
// `/flags` gates what the page renders, so the budget here is a user waiting on
// UI rather than a server batching a flush. With the default single retry the
// worst case stays bounded at timeout + this + timeout.
const FLAGS_RETRY_DELAY_MS = 500;

const isFlagsTimeout = (response: ApiResponse): boolean =>
	response.statusCode === 0 &&
	response.error instanceof Error &&
	response.error.name === "AbortError";

const isRetryableFlagsResponse = (response: ApiResponse): boolean =>
	RETRYABLE_FLAGS_HTTP_STATUSES.includes(response.statusCode) || isFlagsTimeout(response);

/** Longest interval the automatic refresh backs off to while the page has no user interaction. */
const MAX_IDLE_REFRESH_INTERVAL_MS = 60 * 60 * 1000;
// Input-origin events only: a `scroll` event also fires for scrollTo/scrollTop/scrollIntoView,
// so an auto-scrolling carousel on a signage page would keep cancelling the idle backoff.
const USER_INTERACTION_EVENTS = ["click", "keydown", "wheel", "touchstart", "pointerdown"];
const DOM_EVENT_VISIBILITYCHANGE = "visibilitychange";

/** A flag as kept: its v3 record, less its key's repetition. */
export interface StoredFlag {
	readonly key: string;
	readonly value: FlagValue;
	readonly failed?: true | undefined;
	readonly reason?: FlagReason | undefined;
	readonly metadata?: FlagMetadata | undefined;
}

type Properties = Record<string, unknown>;

type FeatureFlagsState = {
	[PERSISTENCE_ACTIVE_FEATURE_FLAGS]?: string[];
	[ENABLED_FEATURE_FLAGS]?: Record<string, FlagValue>;
	[PERSISTENCE_FEATURE_FLAG_DETAILS]?: Record<string, StoredFlag>;
	[PERSISTENCE_FEATURE_FLAG_REQUEST_ID]?: string;
	[PERSISTENCE_FEATURE_FLAG_EVALUATED_AT]?: number;
	[PERSISTENCE_MINIMAL_FLAG_CALLED_EVENTS]?: boolean;
	[PERSISTENCE_FEATURE_FLAG_ERRORS]?: string[];
	[FLAG_CALL_REPORTED]?: Record<string, string[]>;
	[FLAG_CALL_REPORTED_SESSION_ID]?: string;
	[STORED_PERSON_PROPERTIES_KEY]?: Properties;
	[STORED_GROUP_PROPERTIES_KEY]?: Record<string, Properties>;
};

/**
 * Error type constants for the $feature_flag_error property.
 *
 * These values are sent in analytics events to track flag evaluation failures.
 * They should not be changed without considering impact on existing dashboards
 * and queries that filter on these values.
 */
export const FeatureFlagError = {
	ERRORS_WHILE_COMPUTING: "errors_while_computing_flags",
	FLAG_MISSING: "flag_missing",
	QUOTA_LIMITED: "quota_limited",
	TIMEOUT: "timeout",
	CONNECTION_ERROR: "connection_error",
	UNKNOWN_ERROR: "unknown_error",
	apiError: (status: number | string) => `api_error_${status}`,
} as const;

export const QuotaLimitedResource = {
	FeatureFlags: "feature_flags",
	Recordings: "recordings",
} as const;

/** Whether a value turns its flag on: any value but `false` and `null`. */
export const isEnabledValue = (value: FlagValue | undefined): boolean =>
	value !== false && value !== null && value !== undefined;

/** A value as text, for telling one reported value from another. */
const reportKey = (value: FlagValue | undefined): string =>
	typeof value === "object" && value !== null ? JSON.stringify(value) : String(value);

/**
 * A flag call's `$feature_flag_response`: a boolean or a non-empty string,
 * all the Rules v2 contract's first event release lets it be. Any other
 * value is an enabled flag's, `true`; one without (its default left to the
 * caller, or failed) is `false`; a missing flag reports none. Its variant
 * key tells number, object and equal-valued variants apart.
 */
const flagResponse = (value: FlagValue | undefined): boolean | string | undefined => {
	if (value === undefined) {
		return undefined;
	}
	if (value === null) {
		return false;
	}
	return typeof value === "boolean" || (typeof value === "string" && value !== "") ? value : true;
};

const isRecordObject = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

const isFlagValue = (value: unknown): value is FlagValue =>
	value === null ||
	typeof value === "boolean" ||
	typeof value === "string" ||
	(typeof value === "number" && Number.isFinite(value)) ||
	isRecordObject(value);

/** One record of a v3 answer, as kept, or nothing where it is not one. */
const storedFlagOf = (key: string, record: unknown): StoredFlag | undefined => {
	if (!isRecordObject(record) || !isFlagValue(record.value)) {
		return undefined;
	}
	return {
		key,
		value: record.value,
		...(record.failed === true ? { failed: true as const } : {}),
		...(isRecordObject(record.reason) ? { reason: record.reason as unknown as FlagReason } : {}),
		...(isRecordObject(record.metadata)
			? { metadata: record.metadata as unknown as FlagMetadata }
			: {}),
	};
};

export const filterActiveFeatureFlags = (
	featureFlags?: Record<string, FlagValue>,
): Record<string, FlagValue> => {
	const activeFeatureFlags: Record<string, FlagValue> = {};
	for (const [key, value] of Object.entries(featureFlags || {})) {
		if (isEnabledValue(value)) {
			activeFeatureFlags[key] = value;
		}
	}
	return activeFeatureFlags;
};

/**
 * A v3 answer as kept: its records, its values and the flags they turn on.
 * Where some flags failed (`errorsWhileComputingFlags`), the rest are laid
 * over what was kept, so a failed flag keeps its last value; otherwise the
 * answer replaces it. Nothing, where it is no v3 answer.
 */
export const parseFlagsResponse = (
	response: Partial<FlagsResponse>,
	currentFlagDetails: Record<string, StoredFlag> = {},
): FeatureFlagsState | undefined => {
	const records = (response as { flags?: unknown }).flags;
	if (!isRecordObject(records)) {
		return undefined;
	}

	const answered: Record<string, StoredFlag> = {};
	for (const [key, record] of Object.entries(records)) {
		const stored = storedFlagOf(key, record);
		if (stored) {
			answered[key] = stored;
		}
	}

	let details = answered;
	if (response.errorsWhileComputingFlags) {
		// Not all flags were computed: upsert, leaving out the ones that failed so they
		// don't overwrite cached values.
		details = {
			...currentFlagDetails,
			...Object.fromEntries(Object.entries(answered).filter(([, flag]) => !flag.failed)),
		};
	}

	const values = Object.fromEntries(
		Object.entries(details).map(([key, flag]) => [key, flag.value]),
	) as Record<string, FlagValue>;
	const requestId = response.requestId;
	const evaluatedAt = response.evaluatedAt;

	return {
		[PERSISTENCE_ACTIVE_FEATURE_FLAGS]: Object.keys(filterActiveFeatureFlags(values)),
		[ENABLED_FEATURE_FLAGS]: values,
		[PERSISTENCE_FEATURE_FLAG_DETAILS]: details,
		// Overwritten on every flags response: an absent field flips the gate off, so
		// bootstrap/locally injected flags always fail safe to full events.
		[PERSISTENCE_MINIMAL_FLAG_CALLED_EVENTS]: response.minimalFlagCalledEvents === true,
		...(typeof requestId === "string" && requestId
			? { [PERSISTENCE_FEATURE_FLAG_REQUEST_ID]: requestId }
			: {}),
		...(typeof evaluatedAt === "number" && evaluatedAt
			? { [PERSISTENCE_FEATURE_FLAG_EVALUATED_AT]: evaluatedAt }
			: {}),
	};
};

/** What a flag gives back, from its kept record. */
export const resultOf = (key: string, flag: StoredFlag): FeatureFlagResult => {
	const value = flag.value;
	const metadataPayload = flag.metadata?.payload;
	return {
		key,
		value,
		enabled: isEnabledValue(value),
		variant: typeof value === "string" ? value : undefined,
		variantKey: flag.metadata?.variant_key,
		payload:
			metadataPayload !== undefined && metadataPayload !== null
				? metadataPayload
				: typeof value === "number" || isRecordObject(value)
					? (value as JsonType)
					: undefined,
		reason: flag.reason,
		metadata: flag.metadata,
	};
};

const getTimezone = (): string | undefined => {
	try {
		return Intl.DateTimeFormat().resolvedOptions().timeZone;
	} catch {
		return undefined;
	}
};

type ReloadCompletion = (result: FeatureFlagsReloadResult) => void;
type FlagsHandler = (results: FeatureFlagResult[], context: { errorsLoading?: boolean }) => void;

export class FeatureFlagsCore {
	$anon_distinct_id: string | undefined;
	private _handlers: FlagsHandler[] = [];
	private _window: Window | undefined;
	private _document: Document | undefined;
	private _client: Client | undefined;
	private _initializingClient: Client | undefined;
	private _logger: Pick<Client["logger"], "warn" | "error" | "info"> | undefined;
	private _dynamicProperties: Disposable | undefined;
	private _baseEventProperties: Record<string, unknown> = {};
	private _eventPropertiesWithFlagValues: Record<string, unknown> = {};
	// Bootstrap values are a transient view over the last durable flag snapshot.
	private _bootstrapState: FeatureFlagsState | undefined;
	private _pendingReloads = new Set<ReloadCompletion>();
	private _activeReloads = new Set<ReloadCompletion>();
	private _hasLoadedFlags: boolean = false;
	private _requestInFlight: boolean = false;
	private _requestGeneration: number = 0;
	private _reloadingDisabled: boolean = false;
	private _additionalReloadRequested: boolean = false;
	private _reloadDebouncer: ReturnType<typeof setTimeout> | undefined;
	private _flagsLoadedFromRemote: boolean = false;
	private _staleCacheRefreshTriggered: boolean = false;
	private _consecutiveStatusZeroFailures: number = 0;
	private _refreshInterval: ReturnType<typeof setInterval> | undefined;
	private _refreshIntervalMs: number | undefined;
	private _dueRefreshIntervalMs: number | undefined;
	private _hadUserInteraction: boolean = false;
	private _lastRefreshAt: number | undefined;
	private readonly _configSource: FeatureFlagsConfigSource;

	constructor(configSource: FeatureFlagsConfigSource) {
		this._configSource = configSource;
	}

	setup(client: Client): void | Promise<void> {
		try {
			this._window = typeof window === "undefined" ? undefined : window;
			this._document = typeof document === "undefined" ? undefined : document;
		} catch {
			this._window = undefined;
			this._document = undefined;
		}
		this._initializingClient = client;
		this._logger = client.logger.createLogger("[FeatureFlags]");
		const initialized = client.kv.initialize();
		const finish = (): void => {
			if (this._initializingClient !== client) {
				return;
			}
			this._initializingClient = undefined;
			this._client = client;
			this._finishSetup(client);
		};
		if (initialized && typeof (initialized as Promise<void>).then === "function") {
			return (initialized as Promise<void>).then(finish);
		}
		finish();
		return undefined;
	}

	private _finishSetup(client: Client): void {
		if (this._client !== client) {
			return;
		}
		if (this._window) {
			this._window.addEventListener("online", this._onOnline, { passive: true });
		}
		this._syncAutomaticRefresh();
		this._dynamicProperties = client.registerDynamicEventProperties(() =>
			this._isCacheStale() ? this._baseEventProperties : this._eventPropertiesWithFlagValues,
		);
		this._rebuildEventProperties();
		this.initialize();
	}

	private _onOnline = (): void => {
		const wasTripped = this._hasStatusZeroCircuitBreakerTripped();
		this._consecutiveStatusZeroFailures = 0;
		if (wasTripped) {
			this.reloadFeatureFlags();
		}
	};

	private _refreshIfDue = (): void => {
		const refreshIntervalMs = this._refreshIntervalMs;
		const dueIntervalMs = this._dueRefreshIntervalMs ?? refreshIntervalMs;
		if (
			refreshIntervalMs === undefined ||
			dueIntervalMs === undefined ||
			this._config.remoteRequestsDisabled ||
			!this._document ||
			this._document.visibilityState === "hidden" ||
			Date.now() - (this._lastRefreshAt ?? 0) < dueIntervalMs
		) {
			return;
		}

		// An idle page (a kiosk or a signage screen) would otherwise poll forever, so back off
		// while nobody interacts with it and return to the configured interval when somebody does.
		this._dueRefreshIntervalMs =
			this._hadUserInteraction || !this._config.idleRefreshBackoff
				? refreshIntervalMs
				: Math.min(dueIntervalMs * 2, MAX_IDLE_REFRESH_INTERVAL_MS);
		this._hadUserInteraction = false;
		this.reloadFeatureFlags();
		this._scheduleNextRefresh();
	};

	private _onUserInteraction = (): void => {
		if (this._hadUserInteraction && this._dueRefreshIntervalMs === this._refreshIntervalMs) {
			return;
		}
		this._resumeConfiguredInterval();
	};

	private _onVisibilityChange = (): void => {
		if (this._document?.visibilityState === "visible") {
			// Deliberately not through _onUserInteraction: refreshes fall due while the page is
			// hidden, and an interaction from before it was hidden would skip the due check here.
			this._resumeConfiguredInterval();
		}
	};

	private _resumeConfiguredInterval(): void {
		this._hadUserInteraction = true;
		this._dueRefreshIntervalMs = this._refreshIntervalMs;
		this._refreshIfDue();
	}

	private _syncAutomaticRefresh(): void {
		const configuredIntervalMs = this._config.refreshIntervalMs;
		const refreshIntervalMs =
			!this._config.remoteRequestsDisabled &&
			this._document &&
			configuredIntervalMs !== undefined &&
			configuredIntervalMs > 0
				? configuredIntervalMs
				: undefined;
		if (!this._config.idleRefreshBackoff) {
			this._dueRefreshIntervalMs = refreshIntervalMs;
		}
		if (refreshIntervalMs === this._refreshIntervalMs) {
			return;
		}

		this._stopAutomaticRefresh();
		if (refreshIntervalMs === undefined) {
			return;
		}

		this._refreshIntervalMs = refreshIntervalMs;
		this._dueRefreshIntervalMs = refreshIntervalMs;
		this._scheduleNextRefresh();
		if (this._document?.addEventListener) {
			this._document.addEventListener(DOM_EVENT_VISIBILITYCHANGE, this._onVisibilityChange, {
				passive: true,
			});
			for (const eventName of USER_INTERACTION_EVENTS) {
				this._document.addEventListener(eventName, this._onUserInteraction, {
					capture: true,
					passive: true,
				});
			}
		}
	}

	private _scheduleNextRefresh(): void {
		if (this._refreshIntervalMs === undefined) {
			return;
		}
		if (this._refreshInterval !== undefined) {
			clearInterval(this._refreshInterval);
		}
		this._lastRefreshAt = Date.now();
		this._refreshInterval = setInterval(this._refreshIfDue, this._refreshIntervalMs);
	}

	private _stopAutomaticRefresh(): void {
		if (this._refreshInterval !== undefined) {
			clearInterval(this._refreshInterval);
			this._refreshInterval = undefined;
			this._document?.removeEventListener?.(DOM_EVENT_VISIBILITYCHANGE, this._onVisibilityChange);
			for (const eventName of USER_INTERACTION_EVENTS) {
				this._document?.removeEventListener?.(eventName, this._onUserInteraction, {
					capture: true,
				});
			}
		}
		this._refreshIntervalMs = undefined;
		this._dueRefreshIntervalMs = undefined;
		this._hadUserInteraction = false;
		this._lastRefreshAt = undefined;
	}

	dispose(): void {
		this._stopAutomaticRefresh();
		this._requestGeneration++;
		this._additionalReloadRequested = false;
		this._initializingClient = undefined;
		this._settleReloads(this._pendingReloads, "cancelled");
		this._settleReloads(this._activeReloads, "cancelled");
		if (!this._client) {
			return;
		}
		this._clearDebouncer();
		this._dynamicProperties?.dispose();
		this._dynamicProperties = undefined;
		this._handlers = [];
		this._window?.removeEventListener("online", this._onOnline);
		this._client = undefined;
	}

	private get _config(): Readonly<FeatureFlagsConfig> {
		return this._configSource.get();
	}

	private _prop<Key extends keyof FeatureFlagsState>(key: Key): FeatureFlagsState[Key] | undefined {
		if (this._bootstrapState && key in this._bootstrapState) {
			return this._bootstrapState[key];
		}
		return this._client?.kv.get<FeatureFlagsState[Key]>(key);
	}

	private _clearBootstrapState(): boolean {
		if (!this._bootstrapState) {
			return false;
		}
		this._bootstrapState = undefined;
		return true;
	}

	private _fallBackToPersistedFlags(): boolean {
		if (this._client?.kv.get(ENABLED_FEATURE_FLAGS) === undefined) {
			return false;
		}
		return this._clearBootstrapState();
	}

	private _set(properties: FeatureFlagsState): void {
		this._persist(() => this._client?.kv.set(properties as Record<string, unknown>));
	}

	private _remove(keys: keyof FeatureFlagsState | readonly (keyof FeatureFlagsState)[]): void {
		this._persist(() => this._client?.kv.remove(keys));
	}

	private _persist(operation: () => void): void {
		try {
			operation();
		} catch (error) {
			this._logger?.error("Failed to update feature flag persistence", error);
		}
	}

	private _rebuildEventProperties(): void {
		const common: Record<string, unknown> = {};
		for (const key of [
			PERSISTENCE_ACTIVE_FEATURE_FLAGS,
			PERSISTENCE_FEATURE_FLAG_REQUEST_ID,
		] as const) {
			const value = this._prop(key);
			if (value !== undefined) {
				common[key] = value;
			}
		}
		this._baseEventProperties = common;
		const withFlagValues = { ...common };
		const flags = this._prop(ENABLED_FEATURE_FLAGS);
		if (flags) {
			for (const [key, value] of Object.entries(flags)) {
				withFlagValues[`$feature/${key}`] = value;
			}
		}
		this._eventPropertiesWithFlagValues = withFlagValues;
	}

	/**
	 * Check if the feature flag cache is stale based on the configured TTL.
	 */
	private _isCacheStale(): boolean {
		const ttl = this._config.cacheTtlMs;
		if (!ttl || ttl <= 0) {
			return false;
		}
		const evaluatedAt = this._prop(PERSISTENCE_FEATURE_FLAG_EVALUATED_AT);
		return typeof evaluatedAt !== "number" || Date.now() - evaluatedAt > ttl;
	}

	/**
	 * Triggers a debounced reload when cache staleness is first detected.
	 * Returns true if cache is stale, false otherwise.
	 */
	private _checkAndTriggerStaleRefresh(): boolean {
		if (!this._isCacheStale()) {
			return false;
		}
		// Only trigger refresh once per stale period
		if (!this._staleCacheRefreshTriggered && !this._requestInFlight) {
			this._staleCacheRefreshTriggered = true;
			this._logger?.warn("Feature flag cache is stale, triggering refresh...");
			this.reloadFeatureFlags();
		}
		return true;
	}

	private _getValidEvaluationEnvironments(): string[] {
		const envs = this._config.evaluationContexts;

		if (!envs?.length) {
			return [];
		}

		return envs.filter((env: string) => {
			const isValid = env && typeof env === "string" && env.trim().length > 0;
			if (!isValid) {
				this._logger?.error("Invalid evaluation context found:", env, "Expected non-empty string");
			}
			return isValid;
		});
	}

	private _getValidFlagKeys(): string[] | undefined {
		const flagKeys = this._config.flagKeys;

		if (flagKeys === undefined) {
			return undefined;
		}

		return flagKeys.filter((flagKey: string) => {
			const isValid = flagKey && typeof flagKey === "string" && flagKey.trim().length > 0;
			if (!isValid) {
				this._logger?.error("Invalid flag key found:", flagKey, "Expected non-empty string");
			}
			return isValid;
		});
	}

	/**
	 * The page's bootstrap, where it was evaluated for this visitor: held over
	 * what was kept, without replacing it, until `/flags` answers.
	 */
	initialize(): void {
		const bootstrap = this._config.bootstrap ?? {};
		const evaluatedFor = bootstrap.distinctId;
		if (evaluatedFor !== undefined && evaluatedFor !== this._client?.distinctId) {
			return;
		}
		const response = bootstrap.response;
		if (response && isRecordObject((response as { flags?: unknown }).flags)) {
			this._receivedFeatureFlags(response, undefined, { persist: false });
			return;
		}
		const bootstrapFlags = bootstrap.featureFlags ?? {};
		const keys = Object.keys(bootstrapFlags).filter((key) => isFlagValue(bootstrapFlags[key]));
		if (keys.length) {
			const flags: Record<string, FlagRecord> = {};
			for (const key of keys) {
				flags[key] = { key, value: bootstrapFlags[key] as FlagValue };
			}
			this._receivedFeatureFlags({ flags, errorsWhileComputingFlags: false }, undefined, {
				persist: false,
			});
		}
	}

	/** Flags given rather than evaluated: replacing what is kept, or merged over it. */
	updateFlags(values: Readonly<Record<string, FlagValue>>, options?: { merge?: boolean }): void {
		const existing: Record<string, StoredFlag> = options?.merge
			? (this._prop(PERSISTENCE_FEATURE_FLAG_DETAILS) ?? {})
			: {};
		const flags: Record<string, FlagRecord> = { ...existing };
		for (const [key, value] of Object.entries(values)) {
			if (isFlagValue(value)) {
				flags[key] = { key, value };
			}
		}
		this._receivedFeatureFlags({ flags, errorsWhileComputingFlags: false });
	}

	get hasLoadedFlags(): boolean {
		return this._hasLoadedFlags;
	}

	getFlags(): string[] {
		return Object.keys(this.getFlagValues());
	}

	getFlagValues(): Record<string, FlagValue> {
		return this._prop(ENABLED_FEATURE_FLAGS) ?? {};
	}

	getFlagsWithDetails(): Record<string, StoredFlag> {
		const details = this._prop(PERSISTENCE_FEATURE_FLAG_DETAILS);
		if (details) {
			return details;
		}
		// Values kept without their records: each is its own record.
		return Object.fromEntries(
			Object.entries(this.getFlagValues()).map(([key, value]) => [key, { key, value }]),
		);
	}

	getAllFeatureFlags(): FeatureFlagResult[] {
		const details = this.getFlagsWithDetails();
		return Object.keys(this.getFlagValues()).map((key) =>
			resultOf(key, details[key] ?? { key, value: this.getFlagValues()[key] ?? null }),
		);
	}

	/**
	 * Reloads feature flags asynchronously.
	 *
	 * Constraints:
	 *
	 * 1. Avoid parallel requests
	 * 2. Delay a few milliseconds after each reloadFeatureFlags call to batch subsequent changes together
	 */
	reloadFeatureFlags(): void {
		if (this._reloadingDisabled || this._config.featureFlagsDisabled) {
			// If reloading has been explicitly disabled then we don't want to do anything
			// Or if feature flags are disabled
			return;
		}

		if (this._hasStatusZeroCircuitBreakerTripped()) {
			return;
		}

		if (this._requestInFlight) {
			// Record the queued reload before the debounce fires so the in-flight response
			// cannot clear identity state needed by the next request.
			this._additionalReloadRequested = true;
		}

		if (this._reloadDebouncer) {
			// If we're already in a debounce then we don't want to do anything
			return;
		}

		// Debounce multiple calls on the same tick
		this._reloadDebouncer = setTimeout(() => {
			this._callFlagsEndpoint();
		}, 5);
	}

	/** Await the next requested evaluation, rather than cached or locally injected flag changes. */
	reloadFeatureFlagsAsync(): Promise<FeatureFlagsReloadResult> {
		if (
			!this._client ||
			this._reloadingDisabled ||
			this._config.featureFlagsDisabled ||
			this._config.remoteRequestsDisabled ||
			this._hasStatusZeroCircuitBreakerTripped()
		) {
			return Promise.resolve({ status: "skipped" });
		}
		return new Promise((resolve) => {
			this._pendingReloads.add(resolve);
			this.reloadFeatureFlags();
		});
	}

	private _settleReloads(
		completions: Set<ReloadCompletion>,
		status: FeatureFlagsReloadResult["status"],
	): void {
		completions.forEach((complete) => complete({ status }));
		completions.clear();
	}

	private _clearDebouncer(): void {
		clearTimeout(this._reloadDebouncer);
		this._reloadDebouncer = undefined;
	}

	ensureFlagsLoaded(): void {
		if (this._hasLoadedFlags || this._requestInFlight || this._reloadDebouncer) {
			// If we are or have already loaded the flags then we don't want to do anything
			return;
		}

		this.reloadFeatureFlags();
	}

	setAnonymousDistinctId(anon_distinct_id: string | undefined): void {
		this.$anon_distinct_id = anon_distinct_id;
	}

	setReloadingPaused(isPaused: boolean): void {
		this._reloadingDisabled = isPaused;
	}

	resetFlagCallReported(): void {
		this._remove(FLAG_CALL_REPORTED);
	}

	_callFlagsEndpoint(options?: { disableFlags?: boolean }): void {
		this._clearDebouncer();
		const client = this._client;
		if (
			!client ||
			this._config.remoteRequestsDisabled ||
			this._hasStatusZeroCircuitBreakerTripped()
		) {
			this._settleReloads(this._pendingReloads, "skipped");
			return;
		}
		if (this._requestInFlight) {
			this._additionalReloadRequested = true;
			return;
		}

		const data: Record<string, unknown> = {
			token: client.projectToken,
			distinct_id: client.distinctId,
			groups: client.groups,
			$anon_distinct_id: this.$anon_distinct_id,
			person_properties: {
				...client.initialPersonProperties,
				...(this._prop(STORED_PERSON_PROPERTIES_KEY) || {}),
				$lib: client.library.name,
				$lib_version: client.library.version,
			},
			group_properties: this._prop(STORED_GROUP_PROPERTIES_KEY),
			timezone: getTimezone(),
		};
		if (client.deviceId !== undefined) {
			data.$device_id = client.deviceId;
		}
		// A visitor carried from a cookieless visit (API.md §5.46): the visit sealed, or asked for.
		const carry = client.cookielessCarry;
		if (carry?.token) {
			data.cookieless_carry = carry.token;
		} else if (carry?.pending) {
			data.cookieless_carry = true;
		}
		if (options?.disableFlags || this._config.featureFlagsDisabled) {
			data.disable_flags = true;
		}
		const evaluationContexts = this._getValidEvaluationEnvironments();
		if (evaluationContexts.length) {
			data.evaluation_contexts = evaluationContexts;
		}
		const flagKeys = this._getValidFlagKeys();
		if (flagKeys !== undefined) {
			data.flag_keys = flagKeys;
		}

		// Plovent's forward version: v3's records, never PostHog's legacy `?v=2`.
		const path = "/flags/?v=3";
		const requestGeneration = this._requestGeneration;
		const completions = this._pendingReloads;
		this._pendingReloads = new Set();
		this._activeReloads = completions;
		this._requestInFlight = true;

		const requestAdditionalReload = (): void => {
			if (this._additionalReloadRequested) {
				this._additionalReloadRequested = false;
				this._callFlagsEndpoint();
			}
		};
		const handleResponse = (response: ApiResponse): void => {
			const json = (response.json ?? {}) as Partial<FlagsResponse>;
			const errorsLoading = response.statusCode !== 200;
			this._requestInFlight = false;
			if (requestGeneration !== this._requestGeneration) {
				requestAdditionalReload();
				return;
			}
			this._trackStatusZeroReachability(response.statusCode);
			if (!errorsLoading && !this._additionalReloadRequested) {
				this.$anon_distinct_id = undefined;
			}
			// The visit asked for comes back sealed, or not at all where it cannot be carried.
			if (!errorsLoading && data.cookieless_carry === true) {
				this._client?.setCookielessCarry?.(
					typeof json.cookielessCarry === "string" ? json.cookielessCarry : undefined,
				);
			}
			if (data.disable_flags && !this._additionalReloadRequested) {
				this._settleReloads(completions, "skipped");
				return;
			}
			this._flagsLoadedFromRemote = !errorsLoading;

			const flagErrors: string[] = [];
			if (response.error) {
				flagErrors.push(
					response.error instanceof Error && response.error.name === "AbortError"
						? FeatureFlagError.TIMEOUT
						: response.error instanceof Error
							? FeatureFlagError.CONNECTION_ERROR
							: FeatureFlagError.UNKNOWN_ERROR,
				);
			} else if (response.statusCode !== 200) {
				flagErrors.push(FeatureFlagError.apiError(response.statusCode));
			}
			if (json.errorsWhileComputingFlags) {
				flagErrors.push(FeatureFlagError.ERRORS_WHILE_COMPUTING);
			}
			const isQuotaLimited = !!json.quotaLimited?.includes(QuotaLimitedResource.FeatureFlags);
			if (isQuotaLimited) {
				flagErrors.push(FeatureFlagError.QUOTA_LIMITED);
			}
			this._set({ [PERSISTENCE_FEATURE_FLAG_ERRORS]: flagErrors });

			if (isQuotaLimited) {
				this._logger?.warn(
					"You have hit your feature flags quota limit, and will not be able to load feature flags until the quota is reset.",
				);
			} else if (!data.disable_flags) {
				this._receivedFeatureFlags(json, errorsLoading);
			}
			this._settleReloads(
				completions,
				data.disable_flags
					? "skipped"
					: flagErrors.length || !isRecordObject(json.flags)
						? "error"
						: "loaded",
			);
			requestAdditionalReload();
		};
		const handleError = (error: unknown): void => {
			this._requestInFlight = false;
			if (requestGeneration !== this._requestGeneration) {
				requestAdditionalReload();
				return;
			}
			this._set({ [PERSISTENCE_FEATURE_FLAG_ERRORS]: [FeatureFlagError.CONNECTION_ERROR] });
			this._logger?.error("Feature flag request failed", error);
			if (this._fallBackToPersistedFlags()) {
				this._fireFeatureFlagsCallbacks(true);
			}
			this._settleReloads(completions, "error");
			requestAdditionalReload();
		};

		// A transport failure resolves with `statusCode: 0` rather than rejecting, so the
		// retry decision lives on the success path; the catch only covers a throw from
		// `sendRequest` itself, which carries no status to classify and stays terminal.
		//
		// Retries are deliberately invisible to the rest of the class: `_requestInFlight`
		// stays true and neither `handleResponse` nor `handleError` runs until the last
		// attempt, so one logical reload still counts once towards the status-zero
		// circuit breaker and fires its callbacks once.
		let attemptsLeft = this._config.requestMaxRetries ?? 1;

		const shouldRetry = (): boolean =>
			attemptsLeft > 0 && requestGeneration === this._requestGeneration;

		const attempt = (): void => {
			if (
				requestGeneration !== this._requestGeneration ||
				!this._client ||
				this._config.remoteRequestsDisabled
			) {
				this._requestInFlight = false;
				this._settleReloads(completions, "skipped");
				requestAdditionalReload();
				return;
			}

			const retryLater = (): void => {
				attemptsLeft--;
				setTimeout(attempt, FLAGS_RETRY_DELAY_MS);
			};

			try {
				void client
					.sendRequest(path, {
						target: "flags",
						method: "POST",
						body: data,
						sentAt: "body",
						timeoutMs: this._config.requestTimeoutMs,
					})
					.then((response) => {
						if (isRetryableFlagsResponse(response) && shouldRetry()) {
							retryLater();
							return;
						}
						handleResponse(response);
					})
					.catch(handleError);
			} catch (error) {
				handleError(error);
			}
		};

		attempt();
	}

	private _hasStatusZeroCircuitBreakerTripped(): boolean {
		return isStatusZeroFailureCircuitBreakerTripped(
			this._consecutiveStatusZeroFailures,
			MAX_CONSECUTIVE_FLAGS_STATUS_ZERO_FAILURES,
		);
	}

	private _trackStatusZeroReachability(statusCode: number): void {
		this._consecutiveStatusZeroFailures = updateStatusZeroFailureCount(
			statusCode,
			this._consecutiveStatusZeroFailures,
			MAX_CONSECUTIVE_FLAGS_STATUS_ZERO_FAILURES,
			() =>
				this._logger?.warn(
					"Feature flag requests are failing before receiving an HTTP response; this can happen due to network issues, CORS, browser blocking, or ad blockers. Stopped refreshing feature flags; will try again when connectivity changes.",
				),
		);
	}

	/**
	 * A flag's value, and its exposure reported.
	 *
	 * By default this may answer from the flags kept from an earlier page if `/flags` has not
	 * answered yet. That reduces flicker, but a value can briefly be stale (e.g. a flag that
	 * was made inactive). `undefined` means no current evaluation is available for the key:
	 * an inactive flag is left out of `/flags`'s answer, so once it loads it has no value.
	 */
	getFeatureFlagValue(key: string, options: FlagReadOptions = {}): FlagValue | undefined {
		if (options.fresh && !this._flagsLoadedFromRemote) {
			return undefined;
		}
		if (!this._hasLoadedFlags && !(this.getFlags() && this.getFlags().length > 0)) {
			this._logger?.warn('getFeatureFlagValue for key "' + key + FLAG_TIMEOUT_MSG);
			return undefined;
		}
		// Check if cache is stale and trigger refresh if needed
		if (this._checkAndTriggerStaleRefresh()) {
			return undefined;
		}
		return this.getFeatureFlagResult(key, options)?.value;
	}

	/**
	 * A flag's result, and its exposure reported as `$feature_flag_called`
	 * unless `sendEvent` is false: once per flag and value (and per session
	 * with `deduplicateCallsPerSession`), as experiments count exposures.
	 */
	getFeatureFlagResult(key: string, options: FlagReadOptions = {}): FeatureFlagResult | undefined {
		if (options.fresh && !this._flagsLoadedFromRemote) {
			return undefined;
		}
		if (!this._hasLoadedFlags && !(this.getFlags() && this.getFlags().length > 0)) {
			this._logger?.warn('getFeatureFlagResult for key "' + key + FLAG_TIMEOUT_MSG);
			return undefined;
		}
		// Check if cache is stale and trigger refresh if needed
		if (this._checkAndTriggerStaleRefresh()) {
			return undefined;
		}

		const flagValues = this.getFlagValues();
		const flagExists = key in flagValues;
		const flagValue = flagValues[key];
		const flagDetails = this.getFlagsWithDetails()[key];
		const result = flagExists
			? resultOf(key, flagDetails ?? { key, value: flagValue ?? null })
			: undefined;
		const flagReportValue = reportKey(flagValue);
		const requestId = this._prop(PERSISTENCE_FEATURE_FLAG_REQUEST_ID) || undefined;
		const evaluatedAt = this._prop(PERSISTENCE_FEATURE_FLAG_EVALUATED_AT) || undefined;
		let flagCallReported: Record<string, string[]> = this._prop(FLAG_CALL_REPORTED) || {};

		let sessionIdToPersist: string | undefined;
		// When session-scoped dedup is enabled, reset the reported flags whenever the session changes.
		if (this._config.deduplicateCallsPerSession) {
			const currentSessionId = this._client?.session.sessionId;
			const storedSessionId = this._prop(FLAG_CALL_REPORTED_SESSION_ID);
			if (currentSessionId && currentSessionId !== storedSessionId) {
				flagCallReported = {};
				sessionIdToPersist = currentSessionId;
			}
		}

		// posthog-js's `send_event` is taken as `sendEvent`, which holds where both are given.
		if ((options.sendEvent ?? options.send_event) !== false) {
			if (!(key in flagCallReported) || !flagCallReported[key]!.includes(flagReportValue)) {
				if (Array.isArray(flagCallReported[key])) {
					flagCallReported[key]!.push(flagReportValue);
				} else {
					flagCallReported[key] = [flagReportValue];
				}
				this._set({
					[FLAG_CALL_REPORTED]: flagCallReported,
					...(sessionIdToPersist ? { [FLAG_CALL_REPORTED_SESSION_ID]: sessionIdToPersist } : {}),
				});

				const errors: string[] = [...(this._prop(PERSISTENCE_FEATURE_FLAG_ERRORS) ?? [])];
				if (flagValue === undefined) {
					errors.push(FeatureFlagError.FLAG_MISSING);
				}

				const bootstrapped = this._config.bootstrap?.featureFlags?.[key];
				const properties: Record<string, unknown> = {
					$feature_flag: key,
					$feature_flag_response: flagResponse(flagValue),
					$feature_flag_payload: result?.payload ?? null,
					$feature_flag_request_id: requestId,
					$feature_flag_evaluated_at: evaluatedAt,
					$feature_flag_bootstrapped_response:
						bootstrapped ?? this._config.bootstrap?.response?.flags?.[key]?.value ?? null,
					// If we haven't yet received a response from the /flags endpoint, we must have used the bootstrapped value
					$used_bootstrap_value: !this._flagsLoadedFromRemote,
				};

				const metadata = flagDetails?.metadata;
				if (metadata?.has_experiment !== undefined) {
					properties.$feature_flag_has_experiment = metadata.has_experiment;
				}

				if (metadata?.version !== undefined) {
					properties.$feature_flag_version = metadata.version;
				}

				const reason = flagDetails?.reason?.description ?? flagDetails?.reason?.code;
				if (reason) {
					properties.$feature_flag_reason = reason;
				}
				// The Rules v2 contract's own code, which Plovent's experiments read beside the description.
				if (flagDetails?.reason?.code) {
					properties.$feature_flag_reason_code = flagDetails.reason.code;
				}

				if (metadata?.id) {
					properties.$feature_flag_id = metadata.id;
				}
				// The contract's context, as the server's metadata has it: what decided the value.
				if (metadata?.config_version !== undefined) {
					properties.$feature_flag_config_version = metadata.config_version;
				}
				if (metadata?.config_version === 2) {
					if (metadata.rule_id !== undefined) {
						properties.$feature_flag_rule_id = metadata.rule_id;
					}
					if (metadata.rule_type !== undefined) {
						properties.$feature_flag_rule_type = metadata.rule_type;
					}
					if (metadata.holdout_id !== undefined) {
						properties.$feature_flag_holdout_id = metadata.holdout_id;
					}
				}
				if (metadata?.experiment_id !== undefined) {
					properties.$feature_flag_experiment_id = metadata.experiment_id;
				}
				if (metadata?.variant_key !== undefined) {
					properties.$feature_flag_variant = metadata.variant_key;
				}

				if (errors.length) {
					properties.$feature_flag_error = errors.join(",");
				}

				this._captureFeatureFlagCalled(properties);
			} else if (sessionIdToPersist) {
				this._set({
					[FLAG_CALL_REPORTED]: flagCallReported,
					[FLAG_CALL_REPORTED_SESSION_ID]: sessionIdToPersist,
				});
			}
		} else if (sessionIdToPersist) {
			this._set({
				[FLAG_CALL_REPORTED]: flagCallReported,
				[FLAG_CALL_REPORTED_SESSION_ID]: sessionIdToPersist,
			});
		}

		return result;
	}

	private _captureFeatureFlagCalled(properties: Record<string, unknown>): void {
		try {
			this._client?.capture("$feature_flag_called", properties);
		} catch (error) {
			this._logger?.error("Failed to capture feature flag call", error);
		}
	}

	/** A flag's payload, without reporting an exposure: see `FeatureFlagResult.payload`. */
	getFeatureFlagPayload(key: string): JsonType | undefined {
		return this.getFeatureFlagResult(key, { sendEvent: false })?.payload;
	}

	/**
	 * Whether a flag is on, and its exposure reported. A `false` result means the flag
	 * evaluated off; where the flag has no value, `defaultValue` if given, else `undefined`.
	 */
	isFeatureEnabled(key: string, options: IsEnabledOptions = {}): boolean | undefined {
		if (options.fresh && !this._flagsLoadedFromRemote) {
			return options.defaultValue;
		}
		if (!this._hasLoadedFlags && !(this.getFlags() && this.getFlags().length > 0)) {
			this._logger?.warn('isFeatureEnabled for key "' + key + FLAG_TIMEOUT_MSG);
			return options.defaultValue;
		}
		const flagValue = this.getFeatureFlagValue(key, options);
		return flagValue === undefined ? options.defaultValue : isEnabledValue(flagValue);
	}

	/**
	 * Told the flags when they load and whenever they change, and at once if
	 * they have loaded. Returns its unsubscription.
	 */
	onFeatureFlags(callback: FlagsHandler): () => void {
		this._handlers.push(callback);
		if (this._hasLoadedFlags) {
			// Isolate the callback so a user-provided handler that throws surfaces as a logged
			// error rather than propagating out of onFeatureFlags as an SDK error.
			try {
				callback(this.getAllFeatureFlags(), {});
			} catch (error) {
				this._logger?.error("Error while running feature flags callback", error);
			}
		}
		return () => {
			this._handlers = this._handlers.filter((handler) => handler !== callback);
		};
	}

	receivedFeatureFlags(response: Partial<FlagsResponse>, errorsLoading?: boolean): void {
		this._receivedFeatureFlags(response, errorsLoading);
	}

	private _receivedFeatureFlags(
		response: Partial<FlagsResponse>,
		errorsLoading?: boolean,
		options?: { persist?: boolean },
	): void {
		if (!this._client) {
			return;
		}
		this._hasLoadedFlags = true;

		const statePatch = parseFlagsResponse(response, this.getFlagsWithDetails());
		if (statePatch) {
			if (options?.persist === false) {
				const hasPersistedFlags = this._client.kv.get(ENABLED_FEATURE_FLAGS) !== undefined;
				this._bootstrapState = statePatch;
				// Keep bootstrapping durable on a first visit, but don't replace a prior remote snapshot.
				if (!hasPersistedFlags) {
					this._set(statePatch);
				}
			} else {
				this._clearBootstrapState();
				this._set(statePatch);
			}
		} else if (errorsLoading) {
			this._fallBackToPersistedFlags();
		}
		// Reset stale refresh flag when we successfully receive fresh flags
		if (!errorsLoading) {
			this._staleCacheRefreshTriggered = false;
		}
		this._fireFeatureFlagsCallbacks(errorsLoading);
	}

	_fireFeatureFlagsCallbacks(errorsLoading?: boolean): void {
		this._rebuildEventProperties();
		const results = this.getAllFeatureFlags();
		this._handlers.slice().forEach((handler) => {
			// Isolate each handler: one that throws must not break the callback chain
			// (preventing later handlers from firing) or surface as an SDK error.
			try {
				handler(results, errorsLoading === undefined ? {} : { errorsLoading });
			} catch (error) {
				this._logger?.error("Error while running feature flags callback", error);
			}
		});
	}

	/**
	 * Set override person properties for feature flags.
	 * This is used when dealing with new persons / where you don't want to wait for ingestion
	 * to update user properties.
	 */
	setPersonPropertiesForFlags(properties: Properties, reloadFeatureFlags = true): void {
		const existingProperties = this._prop(STORED_PERSON_PROPERTIES_KEY) || {};

		// If the caller passes { $set, $set_once }, split them apart so we can apply $set_once
		// semantics (skip keys that already exist). Otherwise treat all properties as $set for
		// backward compatibility with the public API.
		const propsToSet = (properties?.$set ||
			(!properties?.$set_once ? properties : {})) as Properties;
		const propsToSetOnce = properties?.$set_once as Properties | undefined;

		const setOnceProps: Properties = {};
		if (propsToSetOnce) {
			for (const key in propsToSetOnce) {
				if (Object.prototype.hasOwnProperty.call(propsToSetOnce, key)) {
					if (!(key in existingProperties)) {
						setOnceProps[key] = propsToSetOnce[key];
					}
				}
			}
		}

		this._set({
			[STORED_PERSON_PROPERTIES_KEY]: {
				...existingProperties,
				...setOnceProps,
				...propsToSet,
			},
		});
		if (reloadFeatureFlags) {
			this.reloadFeatureFlags();
		}
	}

	/**
	 * Remove override person properties used for feature flags.
	 * This is the counterpart to setPersonPropertiesForFlags, used when person properties
	 * are unset so flags re-evaluate without the removed values.
	 */
	unsetPersonPropertiesForFlags(propertyNames: string[], reloadFeatureFlags = true): void {
		const existingProperties = this._prop(STORED_PERSON_PROPERTIES_KEY) || {};

		const nextProperties: Properties = { ...existingProperties };
		propertyNames.forEach((name) => {
			delete nextProperties[name];
		});

		this._set({ [STORED_PERSON_PROPERTIES_KEY]: nextProperties });
		if (reloadFeatureFlags) {
			this.reloadFeatureFlags();
		}
	}

	resetPersonPropertiesForFlags(reloadFeatureFlags = true): void {
		this._remove(STORED_PERSON_PROPERTIES_KEY);
		if (reloadFeatureFlags) {
			this.reloadFeatureFlags();
		}
	}

	/**
	 * Set override group properties for feature flags.
	 * This is used when dealing with new groups / where you don't want to wait for ingestion
	 * to update properties.
	 * Takes in an object, the key of which is the group type.
	 * For example:
	 *     setGroupPropertiesForFlags({'organization': { name: 'CYZ', employees: '11' } })
	 */
	setGroupPropertiesForFlags(
		properties: { [type: string]: Properties },
		reloadFeatureFlags = true,
	): void {
		const existingProperties = (this._prop(STORED_GROUP_PROPERTIES_KEY) || {}) as Record<
			string,
			Properties
		>;
		const nextProperties: Record<string, Properties> = { ...existingProperties };
		for (const groupType of Object.keys(properties)) {
			nextProperties[groupType] = { ...existingProperties[groupType], ...properties[groupType] };
		}

		this._set({ [STORED_GROUP_PROPERTIES_KEY]: nextProperties });
		if (reloadFeatureFlags) {
			this.reloadFeatureFlags();
		}
	}

	resetGroupPropertiesForFlags(group_type?: string): void {
		if (group_type) {
			const existingProperties = this._prop(STORED_GROUP_PROPERTIES_KEY) || {};
			this._set({
				[STORED_GROUP_PROPERTIES_KEY]: { ...existingProperties, [group_type]: {} },
			});
		} else {
			this._remove(STORED_GROUP_PROPERTIES_KEY);
		}
	}

	reset(): void {
		this._requestGeneration++;
		this._settleReloads(this._pendingReloads, "cancelled");
		this._settleReloads(this._activeReloads, "cancelled");
		this._additionalReloadRequested = false;
		this._baseEventProperties = {};
		this._eventPropertiesWithFlagValues = {};
		this._bootstrapState = undefined;
		this._hasLoadedFlags = false;
		this._reloadingDisabled = false;
		this._flagsLoadedFromRemote = false;
		this.$anon_distinct_id = undefined;
		this._clearDebouncer();
		this._consecutiveStatusZeroFailures = 0;
	}
}
