/*
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 524cc47fa90e521e9c3fa65d09bba87c1b5c7e2a:
 * posthog-js packages/browser/src/extensions/replay/external/recording-strategies.ts.
 *
 * How a recorder decides a session's status: version 1, a sample rate and
 * URL, event and linked-flag triggers, all of them or any one; version 2,
 * trigger groups, each with its own conditions and its own sample, a session
 * recorded where any group's conditions match and its sample says so.
 *
 * Changed for Plovent: decisions are kept in the replay extension's own
 * storage, and the session's debugging properties set, through the
 * recorder's `TriggerHost`; events are watched through the client's
 * `onEvent`.
 */

import type { CapturedEventInfo, Disposable, Listener } from "../common/index.ts";
import type { ReplayConfig, StartReason } from "./config.ts";
import { decodeSamplingDecision, encodeSamplingDecision, sampleOnProperty } from "./sampling.ts";
import {
	AndTriggerMatching,
	allMatchSessionRecordingStatus,
	anyMatchSessionRecordingStatus,
	EVENT_TRIGGER_ACTIVATED_SESSION,
	type EventTriggerMatching,
	type LinkedFlagMatching,
	OrTriggerMatching,
	SDK_DEBUG_REPLAY_REMOTE_TRIGGER_MATCHING_CONFIG,
	TRIGGER_PENDING,
	type TriggerHost,
	type TriggerRecordingStatus,
	type TriggerStatusMatching,
	type TriggerType,
	URL_TRIGGER_ACTIVATED_SESSION,
	type URLTriggerMatching,
} from "./triggers.ts";

/** The extension storage keys of this session's sampling decision. */
export const SAMPLED_KEY = "sampled";
export const SAMPLE_RATE_KEY = "sample_rate";
/** The session that has recorded past the minimum duration, in strict mode. */
export const PAST_MINIMUM_DURATION_KEY = "past_minimum_duration";

export type ReportStarted = (reason: StartReason, payload?: Record<string, unknown>) => void;

/**
 * Shared context that strategies need to access from the recorder
 */
export interface RecordingStrategyContext {
	sessionId: string;
	isSampled: boolean | null;
	rrwebError: boolean;
	urlTriggerMatching: URLTriggerMatching;
	eventTriggerMatching: EventTriggerMatching;
	linkedFlagMatching: LinkedFlagMatching;
}

/**
 * Strategy interface for handling different recording trigger configurations
 */
export interface RecordingStrategy {
	/** Initialize the strategy with remote config */
	onRemoteConfig(config: ReplayConfig): void;
	/** Get the current recording status */
	getStatus(context: RecordingStrategyContext): TriggerRecordingStatus;
	/** Get the minimum duration for this session (if any) */
	getMinimumDuration(sessionId: string): number | null;
	/** Check URL triggers on each navigation */
	checkUrlTriggers(
		sessionId: string,
		onPause: () => void,
		onResume: () => void,
		onActivate: (triggerType: TriggerType, matchDetail?: string) => void,
	): void;
	/** Setup event trigger listeners */
	setupEventTriggerListeners(
		onEvent: Listener<CapturedEventInfo>,
		sessionId: string,
		onActivate: (triggerType: TriggerType, matchDetail?: string) => void,
	): Disposable | undefined;
	/** Make sampling decisions for the session */
	makeSamplingDecisions(sessionId: string): void;
	/**
	 * Ensure a sampling decision exists for this session, re-deciding from the strategy's own
	 * config when it is missing (e.g. wiped by a reset). No-op when sampling isn't configured.
	 */
	ensureSamplingDecision(sessionId: string): void;
	/** Called after the initial buffer flush (performance optimization hook) */
	onFlushComplete(): void;
	/** Clean up persistence keys for conditional recording */
	clearConditionalRecordingPersistence(): void;
	/** Update session properties with active trigger information */
	updateActiveTriggers(sessionId: string): void;
	/** Check if triggers are in pending state (waiting for activation) */
	hasPendingTriggers(sessionId: string): boolean;
	/** Describe trigger conditions that are currently waiting for activation without persisting debug state. */
	getPendingTriggerConditions(sessionId: string): string[];
	/** Stop and cleanup the strategy */
	stop(): void;
}

