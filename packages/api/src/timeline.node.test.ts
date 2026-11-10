/**
 * A recording's timeline through `handleApi` (API.md §5.8): its session's
 * events and console lines from DuckDB, and a block in R2, in memory, with
 * its requests, its pages and its recorder's options. What it says of each
 * moment, what it never says — a text the recording masked, an input's
 * value — how it folds repeats and holds itself to its entries and bytes,
 * and the scope it needs. And a session posthog-js recorded in a real
 * browser (`conformance/session-replay/`), made into blocks as `/s/` makes
 * them; and an error issue's recordings, the visits that hit it (§5.22).
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { memoryIssueStore } from "@plovent/error-tracking";
import { MemoryFlagStore } from "@plovent/flags";
import { LOCAL_CATALOG } from "@plovent/query";
import { DuckDbEngine } from "@plovent/query/duckdb";
import { writeFixture } from "@plovent/query/fixture";
import { type Made, madeFixture } from "@plovent/query/made";
import {
	buildBlock,
	compressBlock,
	type RecordingStore,
	readRecordings,
	recordingEvents,
	recordingSentAt,
} from "@plovent/replay";
import { recordingBlockKey } from "@plovent/schema";
import * as v from "valibot";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type ApiEnv, type ApiOptions, handleApi } from "./api.ts";
import { recordingPageOf, type Recordings } from "./recordings.ts";
import * as schema from "./schema.ts";
import { MAX_TIMELINE_BYTES } from "./timeline.ts";
import { MemoryTokenStore } from "./tokens.ts";

function hasDuckDb(): boolean {
	try {
		execFileSync("duckdb", ["--version"], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
}

const ADMIN = "admin-secret-for-tests";
const ENV: ApiEnv = { ADMIN_TOKEN: ADMIN, PROJECT_ID: "test" };
const NOW = Date.parse("2026-10-01T12:00:00Z");
/** The recording's first moment: an hour ago. */
const T0 = NOW - 3_600_000;
const t = (seconds: number) => T0 + seconds * 1000;
const iso = (at: number) => new Date(at).toISOString().replace("T", " ").replace("Z", "");

/** The session watched; one still recording; one with more to say than fits; one never recorded. */
const SESSION = "0199a1b2-0000-7000-8000-0000000000a1";
const LIVE = "0199a1b2-0000-7000-8000-0000000000a2";
const LONG = "0199a1b2-0000-7000-8000-0000000000a3";
const OTHER = "0199a1b2-0000-7000-8000-0000000000a4";
const ISSUE = "0199a1b2-0000-7000-8000-00000000e001";

const BUY =
	'button.primary:attr__class="primary"attr__id="buy"attr_id="buy"nth-child="1"nth-of-type="1"text="Buy now";div.actions:attr__class="actions"nth-child="2"nth-of-type="1";body:nth-child="2"nth-of-type="1"';
/** A field: its value written into the chain, as no SDK should, to show it is never read. */
const EMAIL =
	'input.field:attr__class="field"attr__name="email"attr__type="email"attr__value="typed-secret"nth-child="1"nth-of-type="1";form:attr__id="checkout"attr_id="checkout"nth-child="1"nth-of-type="1";body:nth-child="2"nth-of-type="1"';
const FORM =
	'form:attr__id="checkout"attr_id="checkout"nth-child="1"nth-of-type="1";body:nth-child="2"nth-of-type="1"';
/** Masked by the recorder's selector, `.private`. */
const PRIVATE =
	'div.note.private:attr__class="note private"nth-child="3"nth-of-type="1"text="Account 1234";body:nth-child="2"nth-of-type="1"';
/** Masked by the recorder's class. */
const CARD =
	'span.ph-mask:attr__class="ph-mask"nth-child="1"nth-of-type="1"text="Card ending 4242";div.card:attr__class="card"nth-child="1"nth-of-type="1";body:nth-child="2"nth-of-type="1"';
/** No attribute kept to check a class or a selector against. */
const PLAIN = 'button:nth-child="1"nth-of-type="1"text="Plain";body:nth-child="2"nth-of-type="1"';

