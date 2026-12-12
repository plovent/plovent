/**
 * PostHog's Capture V1 protocol: `POST /i/v1/analytics/events`.
 *
 * The protocol PostHog built to leave its first one's accidents behind: one
 * endpoint, one body shape, the token in `Authorization: Bearer`, compression
 * declared in `Content-Encoding`, and a uuid, distinct id and RFC 3339
 * timestamp required on every event. And one thing the first protocol could
 * not do: the answer is per event, so an SDK sends again only what did not
 * land. posthog-node, posthog-python, posthog-go and posthog-rs speak it behind
 * an opt-in; PostHog's next browser client speaks nothing else.
 *
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 5a40956369fb2eac8ff4c1569416c9c94715322f, rust/capture/src/v1/:
 *
 *   context.rs               the required headers, and what each must be
 *   util.rs                  body limits and decompression
 *   error.rs                 error tags, statuses and bodies
 *   analytics/types.rs       the batch, per-event options, and what reaches
 *                            ingestion — the fields v1 moves out of properties
 *                            go back in
 *   analytics/process.rs     batch and event validation, known-bad distinct ids
 *   analytics/response.rs    the per-event response
 *   analytics/constants.rs   limits and the known-bad distinct ids
 *
 * and brought up to date: the AI endpoint's drops as of commit
 * 32e0679b710122a757add9471be29002d32b993c, and the options as PostHog PR
 * #108097 reads them, at its head 42b68385d121ee2dc2ad6bbfd1eb242445ad79f7.
 * That PR is open, so this is ahead of its merge: the project keeps to
 * PostHog's latest, work in progress included.
 *
 * Not ported: PostHog's own machinery — its rate limiters, overflow routing,
 * event restrictions, AI lanes and gateway provenance, and historical
 * rerouting. Cookieless hashing is ingest's, for every protocol
 * (`@plovent/cookieless`, API.md §5.46): this sets `$cookieless_mode` from
 * the event's option, for it to read.
 *
 * ## Where this differs, and why
 *
 * - **A zstd frame may ask for a window of 16 MiB, not 128.** The decoder sets
 *   the window aside before it inflates anything, and a Worker has 128 MB.
 *   PostHog's SDKs ask for 8 MiB at most (see limits.ts).
 * - **A body may be 10 MiB, not 50, and 14 on the AI endpoint.** A Worker has
 *   128 MB, and a parsed body takes several times its size. PostHog's browser
 *   client keeps its batches under 5 MiB, and posthog-python its analytics
 *   batches under 6. Its AI batches reach 13 MiB, and PostHog sized its own
 *   AI endpoint for them, since posthog-python drops a batch refused with 413.
 */

import { isAiEvent } from "./ai.ts";
import { AI_LIMITS, type DecodeLimits, MAX_BATCH_EVENTS, tooManyEvents } from "./decode.ts";
import { inflateCapped, readBody } from "./limits.ts";
import { WireDecodeError, type WireEvent } from "./types.ts";

/**
 * The analytics endpoint, with and without its trailing slash: PostHog's
 * `/i/v1/analytics/events`, and `/i/v1/b`, the same endpoint under a name no
 * blocker's list holds, where `@plovent/browser` sends. EasyPrivacy blocks
 * any address holding `/analytics/event`, a site's own first-party path too.
 */
export const V1_PATHS: ReadonlySet<string> = new Set([
	"/i/v1/analytics/events",
	"/i/v1/analytics/events/",
	"/i/v1/b",
	"/i/v1/b/",
]);

/**
 * The AI endpoint: the same protocol and handler, taking AI events only. It is
 * where PostHog's server already accepts v1 AI traffic, though no SDK sends
 * there yet: posthog-node keeps `$ai_*` events on the first protocol, in V1
 * mode too, "until AI v1 is designed", on a queue of their own so that moving
 * them needs no re-plumbing; posthog-python sends them to `/i/v0/ai/batch/`.
 */
export const V1_AI_PATHS: ReadonlySet<string> = new Set(["/i/v1/ai/events", "/i/v1/ai/events/"]);

/**
 * On the AI endpoint, every event that is not an AI event — whose name does
 * not start with `$ai_` (ai.ts) — is dropped with PostHog's `misrouted_event`,
 * and the rest of the batch goes through. PostHog's `drop_non_ai_events` in
 * analytics/process.rs, as PR #103267 left it: it decides by
 * `CAPTURE_AI_LANE_PREDICATE`, which is its prefix mode here. An event already
 * dropped keeps its own reason, as validation runs first there too.
 */
