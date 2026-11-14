/**
 * A `/s/` request's body, decoded, read as PostHog's capture reads it: each
 * event's shape, the token, the distinct id, the session, the window and the
 * snapshots, refused where capture refuses them and in its order.
 *
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 6e7cc9fffbd5e1ec4e3aa947adea9de46aa962c2: `rust/capture/src/events/recordings.rs`
 * (`RawRecording`, `process_replay_events_inner`) and
 * `rust/capture/src/payload/recordings.rs`.
 *
 * One departure (REPLAY.md §2): capture files a whole request under its
 * first event's session and window. Here each event keeps its own, so an
 * older posthog-js that mixed sessions in one request is filed correctly.
 * An event whose own session id is missing or invalid goes with the first
 * event's, as capture would have filed it.
 */

import { exposuresOf } from "@plovent/schema";
import { invalidToken, parseSentAtQueryParam, parseUuid } from "@plovent/wire-posthog";

/** A request capture refuses: PostHog's status, and its message as the body. */
export class RecordingRequestError extends Error {
	readonly status: 400 | 401;

	constructor(message: string, status: 400 | 401) {
		super(message);
		this.name = "RecordingRequestError";
		this.status = status;
	}
}

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json =>
	value !== null && typeof value === "object" && !Array.isArray(value);

/**
 * Session ids capture takes: at most 70 bytes of ASCII letters, digits and
 * `-`. An empty one passes capture; PostHog's consumer then drops it.
 */
const SESSION_ID = /^[A-Za-z0-9-]{0,70}$/;

const MAX_DISTINCT_ID_CHARS = 200;

/**
 * The request's events, each shaped as capture's deserializer requires: an
 * array of them, or one. A field present with the wrong type refuses the whole
 * request, as serde does; null counts as absent.
 */
export function recordingEvents(body: unknown): Json[] {
	const events = Array.isArray(body) ? body : [body];
	if (events.length === 0) throw new RecordingRequestError("request holds no event", 400);
	for (const event of events) {
		const problem = shapeProblem(event);
		if (problem) throw new RecordingRequestError(`failed to parse request: ${problem}`, 400);
	}
	return events as Json[];
}

function shapeProblem(event: unknown): string | null {
	if (!isObject(event)) return "an event must be an object";
	if (typeof event.event !== "string") return "missing field `event`";
	const optional = (value: unknown, ok: (v: unknown) => boolean) =>
		value === undefined || value === null || ok(value);
	const isString = (v: unknown) => typeof v === "string";
	if (!optional(event.uuid, (v) => typeof v === "string" && parseUuid(v) !== null)) {
		return "invalid type for `uuid`";
	}
	for (const field of ["token", "$token", "api_key", "timestamp"]) {
		if (!optional(event[field], isString)) return `invalid type for \`${field}\``;
	}
	if (!optional(event.offset, (v) => Number.isInteger(v))) return "invalid type for `offset`";
	if (!optional(event.properties, isObject)) return "invalid type for `properties`";
	const properties = isObject(event.properties) ? event.properties : {};
	for (const field of ["$lib", "$lib_version", "token"]) {
		if (!optional(properties[field], isString)) return `invalid type for \`${field}\``;
	}
	for (const field of ["$cookieless_mode", "$ignore_sent_at"]) {
		if (!optional(properties[field], (v) => typeof v === "boolean")) {
			return `invalid type for \`${field}\``;
		}
	}
	return null;
}

const propertiesOf = (event: Json): Json => (isObject(event.properties) ? event.properties : {});

/** The project token: the first event's, at its root or in its properties. */
export function recordingToken(events: readonly Json[]): string {
	const first = events[0] as Json;
	const token = first.token ?? first.$token ?? first.api_key ?? propertiesOf(first).token;
	if (typeof token !== "string") {
		throw new RecordingRequestError("event submitted without an api_key", 401);
	}
	const problem = invalidToken(token);
	if (problem) throw new RecordingRequestError(`API key is not valid: ${problem}`, 401);
	return token;
}

/**
 * An event's distinct id as capture extracts it: at the root, else in its
 * properties; a value not a string as its JSON; NUL as U+FFFD; empty as none;
 * cut to 200 characters.
 */
export function distinctIdOf(event: Json): string | null {
	const root = event.distinct_id ?? event.$distinct_id;
	const value = root ?? propertiesOf(event).distinct_id;
	if (value === undefined || value === null) return null;
	const text = (typeof value === "string" ? value : JSON.stringify(value)).replaceAll("\0", "�");
	if (text === "") return null;
	const chars = [...text];
	return chars.length > MAX_DISTINCT_ID_CHARS
		? chars.slice(0, MAX_DISTINCT_ID_CHARS).join("")
		: text;
}

/** Why capture refuses a `$session_id`, or null for one it takes. */
export function sessionIdProblem(value: unknown): string | null {
	if (value === undefined || value === null) return "replay event submitted without session id";
	if (typeof value !== "string" || !SESSION_ID.test(value)) {
		return "replay event has invalid session id";
	}
	return null;
}

