/**
 * The deployment's API, standing in for the real-browser check of the
 * recordings pages (`check.mjs`), under `wrangler dev` beside the auth
 * Worker, never deployed. It answers what the pages and sign-in ask:
 *
 * - `GET /v0`, for the check's token, one issued on the `admin` template
 *   (`ADMIN_TOKEN` itself makes no accounts), which makes the account;
 * - a recording's routes and the recordings question, for the pages' token
 *   alone: checked against the auth Worker's published keys, as the API
 *   checks it (`apps/edge-self/src/recordings-page.ts`).
 *
 * Its recordings are stored as `/s/` stores them and played back as the
 * API plays them (`@plovent/replay`): posthog-js's own recording in Chrome
 * (conformance/session-replay), and one of two windows, each active in turn
 * with a long stretch of nothing between, for the player's windows and its
 * skipping. Its timeline is what the recordings' events say: their pages,
 * clicks and console errors.
 */

import { gzipSync, strFromU8, strToU8 } from "fflate";
import posthogJs from "../../../../conformance/session-replay/posthog-js@1.435.6.json";
import { looksLikeJwt, verifyAccessToken } from "../../../../packages/mcp/src/oauth.ts";
import {
	playback,
	readRecordings,
	recordingEvents,
	recordingSentAt,
	type RecordingRowSink,
	type RecordingStore,
	sessionBlocks,
	storeRecordings,
	type StoredObject,
} from "../../../../packages/replay/src/index.ts";
import type { RecordingRow } from "../../../../packages/schema/src/index.ts";

interface Env {
	/** The auth Worker, for its keys. */
	AUTH: Fetcher;
	AUTH_ISSUER: string;
	MCP_RESOURCE: string;
}

const OWNER_TOKEN = "check-owner-token";
const PROJECT = "default";
/** The two-window recording's session, and the long one's. */
const WINDOWS_SESSION = "0199b2c8-0000-7000-8000-0000000000aa";
const LONG_SESSION = "0199b2c8-0000-7000-8000-0000000000bb";

class Store implements RecordingStore {
	readonly objects = new Map<string, Uint8Array>();
	async put(key: string, bytes: Uint8Array) {
		this.objects.set(key, bytes);
	}
	async get(key: string) {
		return this.objects.get(key) ?? null;
	}
	async list(prefix: string): Promise<StoredObject[]> {
		return [...this.objects.keys()]
			.filter((key) => key.startsWith(prefix))
			.sort()
			.map((key) => ({ key, uploaded: 0 }));
	}
	async delete(keys: readonly string[]) {
		for (const key of keys) this.objects.delete(key);
	}
}

class Rows implements RecordingRowSink {
	readonly rows: RecordingRow[] = [];
	async emit(rows: readonly RecordingRow[]) {
		this.rows.push(...rows);
	}
}

const store = new Store();
const rows = new Rows();
/** Every recorded event, by session, for the timeline. */
const recorded = new Map<string, Array<Record<string, unknown>>>();

async function gunzipText(bytes: Uint8Array): Promise<string> {
	const stream = new Blob([bytes as Uint8Array<ArrayBuffer>])
		.stream()
		.pipeThrough(new DecompressionStream("gzip"));
	return new Response(stream).text();
}

/** A `/s/` request's events stored as capture stores them. */
async function store1(body: unknown, at: number, query = "", userAgent: string | null = null) {
	const events = recordingEvents(body);
	const sessions = readRecordings(events, userAgent);
	for (const session of sessions) {
		const list = recorded.get(session.sessionId) ?? [];
		list.push(...session.entries.map(([, item]) => item as Record<string, unknown>));
		recorded.set(session.sessionId, list);
	}
	await storeRecordings(
		{
			projectId: PROJECT,
			personIdOf: async (distinctId) => `person-${distinctId}`,
			settings: { retention: "30d", console_logs: true },
			sessions,
			now: at,
			sentAt: recordingSentAt(events, new URLSearchParams(query)),
		},
		{ store, rows },
	);
}

/** Two windows, each with its own page, active one after the other, and 30 s of nothing between. */
function twoWindows(at: number) {
	const page = (text: string, id: number) => ({
		type: 0,
		id: 1,
		childNodes: [
			{
				type: 2,
				id: 2,
				tagName: "html",
				attributes: {},
				childNodes: [
					{ type: 2, id: 3, tagName: "head", attributes: {}, childNodes: [] },
					{
						type: 2,
						id: 4,
						tagName: "body",
						attributes: { style: "font: 48px system-ui; padding: 40px" },
						childNodes: [{ type: 3, id, textContent: text }],
					},
				],
			},
		],
	});
	const moves = (from: number, count: number) =>
		Array.from({ length: count }, (_, i) => ({
			type: 3,
			timestamp: from + i * 500,
			data: { source: 1, positions: [{ x: 100 + i * 10, y: 100, id: 4, timeOffset: 0 }] },
		}));
	const window = (id: string, text: string, from: number, active: number[]) => ({
		event: "$snapshot",
		properties: {
			distinct_id: "visitor-1",
			$session_id: WINDOWS_SESSION,
			$window_id: id,
			$lib: "plovent-browser",
			$snapshot_data: [
				{
					type: 4,
					timestamp: from,
					data: { href: `https://shop.example/${text}`, width: 800, height: 600 },
				},
				{
					type: 2,
					timestamp: from + 1,
					data: { node: page(text, 5), initialOffset: { top: 0, left: 0 } },
				},
				...active.flatMap((start) => moves(start, 6)),
			],
		},
	});
	return [
		window("0199b2c8-0000-7000-8000-0000000000a1", "Window A", at, [at + 100]),
		window("0199b2c8-0000-7000-8000-0000000000a2", "Window B", at + 4000, [at + 4100, at + 40_000]),
	];
}

