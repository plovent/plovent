/**
 * AI traces put together from their events (API.md §5.34): one
 * implementation of PostHog's rules for the trace list, one trace, and the
 * tests.
 *
 * A trace is every `$ai_trace`, `$ai_span`, `$ai_generation`,
 * `$ai_embedding`, `$ai_metric` and `$ai_feedback` event sharing a
 * `$ai_trace_id`. Its tree hangs on `$ai_parent_id` against each event's own
 * key: `$ai_generation_id`, else `$ai_span_id`, else its uuid.
 *
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 938cae8f0d403267592e654158ea34577669c714: its trace redesign's rules,
 * products/ai_observability/backend/logic/traces/ (`event.py`, `usage.py`,
 * `tree.py`, `timeline.py`, `thread.py`, `person.py`, `trace.py`, and the
 * readers of `trace_queries.py`), which build a trace on the server; and the
 * trace list's fields, posthog/hogql_queries/ai/traces_query_runner.py
 * (`_to_query_with_trace_ids`), where PostHog's two disagree only as the
 * API's deliberate differences choose (§5.34):
 *
 * - **Errors** are the redesign's: `$ai_is_error` true, or `$ai_error`
 *   truthy JSON (`is_truthy_json`). The list counts any `$ai_error` set at
 *   all, `""` and `false` included.
 * - **A name** is the redesign's: an empty one is none.
 * - **The distinct id** is the redesign's: the earliest `$ai_trace` event's
 *   that has one, else the earliest event's that has one.
 * - **Tokens** are the redesign's: `{"total": N}` reads as N.
 * - **The session** is the first non-empty `$ai_session_id`, where the list
 *   takes `any()`; **tools** are sorted, where the list's come in whatever
 *   order ClickHouse grouped them.
 *
 * Its recursions are written as loops: a chain of spans as deep as a trace
 * is long (50,000 events) would overflow the stack.
 */

import { readTime } from "./instant.ts";

/** The events a trace is made of. */
export const AI_TRACE_EVENTS = [
	"$ai_trace",
	"$ai_span",
	"$ai_generation",
	"$ai_embedding",
	"$ai_metric",
	"$ai_feedback",
] as const;

/** Events that annotate a trace, rather than being one of its operations. */
const ANNOTATION_EVENTS: ReadonlySet<string> = new Set(["$ai_feedback", "$ai_metric"]);

/** The events whose usage is billed: a trace's totals add up theirs. */
const BILLED_EVENTS: ReadonlySet<string> = new Set(["$ai_generation", "$ai_embedding"]);

/** What a node is, as the redesign names it. */
export type AiNodeKind = "trace" | "span" | "generation" | "embedding";

/**
 * One event of a trace, as a plan reads it: PostHog's `TraceEventRow`, its
 * values read as `trace_queries.py` reads them, with what the list adds —
 * each cost, the person, the tools called.
 */
export interface AiEventRow {
	uuid: string;
	event: string;
	/** Epoch milliseconds. */
	timestamp: number;
	distinct_id: string;
	/** The person the event belongs to now, merges applied; null where it has none. */
	person_id: string | null;
	session_id: string | null;
	parent_id: string | null;
	span_id: string | null;
	generation_id: string | null;
	span_name: string | null;
	trace_name: string | null;
	model: string | null;
	provider: string | null;
	input_tokens: number | null;
	output_tokens: number | null;
	cache_read_input_tokens: number | null;
	cache_creation_input_tokens: number | null;
	input_cost_usd: number | null;
	output_cost_usd: number | null;
	request_cost_usd: number | null;
	web_search_cost_usd: number | null;
	total_cost_usd: number | null;
	/** Seconds. */
	latency: number | null;
	is_error: boolean;
	error_is_truthy: boolean;
	ingestion_source: string | null;
	tools_called: string | null;
}

/** What an answer shows of an event beside its fields, where a plan read it. */
export interface AiEventContent {
	/** Its properties, as stored; null where not read. */
	properties: Record<string, unknown> | null;
	/** A `$ai_trace` event's states, each as its JSON text; null where it has none. */
	input_state: string | null;
	output_state: string | null;
	/** A generation's `$ai_input` and `$ai_output_choices`, 2,000 characters of each. */
	input_preview: string | null;
	output_preview: string | null;
}

export type AiRow = AiEventRow & Partial<AiEventContent>;

