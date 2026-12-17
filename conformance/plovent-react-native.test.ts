/**
 * Plovent's React Native client, end to end: `@plovent/react-native` as an
 * app runs it, React Native stood in as its own tests stand it in, sending to
 * Plovent's own router as an app sends to a deployment.
 *
 * - Its events arrive under its own name, with the app, the device and the
 *   app's life.
 * - `/flags` answers it as a client, by its User-Agent, and a flag can target
 *   the app's version.
 * - An error thrown in a release build, its stack Hermes's (cymbal's
 *   `raw_stack.txt`), becomes an issue whose frames resolve through the
 *   composed map uploaded under the bundle's chunk id, as `plovent-cli hermes
 *   upload` uploads it, and the issue names the app's release.
 * - What the app captured offline is sent at its next launch, as it was
 *   captured; and a batch sent again, after an answer that never reached the
 *   app, is a copy the deployment drops by its uuid, kept for as long as a
 *   saved queue may send it again (packages/dedupe).
 *
 * The client runs in its own project (vitest.react-native.config.ts), with
 * its core as its build takes it in, so its requests say
 * `plovent-react-native` as an app's do.
 */

import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { MemorySink, NoopMeter } from "../packages/adapters/src/index.ts";
import { handleApi } from "../packages/api/src/index.ts";
import { resolveRelease, uploadSymbolSets } from "../packages/cli/src/api.ts";
import { hermesSetOf } from "../packages/cli/src/hermes.ts";
import { packVersion, releaseHashId } from "../packages/cli/src/release.ts";
import { keptFor, objectDeduplicator } from "../packages/dedupe/src/index.ts";
import { handleRequest } from "../packages/edge/src/index.ts";
import {
	exceptionProcessor,
	memoryIssueStore,
	r2Symbols,
} from "../packages/error-tracking/src/index.ts";
import { type FlagsPort, MemoryFlagStore } from "../packages/flags/src/index.ts";
import type { IngestDeps } from "../packages/ingest/src/index.ts";
import { MemoryPersonObjects, PersonLayer } from "../packages/person/src/portable.ts";

const ADMIN = "admin-secret-for-tests";
const TOKEN = "phc_plovent_react_native";
const PROJECT = "p1";
const HOST = "https://plovent.example.test";
const APP = { id: "com.example.probe", name: "Probe", version: "1.4.0", build: "42" };

/**
 * The client, by a path this directory's typecheck does not follow: it is
 * typed against React Native's world, and this directory against Workers.
 * Typed here by what the test uses.
 */
interface Plovent {
	ready(): Promise<void>;
	capture(event: string, properties?: Record<string, unknown>): void;
	screen(name: string): void;
	identify(distinctId: string, set?: Record<string, unknown>): Promise<void>;
	captureException(error: unknown): void;
	getFeatureFlag(key: string): unknown;
	onFeatureFlags(callback: () => void): () => void;
	flush(): Promise<void>;
	shutdown(): Promise<void>;
}
type CreatePlovent = (options: Record<string, unknown>, host: Record<string, unknown>) => Plovent;
const CLIENT = "../packages/react-native/src/client.ts";
const createPlovent = async () =>
	((await import(/* @vite-ignore */ CLIENT)) as { createPloventWith: CreatePlovent })
		.createPloventWith;

const FIXTURES = new URL(
	"../packages/error-tracking/src/fixtures/sourcemaps/cymbal/hermes/",
	import.meta.url,
).pathname;
const fixture = (name: string) => readFileSync(`${FIXTURES}${name}`, "utf8");

/** R2, as much of it as the API and the resolver use. */
function bucket(objects: Map<string, Uint8Array>) {
	return {
		async put(key: string, value: ReadableStream | ArrayBuffer | Uint8Array | string) {
			const bytes =
				typeof value === "string"
					? new TextEncoder().encode(value)
					: value instanceof Uint8Array
						? value
						: value instanceof ArrayBuffer
							? new Uint8Array(value)
							: new Uint8Array(await new Response(value).arrayBuffer());
			objects.set(key, bytes);
			return { key, size: bytes.length };
		},
		async get(key: string) {
			const found = objects.get(key);
			if (!found) return null;
			return {
				size: found.length,
				body: new Response(found).body,
				arrayBuffer: async () => found.slice().buffer,
			};
		},
		async head(key: string) {
			const found = objects.get(key);
			return found ? { size: found.length } : null;
		},
		async delete(key: string) {
			objects.delete(key);
		},
	} as unknown as R2Bucket;
}

