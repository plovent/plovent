/*
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 524cc47fa90e521e9c3fa65d09bba87c1b5c7e2a:
 * posthog-js packages/browser/src/extensions/replay/external/triggerMatching.ts,
 * and `matchTriggerPropertyFilters` from
 * packages/browser-common/src/utils/property-utils.ts.
 *
 * What starts a recording besides its sample: a URL visited, an event
 * captured, a flag on, each alone or all together (version 1), or groups of
 * them, each with its own sample (version 2, trigger groups).
 *
 * Changed for plovent: the matchers keep what they decided in the replay
 * extension's own storage, set the session's debugging properties, read the
 * page's URL, the flags and the person's properties through a `TriggerHost`
 * the recorder gives them, where posthog-js hands them its instance. A linked
 * flag kept as an object with a `key`, as PostHog's settings keep a trigger
 * group's, is read by that key too.
 */

import type { PropertyOperator } from "../errors/property-matching.ts";
import type { Logger } from "../common/index.ts";

export const DISABLED = "disabled";
export const SAMPLED = "sampled";
export const ACTIVE = "active";
export const BUFFERING = "buffering";
export const PAUSED = "paused";
export const RRWEB_ERROR = "rrweb_error";

const TRIGGER = "trigger";
export const TRIGGER_ACTIVATED = `${TRIGGER}_activated` as const;
export const TRIGGER_PENDING = `${TRIGGER}_pending` as const;
export const TRIGGER_DISABLED = `${TRIGGER}_${DISABLED}` as const;

/*
 * triggers can have one of three statuses:
 * - trigger_activated: the trigger met conditions to start recording
 * - trigger_pending: the trigger is present, but the conditions are not yet met
 * - trigger_disabled: the trigger is not present
 */
export type TriggerStatus =
	| typeof TRIGGER_ACTIVATED
	| typeof TRIGGER_PENDING
	| typeof TRIGGER_DISABLED;

/** What a recorder's matchers decide a session's status from. */
export type TriggerRecordingStatus =
	| typeof DISABLED
	| typeof SAMPLED
	| typeof ACTIVE
	| typeof BUFFERING
	| typeof PAUSED
	| typeof RRWEB_ERROR;

export type TriggerType = "url" | "event";

/** The extension storage keys of version 1's activations, and version 2's per group. */
export const URL_TRIGGER_ACTIVATED_SESSION = "url_trigger_activated_session";
export const EVENT_TRIGGER_ACTIVATED_SESSION = "event_trigger_activated_session";
export const GROUP_EVENT_TRIGGER_PREFIX = "group_event_trigger_";
export const GROUP_URL_TRIGGER_PREFIX = "group_url_trigger_";
export const GROUP_SAMPLING_PREFIX = "group_sampling_";

/** posthog-js's session properties, which events carry while they apply. */
export const SDK_DEBUG_REPLAY_URL_TRIGGER_STATUS = "$sdk_debug_replay_url_trigger_status";
export const SDK_DEBUG_REPLAY_EVENT_TRIGGER_STATUS = "$sdk_debug_replay_event_trigger_status";
export const SDK_DEBUG_REPLAY_LINKED_FLAG_TRIGGER_STATUS =
	"$sdk_debug_replay_linked_flag_trigger_status";
export const SDK_DEBUG_REPLAY_MATCHED_RECORDING_TRIGGER_GROUPS =
	"$sdk_debug_replay_matched_recording_trigger_groups";
export const SDK_DEBUG_REPLAY_PENDING_TRIGGER_CONDITIONS =
	"$sdk_debug_replay_pending_trigger_conditions";
export const SDK_DEBUG_REPLAY_REMOTE_TRIGGER_MATCHING_CONFIG =
	"$sdk_debug_replay_remote_trigger_matching_config";
export const SDK_DEBUG_REPLAY_TRIGGER_GROUPS_COUNT = "$sdk_debug_replay_trigger_groups_count";

/** A page, by a regular expression its URL matches. */
export interface UrlTrigger {
	url: string;
	matching: "regex";
	/** The regular expression's flags: plovent's, for a RegExp the integrator gave. */
	flags?: string;
}