// ---------------------------------------------------------------------------
// Readers: trace_queries.py's `_text`, `_flag`, `_number`, `_count`, `_json`,
// `is_truthy_json` and `_token_count`; and a plan's row as an `AiRow`.

/**
 * A row as a plan answers it (`aitraces.ts`), read: its text fields, empty
 * as none; its numbers; its raw JSON by type — `$ai_is_error` a flag,
 * `$ai_error` truthy or not, a token count a number or `{"total": N}`; its
 * properties parsed.
 */
export function readAiRow(raw: Record<string, unknown>): AiRow {
	const properties = jsonOf(raw.properties);
	const text = (value: unknown) => (typeof value === "string" ? value : null);
	return {
		uuid: String(raw.uuid),
		event: String(raw.event),
		timestamp: readTime(raw.timestamp) ?? 0,
		distinct_id: typeof raw.distinct_id === "string" ? raw.distinct_id : "",
		person_id: textOf(raw.person_id),
		session_id: textOf(raw.session_id),
		parent_id: textOf(raw.parent_id),
		span_id: textOf(raw.span_id),
		generation_id: textOf(raw.generation_id),
		span_name: textOf(raw.span_name),
		trace_name: textOf(raw.trace_name),
		model: textOf(raw.model),
		provider: textOf(raw.provider),
		input_tokens: tokenCountOf(raw.input_tokens),
		output_tokens: tokenCountOf(raw.output_tokens),
		cache_read_input_tokens: tokenCountOf(raw.cache_read_input_tokens),
		cache_creation_input_tokens: tokenCountOf(raw.cache_creation_input_tokens),
		input_cost_usd: numberOf(raw.input_cost_usd),
		output_cost_usd: numberOf(raw.output_cost_usd),
		request_cost_usd: numberOf(raw.request_cost_usd),
		web_search_cost_usd: numberOf(raw.web_search_cost_usd),
		total_cost_usd: numberOf(raw.total_cost_usd),
		latency: numberOf(raw.latency),
		is_error: flagOf(jsonOf(raw.is_error)),
		error_is_truthy: isTruthyJson(raw.error),
		ingestion_source: textOf(raw.ingestion_source),
		tools_called: textOf(raw.tools_called),
		properties:
			properties !== null && typeof properties === "object" && !Array.isArray(properties)
				? (properties as Record<string, unknown>)
				: null,
		input_state: text(raw.input_state),
		output_state: text(raw.output_state),
		input_preview: text(raw.input_preview),
		output_preview: text(raw.output_preview),
	};
}

/** Text, or null for none or an empty string. */
export function textOf(value: unknown): string | null {
	return typeof value === "string" && value !== "" ? value : null;
}

/** A flag: `true`, `1`, or text that is `true` or `1` once trimmed, any case. */
export function flagOf(value: unknown): boolean {
	if (typeof value === "string") {
		const text = value.trim().toLowerCase();
		return text === "true" || text === "1";
	}
	return value === true || value === 1;
}

/**
 * A number as Python's `float()` reads one, where it is finite: a number, or
 * text such as ` 12 `, `1e3`, `1_000`; never a boolean, a list or an object.
 */
export function numberOf(value: unknown): number | null {
	if (typeof value === "number") return Number.isFinite(value) ? value : null;
	if (typeof value !== "string") return null;
	const text = value.trim();
	if (
		!/^[+-]?(?:(?:\d(?:_?\d)*)(?:\.(?:\d(?:_?\d)*)?)?|\.\d(?:_?\d)*)(?:[eE][+-]?\d(?:_?\d)*)?$/.test(
			text,
		)
	) {
		return null;
	}
	const n = Number(text.replaceAll("_", ""));
	return Number.isFinite(n) ? n : null;
}

/** A count: a number, truncated toward zero, as Python's `int()` takes it. */
export function countOf(value: unknown): number | null {
	const n = numberOf(value);
	return n === null ? null : Math.trunc(n);
}

/** Raw JSON text read: undefined where it is none, empty, or not JSON. */
export function jsonOf(raw: unknown): unknown {
	if (typeof raw !== "string" || raw === "") return undefined;
	try {
		return JSON.parse(raw) as unknown;
	} catch {
		return undefined;
	}
}