/** A field as the recorders compress it: its JSON gzipped, as latin1 text. */
const compressed = (value: unknown) => strFromU8(gzipSync(strToU8(JSON.stringify(value))), true);

/**
 * A long recording, as a page busy for most of an hour sends it: a request
 * every 20 s, each its own block of 400 events — the pointer and text
 * changing, the mutations compressed as the recorders compress them — and a
 * full snapshot of 3,000 nodes every 15 blocks. About 12 MB of events.
 */
function* longRecording(at: number) {
	const NODES = 3000;
	const full = (timestamp: number) => ({
		type: 2,
		timestamp,
		cv: "2024-10",
		data: compressed({
			node: {
				type: 0,
				id: 1,
				childNodes: [
					{
						type: 2,
						id: 2,
						tagName: "html",
						attributes: {},
						childNodes: [
							{
								type: 2,
								id: 3,
								tagName: "body",
								attributes: {},
								childNodes: Array.from({ length: NODES }, (_, i) => ({
									type: 2,
									id: 10 + i * 2,
									tagName: "p",
									attributes: { class: `row row-${i % 7}` },
									childNodes: [{ type: 3, id: 11 + i * 2, textContent: `Row ${i} of a long page` }],
								})),
							},
						],
					},
				],
			},
			initialOffset: { top: 0, left: 0 },
		}),
	});
	for (let block = 0; block < 150; block++) {
		const from = at + block * 20_000;
		const events: unknown[] = [];
		if (block % 15 === 0) {
			events.push({
				type: 4,
				timestamp: from,
				data: { href: "https://shop.example/long", width: 1280, height: 800 },
			});
			events.push(full(from + 1));
		}
		for (let i = 0; i < 400; i++) {
			const timestamp = from + 10 + i * 49;
			events.push(
				i % 2 === 0
					? {
							type: 3,
							timestamp,
							data: { source: 1, positions: [{ x: i % 800, y: 200, id: 3, timeOffset: 0 }] },
						}
					: {
							type: 3,
							timestamp,
							cv: "2024-10",
							data: {
								source: 0,
								texts: compressed([
									{
										id: 11 + ((block * 400 + i) % NODES) * 2,
										value: `Row changed at ${timestamp}`,
									},
								]),
								attributes: compressed([]),
								removes: compressed([]),
								adds: compressed([]),
							},
						},
			);
		}
		yield {
			at: from + 20_000,
			body: [
				{
					event: "$snapshot",
					properties: {
						distinct_id: "visitor-2",
						$session_id: LONG_SESSION,
						$window_id: "0199b2c8-0000-7000-8000-0000000000b1",
						$lib: "plovent-browser",
						$snapshot_data: events,
					},
				},
			],
		};
	}
}

let loaded: Promise<void> | undefined;
function load(): Promise<void> {
	loaded ??= (async () => {
		const requests = (
			posthogJs as {
				requests: Array<{
					at: number;
					query: string;
					headers: Record<string, string>;
					body: string;
				}>;
			}
		).requests;
		for (const request of requests) {
			const bytes = Uint8Array.from(atob(request.body), (c) => c.charCodeAt(0));
			const text =
				bytes[0] === 0x1f && bytes[1] === 0x8b
					? await gunzipText(bytes)
					: new TextDecoder().decode(bytes);
			await store1(
				JSON.parse(text),
				request.at,
				request.query,
				request.headers["user-agent"] ?? null,
			);
		}
		const at = Date.now() - 3_600_000;
		for (const window of twoWindows(at)) await store1([window], at + 60_000);
		for (const request of longRecording(Date.now() - 5 * 3_600_000))
			await store1(request.body, request.at);
	})();
	return loaded;
}

/** Whether a request is the recordings pages', its token theirs and verified against the auth Worker's keys. */
async function fromThePages(request: Request, env: Env): Promise<boolean> {
	const bearer = /^Bearer\s+(\S+)$/i.exec(request.headers.get("authorization") ?? "")?.[1];
	if (!bearer || !looksLikeJwt(bearer)) return false;
	const claims = await verifyAccessToken(bearer, {
		resource: new URL("/v0/recordings", env.MCP_RESOURCE).toString(),
		issuer: env.AUTH_ISSUER,
		keys: async () => (await env.AUTH.fetch(`${env.AUTH_ISSUER}/jwks`)).json(),
		scopes: [],
	});
	return (
		Boolean(claims?.sub) &&
		claims?.purpose === "recordings" &&
		String(claims.scope ?? "")
			.split(" ")
			.includes("session_recording:read")
	);
}