/** Where a pattern's compiled RegExp is kept: its source, and its flags where it has some. */
const patternKey = (trigger: UrlTrigger): string =>
	trigger.flags ? `/${trigger.url}/${trigger.flags}` : trigger.url;

/** A linked flag with a variant: remote config's `{ flag, variant }`, or a setting's `{ key, variant }`. */
export type FlagVariant =
	| { flag: string; variant?: string | null }
	| { key: string; variant?: string | null };

export interface TriggerPropertyFilter {
	key: string;
	/** `person` for the person's properties; `event`, or anything else, for the event's. */
	type?: string | null;
	operator?: PropertyOperator | null;
	value?: string | number | boolean | (string | number | boolean)[] | null;
}

export interface EventTrigger {
	name: string;
	properties?: TriggerPropertyFilter[];
}

/** Version 2's trigger group: its own conditions, its own sample rate. */
export interface TriggerGroup {
	id: string;
	name?: string;
	sampleRate: number;
	minDurationMs?: number;
	conditions: {
		matchType?: "any" | "all";
		events?: EventTrigger[];
		urls?: UrlTrigger[];
		flag?: string | FlagVariant | null;
		properties?: TriggerPropertyFilter[];
	};
}

/** What the matchers read their triggers from. */
export interface TriggerConfig {
	urlTriggers?: readonly UrlTrigger[];
	urlBlocklist?: readonly UrlTrigger[];
	eventTriggers?: readonly string[];
	linkedFlag?: string | FlagVariant | null;
}

/** Each flag's value, as posthog-js's `onFeatureFlags` gives its variants: on or off, or a variant's key. */
export type FlagVariants = Record<string, string | boolean>;

/**
 * What the matchers need of the recorder: the replay extension's own
 * storage, the session's properties, the page's URL, the flags and the
 * person's properties.
 */
export interface TriggerHost {
	get(key: string): unknown;
	set(values: Record<string, unknown>): void;
	remove(keys: string[]): void;
	/** posthog-js's `register_for_session`: properties this session's events carry. */
	registerForSession(properties: Record<string, unknown>): void;
	/** The URL triggers and the blocklist match, the page's unless the integrator says. */
	currentUrl(): string | undefined;
	/** Told the flags whenever they load or change; returns its unsubscribe. */
	onFeatureFlags(callback: (variants: FlagVariants) => void): () => void;
	/** The person's properties as flags evaluate with them, for a trigger group's person conditions. */
	personProperties(): Record<string, unknown> | undefined;
	readonly logger: Logger;
}

const isObject = (value: unknown): value is Record<string, any> =>
	value !== null && typeof value === "object" && !Array.isArray(value);
const isNullish = (value: unknown): value is null | undefined =>
	value === null || value === undefined;

function persistedTriggerStatus(
	host: TriggerHost | undefined,
	triggerCount: number,
	groupId: string | undefined,
	groupPrefix: string,
	fallbackPersistenceKey: string,
	sessionId: string,
): TriggerStatus {
	if (triggerCount === 0) {
		return TRIGGER_DISABLED;
	}
	// V2: Use per-group persistence key if groupId is provided
	const persistenceKey = groupId ? groupPrefix + groupId : fallbackPersistenceKey;
	return host?.get(persistenceKey) === sessionId ? TRIGGER_ACTIVATED : TRIGGER_PENDING;
}

const compiled = (trigger: UrlTrigger): RegExp | undefined => {
	try {
		return new RegExp(trigger.url, trigger.flags);
	} catch {
		return undefined;
	}
};

// A pattern that does not compile matches nothing: posthog-js compiles it again, and throws, on every check.
function sessionRecordingUrlTriggerMatches(
	url: string,
	triggers: readonly UrlTrigger[],
	compiledRegexCache?: Map<string, RegExp>,
): boolean {
	return triggers.some((trigger) => {
		switch (trigger.matching) {
			case "regex": {
				const regex = compiledRegexCache
					? compiledRegexCache.get(patternKey(trigger))
					: compiled(trigger);
				return regex?.test(url) ?? false;
			}
			default:
				return false;
		}
	});
}

export interface TriggerStatusMatching {
	triggerStatus(sessionId: string): TriggerStatus;
	triggerStatusNoSideEffects(sessionId: string): TriggerStatus;
	stop(): void;
}