/** Whether raw JSON is truthy as Python reads it: `""`, `false`, `0`, `[]`, `{}` and `null` are not. */
export function isTruthyJson(raw: unknown): boolean {
	const value = jsonOf(raw);
	if (value === undefined || value === null) return false;
	if (typeof value === "boolean") return value;
	if (typeof value === "number") return value !== 0;
	if (typeof value === "string") return value.length > 0;
	if (Array.isArray(value)) return value.length > 0;
	return Object.keys(value as object).length > 0;
}

/** A token count from raw JSON: a number, or the `total` of `{"total": N}`, as older SDKs sent it. */
export function tokenCountOf(raw: unknown): number | null {
	let value = jsonOf(raw);
	if (value !== null && typeof value === "object" && !Array.isArray(value)) {
		value = (value as Record<string, unknown>).total;
	}
	return countOf(value);
}

/**
 * `round(x, places)` as ClickHouse rounds a float, which PostHog's list
 * does in SQL: the scaled value to its nearest integer, ties to the even one.
 */
export function roundTo(x: number, places: number): number {
	if (!Number.isFinite(x)) return x;
	const scale = 10 ** places;
	const y = x * scale;
	let r = Math.round(y);
	if (Math.abs(y - Math.trunc(y)) === 0.5 && r % 2 !== 0) r -= 1;
	return r / scale;
}

// ---------------------------------------------------------------------------
// Usage: usage.py.

/** What one operation took, or a node's subtree, as the redesign's stats are. */
export interface Usage {
	cost_usd: number | null;
	/** Seconds. */
	latency_s: number | null;
	input_tokens: number | null;
	output_tokens: number | null;
	cache_read_tokens: number | null;
	cache_write_tokens: number | null;
}

/** The sum of the values known, or null where none is: `sum_known`. */
export function sumKnown(values: Iterable<number | null>): number | null {
	let sum: number | null = null;
	for (const value of values) if (value !== null) sum = (sum ?? 0) + value;
	return sum;
}

/** Python's `x or 0`: none, and zero, count as zero. */
const orZero = (value: number | null) => value || 0;

/**
 * A node's own usage, with what its children contributed where it has none
 * of its own. A cost no part reported stays unknown, since $0.00 would read
 * as a free call; latency and tokens count a silent part as zero; cache
 * tokens are only ever the node's own.
 */
export function rolledUp(own: Usage, parts: readonly Usage[]): Usage {
	const sum = (pick: (usage: Usage) => number | null) =>
		parts.reduce((total, part) => total + orZero(pick(part)), 0);
	return {
		cost_usd: own.cost_usd ?? sumKnown(parts.map((part) => part.cost_usd)),
		latency_s: own.latency_s ?? sum((part) => part.latency_s),
		input_tokens: own.input_tokens ?? sum((part) => part.input_tokens),
		output_tokens: own.output_tokens ?? sum((part) => part.output_tokens),
		cache_read_tokens: own.cache_read_tokens,
		cache_write_tokens: own.cache_write_tokens,
	};
}

/** Latency in milliseconds: unknown where none, not finite, or not above zero. */
export function latencyMs(usage: Pick<Usage, "latency_s">): number | null {
	if (usage.latency_s === null) return null;
	const ms = usage.latency_s * 1000;
	return Number.isFinite(ms) && ms > 0 ? ms : null;
}

// ---------------------------------------------------------------------------
// Events: event.py.

/** The earliest instant Python's `datetime` holds, 0001-01-01: a start before it is none. */
const YEAR_ONE_US = -62_135_596_800_000_000;

/** An event of a trace, read as the redesign reads one. */
export class TraceEvent {
	readonly row: AiRow;
	readonly traceId: string;

	constructor(row: AiRow, traceId: string) {
		this.row = row;
		this.traceId = traceId;
	}

	get id(): string {
		return this.row.uuid;
	}

	/** Its own key, which its children name as their parent. */
	get nodeKey(): string {
		return this.row.generation_id || this.row.span_id || this.row.uuid;
	}

	get parentKey(): string {
		return this.row.parent_id || this.traceId;
	}

	get kind(): AiNodeKind {
		switch (this.row.event) {
			case "$ai_generation":
				return "generation";
			case "$ai_embedding":
				return "embedding";
			case "$ai_trace":
				return "trace";
			default:
				return "span";
		}
	}

	get isTraceEvent(): boolean {
		return this.row.event === "$ai_trace";
	}

	get isAnnotation(): boolean {
		return ANNOTATION_EVENTS.has(this.row.event);
	}