const FRAMES = [
	{
		raw_id: "f0",
		source: "node_modules/react-dom/cjs/react-dom.js",
		resolved_name: "invoke",
		line: 10,
		column: 1,
		in_app: false,
		resolved: true,
		lang: "javascript",
	},
	{
		raw_id: "f1",
		source: "src/cart.ts",
		resolved_name: "addItem",
		line: 41,
		column: 7,
		in_app: true,
		resolved: true,
		lang: "javascript",
	},
];

const own = (at: number, event: string, properties: Record<string, unknown> = {}, chain?: string) =>
	({
		person: "u1",
		event,
		at: iso(at),
		session: SESSION,
		properties,
		...(chain === undefined ? {} : { elements_chain: chain }),
	}) satisfies Made;

const EVENTS: Made[] = [
	own(t(-2), "$pageview", { $current_url: "https://shop.example/", title: "Shop" }),
	own(t(1), "$feature_flag_called", {
		$feature_flag: "checkout-v2",
		$feature_flag_response: "test",
	}),
	own(t(5), "$autocapture", { $event_type: "click", $el_text: "Buy now" }, BUY),
	own(t(6), "$autocapture", { $event_type: "click", $el_text: "Buy now" }, BUY),
	own(t(7), "$rageclick", { $el_text: "Buy now" }, BUY),
	own(t(20), "$autocapture", { $event_type: "change" }, EMAIL),
	own(t(21), "$autocapture", { $event_type: "submit" }, FORM),
	own(t(22), "$exception", {
		$exception_issue_id: ISSUE,
		$exception_list: [
			{
				type: "TypeError",
				value: "Cannot read properties of undefined (reading 'total')",
				stacktrace: { type: "resolved", frames: FRAMES },
			},
		],
	}),
	own(t(30), "$dead_click", { $el_text: "Account 1234" }, PRIVATE),
	own(t(31), "$autocapture", { $event_type: "click", $el_text: "Card ending 4242" }, CARD),
	own(t(40), "signed_up"),
	own(t(41), "$identify"),
	own(t(45), "$autocapture", { $event_type: "click", $el_text: "Plain" }, PLAIN),
	own(t(50), "$pageview", { $current_url: "https://shop.example/thanks", title: "Thanks" }),
	own(t(110), "$pageleave", { $current_url: "https://shop.example/thanks" }),
	// None a timeline shows, nor another session's.
	own(t(8), "$$heatmap"),
	own(t(9), "$set", { $set: { email: "a@example.com" } }),
	{ person: "u2", event: "$pageview", at: iso(t(3)), session: OTHER },
	{
		person: "u1",
		event: "$pageview",
		at: iso(t(2)),
		session: LIVE,
		properties: { $current_url: "https://shop.example/live" },
	},
];

/** Console lines, as `/s/` keeps them: posthog-js's in their JSON quotes; one stored twice. */
const LINES: Line[] = [
	{ session: SESSION, level: "info", message: '"loaded"', at: t(2) },
	{ session: SESSION, level: "warn", message: '"deprecated API"', at: t(3) },
	{ session: SESSION, level: "error", message: '"TypeError: total"', at: t(22) },
	{ session: SESSION, level: "error", message: '"TypeError: total"', at: t(22) },
	{ session: SESSION, level: "error", message: '"TypeError: total"', at: t(23) },
	...Array.from({ length: 400 }, (_, i) => ({
		session: LONG,
		level: "error",
		message: `"Error ${String(i).padStart(3, "0")}: ${"x".repeat(280)}"`,
		at: t(i),
	})),
];

interface Block {
	session: string;
	start: number;
	end: number;
	uploaded: number;
	events: unknown[];
	/** Its lines as `/s/` wrote them, in place of `events`. */
	lines?: string;
}

/** A console line as `console_logs` keeps it, and when its block arrived where not with the rest. */
interface Line {
	session: string;
	level: string;
	message: string;
	at: number;
	arrived?: number;
}

/**
 * posthog-js 1.435.6 recording two pages in headless Chrome, with a typed
 * word, clicks and a line of the console at each level
 * (`conformance/session-replay/posthog-js@1.435.6.json`): each request made
 * into its block, and its console lines, as `/s/` makes them.
 */