function orTriggerStatus(statuses: TriggerStatus[]): TriggerStatus {
	if (statuses.includes(TRIGGER_ACTIVATED)) {
		return TRIGGER_ACTIVATED;
	}
	if (statuses.includes(TRIGGER_PENDING)) {
		return TRIGGER_PENDING;
	}
	return TRIGGER_DISABLED;
}

function andTriggerStatus(statuses: TriggerStatus[]): TriggerStatus {
	const enabledStatuses = new Set(statuses);
	// trigger_disabled means no config
	enabledStatuses.delete(TRIGGER_DISABLED);
	switch (enabledStatuses.size) {
		case 0:
			return TRIGGER_DISABLED;
		case 1:
			return Array.from(enabledStatuses)[0] as TriggerStatus;
		default:
			return TRIGGER_PENDING;
	}
}

export class OrTriggerMatching implements TriggerStatusMatching {
	constructor(private readonly _matchers: TriggerStatusMatching[]) {}

	triggerStatus(sessionId: string): TriggerStatus {
		return orTriggerStatus(this._matchers.map((matcher) => matcher.triggerStatus(sessionId)));
	}

	triggerStatusNoSideEffects(sessionId: string): TriggerStatus {
		return orTriggerStatus(
			this._matchers.map((matcher) => matcher.triggerStatusNoSideEffects(sessionId)),
		);
	}

	stop(): void {
		this._matchers.forEach((m) => m.stop());
	}
}

export class AndTriggerMatching implements TriggerStatusMatching {
	constructor(private readonly _matchers: TriggerStatusMatching[]) {}

	triggerStatus(sessionId: string): TriggerStatus {
		return andTriggerStatus(this._matchers.map((matcher) => matcher.triggerStatus(sessionId)));
	}

	triggerStatusNoSideEffects(sessionId: string): TriggerStatus {
		return andTriggerStatus(
			this._matchers.map((matcher) => matcher.triggerStatusNoSideEffects(sessionId)),
		);
	}

	stop(): void {
		this._matchers.forEach((m) => m.stop());
	}
}

export class PendingTriggerMatching implements TriggerStatusMatching {
	triggerStatus(): TriggerStatus {
		return this.triggerStatusNoSideEffects();
	}

	triggerStatusNoSideEffects(): TriggerStatus {
		return TRIGGER_PENDING;
	}

	stop(): void {
		// no-op
	}
}

export class AlwaysActivatedTriggerMatching implements TriggerStatusMatching {
	triggerStatus(): TriggerStatus {
		return this.triggerStatusNoSideEffects();
	}

	triggerStatusNoSideEffects(): TriggerStatus {
		return TRIGGER_ACTIVATED;
	}

	stop(): void {
		// no-op
	}
}

export class URLTriggerMatching implements TriggerStatusMatching {
	_urlTriggers: readonly UrlTrigger[] = [];
	_urlBlocklist: readonly UrlTrigger[] = [];

	private readonly _compiledTriggerRegexes: Map<string, RegExp> = new Map();
	private readonly _compiledBlocklistRegexes: Map<string, RegExp> = new Map();

	private _lastCheckedUrl = "";
	// Optional group ID for V2 per-group persistence
	private readonly _groupId: string | undefined;

	urlBlocked = false;

	constructor(
		private readonly _host: TriggerHost,
		groupId?: string,
	) {
		this._groupId = groupId;
	}

	onConfig(config: TriggerConfig): void {
		this._urlTriggers = config?.urlTriggers || [];
		this._urlBlocklist = config?.urlBlocklist || [];
		this._compileRegexCache();
	}

	/**
	 * Compiles and caches RegExp objects from URL triggers and blocklist.
	 * This prevents recreating RegExp objects on every rrweb event
	 */
	private _compileRegexCache(): void {
		this._compiledTriggerRegexes.clear();
		this._compiledBlocklistRegexes.clear();

		for (const trigger of this._urlTriggers) {
			const key = patternKey(trigger);
			if (trigger.matching === "regex" && !this._compiledTriggerRegexes.has(key)) {
				try {
					this._compiledTriggerRegexes.set(key, new RegExp(trigger.url, trigger.flags));
				} catch (e) {
					this._host.logger.error("Invalid URL trigger regex pattern:", trigger.url, e);
				}
			}
		}

		for (const trigger of this._urlBlocklist) {
			const key = patternKey(trigger);
			if (trigger.matching === "regex" && !this._compiledBlocklistRegexes.has(key)) {
				try {
					this._compiledBlocklistRegexes.set(key, new RegExp(trigger.url, trigger.flags));
				} catch (e) {
					this._host.logger.error("Invalid URL blocklist regex pattern:", trigger.url, e);
				}
			}
		}
	}