/**
 * V1 Strategy: Legacy trigger matching with global URL/Event/Flag triggers
 */
export class V1RecordingStrategy implements RecordingStrategy {
	private _triggerStatusMatcher: TriggerStatusMatching | undefined;
	private _removeEventTriggerCaptureHook: Disposable | undefined;
	private _sampleRate: number | null = null;
	private _recordingStatusFunction: typeof anyMatchSessionRecordingStatus =
		allMatchSessionRecordingStatus;

	constructor(
		private readonly _host: TriggerHost,
		private readonly _urlTriggerMatching: URLTriggerMatching,
		private readonly _eventTriggerMatching: EventTriggerMatching,
		private readonly _linkedFlagMatching: LinkedFlagMatching,
		private readonly _reportStarted: ReportStarted,
		private readonly _onTriggerActivated: () => void,
		// the recorder's config as it is now, which posthog-js reads from persistence each time
		private readonly _currentConfig: () => ReplayConfig | undefined = () => undefined,
		// the visitor's experiment arms, variant keys by flag, where the flags are known
		private readonly _variants: () => Record<string, string> | undefined = () => undefined,
	) {}

	/**
	 * Plovent's floor (API.md §5.8): whether the visitor is in an experiment
	 * arm the deployment still wants today's recordings of, so a session the
	 * sample rate left out is recorded all the same, whatever the arm's weight.
	 */
	private _inShortArm(): boolean {
		const short = this._currentConfig()?.shortArms ?? {};
		if (Object.keys(short).length === 0) return false;
		const variants = this._variants() ?? {};
		return Object.entries(variants).some(([flag, variant]) => short[flag]?.includes(variant));
	}

	onRemoteConfig(config: ReplayConfig): void {
		this._sampleRate = typeof config.sampleRate === "number" ? config.sampleRate : null;

		// Setup trigger matching strategy (AND vs OR)
		if (config.triggerMatchType === "any") {
			this._triggerStatusMatcher = new OrTriggerMatching([
				this._eventTriggerMatching,
				this._urlTriggerMatching,
			]);
			this._recordingStatusFunction = anyMatchSessionRecordingStatus;
		} else {
			// either the setting is "ALL" or we default to the most restrictive
			this._triggerStatusMatcher = new AndTriggerMatching([
				this._eventTriggerMatching,
				this._urlTriggerMatching,
			]);
			this._recordingStatusFunction = allMatchSessionRecordingStatus;
		}

		this._host.registerForSession({
			[SDK_DEBUG_REPLAY_REMOTE_TRIGGER_MATCHING_CONFIG]: config.triggerMatchType,
		});

		this._urlTriggerMatching.onConfig(config);
		this._eventTriggerMatching.onConfig(config);

		this._linkedFlagMatching.onConfig(config, (flag, variant) => {
			this._reportStarted("linked_flag_matched", { flag, variant });
			this._onTriggerActivated();
		});
	}

	getStatus(context: RecordingStrategyContext): TriggerRecordingStatus {
		return this._recordingStatusFunction({
			receivedFlags: true,
			isRecordingEnabled: true,
			isSampled: context.isSampled,
			rrwebError: context.rrwebError,
			urlTriggerMatching: context.urlTriggerMatching,
			eventTriggerMatching: context.eventTriggerMatching,
			linkedFlagMatching: context.linkedFlagMatching,
			sessionId: context.sessionId,
		});
	}

	getMinimumDuration(_sessionId: string): number | null {
		// V1: Minimum duration is global from config, doesn't need sessionId
		const duration = this._currentConfig()?.minimumDurationMs;
		return typeof duration === "number" ? duration : null;
	}