export function onlyAiEvents(events: V1Event[]): V1Event[] {
	return events.map((event) =>
		event.wire && !isAiEvent(event.wire)
			? {
					...event,
					outcome: { result: "drop", details: "misrouted_event" },
					wire: null,
					personless: false,
				}
			: event,
	);
}

export const POSTHOG_SDK_INFO = "PostHog-Sdk-Info";
export const POSTHOG_ATTEMPT = "PostHog-Attempt";
export const POSTHOG_REQUEST_ID = "PostHog-Request-Id";
export const POSTHOG_REQUEST_TIMESTAMP = "PostHog-Request-Timestamp";

const REQUIRED_HEADERS = [
	POSTHOG_SDK_INFO,
	POSTHOG_ATTEMPT,
	POSTHOG_REQUEST_ID,
	POSTHOG_REQUEST_TIMESTAMP,
	"content-type",
	"user-agent",
];

/**
 * PostHog's four. The web's `DecompressionStream` inflates gzip and deflate;
 * brotli and zstd, which it does not take, `node:zlib` does (limits.ts).
 */
const SUPPORTED_ENCODINGS: ReadonlySet<string> = new Set(["gzip", "deflate", "br", "zstd"]);

/** How much a request to the analytics endpoint may carry, as sent and inflated. */
export const V1_LIMITS: DecodeLimits = { body: 10 * 1024 * 1024, decoded: 10 * 1024 * 1024 };

/** The AI endpoint's: as much as posthog-python's AI batches, which reach 13 MiB. */
export const V1_AI_LIMITS: DecodeLimits = AI_LIMITS;
const MAX_EVENT_NAME_BYTES = 200;
const MAX_DISTINCT_ID_BYTES = 200;
const MAX_SDK_INFO_LENGTH = 200;
const MAX_TOKEN_LENGTH = 64;

/**
 * Distinct ids that mean an SDK or integration bug. An event with one is kept,
 * but processed without a person: merging on "null" would fuse strangers.
 * Compared case-insensitively.
 */
const ILLEGAL_DISTINCT_IDS: ReadonlySet<string> = new Set([
	"0",
	"00000000-0000-0000-0000-000000000000",
	"[object object]",
	"anonymous",
	"anonymous-user",
	"backend",
	"distinct_id",
	"distinctid",
	"email",
	"false",
	"guest",
	"id",
	"nan",
	"none",
	"not_authenticated",
	"null",
	"system",
	"true",
	"undefined",
	"user",
]);

/** PostHog's per-event results. */
export type V1Result = "ok" | "drop" | "warning" | "retry";

export interface V1Outcome {
	result: V1Result;
	/** Why, as PostHog tags it: `distinct_id_too_large`, `not_persisted` … */
	details?: string;
}

/** A failure of the whole request: its status, PostHog's tag and a description. */
export class V1Error extends Error {
	readonly tag: string;
	readonly status: number;
	readonly description: string;
	/** Seconds the SDK should wait, where they are known: a rate limit's window. */
	readonly retryAfter: number | undefined;

	constructor(
		tag: string,
		status: number,
		message: string,
		description = message,
		retryAfter?: number,
	) {
		super(message);
		this.name = "V1Error";
		this.tag = tag;
		this.status = status;
		this.description = description;
		this.retryAfter = retryAfter;
	}

	/** The failures worth trying again, and so the ones PostHog sends Retry-After with. */
	get retryable(): boolean {
		return this.status === 408 || this.status >= 500;
	}
}

/** Everything the request's headers establish. */
export interface V1Context {
	token: string;
	/** Canonical: lowercase and hyphenated. */
	requestId: string;
	attempt: number;
	/** `PostHog-Request-Timestamp`, epoch ms: when the SDK sent this attempt. */
	sentAt: number;
	userAgent: string;
	sdkInfo: string;
	encoding: "gzip" | "deflate" | "br" | "zstd" | null;
}

