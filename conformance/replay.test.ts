/**
 * Replays real PostHog SDK traffic, in both of PostHog's capture protocols,
 * through Plovent, and checks PostHog's own contract assertions against
 * what Plovent answered and stored.
 *
 * The corpus comes from `conformance/record.sh`: PostHog's SDK test harness
 * (MIT, (c) PostHog Inc.) drives each SDK, in each protocol it speaks (the
 * browser clients in headless Chrome), against its mock server, which keeps
 * every request byte for byte along with its own answer. For each contract
 * test the harness passed, this:
 *
 *   1. sends every recorded request through Plovent's HTTP surface and
 *      requires it to be accepted — a 2xx;
 *   2. checks v1's answer: a result for exactly the events sent, keyed by
 *      uuid, each one PostHog defines; the request id echoed; `Retry-After`
 *      only alongside a retry — and, where the test did not script the mock's
 *      answer, the very results PostHog's mock gave;
 *   3. requires every event the mock parsed to reach Plovent's sink with
 *      the same uuid, name and distinct id — a differential check against
 *      PostHog's own reading of the same bytes. An event sent cookieless goes
 *      on to PostHog's cookieless mode, as a deployment with `COOKIELESS`
 *      runs it (API.md §5.46): under the sentinel it is stored under its
 *      daily hash, and one without what the hash needs — server SDKs send
 *      no `$host` — is dropped there, as PostHog's ingestion drops it;
 *   4. evaluates the contract's content assertions against Plovent's
 *      stored events instead of the raw wire events.
 *
 * The first protocol answers the whole batch, not each event, so its requests
 * are held to acceptance and storage. posthog-node sends AI events in it even
 * in v1 mode.
 * Assertions about the SDK's own behaviour — retry delays, backoff, request
 * counts — are not about a server, and are skipped.
 */

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { MemorySink, NoopMeter } from "../packages/adapters/src/index.ts";
import { MemoryCookielessStore } from "../packages/cookieless/src/portable.ts";
import { handleRequest, POSTHOG_PREFIX } from "../packages/edge/src/index.ts";
import type { IngestDeps, TenantResolver } from "../packages/ingest/src/index.ts";
import { MemoryPersonObjects, PersonLayer } from "../packages/person/src/portable.ts";
import { EVENTS_VIEW, type Event } from "../packages/schema/src/index.ts";
import { decodeRequest, parseRfc3339, V1_PATHS } from "../packages/wire-posthog/src/index.ts";

interface RecordedRequest {
	received_at_ms: number;
	method: string;
	path: string;
	query: Record<string, string>;
	headers: Record<string, string>;
	body_base64: string;
	mock_parsed_events: Array<Record<string, unknown>> | null;
	mock_response_status: number;
	mock_response_body?: { results?: Record<string, unknown> } | null;
}

interface ContractStep {
	action: string;
	params?: Record<string, unknown>;
}

interface RecordedTest {
	passed: boolean | null;
	description: string | null;
	steps: ContractStep[];
	requests: RecordedRequest[];
}

interface Corpus {
	sdk: { name: string; version: string; type: "client" | "server" };
	protocol: string;
	tests: Record<string, RecordedTest>;
}

const CORPUS_DIR = join(import.meta.dirname, "corpus");

/** The first protocol's capture paths, as the SDKs send to them. */
const V0_CAPTURE_PATHS = new Set([
	"/e",
	"/e/",
	"/i/v0/e",
	"/i/v0/e/",
	"/batch",
	"/batch/",
	"/i/v0/ai/batch",
	"/i/v0/ai/batch/",
]);

const isCapture = (path: string) => V1_PATHS.has(path) || V0_CAPTURE_PATHS.has(path);

/** The token the harness gives an SDK unless a contract's `init` says otherwise. */
const HARNESS_TOKEN = "phc_test_key";

const V1_RESULTS = new Set(["ok", "drop", "warning", "retry"]);

/**
 * The project token this contract configured the SDK with. A Plovent
 * deployment would be set up with that token, so that is the one to accept.
 */
function configuredToken(test: RecordedTest): string {
	const init = test.steps.find((s) => s.action === "init");
	const apiKey = init?.params?.api_key;
	return typeof apiKey === "string" ? apiKey : HARNESS_TOKEN;
}

function loadCorpora(): Corpus[] {
	return readdirSync(CORPUS_DIR)
		.filter((f) => f.endsWith(".json"))
		.sort()
		.map((f) => JSON.parse(readFileSync(join(CORPUS_DIR, f), "utf8")) as Corpus);
}

