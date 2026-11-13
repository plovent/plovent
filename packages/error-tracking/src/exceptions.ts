/**
 * An `$exception` event, as cymbal parses, resolves and finishes it
 * (`rust/cymbal/src/modes/processing/types` and `core/types` at PostHog
 * `6e7cc9f`): its `$exception_list` sanitized and read, each exception
 * truncated and given an id; its frames resolved; the properties derived
 * from them; and the event's properties as cymbal hands them back.
 *
 * An event whose properties do not read is passed through as sent, with
 * the reason in `$cymbal_errors`, as cymbal passes one.
 *
 * Not ported: the wire-order fixes for SDKs older than every one current
 * (`normalization.rs`), and the tagging of `posthog-python` before 3.8's
 * untagged frames; every current SDK sends the canonical order and tags.
 */

import { visible } from "@plovent/schema";
import type { Fingerprint } from "./fingerprint.ts";
import {
	type Context,
	type ContextLine,
	type Frame,
	type FrameCache,
	frameSymbolRef,
	heldFrame,
	type RawFrame,
	pendingFrame,
	rawFrameHash,
	readFrame,
	readRawFrame,
	type ResolvedFrame,
	resolveFrame,
	type SourceMapResolver,
} from "./frames.ts";
import { byteLength } from "./hash.ts";
import {
	defaultedString,
	integer,
	isObject,
	type Json,
	list,
	map,
	optionalBoolean,
	optionalInteger,
	optionalString,
	ShapeError,
	string,
	tag,
} from "./serde.ts";

export interface Mechanism {
	handled?: boolean;
	type?: string;
	source?: string;
	synthetic?: boolean;
	exception_id?: number;
	parent_id?: number;
}

export type Stacktrace =
	| { type: "raw"; frames: RawFrame[] }
	| { type: "resolved"; frames: Frame[] };

export interface Exception {
	id?: string;
	type: string;
	value: string;
	mechanism?: Mechanism;
	module?: string;
	thread_id?: number;
	stacktrace?: Stacktrace;
}

export interface DebugImage {
	debug_id: string;
	image_addr: string;
	image_vmaddr: string | null;
	image_size: number | null;
	code_file: string | null;
	type: string | null;
	arch: string | null;
}

export type Severity = "low" | "medium" | "high" | "critical";
export const SEVERITIES: readonly Severity[] = ["low", "medium", "high", "critical"];

/** An exception event read: what cymbal's `ExceptionEvent<Parsed>` holds. */
export interface ParsedException {
	uuid: string;
	exceptions: Exception[];
	debugImages: DebugImage[];
	/** Every other property, as sent, but those derived here. */
	props: Json;
	clientFingerprint?: string;
	issueName?: string;
	issueDescription?: string;
	issueSeverity?: Severity;
}

/** The longest exception message, and type, in UTF-8 bytes, an ellipsis included. */
export const MAX_VALUE_BYTES = 10_000;
export const MAX_TYPE_BYTES = 255;
/** The longest proposed issue name and description. */
export const MAX_ISSUE_TEXT_BYTES = 255;

/** Properties an SDK might send that are derived here: dropped from what was sent. */
const DERIVED = [
	"$exception_sources",
	"$exception_types",
	"$exception_values",
	"$exception_functions",
	"$exception_release",
	"$exception_fingerprint_version",
	"$exception_proposed_fingerprint",
	"$exception_fingerprint_record",
	"$exception_issue_id",
	// Plovent's own: said only of a stack stored here while its map was loading.
	"$exception_symbolication",
];

/** Properties the parser reads for itself, which leave the passed-through ones. */
const CONSUMED = [
	"$exception_list",
	"$exception_fingerprint",
	"$issue_name",
	"$issue_description",
	"$exception_handled",
	"$debug_images",
];

/** At most this many bytes, an ellipsis included, cut back to a character: `truncate_with_ellipsis`. */
export function truncateWithEllipsis(value: string, maxBytes: number): string {
	if (byteLength(value) <= maxBytes) return value;
	const ellipsis = "...".slice(0, Math.min(maxBytes, 3));
	const budget = maxBytes - ellipsis.length;
	let out = "";
	let used = 0;
	for (const char of value) {
		const size = byteLength(char);
		if (used + size > budget) break;
		out += char;
		used += size;
	}
	return out + ellipsis;
}

/**
 * `$exception_list` made safe to store: NUL replaced, and in any string
 * that had one or is over 512 bytes, runs of 50 or more whitespace
 * characters cut; nested at most 64 deep.
 */
