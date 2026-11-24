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
 *   them, a bandit's weights version (`$feature_flag_weights_version`),
 *   and a bandit's contextual policy's version, allocation,
 *   propensity and context (`$feature_flag_policy_version`,
 *   `$feature_flag_allocation`, `$feature_flag_propensity`,
 *   `$feature_flag_context`). Its response is only a boolean or a non-empty
 *   string, as the contract's first event release has it: a number or an
 *   object is `true`, as PostHog's SDKs report one, and a flag without a
 *   value `false`.
 * - A server-rendered page's bootstrap applies only while the client is the
 *   visitor it was evaluated for (`FlagsBootstrap.distinctId`).
 * - What asks `/flags` and keeps the answer current, its retry, circuit
 *   breaker and refresh, is a module of its own (`remote.ts`).
 *   `@plovent/browser/flags` bundles it (`bundleRemote`); without it, as
 *   `@plovent/browser/on-demand`'s `flags`, this one imports it only once the
 *   page must ask: a page whose server evaluated its flags for this visitor
 *   reads them at once, and asks only when the visitor changes, a refresh
 *   falls due or the site asks it to.
 * - Not ported: early access features and survey flags (both parked on
 *   Plovent since 2026-10-08), client-side overrides (they serve PostHog's
 *   toolbar), remote config payloads, posthog-js's cross-tab persistence hook
 *   and its browser-v1 facade's reloading callbacks; nor its paused
 *   reloading, its `disable_flags` request and its unsetting of person
 *   properties for flags, which nothing here asks for.
 */

import { carryLinks } from "./links.ts";
import type { Client, Disposable } from "../common/index.ts";
import type { FlagsRemote } from "./remote.ts";
import {
	ENABLED_FEATURE_FLAGS,
	FeatureFlagError,
	type FeatureFlagsConfig,
	type FeatureFlagsConfigSource,
	type FeatureFlagsState,
	FLAG_CALL_REPORTED,
	FLAG_CALL_REPORTED_SESSION_ID,
	type FlagsHost,
	type FlagsLogger,
	isRecordObject,
	PERSISTENCE_ACTIVE_FEATURE_FLAGS,
	PERSISTENCE_FEATURE_FLAG_DETAILS,
	PERSISTENCE_FEATURE_FLAG_ERRORS,
	PERSISTENCE_FEATURE_FLAG_EVALUATED_AT,
	PERSISTENCE_FEATURE_FLAG_REQUEST_ID,
	PERSISTENCE_MINIMAL_FLAG_CALLED_EVENTS,
	type Properties,
	STORED_GROUP_PROPERTIES_KEY,
	STORED_PERSON_PROPERTIES_KEY,
	type StoredFlag,
} from "./stored.ts";
import type {
	FeatureFlagResult,
	FeatureFlagsReloadResult,
	FlagMetadata,
	FlagReadOptions,
	FlagReason,
	FlagRecord,
	FlagsResponse,
	FlagValue,
	IsEnabledOptions,
	JsonType,
} from "./types.ts";

export * from "./stored.ts";

/** Whether a value turns its flag on: any value but `false` and `null`. */
export const isEnabledValue = (value: FlagValue | undefined): boolean =>
	value !== false && value !== null && value !== undefined;

/** A value as text, for telling one reported value from another. */
const reportKey = (value: FlagValue | undefined): string =>
	typeof value === "object" && value !== null ? JSON.stringify(value) : String(value);

/** The day an exposure is counted in: the UTC date, `YYYY-MM-DD`. */
const reportDay = (at: number): string => new Date(at).toISOString().slice(0, 10);

/**
 * One exposure as kept in `$flag_call_reported`: `<day>|<feed version>|<value>`,
 * the feed version empty where the report names none. A value kept before
 * these were dated is no day's, and so counted again.
 */
const reportEntry = (day: string, feedVersion: string | undefined, value: string): string =>
	`${day}|${(feedVersion ?? "").replace(/\|/gu, "")}|${value}`;

/** A kept exposure's day, feed version and value; undefined for one kept before they were dated. */
const readEntry = (
	entry: string,
): { day: string; feedVersion: string; value: string } | undefined => {
	const match = /^(\d{4}-\d{2}-\d{2})\|([^|]*)\|/u.exec(entry);
	return match
		? {
				day: match[1] as string,
				feedVersion: match[2] as string,
				value: entry.slice(match[0].length),
			}
		: undefined;
};