function posthogJs(): { session: string; blocks: Block[]; lines: Line[]; arrived: number } {
	const recorded = JSON.parse(
		readFileSync(
			new URL("../../../conformance/session-replay/posthog-js@1.435.6.json", import.meta.url)
				.pathname,
			"utf8",
		),
	) as {
		requests: Array<{ at: number; query: string; headers: Record<string, string>; body: string }>;
	};
	const blocks: Block[] = [];
	const lines: Line[] = [];
	let session = "";
	for (const request of recorded.requests) {
		const bytes = Buffer.from(request.body, "base64");
		const body: unknown = JSON.parse(
			(bytes[0] === 0x1f && bytes[1] === 0x8b ? gunzipSync(bytes) : bytes).toString("utf8"),
		);
		const events = recordingEvents(body);
		const sentAt = recordingSentAt(events, new URLSearchParams(request.query));
		for (const one of readRecordings(events, request.headers["user-agent"] ?? null)) {
			const outcome = buildBlock(one, { now: request.at, sentAt, consoleLogs: true });
			if (outcome.kind !== "block") continue;
			session = one.sessionId;
			blocks.push({
				session: one.sessionId,
				start: outcome.summary.first_timestamp,
				end: outcome.summary.last_timestamp,
				uploaded: request.at,
				events: [],
				lines: outcome.lines,
			});
			for (const line of outcome.console) {
				lines.push({ session: one.sessionId, ...line, at: line.timestamp, arrived: request.at });
			}
		}
	}
	return { session, blocks, lines, arrived: Math.max(...recorded.requests.map((r) => r.at)) };
}

const POSTHOG_JS = posthogJs();

const line = (event: unknown) => `${JSON.stringify(["w1", event])}\n`;

const network = (at: number, requests: unknown[]) => ({
	type: 6,
	timestamp: at,
	data: { plugin: "rrweb/network@1", payload: { requests } },
});

const options = (recorded: Record<string, unknown>) => ({
	type: 5,
	timestamp: T0,
	data: {
		tag: "$session_options",
		payload: {
			sessionRecordingOptions: {
				blockClass: "/^(plovent|ph)-no-capture$/",
				maskTextClass: "/^(plovent|ph)-mask$/",
				maskAllInputs: true,
				...recorded,
			},
			activePlugins: ["rrweb/network@1"],
		},
	},
});

/** The watched session's block: its recorder's options, its page, a snapshot, a typed value, its requests. */
function sessionBlock(recorded: Record<string, unknown> | null): Block {
	return {
		session: SESSION,
		start: T0,
		end: t(120),
		uploaded: t(125),
		events: [
			{ type: 4, timestamp: T0, data: { href: "https://shop.example/", width: 1280, height: 800 } },
			...(recorded ? [options(recorded)] : []),
			{ type: 2, timestamp: T0, data: { node: { type: 0, childNodes: [] } } },
			// What the visitor typed, masked or not: never read.
			{ type: 3, timestamp: t(19), data: { source: 5, id: 12, text: "typed-secret" } },
			{
				type: 6,
				timestamp: t(22),
				data: {
					plugin: "rrweb/console@1",
					payload: { level: "error", payload: ['"from the block"'] },
				},
			},
			network(t(22), [
				{
					name: "https://shop.example/api/cart",
					method: "POST",
					initiatorType: "fetch",
					responseStatus: 502,
					responseHeaders: { "CF-Ray": "8f2a3b4c5d6e7f80-AMS" },
					traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
					timestamp: t(22.4),
				},
				{ name: "https://shop.example/", method: "GET", initiatorType: "fetch", status: 200 },
				// Another origin's image, fetched without CORS: 0 however it went.
				{ name: "https://cdn.other/pixel.gif", initiatorType: "img", responseStatus: 0 },
				{
					name: "https://shop.example/api/track",
					method: "POST",
					initiatorType: "fetch",
					status: 0,
					timestamp: t(22.6),
				},
				{
					name: "https://shop.example/assets/chunk-1.js",
					initiatorType: "script",
					responseStatus: 404,
					timestamp: t(22.8),
				},
			]),
		],
	};
}

