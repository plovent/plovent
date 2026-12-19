/**
 * Error tracking as PostHog's SDKs send it, replayed through Plovent (API.md
 * §5.22):
 *
 * - posthog-js capturing exceptions in headless Chrome
 *   (`adapters/chrome/posthog-exceptions.js`), from a page whose own
 *   minified script throws from a click, rejects a promise no one handles
 *   and calls `posthog.captureException`; then the same page on a project
 *   with a suppression rule, which posthog-js applies before it sends;
 * - posthog-node in a process of its own (`adapters/node/posthog-exceptions.js`),
 *   capturing an error it caught, twice, then failing with an error thrown
 *   from a timer, and in another, a promise rejected that no one handles,
 *   each sent by its exception autocapture before the process exits.
 *
 * Each capture request goes through Plovent's router as sent, at the time it
 * was sent, with error tracking bound as a deployment binds it: the issues
 * object, R2 for symbol sets, and scripts' maps fetched from their URLs,
 * here served from what the recording kept of the page's script and map.
 * What was stored is held to what the SDK sent and to what PostHog's cymbal
 * makes of it (`rust/cymbal/src` at PostHog `6e7cc9f`: `core/types/langs/js.rs`
 * and `node.rs`, `core/types/frames/mod.rs`,
 * `modes/processing/fingerprinting/mod.rs`): every `$exception` kept; a browser's
 * frames resolved through the map the script names to the file, line,
 * column and function the author wrote, a server's kept as it wrote them;
 * its fingerprint cymbal's `v2`; the same error twice in one issue, and
 * different errors apart. And remote config is what posthog-js acted on:
 * its switch turned exception autocapture on, posthog-js asking Plovent for
 * its script, and a rule made through Plovent's API, served as remote config
 * serves it, kept what it matches from being sent at all.
 */

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { MemorySink, NoopMeter } from "../packages/adapters/src/index.ts";
import { handleApi } from "../packages/api/src/index.ts";
import { handleRequest } from "../packages/edge/src/index.ts";
import {
	exceptionProcessor,
	memoryIssueStore,
	r2Symbols,
} from "../packages/error-tracking/src/index.ts";
import { definitionsOf, type FlagsPort, MemoryFlagStore } from "../packages/flags/src/index.ts";
import type { IngestDeps } from "../packages/ingest/src/index.ts";
import { MemoryPersonObjects, PersonLayer } from "../packages/person/src/portable.ts";

const DIR = join(import.meta.dirname, "exceptions");
const PROJECT = "p1";
const ADMIN = "admin-secret-for-tests";

interface RecordedRequest {
	at: number;
	method: string;
	path: string;
	query: string;
	headers: Record<string, string>;
	body: string;
}

/** The page posthog-js ran on: its source, and the script and map its build left. */
interface App {
	source_file: string;
	source: string;
	script_path: string;
	script: string;
	map: string;
}

interface BrowserRecording {
	sdk: { name: string; version: string };
	token: string;
	did: {
		errors: Array<{ type: string; value: string; function: string; how: string; times: number }>;
	};
	app: App;
	served: { config: Record<string, unknown> };
	requested: string[];
	requests: RecordedRequest[];
	/** The same page on a project with a suppression rule posthog-js applies itself. */
	suppressing: {
		token: string;
		did: { clicked: string[]; sent: string[]; dropped: string[] };
		served: { config: { errorTracking: { suppressionRules: unknown[] } } };
		requested: string[];
		requests: RecordedRequest[];
	};
}

interface ServerRecording {
	sdk: { name: string; version: string };
	token: string;
	did: {
		runs: string[];
		errors: Array<{
			type: string;
			values: string[];
			function: string;
			how: string;
			mechanism: string;
			handled: boolean;
		}>;
	};
	requests: Array<RecordedRequest & { run: string }>;
}

/** A frame as the SDK sends it (`@posthog/core`'s `createFrame`, and posthog-node's modifiers). */
interface SentFrame {
	platform: string;
	filename: string;
	function: string;
	in_app: boolean;
	lineno: number;
	colno: number;
	module?: string;
	context_line?: string;
	pre_context?: string[];
	post_context?: string[];
}