/** The property an exposure names the flags feed that decided it by. */
export const FEED_VERSION_PROPERTY = "$feature_flag_feed_version";

/**
 * The property each event and recording batch names the visitor's experiment
 * arms by (`variantKeys`): flag to variant key, which ingest files heatmap
 * points and recordings under (API.md §5.17).
 */
export const FEATURE_VARIANTS_PROPERTY = "$feature_variants";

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
 * Where some flags failed (`errorsWhileComputingFlags`), or the answer left
 * some out (`partial`, a page's bootstrap its server could not finish), the
 * rest are laid over what was kept, so such a flag keeps its last value;
 * otherwise the answer replaces it. Nothing, where it is no v3 answer.
 */
export const parseFlagsResponse = (
	response: Partial<FlagsResponse>,
	currentFlagDetails: Record<string, StoredFlag> = {},
	partial = false,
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
	if (response.errorsWhileComputingFlags || partial) {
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

/**
 * The report of a read of flag `key` that gave `record`: `$feature_flag_called`'s
 * properties of the flag, its response and payload, and what decided it, as
 * the contract has them (the reason, its code, the rule, the experiment and
 * the variant). What a reader adds of its own (the request's id, when it was
 * evaluated, whether a bootstrap's value was used) is the reader's: a read
 * through the flags adds them here, and a page that rendered `record` from
 * its server's snapshot (`@plovent/vite`) its own. Plovent's.
 */
export const reportFlagCall = (
	key: string,
	record: FlagRecord | undefined,
): Record<string, unknown> => {
	const metadata = record?.metadata;
	const reason = record?.reason;
	const properties: Record<string, unknown> = {
		$feature_flag: key,
		$feature_flag_response: flagResponse(record?.value),
		$feature_flag_payload: (record && resultOf(key, record).payload) ?? null,
	};
	const add = (name: string, value: unknown): void => {
		if (value !== undefined) {
			properties[`$feature_flag_${name}`] = value;
		}
	};
	add("has_experiment", metadata?.has_experiment);
	add("version", metadata?.version);
	add("reason", (reason?.description ?? reason?.code) || undefined);
	// The Rules v2 contract's own code, which Plovent's experiments read beside the description.
	add("reason_code", reason?.code || undefined);
	add("id", metadata?.id || undefined);
	// The contract's context, as the server's metadata has it: what decided the value.
	add("config_version", metadata?.config_version);
	if (metadata?.config_version === 2) {
		add("rule_id", metadata.rule_id);
		add("rule_type", metadata.rule_type);
		add("holdout_id", metadata.holdout_id);
	}
	add("experiment_id", metadata?.experiment_id);
	add("variant", metadata?.variant_key);
	// A bandit's weights version, which its results read before the id's own time (Plovent's).
	add("weights_version", metadata?.weights_version);
	// A bandit's contextual policy's decision, which its training reads (Plovent's).
	const policy = metadata?.policy;
	if (policy) {
		add("policy_version", policy.version);
		add("allocation", policy.allocation);
		add("propensity", policy.propensity ?? undefined);
		add("context", policy.context);
	}
	return properties;
};

type FlagsHandler = (results: FeatureFlagResult[], context: { errorsLoading?: boolean }) => void;

/** The remote half, once one client on the page has loaded it. */
let remoteModule: typeof import("./remote.ts") | undefined;
let remoteLoading: Promise<typeof import("./remote.ts")> | undefined;
/** Load the remote half (`remote.ts`), once for the page. */
export const loadRemote = (): Promise<typeof import("./remote.ts")> =>
	(remoteLoading ??= import("./remote.ts").then((module) => (remoteModule = module)));
/** The remote half, bundled with the page by `@plovent/browser/flags`: there from the start. */
export const bundleRemote = (module: typeof import("./remote.ts")): void => {
	remoteModule = module;
	remoteLoading ??= Promise.resolve(module);
};

/** Something waiting for the remote half, and how it is told it never will: reset, or no remote half. */
interface Waiting {
	readonly use: (remote: FlagsRemote) => void;
	readonly cancel?: ((status: "cancelled" | "error") => void) | undefined;
}

export class FeatureFlagsCore implements FlagsHost {
	private _handlers: FlagsHandler[] = [];
	private _client: Client | undefined;
	private _initializingClient: Client | undefined;
	private _logger: FlagsLogger | undefined;
	private _dynamicProperties: Disposable | undefined;
	private _baseEventProperties: Record<string, unknown> = {};
	private _eventPropertiesWithFlagValues: Record<string, unknown> = {};
	// Bootstrap values are a transient view over the last durable flag snapshot.
	private _bootstrapState: FeatureFlagsState | undefined;
	/**
	 * Why the page's bootstrap, held now, is less than `/flags` would answer,
	 * so that `/flags` is asked behind it as the page starts: `partial`, the
	 * server that wrote it left flags out, and it stands over what was kept of
	 * them; `groups`, the visitor is in groups, which a server that knows them
	 * by their cookie does not.
	 */
	private _bootstrapLacks: "partial" | "groups" | undefined;
	private _hasLoadedFlags: boolean = false;
	private _flagsLoadedFromRemote: boolean = false;
	private _staleCacheRefreshTriggered: boolean = false;
	/** The remote half, once loaded; what waits for it meanwhile. */
	private _remote: FlagsRemote | undefined;
	private _waiting: Waiting[] = [];
	/** The first refresh, due before anything else loaded the remote half. */
	private _firstRefresh: ReturnType<typeof setTimeout> | undefined;
	private readonly _configSource: FeatureFlagsConfigSource;

	constructor(configSource: FeatureFlagsConfigSource) {
		this._configSource = configSource;
	}

	setup(client: Client): void | Promise<void> {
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
		this._dynamicProperties = client.registerDynamicEventProperties(() =>
			this._isCacheStale() ? this._baseEventProperties : this._eventPropertiesWithFlagValues,
		);
		this._rebuildEventProperties();
		this.initialize();
		// The refresh is the remote half's; until something loads it, its first is due from now.
		const interval = this.config.refreshIntervalMs;
		if (
			!this._remote &&
			!this.config.featureFlagsDisabled &&
			interval &&
			interval > 0 &&
			typeof document !== "undefined"
		) {
			const since = Date.now();
			this._firstRefresh = setTimeout(
				() => this._withRemote((remote) => remote.refreshSince(since)),
				interval,
			);
		}
	}

	dispose(): void {
		clearTimeout(this._firstRefresh);
		this._initializingClient = undefined;
		this._cancelWaiting("cancelled");
		this._remote?.dispose();
		this._remote = undefined;
		if (!this._client) {
			return;
		}
		this._dynamicProperties?.dispose();
		this._dynamicProperties = undefined;
		this._handlers = [];
		this._client = undefined;
	}

	/**
	 * The remote half, at once where it is loaded, else once it is; nothing,
	 * and false, before the client is set up or after it is disposed, or where
	 * flags are never asked for.
	 */
	private _withRemote(use: Waiting["use"], cancel?: Waiting["cancel"]): boolean {
		if (this._remote) {
			use(this._remote);
			return true;
		}
		if (!this._client || this.config.featureFlagsDisabled) {
			return false;
		}
		this._waiting.push({ use, cancel });
		if (remoteModule) {
			this._startRemote(remoteModule);
		} else if (this._waiting.length === 1) {
			loadRemote().then(
				(module) => this._startRemote(module),
				(error: unknown) => {
					this._logger?.error("Feature flags could not load", error);
					this._cancelWaiting("error");
				},
			);
		}
		return true;
	}

	private _startRemote(module: typeof import("./remote.ts")): void {
		if (this._remote || !this._client || !this._waiting.length) {
			return;
		}
		clearTimeout(this._firstRefresh);
		const remote = (this._remote = new module.FlagsRemote(this));
		for (const { use } of this._waiting.splice(0)) {
			use(remote);
		}
	}

	private _cancelWaiting(status: "cancelled" | "error"): void {
		for (const { cancel } of this._waiting.splice(0)) {
			cancel?.(status);
		}
	}

	get client(): Client | undefined {
		return this._client;
	}

	get logger(): FlagsLogger | undefined {
		return this._logger;
	}

	get config(): Readonly<FeatureFlagsConfig> {
		return this._configSource.get();
	}

	read<Key extends keyof FeatureFlagsState>(key: Key): FeatureFlagsState[Key] | undefined {
		if (this._bootstrapState && key in this._bootstrapState) {
			return this._bootstrapState[key];
		}
		return this._client?.kv.get<FeatureFlagsState[Key]>(key);
	}

	write(properties: FeatureFlagsState): void {
		this._persist(() => this._client?.kv.set(properties as Record<string, unknown>));
	}

	fromRemote(loaded: boolean): void {
		this._flagsLoadedFromRemote = loaded;
	}

	fallBack(): void {
		if (this._fallBackToPersistedFlags()) {
			this._fireFeatureFlagsCallbacks(true);
		}
	}

	private _fallBackToPersistedFlags(): boolean {
		// A partial bootstrap stands over what was kept already: there is nothing older to go back to.
		if (this._bootstrapLacks === "partial") {
			return false;
		}
		if (this._client?.kv.get(ENABLED_FEATURE_FLAGS) === undefined || !this._bootstrapState) {
			return false;
		}
		this._bootstrapState = undefined;
		return true;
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
			const value = this.read(key);
			if (value !== undefined) {
				common[key] = value;
			}
		}
		this._baseEventProperties = common;
		const withFlagValues = { ...common };
		const flags = this.read(ENABLED_FEATURE_FLAGS);
		if (flags) {
			for (const [key, value] of Object.entries(flags)) {
				withFlagValues[`$feature/${key}`] = value;
			}
			// Each flag an experiment split the visitor in, by its variant's key, where a
			// value alone cannot say (an object, a value shared): what a heatmap's point and
			// a recording are filed under by arm (API.md §5.17).
			withFlagValues[FEATURE_VARIANTS_PROPERTY] = this.variantKeys();
		}
		this._eventPropertiesWithFlagValues = withFlagValues;
	}

	/**
	 * Check if the feature flag cache is stale based on the configured TTL.
	 */
	private _isCacheStale(): boolean {
		const ttl = this.config.cacheTtlMs;
		if (!ttl || ttl <= 0) {
			return false;
		}
		const evaluatedAt = this.read(PERSISTENCE_FEATURE_FLAG_EVALUATED_AT);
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
		if (!this._staleCacheRefreshTriggered && !this._remote?.inFlight) {
			this._staleCacheRefreshTriggered = true;
			this._logger?.warn("Feature flag cache is stale, triggering refresh...");
			this.reloadFeatureFlags();
		}
		return true;
	}

	/**
	 * The page's bootstrap, where it was evaluated for this visitor: held over
	 * what was kept, without replacing it, until `/flags` answers. A server's
	 * answer that is not the whole one (`partial`), or that could not know the
	 * visitor's groups, is noted, for `/flags` to be asked behind it
	 * (`ensureFlagsLoaded`).
	 */
	initialize(): void {
		const bootstrap = this.config.bootstrap ?? {};
		const evaluatedFor = bootstrap.distinctId;
		if (evaluatedFor !== undefined && evaluatedFor !== this._client?.distinctId) {
			return;
		}
		const response = bootstrap.response;
		if (response && isRecordObject((response as { flags?: unknown }).flags)) {
			const partial = bootstrap.partial === true;
			this._receivedFeatureFlags(response, undefined, { persist: false, partial });
			// The routes the site's server decided its links carry (API.md §5.62), carried on from here.
			const links = (response as { links?: unknown }).links;
			if (isRecordObject(links) && this._client?.carriesLinks === true) carryLinks(links);
			this._bootstrapLacks = partial
				? "partial"
				: Object.keys(this._client?.groups ?? {}).length > 0
					? "groups"
					: undefined;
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
			? (this.read(PERSISTENCE_FEATURE_FLAG_DETAILS) ?? {})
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

	/** The flags' values, those a preview link shows laid over (`FlagsBootstrap.preview`). */
	getFlagValues(): Record<string, FlagValue> {
		const values = this.read(ENABLED_FEATURE_FLAGS) ?? {};
		const preview = this._preview();
		if (!preview) return values;
		const shown: Record<string, FlagValue> = { ...values };
		for (const [key, flag] of Object.entries(preview)) shown[key] = flag.value;
		return shown;
	}

	/**
	 * Each flag an experiment split the visitor in, at its variant's key (its
	 * record's `variant_key`): `$feature_variants`, on every event and every
	 * recording's batch. A holdout, a rollout's miss or a plain flag has none.
	 */
	variantKeys(): Record<string, string> {
		const keys: Record<string, string> = {};
		for (const [key, flag] of Object.entries(this.read(PERSISTENCE_FEATURE_FLAG_DETAILS) ?? {})) {
			const variant = flag?.metadata?.variant_key;
			if (typeof variant === "string" && variant !== "") keys[key] = variant;
		}
		return keys;
	}

	/** The flags' records, those a preview link shows laid over (`FlagsBootstrap.preview`). */
	getFlagsWithDetails(): Record<string, StoredFlag> {
		const kept = this._keptFlagsWithDetails();
		const preview = this._preview();
		return preview ? { ...kept, ...preview } : kept;
	}

	/** The flags' records as kept: what an answer laid over the kept ones is merged with, never a preview's. */
	private _keptFlagsWithDetails(): Record<string, StoredFlag> {
		const details = this.read(PERSISTENCE_FEATURE_FLAG_DETAILS);
		if (details) {
			return details;
		}
		// Values kept without their records: each is its own record.
		return Object.fromEntries(
			Object.entries(this.read(ENABLED_FEATURE_FLAGS) ?? {}).map(([key, value]) => [
				key,
				{ key, value },
			]),
		);
	}

	/**
	 * The flags a preview link shows this page, as its server wrote them
	 * (`FlagsBootstrap.preview`, `@plovent/worker`): laid over what is kept and
	 * whatever `/flags` answers, for as long as the page lives, so the variant
	 * holds; never kept, so never on an event's `$feature/…` nor on a later
	 * page; and never reported. Undefined where there are none.
	 */
	private _preview(): Record<string, StoredFlag> | undefined {
		const preview = this.config.bootstrap?.preview;
		if (!isRecordObject(preview)) return undefined;
		let shown: Record<string, StoredFlag> | undefined;
		for (const [key, record] of Object.entries(preview)) {
			const stored = storedFlagOf(key, record);
			if (stored) (shown ??= {})[key] = stored;
		}
		return shown;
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
		this._withRemote((remote) => remote.reload());
	}

	/** Await the next requested evaluation, rather than cached or locally injected flag changes. */
	reloadFeatureFlagsAsync(): Promise<FeatureFlagsReloadResult> {
		return new Promise((resolve) => {
			const waiting = this._withRemote(
				(remote) => void remote.reloadAsync().then(resolve),
				(status) => resolve({ status }),
			);
			if (!waiting) {
				resolve({ status: "skipped" });
			}
		});
	}

	ensureFlagsLoaded(): void {
		if (!this._hasLoadedFlags) {
			this._withRemote((remote) => remote.ensureLoaded());
		} else if (this._bootstrapLacks && !this._flagsLoadedFromRemote) {
			// The page starts with its bootstrap, which is not the whole answer: `/flags` is asked
			// behind it, and what it answers laid over.
			this.reloadFeatureFlags();
		}
	}

	setAnonymousDistinctId(anonDistinctId: string | undefined): void {
		this._withRemote((remote) => remote.setAnonymousDistinctId(anonDistinctId));
	}

	resetFlagCallReported(): void {
		this._remove(FLAG_CALL_REPORTED);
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
		return this.getFeatureFlagResult(key, options)?.value;
	}

	/**
	 * A flag's result, and its exposure reported as `$feature_flag_called`
	 * unless `sendEvent` is false: once per flag and value (and per session
	 * with `deduplicateCallsPerSession`), as experiments count exposures.
	 */
	getFeatureFlagResult(key: string, options: FlagReadOptions = {}): FeatureFlagResult | undefined {
		// A flag a preview link shows is read as shown, and never reported: no one was split.
		if (this._preview()?.[key]) options = { ...options, sendEvent: false };

		if (options.fresh && !this._flagsLoadedFromRemote) {
			return undefined;
		}
		if (!this._hasLoadedFlags && !this.getFlags().length) {
			this._logger?.warn(`Feature flag "${key}" read before flags loaded`);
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
		// posthog-js's `send_event` is taken as `sendEvent`, which holds where both are given.
		const send = (options.sendEvent ?? options.send_event) !== false;
		if (this._claimReport(key, flagValue, undefined, send)) {
			this._captureFeatureFlagCalled(key, flagValue, flagDetails);
		}
		return result;
	}

	/**
	 * Whether an exposure of `key` at `value` is still to be reported, kept
	 * as reported where it is (`claim`): once a visitor, flag and value a
	 * day, and per feed version where the report names one (a page rendered
	 * by its server from the deployment's local feed, `reportShown`); a read
	 * through these flags names none, and is counted with whatever was
	 * reported of the value that day, and the other way round, so the two
	 * never count one exposure twice. A day's are kept, the days before
	 * dropped; with `deduplicateCallsPerSession`, a session's.
	 */
	private _claimReport(
		key: string,
		value: FlagValue | undefined,
		feedVersion: string | undefined,
		claim: boolean,
	): boolean {
		const day = reportDay(Date.now());
		const reported = this.read(FLAG_CALL_REPORTED);
		let flagCallReported: Record<string, string[]> = {};
		let changed = false;
		for (const [flag, entries] of Object.entries(reported ?? {})) {
			const kept = Array.isArray(entries)
				? entries.filter((entry) => readEntry(entry)?.day === day)
				: [];
			if (kept.length !== (Array.isArray(entries) ? entries.length : -1)) changed = true;
			if (kept.length > 0) flagCallReported[flag] = kept;
		}

		let sessionIdToPersist: string | undefined;
		// When session-scoped dedup is enabled, reset the reported flags whenever the session changes.
		if (this.config.deduplicateCallsPerSession) {
			const currentSessionId = this._client?.session.sessionId;
			if (currentSessionId && currentSessionId !== this.read(FLAG_CALL_REPORTED_SESSION_ID)) {
				flagCallReported = {};
				changed = true;
				sessionIdToPersist = currentSessionId;
			}
		}

		const valueKey = reportKey(value);
		const seen = flagCallReported[key] ?? [];
		const counted = seen.some((entry) => {
			const read = readEntry(entry);
			return (
				read !== undefined &&
				read.value === valueKey &&
				(read.feedVersion === "" || !feedVersion || read.feedVersion === feedVersion)
			);
		});
		const report = claim && !counted;
		if (report) {
			flagCallReported[key] = [...seen, reportEntry(day, feedVersion, valueKey)];
			changed = true;
		}
		if (changed || sessionIdToPersist) {
			this.write({
				[FLAG_CALL_REPORTED]: flagCallReported,
				...(sessionIdToPersist ? { [FLAG_CALL_REPORTED_SESSION_ID]: sessionIdToPersist } : {}),
			});
		}
		return report;
	}

	/**
	 * A variant the page was rendered with on its server reported as shown:
	 * `$feature_flag_called` from `record`, the decision the page's snapshot
	 * holds, with `properties` added (the snapshot's own, and the feed's
	 * version, `$feature_flag_feed_version`). Counted with the reads' own
	 * reports (`_claimReport`): once a visitor, flag, value and feed version a
	 * day. Whether it was reported.
	 */
	reportShown(key: string, record: FlagRecord, properties: Properties = {}): boolean {
		// A flag a preview link shows is no one's exposure: no one was split.
		if (this._preview()?.[key] || record.reason?.code === "preview") return false;
		const feedVersion = properties[FEED_VERSION_PROPERTY];
		if (
			!this._claimReport(
				key,
				record.value,
				typeof feedVersion === "string" && feedVersion !== "" ? feedVersion : undefined,
				true,
			)
		) {
			return false;
		}
		try {
			this._client?.capture("$feature_flag_called", {
				...reportFlagCall(key, record),
				...properties,
			});
		} catch (error) {
			this._logger?.error("Failed to capture feature flag call", error);
		}
		return true;
	}

	/** `$feature_flag_called`: the flag, its value, and what decided it, as the contract has them. */
	private _captureFeatureFlagCalled(
		key: string,
		flagValue: FlagValue | undefined,
		flagDetails: StoredFlag | undefined,
	): void {
		const errors: string[] = [...(this.read(PERSISTENCE_FEATURE_FLAG_ERRORS) ?? [])];
		if (flagValue === undefined) {
			errors.push(FeatureFlagError.FLAG_MISSING);
		}
		const bootstrap = this.config.bootstrap;
		// The flag's record holds its value: the values kept are the records', one for one.
		const properties = reportFlagCall(key, flagDetails);
		properties.$feature_flag_request_id =
			this.read(PERSISTENCE_FEATURE_FLAG_REQUEST_ID) || undefined;
		properties.$feature_flag_evaluated_at =
			this.read(PERSISTENCE_FEATURE_FLAG_EVALUATED_AT) || undefined;
		properties.$feature_flag_bootstrapped_response =
			bootstrap?.featureFlags?.[key] ?? bootstrap?.response?.flags?.[key]?.value ?? null;
		// If we haven't yet received a response from the /flags endpoint, we must have used the bootstrapped value
		properties.$used_bootstrap_value = !this._flagsLoadedFromRemote;
		if (errors.length) {
			properties.$feature_flag_error = errors.join(",");
		}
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
		const result = this.getFeatureFlagResult(key, options);
		return result === undefined ? options.defaultValue : result.enabled;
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
		options?: { persist?: boolean; partial?: boolean },
	): void {
		if (!this._client) {
			return;
		}
		this._hasLoadedFlags = true;

		const statePatch = parseFlagsResponse(response, this._keptFlagsWithDetails(), options?.partial);
		if (statePatch) {
			if (options?.persist === false) {
				const hasPersistedFlags = this._client.kv.get(ENABLED_FEATURE_FLAGS) !== undefined;
				this._bootstrapState = statePatch;
				// Keep bootstrapping durable on a first visit, but don't replace a prior remote snapshot.
				if (!hasPersistedFlags) {
					this.write(statePatch);
				}
			} else {
				this._bootstrapState = undefined;
				this._bootstrapLacks = undefined;
				this.write(statePatch);
			}
		} else if (errorsLoading) {
			this._fallBackToPersistedFlags();
		}
		// Reset stale refresh flag when we successfully receive fresh flags
		if (!errorsLoading) {
			this._staleCacheRefreshTriggered = false;
		}
		// A router's visit tagged by an ad that landed off its pages (§5.62): said once, as its call,
		// for the router's match report; no page reads a flag whose slot it does not render.
		for (const [key, record] of Object.entries(this.getFlagsWithDetails())) {
			if (record.reason?.code === "url_expanded") this.reportShown(key, record as FlagRecord);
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
		const existingProperties = this.read(STORED_PERSON_PROPERTIES_KEY) || {};

		// If the caller passes { $set, $set_once }, split them apart so we can apply $set_once
		// semantics (skip keys that already exist). Otherwise treat all properties as $set for
		// backward compatibility with the public API.
		const propsToSet = (properties?.$set ||
			(!properties?.$set_once ? properties : {})) as Properties;
		const propsToSetOnce = properties?.$set_once as Properties | undefined;

		const setOnceProps: Properties = {};
		for (const key in propsToSetOnce) {
			if (
				Object.prototype.hasOwnProperty.call(propsToSetOnce, key) &&
				!(key in existingProperties)
			) {
				setOnceProps[key] = propsToSetOnce[key];
			}
		}

		this.write({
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
		const existingProperties = this.read(STORED_GROUP_PROPERTIES_KEY) || {};
		const nextProperties: Record<string, Properties> = { ...existingProperties };
		for (const groupType of Object.keys(properties)) {
			nextProperties[groupType] = { ...existingProperties[groupType], ...properties[groupType] };
		}

		this.write({ [STORED_GROUP_PROPERTIES_KEY]: nextProperties });
		if (reloadFeatureFlags) {
			this.reloadFeatureFlags();
		}
	}

	resetGroupPropertiesForFlags(group_type?: string): void {
		if (group_type) {
			const existingProperties = this.read(STORED_GROUP_PROPERTIES_KEY) || {};
			this.write({
				[STORED_GROUP_PROPERTIES_KEY]: { ...existingProperties, [group_type]: {} },
			});
		} else {
			this._remove(STORED_GROUP_PROPERTIES_KEY);
		}
	}

	reset(): void {
		this._cancelWaiting("cancelled");
		this._remote?.reset();
		this._baseEventProperties = {};
		this._eventPropertiesWithFlagValues = {};
		this._bootstrapState = undefined;
		this._bootstrapLacks = undefined;
		this._hasLoadedFlags = false;
		this._flagsLoadedFromRemote = false;
	}
}
