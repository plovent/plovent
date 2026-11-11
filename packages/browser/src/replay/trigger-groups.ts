/*
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 524cc47fa90e521e9c3fa65d09bba87c1b5c7e2a:
 * posthog-js packages/browser/src/extensions/replay/external/triggerMatching.ts
 * (`TriggerGroupMatching`, `triggerGroupsMatchSessionRecordingStatus`),
 * recording-strategies.ts (`V2TriggerGroupStrategy`), and
 * `matchTriggerPropertyFilters` from
 * packages/browser-common/src/utils/property-utils.ts.
 *
 * Version 2's trigger groups, each with its own conditions and its own sample:
 * a part of the recorder of its own (parts.ts), loaded only where remote config
 * sends trigger groups, so that a project without them never downloads it.
 *
 * Changed for Plovent: as triggers.ts and strategies.ts are. And a condition
 * on the browser, system or device (`$browser`, `$os`, `$device_type` and the
 * rest), which this client's events leave to the deployment to name, is
 * matched against this page's, worked out here only where one asks.
 */

import type {
	CapturedEventInfo,
	DeepReadonly,
	Disposable,
	Listener,
	Logger,
} from "../common/index.ts";
import { propertyComparisons } from "../errors/property-matching.ts";
import { getBrowserHints } from "../web/event-properties.ts";
import { globals } from "../web/globals.ts";
import { USER_AGENT_PROPERTIES, userAgentProperties } from "../web/user-agent-properties.ts";
import type { ReplayConfig } from "./config.ts";
import { sampleOnProperty } from "./sampling.ts";
import {
	PAST_MINIMUM_DURATION_KEY,
	type RecordingStrategy,
	type RecordingStrategyContext,
	type ReportStarted,
	SAMPLE_RATE_KEY,
	SAMPLED_KEY,
} from "./strategies.ts";
import {
	AlwaysActivatedTriggerMatching,
	AndTriggerMatching,
	BUFFERING,
	DISABLED,
	EventTriggerMatching,
	GROUP_EVENT_TRIGGER_PREFIX,
	GROUP_SAMPLING_PREFIX,
	GROUP_URL_TRIGGER_PREFIX,
	LinkedFlagMatching,
	OrTriggerMatching,
	PAUSED,
	type RecordingTriggersStatus,
	RRWEB_ERROR,
	SAMPLED,
	SDK_DEBUG_REPLAY_MATCHED_RECORDING_TRIGGER_GROUPS,
	SDK_DEBUG_REPLAY_REMOTE_TRIGGER_MATCHING_CONFIG,
	SDK_DEBUG_REPLAY_TRIGGER_GROUPS_COUNT,
	TRIGGER_ACTIVATED,
	TRIGGER_PENDING,
	type TriggerConfig,
	type TriggerGroup,
	type TriggerHost,
	type TriggerPropertyFilter,
	type TriggerRecordingStatus,
	type TriggerStatus,
	type TriggerStatusMatching,
	type TriggerType,
	URLTriggerMatching,
} from "./triggers.ts";

const isNullish = (value: unknown): value is null | undefined =>
	value === null || value === undefined;

/**
 * V2 Trigger Group Matching - manages a single trigger group with its own conditions
 */
export class TriggerGroupMatching implements TriggerStatusMatching {
	private readonly _urlTriggerMatching: URLTriggerMatching;
	private readonly _eventTriggerMatching: EventTriggerMatching;
	private readonly _linkedFlagMatching: LinkedFlagMatching;
	private readonly _combinedMatching: TriggerStatusMatching;
	readonly group: TriggerGroup;