/**
 * The dedupe objects, as much as the deduplicator asks of them: a claim is new
 * until settled and a copy after, for as long as it was kept. The objects
 * themselves are tested in packages/dedupe; here, what the app's events are
 * claimed by.
 */
function dedupeObjects() {
	const taken = new Set<string>();
	const pending = new Set<string>();
	const claims: { key: string; keepMs: number; verdict: "new" | "copy" }[] = [];
	const object = {
		async claim(asked: readonly { key: string; keepMs: number }[]) {
			return asked.map(({ key, keepMs }) => {
				const verdict = taken.has(key) || pending.has(key) ? "copy" : "new";
				if (verdict === "new") pending.add(key);
				claims.push({ key, keepMs, verdict });
				return verdict;
			});
		},
		async settle(kept: readonly string[], released: readonly string[]) {
			for (const key of kept) {
				pending.delete(key);
				taken.add(key);
			}
			for (const key of released) pending.delete(key);
		},
	};
	const namespace = { getByName: () => object } as unknown as Parameters<
		typeof objectDeduplicator
	>[0];
	return { claims, dedupe: objectDeduplicator(namespace) };
}

const release = (value: unknown, properties: unknown[] = []) => ({
	version: 2,
	return_type: "boolean",
	default_value: false,
	rules: [{ rule_type: "targeted_release", targeting: { properties }, value }],
});

/** A deployment, in memory: the router and ingest, flags, error tracking, dedupe, R2. */
async function deployment() {
	const flags = new MemoryFlagStore();
	const now = Date.now();
	await flags.create(
		"new-checkout",
		{
			filters: release(true, [
				{ type: "person", key: "$app_version", operator: "exact", value: [APP.version] },
			]),
		},
		"admin",
		now,
	);
	await flags.create(
		"older-checkout",
		{
			filters: release(true, [
				{ type: "person", key: "$app_version", operator: "exact", value: ["1.3.0"] },
			]),
		},
		"admin",
		now,
	);
	await flags.create(
		"for-apps",
		{ filters: release(true), evaluation_runtime: "client" },
		"admin",
		now,
	);
	await flags.create(
		"for-servers",
		{ filters: release(true), evaluation_runtime: "server" },
		"admin",
		now,
	);
	const port: FlagsPort = {
		definitions: async (at) => {
			const listed = await flags.list();
			return {
				flags: listed.flags,
				cohorts: listed.cohorts,
				groupTypes: listed.groupTypes,
				tallies: listed.tallies,
				tallyZone: listed.tallyZone,
				surveys: [],
				surveysOptIn: false,
				revision: listed.revision,
				read_at: at,
			};
		},
		person: async () => null,
		timezone: "UTC",
		geoip: {},
	};
	const issues = memoryIssueStore();
	const r2 = bucket(new Map());
	const sink = new MemorySink();
	const objects = new MemoryPersonObjects({ overrides: () => {}, persons: () => {} });
	const { claims, dedupe } = dedupeObjects();
	const deps: IngestDeps = {
		tenants: {
			byToken: async (asked) =>
				asked === TOKEN ? { project_id: PROJECT, enabled: true, quota: null } : null,
		},
		people: new PersonLayer({ objects: objects.get }),
		sink,
		meter: new NoopMeter(),
		clock: { now: () => Date.now() },
		// Where Cloudflare placed the device, as edge-self's deps say for each request: the US,
		// where no one need be asked, so the client's default consent (`"auto"`) counts in full.
		// Remote config reads it from the request (`cf-ipcountry`, below).
		geo: { country: "US", region: null, city: null },
		dedupe,
		exceptions: exceptionProcessor({
			issues: () => issues,
			symbols: { bucket: () => r2Symbols(r2) },
		}),
	};
	const userAgents: string[] = [];
	/** Every request the app and its build make, answered as the Worker answers it. */
	const fetch = async (input: RequestInfo | URL, init: RequestInit = {}) => {
		const request = new Request(String(input), init);
		const path = new URL(request.url).pathname;
		if (path.startsWith("/posthog/")) {
			userAgents.push(request.headers.get("user-agent") ?? "");
			// What Cloudflare adds: the device's country, the same as `geo`'s.
			request.headers.set("cf-ipcountry", "US");
			return handleRequest(request, { deps, flags: () => port });
		}
		const response = await handleApi(
			request,
			{ ADMIN_TOKEN: ADMIN, PROJECT_ID: PROJECT },
			{ issues, symbolSets: r2, now: () => Date.now() },
		);
		return response ?? new Response("not found", { status: 404 });
	};
	return { sink, issues, claims, userAgents, fetch };
}