/** PostHog's `RequestContext::new`: authorization first, then every other header. */
export function readV1Context(headers: Headers): V1Context {
	const authorization = headers.get("authorization");
	if (authorization === null) {
		throw new V1Error("missing_authorization", 401, "missing Authorization header");
	}

	const missing = REQUIRED_HEADERS.filter((name) => headers.get(name) === null);
	if (missing.length > 0) {
		throw new V1Error(
			"missing_required_headers",
			400,
			`request is missing required headers: ${JSON.stringify(missing)}`,
		);
	}

	// RFC 6750: the scheme is case-insensitive.
	if (authorization.length <= 7 || authorization.slice(0, 7).toLowerCase() !== "bearer ") {
		throw invalidHeader("Authorization must use Bearer scheme");
	}
	const token = authorization.slice(7).trim();
	const tokenProblem = invalidToken(token);
	if (tokenProblem) {
		throw new V1Error(
			"invalid_api_token",
			401,
			`API token is not valid: ${tokenProblem}`,
			"The provided API token is not valid.",
		);
	}

	const contentType = headers.get("content-type") as string;
	const mime = (contentType.split(";")[0] ?? "").trim().toLowerCase();
	if (mime !== "application/json") {
		throw new V1Error("unsupported_content_type", 415, `unsupported content type: ${contentType}`);
	}

	const rawEncoding = headers.get("content-encoding");
	let encoding: V1Context["encoding"] = null;
	if (rawEncoding !== null) {
		const lowered = rawEncoding.toLowerCase();
		if (!SUPPORTED_ENCODINGS.has(lowered)) {
			throw new V1Error(
				"unsupported_encoding",
				415,
				`unsupported content encoding: ${rawEncoding}`,
			);
		}
		encoding = lowered as V1Context["encoding"];
	}

	const rawRequestId = headers.get(POSTHOG_REQUEST_ID) as string;
	const requestId = parseUuid(rawRequestId);
	if (requestId === null) {
		throw invalidHeader(`${POSTHOG_REQUEST_ID} is not a valid UUID: ${rawRequestId}`);
	}

	const rawAttempt = headers.get(POSTHOG_ATTEMPT) as string;
	const attempt = /^\d+$/.test(rawAttempt) ? Number(rawAttempt) : Number.NaN;
	if (!Number.isSafeInteger(attempt) || attempt < 1 || attempt > 0xffffffff) {
		throw invalidHeader(`${POSTHOG_ATTEMPT} must be a positive integer: ${rawAttempt}`);
	}

	const rawTimestamp = headers.get(POSTHOG_REQUEST_TIMESTAMP) as string;
	const sentAt = parseRfc3339(rawTimestamp);
	if (sentAt === null) {
		throw invalidHeader(`${POSTHOG_REQUEST_TIMESTAMP} is not valid RFC 3339: ${rawTimestamp}`);
	}

	return {
		token,
		requestId,
		attempt,
		sentAt,
		userAgent: headers.get("user-agent") as string,
		sdkInfo: headers.get(POSTHOG_SDK_INFO) as string,
		encoding,
	};
}

/**
 * `PostHog-Sdk-Info` as `$lib` and `$lib_version`: `<name>/<version>`, split
 * at the last slash. Null when unusable, in which case nothing is injected.
 */
export function sdkLibAndVersion(sdkInfo: string): { lib: string; version: string } | null {
	if (sdkInfo.length > MAX_SDK_INFO_LENGTH) return null;
	const slash = sdkInfo.lastIndexOf("/");
	if (slash < 0) return null;
	const lib = sdkInfo.slice(0, slash).trim();
	const version = sdkInfo.slice(slash + 1).trim();
	return lib && version ? { lib, version } : null;
}

/** One event of the batch, validated. */
export interface V1Event {
	/** Canonical: lowercase and hyphenated. The key of its result. */
	uuid: string;
	/** `ok`, perhaps with details, or `drop` with the reason. */
	outcome: V1Outcome;
	/** For an event kept: as the ingest pipeline takes it. */
	wire: WireEvent | null;
	/** Kept, but to be processed without a person: a known-bad distinct id. */
	personless: boolean;
}

export interface V1Batch {
	events: V1Event[];
	/** Every kept event's distinct id that must go without a person. */
	personless: ReadonlySet<string>;
	/** The body as received, for metering. */
	bytes: number;
}

