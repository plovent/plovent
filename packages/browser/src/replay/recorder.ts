/*
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 524cc47fa90e521e9c3fa65d09bba87c1b5c7e2a:
 * posthog-js packages/browser/src/extensions/replay/external/lazy-loaded-session-recorder.ts
 * (`LazyLoadedSessionRecording`); its strategies and triggers are in
 * strategies.ts and triggers.ts. Recording itself is upstream rrweb 2.1 (MIT,
 * (c) rrweb contributors).
 *
 * This is the recorder chunk: the replay entry loads it with a dynamic import
 * once a session is to be recorded, so that a page pays for rrweb only then.
 *
 * Changed for Plovent:
 * - It drives `@plovent/browser`'s extension client rather than a posthog-js
 *   instance: the session comes from the client, a user's input in a
 *   recording counts as activity through the client's `touchSession`, small
 *   state (sampling and trigger decisions, the session's properties) is kept
 *   in the extension's own storage, a linked flag is read from the flags
 *   extension, and batches go to `/s/` through the client's transport
 *   (upload.ts), not through `capture`, which sends Capture V1.
 * - Upstream rrweb in place of PostHog's fork, and so none of the fork's own
 *   options (`maskAllElementAttributes`, `inlineStylesheetBudgetRules`, its
 *   snapshot cost readings).
 * - What a page sends as it goes is gzipped with fflate, and what does not
 *   fit the browser's budget for it is parked for the next page in the tab,
 *   as a buffer the minimum duration holds is.
 * - Canvases are recorded with upstream rrweb's own canvas recording, so
 *   without the fork's `canvasCapture` (a resolution scale, masked regions).
 * - Not ported: the `$url_changed` events posthog-js adds where it captures
 *   no page views itself; the `$posthog_config` and `$remote_config_received`
 *   debugging events.
 */

import { record as rrwebRecordFn } from "@rrweb/record";
import { clampToRange } from "../common/bucketed-rate-limiter.ts";
import type { Client, Disposable, ExtensionToken } from "../common/index.ts";
import type { FeatureFlags } from "../flags/index.ts";
import { compressEventAsync, compressEventSync, shouldUseNativeAsyncGzip } from "./compression.ts";
import type { compressedEventWithTime, CompressedEventResult } from "./compression.ts";
import {
	BLOCK_CLASS,
	DEFAULT_FULL_SNAPSHOT_INTERVAL_MS,
	JSON_LD_EVENT_TAG,
	networkCaptureAllowedHere,
	networkPayloadCaptureOf,
	DEFAULT_IDLE_THRESHOLD_MS,
	DEFAULT_TRIGGER_PENDING_BUFFER_INTERVAL_MS,
	IGNORE_INPUT_SELECTOR,
	MASK_TEXT_CLASS,
	MAX_TRIGGER_PENDING_BUFFER_INTERVAL_MS,
	MIN_TRIGGER_PENDING_BUFFER_INTERVAL_MS,
	type Recorder,
	type RecorderModule,
	type ReplayConfig,
	type SessionRecordingStatus,
	type SessionReplayOptions,
	type StartReason,
} from "./config.ts";
import { MASKED, PERSONAL_DATA_CAMPAIGN_PARAMS } from "../web/event-properties.ts";
import { maskQueryParams } from "../web/request-utils.ts";
import { FlushedSizeTracker } from "./flushed-size-tracker.ts";
import type { startJsonLdCapture } from "./json-ld.ts";
import { MutationThrottler } from "./mutation-throttler.ts";
import type { NetworkRecordOptions } from "./network-types.ts";
import type { PartsHost } from "./parts.ts";
import {
	type customEvent,
	EventType,
	type eventWithTime,
	IncrementalSource,
	type listenerHandler,
	type RecordPlugin,
	type recordOptions,
	type rrwebRecord,
} from "./rrweb-types.ts";
import { decodeSamplingDecision, encodeSamplingDecision } from "./sampling.ts";
import {
	PERSON_PROPERTIES_KEY,
	pendingBufferStorageKey,
	registerForSession,
	SESSION_RECORDING_START_REASON,
} from "./session-props.ts";
import {
	estimateSize,
	INCREMENTAL_SNAPSHOT_EVENT_TYPE,
	type SnapshotBuffer,
	splitBuffer,
	truncateLargeConsoleLogs,
	UNSTRINGIFIABLE_EVENT_SIZE,
} from "./sessionrecording-utils.ts";
import {
	PAST_MINIMUM_DURATION_KEY,
	type RecordingStrategy,
	SAMPLE_RATE_KEY,
	SAMPLED_KEY,
	V1RecordingStrategy,
} from "./strategies.ts";
import {
	BUFFERING,
	EVENT_TRIGGER_ACTIVATED_SESSION,
	EventTriggerMatching,
	type FlagVariants,
	LinkedFlagMatching,
	SDK_DEBUG_REPLAY_PENDING_TRIGGER_CONDITIONS,
	type TriggerHost,
	type TriggerType,
	URL_TRIGGER_ACTIVATED_SESSION,
	URLTriggerMatching,
} from "./triggers.ts";
import { useSyncGzip } from "./sync-gzip.ts";
import { SnapshotSender } from "./upload.ts";

/** The flags extension's name, which a linked flag reads: `FeatureFlagsExtension`, without its code. */
export const FEATURE_FLAGS = "featureFlags" as ExtensionToken<FeatureFlags>;

const TWO_SECONDS = 2000;
const ONE_KB = 1024;

const DEFAULT_CANVAS_QUALITY = 0.4;
const DEFAULT_CANVAS_FPS = 4;
const MAX_CANVAS_FPS = 12;
const MAX_CANVAS_QUALITY = 1;

/** A recorder made without the replay entry's parts: it records without them. */
const NO_PARTS: PartsHost = { loaded: {} };

/** When fflate's part is asked for once a recording starts: the page's next idle moment, or this long. */
const GZIP_PRELOAD_DELAY_MS = 1000;
const GZIP_PRELOAD_TIMEOUT_MS = 3000;

export const RECORDING_MAX_EVENT_SIZE = ONE_KB * ONE_KB * 0.9; // ~1mb (with some wiggle room)
export const RECORDING_BUFFER_TIMEOUT = 2000; // 2 seconds
/** How often a user's input in a recording may count as activity in the client's session. */
const SESSION_TOUCH_INTERVAL_MS = 1000;

// snapshots a timing gate still held when the page unloaded are parked under this key for the
// next page in the same tab. sessionStorage dies with the tab, so a visit that really ended
// there still honours the gate that held them
export const PENDING_BUFFER_STORAGE_SUFFIX = "_replay_pending_buffer";

// why a flush is held. `status` still reads "active" for a held epoch, so the reason is
// reported on captured events and logged, or a held recording looks like a shipping one.
type FlushHoldReason =
	| "no_interaction_since_recording_started"
	| "no_interaction_since_session_rotated";

interface QueuedRRWebEvent {
	rrwebMethod: () => void;
	attempt: number;
	// the timestamp this was first put into this queue
	enqueuedAt: number;
}

interface QueuedCompressionEvent {
	event: eventWithTime;
	compressionEnabled: boolean;
	targetSessionId: string;
	targetWindowId: string;
	generation: number;
	processed: boolean;
	counted: boolean;
}

interface SessionIdlePayload {
	eventTimestamp: number;
	lastActivityTimestamp: number;
	threshold: number;
	bufferLength: number;
	bufferSize: number;
	// the session that went idle. The marker is restamped to lastActivityTimestamp + threshold,
	// so routing it by the recorder's live session id would backdate a rotation-born session
	sessionId?: string;
	windowId?: string;
}

type SessionEndingPayload = {
	lastActivityTimestamp?: number;
	currentSessionId?: string;
	currentWindowId?: string;
};

type SessionStartingPayload = {
	lastActivityTimestamp?: number;
	nextSessionId?: string;
	nextWindowId?: string;
};

const ACTIVE_SOURCES: IncrementalSource[] = [
	IncrementalSource.MouseMove,
	IncrementalSource.MouseInteraction,
	IncrementalSource.Scroll,
	IncrementalSource.ViewportResize,
	IncrementalSource.Input,
	IncrementalSource.TouchMove,
	IncrementalSource.MediaInteraction,
	IncrementalSource.Drag,
];

const newQueuedEvent = (rrwebMethod: () => void): QueuedRRWebEvent => ({
	rrwebMethod,
	enqueuedAt: Date.now(),
	attempt: 1,
});

const isObject = (value: unknown): value is Record<string, any> =>
	value !== null && typeof value === "object" && !Array.isArray(value);

function isCustomEvent(e: eventWithTime, tag: string): e is eventWithTime & customEvent {
	return e.type === EventType.Custom && e.data.tag === tag;
}

function getSessionIdlePayload(e: eventWithTime): SessionIdlePayload | null {
	return isCustomEvent(e, "sessionIdle") ? (e.data.payload as SessionIdlePayload) : null;
}

function getSessionEndingPayload(e: eventWithTime): SessionEndingPayload | null {
	return isCustomEvent(e, "$session_ending") ? (e.data.payload as SessionEndingPayload) : null;
}

function getSessionStartingPayload(e: eventWithTime): SessionStartingPayload | null {
	return isCustomEvent(e, "$session_starting") ? (e.data.payload as SessionStartingPayload) : null;
}

function isAllowedWhenIdle(e: eventWithTime): boolean {
	return (
		isCustomEvent(e, "sessionIdle") ||
		isCustomEvent(e, "$session_ending") ||
		isCustomEvent(e, "$session_starting")
	);
}

// dropping these desyncs the player's mirror, styles, or viewport in ways only a
// fresh full snapshot repairs; canvas is excluded because a snapshot cannot restore it
function isMirrorDesyncingWhenDropped(e: eventWithTime): boolean {
	if (e.type === EventType.FullSnapshot || e.type === EventType.Meta) {
		return true;
	}
	return (
		e.type === EventType.IncrementalSnapshot && e.data.source !== IncrementalSource.CanvasMutation
	);
}

/** When we put the recording into a paused state, we add a custom event.
 *  However, in the paused state, events are dropped and never make it to the buffer,
 *  so we need to manually let this one through */
function isRecordingPausedEvent(e: eventWithTime): boolean {
	return e.type === EventType.Custom && e.data.tag === "recording paused";
}

const currentHref = (): string | undefined => {
	try {
		return globalThis.location?.href;
	} catch {
		return undefined;
	}
};

/** A URL without its fragment. */
const stripUrlHash = (url: string): string => {
	const hash = url.indexOf("#");
	return hash < 0 ? url : url.slice(0, hash);
};

const documentOf = (): Document | undefined => {
	try {
		return globalThis.document;
	} catch {
		return undefined;
	}
};