/** The app's state, which the test moves. */
function appState() {
	const listeners = new Set<(state: string) => void>();
	return {
		currentState: "active",
		addEventListener(_type: "change", listener: (state: string) => void) {
			listeners.add(listener);
			return { remove: () => listeners.delete(listener) };
		},
		set(state: string) {
			this.currentState = state;
			for (const listener of listeners) listener(state);
		},
	};
}

/** A device: an iPhone with Expo's application module, AsyncStorage over `disk`, and the network. */
function device(disk: Map<string, string>, fetch: typeof globalThis.fetch) {
	return {
		platform: { OS: "ios", Version: "26.2" },
		appState: appState(),
		dimensions: () => ({ width: 402, height: 874 }),
		initialUrl: async () => null,
		fetch,
		modules: {
			asyncStorage: {
				getItem: async (key: string) => disk.get(key) ?? null,
				setItem: async (key: string, value: string) => void disk.set(key, value),
			},
			application: {
				applicationName: APP.name,
				applicationId: APP.id,
				nativeApplicationVersion: APP.version,
				nativeBuildVersion: APP.build,
			},
		},
	};
}

const options = (more: Record<string, unknown> = {}) => ({
	projectToken: TOKEN,
	apiHost: `${HOST}/posthog`,
	storage: "async-storage",
	flushAt: 1,
	flushInterval: 50,
	...more,
});