	get hasError(): boolean {
		return this.row.is_error || this.row.error_is_truthy;
	}

	get usage(): Usage {
		return {
			cost_usd: this.row.total_cost_usd,
			latency_s: this.row.latency,
			input_tokens: this.row.input_tokens,
			output_tokens: this.row.output_tokens,
			cache_read_tokens: this.row.cache_read_input_tokens,
			cache_write_tokens: this.row.cache_creation_input_tokens,
		};
	}

	/**
	 * When the operation started, in epoch microseconds: PostHog's SDKs send
	 * an event when it ends, so its time less its latency; an OpenTelemetry
	 * span keeps its start. A latency taking it before year one, as Python's
	 * `OverflowError` would, leaves its time.
	 */
	get startedAtUs(): number {
		const at = this.row.timestamp * 1000;
		if (this.row.ingestion_source === "otel") return at;
		// A `timedelta` of milliseconds, to the microsecond.
		const start = at - Math.round((latencyMs(this.usage) ?? 0) * 1000);
		return start >= YEAR_ONE_US ? start : at;
	}

	get title(): string {
		if (this.kind === "generation" || this.kind === "embedding") {
			if (this.row.span_name) return this.row.span_name;
			const title = this.row.model || (this.kind === "generation" ? "Generation" : "Embedding");
			return this.row.provider ? `${title} (${this.row.provider})` : title;
		}
		return this.row.span_name || "Span";
	}

	get timelineLabel(): string {
		return this.row.span_name || this.row.model || this.row.event;
	}
}

// ---------------------------------------------------------------------------
// The tree: tree.py.

/** A node of a tree of items, events or spans: the item, and the nodes under it. */
export interface TreeOf<T> {
	event: T;
	children: TreeOf<T>[];
}

export type TreeNode = TreeOf<TraceEvent>;

/** How `forestOf` reads an item: its own id, the key its children name, and the key it names. */
export interface Keyed<T> {
	id(item: T): string;
	key(item: T): string;
	parent(item: T): string;
}

/**
 * Items, in sibling order, as the trees they make: `tree.py`'s rules, for
 * any item. A root is what `isRoot` says; members of a parent cycle are
 * kept, each item once; items sharing a key each appear, and the first takes
 * the children; an item that names itself is no one's child.
 */
export function forestOf<T>(
	ordered: readonly T[],
	keyed: Keyed<T>,
	isRoot: (item: T) => boolean,
): TreeOf<T>[] {
	const childrenOf = new Map<string, T[]>();
	for (const item of ordered) {
		const parent = keyed.parent(item);
		if (parent === keyed.key(item)) continue;
		const bucket = childrenOf.get(parent);
		if (bucket) bucket.push(item);
		else childrenOf.set(parent, [item]);
	}
	const reached = new Set<string>();
	/** One node and its subtree, depth first, children taken in turn as `build`'s generator takes them. */
	const build = (root: T): TreeOf<T> => {
		interface Frame {
			node: TreeOf<T>;
			bucket: T[];
			next: number;
		}
		const open = (item: T): Frame => {
			reached.add(keyed.id(item));
			// Popping the bucket hands every child to the first node built with this key.
			const key = keyed.key(item);
			const bucket = childrenOf.get(key) ?? [];
			childrenOf.delete(key);
			return { node: { event: item, children: [] }, bucket, next: 0 };
		};
		const stack: Frame[] = [open(root)];
		for (;;) {
			const top = stack[stack.length - 1] as Frame;
			if (top.next < top.bucket.length) {
				const child = top.bucket[top.next++] as T;
				if (!reached.has(keyed.id(child))) stack.push(open(child));
				continue;
			}
			stack.pop();
			const parent = stack[stack.length - 1];
			if (!parent) return top.node;
			parent.node.children.push(top.node);
		}
	};
	const built: TreeOf<T>[] = [];
	for (const item of ordered) {
		if (isRoot(item) && !reached.has(keyed.id(item))) built.push(build(item));
	}
	// Members of a parent cycle have no root above them, so they would vanish without this pass.
	for (const item of ordered) if (!reached.has(keyed.id(item))) built.push(build(item));
	return built;
}

/**
 * The tree of a trace's operations. `$ai_metric`, `$ai_feedback` and
 * `$ai_trace` events are not nodes. A node is a root when its parent is the
 * trace, itself, or no node's key; members of a parent cycle are kept, each
 * event once; events sharing a key each appear, and the first takes the
 * children. Siblings go by when they started, longer first on a tie.
 */
