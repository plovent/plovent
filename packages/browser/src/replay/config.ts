/*
 * Session replay's settings: what the integrator gives `sessionReplay()`, and
 * what remote config's `sessionRecording` block says, resolved as posthog-js
 * resolves them (packages/browser/src/extensions/replay/session-recording.ts,
 * `_persistRemoteConfig`, and the recorder's `_masking`, `_isConsoleLogCaptureEnabled`
 * and sample-rate reads, MIT, (c) PostHog Inc., at
 * 524cc47fa90e521e9c3fa65d09bba87c1b5c7e2a): what the integrator set wins, and
 * remote config fills the rest.
 *
 * Nothing here imports rrweb: the replay entry reads it before deciding to
 * load the recorder.
 */

import type { Client, DeepReadonly, Logger } from "../common/index.ts";
import type { MaskInputFn, MaskInputOptions, MaskTextFn, SamplingStrategy } from "./rrweb-types.ts";
import { isValidSampleRate } from "./sampling.ts";
import type { NetworkCaptureOptions } from "./network-config.ts";
import type { NetworkRecordOptions } from "./network-types.ts";
import type { PartLoaders, PartsHost } from "./parts.ts";
import type { FlagVariant, TriggerGroup, TriggerType, UrlTrigger } from "./triggers.ts";

/** Where Plovent takes recordings, unless remote config names another path. */
export const DEFAULT_ENDPOINT = "/s/";

/** The tag of the custom events JSON-LD capture adds (json-ld.ts), which the recorder reads without loading it. */
export const JSON_LD_EVENT_TAG = "$json_ld";
/** posthog-js's `RECORDING_IDLE_THRESHOLD_MS`: five minutes without input pause a recording. */
export const DEFAULT_IDLE_THRESHOLD_MS = 5 * 60 * 1000;
/** posthog-js's default `full_snapshot_interval_millis`: a fresh full snapshot every five minutes. */
export const DEFAULT_FULL_SNAPSHOT_INTERVAL_MS = 5 * 60 * 1000;

/**
 * Elements whose class says so are left out of a recording, or their text
 * masked: Plovent's classes, and posthog-js's, so that markup written for
 * posthog-js keeps its privacy.
 */
export const BLOCK_CLASS = /^(plovent|ph)-no-capture$/;
export const MASK_TEXT_CLASS = /^(plovent|ph)-mask$/;
export const IGNORE_INPUT_SELECTOR = ".plovent-ignore-input, .ph-ignore-input";

/** A URL pattern, as remote config's `urlBlocklist` gives one. */
export type UrlPattern = UrlTrigger;

/** posthog-js's `trigger_pending_buffer_interval_millis` default and bounds. */
export const DEFAULT_TRIGGER_PENDING_BUFFER_INTERVAL_MS = 60 * 1000;
export const MIN_TRIGGER_PENDING_BUFFER_INTERVAL_MS = 1000;
export const MAX_TRIGGER_PENDING_BUFFER_INTERVAL_MS = 60 * 60 * 1000;