	constructor(
		private readonly _host: TriggerHost,
		group: TriggerGroup,
		onFlagStarted: (flag: string, variant: string | null) => void,
	) {
		this.group = group;
		// V2: Pass groupId to child matchers for per-group persistence
		this._urlTriggerMatching = new URLTriggerMatching(_host, group.id);
		this._eventTriggerMatching = new EventTriggerMatching(_host, group.id);
		this._linkedFlagMatching = new LinkedFlagMatching(_host);

		// Check if all conditions are empty (no events, urls, or flags)
		const hasEvents = group.conditions.events && group.conditions.events.length > 0;
		const hasUrls = group.conditions.urls && group.conditions.urls.length > 0;
		const hasFlag = !!group.conditions.flag;

		if (!hasEvents && !hasUrls && !hasFlag) {
			// Empty conditions = trigger immediately on session start
			this._combinedMatching = new AlwaysActivatedTriggerMatching();
		} else {
			// V2: Events arrive as objects {name, properties?} from the server.
			// Extract just the names — property filter evaluation is handled by the strategy.
			const eventNames = (group.conditions.events || []).map((e) => e.name);

			// Convert group config to the format expected by the individual matchers
			const config: TriggerConfig = {
				urlTriggers: group.conditions.urls || [],
				eventTriggers: eventNames,
				linkedFlag: group.conditions.flag || null,
				urlBlocklist: [],
			};

			this._urlTriggerMatching.onConfig(config);
			this._eventTriggerMatching.onConfig(config);
			this._linkedFlagMatching.onConfig(config, onFlagStarted);

			// Combine matchers based on the group's matchType
			const matchers = [
				this._eventTriggerMatching,
				this._urlTriggerMatching,
				this._linkedFlagMatching,
			];
			this._combinedMatching =
				group.conditions.matchType === "any"
					? new OrTriggerMatching(matchers)
					: new AndTriggerMatching(matchers);
		}
	}

	triggerStatus(sessionId: string): TriggerStatus {
		return this._combinedMatching.triggerStatus(sessionId);
	}

	triggerStatusNoSideEffects(sessionId: string): TriggerStatus {
		return this._combinedMatching.triggerStatusNoSideEffects(sessionId);
	}

	getPendingTriggerConditions(sessionId: string): string[] {
		if (this.triggerStatusNoSideEffects(sessionId) !== TRIGGER_PENDING) {
			return [];
		}

		const legs = [
			{
				label: "URL condition not matched",
				status: this._urlTriggerMatching.triggerStatusNoSideEffects(sessionId),
			},
			{
				label: "event condition not matched",
				status: this._eventTriggerMatching.triggerStatusNoSideEffects(sessionId),
			},
			{
				label: "linked flag condition not matched",
				status: this._linkedFlagMatching.triggerStatusNoSideEffects(),
			},
		];
		return legs.filter(({ status }) => status === TRIGGER_PENDING).map(({ label }) => label);
	}

	checkEventTriggerConditions(
		eventName: string,
		onActivate: (triggerType: TriggerType, matchDetail?: string) => void,
		sessionId: string,
	): void {
		this._eventTriggerMatching.checkEventTriggerConditions(eventName, onActivate, sessionId);
	}

	checkUrlTriggerConditions(
		onPause: () => void,
		onResume: () => void,
		onActivate: (triggerType: TriggerType, matchDetail?: string) => void,
		sessionId: string,
	): void {
		this._urlTriggerMatching.checkUrlTriggerConditions(onPause, onResume, onActivate, sessionId);
	}

	/**
	 * V2: Activate this group's trigger and persist to group-specific key
	 * This prevents cross-group contamination and survives page reloads
	 */
	activateTrigger(triggerType: TriggerType, sessionId: string): void {
		const persistenceKey =
			triggerType === "url"
				? GROUP_URL_TRIGGER_PREFIX + this.group.id
				: GROUP_EVENT_TRIGGER_PREFIX + this.group.id;
		this._host.set({ [persistenceKey]: sessionId });
	}

	stop(): void {
		this._urlTriggerMatching.stop();
		this._eventTriggerMatching.stop();
		this._linkedFlagMatching.stop();
	}
}

/** And version 2's: its groups, and each one's sampling decision. */
export interface RecordingTriggersStatusV2 extends RecordingTriggersStatus {
	readonly triggerGroupMatchers: TriggerGroupMatching[];
	// group id -> sampled decision
	readonly triggerGroupSamplingResults: Map<string, boolean>;
	readonly minimumDuration: number | null;
}