export class SessionRecorder implements Recorder {
	private _config: ReplayConfig | undefined;
	private readonly _sender: SnapshotSender;
	private readonly _rrweb: rrwebRecord;
	private _mutationThrottler: MutationThrottler | undefined;
	private _stopRrweb: listenerHandler | undefined = undefined;
	private _lastActivityTimestamp: number = Date.now();
	private _lastSessionTouch = 0;
	private _sessionStartTimestamp: number;
	/** a queue of rrweb calls rrweb wasn't able to accept yet */
	private _queuedRRWebEvents: QueuedRRWebEvent[] = [];
	private _isIdle: boolean | "unknown" = "unknown";
	// events rrweb observed while confirmed idle are dropped, not buffered, so the
	// player's mirror no longer matches the live DOM; when > 0 only a fresh full
	// snapshot stops later incrementals referencing state the player never saw.
	private _eventsDroppedWhileIdle = 0;
	private _throttledMutationsDropped = 0;
	private _oversizedMutationsDropped = 0;
	private _oversizedMutationBytesDropped = 0;
	// events dropped because their JSON is longer than the engine's maximum string length
	private _unstringifiableEventsDropped = 0;
	// true while the current epoch has had no user interaction; a held epoch is
	// discarded (not shipped) by stop or a subsequent rotation
	private _holdFlushUntilInteraction = false;
	private _flushHoldReason: FlushHoldReason | undefined;
	// fresh-start holds ship on a clean unload (passive visits are captured);
	// rotation-born holds don't
	private _heldEpochShipsOnUnload = false;
	// Sticky for the document lifetime: background tabs that are never foregrounded should
	// not release a fresh-start hold just because they unload.
	private _documentWasEverVisible: boolean;
	// set when a held buffer hit the size cap and stopped collecting to bound memory; a
	// release ships what was held and takes a fresh full snapshot to resume playable
	private _heldBufferOverflowed = false;
	// a release while the recorder is stopped must survive the next start(), whose
	// fresh-start hold would otherwise swallow it
	private _suppressNextFreshStartHold = false;
	private _rrwebError = false;
	// the page's JSON-LD, as `$json_ld` events, where the integrator asks for it
	private _jsonLdCapture: ReturnType<typeof startJsonLdCapture> | undefined;
	// whether rrweb has emitted since it started, so a `$json_ld` event lands after its snapshot
	private _jsonLdCaptureReady = false;
	// whether rrweb was ever asked to start, for `$sdk_debug_rrweb_start_attempted`
	private _rrwebStartAttempted = false;
	private readonly _flushedSizeTracker: FlushedSizeTracker;
	private _fullSnapshotTimer: ReturnType<typeof setInterval> | undefined;
	// the session a FullSnapshot was last captured for
	private _lastFullSnapshotSessionId: string | undefined = undefined;
	private _fullSnapshotHealAttemptedFor: string | undefined = undefined;

	// what the session's triggers read and keep, through the client
	private readonly _triggerHost: TriggerHost;
	private readonly _urlTriggerMatching: URLTriggerMatching;
	private readonly _eventTriggerMatching: EventTriggerMatching;
	private readonly _linkedFlagMatching: LinkedFlagMatching;
	private _strategy: RecordingStrategy | undefined;
	private _removeEventTriggerCaptureHook: Disposable | undefined;
	// a trigger's own start event could match it again: re-entry is ignored
	private _isActivatingTrigger = false;
	private _lastLoggedBufferingReason: string | undefined;
	private _warnedNoFlags = false;

	private _windowId: string;
	private _sessionId: string;
	get sessionId(): string {
		return this._sessionId;
	}

	private _flushBufferTimer: ReturnType<typeof setTimeout> | undefined;
	private readonly _pendingBufferStorageKey: string;
	// a parked buffer is read once per recorder, so a re-entrant start() cannot replay it twice
	private _pendingBufferRestored = false;
	// beforeunload and pagehide both drive an unload flush, so the size last written tells the
	// second one whether anything was added since, rather than re-serialising the same buffer
	private _lastParkedBufferSize: number | undefined;
	// the buffer of snapshots ready to be sent to the server
	private _buffer: SnapshotBuffer;
	// the distinct id the buffer's snapshots belong to, read when its first one arrived
	private _bufferDistinctId = "";
	private _compressionQueue: Promise<void> | undefined;
	private _pendingCompressionEvents: QueuedCompressionEvent[] = [];
	private _queuedCompressionEvents = 0;
	private _compressionQueueGeneration = 0;
	private _isStoppingAfterCompression = false;
	private _isRestartingForSessionIdChange = false;

	private _pageviewHook: Disposable | undefined;
	// whether fflate's part has been asked for (sync-gzip.ts)
	private _gzipRequested = false;

	constructor(
		private readonly _client: Client,
		private readonly _options: SessionReplayOptions,
		documentWasEverVisible: boolean,
		rrweb?: rrwebRecord,
		/** The parts the replay entry loaded: console, network, JSON-LD and trigger-group capture. */
		private readonly _parts: PartsHost = NO_PARTS,
	) {
		this._documentWasEverVisible = documentWasEverVisible;
		this._rrweb = rrweb ?? (rrwebRecordFn as unknown as rrwebRecord);
		const { sessionId, windowId, sessionStartTimestamp } = this._currentSession();
		this._sessionId = sessionId;
		this._windowId = windowId;
		this._sessionStartTimestamp = sessionStartTimestamp;
		this._buffer = this._clearBuffer();
		this._sender = new SnapshotSender(
			_client,
			() => this._config?.endpoint ?? "/s/",
			Date.now,
			_options.unloadBudgetBytes,
		);
		// The project's own key: a tab's sessionStorage may hold another project's recording.
		this._pendingBufferStorageKey = pendingBufferStorageKey(_client.projectToken);
		this._triggerHost = {
			get: (key) => _client.kv.get(key),
			set: (values) => _client.kv.set(values),
			remove: (keys) => _client.kv.remove(keys),
			registerForSession: (properties) =>
				registerForSession(_client.kv, this._sessionId, properties),
			currentUrl: currentHref,
			onFeatureFlags: (callback) => this._onFeatureFlags(callback),
			personProperties: () => _client.kv.get<Record<string, unknown>>(PERSON_PROPERTIES_KEY),
			logger: _client.logger,
		};
		this._flushedSizeTracker = new FlushedSizeTracker(_client.kv);
		this._urlTriggerMatching = new URLTriggerMatching(this._triggerHost);
		this._eventTriggerMatching = new EventTriggerMatching(this._triggerHost);
		this._linkedFlagMatching = new LinkedFlagMatching(this._triggerHost);
	}

	/**
	 * The flags, as posthog-js's `onFeatureFlags` gives them to a linked flag,
	 * from the flags extension; a linked flag without it waits for ever.
	 */
	/**
	 * Network payload capture has three parts, each set by the integrator or
	 * by remote config: headers, bodies, and network timing. The integrator's
	 * `false` turns each off whatever remote config says.
	 */
	private get _networkPayloadCapture():
		| Pick<NetworkRecordOptions, "recordHeaders" | "recordBody" | "recordPerformance">
		| undefined {
		return networkPayloadCaptureOf(this._options, this._config);
	}

	/** Canvas recording: the integrator's `captureCanvas`, else remote config's, within rrweb's bounds. */
	private get _canvasRecording(): { enabled: boolean; fps: number; quality: number } {
		const clientSide = this._options.captureCanvas;
		const serverSide = this._config?.canvasRecording;

		const enabled = clientSide?.recordCanvas ?? serverSide?.enabled ?? false;
		const fps = clientSide?.canvasFps ?? serverSide?.fps ?? DEFAULT_CANVAS_FPS;
		let quality: string | number =
			clientSide?.canvasQuality ?? serverSide?.quality ?? DEFAULT_CANVAS_QUALITY;
		if (typeof quality === "string") {
			const parsed = parseFloat(quality);
			quality = Number.isNaN(parsed) ? DEFAULT_CANVAS_QUALITY : parsed;
		}

		return {
			enabled,
			fps: clampToRange(
				fps,
				0,
				MAX_CANVAS_FPS,
				this._logger.createLogger("canvas recording fps"),
				DEFAULT_CANVAS_FPS,
			),
			quality: clampToRange(
				quality,
				0,
				MAX_CANVAS_QUALITY,
				this._logger.createLogger("canvas recording quality"),
				DEFAULT_CANVAS_QUALITY,
			),
		};
	}

	/**
	 * fflate's synchronous gzip, for what the page sends as it goes and for
	 * events the browser's own gzip cannot take: in use as soon as its part has
	 * loaded, which, where the replay entry did not load it before rrweb
	 * started, is asked for when the page is next idle, off the path to the
	 * first snapshot (sync-gzip.ts).
	 */
	private _useSyncGzip(): void {
		const loaded = this._parts.loaded.gzip;
		if (loaded) {
			useSyncGzip(loaded);
			return;
		}
		if (this._gzipRequested || !this._parts.load) {
			return;
		}
		this._gzipRequested = true;
		const load = (): void => {
			void this._parts.load?.(["gzip"]).then(() => {
				const gzip = this._parts.loaded.gzip;
				if (gzip) {
					useSyncGzip(gzip);
				}
			});
		};
		const idle = (
			globalThis as {
				requestIdleCallback?: (callback: () => void, options?: { timeout: number }) => number;
			}
		).requestIdleCallback;
		if (typeof idle === "function") {
			idle(load, { timeout: GZIP_PRELOAD_TIMEOUT_MS });
		} else {
			setTimeout(load, GZIP_PRELOAD_DELAY_MS);
		}
	}

	/**
	 * rrweb's plugins for this recording, from the parts the replay entry
	 * loaded for its config (parts.ts). A part the page could not load is left
	 * out, and said so.
	 */
	private _gatherRRWebPlugins(config: ReplayConfig): RecordPlugin[] {
		const { console: consoleCapture, network } = this._parts.loaded;
		const plugins: RecordPlugin[] = [];
		if (config.consoleLogs) {
			if (consoleCapture) {
				plugins.push(consoleCapture.getRecordConsolePlugin());
			} else {
				this._logger.warn("console logs are not recorded: their part of the recorder did not load");
			}
		}

		const networkPayloadCapture = this._networkPayloadCapture;
		if (networkPayloadCapture) {
			if (!networkCaptureAllowedHere(this._options)) {
				this._logger.info("NetworkCapture not started because we are on localhost.");
			} else if (network) {
				plugins.push(
					network.getRecordNetworkPlugin({
						...network.buildNetworkRequestOptions(
							this._options,
							networkPayloadCapture,
							this._client.isIngestionEndpoint,
						),
						logger: this._logger,
					}) as unknown as RecordPlugin,
				);
			} else {
				this._logger.warn(
					"network requests are not recorded: their part of the recorder did not load",
				);
			}
		}

		return plugins;
	}