interface SentException {
	type: string;
	value: string;
	mechanism: { type: string; handled: boolean; synthetic: boolean; exception_id: number };
	stacktrace: { type: "raw"; frames: SentFrame[] };
}

interface SentEvent {
	uuid: string;
	event: string;
	properties: Record<string, unknown> & { $exception_list?: SentException[] };
}

/** A frame as cymbal keeps it. */
interface StoredFrame {
	raw_id: string;
	mangled_name: string;
	line?: number;
	column?: number;
	source?: string;
	module?: string;
	in_app: boolean;
	resolved_name?: string;
	lang: string;
	resolved: boolean;
	resolve_failure?: string;
	synthetic: boolean;
	suspicious: boolean;
	junk_drawer?: { raw_frame?: Record<string, unknown> };
}

interface StoredException {
	id: string;
	type: string;
	value: string;
	mechanism: Record<string, unknown>;
	stacktrace: { type: string; frames: StoredFrame[] };
}

type StoredProperties = Record<string, unknown> & { $exception_list: StoredException[] };

/** An SDK the adapters install, at its version there: its exceptions are recorded again when it moves. */
const versionOf = (sdk: string) =>
	(
		JSON.parse(readFileSync(join(import.meta.dirname, "adapters", "package.json"), "utf8")) as {
			dependencies: Record<string, string>;
		}
	).dependencies[sdk] as string;

const load = <T>(sdk: string): T =>
	JSON.parse(readFileSync(join(DIR, `${sdk}@${versionOf(sdk)}.json`), "utf8")) as T;

/** A request's body as the SDK sent it: gzip, which capture finds by its bytes, or JSON. */
function bodyText(body: Buffer): string {
	return (body[0] === 0x1f && body[1] === 0x8b ? gunzipSync(body) : body).toString("utf8");
}

/** Each request's bytes, and the events it carried. */
function sentOf(requests: readonly RecordedRequest[]) {
	return requests.map((request) => {
		const body = Buffer.from(request.body, "base64");
		const parsed = JSON.parse(bodyText(body)) as { batch?: SentEvent[] } | SentEvent[];
		const events = Array.isArray(parsed) ? parsed : (parsed.batch ?? []);
		return { request, body, events };
	});
}

const exceptionsOf = (sent: ReturnType<typeof sentOf>) =>
	sent.flatMap(({ events }) => events.filter((event) => event.event === "$exception"));

/** R2, as much of it as the resolver uses. */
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
 * The page's server, as Plovent's fetch of a script's map reaches it: the
 * script and its map, else 404. Every request it is asked is kept.
 */
function site(app?: App) {
	const fetched: string[] = [];
	const fetch = async (request: Request) => {
		fetched.push(`${request.method} ${request.url}`);
		const path = new URL(request.url).pathname;
		const body = !app
			? null
			: path === app.script_path
				? app.script
				: path === `${app.script_path}.map`
					? app.map
					: null;
		if (body === null) return new Response("Not found", { status: 404 });
		return new Response(request.method === "HEAD" ? null : body, {
			status: 200,
			headers: { "content-type": path.endsWith(".map") ? "application/json" : "text/javascript" },
		});
	};
	return { fetch, fetched };
}

/**
 * A deployment that tracks errors, in memory: the router, ingest, the issues
 * object, R2, and a project with the default settings, exception autocapture
 * on among them.
 */
