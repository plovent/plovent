/**
 * One recording: its summary, its blocks for playback, and its deletion
 * (API.md §5.8, REPLAY.md §5), as PostHog's recordings API answers them
 * (`posthog/session_recordings/session_recording_api.py`, at
 * 6e7cc9fffbd5e1ec4e3aa947adea9de46aa962c2).
 *
 * R2 says which blocks a session has, and when each was written, so every
 * route lists them first: a session without blocks — never recorded,
 * expired, or deleted — is not found, and one with blocks is read from the
 * table only over the days its rows arrived.
 */

import { AnswerError, lateBuilt, recordingsList } from "@plovent/query";
import {
	type DeletePorts,
	deleteRecording,
	normalizeSessionId,
	playback,
	recordingExpiry,
	type SessionBlock,
	sessionBlocks,
	sessionIdProblem,
} from "@plovent/replay";
import { invalid, notFound } from "./errors.ts";
import { rayTerm } from "./issuelifecycle.ts";
import { issueFilter, recordingJson } from "./lists.ts";
import { type Answering, buildOf, engineError, priced } from "./question.ts";

/** What the API is given to reach recordings: R2's blocks, the rows' stream, and hiding. */
export type Recordings = DeletePorts;

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

/** At most this many blocks a request, PostHog's for its own player. */
export const MAX_BLOCKS = 100;

const NOT_FOUND = "Recording not found";

/**
 * Where a person watches a recording, from the auth Worker's issuer
 * (`AUTH_ISSUER`, such as `https://auth.example.com/api/auth`): its player at
 * `/recordings/{session}` on that origin, naming the project, as the approval
 * page names it. None without an issuer, or with one that is no URL.
 */