	private _onFeatureFlags(callback: (variants: FlagVariants) => void): () => void {
		const flags = this._client.getExtension(FEATURE_FLAGS);
		if (!flags) {
			if (!this._warnedNoFlags) {
				this._warnedNoFlags = true;
				this._logger.warn(
					"recording waits for a linked flag, which needs the flags extension: install flags()",
				);
			}
			return () => {};
		}
		const subscription = flags.onFeatureFlags((results) => {
			const variants: FlagVariants = {};
			for (const result of results) {
				variants[result.key] = result.variant ?? result.enabled;
			}
			callback(variants);
		});
		return () => subscription.dispose();
	}

	/**
	 * Each flag an experiment split the visitor in, at its variant's key, as
	 * every event names them (`$feature_variants`): the block's summary row is
	 * filed under them (API.md §5.8), and the arms the deployment still wants
	 * recordings of are read from them (`_inShortArm`). Undefined without the
	 * flags; a preview's flags are no one's arm.
	 */
	private _variantKeys(): Record<string, string> | undefined {
		const flags = this._client.getExtension(FEATURE_FLAGS);
		if (!flags) return undefined;
		const keys: Record<string, string> = {};
		try {
			for (const result of flags.getAllFeatureFlags()) {
				if (result.variantKey && result.reason?.code !== "preview") {
					keys[result.key] = result.variantKey;
				}
			}
		} catch {
			return undefined;
		}
		return keys;
	}

	private get _logger() {
		return this._client.logger;
	}

	private get _sessionIdleThresholdMilliseconds(): number {
		return this._options.sessionIdleThresholdMs || DEFAULT_IDLE_THRESHOLD_MS;
	}

	private get _fullSnapshotIntervalMillis(): number {
		// while triggers pend, a full snapshot this often, and only what came after the last one kept
		if (
			this._strategy?.hasPendingTriggers(this.sessionId) &&
			!["sampled", "active"].includes(this.status)
		) {
			const configuredInterval = this._options.triggerPendingBufferIntervalMs;
			return typeof configuredInterval === "number" &&
				Number.isFinite(configuredInterval) &&
				configuredInterval >= MIN_TRIGGER_PENDING_BUFFER_INTERVAL_MS &&
				configuredInterval <= MAX_TRIGGER_PENDING_BUFFER_INTERVAL_MS
				? configuredInterval
				: DEFAULT_TRIGGER_PENDING_BUFFER_INTERVAL_MS;
		}
		return this._options.fullSnapshotIntervalMs ?? DEFAULT_FULL_SNAPSHOT_INTERVAL_MS;
	}

	/** This session's sampling decision: true or false where one was made, else null. */
	private get _isSampled(): boolean | null {
		// anything but this session's own tagged decision decodes to null, forcing a fresh decision
		return decodeSamplingDecision(this._client.kv.get(SAMPLED_KEY), this.sessionId);
	}

	/**
	 * The client's session; one is started, as an event would start it, when
	 * there is none yet, since a recording must belong to one.
	 */
	private _currentSession(): {
		sessionId: string;
		windowId: string;
		sessionStartTimestamp: number;
	} {
		const session = this._client.session;
		if (session.sessionId || !this._client.touchSession) {
			return session;
		}
		return this._client.touchSession(Date.now());
	}

	get isStarted(): boolean {
		return !!this._stopRrweb;
	}

	get status(): SessionRecordingStatus {
		if (!this._strategy) {
			return "disabled";
		}
		return this._strategy.getStatus({
			sessionId: this.sessionId,
			isSampled: this._isSampled,
			rrwebError: this._rrwebError,
			urlTriggerMatching: this._urlTriggerMatching,
			eventTriggerMatching: this._eventTriggerMatching,
			linkedFlagMatching: this._linkedFlagMatching,
		});
	}

	start(config: ReplayConfig, startReason?: StartReason): void {
		const triggerGroups = this._parts.loaded.triggerGroups;
		const usesTriggerGroups = config.version === 2 && config.triggerGroups.length > 0;
		if (usesTriggerGroups && !triggerGroups) {
			// what to record is the groups' to decide: without them, nothing is
			this._logger.error("not recording: the recorder's trigger groups did not load");
			return;
		}
		this._config = config;
		this._useSyncGzip();

		// any epoch that starts without confirmed user activity is held until there's
		// evidence someone cares — a tab nobody touches (prefetch, background load) must
		// not ship a recording. Rotation-born epochs re-set this in _restartForSessionIdChange.
		if (!this.isStarted) {
			const holdFreshStart = this._isIdle !== false && !this._suppressNextFreshStartHold;
			this._setFlushHold(holdFreshStart ? "no_interaction_since_recording_started" : undefined);
			this._suppressNextFreshStartHold = false;
			this._heldEpochShipsOnUnload = holdFreshStart;
			this._heldBufferOverflowed = false;
		}

		if (this._isStoppingAfterCompression) {
			this._invalidateCompressionQueue();
			this._clearBuffer();
		}

		const { sessionId, windowId, sessionStartTimestamp } = this._currentSession();
		this._sessionId = sessionId;
		this._windowId = windowId;
		this._sessionStartTimestamp = sessionStartTimestamp;

		// pick up snapshots a gate held when the previous page in this tab unloaded
		this._restorePendingBuffer();

		// Initialize the appropriate strategy based on config version; one replaced stops listening
		this._strategy?.stop();
		this._strategy =
			usesTriggerGroups && triggerGroups
				? new triggerGroups.V2TriggerGroupStrategy(
						this._triggerHost,
						this._urlTriggerMatching,
						(reason, payload) => this._reportStarted(reason, payload),
						(tag, payload) => this._tryAddCustomEvent(tag, payload),
						(triggerType) => this._onTriggerActivated(triggerType),
						triggerGroups.pageProperties,
					)
				: new V1RecordingStrategy(
						this._triggerHost,
						this._urlTriggerMatching,
						this._eventTriggerMatching,
						this._linkedFlagMatching,
						(reason, payload) => this._reportStarted(reason, payload),
						() => this._onTriggerActivated(),
						() => this._config,
						() => this._variantKeys(),
					);

		// Let the strategy configure itself
		this._strategy.onRemoteConfig(config);

		// Setup event trigger listeners via strategy
		this._removeEventTriggerCaptureHook?.dispose();
		this._removeEventTriggerCaptureHook = this._strategy.setupEventTriggerListeners(
			this._client.onEvent,
			this.sessionId,
			(triggerType, matchDetail) => this._activateTrigger(triggerType, matchDetail),
		);

		// Let strategy make sampling decisions
		this._strategy.makeSamplingDecisions(this.sessionId);
		this._startRecorder();

		if (this._rrwebError) {
			return;
		}

		// calling addEventListener multiple times is safe and will not add duplicates
		globalThis.addEventListener?.("beforeunload", this._onBeforeUnload);
		// registered after _startRecorder so rrweb's own pagehide listener runs first
		globalThis.addEventListener?.("pagehide", this._onPageHide);
		globalThis.addEventListener?.("offline", this._onOffline);
		globalThis.addEventListener?.("online", this._onOnline);
		documentOf()?.addEventListener("visibilitychange", this._onVisibilityChange);

		if (!this._pageviewHook) {
			// :TRICKY: rrweb does not capture navigation within SPA-s, so hook into $pageview events.
			//   Dropping the initial event is fine (it's always captured by rrweb).
			this._pageviewHook = this._client.onEvent((event) => {
				try {
					if (event.event === "$pageview") {
						const current = event.properties.$current_url;
						const href = typeof current === "string" && current ? this._maskReplayUrl(current) : "";
						if (href) {
							this._tryAddCustomEvent("$pageview", { href });
						}
					}
				} catch (error) {
					this._logger.error("Could not add $pageview to rrweb session", error);
				}
			});
		}

		if (this.status === "active") {
			this._reportStarted(startReason || "recording_initialized");
		}
	}

	stop(): void {
		// Stop rrweb first: its teardown synchronously flushes any deferred
		// stylesheet mutations through the emit path, and they must reach the
		// buffer (or the compression queue, checked next) before the final flush.
		this._stopRecordingProducers();

		// a rotation's synchronous start() would invalidate a deferred drain, destroying the old session's tail
		if (this._isRestartingForSessionIdChange) {
			this._drainCompressionQueueSync();
		} else if (this._stopAfterCompressionQueueDrains()) {
			return;
		}

		// for a held (interaction-less) epoch the flush is suppressed, so this
		// flush-then-clear discards it — correct for rotation restarts and opt-out alike
		this._flushBuffer();
		this._clearBuffer();
		this._releaseHoldAfterStop();
		this._teardown();
		this._logger.info("stopped");
	}

	discard(): void {
		// Reuse the internal hold as a synchronous discard guard: rrweb teardown can emit
		// enough data to hit the size cap, but discard must never flush it.
		this._holdFlushUntilInteraction = true;
		this._clearBuffer();
		this._teardown();
		this._clearBuffer();
		this._releaseHoldAfterStop();
		this._logger.info("discarded");
	}

	/** Records this session whether or not its linked flag is on. */
	overrideLinkedFlag(): void {
		this._linkedFlagMatching.linkedFlagSeen = true;
		this._tryTakeFullSnapshot();
		this._releaseHoldAndFlush();
		this._reportStarted("linked_flag_overridden");
	}

	/**
	 * Records this session whatever its sample, as posthog-js's
	 * `startSessionRecording({ sampling: true })` does: the decision is stored
	 * with no rate, which the next sampling decision keeps.
	 */
	overrideSampling(): void {
		this._client.kv.set({
			// short-circuits the strategy's sampling decision
			[SAMPLED_KEY]: encodeSamplingDecision(this.sessionId, true),
			[SAMPLE_RATE_KEY]: null,
		});
		this._tryTakeFullSnapshot();
		this._releaseHoldAndFlush();
		this._reportStarted("sampling_overridden");
	}

	/** Records this session as if its URL or event trigger had matched. */
	overrideTrigger(triggerType: TriggerType): void {
		this._activateTrigger(triggerType);
		// unlike an organic URL trigger match, an explicit override releases the hold for both trigger types
		this._releaseHoldAndFlush();
	}