/**
 * The recorded request, at the same path under the prefix Plovent serves
 * PostHog's protocol at: the SDKs were recorded pointed at the mock's root, and
 * a user points them at `…/posthog`.
 */
function toRequest(recorded: RecordedRequest): Request {
	const url = new URL(`https://ingest.test${POSTHOG_PREFIX}${recorded.path}`);
	for (const [key, value] of Object.entries(recorded.query)) url.searchParams.set(key, value);
	const body = Buffer.from(recorded.body_base64, "base64");
	return new Request(url, {
		method: recorded.method,
		// The address Cloudflare gives every request, which cookieless mode hashes.
		headers: { "cf-connecting-ip": "192.0.2.10", ...recorded.headers },
		body: recorded.method === "GET" || body.length === 0 ? undefined : body,
	});
}

/**
 * The clock for one request: the time the SDK says it sent it. Recorder and SDK
 * shared a machine, so the only gap is network delay, and "correcting" it would
 * shift every timestamp by a few milliseconds for no reason.
 */
async function sentAt(recorded: RecordedRequest): Promise<number> {
	if (V1_PATHS.has(recorded.path)) {
		const header = recorded.headers["posthog-request-timestamp"];
		return (header && parseRfc3339(header)) || recorded.received_at_ms;
	}
	if (V0_CAPTURE_PATHS.has(recorded.path)) {
		const value = (await decodeRequest(toRequest(recorded))).sent_at;
		const parsed = typeof value === "number" ? value : value ? Date.parse(value) : Number.NaN;
		if (Number.isFinite(parsed)) return parsed;
	}
	return recorded.received_at_ms;
}

interface Replayed {
	recorded: RecordedRequest;
	response: Response;
	body: string;
}

/** Replays one test's requests and returns what Plovent answered and stored. */
async function replay(test: RecordedTest) {
	const sink = new MemorySink();
	const token = configuredToken(test);
	const tokens: string[] = [];
	const tenants: TenantResolver = {
		byToken: async (candidate) => {
			tokens.push(candidate);
			return candidate === token ? { project_id: "conformance", enabled: true, quota: null } : null;
		},
	};
	// The real person layer, over in-memory objects instead of Durable Objects.
	const people = new PersonLayer({ objects: new MemoryPersonObjects().get });
	const replayed: Replayed[] = [];
	// Cookieless mode as a deployment with `COOKIELESS` runs it: stateful, the default.
	const cookieless = {
		store: new MemoryCookielessStore(),
		mode: async () => 2 as const,
		timezone: () => "UTC",
	};

	for (const recorded of test.requests) {
		const now = await sentAt(recorded);
		const deps: IngestDeps = {
			tenants,
			people,
			sink,
			meter: new NoopMeter(),
			clock: { now: () => now },
			// Placed where no one is asked, as PostHog counts everyone: a visitor not placed is
			// counted page by page where consent may be asked (API.md §5.46), which PostHog never does.
			geo: { country: "US", region: null, city: null },
		};
		const response = await handleRequest(toRequest(recorded), { deps, cookieless });
		replayed.push({ recorded, response, body: await response.text() });
	}
	return { stored: sink.events, replayed, tokens };
}

/** The canonical form of a uuid, as v1 keys its results. */
const canonical = (uuid: unknown) => String(uuid).trim().toLowerCase();

/** Where a wire field lives on Plovent's canonical event. */
function storedField(event: Event, field: string): unknown {
	switch (field) {
		case "event":
			return event.event;
		case "distinct_id":
			return event.distinct_id;
		case "uuid":
			return event.event_id;
		case "timestamp":
			return new Date(event.timestamp).toISOString();
		case "session_id":
			return event.session_id;
		case "window_id":
			return event.window_id;
		default:
			throw new Error(`No mapping yet for wire field '${field}'`);
	}
}

/**
 * Properties ingest moves out of `properties`, and where each is read back:
 * every column's (`EVENTS_VIEW`), and a `distinct_id` sent among them.
 */
const HELD: Record<string, (e: Event) => unknown> = {
	distinct_id: (e) => e.distinct_id,
	...Object.fromEntries(
		EVENTS_VIEW.flatMap((column) =>
			(column.holds ?? []).map((property) => [
				property,
				(e: Event) => {
					const value = e[column.stored];
					return column.type === "json" && typeof value === "string" ? JSON.parse(value) : value;
				},
			]),
		),
	),
};

function storedProperties(event: Event): Record<string, unknown> {
	return JSON.parse(event.properties) as Record<string, unknown>;
}

function storedProperty(event: Event, name: string): { present: boolean; value: unknown } {
	const held = HELD[name];
	if (held) {
		const value = held(event);
		return { present: value !== null && value !== undefined, value };
	}
	const properties = storedProperties(event);
	return { present: name in properties, value: properties[name] };
}