export interface SessionReplayOptions extends NetworkCaptureOptions {
	/**
	 * Record when the project records, which remote config says (the
	 * default), or never, with `false`.
	 */
	enabled?: boolean;
	/** Mask every input's value. Default `true`; passwords are always masked. */
	maskAllInputs?: boolean;
	/** Mask all text on the page, as `maskTextSelector: "*"` does. Default `false`. */
	maskAllText?: boolean;
	/** Mask the text of elements matching this selector. */
	maskTextSelector?: string;
	/** Leave elements matching this selector out of recordings altogether. */
	blockSelector?: string;
	/** rrweb's per-type input masking; `password` is always on. */
	maskInputOptions?: MaskInputOptions;
	/** Rewrite an input's value before it is recorded. */
	maskInputFn?: MaskInputFn;
	/** Rewrite an element's text before it is recorded. */
	maskTextFn?: MaskTextFn;
	/** Capture console lines into recordings: overrides remote config's `consoleLogRecordingEnabled`. */
	captureConsoleLogs?: boolean;
	/** The share of sessions recorded, 0 to 1: overrides remote config's `sampleRate`. */
	sampleRate?: number;
	/** Send nothing for a session shorter than this: overrides remote config's `minimumDurationMilliseconds`. */
	minimumDurationMilliseconds?: number;
	/**
	 * posthog-js's `strictMinimumDuration`: the minimum duration is met by what
	 * was recorded, first snapshot to last, rather than by the session's age.
	 * Default `false`.
	 */
	strictMinimumDuration?: boolean;
	/**
	 * Where a recording a gate still holds as the page goes waits for the next
	 * page in the tab. The tab's sessionStorage by default; `false` keeps
	 * nothing there, as a client created with `storage: false` should.
	 */
	sessionStorage?: Pick<Storage, "getItem" | "setItem" | "removeItem"> | false;
	/**
	 * How much a page sends, gzipped, as it goes. Default 80% of the browser's
	 * 64 KiB budget for requests that outlive their page.
	 */
	unloadBudgetBytes?: number;
	/** Pause recording on pages whose URL matches one of these (with remote config's `urlBlocklist`). */
	urlBlocklist?: readonly (string | RegExp)[];
	/** Input-free time after which a recording pauses until the next input. Default five minutes. */
	sessionIdleThresholdMs?: number;
	/** How often to take a fresh full snapshot. Default five minutes; `0` turns it off. */
	fullSnapshotIntervalMs?: number;
	/**
	 * posthog-js's `trigger_pending_buffer_interval_millis`: while a session
	 * waits for its triggers, a full snapshot this often, and only what came
	 * after the last one kept. One minute by default; 1 second to 1 hour.
	 */
	triggerPendingBufferIntervalMs?: number;
	/** Compress full snapshots and mutations in the browser, as posthog-js does. Default `true`. */
	compressEvents?: boolean;
	/** rrweb's own sampling of mouse movement and interaction. */
	sampling?: Pick<SamplingStrategy, "mousemove" | "mouseInteraction">;
	/** Record same-origin iframes' contents too. Default `false`. */
	recordCrossOriginIframes?: boolean;
	/** Inline style sheets into snapshots. Default `true`. */
	inlineStylesheet?: boolean;
	/** Collect web fonts. Default `false`. */
	collectFonts?: boolean;
	/**
	 * Record network requests on `localhost` and `127.0.0.1` too, which
	 * posthog-js leaves out of recordings. Default `false`.
	 */
	allowLocalhostNetworkCapture?: boolean;
	/**
	 * posthog-js's `session_recording.captureJsonLd`: keep the page's
	 * schema.org JSON-LD as `$json_ld` events (products, offers, events,
	 * organizations; never free text), and leave its scripts out of snapshots.
	 * Default `false`.
	 */
	captureJsonLd?: boolean;
	/**
	 * Mask campaign parameters that can be personal data (`gclid`, `fbclid`
	 * and the like) in the URLs recordings keep, as the web context's option
	 * of the same name masks them in events. Default `false`.
	 */
	maskPersonalDataProperties?: boolean;
	/** More query parameters to mask, with `maskPersonalDataProperties`. */
	customPersonalDataProperties?: readonly string[];
	/** posthog-js's `disable_capture_url_hashes`: leave fragments out of the URLs recordings keep. */
	disableCaptureUrlHashes?: boolean;
	/**
	 * posthog-js's `session_recording.captureCanvas`: whether recordings keep
	 * what canvases draw, how many frames a second (at most 12) and at what
	 * WebP quality (0 to 1), over remote config's `recordCanvas`, `canvasFps`
	 * and `canvasQuality`.
	 */
	captureCanvas?: {
		recordCanvas?: boolean | null;
		canvasFps?: number | null;
		canvasQuality?: string | number | null;
	};
	/**
	 * How the recorder is loaded. By default a dynamic import of the recorder
	 * chunk, the first time a session is to be recorded.
	 */
	loadRecorder?: () => Promise<RecorderModule>;
	/**
	 * How the recorder's optional parts are loaded (parts.ts). By default a
	 * dynamic import of each one's chunk, when a recording first uses it.
	 */
	loadParts?: PartLoaders;
}

/** Why a recording started, as posthog-js's `SessionStartReason` names it. */
export type StartReason =
	| "recording_initialized"
	| "session_id_changed"
	| "sampled"
	| "sampling_overridden"
	| "linked_flag_matched"
	| "linked_flag_overridden"
	| "url_trigger_matched"
	| "event_trigger_matched"
	| "experiment_arm";

/** What `startRecording` overrides, as posthog-js's `startSessionRecording` does. */
export interface RecordingOverrides {
	/** Record this session whatever its sample. */
	sampling?: boolean;
	/** Record this session whether or not its linked flag is on. */
	linked_flag?: boolean;
	/** Record this session as if its URL trigger had matched. */
	url_trigger?: boolean;
	/** Record this session as if its event trigger had matched. */
	event_trigger?: boolean;
}