	/** What events carry to debug a recording, as posthog-js's `sdkDebugProperties`. */
	get sdkDebugProperties(): Record<string, unknown> {
		return {
			$recording_status: this.status,
			// "active" does not mean "uploading": a held epoch keeps its buffer until the user
			// interacts, and only this property tells a held session from a shipping one
			$sdk_debug_replay_flush_hold_reason: this._flushHoldReason,
			$sdk_debug_replay_internal_buffer_length: this._buffer.data.length,
			$sdk_debug_replay_internal_buffer_size: this._buffer.size,
			$sdk_debug_session_start: this._sessionStartTimestamp,
			$sdk_debug_replay_flushed_size: this._flushedSizeTracker.currentTrackedSize(this.sessionId),
			$sdk_debug_replay_rrweb_error: this._rrwebError,
			$sdk_debug_rrweb_attached: this._rrwebAttached,
			$sdk_debug_rrweb_start_attempted: this._rrwebStartAttempted,
		};
	}

	/**
	 * whether rrweb is observing the page, not merely constructed. rrweb returns its
	 * stop handler synchronously even when it defers init() to a document event, so a
	 * recorder that never observed anything would otherwise report itself as attached.
	 */
	private get _rrwebAttached(): boolean {
		if (!this._stopRrweb) {
			return false;
		}
		const isRecording = (this._rrweb as { isRecording?: () => boolean }).isRecording;
		return typeof isRecording === "function" ? isRecording() : true;
	}

	private _activateTrigger(triggerType: TriggerType, matchDetail?: string): void {
		// Event triggers are explicit "this session matters" evidence and release the
		// interaction hold; URL triggers only scope where recording is allowed and never do.
		// Must run before the pending-trigger short-circuit below: with triggerMatchType
		// 'any' a URL trigger may already have satisfied the combined status, making this
		// activation a no-op — the hold release must still happen.
		if (triggerType === "event") {
			this._releaseHoldAndFlush();
		}

		// V1 only: V2 uses per-group activation and never calls this method
		// Prevent re-entry: _reportStarted emits custom events that could match the trigger condition
		if (this._isActivatingTrigger) {
			return;
		}

		if (!this._strategy?.hasPendingTriggers(this.sessionId)) {
			return;
		}

		this._isActivatingTrigger = true;
		try {
			// V1: Write trigger activation to persistence
			// (V2 handles this per-group via TriggerGroupMatching.activateTrigger)
			this._client.kv.set(
				triggerType === "url" ? URL_TRIGGER_ACTIVATED_SESSION : EVENT_TRIGGER_ACTIVATED_SESSION,
				this.sessionId,
			);

			this._strategy.updateActiveTriggers(this.sessionId);
			this._onTriggerActivated();

			this._flushBuffer();
			this._reportStarted(`${triggerType}_trigger_matched`, {
				[triggerType === "url" ? "matchedUrl" : "matchedEvent"]: matchDetail,
			});
		} finally {
			this._isActivatingTrigger = false;
		}
	}

	private _onTriggerActivated(triggerType?: TriggerType): void {
		// V2 event-trigger matches release the interaction hold here (V1's release lives in
		// _activateTrigger). URL and linked-flag activations never release — they fire
		// without a human present.
		if (triggerType === "event") {
			this._releaseHoldAndFlush();
		}
		if (this._urlTriggerMatching.urlBlocked || !["sampled", "active"].includes(this.status)) {
			return;
		}
		this._scheduleFullSnapshot();
	}

	addCustomEvent(tag: string, payload: unknown): boolean {
		return this._tryAddCustomEvent(tag, payload);
	}

	private _tryRRWebMethod(queuedRRWebEvent: QueuedRRWebEvent): boolean {
		try {
			queuedRRWebEvent.rrwebMethod();
			return true;
		} catch (error) {
			// Sometimes a race can occur where the recorder is not fully started yet
			if (this._queuedRRWebEvents.length < 10) {
				this._queuedRRWebEvents.push({
					enqueuedAt: queuedRRWebEvent.enqueuedAt || Date.now(),
					attempt: queuedRRWebEvent.attempt + 1,
					rrwebMethod: queuedRRWebEvent.rrwebMethod,
				});
			} else {
				this._logger.warn("could not emit queued rrweb event.", error, queuedRRWebEvent);
			}
			return false;
		}
	}

	private _tryAddCustomEvent(tag: string, payload: unknown): boolean {
		return this._tryRRWebMethod(newQueuedEvent(() => this._rrweb.addCustomEvent(tag, payload)));
	}

	private _processQueuedEvents(): void {
		if (this._queuedRRWebEvents.length) {
			// if rrweb isn't ready to accept events earlier, then we queued them up.
			// now that `emit` has been called rrweb should be ready to accept them.
			// so, before we process this event, we try our queued events _once_ each
			const itemsToProcess = [...this._queuedRRWebEvents];
			this._queuedRRWebEvents = [];
			for (const queuedRRWebEvent of itemsToProcess) {
				if (Date.now() - queuedRRWebEvent.enqueuedAt <= TWO_SECONDS) {
					this._tryRRWebMethod(queuedRRWebEvent);
				}
			}
		}
	}

	private _tryTakeFullSnapshot(): boolean {
		return this._tryRRWebMethod(newQueuedEvent(() => this._rrweb.takeFullSnapshot()));
	}

	private _scheduleFullSnapshot(): void {
		if (this._fullSnapshotTimer) {
			clearInterval(this._fullSnapshotTimer);
		}
		// we don't schedule snapshots while idle
		if (this._isIdle === true) {
			return;
		}
		const interval = this._fullSnapshotIntervalMillis;
		if (!interval) {
			return;
		}
		this._fullSnapshotTimer = setInterval(() => {
			this._tryTakeFullSnapshot();
		}, interval);
	}

	private _pauseRecording(): void {
		// we check urlBlocked not status, since more than one thing can affect status
		if (this._urlTriggerMatching.urlBlocked) {
			return;
		}
		// we can't flush the buffer here since someone might be starting on a blocked page.
		this._urlTriggerMatching.urlBlocked = true;
		this._jsonLdCapture?.scan();
		// Clear the snapshot timer since we don't want new snapshots while paused
		clearInterval(this._fullSnapshotTimer);
		this._logger.info("recording paused due to URL blocker");
		this._tryAddCustomEvent("recording paused", { reason: "url blocker" });
	}

	private _resumeRecording(): void {
		// we check urlBlocked not status, since more than one thing can affect status
		if (!this._urlTriggerMatching.urlBlocked) {
			return;
		}
		// Baseline JSON-LD while capture is suppressed so blocked-page mutations cannot emit after resume.
		this._jsonLdCapture?.scan();
		this._urlTriggerMatching.urlBlocked = false;
		this._tryTakeFullSnapshot();
		this._scheduleJsonLdScan();
		this._scheduleFullSnapshot();
		this._tryAddCustomEvent("recording resumed", { reason: "left blocked url" });
		this._logger.info("recording resumed");
	}

	private _teardown(): void {
		globalThis.removeEventListener?.("beforeunload", this._onBeforeUnload);
		globalThis.removeEventListener?.("pagehide", this._onPageHide);
		globalThis.removeEventListener?.("offline", this._onOffline);
		globalThis.removeEventListener?.("online", this._onOnline);
		documentOf()?.removeEventListener("visibilitychange", this._onVisibilityChange);

		clearInterval(this._fullSnapshotTimer);
		this._clearFlushBufferTimer();

		this._pageviewHook?.dispose();
		this._pageviewHook = undefined;
		this._removeEventTriggerCaptureHook?.dispose();
		this._removeEventTriggerCaptureHook = undefined;

		this._strategy?.stop();

		this._stopRecordingProducers();
		this._invalidateCompressionQueue();
	}

	// Invalidate any in-flight async compression work so it does not capture events
	// after stop()/discard() has cleared the buffer or after a future restart.
	private _invalidateCompressionQueue(): void {
		this._compressionQueueGeneration += 1;
		this._pendingCompressionEvents = [];
		this._queuedCompressionEvents = 0;
		this._compressionQueue = undefined;
		this._isStoppingAfterCompression = false;
	}

	private _stopRecordingProducers(): void {
		this._mutationThrottler?.stop();
		// Clear any queued rrweb events to prevent memory leaks from closures
		this._queuedRRWebEvents = [];
		this._jsonLdCapture?.stop();
		this._jsonLdCapture = undefined;
		this._jsonLdCaptureReady = false;
		// rrweb's stop closure must neither abort the teardown that follows nor leave
		// _stopRrweb set, which would keep isStarted reporting a stopped recorder
		try {
			this._stopRrweb?.();
		} catch (error) {
			this._logger.warn("could not stop rrweb", error);
		}
		this._stopRrweb = undefined;
	}

	private _stopAfterCompressionQueueDrains(): boolean {
		if (!this._compressionQueue || this._queuedCompressionEvents === 0) {
			return false;
		}
		if (this._isStoppingAfterCompression) {
			return true;
		}

		this._isStoppingAfterCompression = true;
		this._flushHoldReason = undefined;
		const generation = this._compressionQueueGeneration;
		this._clearFlushBufferTimer();
		this._stopRecordingProducers();
		this._compressionQueue
			.catch(() => undefined)
			.then(() => {
				if (generation !== this._compressionQueueGeneration) {
					return;
				}
				this._isStoppingAfterCompression = false;
				this._flushBuffer();
				this._clearBuffer();
				this._releaseHoldAfterStop();
				this._teardown();
				this._logger.info("stopped");
			})
			.catch(() => {
				// Keep stop() best-effort: never let an unexpected queue failure block teardown.
				this._isStoppingAfterCompression = false;
				this._releaseHoldAfterStop();
				this._teardown();
				this._logger.info("stopped");
			});
		return true;
	}

	// Release the internal hold once the epoch's buffer is gone. Must run AFTER the
	// flush-then-clear: releasing it first would let the suppressed flush ship the held buffer.
	private _releaseHoldAfterStop(): void {
		this._setFlushHold(undefined);
		this._heldEpochShipsOnUnload = false;
	}

	private _restartForSessionIdChange(holdNextEpoch: boolean): void {
		const config = this._config;
		if (!config) {
			return;
		}
		this._isRestartingForSessionIdChange = true;
		// the new epoch's idle clock starts now, before teardown or the restart snapshot can emit
		this._lastActivityTimestamp = Date.now();
		try {
			this.stop();
			// the drop counts are per-session, so the new session starts at zero
			this._unstringifiableEventsDropped = 0;
			this._throttledMutationsDropped = 0;
			this._oversizedMutationsDropped = 0;
			this._oversizedMutationBytesDropped = 0;
			this.start(config, "session_id_changed");
		} finally {
			this._isRestartingForSessionIdChange = false;
		}
		this._setFlushHold(holdNextEpoch ? "no_interaction_since_session_rotated" : undefined);
		this._heldEpochShipsOnUnload = false;
	}