async function until(check: () => boolean, ms = 10_000) {
	const started = Date.now();
	while (!check()) {
		if (Date.now() - started > ms) throw new Error("timed out");
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
}

const stored = (sink: MemorySink, event: string) =>
	sink.events
		.filter((one) => one.event === event)
		.map((one) => ({ ...one, properties: JSON.parse(one.properties) as Record<string, unknown> }));

const scope = globalThis as Record<string, unknown>;
const running: Plovent[] = [];
afterEach(async () => {
	// A client still offline would retry for as long as it may: it is ended, as an app is.
	const ended = (client: Plovent) =>
		Promise.race([
			client.shutdown().catch(() => {}),
			new Promise((resolve) => setTimeout(resolve, 500)),
		]);
	await Promise.all(running.splice(0).map(ended));
	for (const key of ["HermesInternal", "_ploventChunkIds"]) delete scope[key];
});

describe("@plovent/react-native, through Plovent", () => {
	it("sends its events under its own name, with the app, the device and the app's life", async () => {
		const deployed = await deployment();
		const client = (await createPlovent())(
			options({ flags: false }),
			device(new Map(), deployed.fetch),
		);
		running.push(client);
		client.screen("Checkout");
		await client.identify("user-1", { plan: "pro" });
		client.capture("Purchased", { amount: 3 });
		await until(() => stored(deployed.sink, "Purchased").length === 1);

		expect(deployed.userAgents.every((agent) => /^plovent-react-native\/\d/u.test(agent))).toBe(
			true,
		);
		const [purchased] = stored(deployed.sink, "Purchased");
		expect(purchased).toMatchObject({
			distinct_id: "user-1",
			lib: "plovent-react-native",
			os: "iOS",
		});
		expect(purchased?.properties).toMatchObject({
			amount: 3,
			$app_name: APP.name,
			$app_namespace: APP.id,
			$app_version: APP.version,
			$app_build: APP.build,
			$os_name: "iOS",
			$os_version: "26.2",
			$screen_width: 402,
			$screen_height: 874,
			$screen_name: "Checkout",
		});
		expect(stored(deployed.sink, "$screen")[0]?.properties).toMatchObject({
			$screen_name: "Checkout",
		});
		expect(stored(deployed.sink, "$identify")[0]?.distinct_id).toBe("user-1");
		await until(() => stored(deployed.sink, "Application Opened").length === 1);
		expect(stored(deployed.sink, "Application Installed")[0]?.properties).toMatchObject({
			$app_version: APP.version,
			$app_build: APP.build,
		});
		expect(stored(deployed.sink, "Application Opened")[0]?.properties).toMatchObject({
			from_background: false,
		});
	});

	it("is given a client's flags, and a flag can target the app's version", async () => {
		const deployed = await deployment();
		const client = (await createPlovent())(options(), device(new Map(), deployed.fetch));
		running.push(client);
		let loaded = false;
		client.onFeatureFlags(() => {
			loaded = true;
		});
		await until(() => loaded);

		expect(client.getFeatureFlag("new-checkout")).toBe(true);
		expect(client.getFeatureFlag("older-checkout")).toBe(false);
		// `/flags` read its User-Agent as a client's: a flag for apps, none for servers.
		expect(client.getFeatureFlag("for-apps")).toBe(true);
		expect(client.getFeatureFlag("for-servers")).toBeUndefined();
	});

	it("makes an issue of a Hermes error, its frames resolved through the map uploaded under the bundle's chunk id", async () => {
		const deployed = await deployment();
		const build = { host: HOST, token: ADMIN, fetch: deployed.fetch as typeof fetch };
		const version = packVersion(APP.version, APP.build) as string;
		const releaseId = await resolveRelease(build, {
			name: APP.id,
			version,
			hashId: releaseHashId(APP.id, version),
		});
		// The composed map of a release build, its chunk id as `plovent-cli hermes clone` leaves it.
		const chunkId = "6a1d9c52-3f0e-4c8b-9d47-a2b5e1f0c3d8";
		const map = JSON.stringify({
			...JSON.parse(fixture("composed_example.map")),
			chunk_id: chunkId,
		});
		const set = hermesSetOf("index.android.bundle.map", map);
		expect(set).toHaveProperty("chunkId", chunkId);
		await expect(uploadSymbolSets(build, [set as never])).resolves.toEqual({
			uploaded: 1,
			present: 0,
		});

		// The app on Hermes, its bundle's chunk id recorded as the Metro config records it.
		scope.HermesInternal = {};
		scope._ploventChunkIds = {
			"Error\n    at global (address at ./build/android/index.android.bundle.hbc:1:425)": chunkId,
		};
		const client = (await createPlovent())(
			options({ flags: false }),
			device(new Map(), deployed.fetch),
		);
		running.push(client);
		const raw = fixture("raw_stack.txt").trim().split("\n");
		const thrown = new Error("kaboom from Hermes");
		thrown.stack = ["Error: kaboom from Hermes", ...raw.slice(1)].join("\n");
		client.captureException(thrown);
		await until(() => stored(deployed.sink, "$exception").length === 1);

		const [issue, ...others] = await deployed.issues.listIssues();
		expect(others).toEqual([]);
		expect(issue).toMatchObject({ name: "Error", description: "kaboom from Hermes" });
		const [event] = stored(deployed.sink, "$exception");
		const properties = event?.properties as {
			$exception_issue_id?: string;
			$exception_release?: unknown;
			$exception_list: Array<{
				stacktrace: {
					frames: Array<{
						platform?: string;
						resolved: boolean;
						resolved_name?: string;
						source?: string;
						junk_drawer?: { raw_frame?: { chunkId?: string } };
					}>;
				};
			}>;
		};
		expect(properties.$exception_issue_id).toBe(issue?.id);
		// Found by the app's namespace, version and build, as the maps were uploaded unbound.
		expect(properties.$exception_release).toMatchObject({
			id: releaseId,
			project: APP.id,
			version,
		});
		const frames = properties.$exception_list[0]?.stacktrace.frames ?? [];
		const ours = frames.filter((frame) => frame.junk_drawer?.raw_frame?.chunkId === chunkId);
		expect(ours).toHaveLength(7);
		expect(ours.every((frame) => frame.resolved)).toBe(true);
		// Metro's own names for them (cymbal's final_stack.txt), outermost first, as stored; the outermost unnamed.
		expect(ours.map((frame) => frame.resolved_name ?? null)).toEqual([
			null,
			"metroRequire",
			"guardedLoadModule",
			"loadModuleImplementation",
			"a",
			"b",
			"c",
		]);
		expect(ours.find((frame) => frame.resolved_name === "c")?.source).toMatch(/mini-entry\.js$/u);
	});

	it("sends what it captured offline at its next launch, and the deployment drops a batch sent again", async () => {
		const deployed = await deployment();
		const make = await createPlovent();

		// Offline: nothing reaches the deployment. The app goes to the background and is ended.
		const offline: typeof fetch = async (input, init) => {
			if (String(input).includes("/i/v1/")) throw new TypeError("Network request failed");
			return deployed.fetch(input, init);
		};
		const disk = new Map<string, string>();
		const first = device(disk, offline);
		const launch1 = make(options({ flags: false, captureAppLifecycleEvents: false }), first);
		running.push(launch1);
		const capturedAt = Date.now();
		launch1.capture("Offline purchase", { amount: 7 });
		await new Promise((resolve) => setTimeout(resolve, 200));
		first.appState.set("background");
		const queue = `.plovent-${TOKEN}-queue.json`;
		await until(() => disk.get(queue)?.includes("Offline purchase") === true);
		expect(stored(deployed.sink, "Offline purchase")).toEqual([]);

		// The next launch, online, from what the first left on the device.
		const launch2 = make(
			options({ flags: false, captureAppLifecycleEvents: false }),
			device(new Map(disk), deployed.fetch),
		);
		running.push(launch2);
		await until(() => stored(deployed.sink, "Offline purchase").length === 1);
		const [sent] = stored(deployed.sink, "Offline purchase");
		expect(sent?.properties).toMatchObject({ amount: 7 });
		// As it was captured, not as it was sent.
		expect(Math.abs((sent?.timestamp ?? 0) - capturedAt)).toBeLessThan(5_000);

		// Online, but the deployment's answer never reaches the app: the batch is
		// stored, kept on the device, and sent again at the next launch.
		let ended = false;
		const lost: typeof fetch = async (input, init) => {
			const capture = String(input).includes("/i/v1/");
			if (ended && capture) throw new TypeError("Network request failed");
			const response = await deployed.fetch(input, init);
			if (capture) throw new TypeError("Network request failed");
			return response;
		};
		const disk3 = new Map<string, string>();
		const third = device(disk3, lost);
		const launch3 = make(options({ flags: false, captureAppLifecycleEvents: false }), third);
		running.push(launch3);
		launch3.capture("Unanswered purchase", { amount: 9 });
		await until(() => stored(deployed.sink, "Unanswered purchase").length === 1);
		third.appState.set("background");
		await until(() => disk3.get(queue)?.includes("Unanswered purchase") === true);
		ended = true;
		const uuid = stored(deployed.sink, "Unanswered purchase")[0]?.event_id ?? "";
		const copies = () =>
			deployed.claims.filter((claim) => claim.key === uuid && claim.verdict === "copy").length;
		const before = copies();

		const launch4 = make(
			options({ flags: false, captureAppLifecycleEvents: false }),
			device(new Map(disk3), deployed.fetch),
		);
		running.push(launch4);
		await until(() => copies() > before);
		expect(stored(deployed.sink, "Unanswered purchase")).toHaveLength(1);
		// Kept for as long as a saved queue may send it again.
		const claimed = deployed.claims.filter((claim) => claim.key === uuid);
		expect(claimed.length).toBeGreaterThan(1);
		expect(claimed.every((claim) => claim.keepMs === keptFor("plovent-react-native"))).toBe(true);
		expect(keptFor("plovent-react-native")).toBeGreaterThan(keptFor("plovent-browser"));
	});
});