/**
 * V2 Trigger Groups Status Matcher - implements union behavior:
 * 1. Evaluate ALL trigger groups
 * 2. For each matching group, check if its sample rate hits
 * 3. If ANY group's sample rate hits → record session
 */
export function triggerGroupsMatchSessionRecordingStatus(
	triggersStatus: RecordingTriggersStatusV2,
	logger?: Logger,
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

	// Check if any URL is blocked (url blocklist is global, not per-group)
	if (triggersStatus.urlTriggerMatching.urlBlocked) {
		return PAUSED;
	}

	const groupMatchers = triggersStatus.triggerGroupMatchers;
	const samplingResults = triggersStatus.triggerGroupSamplingResults;

	if (groupMatchers.length === 0) {
		// No V2 groups configured - should not happen, but treat as disabled
		return DISABLED;
	}

	// Evaluate all groups to determine overall status
	let anyGroupPending = false;
	let anyGroupSampled = false;

	for (const matcher of groupMatchers) {
		const groupStatus = matcher.triggerStatus(triggersStatus.sessionId);

		if (groupStatus === TRIGGER_ACTIVATED) {
			// Check if this group's sample rate hit
			const groupId = matcher.group.id;
			const samplingResult = samplingResults.get(groupId);

			if (samplingResult === undefined) {
				logger?.warn("[V2 Triggers] Group activated but no sampling decision found", { groupId });
			} else if (samplingResult) {
				anyGroupSampled = true;
			}
		} else if (groupStatus === TRIGGER_PENDING) {
			anyGroupPending = true;
		}
	}

	// Union behavior: if ANY group hit its sample rate, record
	if (anyGroupSampled) {
		return SAMPLED;
	}

	// If any group is pending, keep buffering
	if (anyGroupPending) {
		return BUFFERING;
	}

	// All groups are either disabled, conditions not met, or sampled out
	return DISABLED;
}

// Operators whose semantics mean "property is not X". When the property being
// filtered on is missing or null, these match — absence of the property
// satisfies a "not equal to X" check. This intentionally differs from the
// shared map-level matcher used by survey event filters.
const NEGATIVE_OPERATORS: ReadonlySet<string> = new Set(["is_not", "not_icontains", "not_regex"]);

/** The browser, system and device the deployment will name this page's events with. */
function browserHere(): Record<string, unknown> {
	const userAgent = globals.userAgent;
	const screen = globals.window?.screen;
	return userAgent
		? userAgentProperties(userAgent, getBrowserHints() ?? {}, {
				width: screen?.width,
				height: screen?.height,
			})
		: {};
}

/**
 * Evaluate trigger property filters (WHERE clauses) against event and person properties.
 * All filters must match (implicit AND). Returns true if no filters are present.
 */
export function matchTriggerPropertyFilters(
	filters: readonly TriggerPropertyFilter[] | undefined,
	eventProperties: Readonly<Record<string, unknown>> | undefined,
	personProperties: Readonly<Record<string, unknown>> | undefined,
): boolean {
	if (!filters || filters.length === 0) {
		return true;
	}

	let named: Record<string, unknown> | undefined;
	return filters.every((filter) => {
		const source = filter.type === "person" ? personProperties : eventProperties;
		let propertyValue = source?.[filter.key];
		// The browser, system and device are the deployment's to name: this page's, where a condition asks.
		if (
			propertyValue === undefined &&
			filter.type !== "person" &&
			USER_AGENT_PROPERTIES.has(filter.key)
		) {
			named ??= browserHere();
			propertyValue = named[filter.key];
		}
		const operator = filter.operator || "exact";

		// Missing or null property: for negative operators, absence counts as a
		// match (nothing can't equal EU, so "is_not EU" is satisfied). For
		// positive operators, we can't confirm a match without a value.
		if (isNullish(propertyValue)) {
			return NEGATIVE_OPERATORS.has(operator);
		}

		const comparisonFunction = propertyComparisons[operator];
		if (!comparisonFunction) {
			return false;
		}

		if (isNullish(filter.value)) {
			return false;
		}

		// Normalize filter value and property value to string arrays for comparison
		const targetValues = Array.isArray(filter.value)
			? filter.value.map(String)
			: [String(filter.value)];
		const actualValues = Array.isArray(propertyValue)
			? propertyValue.map(String)
			: [String(propertyValue)];

		return comparisonFunction(targetValues, actualValues);
	});
}