	private _setFlushHold(reason: FlushHoldReason | undefined): void {
		this._holdFlushUntilInteraction = reason !== undefined;
		this._flushHoldReason = reason;
		if (reason !== undefined && !this._isRestartingForSessionIdChange) {
			this._logger.info(
				`holding buffer: ${reason}. nothing is uploaded until the user interacts with the page`,
			);
		}
	}

	/** Why the current epoch's buffer is held back, if it is. */
	get flushHoldReason(): FlushHoldReason | undefined {
		return this._flushHoldReason;
	}

	// releases run on evidence someone cares about the session: a user interaction or an
	// explicit override. Scheduling instead of flushing synchronously keeps the release
	// batched on the normal cadence and re-passes _flushBuffer's gates.
	private _releaseHoldAndFlush(): void {
		if (!this.isStarted) {
			this._suppressNextFreshStartHold = true;
		}
		if (!this._holdFlushUntilInteraction) {
			return;
		}
		this._setFlushHold(undefined);
		this._heldEpochShipsOnUnload = false;
		if (this._heldBufferOverflowed) {
			this._heldBufferOverflowed = false;
			// the overflowed hold retained its data, so the release ships it; a fresh full
			// snapshot bridges the gap between the cap and this release
			this._tryTakeFullSnapshot();
		}
		this._scheduleFlushBuffer();
	}

	private _captureProcessedEvent(
		event: eventWithTime,
		eventToSend: eventWithTime | compressedEventWithTime,
		size: number,
		targetSessionId: string,
		targetWindowId: string,
	): void {
		// the request encoder stringifies the whole batch, so buffering an event that cannot
		// be stringified would take the batch down too. Drop only this event.
		if (size === UNSTRINGIFIABLE_EVENT_SIZE) {
			this._unstringifiableEventsDropped += 1;
			this._logger.warn(
				"could not stringify event - dropping it to keep the rest of the recording",
			);
			return;
		}

		if (this.status === "disabled") {
			this._clearBuffer();
			return;
		}

		this._ensureFullSnapshotForSession(event, targetSessionId);
		this._captureSnapshotBuffered(eventToSend, size, targetSessionId, targetWindowId);
	}

	// A session whose incrementals ship before any FullSnapshot is unplayable until the next
	// periodic snapshot, so request one from rrweb (once per session id).
	private _ensureFullSnapshotForSession(event: eventWithTime, targetSessionId: string): void {
		if (event.type === EventType.FullSnapshot) {
			this._lastFullSnapshotSessionId = targetSessionId;
			return;
		}
		if (event.type !== EventType.IncrementalSnapshot) {
			return;
		}
		if (
			this._lastFullSnapshotSessionId === undefined ||
			this._lastFullSnapshotSessionId === targetSessionId ||
			this._fullSnapshotHealAttemptedFor === targetSessionId
		) {
			return;
		}
		this._fullSnapshotHealAttemptedFor = targetSessionId;
		this._logger.info("incremental snapshot for a session with no full snapshot - requesting one", {
			sessionId: targetSessionId,
		});
		this._tryTakeFullSnapshot();
	}

	private _finishQueuedCompressionEvent(queuedEvent: QueuedCompressionEvent): void {
		if (queuedEvent.counted && queuedEvent.generation === this._compressionQueueGeneration) {
			this._queuedCompressionEvents = Math.max(0, this._queuedCompressionEvents - 1);
		}
		queuedEvent.counted = false;
		this._pendingCompressionEvents = this._pendingCompressionEvents.filter(
			(x) => x !== queuedEvent,
		);
	}

	private _captureQueuedCompressionEvent(
		queuedEvent: QueuedCompressionEvent,
		eventToSend: eventWithTime | compressedEventWithTime,
		size: number,
	): void {
		if (queuedEvent.processed || queuedEvent.generation !== this._compressionQueueGeneration) {
			return;
		}
		queuedEvent.processed = true;
		this._captureProcessedEvent(
			queuedEvent.event,
			eventToSend,
			size,
			queuedEvent.targetSessionId,
			queuedEvent.targetWindowId,
		);
	}

	private _processQueuedCompressionEventSync(queuedEvent: QueuedCompressionEvent): void {
		try {
			let eventToSend: eventWithTime | compressedEventWithTime = queuedEvent.event;
			let size: number | undefined;
			if (queuedEvent.compressionEnabled) {
				try {
					({ event: eventToSend, size } = compressEventSync(queuedEvent.event, this._logger));
				} catch (error) {
					this._logger.warn(
						"could not process queued compression event - will use uncompressed event",
						error,
					);
				}
			}
			if (size === undefined) {
				size = estimateSize(queuedEvent.event);
			}
			try {
				this._captureQueuedCompressionEvent(queuedEvent, eventToSend, size);
			} catch (error) {
				this._logger.warn("could not capture queued compression event", error);
			}
		} finally {
			this._finishQueuedCompressionEvent(queuedEvent);
		}
	}

	private _drainCompressionQueueSync(): void {
		for (const queuedEvent of [...this._pendingCompressionEvents]) {
			try {
				this._processQueuedCompressionEventSync(queuedEvent);
			} catch (error) {
				// this drain runs on unload: a throw here would skip the remaining
				// queued events and the final flush, truncating the recording
				this._logger.warn("could not drain queued compression event", error);
			}
		}
	}

	private _enqueueCompression(
		event: eventWithTime,
		compressionEnabled: boolean,
		targetSessionId: string,
		targetWindowId: string,
	): void {
		const queuedEvent: QueuedCompressionEvent = {
			event,
			compressionEnabled,
			targetSessionId,
			targetWindowId,
			generation: this._compressionQueueGeneration,
			processed: false,
			counted: true,
		};
		this._pendingCompressionEvents.push(queuedEvent);
		this._queuedCompressionEvents += 1;

		const processEvent = async (): Promise<void> => {
			try {
				if (queuedEvent.processed) {
					return;
				}
				let result: CompressedEventResult;
				try {
					result = compressionEnabled
						? shouldUseNativeAsyncGzip(event)
							? await compressEventAsync(event, this._logger)
							: compressEventSync(event, this._logger)
						: { event, size: estimateSize(event) };
				} catch (error) {
					// a compression failure must never reject the queue promise chain
					this._logger.warn(
						"could not process queued compression event - will use uncompressed event",
						error,
					);
					result = { event, size: estimateSize(event) };
				}
				this._captureQueuedCompressionEvent(queuedEvent, result.event, result.size);
			} finally {
				this._finishQueuedCompressionEvent(queuedEvent);
			}
		};

		this._compressionQueue = this._compressionQueue
			? this._compressionQueue.catch(() => undefined).then(processEvent)
			: processEvent();
	}

	onRRwebEmit(rawEvent: eventWithTime): void {
		this._processQueuedEvents();

		if (!rawEvent || !isObject(rawEvent)) {
			return;
		}

		if (rawEvent.type === EventType.Meta) {
			const href = this._maskReplayUrl(rawEvent.data.href);
			if (!href) {
				return;
			}
			rawEvent.data.href = href;
		}

		// Check if the URL matches any trigger patterns - delegate to strategy
		this._strategy?.checkUrlTriggers(
			this.sessionId,
			() => this._pauseRecording(),
			() => this._resumeRecording(),
			(triggerType, matchDetail) => this._activateTrigger(triggerType, matchDetail),
		);

		// always have to check if the URL is blocked really early,
		// or you risk getting stuck in a loop
		if (this._urlTriggerMatching.urlBlocked && !isRecordingPausedEvent(rawEvent)) {
			return;
		}

		// we're processing a full snapshot, so we should reset the timer
		if (rawEvent.type === EventType.FullSnapshot) {
			this._scheduleFullSnapshot();
			// Full snapshots reset rrweb's node IDs, so clear any logged node tracking
			this._mutationThrottler?.reset();
		}

		// Clear the buffer if waiting for a trigger and only keep data from after the current full snapshot
		const jsonLdRemovedFromPendingBuffer =
			rawEvent.type === EventType.FullSnapshot &&
			!!this._strategy?.hasPendingTriggers(this.sessionId);
		if (jsonLdRemovedFromPendingBuffer) {
			this._clearBufferBeforeMostRecentMeta();
		}

		const throttledEvent = this._mutationThrottler
			? this._mutationThrottler.throttleMutations(rawEvent)
			: rawEvent;

		if (!throttledEvent) {
			// while idle a throttled mutation's later updates are dropped too, so only the wake heal restores them
			if (this._isIdle === true) {
				this._eventsDroppedWhileIdle++;
			}
			return;
		}

		const event = truncateLargeConsoleLogs(throttledEvent);

		// Session lifecycle events carry their target session id in the payload. Read it
		// BEFORE _updateWindowAndSessionIds runs, since that can adopt a new session.
		const sessionEndingPayload = getSessionEndingPayload(event);
		const sessionStartingPayload = getSessionStartingPayload(event);
		const sessionIdlePayload = getSessionIdlePayload(event);

		if (sessionEndingPayload || sessionStartingPayload) {
			// Backdate $session_ending to the old session's real end so a late-detected idle
			// period doesn't artificially extend it. $session_starting must NOT be backdated.
			if (sessionEndingPayload?.lastActivityTimestamp) {
				event.timestamp = sessionEndingPayload.lastActivityTimestamp;
			}
		} else if (!sessionIdlePayload?.sessionId) {
			// sessionIdle markers with a pinned session id skip the session check: they are only
			// emitted from inside _updateWindowAndSessionIds, whose caller runs the check itself
			this._updateWindowAndSessionIds(event);
		}

		const targetSessionId =
			sessionEndingPayload?.currentSessionId ??
			sessionStartingPayload?.nextSessionId ??
			sessionIdlePayload?.sessionId ??
			this._sessionId;
		const targetWindowId =
			sessionEndingPayload?.currentWindowId ??
			sessionStartingPayload?.nextWindowId ??
			sessionIdlePayload?.windowId ??
			this._windowId;

		// When in an idle state we keep recording but don't capture the events,
		// we don't want to return early if idle is 'unknown'
		if (this._isIdle === true && !isAllowedWhenIdle(event)) {
			if (isMirrorDesyncingWhenDropped(event)) {
				this._eventsDroppedWhileIdle++;
			}
			return;
		}

		if (event.type === EventType.FullSnapshot) {
			// this snapshot re-syncs the player's mirror, so idle-era drops are healed
			this._eventsDroppedWhileIdle = 0;
		}

		if (sessionIdlePayload) {
			// session idle events have a timestamp when rrweb sees them, which can
			// artificially lengthen a session; correct it from the payload
			event.timestamp = sessionIdlePayload.lastActivityTimestamp + sessionIdlePayload.threshold;
		}

		const jsonLdCaptureWasReady = this._jsonLdCaptureReady;
		this._jsonLdCaptureReady = true;
		if (jsonLdRemovedFromPendingBuffer) {
			this._scheduleJsonLdScan(true);
		} else if (!jsonLdCaptureWasReady) {
			this._scheduleJsonLdScan();
		}

		if (isCustomEvent(event, JSON_LD_EVENT_TAG)) {
			const href = currentHref();
			(event.data as { href?: string | undefined }).href = href
				? this._maskReplayUrl(href)
				: undefined;
		}

		const compressionEnabled = this._options.compressEvents ?? true;

		if (
			this._queuedCompressionEvents > 0 ||
			(compressionEnabled && shouldUseNativeAsyncGzip(event))
		) {
			this._enqueueCompression(event, compressionEnabled, targetSessionId, targetWindowId);
			return;
		}

		const { event: eventToSend, size } = compressionEnabled
			? compressEventSync(event, this._logger)
			: { event, size: estimateSize(event) };
		this._captureProcessedEvent(event, eventToSend, size, targetSessionId, targetWindowId);
	}