/** Reads, inflates, parses and validates the body. Throws `V1Error` for the whole request. */
export async function readV1Batch(
	request: Request,
	context: V1Context,
	limits: DecodeLimits = V1_LIMITS,
): Promise<V1Batch> {
	const raw = await limited(() => readBody(request, limits.body));
	if (raw.length === 0) throw new V1Error("empty_body", 400, "request body is empty");

	const bytes = await limited(() => inflate(raw, context.encoding, limits.decoded));
	let json: unknown;
	try {
		json = JSON.parse(new TextDecoder().decode(bytes));
	} catch (error) {
		throw parsingError(String(error));
	}

	const batch = parseBatch(json);
	if (batch.batch.length === 0) throw new V1Error("empty_batch", 400, "request batch is empty");
	if (batch.batch.length > MAX_BATCH_EVENTS) {
		throw new V1Error(
			"payload_too_large",
			413,
			`payload too large: ${tooManyEvents(batch.batch.length).message}`,
		);
	}
	if (parseRfc3339(batch.created_at) === null) {
		throw new V1Error(
			"invalid_batch",
			400,
			`invalid batch: created_at is not valid RFC 3339: ${batch.created_at}`,
		);
	}

	const sdk = sdkLibAndVersion(context.sdkInfo);
	const seen = new Set<string>();
	const personless = new Set<string>();
	const events: V1Event[] = [];
	for (const event of batch.batch) {
		// Any bad uuid fails the whole batch: without one, a result has no key.
		if (event.uuid === "")
			throw new V1Error("missing_event_uuid", 400, "event submitted without a uuid");
		const uuid = parseUuid(event.uuid);
		if (uuid === null) {
			throw new V1Error("invalid_event_uuid", 400, `event uuid is not valid: ${event.uuid}`);
		}
		if (seen.has(uuid)) {
			throw new V1Error("duplicate_event_uuid", 400, `duplicate event uuid: ${event.uuid}`);
		}
		seen.add(uuid);

		const problem = eventProblem(event);
		if (problem) {
			events.push({
				uuid,
				outcome: { result: "drop", details: problem },
				wire: null,
				personless: false,
			});
			continue;
		}
		const read = readOptions(event.options, event.distinct_id);
		if ("drop" in read) {
			events.push({
				uuid,
				outcome: { result: "drop", details: read.drop },
				wire: null,
				personless: false,
			});
			continue;
		}
		const { options } = read;

		const illegal = ILLEGAL_DISTINCT_IDS.has(event.distinct_id.toLowerCase());
		if (illegal) personless.add(event.distinct_id);
		events.push({
			uuid,
			outcome: illegal ? { result: "ok", details: "person_processing_disabled" } : { result: "ok" },
			wire: toWireEvent(event, uuid, options, sdk),
			personless: illegal,
		});
	}
	return { events, personless, bytes: raw.length };
}

/**
 * The answer to a batch: 200, and a result for every event keyed by its uuid,
 * in the order sent. `Retry-After` when any event is to be sent again.
 */
export function v1Response(
	request: Request,
	events: ReadonlyArray<{ uuid: string; outcome: V1Outcome }>,
): Response {
	const results: Record<string, V1Outcome> = {};
	let retry = false;
	for (const { uuid, outcome } of events) {
		results[uuid] = outcome.details
			? { result: outcome.result, details: outcome.details }
			: { result: outcome.result };
		if (outcome.result === "retry") retry = true;
	}
	return new Response(JSON.stringify({ results }), {
		status: 200,
		headers: {
			"content-type": "application/json",
			...(retry ? { "retry-after": RETRY_AFTER_SECONDS } : {}),
			...commonHeaders(request),
		},
	});
}

/** A failed request, with PostHog's error body. */
export function v1ErrorResponse(request: Request, error: V1Error): Response {
	return new Response(
		JSON.stringify({
			error: error.tag,
			error_description: error.description,
			error_uri: "https://posthog.com/docs/api",
		}),
		{
			status: error.status,
			headers: {
				"content-type": "application/json",
				...(error.retryAfter !== undefined
					? { "retry-after": String(error.retryAfter) }
					: error.retryable
						? { "retry-after": RETRY_AFTER_SECONDS }
						: {}),
				...commonHeaders(request),
			},
		},
	);
}

/** CORS preflight: POST only, any headers the browser asks for. */
export function v1Preflight(request: Request): Response {
	return new Response(null, { status: 204, headers: v1Cors(request) });
}

/** PostHog's is one second. */
const RETRY_AFTER_SECONDS = "1";