/**
 * Where each v1 option ends up once stored: the property PostHog's capture
 * puts it in — except the person one, which `person_mode` records.
 */
function storedOption(event: Event, option: string): unknown {
	switch (option) {
		case "process_person_profile":
			return event.person_mode !== "propertyless";
		case "cookieless_mode":
			return storedProperties(event).$cookieless_mode;
		case "disable_skew_correction":
			return storedProperties(event).$ignore_sent_at;
		case "product_tour_id":
			return storedProperties(event).$product_tour_id;
		default:
			throw new Error(`No mapping yet for option '${option}'`);
	}
}

const RFC3339_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The contract's content assertions, evaluated against Plovent's stored
 * copy of the event the harness would have inspected.
 */
function checkAssertion(
	step: ContractStep,
	first: Event,
	firstRequestEvents: Event[],
	tokens: string[],
): void {
	const params = step.params ?? {};
	switch (step.action) {
		case "assert_event_field":
			expect(storedField(first, String(params.field)), step.action).toEqual(params.expected);
			return;
		case "assert_event_has_field":
			expect(storedField(first, String(params.field)), step.action).toBeTruthy();
			return;
		case "assert_event_field_is_string":
			expect(typeof storedField(first, String(params.field)), step.action).toBe("string");
			return;
		case "assert_event_field_not_in_properties":
			expect(storedProperties(first), step.action).not.toHaveProperty(String(params.field));
			return;
		case "assert_uuid_format":
			expect(String(storedField(first, String(params.field))), step.action).toMatch(UUID);
			return;
		case "assert_event_property": {
			const { present, value } = storedProperty(first, String(params.property));
			if (params.exists) expect(present, `${step.action} ${params.property}`).toBe(true);
			if (params.absent) expect(present, `${step.action} ${params.property}`).toBe(false);
			if ("expected" in params) {
				expect(value, `${step.action} ${params.property}`).toEqual(params.expected);
			}
			return;
		}
		case "assert_event_property_is_object": {
			const { value } = storedProperty(first, String(params.property));
			expect(
				typeof value === "object" && value !== null && !Array.isArray(value),
				step.action,
			).toBe(true);
			return;
		}
		case "assert_event_option": {
			const option = String(params.option);
			if (params.absent) {
				// Not sent, so the server's default applies: for the person option a
				// personful event, and for the rest no property at all.
				if (option === "process_person_profile") {
					expect(first.person_mode, `${step.action} ${option}`).toBe("full");
				} else {
					expect(storedOption(first, option), `${step.action} ${option}`).toBeUndefined();
				}
				return;
			}
			expect(storedOption(first, option), `${step.action} ${option}`).toEqual(params.expected);
			return;
		}
		case "assert_event_field_is_rfc3339":
			for (const event of firstRequestEvents) {
				const value = String(storedField(event, String(params.field)));
				expect(value, step.action).toMatch(RFC3339_UTC);
				if (params.expected !== undefined) {
					expect(Date.parse(value), step.action).toBe(Date.parse(String(params.expected)));
				}
			}
			return;
		case "assert_token_present":
		case "assert_token_present_client":
			// The token is consumed to find the project rather than stored, so the
			// equivalent check is that it is what Plovent resolved.
			expect(tokens, step.action).toContain(params.expected);
			return;
	}
}

const CONTENT_ASSERTIONS = new Set([
	"assert_event_field",
	"assert_event_has_field",
	"assert_event_field_is_string",
	"assert_event_field_not_in_properties",
	"assert_uuid_format",
	"assert_event_property",
	"assert_event_property_is_object",
	"assert_event_option",
	"assert_event_field_is_rfc3339",
	"assert_token_present",
	"assert_token_present_client",
]);

/** v1's answer to one request, held to PostHog's response contract. */
function checkV1Answer(replayed: Replayed, scripted: boolean): void {
	const { recorded, response, body } = replayed;
	const where = `${recorded.path} answer`;
	expect(response.status, where).toBe(200);
	const results = (JSON.parse(body) as { results: Record<string, { result: string }> }).results;

	// A result for exactly the events sent.
	const sent = (recorded.mock_parsed_events ?? []).map((e) => canonical(e.uuid));
	expect(Object.keys(results).sort(), where).toEqual([...sent].sort());
	for (const entry of Object.values(results))
		expect(V1_RESULTS.has(entry.result), where).toBe(true);

	const requestId = recorded.headers["posthog-request-id"];
	if (requestId) expect(response.headers.get("PostHog-Request-Id"), where).toBe(requestId);
	const anyRetry = Object.values(results).some((r) => r.result === "retry");
	expect(response.headers.get("retry-after") !== null, `${where}: Retry-After`).toBe(anyRetry);

	// Unscripted, the mock answered as PostHog's capture would; so must we.
	const mockResults = recorded.mock_response_body?.results;
	if (!scripted && recorded.mock_response_status === 200 && mockResults) {
		const theirs = Object.fromEntries(
			Object.entries(mockResults).map(([uuid, result]) => [canonical(uuid), result]),
		);
		expect(results, `${where}: same results as PostHog's mock`).toEqual(theirs);
	}
}

