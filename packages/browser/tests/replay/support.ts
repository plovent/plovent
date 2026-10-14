/**
 * A stand-in extension client and rrweb for the replay's tests: the client
 * keeps what the recorder sends and lets a test move its session; rrweb emits
 * a meta event and a full snapshot when it starts, as rrweb does, and hands
 * the test its `emit`.
 */

import { gunzipSync, strFromU8 } from "fflate";
import type {
	ApiResponse,
	CapturedEventInfo,
	Client,
	KeyValueStore,
	RemoteConfigResult,
	SendRequestInit,
	SessionContext,
} from "../../src/common/index.ts";
import type { FeatureFlagResult } from "../../src/flags/types.ts";
import type { ReplayConfig } from "../../src/replay/config.ts";
import type { eventWithTime, recordOptions, rrwebRecord } from "../../src/replay/rrweb-types.ts";

export const CONFIG: ReplayConfig = {
	endpoint: "/s/",
	consoleLogs: false,
	sampleRate: null,
	minimumDurationMs: null,
	maskAllInputs: true,
	maskTextSelector: undefined,
	blockSelector: undefined,
	urlBlocklist: [],
	urlTriggers: [],
	eventTriggers: [],
	linkedFlag: null,
	triggerMatchType: undefined,
	version: 1,
	triggerGroups: [],
	networkPayloadCapture: {},
	canvasRecording: {},
};

export interface Sent {
	path: string;
	init: SendRequestInit;
	/** The `$snapshot` events the request carried. */
	events: Array<{
		uuid: string;
		event: string;
		distinct_id: string;
		properties: Record<string, any> & { $snapshot_data: any[] };
	}>;
}

const silentLogger = (): Client["logger"] => {
	const logger: Client["logger"] = {
		debug: () => {},
		info: () => {},
		warn: () => {},
		error: () => {},
		critical: () => {},
		createLogger: () => logger,
	};
	return logger;
};

/**
 * The flags extension, as a linked flag reads it: `setFlags` hands every
 * subscriber the flags, each `true`/`false` or a variant's key, as `/flags` would.
 */
export function fakeFlags() {
	const subscribers = new Set<(results: FeatureFlagResult[], errorsLoading: boolean) => void>();
	let current: FeatureFlagResult[] | undefined;
	const extension = {
		name: "featureFlags",
		onFeatureFlags: vi.fn((callback: (results: FeatureFlagResult[], errors: boolean) => void) => {
			subscribers.add(callback);
			if (current) callback(current, false);
			return { dispose: () => void subscribers.delete(callback) };
		}),
	};
	return {
		extension,
		subscribers,
		setFlags(values: Record<string, string | boolean>) {
			current = Object.entries(values).map(
				([key, value]) =>
					({
						key,
						value,
						enabled: value !== false,
						variant: typeof value === "string" ? value : undefined,
					}) as FeatureFlagResult,
			);
			for (const subscriber of [...subscribers]) subscriber(current, false);
		},
	};
}