export function buildTree(events: readonly TraceEvent[], traceId: string): TreeNode[] {
	const nodes = events.filter((event) => !event.isAnnotation && !event.isTraceEvent);
	const knownKeys = new Set(nodes.map((event) => event.nodeKey));
	const order = (event: TraceEvent): [number, number] => {
		const latency = event.row.latency;
		return [event.startedAtUs, -(latency !== null && Number.isFinite(latency) ? latency : 0)];
	};
	const keyed = nodes.map((event) => ({ event, key: order(event) }));
	keyed.sort((a, b) => a.key[0] - b.key[0] || a.key[1] - b.key[1]);
	return forestOf(
		keyed.map(({ event }) => event),
		{ id: (event) => event.id, key: (event) => event.nodeKey, parent: (event) => event.parentKey },
		(event) =>
			event.parentKey === traceId ||
			event.parentKey === event.nodeKey ||
			!knownKeys.has(event.parentKey),
	);
}

/** Each node of a tree, parents before children, with its depth: `_pre_order`. */
export function preOrder<N extends { children: readonly N[] }>(
	roots: readonly N[],
): Array<{ node: N; depth: number }> {
	const out: Array<{ node: N; depth: number }> = [];
	const stack: Array<{ node: N; depth: number }> = [];
	for (let i = roots.length - 1; i >= 0; i--) stack.push({ node: roots[i] as N, depth: 0 });
	for (;;) {
		const next = stack.pop();
		if (!next) return out;
		out.push(next);
		const { children } = next.node;
		for (let i = children.length - 1; i >= 0; i--) {
			stack.push({ node: children[i] as N, depth: next.depth + 1 });
		}
	}
}

/**
 * What each node shows, `display_usage`: a generation's or a leaf's own
 * call; any other node its own value where it has one, else its children's
 * sum, a token sum of 0 reading as unknown.
 */
export class Rollups {
	private readonly rolled = new Map<TreeNode, Usage>();

	constructor(roots: readonly TreeNode[]) {
		// Children before parents: the reverse of a pre-order walk.
		const walked = preOrder(roots);
		for (let i = walked.length - 1; i >= 0; i--) {
			const { node } = walked[i] as { node: TreeNode };
			this.rolled.set(
				node,
				rolledUp(
					node.event.usage,
					node.children.map((child) => this.contributed(child)),
				),
			);
		}
	}

	/** `rolled_up_usage`. */
	rolledUp(node: TreeNode): Usage {
		return this.rolled.get(node) ?? rolledUp(node.event.usage, []);
	}

	/** What a node gives its parent: its subtree's, or its own where it has no children. */
	contributed(node: TreeNode): Usage {
		return node.children.length > 0 ? this.rolledUp(node) : node.event.usage;
	}

	display(node: TreeNode): Usage {
		// A generation's stats describe its own model call.
		if (node.children.length === 0 || node.event.kind === "generation") return node.event.usage;
		const rolled = this.rolledUp(node);
		return {
			...rolled,
			input_tokens: rolled.input_tokens || null,
			output_tokens: rolled.output_tokens || null,
		};
	}
}

// ---------------------------------------------------------------------------
// The timeline: timeline.py; the thread: thread.py; the person: person.py.

export interface TimelineRow {
	event: TraceEvent;
	depth: number;
	start_ms: number;
	duration_ms: number | null;
}

export interface Timeline {
	rows: TimelineRow[];
	total_ms: number;
}

/** Each node, in tree order: its start in ms from the earliest start, and its latency, unknown when 0 or less. */
export function timelineOf(roots: readonly TreeNode[]): Timeline {
	const walked = preOrder(roots);
	if (walked.length === 0) return { rows: [], total_ms: 0 };
	const origin = walked.reduce(
		(least, { node }) => Math.min(least, node.event.startedAtUs),
		Number.POSITIVE_INFINITY,
	);
	const rows = walked.map(({ node, depth }) => ({
		event: node.event,
		depth,
		// `timedelta.total_seconds() * 1000`, as Python computes it.
		start_ms: ((node.event.startedAtUs - origin) / 1e6) * 1000,
		duration_ms: latencyMs(node.event.usage),
	}));
	return {
		rows,
		total_ms: rows.reduce(
			(most, row) => Math.max(most, row.start_ms + (row.duration_ms ?? 0)),
			Number.NEGATIVE_INFINITY,
		),
	};
}