/** The recorder's surface, which the replay entry drives once it is loaded. */
export interface Recorder {
	readonly isStarted: boolean;
	readonly status: SessionRecordingStatus;
	readonly sessionId: string;
	/** What events carry to debug a recording, as posthog-js's `sdkDebugProperties`. */
	readonly sdkDebugProperties: Record<string, unknown>;
	start(config: ReplayConfig, reason?: StartReason): void;
	stop(): void;
	discard(): void;
	overrideSampling(): void;
	overrideLinkedFlag(): void;
	overrideTrigger(triggerType: TriggerType): void;
	addCustomEvent(tag: string, payload: unknown): boolean;
}

/** What the lazily loaded recorder chunk exports. */
export interface RecorderModule {
	createRecorder(
		client: Client,
		options: SessionReplayOptions,
		documentWasEverVisible: boolean,
		/** The parts the replay entry loaded for it (parts.ts): console, network, JSON-LD, trigger groups. */
		parts?: PartsHost,
	): Recorder;
}

/**
 * posthog-js's `SessionRecordingStatus`: whether this session is being
 * recorded, and if not, why. `buffering` holds what is recorded until the
 * session's triggers decide.
 */
export type SessionRecordingStatus =
	| "disabled"
	| "awaiting_config"
	| "lazy_loading"
	| "active"
	| "sampled"
	| "buffering"
	| "paused"
	| "rrweb_error";

/** Remote config's `experimentArms.short`: variant keys by flag, anything else none. */
function shortArmsOf(value: unknown): Record<string, readonly string[]> {
	const short = isRecord(value) && isRecord(value.short) ? value.short : {};
	const arms: Record<string, readonly string[]> = {};
	for (const [flag, variants] of Object.entries(short)) {
		if (!Array.isArray(variants)) continue;
		const keys = variants.filter((variant): variant is string => typeof variant === "string");
		if (keys.length > 0) arms[flag] = keys;
	}
	return arms;
}