export function fakeClient(
	options: {
		respond?: (path: string, init: SendRequestInit) => ApiResponse;
		touch?: boolean;
		/** The extensions `getExtension` finds, by name. */
		extensions?: Record<string, unknown>;
	} = {},
) {
	let session: SessionContext = {
		sessionId: "session-1",
		windowId: "window-1",
		sessionStartTimestamp: Date.now(),
	};
	let canCapture = true;
	let distinctId = "distinct-1";
	const sent: Sent[] = [];
	const handlers = new Set<(event: CapturedEventInfo) => void>();
	const configHandlers = new Set<(result: RemoteConfigResult) => void>();
	let latestConfig: RemoteConfigResult | undefined;
	const values: Record<string, unknown> = {};
	const kv: KeyValueStore = {
		initialize() {},
		get: ((keyOrKeys: string | readonly string[]) =>
			typeof keyOrKeys === "string"
				? values[keyOrKeys]
				: Object.fromEntries(keyOrKeys.map((key) => [key, values[key]]))) as KeyValueStore["get"],
		set: ((keyOrValues: string | Record<string, unknown>, value?: unknown) => {
			const entries = typeof keyOrValues === "string" ? { [keyOrValues]: value } : keyOrValues;
			for (const [key, entry] of Object.entries(entries)) {
				if (entry === undefined) delete values[key];
				else values[key] = entry;
			}
		}) as KeyValueStore["set"],
		remove: (keyOrKeys) => {
			for (const key of typeof keyOrKeys === "string" ? [keyOrKeys] : keyOrKeys) {
				delete values[key];
			}
		},
	};
	const touchSession = vi.fn((_timestamp?: number): SessionContext => session);
	const sendRequest = vi.fn(async (path: string, init: SendRequestInit = {}) => {
		// a body gzipped as the page went, read back as the server reads it
		const events = (
			init.gzippedBody ? JSON.parse(strFromU8(gunzipSync(init.gzippedBody))) : init.body
		) as Sent["events"];
		sent.push({ path, init, events });
		return options.respond?.(path, init) ?? { statusCode: 200, json: { status: "Ok" } };
	});
	const client = {
		get distinctId() {
			return distinctId;
		},
		anonymousId: "distinct-1",
		deviceId: "device-1",
		library: { name: "plovent-browser", version: "9.9.9" },
		initialPersonProperties: {},
		groups: {},
		get session() {
			return session;
		},
		...(options.touch === false ? {} : { touchSession }),
		get canCapture() {
			return canCapture;
		},
		capture: vi.fn(),
		registerDynamicEventProperties: vi.fn(() => ({ dispose() {} })),
		getExtension: (name: string) => options.extensions?.[name],
		onEvent: (handler: (event: CapturedEventInfo) => void) => {
			handlers.add(handler);
			return { dispose: () => void handlers.delete(handler) };
		},
		onRemoteConfig: (handler: (result: RemoteConfigResult) => void) => {
			configHandlers.add(handler);
			if (latestConfig) handler(latestConfig);
			return { dispose: () => void configHandlers.delete(handler) };
		},
		projectToken: "phc_token",
		sendRequest,
		kv,
		logger: silentLogger(),
	} as unknown as Client;
	return {
		client,
		sent,
		values,
		touchSession,
		sendRequest,
		setSession(next: Partial<SessionContext>) {
			session = { ...session, ...next };
		},
		setCanCapture(value: boolean) {
			canCapture = value;
		},
		setDistinctId(value: string) {
			distinctId = value;
		},
		/** Remote config arriving, as the client hands it to extensions. */
		remoteConfig(config: Record<string, unknown> | undefined) {
			latestConfig = config
				? { ok: true, config: { supportedCompression: ["gzip-js"], ...config } }
				: { ok: false };
			for (const handler of [...configHandlers]) handler(latestConfig);
		},
		capturedEvent(event: string, properties: Record<string, unknown> = {}) {
			for (const handler of [...handlers]) handler({ event, properties });
		},
		/** Every rrweb event sent, in order, with the session it was sent under. */
		snapshots() {
			return sent.flatMap((request) =>
				(request.events ?? []).flatMap((event) =>
					event.properties.$snapshot_data.map((snapshot: eventWithTime) => ({
						sessionId: event.properties.$session_id as string,
						snapshot,
					})),
				),
			);
		},
	};
}

export const meta = (timestamp = Date.now()): eventWithTime => ({
	type: 4,
	data: { href: "https://example.com/", width: 1024, height: 768 },
	timestamp,
});

export const fullSnapshot = (data: Record<string, unknown> = {}, timestamp = Date.now()) =>
	({ type: 2, data, timestamp }) as unknown as eventWithTime;

export const mutation = (timestamp = Date.now()): eventWithTime => ({
	type: 3,
	data: { source: 0, adds: [], attributes: [], removes: [], texts: [] },
	timestamp,
});

/** A mouse interaction: a user's input, which counts as activity. */
export const click = (timestamp = Date.now()): eventWithTime => ({
	type: 3,
	data: { source: 2, type: 2, id: 1, x: 1, y: 1 },
	timestamp,
});

/**
 * rrweb, as a test drives it. `quiet`, it emits nothing of its own, as
 * posthog-js's tests stub rrweb: no snapshot when it starts, and custom events
 * and full snapshots asked of it are only counted.
 */
export function fakeRrweb({ quiet = false }: { quiet?: boolean } = {}) {
	let emit: ((event: eventWithTime) => void) | undefined;
	let options: recordOptions | undefined;
	const stop = vi.fn(() => {
		emit = undefined;
	});
	const record = Object.assign(
		vi.fn((given: recordOptions) => {
			options = given;
			emit = given.emit;
			if (!quiet) {
				emit?.(meta());
				emit?.(fullSnapshot({ node: "initial" }));
			}
			return stop;
		}),
		{
			addCustomEvent: vi.fn((tag: string, payload: unknown) => {
				if (quiet) return;
				if (!emit) throw new Error("please add custom event after start recording");
				emit({ type: 5, data: { tag, payload }, timestamp: Date.now() });
			}),
			takeFullSnapshot: vi.fn(() => {
				if (quiet) return;
				if (!emit) throw new Error("please take full snapshot after start recording");
				emit(meta());
				emit(fullSnapshot({ node: "snapshot" }));
			}),
			mirror: { getId: () => 1, getNode: () => null },
		},
	) as unknown as rrwebRecord & { mock: unknown };
	return {
		record,
		stop,
		get options() {
			return options;
		},
		emit(event: eventWithTime) {
			emit?.(event);
		},
	};
}