	private _clearFlushBufferTimer(): void {
		if (this._flushBufferTimer) {
			clearTimeout(this._flushBufferTimer);
			this._flushBufferTimer = undefined;
		}
	}

	private _scheduleFlushBuffer(): void {
		if (!this._flushBufferTimer) {
			this._flushBufferTimer = setTimeout(() => {
				this._flushBuffer();
			}, RECORDING_BUFFER_TIMEOUT);
		}
	}

	// Custom events are lifecycle markers. A buffer holding nothing else has no content to
	// render, so shipping it as a session's first block opens a recording that plays back as
	// nothing. Once the session has a FullSnapshot, later marker-only blocks are fine.
	// $session_starting and $session_ending are exempt: they keep the linking chain.
	private _wouldOpenRecordingWithMarkersOnly(): boolean {
		if (
			this._lastFullSnapshotSessionId === this._buffer.sessionId ||
			this._buffer.data.length === 0
		) {
			return false;
		}
		return this._buffer.data.every(
			(event) =>
				event?.type === EventType.Custom &&
				event.data?.tag !== "$session_ending" &&
				event.data?.tag !== "$session_starting",
		);
	}

	private _flushBuffer(isUnloading = false): SnapshotBuffer {
		this._clearFlushBufferTimer();

		// hold the buffer rather than ship a recording for an epoch nobody touched
		if (this._holdFlushUntilInteraction) {
			return this._buffer;
		}

		// keep the markers rather than open a recording with them: the next capture schedules another
		// flush, so they ship alongside the content that follows, and go with the page if none does
		if (this._wouldOpenRecordingWithMarkersOnly()) {
			// unplayable either way, so a flush that finds them past the cap drops them rather than
			// holding them
			if (this._buffer.size > RECORDING_MAX_EVENT_SIZE) {
				return this._clearBuffer();
			}
			if (isUnloading) {
				this._parkBufferForNextPage();
			}
			return this._buffer;
		}

		// consent can be withdrawn while recording: what was held goes, nothing is sent
		if (!this._client.canCapture) {
			return this._clearBuffer();
		}

		const validatedBuffer = this._buffer;

		// never flush while a sampling decision is missing (e.g. wiped by a reset) — an
		// undecided session reads as ACTIVE and would leak a batch it then decides not to record
		this._strategy?.ensureSamplingDecision(this.sessionId);

		const isBelowMinimumDuration = this._isBelowMinimumDuration();
		const status = this.status;

		// run on every flush, not just the buffering branch: when the session goes active this
		// clears the saved reason, so a later session that buffers for the same condition still logs
		this._maybeLogBufferingReason(status);

		if (
			status === BUFFERING ||
			status === "paused" ||
			status === "disabled" ||
			isBelowMinimumDuration
		) {
			// ACTIVE or SAMPLED here means the minimum duration is the only gate left: both are
			// shippable statuses that only reach this branch through isBelowMinimumDuration. Shipping
			// past it would open a recording the project configured away, so park it instead: it
			// ships from the next page once the session is long enough, and dies with the tab if it
			// ended here
			if (isUnloading && (status === "active" || status === "sampled")) {
				this._parkBufferForNextPage();
			}
			this._scheduleFlushBuffer();
			return this._buffer;
		}

		if (validatedBuffer.data.length > 0) {
			const host = this._currentHost();
			const variants = this._variantKeys();
			// what does not fit the browser's budget as the page goes waits for the next page
			const unsent: SnapshotBuffer[] = [];
			for (const snapshotBuffer of splitBuffer(validatedBuffer)) {
				try {
					const batch = {
						sessionId: snapshotBuffer.sessionId,
						windowId: snapshotBuffer.windowId,
						distinctId: this._bufferDistinctId || this._client.distinctId,
						data: snapshotBuffer.data,
						size: snapshotBuffer.size,
						properties: {
							...(host ? { $snapshot_host: host } : {}),
							// The visitor's experiment arms, which the block's row is filed under.
							...(variants ? { $feature_variants: variants } : {}),
							...(this._throttledMutationsDropped > 0
								? {
										$sdk_debug_replay_throttled_mutations_dropped: this._throttledMutationsDropped,
									}
								: {}),
							...(this._oversizedMutationsDropped > 0
								? {
										$sdk_debug_replay_oversized_mutations_dropped: this._oversizedMutationsDropped,
									}
								: {}),
							...(this._oversizedMutationBytesDropped > 0
								? {
										$sdk_debug_replay_oversized_mutation_bytes_dropped:
											this._oversizedMutationBytesDropped,
									}
								: {}),
							...(this._unstringifiableEventsDropped > 0
								? {
										$sdk_debug_replay_unstringifiable_events_dropped:
											this._unstringifiableEventsDropped,
									}
								: {}),
						},
					};
					if (!isUnloading) {
						this._sender.send(batch);
					} else if (!this._sender.sendOnUnload(batch)) {
						unsent.push(snapshotBuffer);
						continue;
					}
					this._flushedSizeTracker.trackSize(snapshotBuffer.sessionId, snapshotBuffer.size);
				} catch (error) {
					// one chunk that cannot be sent must not drop the chunks after it
					this._logger.warn("could not send snapshot chunk - skipping it", error);
				}
			}

			if (unsent.length > 0) {
				const distinctId = this._bufferDistinctId;
				this._buffer = {
					size: unsent.reduce((total, part) => total + part.size, 0),
					data: unsent.flatMap((part) => part.data),
					sizes: unsent.flatMap((part) => part.sizes),
					sessionId: validatedBuffer.sessionId,
					windowId: validatedBuffer.windowId,
				};
				this._bufferDistinctId = distinctId;
				this._parkBufferForNextPage();
				return this._buffer;
			}

			// a cancelled beforeunload or a later pagehide flush can ship a previously parked buffer
			if (this._lastParkedBufferSize !== undefined) {
				this._forgetParkedBuffer();
			}

			// Notify strategy that initial flush is complete (performance optimization)
			this._strategy?.onFlushComplete();
		}

		// buffer is empty, we clear it in case the session id has changed
		return this._clearBuffer();
	}

	/** The tab's sessionStorage, where a held buffer waits for the next page; none when the integrator says so. */
	private get _sessionStorage(): Pick<Storage, "getItem" | "setItem" | "removeItem"> | undefined {
		if (this._options.sessionStorage === false) {
			return undefined;
		}
		try {
			return this._options.sessionStorage ?? globalThis.sessionStorage;
		} catch {
			return undefined;
		}
	}

	/**
	 * Parks the buffer for the next page in this tab. A gate holds the buffer for a retry that an
	 * unloading page never runs, so without this the snapshots die with the page and the
	 * recording opens partway through the session.
	 */
	private _parkBufferForNextPage(): void {
		const storage = this._sessionStorage;
		if (
			!storage ||
			this._buffer.data.length === 0 ||
			this._buffer.size === this._lastParkedBufferSize ||
			this._buffer.size > RECORDING_MAX_EVENT_SIZE
		) {
			return;
		}
		try {
			storage.setItem(this._pendingBufferStorageKey, JSON.stringify(this._buffer));
			this._lastParkedBufferSize = this._buffer.size;
		} catch (error) {
			this._logger.warn("could not keep the recording for the next page", error);
		}
	}

	private _forgetParkedBuffer(): void {
		try {
			this._sessionStorage?.removeItem(this._pendingBufferStorageKey);
		} catch {
			// What cannot be removed is refused by the next page: its session or window differs, or it was shipped.
		}
		this._lastParkedBufferSize = undefined;
	}

	private _restorePendingBuffer(): void {
		const storage = this._sessionStorage;
		if (this._pendingBufferRestored || !storage) {
			return;
		}
		this._pendingBufferRestored = true;

		let parked: unknown;
		try {
			const text = storage.getItem(this._pendingBufferStorageKey);
			storage.removeItem(this._pendingBufferStorageKey);
			parked = text === null ? null : JSON.parse(text);
		} catch {
			return;
		}
		if (
			!isObject(parked) ||
			!Array.isArray(parked.data) ||
			parked.data.length === 0 ||
			!Array.isArray(parked.sizes) ||
			parked.sizes.length !== parked.data.length ||
			typeof parked.size !== "number"
		) {
			return;
		}
		// same epoch, same tab only: a rotation or a duplicated tab (which copies sessionStorage)
		// must not replay another epoch's snapshots
		if (parked.sessionId !== this._sessionId || parked.windowId !== this._windowId) {
			return;
		}
		if (this._buffer.data.length > 0) {
			return;
		}
		this._buffer = parked as unknown as SnapshotBuffer;
		this._bufferDistinctId = this._client.distinctId;
	}

	/**
	 * The page's hostname, masked as the recording's URLs are. Not resolved
	 * against the page: a masking callback that answers "REDACTED" leaves no host.
	 */
	private _currentHost(): string | undefined {
		try {
			const href = currentHref();
			const masked = href ? this._maskReplayUrl(href) : undefined;
			return masked ? new URL(masked).hostname || undefined : undefined;
		} catch {
			return undefined;
		}
	}

	/**
	 * A URL as a recording keeps it: without its fragment where the integrator
	 * says, campaign parameters that are personal data masked where it says,
	 * then through its `maskCapturedNetworkRequestFn`. A callback that fails
	 * keeps no URL at all.
	 */
	private _maskReplayUrl(url: string, forceStripHash = false): string | undefined {
		const href =
			forceStripHash || this._options.disableCaptureUrlHashes === true ? stripUrlHash(url) : url;
		const paramsToMask = this._options.maskPersonalDataProperties
			? [...PERSONAL_DATA_CAMPAIGN_PARAMS, ...(this._options.customPersonalDataProperties ?? [])]
			: [];
		try {
			const masked = maskQueryParams(href, paramsToMask, MASKED);
			const maskFn = this._options.maskCapturedNetworkRequestFn;
			if (!maskFn) {
				return masked;
			}
			const result = maskFn({ name: masked } as Parameters<typeof maskFn>[0]);
			// a callback that answers `url` where it should answer `name` is read too, as posthog-js reads it
			return result?.name ?? (result as { url?: string } | null | undefined)?.url ?? undefined;
		} catch (error) {
			this._logger.warn("could not mask a URL for the recording; leaving it out", error);
			return undefined;
		}
	}