/** Whether an event was sent cookieless: its `$cookieless_mode`, or v1's `cookieless_mode` option. */
function sentCookieless(wire: Record<string, unknown>): boolean {
	const properties = (wire.properties ?? {}) as Record<string, unknown>;
	const options = (wire.options ?? {}) as Record<string, unknown>;
	return Boolean(properties.$cookieless_mode) || options.cookieless_mode === true;
}

/**
 * Whether PostHog's cookieless mode drops it at ingest, after capture took
 * it: sent cookieless with no host to hash — no `$host` and no
 * `$current_url`, as server SDKs send (`cookieless_missing_host`).
 */
function droppedCookieless(wire: Record<string, unknown>): boolean {
	const properties = (wire.properties ?? {}) as Record<string, unknown>;
	return sentCookieless(wire) && !properties.$host && !properties.$current_url;
}

for (const corpus of loadCorpora()) {
	const label = `${corpus.sdk.name}@${corpus.sdk.version} (${corpus.protocol})`;

	describe(label, () => {
		for (const [name, test] of Object.entries(corpus.tests)) {
			// A request from a test the SDK failed, or skipped, is not one we must accept.
			const runnable = test.passed === true && test.requests.length > 0;

			it.skipIf(!runnable)(name, async () => {
				const { stored, replayed, tokens } = await replay(test);
				const scripted = test.steps.some((s) => s.action === "configure_mock_responses");

				// 1 and 2. Every request accepted, and every v1 answer as PostHog's.
				for (const one of replayed) {
					if (V1_PATHS.has(one.recorded.path)) checkV1Answer(one, scripted);
					else if (isCapture(one.recorded.path)) {
						expect(one.response.status, `${one.recorded.path} accepted`).toBeGreaterThanOrEqual(
							200,
						);
						expect(one.response.status, `${one.recorded.path} accepted`).toBeLessThan(300);
					}
				}

				// 3. Differential: every event PostHog's mock read, we stored.
				const byUuid = new Map(stored.map((e) => [e.event_id, e]));
				const mockEvents = test.requests
					.filter((r) => isCapture(r.path))
					.flatMap((r) => r.mock_parsed_events ?? []);
				for (const wire of mockEvents) {
					const uuid = canonical(wire.uuid);
					const ours = byUuid.get(uuid);
					const wireDistinctId =
						wire.distinct_id ??
						(wire.properties as Record<string, unknown> | undefined)?.distinct_id;
					if (droppedCookieless(wire)) {
						expect(ours, `event ${uuid}, cookieless without a host, dropped`).toBeUndefined();
						continue;
					}
					expect(ours, `event ${uuid} stored`).toBeDefined();
					expect(ours?.event).toBe(wire.event);
					if (sentCookieless(wire) && String(wireDistinctId).trim() === "$posthog_cookieless") {
						expect(ours?.distinct_id).toMatch(/^cookieless_/);
					} else {
						expect(ours?.distinct_id).toBe(String(wireDistinctId).trim());
					}
				}

				// 4. The contract's own content assertions, on our stored events.
				const contentSteps = test.steps.filter((s) => CONTENT_ASSERTIONS.has(s.action));
				if (contentSteps.length === 0) return;

				const firstCapture = test.requests.find(
					(r) => isCapture(r.path) && r.mock_parsed_events?.length,
				);
				expect(firstCapture, "a capture request to assert on").toBeDefined();
				// What PostHog's ingestion drops, it asserts nothing of after capture.
				if ((firstCapture?.mock_parsed_events ?? []).every(droppedCookieless)) return;
				const firstRequestEvents = (firstCapture?.mock_parsed_events ?? []).map((w) => {
					const ours = byUuid.get(canonical(w.uuid));
					if (!ours) throw new Error(`event ${String(w.uuid)} not stored`);
					return ours;
				});
				const first = firstRequestEvents[0];
				if (!first) throw new Error("first request carried no events");

				for (const step of contentSteps) checkAssertion(step, first, firstRequestEvents, tokens);
			});
		}
	});
}