function sanitize(value: unknown, depth: number): unknown {
	if (depth > 64) throw new ShapeError("Recursion limit exceeded");
	if (Array.isArray(value)) return value.map((item) => sanitize(item, depth + 1));
	if (isObject(value)) {
		const out: Json = {};
		for (const [key, item] of Object.entries(value)) out[key] = sanitize(item, depth + 1);
		return out;
	}
	if (typeof value === "string" && (value.includes("\u0000") || byteLength(value) > 512)) {
		return value.replaceAll("\u0000", "�").replace(/\p{White_Space}{50,}/gu, "<ws trimmed>");
	}
	return value;
}

function readMechanism(value: unknown): Mechanism | undefined {
	if (value === undefined || value === null) return undefined;
	const object = map(value, "struct Mechanism");
	const mechanism: Mechanism = {};
	const handled = optionalBoolean(object, "handled");
	if (handled !== undefined) mechanism.handled = handled;
	const type = optionalString(object, "type");
	if (type !== undefined) mechanism.type = type;
	const source = optionalString(object, "source");
	if (source !== undefined) mechanism.source = source;
	const synthetic = optionalBoolean(object, "synthetic");
	if (synthetic !== undefined) mechanism.synthetic = synthetic;
	const exceptionId = optionalInteger(object, "exception_id", "u64");
	if (exceptionId !== undefined) mechanism.exception_id = exceptionId;
	const parentId = optionalInteger(object, "parent_id", "u64");
	if (parentId !== undefined) mechanism.parent_id = parentId;
	return mechanism;
}

/**
 * A frame sent already resolved, as it is kept (Plovent's own; cymbal keeps
 * it whole): without `junk_drawer`, where a frame resolved here keeps its raw
 * frame, and without the words that say its map is still loading. Both are
 * this deployment's marks: a stored stack is translated by them where it is
 * read (`pending.ts`), and an exception is the site's own code by them
 * (`firstPartyOf`). From a sender they would be whatever it wrote.
 */
function sentResolved(frame: Frame): Frame {
	const { junk_drawer: _junk, ...kept } = frame;
	if (pendingFrame(kept)) delete kept.resolve_failure;
	return kept;
}

function readStacktrace(value: unknown): Stacktrace | undefined {
	if (value === undefined || value === null) return undefined;
	const object = map(value, "internally tagged enum Stacktrace");
	const type = tag(object, "type", ["raw", "resolved"]);
	const frames = list(object, "frames");
	return type === "raw"
		? { type, frames: frames.map(readRawFrame) }
		: { type: "resolved", frames: frames.map((frame) => sentResolved(readFrame(frame))) };
}

function readException(value: unknown): Exception {
	const object = map(value, "struct Exception");
	const exception: Exception = {
		type: string(object, "type"),
		value: defaultedString(object, "value", ""),
	};
	const mechanism = readMechanism(object.mechanism);
	if (mechanism) exception.mechanism = mechanism;
	const module = optionalString(object, "module");
	if (module !== undefined) exception.module = module;
	const threadId = optionalInteger(object, "thread_id", "i32");
	if (threadId !== undefined) exception.thread_id = threadId;
	const stacktrace = readStacktrace(object.stacktrace);
	if (stacktrace) exception.stacktrace = stacktrace;
	return exception;
}

function readDebugImages(value: unknown): DebugImage[] {
	if (value === undefined) return [];
	if (!Array.isArray(value)) throw new ShapeError("invalid type, expected a sequence");
	return value.map((item) => {
		const object = map(item, "struct DebugImage");
		const size = object.image_size;
		return {
			debug_id: string(object, "debug_id"),
			image_addr: string(object, "image_addr"),
			image_vmaddr: optionalString(object, "image_vmaddr") ?? null,
			image_size: size === undefined || size === null ? null : integer(size, "u64"),
			code_file: optionalString(object, "code_file") ?? null,
			type: optionalString(object, "type") ?? null,
			arch: optionalString(object, "arch") ?? null,
		};
	});
}

/** ASCII letters lowered, and nothing else: Rust's `to_ascii_lowercase`. */
const asciiLower = (value: string) => value.replace(/[A-Z]/g, (char) => char.toLowerCase());