/** A canonical UUID in lower case, PostHog's `normalizeSessionId`; any other id as it is. */
export function normalizeSessionId(id: string): string {
	return /^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$/i.test(id)
		? id.toLowerCase()
		: id;
}

/**
 * The library capture names when an event does not: the user agent's product,
 * when it is one of PostHog's (`posthog-android/3.1` is `posthog-android`),
 * else `web`.
 */
export function libraryFromUserAgent(userAgent: string | null): string {
	const product = (userAgent ?? "").split("/")[0] ?? "";
	return product.includes("posthog") ? product : "web";
}

/**
 * The request's `sent_at`, epoch ms, as capture reads it: the first event's,
 * an ISO string; else `?sent_at=`, or `?_=`, epoch ms after 2020.
 */
export function recordingSentAt(events: readonly Json[], query: URLSearchParams): number | null {
	const sent = events[0]?.sent_at;
	if (typeof sent === "string") {
		const parsed = Date.parse(sent);
		if (!Number.isNaN(parsed)) return parsed;
	}
	return parseSentAtQueryParam(query.get("sent_at")) ?? parseSentAtQueryParam(query.get("_"));
}

/** One session's part of a request. */
export interface SessionSnapshots {
	/** As sent, and normalized as PostHog's consumer normalizes it. */
	sessionId: string;
	distinctId: string;
	/** `$snapshot_source` as sent, if a string; `web` is applied with the summary. */
	snapshotSource: string | null;
	/** `$lib`, else the user agent's PostHog library, else `web`. */
	snapshotLibrary: string;
	/**
	 * The uuid of the first `$snapshot` event carrying this session, if it had
	 * one: posthog-js sends a failed request again with the same uuids, so a
	 * block named by it is written over rather than twice.
	 */
	firstUuid: string | null;
	/** Each snapshot item in request order, with its window id. */
	entries: Array<readonly [windowId: string, item: unknown]>;
	/**
	 * The experiment arms its events say the visitor was served
	 * (`exposuresOf`): the last that names any, as a page's flags change while
	 * it records; null where none does, as posthog-js's never do.
	 */
	exposures?: string | null;
	/**
	 * Items PostHog's consumer would drop: those of an event whose
	 * `$window_id` or `$snapshot_source` is not a string, or whose session id
	 * is empty, which it refuses.
	 */
	dropped: number;
}

/**
 * The snapshots of each session the request carries, in the order sessions
 * first appear. Refused, with capture's status and message: a request whose
 * first event has no distinct id or no valid session id, or any event without
 * `$snapshot_data` an array or an object.
 */
export function readRecordings(
	events: readonly Json[],
	userAgent: string | null,
): SessionSnapshots[] {
	const first = events[0] as Json;
	const firstProperties = propertiesOf(first);

	const requestDistinctId = distinctIdOf(first);
	if (requestDistinctId === null) {
		throw new RecordingRequestError("event submitted without a distinct_id", 400);
	}
	const firstSession = firstProperties.$session_id;
	const problem = sessionIdProblem(firstSession);
	if (problem) throw new RecordingRequestError(problem, 400);

	const lib =
		typeof firstProperties.$lib === "string"
			? firstProperties.$lib
			: libraryFromUserAgent(userAgent);

	const sessions = new Map<string, SessionSnapshots>();
	for (const event of events) {
		const properties = propertiesOf(event);
		const data = properties.$snapshot_data;
		if (data === undefined || data === null || typeof data !== "object") {
			throw new RecordingRequestError("replay event submitted without snapshot data", 400);
		}
		const own = properties.$session_id;
		const rawSession = (sessionIdProblem(own) === null ? own : firstSession) as string;
		const sessionId = normalizeSessionId(rawSession);

		let session = sessions.get(sessionId);
		if (!session) {
			const source = properties.$snapshot_source;
			session = {
				sessionId,
				distinctId: distinctIdOf(event) ?? requestDistinctId,
				snapshotSource: typeof source === "string" ? source : null,
				snapshotLibrary: typeof properties.$lib === "string" ? properties.$lib : lib,
				firstUuid: typeof event.uuid === "string" ? parseUuid(event.uuid) : null,
				entries: [],
				exposures: null,
				dropped: 0,
			};
			sessions.set(sessionId, session);
		}
		session.exposures = exposuresOf(properties) ?? session.exposures ?? null;

		const items = Array.isArray(data) ? data : [data];
		const window = properties.$window_id ?? rawSession;
		const source = properties.$snapshot_source;
		if (
			sessionId === "" ||
			typeof window !== "string" ||
			(source !== undefined && source !== null && typeof source !== "string")
		) {
			session.dropped += items.length;
			continue;
		}
		for (const item of items) session.entries.push([window, item]);
	}
	return [...sessions.values()];
}