/** The generation a person would see last: the latest, the first of a tie. */
export function pickUserVisibleGeneration(events: readonly TraceEvent[]): TraceEvent | null {
	let latest: TraceEvent | null = null;
	for (const event of events) {
		if (event.kind === "generation" && (!latest || event.row.timestamp > latest.row.timestamp)) {
			latest = event;
		}
	}
	return latest;
}

/**
 * The row whose distinct id a trace is put down to: the earliest `$ai_trace`
 * event's that has one, else the earliest event's that has one.
 */
export function traceDistinctRow<R extends Pick<AiEventRow, "event" | "timestamp" | "distinct_id">>(
	rows: readonly R[],
): R | null {
	let chosen: R | null = null;
	for (const row of rows) {
		if (!row.distinct_id) continue;
		if (
			!chosen ||
			(row.event === "$ai_trace" ? 0 : 1) < (chosen.event === "$ai_trace" ? 0 : 1) ||
			((row.event === "$ai_trace") === (chosen.event === "$ai_trace") &&
				row.timestamp < chosen.timestamp)
		) {
			chosen = row;
		}
	}
	return chosen;
}

/** `trace_distinct_id`. */
export function traceDistinctId(
	rows: ReadonlyArray<Pick<AiEventRow, "event" | "timestamp" | "distinct_id">>,
): string | null {
	return traceDistinctRow(rows)?.distinct_id ?? null;
}

// ---------------------------------------------------------------------------
// A trace: trace.py, with the list's fields.

/** PostHog's preview of a trace's input and output: its first 2,000 characters. */
export const PREVIEW_CHARS = 2000;

/** Text cut to its first `n` characters, by code point, as SQL's `substr` counts them. */
export function firstChars(text: string, n: number): string {
	if (text.length <= n) return text;
	return Array.from(text).slice(0, n).join("");
}

/**
 * A property value as PostHog's list parses one (`parse_ai_property_value`):
 * JSON text read, and text that is itself JSON read again; empty, none.
 */
export function parsedState(raw: string | null | undefined): unknown {
	const value = jsonOf(raw);
	if (value === undefined || value === null || value === "") return null;
	if (typeof value !== "string") return value;
	const again = jsonOf(value);
	return again === undefined ? value : again;
}

/** A state's preview: a JSON string's text, any other value's JSON text, its first 2,000 characters. */
function statePreview(raw: string | null | undefined): string | null {
	if (!raw) return null;
	const value = jsonOf(raw);
	const text = typeof value === "string" ? value : raw;
	return text === "" ? null : firstChars(text, PREVIEW_CHARS);
}

export class AiTrace {
	readonly id: string;
	/** Its events by time, then by uuid. */
	readonly events: TraceEvent[];

	constructor(traceId: string, rows: readonly AiRow[]) {
		this.id = traceId;
		this.events = rows
			.map((row) => new TraceEvent(row, traceId))
			.sort((a, b) => a.row.timestamp - b.row.timestamp || compareText(a.id, b.id));
	}

	/** Its earliest event's time, epoch ms. */
	get createdAt(): number {
		return (this.events[0] as TraceEvent).row.timestamp;
	}

	get lastAt(): number {
		return (this.events[this.events.length - 1] as TraceEvent).row.timestamp;
	}

	/** The first non-empty `$ai_session_id`. */
	get sessionId(): string | null {
		return this.events.find((event) => event.row.session_id)?.row.session_id ?? null;
	}

	/** The earliest named `$ai_trace` event's name, else the earliest named event's. */
	get name(): string | null {
		const named = this.events.filter((event) => event.row.span_name || event.row.trace_name);
		const chosen = named.find((event) => event.isTraceEvent) ?? named[0];
		return chosen ? chosen.row.span_name || chosen.row.trace_name : null;
	}

	get title(): string {
		return this.name || "Trace";
	}

	get errorCount(): number {
		return this.events.filter((event) => event.hasError).length;
	}

	get hasError(): boolean {
		return this.errorCount > 0;
	}

	/** Each billed event's, added up: unknown where none reported, a reported zero zero. */
	private billed(pick: (row: AiRow) => number | null): number | null {
		return sumKnown(
			this.events.filter((event) => BILLED_EVENTS.has(event.row.event)).map(({ row }) => pick(row)),
		);
	}