/**
 * V2 Strategy: Trigger groups with per-group sampling and union behavior
 */
export class V2TriggerGroupStrategy implements RecordingStrategy {
	private _triggerGroupMatchers: TriggerGroupMatching[] = [];
	private readonly _triggerGroupSamplingResults: Map<string, boolean> = new Map();
	private _hasCompletedInitialFlush = false;
	private _removeEventTriggerCaptureHook: Disposable | undefined;

	constructor(
		private readonly _host: TriggerHost,
		private readonly _urlTriggerMatching: URLTriggerMatching,
		private readonly _reportStarted: ReportStarted,
		private readonly _tryAddCustomEvent: (tag: string, payload: unknown) => void,
		private readonly _onTriggerActivated: (triggerType?: TriggerType) => void,
	) {}

	onRemoteConfig(config: ReplayConfig): void {
		if (!config.triggerGroups || config.triggerGroups.length === 0) {
			this._host.logger.warn("[V2Strategy] No trigger groups configured");
			return;
		}

		// Setup trigger group matchers
		this._setupTriggerGroups(config.triggerGroups);

		this._host.registerForSession({
			[SDK_DEBUG_REPLAY_REMOTE_TRIGGER_MATCHING_CONFIG]: "v2_trigger_groups",
			[SDK_DEBUG_REPLAY_TRIGGER_GROUPS_COUNT]: config.triggerGroups.length,
		});

		// V2 needs URL blocklist (but not URL triggers)
		this._urlTriggerMatching.onConfig({ urlBlocklist: config.urlBlocklist });
	}

	getStatus(context: RecordingStrategyContext): TriggerRecordingStatus {
		return triggerGroupsMatchSessionRecordingStatus(
			{
				receivedFlags: true,
				isRecordingEnabled: true,
				isSampled: context.isSampled,
				rrwebError: context.rrwebError,
				urlTriggerMatching: context.urlTriggerMatching,
				eventTriggerMatching: context.eventTriggerMatching,
				linkedFlagMatching: context.linkedFlagMatching,
				sessionId: context.sessionId,
				triggerGroupMatchers: this._triggerGroupMatchers,
				triggerGroupSamplingResults: this._triggerGroupSamplingResults,
				minimumDuration: this.getMinimumDuration(context.sessionId),
			},
			this._host.logger,
		);
	}

	getMinimumDuration(sessionId: string): number | null {
		let lowestDuration: number | null = null;

		for (const matcher of this._triggerGroupMatchers) {
			const groupStatus = matcher.triggerStatus(sessionId);

			// Only consider activated groups - pending groups haven't triggered yet
			if (groupStatus === "trigger_activated") {
				const groupDuration = matcher.group.minDurationMs;
				if (typeof groupDuration === "number") {
					if (lowestDuration === null || groupDuration < lowestDuration) {
						lowestDuration = groupDuration;
					}
				}
			}
		}

		return lowestDuration;
	}

	checkUrlTriggers(
		sessionId: string,
		onPause: () => void,
		onResume: () => void,
		_onActivate: (triggerType: TriggerType, matchDetail?: string) => void,
	): void {
		// V2 doesn't use the global onActivate callback - each group activates itself

		// Check URL blocklist (global, not per-group)
		this._urlTriggerMatching.checkUrlBlocklist(onPause, onResume);

		// Check URL triggers for each group
		for (const matcher of this._triggerGroupMatchers) {
			matcher.checkUrlTriggerConditions(
				onPause,
				onResume,
				(triggerType) => {
					// Check group-level property filters before activating
					if (!this._checkGroupLevelProperties(matcher, undefined)) {
						return;
					}

					matcher.activateTrigger(triggerType, sessionId);
					this.updateActiveTriggers(sessionId);
					this._onTriggerActivated(triggerType);
				},
				sessionId,
			);
		}
	}