function deployment(token: string, options: { project?: string; app?: App } = {}) {
	const project = options.project ?? PROJECT;
	let now = 0;
	const issues = memoryIssueStore();
	const sink = new MemorySink();
	const web = site(options.app);
	const processor = exceptionProcessor({
		issues: () => issues,
		// As a deployment binds it: uploads read from R2, else the map fetched from the script's URL.
		symbols: { bucket: () => r2Symbols(bucket(new Map())), fetch: { fetch: web.fetch } },
		now: () => now,
	});
	const objects = new MemoryPersonObjects({ overrides: () => {}, persons: () => {} });
	const deps: IngestDeps = {
		tenants: {
			byToken: async (asked) =>
				asked === token ? { project_id: project, enabled: true, quota: null } : null,
		},
		people: new PersonLayer({ objects: objects.get }),
		sink,
		meter: new NoopMeter(),
		clock: { now: () => now },
		exceptions: processor,
	};
	const flags = new MemoryFlagStore();
	const port: FlagsPort = {
		definitions: (at) => definitionsOf(flags, project, at),
		person: async () => null,
		timezone: "UTC",
		geoip: {},
	};
	const edge = {
		deps,
		flags: () => port,
		exceptionRules: (asked: string) => processor.clientRules(asked),
	};
	const send = (at: number, request: Request) => {
		now = at;
		return handleRequest(request, edge);
	};
	/** The API, as the project's admin calls it, over the same issues object. */
	const api = async (method: string, path: string, body?: unknown) => {
		const response = await handleApi(
			new Request(`https://ingest.example.test${path}`, {
				method,
				headers: { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" },
				...(body === undefined ? {} : { body: JSON.stringify(body) }),
			}),
			{ ADMIN_TOKEN: ADMIN, PROJECT_ID: project },
			{ issues, now: () => now },
		);
		if (!response) throw new Error(`nothing answered ${method} ${path}`);
		return response;
	};
	return { issues, sink, web, flags, send, edge, api };
}

/** Every request replayed through Plovent at the time it was sent, and the exceptions stored. */
async function replayed(
	token: string,
	sent: ReturnType<typeof sentOf>,
	app?: App,
	deployed = deployment(token, app ? { app } : {}),
) {
	const answers = [];
	for (const { request, body } of sent) {
		const response = await deployed.send(
			request.at,
			new Request(`https://ingest.example.test/posthog${request.path}${request.query}`, {
				method: request.method,
				headers: request.headers,
				body,
			}),
		);
		answers.push({ status: response.status, body: await response.text() });
	}
	const stored = deployed.sink.events
		.filter((event) => event.event === "$exception")
		.map((event) => ({
			uuid: event.event_id,
			timestamp: event.timestamp,
			properties: JSON.parse(event.properties) as StoredProperties,
		}));
	return { ...deployed, answers, stored };
}

/**
 * cymbal's `v2` fingerprint of an exception whose frames all resolved:
 * SHA-512, with no separators, over its type, then each frame's source by
 * its basename, its module and its resolved function's name; never its
 * message, nor a line or column (`FingerprintVersion::V2`'s strategy). None
 * of the sources here has a build hash or a query for it to take off, nor
 * any module a query.
 */
function v2Fingerprint(exception: StoredException): string {
	const hash = createHash("sha512");
	hash.update(exception.type);
	for (const frame of exception.stacktrace.frames) {
		if (frame.source !== undefined) hash.update(frame.source.split("/").at(-1) as string);
		if (frame.module !== undefined) hash.update(frame.module);
		hash.update(frame.resolved_name as string);
	}
	return hash.digest("hex");
}

/** What `v2` says it was made of: `$exception_fingerprint_record`. */
const v2Record = (exception: StoredException) => [
	{ type: "exception", id: exception.id, pieces: ["Exception Type"] },
	...exception.stacktrace.frames.map((frame) => ({
		type: "frame",
		raw_id: frame.raw_id,
		pieces: [
			...(frame.source === undefined ? [] : ["Source file name"]),
			...(frame.module === undefined ? [] : ["Module name"]),
			"Resolved function name",
		],
	})),
];

/** A cymbal exception's id: a UUIDv7 it gives each. */
const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** What cymbal derives of an event's resolved exceptions: its in-app frames' files and functions, in order. */
function derived(list: readonly StoredException[]) {
	const inApp = list.flatMap((exception) =>
		exception.stacktrace.frames.filter((frame) => frame.in_app),
	);
	return {
		$exception_types: [...new Set(list.map((exception) => exception.type))],
		$exception_values: [...new Set(list.map((exception) => exception.value))],
		$exception_sources: [...new Set(inApp.map((frame) => frame.source))],
		$exception_functions: [...new Set(inApp.map((frame) => frame.resolved_name))],
		$exception_handled: list[0]?.mechanism.handled,
	};
}

// ---------------------------------------------------------------------------
// posthog-js, in Chrome.

const browser = load<BrowserRecording>("posthog-js");
const browserSent = sentOf(browser.requests);
const browserExceptions = exceptionsOf(browserSent);
const suppressingSent = sentOf(browser.suppressing.requests);
const suppressingExceptions = exceptionsOf(suppressingSent);

/**
 * The suppression rule the second visit's project has, as it is made
 * through Plovent's API: `event` filters on the two lists posthog-js reads,
 * either holding. Its project is the visit's token's.
 */
const SUPPRESSION_FILTERS = [
	{
		any: [
			{ type: "event", key: "$exception_types", operator: "exact", value: ["RangeError"] },
			{ type: "event", key: "$exception_values", operator: "icontains", value: ["coupon"] },
		],
	},
];

/** A deployment whose project has that rule, made through its API before anything reads its rules. */
async function suppressingDeployment(token: string) {
	const deployed = deployment(token, { project: "p3", app: browser.app });
	const made = await deployed.api("POST", "/v0/error_tracking/suppression_rules", {
		filters: SUPPRESSION_FILTERS,
	});
	expect(made.status).toBe(201);
	return deployed;
}

/**
 * Where in the author's source each frame should land, 0-based, as cymbal
 * gives a resolved position: V8 places a frame at the `new` of the error it
 * made, or at the callee of the call it is in; esbuild maps that token to
 * the author's; cymbal looks the frame's position up in the map, its line
 * less one and its column as sent (`RawJSFrame::resolve_impl`). So each is
 * the author's own `new` or callee, by the function around it, as
 * js-source-scopes names it: an arrow passed to `addEventListener` is
 * anonymous.
 */
function authored(source: string) {
	const lines = source.split("\n");
	const at = (text: string) => {
		const line = lines.findIndex((one) => one.includes(text));
		if (line === -1) throw new Error(`not in the source: ${text}`);
		return { line, column: (lines[line] as string).indexOf(text) };
	};
	return {
		total: { ...at('new TypeError("the cart is empty")'), name: "total" },
		checkout: { ...at("total(items)"), name: "checkout" },
		checkoutClick: { ...at("checkout([])"), name: "<anonymous>" },
		settle: { ...at("new RangeError("), name: "settle" },
		applyCoupon: { ...at("new Error("), name: "applyCoupon" },
		couponClick: { ...at('applyCoupon("SPRING")'), name: "<anonymous>" },
	};
}

/** Each error's frames, oldest first as posthog-js orders them, as the author wrote them. */
function expectedFrames(type: string) {
	const where = authored(browser.app.source);
	switch (type) {
		case "TypeError":
			return [where.checkoutClick, where.checkout, where.total];
		case "RangeError":
			return [where.settle];
		case "Error":
			return [where.couponClick, where.applyCoupon];
		default:
			throw new Error(`no error of type ${type} was made`);
	}
}

/** cymbal's `RawJSFrame::frame_id`: SHA-512 over its function, line, column and URL, then its part. */
function webRawId(frame: SentFrame): string {
	const hash = createHash("sha512");
	for (const piece of [frame.function, String(frame.lineno), String(frame.colno), frame.filename]) {
		hash.update(piece);
	}
	return `${hash.digest("hex")}/0`;
}

describe(`${browser.sdk.name}@${browser.sdk.version}, capturing exceptions in Chrome`, () => {
	const byType = (type: string) =>
		browserExceptions.filter((event) => event.properties.$exception_list?.[0]?.type === type);
	const replay = () => replayed(browser.token, browserSent, browser.app);

	it("turned exception autocapture on from Plovent's remote config, its script loaded from Plovent", async () => {
		// posthog-js read `autocaptureExceptions` (`ExceptionObserver.onRemoteConfig`), kept it,
		// and loaded `exception-autocapture` from api_host (`loadExternalDependency`).
		const version = browser.sdk.version;
		expect(browser.requested).toContain(`GET /static/${version}/exception-autocapture.js`);
		for (const event of browserExceptions) {
			expect(event.properties.$exception_capture_enabled_server_side).toBe(true);
		}
		// What the recording served is what Plovent's router serves a project with error
		// tracking bound and its settings untouched: autocapture on, no suppression rules.
		const { edge } = deployment(browser.token);
		const live = (await (
			await handleRequest(
				new Request(`https://ingest.example.test/posthog/array/${browser.token}/config`),
				edge,
			)
		).json()) as Record<string, unknown>;
		expect(live.autocaptureExceptions).toBe(true);
		expect(live.errorTracking).toEqual({ autocaptureExceptions: true, suppressionRules: [] });
		expect(browser.served.config.autocaptureExceptions).toBe(live.autocaptureExceptions);
		expect(browser.served.config.errorTracking).toEqual(live.errorTracking);
		// And Plovent's script route serves that script, posthog-js's own from npm.
		const asked: string[] = [];
		const script = await handleRequest(
			new Request(`https://ingest.example.test/posthog/static/${version}/exception-autocapture.js`),
			{
				...edge,
				fetchScript: async (url: string) => {
					asked.push(url);
					return new Response("/* posthog-js */", { status: 200 });
				},
			},
		);
		expect(script.status).toBe(200);
		expect(script.headers.get("content-type")).toMatch(/javascript/);
		expect(asked).toEqual([
			`https://cdn.jsdelivr.net/npm/posthog-js@${version}/dist/exception-autocapture.js`,
		]);
	});

	it("is off in remote config where the project turned it off", async () => {
		// Its own project: remote config reads a project's settings once an isolate a while.
		const { flags, edge } = deployment(browser.token, { project: "p2" });
		await flags.changeProjectSettings({ autocapture_exceptions_opt_in: false }, Date.now());
		const live = (await (
			await handleRequest(
				new Request(`https://ingest.example.test/posthog/array/${browser.token}/config`),
				edge,
			)
		).json()) as Record<string, unknown>;
		expect(live.autocaptureExceptions).toBe(false);
		expect(live.errorTracking).toEqual({ autocaptureExceptions: false, suppressionRules: [] });
	});

	it("sent each error the page made, as posthog-js builds them", () => {
		const made = browser.did.errors.flatMap((error) => Array(error.times).fill(error));
		expect(
			browserExceptions.map((event) => event.properties.$exception_list?.map((e) => e.type)),
		).toEqual(made.map((error) => [error.type]));
		for (const event of browserExceptions) {
			const [exception] = event.properties.$exception_list ?? [];
			const error = browser.did.errors.find((one) => one.type === exception?.type);
			expect(exception?.value).toBe(error?.value);
			expect(event.properties.$exception_level).toBe("error");
			// Autocapture's handlers pass `handled: false`; `captureException`, `handled: true`.
			expect(exception?.mechanism).toEqual({
				type: "generic",
				handled: error?.how === "posthog.captureException",
				synthetic: false,
				exception_id: 0,
			});
			// Raw frames, oldest first, every one in the page's minified script.
			expect(exception?.stacktrace.type).toBe("raw");
			const frames = exception?.stacktrace.frames ?? [];
			expect(frames).toHaveLength(expectedFrames(exception?.type as string).length);
			for (const frame of frames) {
				expect(frame).toMatchObject({ platform: "web:javascript", in_app: true, lineno: 1 });
				expect(new URL(frame.filename).pathname).toBe(browser.app.script_path);
			}
		}
	});

	it("is answered as PostHog's capture answers, every request", async () => {
		const { answers } = await replay();
		expect(answers).toEqual(browserSent.map(() => ({ status: 200, body: '{"status":"Ok"}' })));
	});

	it("keeps every exception posthog-js sent", async () => {
		const { stored } = await replay();
		expect(stored.map((event) => event.uuid)).toEqual(browserExceptions.map((event) => event.uuid));
		for (const event of stored) {
			expect(event.properties.$cymbal_errors).toBeUndefined();
			expect(event.properties.$exception_symbolication).toBeUndefined();
		}
	});

	it("resolves every frame through the map its script names, to what the author wrote", async () => {
		const { stored, web } = await replay();
		const scriptUrl = new URL(
			browserExceptions[0]?.properties.$exception_list?.[0]?.stacktrace.frames[0]
				?.filename as string,
		);
		// The script fetched, its map found by its last line and fetched: once, kept after.
		expect(web.fetched).toEqual([`GET ${scriptUrl.href}`, `GET ${scriptUrl.href}.map`]);
		for (const [k, event] of stored.entries()) {
			const sentList = browserExceptions[k]?.properties.$exception_list ?? [];
			const list = event.properties.$exception_list;
			expect(list).toHaveLength(sentList.length);
			for (const [j, exception] of list.entries()) {
				const sentException = sentList[j] as SentException;
				expect(exception).toMatchObject({
					type: sentException.type,
					value: sentException.value,
					mechanism: sentException.mechanism,
				});
				expect(exception.id).toMatch(UUID_V7);
				expect(exception.stacktrace.type).toBe("resolved");
				const expected = expectedFrames(exception.type);
				expect(exception.stacktrace.frames).toEqual(
					sentException.stacktrace.frames.map((raw, i) => ({
						raw_id: webRawId(raw),
						mangled_name: raw.function,
						line: expected[i]?.line,
						column: expected[i]?.column,
						source: browser.app.source_file,
						in_app: true,
						resolved_name: expected[i]?.name,
						lang: "javascript",
						resolved: true,
						synthetic: false,
						suspicious: false,
						junk_drawer: {
							raw_frame: {
								lineno: raw.lineno,
								colno: raw.colno,
								filename: raw.filename,
								function: raw.function,
								in_app: raw.in_app,
								synthetic: false,
							},
						},
					})),
				);
			}
			expect(event.properties).toMatchObject(derived(list));
			expect(event.properties.$exception_sources).toEqual([browser.app.source_file]);
		}
	});

	it("fingerprints each as cymbal's v2 does", async () => {
		const { stored } = await replay();
		for (const event of stored) {
			const [exception] = event.properties.$exception_list as [StoredException];
			expect(event.properties).toMatchObject({
				$exception_fingerprint: v2Fingerprint(exception),
				$exception_fingerprint_version: "v2",
				$exception_fingerprint_record: v2Record(exception),
			});
		}
	});

	it("makes an issue of each error: the same error twice in one, different ones apart", async () => {
		const { stored, issues } = await replay();
		const propertiesOf = (uuid: string) =>
			stored.find((event) => event.uuid === uuid)?.properties as StoredProperties;
		const [first, second] = byType("TypeError").map((event) => propertiesOf(event.uuid));
		expect(first?.$exception_issue_id).toBe(second?.$exception_issue_id);
		expect(first?.$exception_fingerprint).toBe(second?.$exception_fingerprint);

		const made = await issues.listIssues();
		expect(made).toHaveLength(browser.did.errors.length);
		for (const error of browser.did.errors) {
			const events = byType(error.type);
			expect(events).toHaveLength(error.times);
			const firstStored = stored.find((event) => event.uuid === events[0]?.uuid);
			const id = firstStored?.properties.$exception_issue_id;
			// cymbal's new issue: named by its exception, active, as severe as
			// `infer_issue_severity` reads an error, high unhandled and medium handled, and
			// first seen when its first exception happened.
			expect(made.find((issue) => issue.id === id)).toMatchObject({
				name: error.type,
				description: error.value,
				status: "active",
				severity: error.how === "posthog.captureException" ? "medium" : "high",
				first_seen: firstStored?.timestamp,
			});
		}
		expect(new Set(stored.map((event) => event.properties.$exception_issue_id)).size).toBe(
			browser.did.errors.length,
		);
	});
});

describe(`${browser.sdk.name}@${browser.sdk.version}, with a suppression rule Plovent serves`, () => {
	const typesOf = (events: SentEvent[]) =>
		events.map((event) => event.properties.$exception_list?.[0]?.type);

	it("is served the rule as Plovent's remote config sends it for a rule made through its API", async () => {
		const { edge } = await suppressingDeployment(browser.suppressing.token);
		const live = (await (
			await handleRequest(
				new Request(
					`https://ingest.example.test/posthog/array/${browser.suppressing.token}/config`,
				),
				edge,
			)
		).json()) as { errorTracking: { suppressionRules: unknown[] } };
		expect(live.errorTracking.suppressionRules).toHaveLength(1);
		expect(browser.suppressing.served.config.errorTracking.suppressionRules).toEqual(
			live.errorTracking.suppressionRules,
		);
	});

	it("never sends what the rule matches: posthog-js applied it before sending", () => {
		// The page made all three (`did.clicked`), as on the first visit; posthog-js's
		// `_matchesSuppressionRule` dropped the rejection by its type and the coupon by its message.
		expect(browser.suppressing.did.clicked).toEqual(["checkout", "refund", "coupon"]);
		expect(browser.suppressing.requested).toContain(
			`GET /static/${browser.sdk.version}/exception-autocapture.js`,
		);
		expect(typesOf(suppressingExceptions)).toEqual(browser.suppressing.did.sent);
		expect(typesOf(browserExceptions)).toEqual(
			expect.arrayContaining(browser.suppressing.did.dropped),
		);
	});

	it("keeps what posthog-js sent under it, and drops what it matches from a client that did not apply it", async () => {
		// What the visit sent, all of it kept.
		const sent = await replayed(
			browser.suppressing.token,
			suppressingSent,
			browser.app,
			await suppressingDeployment(browser.suppressing.token),
		);
		expect(sent.answers.every((answer) => answer.status === 200)).toBe(true);
		expect(sent.stored.map((event) => event.uuid)).toEqual(
			suppressingExceptions.map((event) => event.uuid),
		);
		// The first visit's, sent as if the rule were never read: cymbal applies it at ingest.
		const unapplied = await replayed(
			browser.token,
			browserSent,
			browser.app,
			await suppressingDeployment(browser.token),
		);
		expect(unapplied.answers.every((answer) => answer.status === 200)).toBe(true);
		expect(unapplied.stored.map((event) => event.uuid)).toEqual(
			browserExceptions
				.filter((event) => !browser.suppressing.did.dropped.includes(typesOf([event])[0] as string))
				.map((event) => event.uuid),
		);
	});
});

// ---------------------------------------------------------------------------
// posthog-node, in a process of its own.

const server = load<ServerRecording>("posthog-node");
const serverSent = sentOf(server.requests);
const serverExceptions = exceptionsOf(serverSent);

/** Node's own code, and dependencies': cymbal's `RawNodeFrame::in_app` demotes both. */
const nodeDependency = (filename: string) =>
	filename.startsWith("node:") || filename.includes("node_modules");

/**
 * cymbal's `RawNodeFrame::frame_id`: SHA-512 over its context line, file,
 * function, line and column (each a big-endian u32), module and the lines
 * around it, then its part.
 */
function nodeRawId(frame: SentFrame): string {
	const hash = createHash("sha512");
	const u32 = (n = 0) => {
		const bytes = Buffer.alloc(4);
		bytes.writeUInt32BE(n);
		return bytes;
	};
	if (frame.context_line !== undefined) hash.update(frame.context_line);
	hash.update(frame.filename);
	hash.update(frame.function);
	hash.update(u32(frame.lineno));
	hash.update(u32(frame.colno));
	if (frame.module !== undefined) hash.update(frame.module);
	for (const line of [...(frame.pre_context ?? []), ...(frame.post_context ?? [])]) {
		hash.update(line);
	}
	return `${hash.digest("hex")}/0`;
}

describe(`${server.sdk.name}@${server.sdk.version}, capturing exceptions in Node`, () => {
	const errorOf = (event: SentEvent) =>
		server.did.errors.find((one) => one.type === event.properties.$exception_list?.[0]?.type);
	const replay = () => replayed(server.token, serverSent);

	it("sent each error the process made, as posthog-node builds them", () => {
		expect(new Set(server.requests.map((request) => request.run))).toEqual(
			new Set(server.did.runs),
		);
		const made = server.did.errors.flatMap((error) =>
			error.values.map((value) => [error.type, value]),
		);
		expect(
			serverExceptions.map((event) => {
				const [exception] = event.properties.$exception_list ?? [];
				return [exception?.type, exception?.value];
			}),
		).toEqual(made);
		for (const event of serverExceptions) {
			const error = errorOf(event);
			const [exception] = event.properties.$exception_list ?? [];
			// Autocapture says how the process failed (`onuncaughtexception`,
			// `onunhandledrejection`); `captureException` sends what it caught as handled.
			expect(exception?.mechanism).toEqual({
				type: error?.mechanism,
				handled: error?.handled,
				synthetic: false,
				exception_id: 0,
			});
			// Raw frames, oldest first, the innermost the app's function that threw, named by its
			// path from where the app ran, with the lines around it.
			const frames = exception?.stacktrace.frames ?? [];
			const innermost = frames.at(-1);
			expect(innermost).toMatchObject({
				platform: "node:javascript",
				filename: "exceptions-app.js",
				module: "exceptions-app",
				in_app: true,
			});
			expect(innermost?.function).toContain(error?.function);
			expect(innermost?.context_line).toContain(`new ${error?.type}(`);
			expect(innermost?.pre_context?.length).toBeGreaterThan(0);
			for (const frame of frames) {
				expect(frame.in_app).toBe(!nodeDependency(frame.filename));
			}
		}
	});

	it("is answered as PostHog's capture answers, every request", async () => {
		const { answers } = await replay();
		expect(answers).toEqual(serverSent.map(() => ({ status: 200, body: '{"status":"Ok"}' })));
	});

	it("keeps every exception posthog-node sent", async () => {
		const { stored, web } = await replay();
		expect(stored.map((event) => event.uuid)).toEqual(serverExceptions.map((event) => event.uuid));
		for (const event of stored) expect(event.properties.$cymbal_errors).toBeUndefined();
		// A server's frames name no script: nothing is fetched for them.
		expect(web.fetched).toEqual([]);
	});

	it("keeps each frame as cymbal keeps a Node frame with no chunk id: as written", async () => {
		const { stored } = await replay();
		for (const [k, event] of stored.entries()) {
			const sentList = serverExceptions[k]?.properties.$exception_list ?? [];
			const list = event.properties.$exception_list;
			expect(list).toHaveLength(sentList.length);
			for (const [j, exception] of list.entries()) {
				const sentException = sentList[j] as SentException;
				expect(exception).toMatchObject({
					type: sentException.type,
					value: sentException.value,
					mechanism: sentException.mechanism,
				});
				expect(exception.id).toMatch(UUID_V7);
				expect(exception.stacktrace.type).toBe("resolved");
				// `From<&RawNodeFrame> for Frame`: by its function, file, line and module, no
				// column; its context kept for the issue's page, never in the event (`#[serde(skip)]`).
				expect(exception.stacktrace.frames).toEqual(
					sentException.stacktrace.frames.map((raw) => ({
						raw_id: nodeRawId(raw),
						mangled_name: raw.function,
						line: raw.lineno,
						source: raw.filename,
						module: raw.module,
						in_app: raw.in_app && !nodeDependency(raw.filename),
						resolved_name: raw.function,
						lang: "javascript",
						resolved: true,
						synthetic: false,
						suspicious: false,
					})),
				);
			}
			expect(event.properties).toMatchObject(derived(list));
			expect(event.properties.$exception_sources).toEqual(["exceptions-app.js"]);
		}
	});

	it("fingerprints each as cymbal's v2 does", async () => {
		const { stored } = await replay();
		for (const event of stored) {
			const [exception] = event.properties.$exception_list as [StoredException];
			expect(event.properties).toMatchObject({
				$exception_fingerprint: v2Fingerprint(exception),
				$exception_fingerprint_version: "v2",
				$exception_fingerprint_record: v2Record(exception),
			});
		}
	});

	it("makes an issue of each error: the same error, its message apart, in one; different ones apart", async () => {
		const { stored, issues } = await replay();
		const issueOf = (event: SentEvent) =>
			stored.find((one) => one.uuid === event.uuid)?.properties.$exception_issue_id;
		const made = await issues.listIssues();
		expect(made).toHaveLength(server.did.errors.length);
		for (const error of server.did.errors) {
			const events = serverExceptions.filter((event) => errorOf(event) === error);
			expect(events).toHaveLength(error.values.length);
			// The invoice's number differs: v2 reads no message where the stack resolved.
			expect(new Set(events.map(issueOf)).size).toBe(1);
			expect(made.find((issue) => issue.id === issueOf(events[0] as SentEvent))).toMatchObject({
				name: error.type,
				description: error.values[0],
				status: "active",
				severity: error.handled ? "medium" : "high",
			});
		}
	});
});