	private _urlTriggerStatus(sessionId: string): TriggerStatus {
		return persistedTriggerStatus(
			this._host,
			this._urlTriggers.length,
			this._groupId,
			GROUP_URL_TRIGGER_PREFIX,
			URL_TRIGGER_ACTIVATED_SESSION,
			sessionId,
		);
	}

	triggerStatus(sessionId: string): TriggerStatus {
		const result = this.triggerStatusNoSideEffects(sessionId);
		this._host.registerForSession({ [SDK_DEBUG_REPLAY_URL_TRIGGER_STATUS]: result });
		return result;
	}

	/**
	 * Pure read of the trigger status. Unlike {@link triggerStatus} it does not write the debug
	 * session property, so a diagnostic that polls every leg (e.g. while buffering) can read it
	 * without adding a session property write per call.
	 */
	triggerStatusNoSideEffects(sessionId: string): TriggerStatus {
		return this._urlTriggerStatus(sessionId);
	}

	isCurrentUrlBlocked(): boolean {
		const url = this._host.currentUrl();
		if (!url) {
			return false;
		}
		try {
			return sessionRecordingUrlTriggerMatches(
				url,
				this._urlBlocklist,
				this._compiledBlocklistRegexes,
			);
		} catch {
			return true;
		}
	}

	/**
	 * Check URL blocklist and pause/resume recording accordingly
	 * This is separate from trigger checking and is used by both V1 and V2
	 *
	 * Performance optimization: Only checks when URL changes to avoid redundant regex matching
	 */
	checkUrlBlocklist(onPause: () => void, onResume: () => void): void {
		const url = this._host.currentUrl();
		if (!url) {
			return;
		}

		// Performance optimization: Skip if URL hasn't changed since last check
		if (url === this._lastCheckedUrl) {
			return;
		}
		this._lastCheckedUrl = url;

		// Note: DON'T set this.urlBlocked here - let the callbacks (_pauseRecording/_resumeRecording) set it
		const wasBlocked = this.urlBlocked;
		const isNowBlocked = sessionRecordingUrlTriggerMatches(
			url,
			this._urlBlocklist,
			this._compiledBlocklistRegexes,
		);

		if (wasBlocked && isNowBlocked) {
			return;
		}

		if (isNowBlocked && !wasBlocked) {
			onPause();
		} else if (!isNowBlocked && wasBlocked) {
			onResume();
		}
	}

	checkUrlTriggerConditions(
		onPause: () => void,
		onResume: () => void,
		onActivate: (triggerType: TriggerType, matchDetail?: string) => void,
		sessionId: string,
	): void {
		const url = this._host.currentUrl();
		if (!url) {
			return;
		}

		// Performance optimization: Skip if URL hasn't changed since last check
		// This prevents redundant checks on every rrweb event
		if (url === this._lastCheckedUrl) {
			return;
		}
		this._lastCheckedUrl = url;

		// Note: DON'T set this.urlBlocked here - let the callbacks (_pauseRecording/_resumeRecording) set it
		const wasBlocked = this.urlBlocked;
		const isNowBlocked = sessionRecordingUrlTriggerMatches(
			url,
			this._urlBlocklist,
			this._compiledBlocklistRegexes,
		);

		if (isNowBlocked && !wasBlocked) {
			onPause();
		} else if (!isNowBlocked && wasBlocked) {
			onResume();
		}

		// Check URL triggers
		const isActivated = this._urlTriggerStatus(sessionId) === TRIGGER_ACTIVATED;
		const urlMatches = sessionRecordingUrlTriggerMatches(
			url,
			this._urlTriggers,
			this._compiledTriggerRegexes,
		);

		if (!isActivated && urlMatches) {
			onActivate("url", url);
		}
	}