	setupEventTriggerListeners(
		onEvent: Listener<CapturedEventInfo>,
		sessionId: string,
		_onActivate: (triggerType: TriggerType, matchDetail?: string) => void,
	): Disposable | undefined {
		// V2 doesn't use the global onActivate callback - each group activates itself

		this._removeEventTriggerCaptureHook = onEvent((event) => {
			// Performance optimization: Stop checking triggers after initial buffer flush
			if (this._hasCompletedInitialFlush) {
				this._host.logger.info("Stopping trigger checks - initial buffer flushed");
				this._removeEventTriggerCaptureHook?.dispose();
				this._removeEventTriggerCaptureHook = undefined;
				return;
			}

			try {
				// V2: Each group activates its own trigger with per-group persistence
				for (const matcher of this._triggerGroupMatchers) {
					matcher.checkEventTriggerConditions(
						event.event,
						(triggerType) => {
							const properties = event.properties as DeepReadonly<Record<string, unknown>>;
							// Check group-level property filters
							if (!this._checkGroupLevelProperties(matcher, properties)) {
								return;
							}

							// Check per-event property filters.
							// A group may contain multiple entries for the same event name with
							// different property filters — e.g. "purchase amount > 100" OR
							// "purchase by a VIP". Treat same-name entries as a disjunction:
							// activate if *any* matching clause's filters pass. An entry with no
							// properties is treated as an unconditional match (matching V1).
							const matchedTriggers = (matcher.group.conditions.events || []).filter(
								(t) => t.name === event.event,
							);
							const personProperties = this._host.personProperties();
							const anyMatched = matchedTriggers.some(
								(t) =>
									!t.properties ||
									t.properties.length === 0 ||
									matchTriggerPropertyFilters(t.properties, properties, personProperties),
							);
							if (!anyMatched) {
								return;
							}

							matcher.activateTrigger(triggerType, sessionId);
							this.updateActiveTriggers(sessionId);
							this._onTriggerActivated(triggerType);
						},
						sessionId,
					);
				}
			} catch (e) {
				this._host.logger.error("Could not activate event trigger for trigger groups", e);
			}
		});

		return this._removeEventTriggerCaptureHook;
	}

	makeSamplingDecisions(sessionId: string): void {
		for (const matcher of this._triggerGroupMatchers) {
			const group = matcher.group;
			const groupId = group.id;
			const sampleRate = group.sampleRate;

			// Check if we have a stored decision for this group
			const storageKey = GROUP_SAMPLING_PREFIX + groupId;
			const storedValue = this._host.get(storageKey);

			// The stored decision: its session ID, sample rate, and decision; anything else is none
			let storedDecision: boolean | null = null;
			let sessionChanged = false;
			let sampleRateChanged = false;

			if (storedValue !== null && typeof storedValue === "object") {
				const {
					sessionId: storedSessionId,
					sampleRate: storedSampleRate,
					sampled: storedSampled,
				} = storedValue as { sessionId?: unknown; sampleRate?: unknown; sampled?: unknown };
				sessionChanged = typeof storedSessionId === "string" && storedSessionId !== sessionId;
				sampleRateChanged = typeof storedSampleRate === "number" && storedSampleRate !== sampleRate;
				storedDecision =
					storedSessionId === sessionId &&
					typeof storedSampleRate === "number" &&
					storedSampleRate === sampleRate &&
					typeof storedSampled === "boolean"
						? storedSampled
						: null;
			}

			// Make new decision only if:
			// 1. No stored decision exists (storedDecision is null/undefined), OR
			// 2. Session changed (stored sessionId doesn't match current), OR
			// 3. Sample rate changed since the stored decision was made
			const makeDecision =
				sessionChanged || sampleRateChanged || typeof storedDecision !== "boolean";
			const shouldSample = makeDecision
				? sampleOnProperty(sessionId + groupId, sampleRate)
				: (storedDecision as boolean);

			if (makeDecision) {
				this._tryAddCustomEvent("triggerGroupSamplingDecisionMade", {
					group_id: groupId,
					group_name: group.name,
					sampleRate,
					isSampled: shouldSample,
				});
			}

			// Store the decision
			this._triggerGroupSamplingResults.set(groupId, shouldSample);
			this._host.set({ [storageKey]: { sessionId, sampleRate, sampled: shouldSample } });
		}

		// After all sampling decisions, register which groups are actively recording
		this.updateActiveTriggers(sessionId);
	}