	private _canCaptureJsonLd(): boolean {
		return (
			this._jsonLdCaptureReady &&
			this._options.captureJsonLd === true &&
			!this._urlTriggerMatching.urlBlocked &&
			this._isIdle !== true
		);
	}

	private _tryAddJsonLdEvent(jsonLd: unknown): boolean {
		if (!this._canCaptureJsonLd()) {
			return false;
		}
		try {
			this._rrweb.addCustomEvent(JSON_LD_EVENT_TAG, jsonLd);
			return this._canCaptureJsonLd();
		} catch {
			return false;
		}
	}

	private _scheduleJsonLdScan(force = false): void {
		// Run the scan after the current rrweb event updates the JSON-LD capture state.
		void Promise.resolve().then(() => this._jsonLdCapture?.scan(force));
	}

	/** Whether this session has already had a buffer as long as the minimum duration (strict mode). */
	private _hasPassedMinimumDuration(): boolean {
		return this._client.kv.get(PAST_MINIMUM_DURATION_KEY) === this._sessionId;
	}

	/** The span of the buffered snapshots, first to last. */
	private _getBufferDuration(): number | null {
		if (this._buffer.data.length === 0) {
			return null;
		}
		const firstTimestamp: unknown = this._buffer.data[0]?.timestamp;
		const lastTimestamp: unknown = this._buffer.data[this._buffer.data.length - 1]?.timestamp;
		if (typeof firstTimestamp !== "number" || typeof lastTimestamp !== "number") {
			return null;
		}
		return lastTimestamp - firstTimestamp;
	}

	private _isBelowMinimumDuration(): boolean {
		const minimumDuration = this._strategy?.getMinimumDuration(this.sessionId);
		if (typeof minimumDuration !== "number") {
			return false;
		}

		if (!this._options.strictMinimumDuration) {
			const sessionDuration = this._sessionDuration;
			const isPositiveSessionDuration = typeof sessionDuration === "number" && sessionDuration >= 0;
			return isPositiveSessionDuration && sessionDuration < minimumDuration;
		}

		// strict: the recorded span itself must reach the minimum, not the session's age
		if (this._hasPassedMinimumDuration()) {
			return false;
		}
		const bufferDuration = this._getBufferDuration();
		if (bufferDuration === null) {
			return true;
		}
		if (bufferDuration >= minimumDuration) {
			this._client.kv.set(PAST_MINIMUM_DURATION_KEY, this._sessionId);
			return false;
		}
		return true;
	}

	private get _sessionDuration(): number | null {
		const mostRecentSnapshot = this._buffer?.data[this._buffer.data.length - 1];
		return mostRecentSnapshot ? mostRecentSnapshot.timestamp - this._sessionStartTimestamp : null;
	}

	private _captureSnapshotBuffered(
		snapshot: eventWithTime | compressedEventWithTime,
		snapshotBytes: number,
		targetSessionId: string,
		targetWindowId: string,
	): void {
		const additionalBytes = 2 + (this._buffer?.data.length || 0); // 2 bytes for the array brackets and 1 byte for each comma

		// A session-id mismatch must flush and rebind even while idle, or an idle rotation
		// appends the new session's Meta and FullSnapshot to the old session's buffer.
		const sessionChanged = this._buffer.sessionId !== targetSessionId;

		if (
			sessionChanged ||
			// we never want to flush a healthy same-session buffer while confirmed idle, but
			// 'unknown' still captures so its buffer must respect the size cap
			(this._isIdle !== true &&
				!this._holdFlushUntilInteraction &&
				this._buffer.size + snapshotBytes + additionalBytes > RECORDING_MAX_EVENT_SIZE)
		) {
			const sessionBeforeFlush = this._sessionId;
			this._buffer = this._flushBuffer();
			// a rotation adopted re-entrantly during that flush owns this._buffer now
			if (this._sessionId !== sessionBeforeFlush) {
				return;
			}
			// A suppressed flush returns the buffer un-drained, and relabeling the prior session's
			// events would mis-attribute them, so discard them instead.
			if (sessionChanged && this._buffer.data.length > 0) {
				this._buffer = this._clearBuffer();
			}
			this._buffer.sessionId = targetSessionId;
			this._buffer.windowId = targetWindowId;
		}

		// a held buffer can't ship at the cap, so bound memory instead: stop collecting but
		// keep what is held, so a release still ships the epoch from its start
		if (
			this._holdFlushUntilInteraction &&
			(this._heldBufferOverflowed ||
				this._buffer.size + snapshotBytes + additionalBytes > RECORDING_MAX_EVENT_SIZE)
		) {
			this._heldBufferOverflowed = true;
			return;
		}

		if (this._buffer.data.length === 0) {
			this._bufferDistinctId = this._client.distinctId;
		}
		this._buffer.size += snapshotBytes;
		this._buffer.data.push(snapshot);
		this._buffer.sizes.push(snapshotBytes);

		// Schedule the flush unless confirmed idle or held
		if (this._isIdle !== true && !this._holdFlushUntilInteraction) {
			this._scheduleFlushBuffer();
		}
	}

	private _clearBuffer(): SnapshotBuffer {
		this._buffer = {
			size: 0,
			data: [],
			sizes: [],
			sessionId: this._sessionId,
			windowId: this._windowId,
		};
		this._bufferDistinctId = "";
		return this._buffer;
	}

	private _onBeforeUnload = (): void => {
		// If still buffering (waiting for triggers), discard the buffer
		if (this.status === BUFFERING) {
			this._clearBuffer();
			return;
		}

		// a clean unload releases a fresh-start hold for passive visits (reading, video),
		// but only if the document was ever visible. Rotation-born holds stay held.
		if (
			this._holdFlushUntilInteraction &&
			this._heldEpochShipsOnUnload &&
			this._documentWasEverVisible
		) {
			this._setFlushHold(undefined);
			this._heldBufferOverflowed = false;
		}
		// beforeunload cannot wait for async CompressionStream work: compress the queue now
		this._drainCompressionQueueSync();
		this._flushBuffer(true);
		// what waits for a retry goes too, while the budget lasts
		this._sender.flushOnUnload();
	};

	// pagehide fires after beforeunload, and after rrweb's own pagehide listener has
	// synchronously emitted any remaining deferred stylesheet mutations: ship them too.
	private _onPageHide = (): void => {
		this._onBeforeUnload();
	};

	private _onOffline = (): void => {
		this._tryAddCustomEvent("browser offline", {});
	};

	private _onOnline = (): void => {
		this._tryAddCustomEvent("browser online", {});
	};

	private _onVisibilityChange = (): void => {
		const visibility = documentOf()?.visibilityState;
		if (visibility) {
			if (visibility === "visible") {
				this._documentWasEverVisible = true;
			}
			this._tryAddCustomEvent(`window ${visibility}`, {});
		}
	};

	private _reportStarted(startReason: StartReason, tagPayload?: Record<string, unknown>): void {
		registerForSession(this._client.kv, this._sessionId, {
			[SESSION_RECORDING_START_REASON]: startReason,
		});
		this._logger.info(startReason.replace("_", " "), tagPayload);
		if (startReason !== "session_id_changed") {
			this._tryAddCustomEvent("$recording_started", { reason: startReason, ...tagPayload });
		}
	}

	/**
	 * Names the trigger conditions that are keeping the session in BUFFERING, so diagnostics can
	 * identify which leg failed instead of only reporting an unexplained "buffering".
	 */
	private _maybeLogBufferingReason(status: SessionRecordingStatus): void {
		const pending =
			status === BUFFERING
				? (this._strategy?.getPendingTriggerConditions(this.sessionId) ?? [])
				: [];
		if (pending.length === 0) {
			if (this._lastLoggedBufferingReason !== undefined) {
				this._triggerHost.registerForSession({
					[SDK_DEBUG_REPLAY_PENDING_TRIGGER_CONDITIONS]: [],
				});
			}
			this._lastLoggedBufferingReason = undefined;
			return;
		}
		const reason = pending.join(", ");
		const reasonKey = `${this.sessionId}:${reason}`;
		// only report on change so the flush cadence doesn't repeat diagnostics while buffering
		if (reasonKey === this._lastLoggedBufferingReason) {
			return;
		}
		this._lastLoggedBufferingReason = reasonKey;
		this._triggerHost.registerForSession({
			[SDK_DEBUG_REPLAY_PENDING_TRIGGER_CONDITIONS]: pending,
		});
		this._logger.info(`buffering: ${reason}`);
	}

	private _clearBufferBeforeMostRecentMeta(): SnapshotBuffer {
		if (this._buffer.data.length === 0) {
			return this._clearBuffer();
		}
		// Find the last meta event index by iterating backwards
		let lastMetaIndex = -1;
		for (let i = this._buffer.data.length - 1; i >= 0; i--) {
			if (this._buffer.data[i]?.type === EventType.Meta) {
				lastMetaIndex = i;
				break;
			}
		}
		if (lastMetaIndex < 0) {
			return this._clearBuffer();
		}
		this._buffer.data = this._buffer.data.slice(lastMetaIndex);
		this._buffer.sizes = this._buffer.sizes.slice(lastMetaIndex);
		this._buffer.size = this._buffer.sizes.reduce((a, b) => a + b, 0);
		return this._buffer;
	}

	private _isInteractiveEvent(event: eventWithTime): boolean {
		return (
			event.type === INCREMENTAL_SNAPSHOT_EVENT_TYPE &&
			ACTIVE_SOURCES.includes(event.data?.source as IncrementalSource)
		);
	}

	/**
	 * The client's session for an event: a user's input counts as activity, as
	 * an event does, so that it keeps the session alive or starts a new one
	 * after it expired; anything else only reads it.
	 */
	private _sessionForEvent(
		event: eventWithTime,
		isUserInteraction: boolean,
	): { sessionId: string; windowId: string; sessionStartTimestamp: number } {
		const touch = this._client.touchSession;
		if (
			isUserInteraction &&
			touch &&
			Math.abs(event.timestamp - this._lastSessionTouch) >= SESSION_TOUCH_INTERVAL_MS
		) {
			this._lastSessionTouch = event.timestamp;
			const session = touch(event.timestamp);
			if (session.sessionId) {
				return session;
			}
		}
		const session = this._client.session;
		return session.sessionId
			? session
			: {
					sessionId: this._sessionId,
					windowId: this._windowId,
					sessionStartTimestamp: this._sessionStartTimestamp,
				};
	}

