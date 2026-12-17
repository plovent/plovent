/*
 * Stand-ins for what a device gives the client: Expo's file system, an app
 * state that the test moves, the deployment's capture and config routes
 * over a fetch, and a host made of them.
 */

import type { Host } from "../client.ts";
import type { AppStateLike } from "../lifecycle.ts";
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

/** The deployment's `/i/v1/b` and `/array/<token>/config`, answered from memory. */
export function fakeDeployment() {
	const events: CapturedEvent[] = [];
	const state = { online: true, attempts: 0 };
	const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = new URL(
			typeof input === "string" ? input : input instanceof URL ? input : input.url,
		);
		if (!state.online) throw new TypeError("Network request failed");
		if (url.pathname.startsWith("/array/")) {
			return Response.json({ supportedCompression: [] });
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
	return { fetch, events, state };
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
