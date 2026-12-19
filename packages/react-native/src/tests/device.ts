/*
 * Stand-ins for what a device gives the client: Expo's file system, an app
 * state that the test moves, the deployment's capture and config routes
 * over a fetch, and a host made of them.
 */

import * as replayPackage from "../../../react-native-replay/src/index.ts";
import type { Host } from "../client.ts";
import type { AppStateLike } from "../lifecycle.ts";
import { type RecorderFactory, recorderOf } from "../recorder.ts";
import type { ExpoFileSystemLike } from "../storage.ts";

/** `expo-file-system`'s `File` and `Paths`, over a map of file names to contents. */
export function fakeFileSystem(files = new Map<string, string>()): ExpoFileSystemLike & {
	files: Map<string, string>;
} {
	class File {
		readonly name: string;
		constructor(...uris: unknown[]) {
			this.name = String(uris.at(-1));
		}
		get exists() {
			return files.has(this.name);
		}
		async text() {
			const contents = files.get(this.name);
			if (contents === undefined) throw new Error(`${this.name} does not exist`);
			return contents;
		}
		async write(contents: string) {
			if (!files.has(this.name)) throw new Error(`${this.name} does not exist`);
			files.set(this.name, contents);
		}
		create(options?: { overwrite?: boolean }) {
			if (files.has(this.name) && !options?.overwrite) throw new Error(`${this.name} exists`);
			files.set(this.name, "");
		}
		delete() {
			files.delete(this.name);
		}
		async move(destination: unknown) {
			const to = (destination as File).name;
			if (files.has(to)) throw new Error(`${to} exists`);
			files.set(to, files.get(this.name) ?? "");
			files.delete(this.name);
		}
	}
	return { File, Paths: { document: "document" }, files };
}

/** React Native's `AppState`, moved by `set`. */
export function fakeAppState(initial = "active"): AppStateLike & { set(state: string): void } {
	const listeners = new Set<(state: string) => void>();
	const appState = {
		currentState: initial as string | null,
		addEventListener(_type: "change", listener: (state: string) => void) {
			listeners.add(listener);
			return { remove: () => void listeners.delete(listener) };
		},
		set(state: string) {
			appState.currentState = state;
			for (const listener of listeners) listener(state);
		},
	};
	return appState;
}

/** An event as Capture V1 carries it: its session and window beside its properties. */
export interface CapturedEvent {
	event: string;
	uuid: string;
	distinct_id: string;
	timestamp: string;
	session_id?: string;
	window_id?: string;
	properties: Record<string, unknown>;
	/** The batch's `PostHog-Sdk-Info`, which the deployment reads as `$lib` and `$lib_version`. */
	sdk: string | null;
}

/** A flag as the stand-in serves it: its value, and its payload. */
export interface ServedFlag {
	value: unknown;
	payload?: unknown;
}

/** The deployment's `/i/v1/b`, `/flags` and `/array/<token>/config`, answered from memory. */
export function fakeDeployment() {
	const events: CapturedEvent[] = [];
	/** The `$snapshot` events `/s/` took, as sent. */
	const snapshots: CapturedEvent[] = [];
	const flagRequests: Array<{ userAgent: string | null; body: Record<string, unknown> }> = [];
	const state = {
		online: true,
		attempts: 0,
		flags: {} as Record<string, ServedFlag>,
		/** What `/array/<token>/config` says besides its compression: a deployment says whether to ask. */
		config: { consent: { required: false, country: "US" } } as Record<string, unknown>,
		/** How many times `/array/<token>/config` was asked. */
		configRequests: 0,
		userAgents: new Set<string | null>(),
	};
	const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = new URL(
			typeof input === "string" ? input : input instanceof URL ? input : input.url,
		);
		if (!state.online) throw new TypeError("Network request failed");
		state.userAgents.add(new Headers(init?.headers).get("User-Agent"));
		if (url.pathname === "/flags/") {
			const body = JSON.parse(await new Response(init?.body).text()) as Record<string, unknown>;
			flagRequests.push({ userAgent: new Headers(init?.headers).get("User-Agent"), body });
			return Response.json({
				errorsWhileComputingFlags: false,
				flags: Object.fromEntries(
					Object.entries(state.flags).map(([key, { value, payload }], at) => [
						key,
						{
							key,
							value,
							metadata: {
								id: at + 1,
								version: 1,
								config_version: 1,
								...(payload === undefined ? {} : { payload }),
							},
						},
					]),
				),
			});
		}
		if (url.pathname.startsWith("/array/")) {
			state.configRequests++;
			return Response.json({ supportedCompression: [], ...state.config });
		}
		if (url.pathname === "/s/") {
			const raw = new Uint8Array(await new Response(init?.body).arrayBuffer());
			const gzipped = raw[0] === 0x1f && raw[1] === 0x8b;
			const text = gzipped
				? await new Response(
						new Blob([raw]).stream().pipeThrough(new DecompressionStream("gzip")),
					).text()
				: new TextDecoder().decode(raw);
			snapshots.push(...(JSON.parse(text) as CapturedEvent[]));
			return Response.json({ status: 1 });
		}
		if (url.pathname === "/i/v1/b") {
			state.attempts++;
			const body = JSON.parse(init?.body as string) as { batch: CapturedEvent[] };
			const sdk = new Headers(init?.headers).get("PostHog-Sdk-Info");
			events.push(...body.batch.map((event) => ({ ...event, sdk })));
			return Response.json({
				results: Object.fromEntries(body.batch.map((event) => [event.uuid, { result: "ok" }])),
			});
		}
		return new Response("not found", { status: 404 });
	}) as typeof globalThis.fetch;
	return { fetch, events, snapshots, flagRequests, state };
}