/** Every v1 response: CORS, and the request id echoed back as PostHog echoes it. */
function commonHeaders(request: Request): Record<string, string> {
	const requestId = request.headers.get(POSTHOG_REQUEST_ID);
	return { ...v1Cors(request), ...(requestId ? { [POSTHOG_REQUEST_ID]: requestId } : {}) };
}

/**
 * PostHog's v1 CORS: the origin and requested headers mirrored, credentials
 * allowed, POST only. Unlike PostHog, `Retry-After` and the request id are
 * exposed, so a browser client can actually read them.
 */
function v1Cors(request: Request): Record<string, string> {
	const origin = request.headers.get("origin");
	const requested = request.headers.get("access-control-request-headers");
	return {
		"access-control-allow-origin": origin ?? "*",
		...(origin ? { "access-control-allow-credentials": "true", vary: "Origin" } : {}),
		"access-control-allow-methods": "POST, OPTIONS",
		...(requested ? { "access-control-allow-headers": requested } : {}),
		"access-control-expose-headers": `Retry-After, ${POSTHOG_REQUEST_ID}`,
		"access-control-max-age": "86400",
	};
}

/** An event as it parses: PostHog's serde model, before validation. */
interface ParsedEvent {
	event: string;
	uuid: string;
	distinct_id: string;
	timestamp: string;
	session_id: string | null;
	window_id: string | null;
	options: unknown;
	properties: unknown;
}

/**
 * The batch as PostHog's serde model reads it. A missing or mistyped required
 * field fails the whole request, as a deserialization error would; `uuid` and
 * `distinct_id` are trimmed as they are read.
 *
 * `historical_migration` and `capture_internal` are left unread: PostHog
 * reroutes a historical batch and redacts the IP of its own internal sends,
 * and this port does neither. PR #108097 reads both as leniently as an option,
 * an unreadable value meaning not set, so no value of either fails a batch
 * there any more, and none does here.
 */
function parseBatch(json: unknown): { created_at: string; batch: ParsedEvent[] } {
	if (!isRecord(json)) throw parsingError("batch is not an object");
	if (typeof json.created_at !== "string") throw parsingError("missing field `created_at`");
	if (!Array.isArray(json.batch)) throw parsingError("missing field `batch`");
	return {
		created_at: json.created_at,
		batch: json.batch.map((event, index) => {
			if (!isRecord(event)) throw parsingError(`batch[${index}] is not an object`);
			for (const field of ["event", "uuid", "distinct_id", "timestamp"] as const) {
				if (typeof event[field] !== "string") {
					throw parsingError(`batch[${index}]: missing or invalid field \`${field}\``);
				}
			}
			for (const field of ["session_id", "window_id"] as const) {
				const value = event[field];
				if (value !== undefined && value !== null && typeof value !== "string") {
					throw parsingError(`batch[${index}]: invalid field \`${field}\``);
				}
			}
			return {
				event: event.event as string,
				uuid: (event.uuid as string).trim(),
				distinct_id: (event.distinct_id as string).trim(),
				timestamp: event.timestamp as string,
				session_id: (event.session_id as string | null | undefined) ?? null,
				window_id: (event.window_id as string | null | undefined) ?? null,
				options: event.options ?? null,
				properties: "properties" in event ? event.properties : {},
			};
		}),
	};
}

/** PostHog's `validate_event`: a reason to drop the event, or null. */
function eventProblem(event: ParsedEvent): string | null {
	if (event.event === "$performance_event") return "dropped_performance_event";
	if (event.event === "") return "missing_event_name";
	if (utf8Length(event.event) > MAX_EVENT_NAME_BYTES) return "event_name_too_long";
	if (event.distinct_id === "") return "missing_distinct_id";
	if (utf8Length(event.distinct_id) > MAX_DISTINCT_ID_BYTES) return "distinct_id_too_large";
	if (parseRfc3339(event.timestamp) === null) return "invalid_event_timestamp";
	if (!isRecord(event.properties)) return "malformed_event_properties";
	return null;
}

interface Options {
	cookieless_mode?: boolean;
	disable_skew_correction?: boolean;
	product_tour_id?: string;
	process_person_profile?: boolean;
}

/** The boolean options, in the order PostHog checks them. */
const BOOLEAN_OPTIONS = [
	"cookieless_mode",
	"disable_skew_correction",
	"process_person_profile",
] as const;

/**
 * The distinct id web SDKs send for every cookieless visitor. PostHog's
 * ingestion replaces it with one per visitor only when the event is in
 * cookieless mode.
 */