	checkUrlTriggers(
		sessionId: string,
		onPause: () => void,
		onResume: () => void,
		onActivate: (triggerType: TriggerType, matchDetail?: string) => void,
	): void {
		this._urlTriggerMatching.checkUrlTriggerConditions(onPause, onResume, onActivate, sessionId);
	}

	setupEventTriggerListeners(
		onEvent: Listener<CapturedEventInfo>,
		sessionId: string,
		onActivate: (triggerType: TriggerType, matchDetail?: string) => void,
	): Disposable | undefined {
		if (
			this._eventTriggerMatching._eventTriggers.length === 0 ||
			this._removeEventTriggerCaptureHook
		) {
			return undefined;
		}

		this._removeEventTriggerCaptureHook = onEvent((event) => {
			try {
				this._eventTriggerMatching.checkEventTriggerConditions(event.event, onActivate, sessionId);
			} catch (e) {
				this._host.logger.error("Could not activate event trigger", e);
			}
		});

		return this._removeEventTriggerCaptureHook;
	}

	makeSamplingDecisions(sessionId: string): void {
		const currentSampleRate = this._sampleRate;

		if (typeof currentSampleRate !== "number") {
			this._host.remove([SAMPLED_KEY, SAMPLE_RATE_KEY]);
			return;
		}

		const storedValue = this._host.get(SAMPLED_KEY);
		const storedSampleRate = this._host.get(SAMPLE_RATE_KEY);

		const storedIsSampled = decodeSamplingDecision(storedValue, sessionId);

		// Re-decide when the rate changed. An explicit override stores null as the rate.
		const sampleRateChanged =
			typeof storedSampleRate === "number" && storedSampleRate !== currentSampleRate;
		const makeDecision = sampleRateChanged || typeof storedIsSampled !== "boolean";
		let shouldSample = makeDecision
			? sampleOnProperty(sessionId, currentSampleRate)
			: (storedIsSampled as boolean);
		// Left out by the rate, kept for an arm short of its day's recordings: decided at a
		// page's start, so a recording starts whole, with its first snapshot.
		const floor = !shouldSample && this._inShortArm();
		if (floor) {
			shouldSample = true;
			this._reportStarted("experiment_arm");
		}

		if (makeDecision && !floor) {
			if (shouldSample) {
				this._reportStarted("sampled");
			} else {
				this._host.logger.warn(
					`Sample rate (${currentSampleRate}) has determined that this sessionId (${sessionId}) will not be sent to the server.`,
				);
			}
		}

		this._host.set({
			[SAMPLED_KEY]: encodeSamplingDecision(sessionId, shouldSample),
			[SAMPLE_RATE_KEY]:
				storedSampleRate === null && storedValue === sessionId ? null : currentSampleRate,
		});
	}

	ensureSamplingDecision(sessionId: string): void {
		if (typeof this._sampleRate !== "number") {
			return;
		}
		const storedValue = this._host.get(SAMPLED_KEY);
		if (typeof decodeSamplingDecision(storedValue, sessionId) !== "boolean") {
			this.makeSamplingDecisions(sessionId);
		}
	}

	onFlushComplete(): void {
		// V1 doesn't use this optimization
	}

	clearConditionalRecordingPersistence(): void {
		this._host.remove([
			EVENT_TRIGGER_ACTIVATED_SESSION,
			URL_TRIGGER_ACTIVATED_SESSION,
			SAMPLED_KEY,
			SAMPLE_RATE_KEY,
			PAST_MINIMUM_DURATION_KEY,
		]);
	}

	updateActiveTriggers(_sessionId: string): void {
		// V1 doesn't track active triggers in session properties
	}

	hasPendingTriggers(sessionId: string): boolean {
		return this._triggerStatusMatcher?.triggerStatus(sessionId) === TRIGGER_PENDING;
	}

	getPendingTriggerConditions(sessionId: string): string[] {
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

	stop(): void {
		this._removeEventTriggerCaptureHook?.dispose();
		this._removeEventTriggerCaptureHook = undefined;
		this._eventTriggerMatching.stop();
		this._urlTriggerMatching.stop();
		this._linkedFlagMatching.stop();
	}
}