export function recordingPageOf(
	issuer: string | undefined,
): ((session: string, project: string) => string) | undefined {
	if (!issuer) return undefined;
	let origin: string;
	try {
		origin = new URL(issuer).origin;
	} catch {
		return undefined;
	}
	if (!/^https?:\/\//.test(origin)) return undefined;
	return (session, project) =>
		`${origin}/recordings/${encodeURIComponent(session)}?project=${encodeURIComponent(project)}`;
}

/** How many recordings an issue's answer names (§5.22): enough to watch one, few enough to read. */
export const ISSUE_RECORDINGS = 3;

/** How long before an issue was last seen its recordings are looked for. */
const ISSUE_RECORDINGS_DAYS = 7;

/**
 * The newest recordings of sessions in which an issue occurred (§5.22): the
 * `recordings` question of sessions holding one of its exceptions, those
 * started in the week before it was last seen, newest first. Each named
 * as a model reads it: its session, when it started and for how long, its
 * first page, and where a person watches it.
 */
export async function issueRecordings(
	issue: string,
	lastSeen: number | null,
	answering: Answering,
): Promise<Array<Record<string, unknown>>> {
	const now = answering.now();
	const plan = await lateBuilt(
		(given) =>
			recordingsList(
				{
					window: {
						from: new Date(Math.min(lastSeen ?? now, now) - ISSUE_RECORDINGS_DAYS * DAY_MS),
						to: new Date(now),
					},
					now,
					entities: [{ event: "$exception", filters: issueFilter(issue, answering) }],
					order: "start_time",
					direction: "desc",
					limit: ISSUE_RECORDINGS,
				},
				given,
			),
		buildOf(answering),
		answering.late_index,
	);
	await priced(plan, {}, { max_bytes: answering.maxBytes }, answering);
	let rows: Array<Record<string, unknown>>;
	try {
		const answer = await answering.engine.run(plan);
		if (answering.meter && answer.scanned_bytes) answering.meter.charge(answer.scanned_bytes);
		rows = answer.rows;
	} catch (error) {
		throw engineError(new AnswerError(plan, error));
	}
	return rows.slice(0, ISSUE_RECORDINGS).map((row) => {
		const shown = recordingJson(row, now, answering.player);
		return {
			id: shown.id,
			start_time: shown.start_time,
			recording_duration: shown.recording_duration,
			start_url: shown.start_url,
			...(shown.player_url === undefined ? {} : { player_url: shown.player_url }),
		};
	});
}

/** A session id from a path, as capture keeps it; anything else is no recording. */
export function sessionIdOf(id: string): string {
	if (sessionIdProblem(id) !== null || id === "") throw notFound(NOT_FOUND);
	return normalizeSessionId(id);
}

/** The session's blocks, if it has any to play: recorded, not deleted, not expired. */
export async function playable(
	recordings: Recordings,
	project: string,
	sessionId: string,
	now: number,
): Promise<SessionBlock[]> {
	const { blocks, deleted } = await sessionBlocks(recordings.store, project, sessionId);
	const expiry = recordingExpiry(blocks);
	if (deleted || expiry === null || expiry < now) throw notFound(NOT_FOUND);
	return blocks;
}

/** `GET /v0/recordings/{id}`: the session's summary, as a list's row. */
export async function getRecording(
	id: string,
	recordings: Recordings,
	answering: Answering,
): Promise<Record<string, unknown>> {
	const sessionId = sessionIdOf(id);
	const now = answering.now();
	const blocks = await playable(recordings, answering.project, sessionId, now);
	let start = Number.POSITIVE_INFINITY;
	let first = Number.POSITIVE_INFINITY;
	let last = 0;
	for (const block of blocks) {
		start = Math.min(start, block.start);
		first = Math.min(first, block.uploaded);
		last = Math.max(last, block.uploaded);
	}
	const plan = recordingsList(
		{
			// Its start, give or take a block R2 no longer has.
			window: { from: new Date(start - HOUR_MS), to: new Date(start + HOUR_MS) },
			arrivals: { from: new Date(first - HOUR_MS), to: new Date(last + HOUR_MS) },
			now,
			session_ids: [sessionId],
			order: "start_time",
			direction: "desc",
			limit: 1,
		},
		buildOf(answering),
	);
	let rows: Array<Record<string, unknown>>;
	try {
		const answer = await answering.engine.run(plan);
		if (answering.meter && answer.scanned_bytes) answering.meter.charge(answer.scanned_bytes);
		rows = answer.rows;
	} catch (error) {
		throw engineError(new AnswerError(plan, error));
	}
	// Blocks whose rows have not landed yet, or rows a deletion hid.
	const row = rows[0];
	if (!row) throw notFound(NOT_FOUND);
	return { recording: recordingJson(row, now, answering.player) };
}

/** A blob key: a whole number, as PostHog's are, and not negative. */
function blobKey(text: string): number | null {
	return /^\d{1,9}$/.test(text) ? Number(text) : null;
}

/**
 * `GET /v0/recordings/{id}/snapshots`: PostHog's two steps. Without `source`,
 * the blocks, each a `blob_v2` source; with `source=blob_v2` and a range of
 * them, `start_blob_key` to `end_blob_key` inclusive, their lines: as JSONL,
 * or with `decompress=false` each block as stored behind its length.
 */
export async function recordingSnapshots(
	id: string,
	url: URL,
	recordings: Recordings,
	project: string,
	now: number,
): Promise<Response> {
	const sessionId = sessionIdOf(id);
	const params = url.searchParams;
	const source = params.get("source");
	if (source !== null && source !== "blob_v2") {
		throw invalid("invalid_value", "Invalid source must be one of [blob_v2, None]", "source");
	}
	let range: { from: number; to: number } | null = null;
	let decompress = true;
	if (source === "blob_v2") {
		const start = params.get("start_blob_key");
		const end = params.get("end_blob_key");
		if (!start || !end) {
			throw invalid(
				"missing_field",
				"Must provide both start blob key and end blob key",
				start ? "end_blob_key" : "start_blob_key",
			);
		}
		const from = blobKey(start);
		const to = blobKey(end);
		if (from === null || to === null) {
			throw invalid(
				"invalid_value",
				"Blob keys must be integers",
				from === null ? "start_blob_key" : "end_blob_key",
			);
		}
		if (from > to) {
			throw invalid(
				"invalid_value",
				"start_blob_key must not be after end_blob_key",
				"start_blob_key",
			);
		}
		if (to - from > MAX_BLOCKS) {
			throw invalid(
				"invalid_value",
				`Cannot request more than ${MAX_BLOCKS} blob keys at once`,
				"end_blob_key",
			);
		}
		range = { from, to };
		const asked = params.get("decompress");
		if (asked !== null) {
			if (!["true", "false", "1", "0"].includes(asked.toLowerCase())) {
				throw invalid("invalid_value", "`decompress` is `true` or `false`", "decompress");
			}
			decompress = ["true", "1"].includes(asked.toLowerCase());
		}
	}

	const blocks = await playable(recordings, project, sessionId, now);
	if (!range) {
		return Response.json({
			sources: blocks.map((block, i) => ({
				source: "blob_v2",
				blob_key: String(i),
				start_timestamp: new Date(block.start).toISOString(),
				end_timestamp: new Date(block.end).toISOString(),
			})),
		});
	}
	if (range.to >= blocks.length) throw notFound("Block index out of range");
	const keys = blocks.slice(range.from, range.to + 1).map((block) => block.key);
	return new Response(playback(recordings.store, keys, decompress), {
		headers: {
			"content-type": decompress ? "application/jsonl" : "application/octet-stream",
			"content-disposition": "inline",
			// A block at an index changes only if one older arrives late.
			"cache-control": "private, max-age=3600",
		},
	});
}

/** The rrweb plugin a recording's network requests are in, `@plovent/browser`'s and posthog-js's. */
const NETWORK_PLUGIN = "rrweb/network@1";

/** A request a recording kept, with the Ray ID and trace id that name it at Cloudflare. */
export interface CloudflareRequest {
	url: string;
	method: string | null;
	status: number | null;
	ray_id: string | null;
	trace_id: string | null;
	/** Cloudflare's traces view, where the trace is found by its id; null where the request has none. */
	trace_url: string | null;
	timestamp: string | null;
}

/** A request a recording's network capture kept, as read from its event. */
export interface RecordedRequest {
	url: string;
	method: string | null;
	/** Its response's status, as the page saw it or its timing entry says; null where neither does. */
	status: number | null;
	/** What made it: `fetch`, `xmlhttprequest`, `script`, `img`, …; null where not said. */
	initiator: string | null;
	ray_id: string | null;
	/**
	 * Its W3C trace id: the recording's own (`traceId`, which `@plovent/browser`
	 * keeps), else its recorded `traceparent` header's; null where neither.
	 */
	trace_id: string | null;
	/** Epoch ms: the request's own time, else its event's. */
	at: number | null;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/** A request's `cf-ray`, from its response's headers, whatever their case. */
function rayIdOf(request: Record<string, unknown>): string | undefined {
	const headers = request.responseHeaders;
	if (!isObject(headers)) return undefined;
	for (const [name, value] of Object.entries(headers)) {
		if (name.toLowerCase() === "cf-ray" && typeof value === "string" && value !== "") return value;
	}
	return undefined;
}

/** A trace id, as W3C Trace Context writes one: 32 lowercase hex characters, not all zeros. */
const TRACE_ID = /^(?!0{32}$)[0-9a-f]{32}$/u;

/** A request's trace id: the one the recording kept, else its `traceparent`'s, whatever its case. */
function traceIdOf(request: Record<string, unknown>): string | undefined {
	const kept = request.traceId;
	if (typeof kept === "string" && TRACE_ID.test(kept.toLowerCase())) return kept.toLowerCase();
	const headers = request.requestHeaders;
	if (!isObject(headers)) return undefined;
	for (const [name, value] of Object.entries(headers)) {
		if (name.toLowerCase() !== "traceparent" || typeof value !== "string") continue;
		const id = value.trim().toLowerCase().split("-")[1];
		if (id !== undefined && TRACE_ID.test(id)) return id;
	}
	return undefined;
}

/** The requests in one recorded event, a network plugin's: none for any other event. */
export function requestsOf(event: unknown): RecordedRequest[] {
	if (!isObject(event) || event.type !== 6 || !isObject(event.data)) return [];
	if (event.data.plugin !== NETWORK_PLUGIN || !isObject(event.data.payload)) return [];
	const requests = event.data.payload.requests;
	if (!Array.isArray(requests)) return [];
	const out: RecordedRequest[] = [];
	for (const request of requests) {
		if (!isObject(request)) continue;
		const status = request.responseStatus ?? request.status;
		const at = request.timestamp ?? event.timestamp;
		out.push({
			url: typeof request.name === "string" ? request.name : "",
			method: typeof request.method === "string" ? request.method : null,
			status: typeof status === "number" ? status : null,
			initiator: typeof request.initiatorType === "string" ? request.initiatorType : null,
			ray_id: rayIdOf(request) ?? null,
			trace_id: traceIdOf(request) ?? null,
			at: typeof at === "number" ? at : null,
		});
	}
	return out;
}

/** The requests with a Ray ID or a trace id in one recorded event, a network plugin's. */
function cloudflareRequestsOf(event: unknown, traces: string): CloudflareRequest[] {
	return requestsOf(event).flatMap((request) =>
		request.ray_id === null && request.trace_id === null
			? []
			: [
					{
						url: request.url,
						method: request.method,
						status: request.status,
						ray_id: request.ray_id,
						trace_id: request.trace_id,
						trace_url: request.trace_id === null ? null : traces,
						timestamp: request.at === null ? null : new Date(request.at).toISOString(),
					},
				],
	);
}

/**
 * Each line of a played-back recording, `[windowId, event]`, parsed as it
 * streams; with `wanted`, only the lines it keeps, each tested as text
 * before it is parsed, so a full snapshot no reader needs costs no parse.
 */
export async function* recordedEvents(
	stream: ReadableStream<Uint8Array>,
	wanted?: (line: string) => boolean,
): AsyncGenerator {
	const decoder = new TextDecoder();
	let held = "";
	const reader = stream.getReader();
	for (;;) {
		const { value, done } = await reader.read();
		held += done ? decoder.decode() : decoder.decode(value, { stream: true });
		const lines = held.split("\n");
		held = done ? "" : (lines.pop() ?? "");
		for (const line of lines) {
			if (line.trim() === "" || (wanted && !wanted(line))) continue;
			try {
				const parsed: unknown = JSON.parse(line);
				yield Array.isArray(parsed) ? parsed[1] : parsed;
			} catch {
				// A line that does not read is passed over, as the player passes it.
			}
		}
		if (done) return;
	}
}

/**
 * `GET /v0/recordings/{id}/cloudflare`: where the session's requests are in
 * Cloudflare's logs and traces. The session's id, which `@plovent/worker`
 * sets on each request's span as `session.id`; and each request the
 * recording's network capture kept with its Ray ID (`cf-ray`) or its trace
 * id, failed ones (a 5xx, or no answer) counted, each trace with `traces`,
 * Cloudflare's traces view, to find it in. `search` is what to put in
 * Workers Observability's search: the failed requests' Ray IDs and trace
 * ids, then the session. The first `MAX_BLOCKS` blocks are read;
 * `truncated` says there were more.
 */
export async function recordingCloudflare(
	id: string,
	recordings: Recordings,
	project: string,
	now: number,
	observability: string,
	traces: string,
): Promise<Record<string, unknown>> {
	const sessionId = sessionIdOf(id);
	const blocks = await playable(recordings, project, sessionId, now);
	const keys = blocks.slice(0, MAX_BLOCKS).map((block) => block.key);
	const requests: CloudflareRequest[] = [];
	for await (const event of recordedEvents(playback(recordings.store, keys, true))) {
		requests.push(...cloudflareRequestsOf(event, traces));
	}
	const failed = requests.filter(
		(request) => request.status === null || request.status === 0 || request.status >= 500,
	);
	const terms = failed.flatMap((request) => [
		...(request.ray_id ? [rayTerm(request.ray_id)] : []),
		...(request.trace_id ? [request.trace_id] : []),
	]);
	return {
		"session.id": sessionId,
		requests,
		failed: failed.length,
		search: [...new Set([...terms, sessionId])],
		observability,
		traces,
		truncated: blocks.length > MAX_BLOCKS,
	};
}

/** `DELETE /v0/recordings/{id}`: its rows hidden, its blocks deleted. */
export async function removeRecording(
	id: string,
	recordings: Recordings,
	project: string,
	now: number,
): Promise<Response> {
	const sessionId = sessionIdOf(id);
	const deleted = await deleteRecording(project, sessionId, recordings, now);
	if (!deleted) throw notFound(NOT_FOUND);
	// Irreversible: a line in the log, naming the session and nobody else.
	console.log(
		`recording deleted ${JSON.stringify({ session: sessionId, blocks: deleted.blocks, tombstone: deleted.tombstone, hidden: deleted.hidden })}`,
	);
	return new Response(null, { status: 204 });
}