const COOKIELESS_PLACEHOLDER = "$posthog_cookieless";

/**
 * PostHog's `RawOptions::validate_for`, as PR #108097 has it: the options, or
 * why the event is dropped. Null means none; an object has each option read
 * and every other key ignored; anything else, or an option that cannot be
 * read, is `invalid_options`. Only then is the distinct id checked: the
 * cookieless placeholder without `cookieless_mode: true` is
 * `cookieless_mode_required`, since ingestion would never replace it and every
 * such visitor would merge into one person.
 */
function readOptions(raw: unknown, distinctId: string): { options: Options } | { drop: string } {
	if (raw !== null && raw !== undefined && !isRecord(raw)) return { drop: "invalid_options" };
	const fields = isRecord(raw) ? raw : {};
	const options: Options = {};
	for (const key of BOOLEAN_OPTIONS) {
		const read = readBool(fields[key]);
		if (read === "invalid") return { drop: "invalid_options" };
		if (read !== "unset") options[key] = read.value;
	}
	const tour = readProductTourId(fields.product_tour_id);
	if (tour === "invalid") return { drop: "invalid_options" };
	if (tour !== "unset") options.product_tour_id = tour.value;
	if (distinctId === COOKIELESS_PLACEHOLDER && options.cookieless_mode !== true) {
		return { drop: "cookieless_mode_required" };
	}
	return { options };
}

/** One option as read: its value, not set, or unreadable. */
type Read<T> = { value: T } | "unset" | "invalid";

/**
 * PostHog's `coerce_bool`, as PR #108097 has it: a boolean; a number, zero
 * being false; `true`, `t`, `yes`, `y`, `on` or their opposites, in any case
 * and trimmed; or a finite numeric string. Null or a blank string is not set.
 */
function readBool(value: unknown): Read<boolean> {
	if (value === null || value === undefined) return "unset";
	if (typeof value === "boolean") return { value };
	// JSON has no NaN, but `1e999` parses to Infinity: as unreadable as "inf".
	if (typeof value === "number") return Number.isFinite(value) ? { value: value !== 0 } : "invalid";
	if (typeof value !== "string") return "invalid";
	const trimmed = value.trim();
	if (trimmed === "") return "unset";
	// Rust's to_ascii_lowercase: other letters are left as they are.
	const word = trimmed.replace(/[A-Z]/g, (char) => char.toLowerCase());
	if (TRUE_WORDS.has(word)) return { value: true };
	if (FALSE_WORDS.has(word)) return { value: false };
	if (!FLOAT.test(word)) return "invalid";
	const number = Number(word);
	return Number.isFinite(number) ? { value: number !== 0 } : "invalid";
}

const TRUE_WORDS: ReadonlySet<string> = new Set(["true", "t", "yes", "y", "on"]);
const FALSE_WORDS: ReadonlySet<string> = new Set(["false", "f", "no", "n", "off"]);

/**
 * What Rust's `f64::from_str` takes, lowercased, less `inf` and `nan`: it
 * parses those too, but they are not numbers a sender means as a flag.
 */
const FLOAT = /^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/;

/**
 * `product_tour_id`, as PR #108097 reads it: a string, sent on unchanged, or
 * blank for not set. A number, which it used to take, drops the event.
 */
function readProductTourId(value: unknown): Read<string> {
	if (value === null || value === undefined) return "unset";
	if (typeof value !== "string") return "invalid";
	return value.trim() === "" ? "unset" : { value };
}

/**
 * The event as ingestion takes it: PostHog puts back into properties what v1
 * carries beside them — the session and window, each option, and `$lib` from
 * the SDK header, which wins over any `$lib` the event itself set.
 */
function toWireEvent(
	event: ParsedEvent,
	uuid: string,
	options: Options,
	sdk: { lib: string; version: string } | null,
): WireEvent {
	const properties: Record<string, unknown> = { ...(event.properties as Record<string, unknown>) };
	if (event.session_id !== null) properties.$session_id = event.session_id;
	if (event.window_id !== null) properties.$window_id = event.window_id;
	if (options.cookieless_mode !== undefined) properties.$cookieless_mode = options.cookieless_mode;
	if (options.disable_skew_correction !== undefined) {
		properties.$ignore_sent_at = options.disable_skew_correction;
	}
	if (options.product_tour_id !== undefined) properties.$product_tour_id = options.product_tour_id;
	if (options.process_person_profile !== undefined) {
		properties.$process_person_profile = options.process_person_profile;
	}
	if (sdk) {
		properties.$lib = sdk.lib;
		properties.$lib_version = sdk.version;
	}
	return {
		event: event.event,
		uuid,
		distinct_id: event.distinct_id,
		timestamp: event.timestamp,
		properties,
	};
}