/** A UUIDv7: the time in milliseconds, then random bits. */
export function uuidV7(now = Date.now()): string {
	const bytes = crypto.getRandomValues(new Uint8Array(16));
	let ms = now;
	for (let i = 5; i >= 0; i--) {
		bytes[i] = ms % 256;
		ms = Math.floor(ms / 256);
	}
	bytes[6] = ((bytes[6] as number) & 0x0f) | 0x70;
	bytes[8] = ((bytes[8] as number) & 0x3f) | 0x80;
	const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * An exception event's properties read as cymbal reads them, or why they do
 * not read: `TryFrom<AnyEvent> for ExceptionEvent<Parsed>`.
 */
export function parseException(
	uuid: string,
	properties: Json,
	now = Date.now(),
): ParsedException | { error: string } {
	try {
		const props: Json = { ...properties };
		if (Object.hasOwn(props, "$exception_list")) {
			props.$exception_list = sanitize(props.$exception_list, 0);
		}
		const exceptions = list(props, "$exception_list").map(readException);
		const fingerprint = optionalString(props, "$exception_fingerprint");
		let issueName = optionalString(props, "$issue_name");
		let issueDescription = optionalString(props, "$issue_description");
		optionalBoolean(props, "$exception_handled");
		const debugImages = readDebugImages(props.$debug_images);
		if (exceptions.length === 0) return { error: `Empty exception list on event ${uuid}` };
		for (const exception of exceptions) {
			exception.value = truncateWithEllipsis(exception.value, MAX_VALUE_BYTES);
			exception.type = truncateWithEllipsis(exception.type, MAX_TYPE_BYTES);
			exception.id = uuidV7(now);
		}
		if (issueName !== undefined) issueName = truncateWithEllipsis(issueName, MAX_ISSUE_TEXT_BYTES);
		if (issueDescription !== undefined) {
			issueDescription = truncateWithEllipsis(issueDescription, MAX_ISSUE_TEXT_BYTES);
		}
		for (const key of [...CONSUMED, ...DERIVED]) delete props[key];
		const severityText = props.$issue_severity;
		const severity =
			typeof severityText === "string"
				? SEVERITIES.find((one) => one === asciiLower(severityText))
				: undefined;
		if (severity) props.$issue_severity = severity;
		return {
			uuid,
			exceptions,
			debugImages,
			props,
			...(fingerprint === undefined ? {} : { clientFingerprint: fingerprint }),
			...(issueName === undefined ? {} : { issueName }),
			...(issueDescription === undefined ? {} : { issueDescription }),
			...(severity ? { issueSeverity: severity } : {}),
		};
	} catch (error) {
		if (error instanceof ShapeError) {
			return { error: `Invalid properties on event ${uuid}, serde error: ${error.message}` };
		}
		throw error;
	}
}

/** A frame's lines around it, by its id, for the frames the API serves. */
export type FrameContexts = Map<string, Context>;

/** Every raw stack resolved, frame by frame, in order; resolved stacks kept as they came. */
export async function resolveExceptions(
	exceptions: readonly Exception[],
	resolver: SourceMapResolver,
	contexts?: FrameContexts,
	cache?: FrameCache,
	debugImages: readonly DebugImage[] = [],
): Promise<Exception[]> {
	const resolveOne = async (raw: RawFrame) => {
		const hash = await rawFrameHash(raw, debugImages);
		const kept = cache?.get(hash);
		if (kept) return kept;
		const resolved = keptFrames(await resolveFrame(raw, resolver, hash, debugImages));
		// One whose map is still loading is resolved again next time, from the map then loaded;
		// and one whose fetch was held back, as what held it, a page or an hour, is not the next's.
		if (!resolved.some((one) => pendingFrame(one.frame) || heldFrame(one.frame))) {
			cache?.put(hash, resolved, frameSymbolRef(raw, debugImages));
		}
		return resolved;
	};
	return Promise.all(
		exceptions.map(async (exception) => {
			if (exception.stacktrace?.type !== "raw") return exception;
			const resolved = await Promise.all(exception.stacktrace.frames.map(resolveOne));
			const frames: Frame[] = [];
			for (const one of resolved.flat()) {
				frames.push(one.frame);
				if (one.context && contexts) contexts.set(one.frame.raw_id, one.context);
			}
			return { ...exception, stacktrace: { type: "resolved" as const, frames } };
		}),
	);
}

// ---------------------------------------------------------------------------
// What a frame keeps of what its event sent (Plovent's own). A resolved frame
// is kept in one row of the project's object, which holds 2 MB, and its
// fingerprint is read from the same frame, so it is cut once, as it is made.
// PostHog keeps a frame whole, in Postgres.

/**
 * The most lines of context a frame keeps on either side of its own:
 * cymbal's `context_line_count`, by which it bounds what a Java client sends
 * ("bound both sides by our own budget rather than storing whatever
 * arrived", `get_context` in langs/java.rs at 019dfc5109). Each line is
 * already at most 300 characters (`contextLine`).
 */
export const MAX_CONTEXT_LINES = 15;

/**
 * The most JSON a frame keeps of its `code_variables`, and of its
 * `junk_drawer`: past it, the entries that fit, in order. With its five text
 * fields at `MAX_VALUE_BYTES` (each at most 60,000 bytes as JSON, were every
 * character escaped) and 31 lines of context, the row stays under 1.4 MB.
 */
export const MAX_FRAME_JSON_BYTES = 500_000;

const FRAME_TEXT = [
	"mangled_name",
	"source",
	"module",
	"resolved_name",
	"resolve_failure",
] as const;

/** A value whole where its JSON fits `maxBytes`; else an object's entries that fit, in order; else none. */
function fittedJson(value: unknown, maxBytes: number): unknown {
	const whole = JSON.stringify(value);
	if (whole === undefined || byteLength(whole) <= maxBytes) return value;
	if (!isObject(value)) return undefined;
	const kept: Json = {};
	let used = 2;
	for (const [key, entry] of Object.entries(value)) {
		const size = byteLength(JSON.stringify({ [key]: entry })) - 1;
		if (used + size > maxBytes) continue;
		kept[key] = entry;
		used += size;
	}
	return Object.keys(kept).length > 0 ? kept : undefined;
}

/** A frame's context, at most `MAX_CONTEXT_LINES` either side: those nearest its line. */
function keptContext(context: Context): Context {
	const { before, after } = context;
	if (before.length <= MAX_CONTEXT_LINES && after.length <= MAX_CONTEXT_LINES) return context;
	// A client's lines come nearest first, a source map's in order: nearest last.
	const inOrder =
		before.length > 1 && (before[0] as ContextLine).number < (before.at(-1) as ContextLine).number;
	return {
		before: inOrder ? before.slice(-MAX_CONTEXT_LINES) : before.slice(0, MAX_CONTEXT_LINES),
		line: context.line,
		after: after.slice(0, MAX_CONTEXT_LINES),
	};
}

/**
 * Resolved frames as they are kept, and fingerprinted: each text field at
 * most `MAX_VALUE_BYTES`, as cymbal holds an exception's value
 * (`MAX_EXCEPTION_VALUE_LENGTH`); `code_variables` and `junk_drawer` at most
 * `MAX_FRAME_JSON_BYTES` of JSON; context at most `MAX_CONTEXT_LINES` a side.
 * A frame within them is the same frame.
 */
export function keptFrames(frames: readonly ResolvedFrame[]): ResolvedFrame[] {
	return frames.map(({ frame, context }) => {
		const kept: Frame = { ...frame };
		for (const field of FRAME_TEXT) {
			const value = kept[field];
			if (value !== undefined) kept[field] = truncateWithEllipsis(value, MAX_VALUE_BYTES);
		}
		if (kept.code_variables !== undefined) {
			const fitted = fittedJson(kept.code_variables, MAX_FRAME_JSON_BYTES);
			if (fitted === undefined) delete kept.code_variables;
			else kept.code_variables = fitted;
		}
		if (kept.junk_drawer !== undefined) {
			const fitted = fittedJson(kept.junk_drawer, MAX_FRAME_JSON_BYTES);
			if (fitted === undefined) delete kept.junk_drawer;
			else kept.junk_drawer = fitted as Json;
		}
		return { frame: kept, ...(context ? { context: keptContext(context) } : {}) };
	});
}

/** What the resolved exceptions say of themselves: cymbal's `ResolvedMetadata`. */
export interface Metadata {
	types: string[];
	values: string[];
	sources: string[];
	functions: string[];
	handled: boolean;
}

const unique = (values: Iterable<string | undefined>): string[] => [
	...new Set([...values].filter((value): value is string => value !== undefined)),
];

export function metadataOf(exceptions: readonly Exception[]): Metadata {
	const inApp = exceptions.flatMap((exception) =>
		exception.stacktrace?.type === "resolved"
			? exception.stacktrace.frames.filter((frame) => frame.in_app)
			: [],
	);
	return {
		types: unique(exceptions.map((exception) => exception.type)),
		values: unique(exceptions.map((exception) => exception.value)),
		sources: unique(inApp.map((frame) => frame.source)),
		functions: unique(inApp.map((frame) => frame.resolved_name)),
		handled: exceptions[0]?.mechanism?.handled ?? false,
	};
}

/** An exception as serde writes cymbal's `Exception`: absent fields left out. */
function exceptionJson(exception: Exception): Json {
	return {
		...(exception.id === undefined ? {} : { id: exception.id }),
		type: exception.type,
		value: exception.value,
		...(exception.mechanism === undefined ? {} : { mechanism: exception.mechanism }),
		...(exception.module === undefined ? {} : { module: exception.module }),
		...(exception.thread_id === undefined ? {} : { thread_id: exception.thread_id }),
		...(exception.stacktrace === undefined
			? {}
			: {
					stacktrace:
						exception.stacktrace.type === "raw"
							? { type: "raw", frames: exception.stacktrace.frames }
							: { type: "resolved", frames: exception.stacktrace.frames },
				}),
	};
}

/** The properties every rule and the stored event start from: `base_resolved_properties`. */
export function resolvedProperties(
	event: ParsedException,
	exceptions: readonly Exception[],
	metadata: Metadata,
	release?: Json,
): Json {
	return {
		...event.props,
		$exception_list: exceptions.map(exceptionJson),
		$exception_sources: metadata.sources,
		$exception_types: metadata.types,
		$exception_values: metadata.values,
		$exception_functions: metadata.functions,
		$exception_handled: metadata.handled,
		...(release ? { $exception_release: release } : {}),
		...(event.issueName === undefined ? {} : { $issue_name: event.issueName }),
		...(event.issueDescription === undefined ? {} : { $issue_description: event.issueDescription }),
		...(event.issueSeverity ? { $issue_severity: event.issueSeverity } : {}),
		...(event.debugImages.length > 0 ? { $debug_images: event.debugImages } : {}),
	};
}

/** What grouping rules read: the event before its fingerprint is chosen. */
export function groupingProperties(event: ParsedException, base: Json): Json {
	return {
		...base,
		$exception_fingerprint: event.clientFingerprint ?? null,
		$exception_fingerprint_record: null,
		$exception_issue_id: null,
	};
}

/** The event with its fingerprint, and its issue where it has one. */
export function withFingerprint(
	base: Json,
	fingerprint: Fingerprint,
	issueId: string | null,
): Json {
	return {
		...base,
		$exception_fingerprint: fingerprint.value,
		...(fingerprint.version ? { $exception_fingerprint_version: fingerprint.version } : {}),
		$exception_fingerprint_record: fingerprint.record,
		$exception_issue_id: issueId,
	};
}

/**
 * What severity rules read: the processed properties, which have no
 * `$issue_name`, `$issue_description` or `$debug_images`, the parser having
 * lifted them out of what was sent.
 */
export function processedProperties(
	event: ParsedException,
	exceptions: readonly Exception[],
	metadata: Metadata,
	fingerprint: Fingerprint,
	issueId: string,
	release?: Json,
): Json {
	return {
		...event.props,
		...(event.issueSeverity ? { $issue_severity: event.issueSeverity } : {}),
		$exception_list: exceptions.map(exceptionJson),
		$exception_fingerprint: fingerprint.value,
		...(fingerprint.version ? { $exception_fingerprint_version: fingerprint.version } : {}),
		$exception_fingerprint_record: fingerprint.record,
		$exception_issue_id: issueId,
		$exception_handled: metadata.handled,
		...(release ? { $exception_release: release } : {}),
		$exception_types: metadata.types,
		$exception_values: metadata.values,
		$exception_sources: metadata.sources,
		$exception_functions: metadata.functions,
	};
}

/**
 * A new issue's severity from the event alone (`infer_issue_severity`): a
 * fatal or critical level is critical, a warning medium, an info, log, debug
 * or trace level low; an error is medium when handled and high when not;
 * anything else says nothing.
 */
export function inferSeverity(level: unknown, handled: boolean | undefined): Severity | undefined {
	if (typeof level !== "string") return undefined;
	switch (asciiLower(level)) {
		case "fatal":
		case "critical":
			return "critical";
		case "warning":
		case "warn":
			return "medium";
		case "info":
		case "log":
		case "debug":
		case "trace":
			return "low";
		case "error":
			return handled === undefined ? undefined : handled ? "medium" : "high";
		default:
			return undefined;
	}
}

/**
 * A new issue's name and description, from what the event proposed or its
 * outermost exception: without the characters no one reviewing it can see
 * (`visibleText`), as anyone may send the message an agent is handed.
 */
export function newIssueText(event: ParsedException): { name: string; description: string } {
	const first = event.exceptions[0] as Exception;
	const cut = (value: string) => Array.from(visible(value)).slice(0, 255).join("");
	return {
		name: cut(event.issueName ?? first.type),
		description: cut(event.issueDescription ?? first.value),
	};
}

/**
 * The message a new issue's description is the first 255 characters of,
 * whole: what its kind is told by past the hour's new issues (overlimit.ts),
 * which the cut does not tell the same of two messages of one kind.
 */
export function newIssueMessage(event: ParsedException): string {
	return visible(event.issueDescription ?? (event.exceptions[0] as Exception).value);
}