	ensureSamplingDecision(_sessionId: string): void {
		// V2 sampling is per trigger group and safe by default — a missing group
		// decision reads as not sampled, so it can never leak an undecided flush
	}

	onFlushComplete(): void {
		this._hasCompletedInitialFlush = true;
	}

	clearConditionalRecordingPersistence(): void {
		const keys = [SAMPLED_KEY, SAMPLE_RATE_KEY, PAST_MINIMUM_DURATION_KEY];
		// V2: Clear per-group trigger keys
		for (const matcher of this._triggerGroupMatchers) {
			const groupId = matcher.group.id;
			keys.push(
				GROUP_EVENT_TRIGGER_PREFIX + groupId,
				GROUP_URL_TRIGGER_PREFIX + groupId,
				GROUP_SAMPLING_PREFIX + groupId,
			);
		}
		this._host.remove(keys);
	}

	updateActiveTriggers(sessionId: string): void {
		const recordingGroups: Array<{
			id: string;
			name: string | undefined;
			matched: boolean;
			sampled: boolean;
		}> = [];

		for (const matcher of this._triggerGroupMatchers) {
			const group = matcher.group;
			const groupId = group.id;
			const triggerStatus = matcher.triggerStatus(sessionId);
			const isMatched = triggerStatus === "trigger_activated";
			const isSampled = this._triggerGroupSamplingResults.get(groupId) === true;

			if (isMatched) {
				recordingGroups.push({ id: groupId, name: group.name, matched: true, sampled: isSampled });
			}
		}

		this._host.registerForSession({
			[SDK_DEBUG_REPLAY_MATCHED_RECORDING_TRIGGER_GROUPS]: recordingGroups,
		});
	}

	hasPendingTriggers(sessionId: string): boolean {
		// V2: Check if any group has pending triggers
		for (const matcher of this._triggerGroupMatchers) {
			if (matcher.triggerStatus(sessionId) === TRIGGER_PENDING) {
				return true;
			}
		}
		return false;
	}

	getPendingTriggerConditions(sessionId: string): string[] {
		return this._triggerGroupMatchers.flatMap((matcher) => {
			if (matcher.triggerStatusNoSideEffects(sessionId) !== TRIGGER_PENDING) {
				return [];
			}
			return matcher
				.getPendingTriggerConditions(sessionId)
				.map((condition) => `trigger group "${matcher.group.name}": ${condition}`);
		});
	}

	stop(): void {
		this._removeEventTriggerCaptureHook?.dispose();
		this._removeEventTriggerCaptureHook = undefined;
		this._triggerGroupMatchers.forEach((matcher) => matcher.stop());
		this._triggerGroupMatchers = [];
		this._triggerGroupSamplingResults.clear();
		this._urlTriggerMatching.stop();
	}

	private _checkGroupLevelProperties(
		matcher: TriggerGroupMatching,
		eventProperties: DeepReadonly<Record<string, unknown>> | undefined,
	): boolean {
		const groupProperties = matcher.group.conditions.properties;
		if (!groupProperties || groupProperties.length === 0) {
			return true;
		}
		return matchTriggerPropertyFilters(
			groupProperties,
			eventProperties,
			this._host.personProperties(),
		);
	}

	private _setupTriggerGroups(groups: readonly TriggerGroup[]): void {
		// Clean up existing matchers
		this._triggerGroupMatchers.forEach((matcher) => matcher.stop());
		this._triggerGroupMatchers = [];
		this._triggerGroupSamplingResults.clear();

		// Create a matcher for each group
		for (const group of groups) {
			const matcher = new TriggerGroupMatching(this._host, group, (flag, variant) => {
				this._reportStarted("linked_flag_matched", {
					flag,
					variant,
					group_id: group.id,
					group_name: group.name,
				});
				this._onTriggerActivated();
			});
			this._triggerGroupMatchers.push(matcher);
		}
	}
}