	/** A cost added up, to ten places. */
	cost(pick: (row: AiRow) => number | null): number | null {
		const sum = this.billed(pick);
		return sum === null ? null : roundTo(sum, 10);
	}

	get totals(): Usage {
		return {
			cost_usd: this.cost((row) => row.total_cost_usd),
			latency_s: this.totalLatencyS,
			input_tokens: this.billed((row) => row.input_tokens),
			output_tokens: this.billed((row) => row.output_tokens),
			cache_read_tokens: this.billed((row) => row.cache_read_input_tokens),
			cache_write_tokens: this.billed((row) => row.cache_creation_input_tokens),
		};
	}

	/**
	 * Seconds, to two places: the largest positive latency of a `$ai_trace`
	 * event, the trace's wall clock; else, where every event with a positive
	 * latency is a generation, their sum; else the sum over the trace's
	 * direct children, those whose parent is missing or is the trace.
	 */
	get totalLatencyS(): number {
		let root: number | null = null;
		for (const { row } of this.events) {
			if (row.event === "$ai_trace" && row.latency !== null && row.latency > 0) {
				root = Math.max(root ?? row.latency, row.latency);
			}
		}
		if (root !== null) return roundTo(root, 2);
		const timed = this.events.filter((event) => orZero(event.row.latency) > 0);
		if (timed.length > 0 && timed.every((event) => event.kind === "generation")) {
			return roundTo(
				timed.reduce((sum, event) => sum + orZero(event.row.latency), 0),
				2,
			);
		}
		return roundTo(
			this.events
				.filter((event) => event.row.parent_id === null || event.row.parent_id === this.id)
				.reduce((sum, event) => sum + orZero(event.row.latency), 0),
			2,
		);
	}

	/** The distinct id it is put down to, and that event's person, merges applied. */
	get person(): { distinct_id: string; person_id: string | null } | null {
		const row = traceDistinctRow(this.events.map((event) => event.row));
		return row ? { distinct_id: row.distinct_id, person_id: row.person_id } : null;
	}

	/** The distinct tools its generations called, from `$ai_tools_called`, sorted. */
	get tools(): string[] {
		const tools = new Set<string>();
		for (const { row } of this.events) {
			if (row.event !== "$ai_generation" || !row.tools_called) continue;
			for (const tool of row.tools_called.split(",")) if (tool !== "") tools.add(tool);
		}
		return [...tools].sort(compareText);
	}

	/** The earliest `$ai_trace` event's state that it has, as its JSON text. */
	private state(pick: (row: AiRow) => string | null | undefined): string | null {
		for (const event of this.events) {
			const raw = event.isTraceEvent ? pick(event.row) : null;
			if (raw && raw !== "null" && raw !== '""') return raw;
		}
		return null;
	}

	get inputState(): unknown {
		return parsedState(this.state((row) => row.input_state));
	}

	get outputState(): unknown {
		return parsedState(this.state((row) => row.output_state));
	}

	/**
	 * What PostHog's list previews of a trace, 2,000 characters of each: the
	 * earliest `$ai_trace` event's states, else the latest generation's
	 * `$ai_input` and `$ai_output_choices`.
	 */
	get preview(): { input: string | null; output: string | null } {
		const latest = (pick: (row: AiRow) => string | null | undefined) => {
			let found: string | null = null;
			let at = Number.NEGATIVE_INFINITY;
			for (const { row } of this.events) {
				const text = row.event === "$ai_generation" ? pick(row) : null;
				if (text && row.timestamp >= at) {
					found = text;
					at = row.timestamp;
				}
			}
			return found;
		};
		return {
			input:
				statePreview(this.state((row) => row.input_state)) ?? latest((row) => row.input_preview),
			output:
				statePreview(this.state((row) => row.output_state)) ?? latest((row) => row.output_preview),
		};
	}

	/** The latest generation, which a person would see: `thread_node_ids`. */
	get thread(): string | null {
		return pickUserVisibleGeneration(this.events)?.id ?? null;
	}

	/** The tree of its operations. */
	tree(): TreeNode[] {
		return buildTree(this.events, this.id);
	}
}

/** Text in code unit order, as `sort` with no comparator, and SQL's binary collation. */
export function compareText(a: string, b: string): number {
	return a < b ? -1 : a > b ? 1 : 0;
}