/** What a recording follows, once the project records. */
export interface ReplayConfig {
	/** The path under `apiHost` recordings are sent to. */
	readonly endpoint: string;
	readonly consoleLogs: boolean;
	/** The share of sessions to record, or null for all of them. */
	readonly sampleRate: number | null;
	/**
	 * Plovent's `experimentArms.short`: the experiment arms, variant keys by
	 * flag, still short of their day's recordings, whose sessions are
	 * recorded past `sampleRate` (API.md §5.8). Empty for none.
	 */
	readonly shortArms?: Readonly<Record<string, readonly string[]>>;
	readonly minimumDurationMs: number | null;
	readonly maskAllInputs: boolean;
	readonly maskTextSelector: string | undefined;
	readonly blockSelector: string | undefined;
	/** Pages recording pauses on: remote config's, then the integrator's. */
	readonly urlBlocklist: readonly UrlTrigger[];
	/** Version 1's triggers: pages and events that start recording, and a flag. */
	readonly urlTriggers: readonly UrlTrigger[];
	readonly eventTriggers: readonly string[];
	readonly linkedFlag: string | FlagVariant | null;
	/** Whether all of version 1's triggers must match, or any one. */
	readonly triggerMatchType: "any" | "all" | undefined;
	/** 2 where remote config sends trigger groups, which then decide. */
	readonly version: 1 | 2;
	readonly triggerGroups: readonly TriggerGroup[];
	/**
	 * What remote config says of network capture: its `networkPayloadCapture`,
	 * and the top-level `capturePerformance`, as posthog-js persists them.
	 */
	readonly networkPayloadCapture: {
		readonly recordHeaders?: boolean;
		readonly recordBody?: boolean;
		readonly capturePerformance?: boolean | { readonly network_timing?: boolean };
	};
	/** What remote config says of canvases: `recordCanvas`, `canvasFps`, `canvasQuality`. */
	readonly canvasRecording: {
		readonly enabled?: boolean;
		readonly fps?: number;
		readonly quality?: string | number;
	};
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/** A number from remote config, which may send it as a numeric string. */
const remoteNumber = (value: unknown): number | undefined => {
	if (typeof value === "number" && Number.isFinite(value)) {
		return value;
	}
	if (typeof value === "string" && value.trim() !== "") {
		const parsed = Number(value.trim());
		return Number.isFinite(parsed) ? parsed : undefined;
	}
	return undefined;
};

const sampleRateOf = (value: unknown, source: string, logger: Logger): number | null => {
	if (value === undefined || value === null) {
		return null;
	}
	const parsed = typeof value === "number" ? value : remoteNumber(value);
	if (!isValidSampleRate(parsed)) {
		logger.warn(`${source} must be between 0 and 1. Ignoring invalid value:`, value);
		return null;
	}
	return parsed;
};

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Remote config's URL patterns: those that say how they match. */
const urlTriggersOf = (remote: unknown): UrlTrigger[] =>
	(Array.isArray(remote) ? remote : []).flatMap((entry) =>
		isRecord(entry) && entry.matching === "regex" && typeof entry.url === "string"
			? [{ url: entry.url, matching: "regex" as const }]
			: [],
	);

/**
 * The pages recording pauses on: remote config's, and the integrator's, a
 * string matching where a URL contains it, and a RegExp as it is, but
 * stateless (no `g` or `y`).
 */
const blocklistOf = (
	local: readonly (string | RegExp)[] | undefined,
	remote: unknown,
): UrlTrigger[] => [
	...urlTriggersOf(remote),
	...(local ?? []).map((entry): UrlTrigger => {
		if (typeof entry === "string") {
			return { url: escapeRegExp(entry), matching: "regex" };
		}
		const flags = entry.flags.replace(/[gy]/g, "");
		return { url: entry.source, matching: "regex", ...(flags ? { flags } : {}) };
	}),
];

/** A linked flag as remote config sends it: a key, or `{ flag, variant }`. */
const linkedFlagOf = (remote: unknown): string | FlagVariant | null => {
	if (typeof remote === "string" && remote !== "") {
		return remote;
	}
	if (isRecord(remote) && typeof remote.flag === "string") {
		return {
			flag: remote.flag,
			...(typeof remote.variant === "string" ? { variant: remote.variant } : {}),
		};
	}
	return null;
};

/** A trigger group's flag: as a linked flag is sent, or as PostHog keeps it, `{ key, variant }`. */
const groupFlagOf = (remote: unknown): string | FlagVariant | null =>
	linkedFlagOf(remote) ??
	(isRecord(remote) && typeof remote.key === "string"
		? {
				key: remote.key,
				...(typeof remote.variant === "string" ? { variant: remote.variant } : {}),
			}
		: null);

/** Version 2's trigger groups, those an SDK can read. */
const triggerGroupsOf = (remote: unknown): TriggerGroup[] =>
	(Array.isArray(remote) ? remote : []).flatMap((group) => {
		if (
			!isRecord(group) ||
			typeof group.id !== "string" ||
			typeof group.sampleRate !== "number" ||
			!isRecord(group.conditions)
		) {
			return [];
		}
		const conditions = group.conditions;
		const events = Array.isArray(conditions.events)
			? conditions.events.flatMap((event: unknown) =>
					typeof event === "string"
						? [{ name: event }]
						: isRecord(event) && typeof event.name === "string"
							? [event as { name: string }]
							: [],
				)
			: undefined;
		return [
			{
				...(group as unknown as TriggerGroup),
				conditions: {
					...(conditions as TriggerGroup["conditions"]),
					...(events ? { events } : {}),
					...(Array.isArray(conditions.urls) ? { urls: urlTriggersOf(conditions.urls) } : {}),
					...(conditions.flag === undefined ? {} : { flag: groupFlagOf(conditions.flag) }),
				},
			},
		];
	});

/**
 * The project's recording settings, from remote config's `sessionRecording`
 * block and the integrator's options; `false` when the project does not record.
 */
export function resolveReplayConfig(
	block: DeepReadonly<unknown>,
	options: SessionReplayOptions,
	logger: Logger,
	capturePerformance?: DeepReadonly<unknown>,
): ReplayConfig | false {
	if (!isRecord(block)) {
		return false;
	}
	const masking = isRecord(block.masking) ? block.masking : {};
	const remoteMaskAllInputs =
		typeof masking.maskAllInputs === "boolean" ? masking.maskAllInputs : undefined;
	const remoteTextSelector =
		typeof masking.maskTextSelector === "string" ? masking.maskTextSelector : undefined;
	const remoteBlockSelector =
		typeof masking.blockSelector === "string" ? masking.blockSelector : undefined;
	const minimumDuration =
		options.minimumDurationMilliseconds ?? remoteNumber(block.minimumDurationMilliseconds);
	const triggerGroups = triggerGroupsOf(block.triggerGroups);
	const network = isRecord(block.networkPayloadCapture) ? block.networkPayloadCapture : {};
	return {
		endpoint:
			typeof block.endpoint === "string" && block.endpoint.startsWith("/")
				? block.endpoint
				: DEFAULT_ENDPOINT,
		consoleLogs: options.captureConsoleLogs ?? block.consoleLogRecordingEnabled === true,
		sampleRate:
			sampleRateOf(options.sampleRate, "sessionReplay's sampleRate", logger) ??
			sampleRateOf(block.sampleRate, "remote config sampleRate", logger),
		// An integrator's own rate is theirs: no floor over it.
		shortArms: options.sampleRate === undefined ? shortArmsOf(block.experimentArms) : {},
		minimumDurationMs:
			typeof minimumDuration === "number" && minimumDuration > 0 ? minimumDuration : null,
		maskAllInputs: options.maskAllInputs ?? remoteMaskAllInputs ?? true,
		maskTextSelector: options.maskAllText ? "*" : (options.maskTextSelector ?? remoteTextSelector),
		blockSelector: options.blockSelector ?? remoteBlockSelector,
		urlBlocklist: blocklistOf(options.urlBlocklist, block.urlBlocklist),
		urlTriggers: urlTriggersOf(block.urlTriggers),
		eventTriggers: Array.isArray(block.eventTriggers)
			? block.eventTriggers.filter((name): name is string => typeof name === "string")
			: [],
		linkedFlag: linkedFlagOf(block.linkedFlag),
		triggerMatchType:
			block.triggerMatchType === "any" || block.triggerMatchType === "all"
				? block.triggerMatchType
				: undefined,
		version: block.version === 2 && triggerGroups.length > 0 ? 2 : 1,
		triggerGroups,
		networkPayloadCapture: {
			...(typeof network.recordHeaders === "boolean"
				? { recordHeaders: network.recordHeaders }
				: {}),
			...(typeof network.recordBody === "boolean" ? { recordBody: network.recordBody } : {}),
			...(typeof capturePerformance === "boolean"
				? { capturePerformance }
				: isRecord(capturePerformance) && typeof capturePerformance.network_timing === "boolean"
					? { capturePerformance: { network_timing: capturePerformance.network_timing } }
					: {}),
		},
		canvasRecording: {
			...(typeof block.recordCanvas === "boolean" ? { enabled: block.recordCanvas } : {}),
			...(typeof block.canvasFps === "number" ? { fps: block.canvasFps } : {}),
			...(typeof block.canvasQuality === "string" || typeof block.canvasQuality === "number"
				? { quality: block.canvasQuality }
				: {}),
		},
	};
}

/** posthog-js's `isLocalhost`: network capture leaves a page on these hosts out. */
const LOCAL_DOMAINS = ["localhost", "127.0.0.1"];

/** posthog-js's `capture_performance`, or remote config's: network timing, or not said. */
const networkTimingFromConfig = (
	config: boolean | { readonly network_timing?: boolean | undefined } | undefined,
): boolean | undefined => (isRecord(config) ? config.network_timing : config);

/**
 * What network capture records, or nothing: headers, bodies and network
 * timing, each set by the integrator or by remote config, the integrator's
 * `false` turning each off whatever remote config says.
 */
export function networkPayloadCaptureOf(
	options: SessionReplayOptions,
	config: ReplayConfig | undefined,
): Pick<NetworkRecordOptions, "recordHeaders" | "recordBody" | "recordPerformance"> | undefined {
	const serverSide = config?.networkPayloadCapture;
	const headersEnabled = options.recordHeaders || serverSide?.recordHeaders;
	const bodyEnabled = options.recordBody || serverSide?.recordBody;
	const clientNetworkTiming = networkTimingFromConfig(options.capturePerformance);
	const serverNetworkTiming = networkTimingFromConfig(serverSide?.capturePerformance);
	const networkTimingEnabled = !!(typeof clientNetworkTiming === "boolean"
		? clientNetworkTiming
		: serverNetworkTiming);

	return headersEnabled || bodyEnabled || networkTimingEnabled
		? {
				recordHeaders: !!headersEnabled,
				recordBody: !!bodyEnabled,
				recordPerformance: networkTimingEnabled,
			}
		: undefined;
}

/** Whether network capture may record on this page: not on `localhost` unless the integrator allows it. */
export function networkCaptureAllowedHere(options: SessionReplayOptions): boolean {
	let hostname: string | undefined;
	try {
		hostname = globalThis.location?.hostname;
	} catch {
		hostname = undefined;
	}
	return (
		!hostname || !LOCAL_DOMAINS.includes(hostname) || options.allowLocalhostNetworkCapture === true
	);
}