export function fakeHost(overrides: Partial<Host> = {}): Host & {
	appState: ReturnType<typeof fakeAppState>;
} {
	return {
		platform: { OS: "ios", Version: "19.2" },
		dimensions: () => ({ width: 402, height: 874 }),
		initialUrl: async () => null,
		modules: {},
		...overrides,
		appState: (overrides.appState as ReturnType<typeof fakeAppState>) ?? fakeAppState(),
	};
}

/** React Native's `ErrorUtils`, with the handler it starts with: React Native's own, which ends the app on a fatal error. */
export function fakeErrorUtils() {
	const ended: unknown[] = [];
	let handler: ((error: unknown, isFatal?: boolean) => void) | undefined = (error) =>
		void ended.push(error);
	return {
		ended,
		getGlobalHandler: () => handler,
		setGlobalHandler: (next: (error: unknown, isFatal?: boolean) => void) => {
			handler = next;
		},
		/** What React Native does with an error nothing caught. */
		throw: (error: unknown, isFatal: boolean) => handler?.(error, isFatal),
	};
}

/** `HermesInternal`'s promise rejection tracker. */
export function fakeHermes() {
	let onUnhandled: ((id: number, error: unknown) => void) | undefined;
	return {
		hasPromise: () => true,
		enablePromiseRejectionTracker: (options: {
			onUnhandled: (id: number, error: unknown) => void;
		}) => {
			onUnhandled = options.onUnhandled;
		},
		/** A promise rejected with no handler. */
		reject: (error: unknown) => onUnhandled?.(1, error),
		get tracking() {
			return onUnhandled !== undefined;
		},
	};
}

/** One record as `@plovent/react-native-replay` sends it. */
export type FakeRecord = { type: number; timestamp: number; data?: unknown };

/** `@plovent/react-native-replay`'s module, which says what the client asked of it and sends what a test gives it. */
export function fakeReplayModule() {
	const calls: Array<[string, ...unknown[]]> = [];
	let listener: ((payload: { records?: unknown }) => void) | undefined;
	return {
		protocol: 1,
		calls,
		started: false,
		start(options: unknown) {
			calls.push(["start", options]);
			this.started = true;
		},
		stop() {
			calls.push(["stop"]);
			this.started = false;
		},
		newSession() {
			calls.push(["newSession"]);
		},
		setScreenName(name: string | null) {
			calls.push(["setScreenName", name]);
		},
		addListener(_event: "onRecords", next: (payload: { records?: unknown }) => void) {
			listener = next;
			return { remove: () => void (listener = undefined) };
		},
		/** What the module sends, as Expo hands it to JavaScript. */
		emit(records: FakeRecord[]) {
			listener?.({ records });
		},
	};
}

/** A frame as posthog-ios sends it: a meta record where it opens, then the screenshot. */
export function fakeFrame(
	timestamp: number,
	options: { meta?: boolean; href?: string; image?: string } = {},
) {
	const records: FakeRecord[] = [];
	if (options.meta) {
		records.push({
			type: 4,
			timestamp,
			data: { width: 402, height: 874, ...(options.href ? { href: options.href } : {}) },
		});
	}
	records.push({
		type: 2,
		timestamp,
		data: {
			initialOffset: { top: 0, left: 0 },
			wireframes: [
				{
					id: 1,
					x: 0,
					y: 0,
					width: 402,
					height: 874,
					type: "screenshot",
					base64: `data:image/webp;base64,${options.image ?? "UklGRg=="}`,
				},
			],
		},
	});
	return records;
}

/** `@plovent/react-native-replay`'s recorder, from its source, over a stand-in native module: as an app's host has it. */
export function fakeRecorder(native: ReturnType<typeof fakeReplayModule>): RecorderFactory {
	const recorder = recorderOf(replayPackage, { expo: { modules: { PloventReplay: native } } });
	if (!recorder) throw new Error("the recorder refused the stand-in module");
	return recorder;
}