const LIVE_BLOCK: Block = {
	session: LIVE,
	start: t(0),
	end: t(3500),
	uploaded: NOW - 60_000,
	events: [{ type: 4, timestamp: t(0), data: { href: "https://shop.example/live" } }],
};

const LONG_BLOCK: Block = {
	session: LONG,
	start: t(0),
	end: t(400),
	uploaded: t(405),
	events: [{ type: 4, timestamp: t(0), data: { href: "https://shop.example/long" } }, options({})],
};

/** What the routes answer, as far as these tests read it. */
interface Body {
	entries: Array<Record<string, unknown>>;
	truncated: boolean;
	omitted?: Record<string, number>;
	partial?: string[];
	player_url?: string;
	ongoing: boolean;
	recordings?: Array<Record<string, unknown>> | null;
	code?: string;
	attr?: string;
	extra?: { scope?: string };
	token?: string;
	[field: string]: unknown;
}

describe.skipIf(!hasDuckDb())("a recording's timeline", () => {
	let dir = "";
	let tables: Record<string, string> = {};

	beforeAll(() => {
		dir = mkdtempSync(join(tmpdir(), "api-timeline-"));
		tables = writeFixture(madeFixture(EVENTS), dir);
		const rows = [sessionBlock(null), LIVE_BLOCK, LONG_BLOCK].map((block) =>
			JSON.stringify({
				session_id: block.session,
				project_id: "test",
				distinct_id: "d1",
				person_id: "",
				first_timestamp: iso(block.start),
				last_timestamp: iso(block.end),
				block_key: keyOf(block),
				first_url: "https://shop.example/",
				urls: "[]",
				click_count: 4,
				keypress_count: 1,
				mouse_activity_count: 10,
				active_milliseconds: 60_000,
				console_log_count: 1,
				console_warn_count: 1,
				console_error_count: 3,
				size: 1000,
				event_count: 10,
				message_count: 1,
				snapshot_source: "web",
				snapshot_library: "web",
				snapshot_mode: null,
				retention_period_days: 30,
				is_deleted: 0,
				__ingest_ts: iso(block.uploaded + 1000),
			}),
		);
		writeFileSync(join(dir, "rows.jsonl"), rows.join("\n"));
		const lines = ["test", "other"].flatMap((project) =>
			[...LINES, ...POSTHOG_JS.lines].map((one) =>
				JSON.stringify({
					project_id: project,
					session_id: one.session,
					level: one.level,
					message: project === "test" ? one.message : '"leaked"',
					timestamp: iso(one.at),
					__ingest_ts: iso(one.arrived ?? t(125)),
				}),
			),
		);
		writeFileSync(join(dir, "console.jsonl"), lines.join("\n"));
		execFileSync("duckdb", [
			"-c",
			// The sessions as text, as the events' are: DuckDB would read them as UUIDs.
			`COPY (SELECT * REPLACE (CAST(session_id AS VARCHAR) AS session_id,
			                         CAST(first_timestamp AS TIMESTAMP) AS first_timestamp,
			                         CAST(last_timestamp AS TIMESTAMP) AS last_timestamp,
			                         CAST(__ingest_ts AS TIMESTAMP) AS __ingest_ts)
			       FROM read_json('${join(dir, "rows.jsonl")}', format = 'newline_delimited'))
			 TO '${join(dir, "recordings.parquet")}' (FORMAT PARQUET);
			 COPY (SELECT project_id, CAST(session_id AS VARCHAR) AS session_id, level, message,
			              CAST(timestamp AS TIMESTAMP) AS timestamp,
			              CAST(__ingest_ts AS TIMESTAMP) AS __ingest_ts
			       FROM read_json('${join(dir, "console.jsonl")}', format = 'newline_delimited'))
			 TO '${join(dir, "console.parquet")}' (FORMAT PARQUET);`,
		]);
	});

	afterAll(() => {
		if (dir) rmSync(dir, { recursive: true, force: true });
	});

	function keyOf(block: Block): string {
		const suffix = block.session.slice(-2).repeat(16);
		return recordingBlockKey("30d", "test", block.session, block.start, block.end, suffix);
	}

	/**
	 * A deployment: R2 in memory with the blocks, DuckDB over the tables (no
	 * console lines where `console` is false), and its player where asked.
	 */
	async function setup(
		blocks: Block[] = [sessionBlock({ maskTextSelector: ".private" }), LIVE_BLOCK, LONG_BLOCK],
		extra: Partial<ApiOptions> & { console?: boolean } = {},
	) {
		const objects = new Map<string, { bytes: Uint8Array; uploaded: number }>();
		for (const block of blocks) {
			objects.set(keyOf(block), {
				bytes: await compressBlock(block.lines ?? block.events.map(line).join("")),
				uploaded: block.uploaded,
			});
		}
		const store: RecordingStore = {
			put: async (key, bytes) => void objects.set(key, { bytes, uploaded: NOW }),
			get: async (key) => objects.get(key)?.bytes ?? null,
			list: async (prefix) =>
				[...objects.entries()]
					.filter(([key]) => key.startsWith(prefix))
					.sort(([a], [b]) => (a < b ? -1 : 1))
					.map(([key, { uploaded }]) => ({ key, uploaded })),
			delete: async (keys) => {
				for (const key of keys) objects.delete(key);
			},
		};
		const recordings: Recordings = {
			store,
			rows: { emit: async () => {} },
			hide: async () => ({}),
		};
		const { console: lines = true, ...more } = extra;
		const engine = new DuckDbEngine({
			tables: {
				...tables,
				session_replay_events: join(dir, "recordings.parquet"),
				...(lines ? { console_logs: join(dir, "console.parquet") } : {}),
			},
		});
		const options: ApiOptions = {
			tokens: new MemoryTokenStore(),
			now: () => NOW,
			engine,
			build: { catalog: LOCAL_CATALOG, dialect: "duckdb" },
			recordings,
			...more,
		};
		const call = async (path: string, token = ADMIN) => {
			const response = await handleApi(
				new Request(`https://example.com${path}`, {
					method: "GET",
					headers: { authorization: `Bearer ${token}` },
				}),
				ENV,
				options,
			);
			if (!response) throw new Error("not an API path");
			const text = await response.text();
			return { status: response.status, text, body: JSON.parse(text) as Body };
		};
		const issue = async (scopes: string[]) => {
			const response = await handleApi(
				new Request("https://example.com/v0/tokens", {
					method: "POST",
					headers: { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" },
					body: JSON.stringify({ label: "t", scopes }),
				}),
				ENV,
				options,
			);
			if (!response) throw new Error("not an API path");
			return ((await response.json()) as { token: string }).token;
		};
		return { call, issue };
	}

	const kinds = (body: Body) => body.entries.map((entry) => entry.kind);

	it("says what happened, in order, each at its offset and time", async () => {
		const { call } = await setup();
		const { status, body, text } = await call(`/v0/recordings/${SESSION}/timeline`);
		expect(status, text).toBe(200);
		expect(v.is(schema.RecordingTimeline, body)).toBe(true);
		expect(body).toMatchObject({
			id: SESSION,
			start_time: new Date(T0).toISOString(),
			end_time: new Date(t(120)).toISOString(),
			recording_duration: 120,
			ongoing: false,
			truncated: false,
		});
		expect(body).not.toHaveProperty("player_url");
		expect(body.entries).toEqual([
			{
				offset: "-0:02",
				time: new Date(t(-2)).toISOString(),
				kind: "page",
				url: "https://shop.example/",
				title: "Shop",
			},
			{
				offset: "0:01",
				time: new Date(t(1)).toISOString(),
				kind: "flag",
				flag: "checkout-v2",
				value: "test",
			},
			{
				offset: "0:03",
				time: new Date(t(3)).toISOString(),
				kind: "console",
				level: "warn",
				message: '"deprecated API"',
			},
			// Two clicks on it, folded.
			{
				offset: "0:05",
				time: new Date(t(5)).toISOString(),
				kind: "click",
				tag: "button",
				text: "Buy now",
				selector: "button#buy",
				count: 2,
				last: "0:06",
			},
			{
				offset: "0:07",
				time: new Date(t(7)).toISOString(),
				kind: "rage_click",
				tag: "button",
				text: "Buy now",
				selector: "button#buy",
			},
			// A field changed: what, never its value.
			{
				offset: "0:20",
				time: new Date(t(20)).toISOString(),
				kind: "change",
				tag: "input",
				selector: 'form#checkout input[name="email"].field',
			},
			{
				offset: "0:21",
				time: new Date(t(21)).toISOString(),
				kind: "submit",
				tag: "form",
				selector: "form#checkout",
			},
			{
				offset: "0:22",
				time: new Date(t(22)).toISOString(),
				kind: "exception",
				type: "TypeError",
				message: "Cannot read properties of undefined (reading 'total')",
				frame: "src/cart.ts:41:7 in addItem",
				issue_id: ISSUE,
			},
			// Stored twice at 0:22, and again at 0:23: one line, twice.
			{
				offset: "0:22",
				time: new Date(t(22)).toISOString(),
				kind: "console",
				level: "error",
				message: '"TypeError: total"',
				count: 2,
				last: "0:23",
			},
			{
				offset: "0:22",
				time: new Date(t(22.4)).toISOString(),
				kind: "network",
				status: 502,
				method: "POST",
				url: "https://shop.example/api/cart",
				ray_id: "8f2a3b4c5d6e7f80-AMS",
				trace_id: "4bf92f3577b34da6a3ce929d0e0e4736",
			},
			{
				offset: "0:22",
				time: new Date(t(22.6)).toISOString(),
				kind: "network",
				status: 0,
				method: "POST",
				url: "https://shop.example/api/track",
			},
			{
				offset: "0:22",
				time: new Date(t(22.8)).toISOString(),
				kind: "network",
				status: 404,
				url: "https://shop.example/assets/chunk-1.js",
			},
			// Masked by the recorder's selector, by its class, and past checking: no text.
			{
				offset: "0:30",
				time: new Date(t(30)).toISOString(),
				kind: "dead_click",
				tag: "div",
				selector: "div.note.private",
			},
			{
				offset: "0:31",
				time: new Date(t(31)).toISOString(),
				kind: "click",
				tag: "span",
				selector: "span.ph-mask",
			},
			{ offset: "0:40", time: new Date(t(40)).toISOString(), kind: "event", event: "signed_up" },
			{ offset: "0:41", time: new Date(t(41)).toISOString(), kind: "event", event: "$identify" },
			{
				offset: "0:45",
				time: new Date(t(45)).toISOString(),
				kind: "click",
				tag: "button",
				selector: "button",
			},
			{
				offset: "0:50",
				time: new Date(t(50)).toISOString(),
				kind: "page",
				url: "https://shop.example/thanks",
				title: "Thanks",
			},
			{
				offset: "2:00",
				time: new Date(t(120)).toISOString(),
				kind: "left",
				url: "https://shop.example/thanks",
			},
		]);
	});

	it("never says a text the recording masked, nor anything typed", async () => {
		const { text } = await (await setup()).call(`/v0/recordings/${SESSION}/timeline`);
		for (const masked of [
			"Account 1234",
			"Card ending 4242",
			"Plain",
			"typed-secret",
			"from the block",
		]) {
			expect(text).not.toContain(masked);
		}
		// Every text masked: `*`, or a rule past checking. Titles too.
		for (const selector of ["*", ".a:not(.b)", "html .private"]) {
			const { body, text: all } = await (
				await setup([sessionBlock({ maskTextSelector: selector })])
			).call(`/v0/recordings/${SESSION}/timeline`);
			expect(all, selector).not.toContain("Buy now");
			expect(
				body.entries.some((entry) => "text" in entry || "title" in entry),
				selector,
			).toBe(false);
			expect(
				body.entries.filter((entry) => entry.kind === "click"),
				selector,
			).toHaveLength(3);
		}
		// A class named by a pattern the timeline does not read masks every text.
		const pattern = await (
			await setup([sessionBlock({ maskTextClass: "/^secret-.*$/" })])
		).call(`/v0/recordings/${SESSION}/timeline`);
		expect(pattern.text).not.toContain("Buy now");
	});

	it("adds the project's masking to the recorder's, and masks every text where it said nothing", async () => {
		const flags = new MemoryFlagStore();
		await flags.changeProjectSettings(
			{ session_recording_masking_config: { maskTextSelector: "div.private" } },
			0,
		);
		const path = `/v0/recordings/${SESSION}/timeline`;
		const { text } = await (await setup([sessionBlock({})], { flags })).call(path);
		expect(text).toContain("Buy now");
		expect(text).not.toContain("Account 1234");
		// The recorder's own classes hold, whatever else is said.
		const unset = await (await setup([sessionBlock({})])).call(path);
		expect(unset.text).toContain("Account 1234");
		expect(unset.text).not.toContain("Card ending 4242");
		// A recorder that said nothing of how it masked, as mobile SDKs say nothing: no text at all.
		const silent = await (await setup([sessionBlock(null)], { flags })).call(path);
		expect(silent.body.entries.some((entry) => "text" in entry || "title" in entry)).toBe(false);
		expect(silent.body.entries).toHaveLength(19);
	});

	it("names where a person watches it, where the deployment has a player", async () => {
		const recordingPage = recordingPageOf("https://auth.example.com/api/auth");
		const { call } = await setup(undefined, recordingPage ? { recordingPage } : {});
		const player = `https://auth.example.com/recordings/${SESSION}?project=test`;
		expect((await call(`/v0/recordings/${SESSION}/timeline`)).body.player_url).toBe(player);
		const { body } = await call(`/v0/recordings/${SESSION}`);
		expect(body.recording).toMatchObject({ id: SESSION, player_url: player });
		expect(recordingPageOf(undefined)).toBeUndefined();
		expect(recordingPageOf("not a url")).toBeUndefined();
	});

	it("leaves out first what the visitor did furthest from a failure, and says what it left out", async () => {
		const { call } = await setup();
		const { body } = await call(`/v0/recordings/${SESSION}/timeline?limit=12`);
		expect(body.entries).toHaveLength(12);
		expect(body.truncated).toBe(true);
		// Of the clicks, changes, flags, events and warnings, only the click beside the dead click stays.
		expect(body.omitted).toEqual({ click: 3, event: 2, flag: 1, console: 1, change: 1 });
		expect(kinds(body)).toEqual([
			"page",
			"rage_click",
			"submit",
			"exception",
			"console",
			"network",
			"network",
			"network",
			"dead_click",
			"click",
			"page",
			"left",
		]);
		// Past every detail, the latest of the rest go, never where the visitor left.
		const few = (await call(`/v0/recordings/${SESSION}/timeline?limit=3`)).body;
		expect(kinds(few)).toEqual(["page", "rage_click", "left"]);
	});

	it("holds its entries to their bytes, and says so", async () => {
		const { body, text } = await (await setup()).call(`/v0/recordings/${LONG}/timeline?limit=1000`);
		const bytes = new TextEncoder().encode(JSON.stringify(body.entries)).length;
		expect(bytes).toBeLessThanOrEqual(MAX_TIMELINE_BYTES);
		expect(body.truncated).toBe(true);
		expect(body.omitted?.console).toBeGreaterThan(0);
		// The first errors stay: the latest go.
		expect(body.entries[1]).toMatchObject({
			kind: "console",
			message: expect.stringContaining("Error 000"),
		});
		expect(text).not.toContain("Error 399");
	});

	it("reads a recording posthog-js made: its pages and console, nothing typed", async () => {
		const { session, blocks, arrived } = POSTHOG_JS;
		const { call } = await setup(blocks, { now: () => arrived + 3_600_000 });
		const { status, body, text } = await call(`/v0/recordings/${session}/timeline`);
		expect(status, text).toBe(200);
		expect(v.is(schema.RecordingTimeline, body)).toBe(true);
		// No page views were sent: its pages are those the recording named, each once. The
		// warning and the error were logged in one millisecond: the table keeps no other order.
		expect(body.entries.map((entry) => [entry.kind, entry.url ?? entry.message])).toEqual([
			["page", "http://localhost:63202/"],
			["console", '"an error"'],
			["console", '"a warning"'],
			["page", "http://localhost:63202/second"],
			["left", "http://localhost:63202/second"],
		]);
		// The word typed, masked as the recorder masked it, is never read.
		expect(text).not.toContain("hello");
		expect(text).not.toContain("*****");
		expect(body.truncated).toBe(false);
	});

	it("says no visitor left while it is still recording", async () => {
		const { body } = await (await setup()).call(`/v0/recordings/${LIVE}/timeline`);
		expect(body.ongoing).toBe(true);
		expect(kinds(body)).toEqual(["page"]);
	});

	it("says what it read only in part: no console lines where the deployment keeps none", async () => {
		const { body } = await (
			await setup(undefined, { console: false })
		).call(`/v0/recordings/${SESSION}/timeline`);
		expect(body.partial).toEqual(["console"]);
		expect(body.truncated).toBe(true);
		expect(kinds(body)).toContain("exception");
		expect(body.entries.some((entry) => entry.kind === "console")).toBe(false);
	});

	it("refuses a limit it does not take, and finds no recording never made", async () => {
		const { call } = await setup();
		for (const limit of ["0", "1001", "ten", "-1"]) {
			const { status, body } = await call(`/v0/recordings/${SESSION}/timeline?limit=${limit}`);
			expect([status, body.attr], limit).toEqual([400, "limit"]);
		}
		expect((await call(`/v0/recordings/${OTHER}/timeline`)).status).toBe(404);
	});

	it("needs session_recording:read", async () => {
		const { call, issue } = await setup();
		const counts = await issue(["query:read", "event:read"]);
		const refused = await call(`/v0/recordings/${SESSION}/timeline`, counts);
		expect([refused.status, refused.body.extra?.scope]).toEqual([403, "session_recording:read"]);
		const agent = await issue(["agent"]);
		expect((await call(`/v0/recordings/${SESSION}/timeline`, agent)).status).toBe(200);
	});

	describe("an error issue's recordings", () => {
		async function withIssue(extra: Partial<ApiOptions> = {}) {
			const issues = memoryIssueStore();
			issues.tables.putIssue({
				id: ISSUE,
				status: "active",
				severity: null,
				name: "TypeError",
				description: "",
				created_at: t(22),
			});
			issues.tables.putFingerprint({
				fingerprint: "fp-total",
				issue_id: ISSUE,
				version: 0,
				first_seen: t(22),
				created_at: t(22),
			});
			const recordingPage = recordingPageOf("https://auth.example.com/api/auth");
			return setup(undefined, {
				issues,
				...(recordingPage ? { recordingPage } : {}),
				...extra,
			});
		}

		it("names the visits that hit it, for a caller who may watch them", async () => {
			const { call, issue } = await withIssue();
			const watcher = await issue(["error_tracking:read", "session_recording:read"]);
			const { status, body, text } = await call(`/v0/error_tracking/issues/${ISSUE}`, watcher);
			expect(status, text).toBe(200);
			expect(v.is(schema.Issue, body)).toBe(true);
			expect(body.recordings).toEqual([
				{
					id: SESSION,
					start_time: new Date(T0).toISOString(),
					recording_duration: 120,
					start_url: "https://shop.example/",
					player_url: `https://auth.example.com/recordings/${SESSION}?project=test`,
				},
			]);
		});

		it("names none for a caller who may not, nor where the deployment records none", async () => {
			const { call, issue } = await withIssue();
			const reader = await issue(["error_tracking:read"]);
			const { body } = await call(`/v0/error_tracking/issues/${ISSUE}`, reader);
			expect(body).not.toHaveProperty("recordings");
			const unrecorded = await withIssue({ recordings: undefined });
			const none = await unrecorded.call(`/v0/error_tracking/issues/${ISSUE}`);
			expect(none.status).toBe(200);
			expect(none.body).not.toHaveProperty("recordings");
		});
	});
});