/** A session's summary, as `GET /v0/recordings/{id}` answers it, from its rows. */
function summaryOf(session: string) {
	const mine = rows.rows.filter((row) => row.session_id === session);
	if (mine.length === 0) return null;
	const sum = (key: keyof RecordingRow) => mine.reduce((total, row) => total + Number(row[key]), 0);
	const start = Math.min(...mine.map((row) => row.first_timestamp));
	const end = Math.max(...mine.map((row) => row.last_timestamp));
	return {
		id: session,
		distinct_id: mine[0]?.distinct_id,
		start_time: new Date(start).toISOString(),
		end_time: new Date(end).toISOString(),
		recording_duration: Math.round((end - start) / 1000),
		click_count: sum("click_count"),
		console_error_count: sum("console_error_count"),
		start_url: mine[0]?.first_url ?? null,
		snapshot_source: mine[0]?.snapshot_source ?? "web",
		ongoing: false,
	};
}

/** What the session's events say happened: its pages, clicks and console errors. */
function timelineOf(session: string) {
	const out: Array<{ time: string; kind: string } & Record<string, unknown>> = [];
	for (const event of recorded.get(session) ?? []) {
		const at = new Date(event.timestamp as number).toISOString();
		const data = (event.data ?? {}) as Record<string, unknown>;
		if (event.type === 4) out.push({ time: at, kind: "page", url: String(data.href ?? "") });
		if (event.type === 3 && data.source === 2 && data.type === 2) {
			out.push({ time: at, kind: "click", tag: "button", text: `node ${String(data.id)}` });
		}
		const payload = data.payload as { level?: string; payload?: string[] } | undefined;
		if (event.type === 6 && data.plugin === "rrweb/console@1" && payload?.level === "error") {
			const message = (payload.payload ?? []).join(" ");
			out.push({ time: at, kind: "console", level: "error", message });
			// What the site's own SDK would have sent of it, which the recording alone does not hold.
			out.push({ time: at, kind: "exception", type: "Error", message, issue_id: "issue-1" });
			out.push({ time: at, kind: "flag", flag: "new-checkout", value: true });
		}
	}
	return out;
}

export default {
	async fetch(request: Request, env: Env): Promise<Response> {
		const url = new URL(request.url);
		await load();
		if (url.pathname === "/v0") {
			return request.headers.get("authorization") === `Bearer ${OWNER_TOKEN}`
				? Response.json({
						project: { id: PROJECT },
						token: {
							id: "tok_check",
							label: "the check's owner",
							scopes: ["*"],
							projects: ["*"],
							template: "admin",
							limited: false,
						},
					})
				: Response.json({ code: "unauthorized" }, { status: 401 });
		}
		if (!url.pathname.startsWith("/v0/recordings/") && url.pathname !== "/v0/query") {
			return new Response(null, { status: 404 });
		}
		if (!(await fromThePages(request, env))) {
			return Response.json({ detail: "not the recordings pages' token" }, { status: 401 });
		}
		if (url.pathname === "/v0/query") {
			const sessions = [...new Set(rows.rows.map((row) => row.session_id))];
			const recordings = sessions
				.map(summaryOf)
				.sort((a, b) => (b?.start_time ?? "").localeCompare(a?.start_time ?? ""));
			return Response.json({
				kind: "recordings",
				results: { recordings, next_cursor: null },
				meta: {},
			});
		}
		const [, , , session = "", what] = url.pathname.split("/");
		const { blocks } = await sessionBlocks(store, PROJECT, session);
		if (blocks.length === 0)
			return Response.json({ detail: "Recording not found" }, { status: 404 });
		if (what === "timeline") return Response.json({ entries: timelineOf(session) });
		if (what === "cloudflare") {
			return Response.json({
				"session.id": session,
				requests: [],
				traces: "https://dash.cloudflare.com/0123456789abcdef0123456789abcdef/observability/traces",
			});
		}
		if (what === undefined) {
			const summary = summaryOf(session);
			return summary
				? Response.json({ recording: summary })
				: Response.json({ detail: "Recording not found" }, { status: 404 });
		}
		if (url.searchParams.get("source") !== "blob_v2") {
			return Response.json({
				sources: blocks.map((block, i) => ({
					source: "blob_v2",
					blob_key: String(i),
					start_timestamp: new Date(block.start).toISOString(),
					end_timestamp: new Date(block.end).toISOString(),
				})),
			});
		}
		const from = Number(url.searchParams.get("start_blob_key"));
		const to = Number(url.searchParams.get("end_blob_key"));
		const keys = blocks.slice(from, to + 1).map((block) => block.key);
		const decompress = url.searchParams.get("decompress") !== "false";
		return new Response(playback(store, keys, decompress), {
			headers: { "content-type": decompress ? "application/jsonl" : "application/octet-stream" },
		});
	},
};