	stop(): void {
		this._lastCheckedUrl = "";
	}
}

/** A linked flag's key and the variant it wants, in either shape it comes in. */
function linkedFlagOf(linkedFlag: string | FlagVariant): { flag: string; variant: string | null } {
	if (typeof linkedFlag === "string") {
		return { flag: linkedFlag, variant: null };
	}
	const flag = "flag" in linkedFlag ? linkedFlag.flag : linkedFlag.key;
	return { flag, variant: linkedFlag.variant ?? null };
}

export class LinkedFlagMatching implements TriggerStatusMatching {
	linkedFlag: string | FlagVariant | null = null;
	linkedFlagSeen = false;
	private _flagListenerCleanup: () => void = () => {};

	constructor(private readonly _host: TriggerHost) {}

	triggerStatus(): TriggerStatus {
		const result = this.triggerStatusNoSideEffects();
		this._host.registerForSession({ [SDK_DEBUG_REPLAY_LINKED_FLAG_TRIGGER_STATUS]: result });
		return result;
	}

	// Pure read of the trigger status — see URLTriggerMatching.triggerStatusNoSideEffects.
	triggerStatusNoSideEffects(): TriggerStatus {
		let result: TriggerStatus = TRIGGER_PENDING;
		if (isNullish(this.linkedFlag)) {
			result = TRIGGER_DISABLED;
		}
		if (this.linkedFlagSeen) {
			result = TRIGGER_ACTIVATED;
		}
		return result;
	}

	onConfig(config: TriggerConfig, onStarted: (flag: string, variant: string | null) => void): void {
		this.linkedFlag = config?.linkedFlag || null;

		if (!isNullish(this.linkedFlag) && !this.linkedFlagSeen) {
			const { flag: linkedFlag, variant: linkedVariant } = linkedFlagOf(this.linkedFlag);
			this._flagListenerCleanup = this._host.onFeatureFlags((variants) => {
				const flagIsPresent = isObject(variants) && linkedFlag in variants;
				let linkedFlagMatches = false;
				if (flagIsPresent) {
					const variantForFlagKey = variants[linkedFlag];
					if (typeof variantForFlagKey === "boolean") {
						linkedFlagMatches = variantForFlagKey;
					} else if (linkedVariant) {
						linkedFlagMatches = variantForFlagKey === linkedVariant;
					} else {
						// then this is a variant flag and we want to match any string
						linkedFlagMatches = !!variantForFlagKey;
					}
				}
				// onFeatureFlags fires on every flag reload, so only report activation on the
				// inactive->active transition. Firing on every reload while the flag stays truthy
				// re-reports linked_flag_matched and (via onStarted -> _onTriggerActivated) restarts
				// the full-snapshot interval each time, which can postpone periodic full snapshots
				// indefinitely when flags reload more often than the full snapshot interval.
				const isNewActivation = linkedFlagMatches && !this.linkedFlagSeen;
				this.linkedFlagSeen = linkedFlagMatches;
				if (isNewActivation) {
					onStarted(linkedFlag, linkedVariant);
				}
			});
		}
	}

	stop(): void {
		this._flagListenerCleanup();
	}
}

export class EventTriggerMatching implements TriggerStatusMatching {
	_eventTriggers: readonly string[] = [];
	// Optional group ID for V2 per-group persistence
	private readonly _groupId: string | undefined;

	constructor(
		private readonly _host: TriggerHost,
		groupId?: string,
	) {
		this._groupId = groupId;
	}

	onConfig(config: TriggerConfig): void {
		this._eventTriggers = config?.eventTriggers || [];
	}

	private _eventTriggerStatus(sessionId: string): TriggerStatus {
		return persistedTriggerStatus(
			this._host,
			this._eventTriggers.length,
			this._groupId,
			GROUP_EVENT_TRIGGER_PREFIX,
			EVENT_TRIGGER_ACTIVATED_SESSION,
			sessionId,
		);
	}

	triggerStatus(sessionId: string): TriggerStatus {
		const result = this.triggerStatusNoSideEffects(sessionId);
		this._host.registerForSession({ [SDK_DEBUG_REPLAY_EVENT_TRIGGER_STATUS]: result });
		return result;
	}