async function inflate(
	raw: Uint8Array,
	encoding: V1Context["encoding"],
	ceiling: number,
): Promise<Uint8Array> {
	if (encoding === null) {
		if (raw.length > ceiling) {
			throw new V1Error("payload_too_large", 413, `payload too large: ${raw.length} bytes`);
		}
		return raw;
	}
	// RFC 9110's deflate is zlib-wrapped, which starts 0x78; some clients send
	// it raw. PostHog tells them apart by that first byte, and so does this.
	const format = encoding === "deflate" ? (raw[0] === 0x78 ? "deflate" : "deflate-raw") : encoding;
	return inflateCapped(raw, format, ceiling);
}

/** The shared readers' errors, as v1 names them. */
async function limited<T>(read: () => Promise<T>): Promise<T> {
	try {
		return await read();
	} catch (error) {
		if (!(error instanceof WireDecodeError)) throw error;
		if (error.status === 413) {
			throw new V1Error("payload_too_large", 413, `payload too large: ${error.message}`);
		}
		throw new V1Error(
			"request_decoding_error",
			400,
			`failed to decode request: ${error.message}`,
			"Failed to decode request body.",
		);
	}
}

/** PostHog's `validate_token`: shaped like a project token, not a personal key. */
export function invalidToken(token: string): string | null {
	if (token === "") return "empty";
	if (token.length > MAX_TOKEN_LENGTH) return "too_long";
	// oxlint-disable-next-line eslint/no-control-regex -- ASCII is exactly the check.
	if (!/^[\x00-\x7f]*$/.test(token)) return "not_ascii";
	if (token.startsWith("phx_")) return "personal_api_key";
	if (token.includes("\0")) return "null_byte";
	return null;
}

/**
 * The uuid forms Rust's `Uuid::parse_str` takes — hyphenated, simple, braced
 * and URN — as the canonical lowercase hyphenated form, or null.
 */
export function parseUuid(value: string): string | null {
	let v = value;
	if (/^urn:uuid:/i.test(v)) v = v.slice(9);
	else if (v.startsWith("{") && v.endsWith("}")) v = v.slice(1, -1);
	if (/^[0-9a-f]{32}$/i.test(v)) {
		v = `${v.slice(0, 8)}-${v.slice(8, 12)}-${v.slice(12, 16)}-${v.slice(16, 20)}-${v.slice(20)}`;
	}
	return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v)
		? v.toLowerCase()
		: null;
}

const RFC3339 =
	/^(\d{4})-(\d{2})-(\d{2})[Tt ](\d{2}):(\d{2}):(\d{2})(\.\d+)?([Zz]|[+-]\d{2}:\d{2})$/;

/** Epoch ms of an RFC 3339 timestamp, or null for anything else. */
export function parseRfc3339(value: string): number | null {
	const match = RFC3339.exec(value);
	if (!match) return null;
	const [, , month, day, hour, minute, second] = match.map(Number) as number[];
	if (
		(month as number) < 1 ||
		(month as number) > 12 ||
		(day as number) < 1 ||
		(day as number) > 31 ||
		(hour as number) > 23 ||
		(minute as number) > 59 ||
		(second as number) > 60
	) {
		return null;
	}
	// A leap second is valid RFC 3339; Date cannot hold one, so it is the next.
	const normalized = value
		.replace(/[t ]/, "T")
		.replace(/z$/, "Z")
		.replace(/:60(?=[.+\-Z])/, ":59");
	const ms = Date.parse(normalized);
	return Number.isNaN(ms) ? null : ms;
}

function utf8Length(value: string): number {
	return new TextEncoder().encode(value).length;
}

function invalidHeader(message: string): V1Error {
	return new V1Error("invalid_header_value", 400, `invalid header value: ${message}`);
}

function parsingError(message: string): V1Error {
	return new V1Error(
		"request_parsing_error",
		400,
		`failed to parse request: ${message}`,
		"Failed to parse request body.",
	);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