	private _updateWindowAndSessionIds(event: eventWithTime): void {
		// Some recording events are triggered by non-user events (e.g. "X minutes ago" text
		// updating on the screen). We don't want to extend the session in these cases.
		const isUserInteraction = this._isInteractiveEvent(event);

		if (!isUserInteraction && this._isIdle !== true) {
			// We check if the lastActivityTimestamp is old enough to go idle
			const timeSinceLastActivity = event.timestamp - this._lastActivityTimestamp;
			if (timeSinceLastActivity > this._sessionIdleThresholdMilliseconds) {
				// we mark as idle right away, or else we get multiple idle events
				this._isIdle = true;
				// don't take full snapshots while idle
				clearInterval(this._fullSnapshotTimer);
				this._tryAddCustomEvent("sessionIdle", {
					eventTimestamp: event.timestamp,
					lastActivityTimestamp: this._lastActivityTimestamp,
					threshold: this._sessionIdleThresholdMilliseconds,
					bufferLength: this._buffer.data.length,
					bufferSize: this._buffer.size,
					// pin the marker to the session that actually went idle
					sessionId: this._sessionId,
					windowId: this._windowId,
				});
				// proactively flush the buffer in case the session is idle for a long time
				this._flushBuffer();
			}
		}

		const previousSessionId = this._sessionId;
		const previousWindowId = this._windowId;
		const lastActivityBeforeThisEvent = this._lastActivityTimestamp;
		const { windowId, sessionId, sessionStartTimestamp } = this._sessionForEvent(
			event,
			isUserInteraction,
		);

		let returningFromIdle = false;
		if (isUserInteraction) {
			this._lastActivityTimestamp = event.timestamp;
			if (this._isIdle) {
				const idleWasUnknown = this._isIdle === "unknown";
				this._isIdle = false;
				// if the idle state was unknown, we don't add an event, since we're just in bootup
				if (!idleWasUnknown) {
					this._tryAddCustomEvent("sessionNoLongerIdle", {
						reason: "user activity",
						type: event.type,
					});
					returningFromIdle = true;
				}
			}
		}

		const sessionIdChanged = previousSessionId !== sessionId;
		const windowIdChanged = previousWindowId !== windowId;

		if (sessionIdChanged || windowIdChanged) {
			if (sessionIdChanged) {
				this._tryAddCustomEvent("$session_ending", {
					currentSessionId: previousSessionId,
					currentWindowId: previousWindowId,
					nextSessionId: sessionId,
					nextWindowId: windowId,
					lastActivityTimestamp: lastActivityBeforeThisEvent,
					flushed_size: this._flushedSizeTracker.currentTrackedSize(previousSessionId),
				});
			}
			if (sessionIdChanged) {
				// a new session decides its sample and its triggers afresh
				this._strategy?.clearConditionalRecordingPersistence();
			}
			this._windowId = windowId;
			this._sessionId = sessionId;
			this._sessionStartTimestamp = sessionStartTimestamp;
			const holdNextEpoch = sessionIdChanged && this._isIdle !== false;
			if (holdNextEpoch) {
				// a rotation born without interaction starts its epoch in the 'unknown' state
				this._isIdle = "unknown";
			}
			this._restartForSessionIdChange(holdNextEpoch);
			if (sessionIdChanged) {
				this._tryAddCustomEvent("$session_starting", {
					previousSessionId,
					previousWindowId,
					nextSessionId: sessionId,
					nextWindowId: windowId,
					lastActivityTimestamp: lastActivityBeforeThisEvent,
				});
			}
		} else {
			if (isUserInteraction) {
				// first interaction within a held session ships the buffer, playable from t=0
				this._releaseHoldAndFlush();
			}
			if (returningFromIdle) {
				// a trigger-pending buffer ships on activation, so it needs the heal as
				// much as a live recording; only sampled-out and disabled states skip it
				const bufferCanShip =
					["sampled", "active"].includes(this.status) ||
					!!this._strategy?.hasPendingTriggers(this.sessionId);
				if (this._eventsDroppedWhileIdle > 0 && bufferCanShip) {
					this._tryTakeFullSnapshot();
				}
				this._scheduleJsonLdScan();
				this._scheduleFullSnapshot();
			}
		}
	}

	private _startRecorder(): void {
		if (this._stopRrweb) {
			return;
		}
		const config = this._config;
		if (!config) {
			return;
		}
		const options = this._options;

		const sessionRecordingOptions: recordOptions = {
			blockClass: BLOCK_CLASS,
			maskTextClass: MASK_TEXT_CLASS,
			ignoreSelector: IGNORE_INPUT_SELECTOR,
			maskAllInputs: config.maskAllInputs,
			maskInputOptions: { ...options.maskInputOptions, password: true },
			// JSON-LD is kept as `$json_ld` events, so the scripts it is in are left out of snapshots
			slimDOMOptions: options.captureJsonLd === true ? { script: true } : {},
			collectFonts: options.collectFonts ?? false,
			inlineStylesheet: options.inlineStylesheet ?? true,
			recordCrossOriginIframes: options.recordCrossOriginIframes ?? false,
			...(config.maskTextSelector ? { maskTextSelector: config.maskTextSelector } : {}),
			...(config.blockSelector ? { blockSelector: config.blockSelector } : {}),
			...(options.maskInputFn ? { maskInputFn: options.maskInputFn } : {}),
			...(options.maskTextFn ? { maskTextFn: options.maskTextFn } : {}),
		};
		if (options.sampling) {
			// only allow a narrow subset of rrweb's sampling options
			sessionRecordingOptions.sampling = {
				...(options.sampling.mousemove === undefined
					? {}
					: { mousemove: options.sampling.mousemove }),
				...(options.sampling.mouseInteraction === undefined
					? {}
					: { mouseInteraction: options.sampling.mouseInteraction }),
			};
		}

		const canvasRecording = this._canvasRecording;
		if (canvasRecording.enabled) {
			sessionRecordingOptions.recordCanvas = true;
			// canvas fps is owned by the canvas recording config; merge so that
			// user-provided sampling (e.g. mousemove) survives
			sessionRecordingOptions.sampling = {
				...sessionRecordingOptions.sampling,
				canvas: canvasRecording.fps,
			};
			sessionRecordingOptions.dataURLOptions = {
				type: "image/webp",
				quality: canvasRecording.quality,
			};
		}

		this._mutationThrottler =
			this._mutationThrottler ??
			new MutationThrottler(this._rrweb, {
				onBlockedNode: (id, node) => {
					const message = `Too many mutations on node '${id}'. Rate limiting. This could be due to SVG animations or something similar`;
					this._logger.info(message, { node });
				},
				onDroppedAttributeMutations: (count) => {
					this._throttledMutationsDropped += count;
				},
				resyncIntervalMs: this._fullSnapshotIntervalMillis,
				onDroppedOversizedMutation: (bytes) => {
					this._oversizedMutationsDropped += 1;
					this._oversizedMutationBytesDropped += bytes;
				},
				requestFullSnapshot: () => this._tryTakeFullSnapshot(),
				logger: this._logger,
			});

		const activePlugins = this._gatherRRWebPlugins(config);

		let hasLoggedRecorderError = false;
		this._rrwebStartAttempted = true;
		try {
			this._stopRrweb = this._rrweb({
				emit: (event) => {
					this.onRRwebEmit(event);
				},
				plugins: activePlugins,
				errorHandler: (error) => {
					if (!hasLoggedRecorderError) {
						hasLoggedRecorderError = true;
						this._logger.error(
							"rrweb internal error - recording will continue but may be incomplete",
							error,
						);
					}
					return true;
				},
				...sessionRecordingOptions,
				// rrweb defaults to the window load event, which waits for every image, font
				// and subframe, so a page whose load event is late or never fires records
				// nothing. A full snapshot only needs the DOM.
				recordAfter: "DOMContentLoaded",
			});
		} catch (error) {
			this._logger.error("rrweb failed to start", error);
			this._stopRrweb = undefined;
		}

		if (!this._stopRrweb) {
			this._rrwebError = true;
			this._logger.error(
				"rrweb failed to start - Loss of recording data is possible. Check the browser console for rrweb errors.",
			);
			return;
		}

		this._rrwebError = false;

		const doc = documentOf();
		const jsonLd = this._parts.loaded.jsonLd;
		if (this._options.captureJsonLd === true && !jsonLd) {
			this._logger.warn("JSON-LD is not captured: its part of the recorder did not load");
		}
		if (
			this._options.captureJsonLd === true &&
			jsonLd &&
			doc &&
			typeof globalThis.MutationObserver === "function" &&
			!this._jsonLdCapture
		) {
			const rrweb = this._rrweb;
			this._jsonLdCapture = jsonLd.startJsonLdCapture(doc, globalThis.MutationObserver, {
				maskUrl: (url) => this._maskReplayUrl(url),
				blockClass: BLOCK_CLASS,
				maskTextClass: MASK_TEXT_CLASS,
				...(sessionRecordingOptions.blockSelector
					? { blockSelector: sessionRecordingOptions.blockSelector }
					: {}),
				...(sessionRecordingOptions.maskTextSelector
					? { maskTextSelector: sessionRecordingOptions.maskTextSelector }
					: {}),
				isRecordedElement: (element) => rrweb.mirror.getId(element) > 0,
				getCaptureState: () =>
					this._options.captureJsonLd !== true ||
					this._urlTriggerMatching.urlBlocked ||
					this._urlTriggerMatching.isCurrentUrlBlocked()
						? null
						: this._canCaptureJsonLd(),
				emit: (jsonLd) => this._tryAddJsonLdEvent(jsonLd),
			});
			if (this._urlTriggerMatching.isCurrentUrlBlocked()) {
				this._jsonLdCapture.scan();
			}
		}

		// We reset the last activity timestamp, resetting the idle timer
		this._lastActivityTimestamp = Date.now();
		// stay unknown if we're not sure if we're idle or not
		this._isIdle = typeof this._isIdle === "boolean" ? this._isIdle : "unknown";

		this._tryAddCustomEvent("$session_options", {
			sessionRecordingOptions: {
				...sessionRecordingOptions,
				blockClass: String(sessionRecordingOptions.blockClass),
				maskTextClass: String(sessionRecordingOptions.maskTextClass),
			},
			activePlugins: activePlugins.map((plugin) => plugin?.name),
		});
	}
}

export const createRecorder: RecorderModule["createRecorder"] = (
	client,
	options,
	documentWasEverVisible,
	parts,
) => new SessionRecorder(client, options, documentWasEverVisible, undefined, parts);