	// Pure read of the trigger status — see URLTriggerMatching.triggerStatusNoSideEffects.
	triggerStatusNoSideEffects(sessionId: string): TriggerStatus {
		return this._eventTriggerStatus(sessionId);
	}

	checkEventTriggerConditions(
		eventName: string,
		onActivate: (triggerType: TriggerType, matchDetail?: string) => void,
		sessionId: string,
	): void {
		if (this._eventTriggers.length === 0) {
			return;
		}

		const isActivated = this._eventTriggerStatus(sessionId) === TRIGGER_ACTIVATED;
		const includes = this._eventTriggers.includes(eventName);
		if (!isActivated && includes) {
			onActivate("event", eventName);
		}
	}

	stop(): void {
		// no-op
	}
}

/** What a session's status is decided from, version 1. */
export interface RecordingTriggersStatus {
	readonly receivedFlags: boolean;
	readonly isRecordingEnabled: false | true | undefined;
	readonly isSampled: false | true | null | undefined;
	readonly rrwebError: boolean;
	readonly urlTriggerMatching: URLTriggerMatching;
	readonly eventTriggerMatching: EventTriggerMatching;
	readonly linkedFlagMatching: LinkedFlagMatching;
	readonly sessionId: string;
}

export function anyMatchSessionRecordingStatus(
	triggersStatus: RecordingTriggersStatus,
): TriggerRecordingStatus {
	if (triggersStatus.rrwebError) {
		return RRWEB_ERROR;
	}

	if (!triggersStatus.receivedFlags) {
		return BUFFERING;
	}

	if (!triggersStatus.isRecordingEnabled) {
		return DISABLED;
	}

	if (triggersStatus.urlTriggerMatching.urlBlocked) {
		return PAUSED;
	}

	const sampledActive = triggersStatus.isSampled === true;
	const triggerMatches = new OrTriggerMatching([
		triggersStatus.eventTriggerMatching,
		triggersStatus.urlTriggerMatching,
		triggersStatus.linkedFlagMatching,
	]).triggerStatus(triggersStatus.sessionId);

	if (sampledActive) {
		return SAMPLED;
	}

	if (triggerMatches === TRIGGER_ACTIVATED) {
		return ACTIVE;
	}

	if (triggerMatches === TRIGGER_PENDING) {
		// even if sampled active is false, we should still be buffering
		// since a pending trigger could override it
		return BUFFERING;
	}

	// if sampling is set and the session is already decided to not be sampled
	// then we should never be active
	if (triggersStatus.isSampled === false) {
		return DISABLED;
	}

	return ACTIVE;
}

export function allMatchSessionRecordingStatus(
	triggersStatus: RecordingTriggersStatus,
): TriggerRecordingStatus {
	if (triggersStatus.rrwebError) {
		return RRWEB_ERROR;
	}

	if (!triggersStatus.receivedFlags) {
		return BUFFERING;
	}

	if (!triggersStatus.isRecordingEnabled) {
		return DISABLED;
	}

	if (triggersStatus.urlTriggerMatching.urlBlocked) {
		return PAUSED;
	}

	const andTriggerMatch = new AndTriggerMatching([
		triggersStatus.eventTriggerMatching,
		triggersStatus.urlTriggerMatching,
		triggersStatus.linkedFlagMatching,
	]);
	const currentTriggerStatus = andTriggerMatch.triggerStatus(triggersStatus.sessionId);
	const hasTriggersConfigured = currentTriggerStatus !== TRIGGER_DISABLED;

	const hasSamplingConfigured = typeof triggersStatus.isSampled === "boolean";

	// posthog-js also answers DISABLED for triggers configured but disabled, which cannot be
	if (hasTriggersConfigured && currentTriggerStatus === TRIGGER_PENDING) {
		return BUFFERING;
	}

	// sampling can't ever cause buffering, it's always determined right away or not configured
	if (hasSamplingConfigured && !triggersStatus.isSampled) {
		return DISABLED;
	}

	// If sampling is configured and set to true, return sampled
	if (triggersStatus.isSampled === true) {
		return SAMPLED;
	}

	return ACTIVE;
}
