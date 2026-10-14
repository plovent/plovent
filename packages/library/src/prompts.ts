/**
 * The project's prompts (API.md §5.42): PostHog's managed prompts
 * (`products/ai_observability/backend/models/llm_prompt.py`,
 * `prompt_references.py`, `posthog/api/services/llm_prompt.py`,
 * `posthog/api/llm_prompt_serializers.py` and `posthog/llm_prompt.py` at
 * `019dfc5109`), kept beside the project's other saved things.
 *
 * A prompt is a name and a numbered history of versions, each a row: its
 * content — any JSON, a text prompt being a JSON string — and its `config`,
 * an object or nothing. Rows are never changed: a publish writes the next
 * version from the latest, which `base_version` must be. Labels are movable
 * pointers from a name to one version of a prompt, which an SDK fetches by.
 * A reference, `@@@prompt:name=…|version=N@@@` or `…|label=…@@@`, splices
 * another prompt's text into a text prompt's at fetch, one level deep.
 *
 * PostHog's rules and words throughout: a name unique among the live, and
 * freed by an archive; 2,000 versions and 50 labels a prompt; 20 references
 * a prompt; 1,000,000 bytes a payload, and a prompt with its references
 * spliced in. One object writes, each write in one transaction, so PostHog's
 * row locks, races and deadlock answers have no counterpart here.
 *
 * Within a Durable Object's SQL: no query binds more than its 100
 * parameters, and no row holds more than its 2 MB — a version's config is
 * kept apart from its content, a prompt's outline is read from its text
 * rather than kept, and each row is weighed as it is written. PostHog
 * weighs a payload as Python writes it, and the JSON kept here can be
 * several times that (`1e20` is twenty-one digits), so a version whose rows
 * would pass the limit is refused, `limit_exceeded`, where PostHog's
 * Postgres would keep it.
 */

import { inParts, rowOverflow, rowOverflowDetail, uuidT } from "@plovent/schema";
import {
	byCodePoint,
	charCount,
	codePointSlice,
	markdownOutline,
	type OutlineEntry,
	utf8Size,
} from "@plovent/skills";
import type { Writer } from "./object.ts";
import { type Outcome, refuse, written } from "./refusals.ts";
import { marks, parsed, type Sql, type Transact } from "./sql.ts";

/** The prompts' tables, as the eleventh migration makes them. */
export const PROMPT_TABLES: readonly string[] = [
	// A row a version: its content as JSON, whether that is text, and the
	// size PostHog's list orders by, kept at write.
	`CREATE TABLE prompts (
		seq INTEGER PRIMARY KEY AUTOINCREMENT,
		id TEXT NOT NULL UNIQUE,
		name TEXT NOT NULL,
		version INTEGER NOT NULL,
		is_latest INTEGER NOT NULL DEFAULT 1,
		deleted INTEGER NOT NULL DEFAULT 0,
		prompt TEXT NOT NULL,
		is_text INTEGER NOT NULL,
		size_bytes INTEGER NOT NULL,
		version_description TEXT,
		created_by TEXT NOT NULL,
		created_at INTEGER NOT NULL,
		updated_at INTEGER NOT NULL
	)`,
	// PostHog's two constraints, among live rows: one row a version, one latest a name.
	"CREATE UNIQUE INDEX prompts_live_version ON prompts (name, version) WHERE deleted = 0",
	"CREATE UNIQUE INDEX prompts_live_latest ON prompts (name) WHERE deleted = 0 AND is_latest = 1",
	// A version's config, apart from its content: each may be 1,000,000
	// bytes, and a Durable Object's row holds 2 MB.
	"CREATE TABLE prompt_configs (prompt_seq INTEGER PRIMARY KEY, config TEXT NOT NULL)",
	// A label points at one version row; a prompt has each label once.
	`CREATE TABLE prompt_labels (
		id TEXT PRIMARY KEY,
		prompt_name TEXT NOT NULL,
		name TEXT NOT NULL,
		prompt_seq INTEGER NOT NULL,
		created_by TEXT NOT NULL,
		created_at INTEGER NOT NULL,
		updated_at INTEGER NOT NULL
	) WITHOUT ROWID`,
	"CREATE UNIQUE INDEX prompt_labels_name ON prompt_labels (prompt_name, name)",
	"CREATE INDEX prompt_labels_seq ON prompt_labels (prompt_seq)",
	// PostHog's `LLMPromptDependency`: each reference a version's content
	// holds, once however often it is written, by version or by label.
	`CREATE TABLE prompt_references (
		prompt_seq INTEGER NOT NULL,
		parent_name TEXT NOT NULL,
		child_name TEXT NOT NULL,
		child_version INTEGER,
		child_label TEXT,
		CHECK ((child_version IS NULL) <> (child_label IS NULL))
	)`,
	"CREATE INDEX prompt_references_child ON prompt_references (child_name)",
	"CREATE INDEX prompt_references_seq ON prompt_references (prompt_seq)",
];

/** PostHog's `MAX_PROMPT_PAYLOAD_BYTES`: a prompt's or a config's JSON, and a prompt with its references spliced in. */
export const MAX_PROMPT_PAYLOAD_BYTES = 1_000_000;
/** PostHog's `MAX_PROMPT_VERSION`. */
export const MAX_PROMPT_VERSION = 2000;
/** PostHog's `MAX_PROMPT_LABELS`, a prompt's. */
export const MAX_PROMPT_LABELS = 50;
/** PostHog's `MAX_PROMPT_REFERENCES`: distinct references a prompt's content holds. */
export const MAX_PROMPT_REFERENCES = 20;
/** PostHog's `MAX_ACTIVE_REFERENCE_RESULTS`: the prompts a listing of what references one names. */
export const MAX_ACTIVE_REFERENCE_RESULTS = 100;
/** PostHog's preview: the first 160 characters, and `...` where there were more. */
const PREVIEW_CHARACTERS = 160;
/** Prompts a search reads at once: each may be a megabyte. */
const SEARCH_BATCH = 10;

// ---------------------------------------------------------------------------
// Content, as PostHog writes it out.

type JsonStyle = "compact" | "default" | "indent";

/**
 * A number as Python's `json` writes it: an integer whole, a float by its
 * shortest digits, in exponent form below 1e-4 and from 1e16. JSON's `1.0`
 * reaches here as 1, an integer: what JavaScript reads cannot tell them apart.
 */
function pythonNumber(value: number): string {
	if (Number.isSafeInteger(value)) return String(value);
	const [mantissa, power] = value.toExponential().split("e") as [string, string];
	const exp = Number(power);
	const sign = mantissa.startsWith("-") ? "-" : "";
	const digits = mantissa.replace("-", "").replace(".", "");
	if (exp < -4 || exp >= 16) {
		const body = digits.length > 1 ? `${digits[0]}.${digits.slice(1)}` : digits;
		const size = Math.abs(exp);
		return `${sign}${body}e${exp < 0 ? "-" : "+"}${size < 10 ? `0${size}` : size}`;
	}
	if (exp < 0) return `${sign}0.${"0".repeat(-exp - 1)}${digits}`;
	const whole = digits.slice(0, exp + 1).padEnd(exp + 1, "0");
	return `${sign}${whole}.${digits.slice(exp + 1) || "0"}`;
}

/**
 * Python's `json.dumps(value, ensure_ascii=False)`: `compact` with PostHog's
 * `separators=(",", ":")`, as it weighs a payload; `default`, `", "` and
 * `": "`, as it writes a JSON prompt out as text; `indent`, two spaces, as
 * it lays one out to edit. Keys keep the order they were read in.
 */
export function pythonJson(value: unknown, style: JsonStyle = "default", depth = 0): string {
	if (value === null || value === undefined) return "null";
	if (typeof value === "string") return JSON.stringify(value);
	if (typeof value === "number") return pythonNumber(value);
	if (typeof value === "boolean") return value ? "true" : "false";
	const item = style === "default" ? ", " : ",";
	const key = style === "compact" ? ":" : ": ";
	const open = style === "indent" ? `\n${"  ".repeat(depth + 1)}` : "";
	const close = style === "indent" ? `\n${"  ".repeat(depth)}` : "";
	const between = `${item}${open}`;
	if (Array.isArray(value)) {
		if (value.length === 0) return "[]";
		const parts = value.map((one) => pythonJson(one, style, depth + 1));
		return `[${open}${parts.join(between)}${close}]`;
	}
	const entries = Object.entries(value as Record<string, unknown>);
	if (entries.length === 0) return "{}";
	const parts = entries.map(
		([name, one]) => `${JSON.stringify(name)}${key}${pythonJson(one, style, depth + 1)}`,
	);
	return `{${open}${parts.join(between)}${close}}`;
}

/** PostHog's `normalize_prompt_to_string`: text as it is, any other JSON written out. */
export const promptText = (value: unknown): string =>
	typeof value === "string" ? value : pythonJson(value);

/** PostHog's `validate_prompt_payload_size`'s measure: the compact JSON's bytes. */
export const payloadBytes = (value: unknown): number => utf8Size(pythonJson(value, "compact"));

/** PostHog's `get_prompt_outline`: the Markdown headings of a prompt's text, none of other JSON. */
export const promptOutline = (value: unknown): OutlineEntry[] => markdownOutline(promptText(value));

/** PostHog's `prompt_preview`: the first 160 characters of a prompt's text, `...` where there were more. */
export function promptPreview(text: string): string {
	return (
		codePointSlice(text, 0, PREVIEW_CHARACTERS) +
		(charCount(text) > PREVIEW_CHARACTERS ? "..." : "")
	);
}

// ---------------------------------------------------------------------------
// References.

/**
 * PostHog's `PROMPT_REFERENCE_REGEX`: a name of PostHog's characters, and
 * a version of at most nine digits without a leading zero or a label of
 * PostHog's, each within its column's length. Anything else is text.
 */
const REFERENCE_SOURCE =
	"@@@prompt:name=([A-Za-z0-9_-]{1,255})\\|(?:version=([1-9][0-9]{0,8})|label=([a-z0-9](?:[a-z0-9._-]{0,126}[a-z0-9])?))@@@";
const REFERENCE = new RegExp(REFERENCE_SOURCE);
const references = () => new RegExp(REFERENCE_SOURCE, "g");

/** One `@@@prompt:…@@@` tag: a version pinned, or a label followed, never both. */
export interface PromptReference {
	name: string;
	version: number | null;
	label: string | null;
}

/** PostHog's `parse_prompt_references`: every tag, in the order written, repeats and all. */
export function parsePromptReferences(text: string): PromptReference[] {
	return [...text.matchAll(references())].map((match) => ({
		name: match[1] as string,
		version: match[2] === undefined ? null : Number(match[2]),
		label: match[3] ?? null,
	}));
}

/** Whether text holds a tag. */
export const holdsReferences = (text: string): boolean => REFERENCE.test(text);

const referenceKey = (reference: PromptReference): string =>
	JSON.stringify([reference.name, reference.version, reference.label]);

/** A reference spliced into what a fetch answers: the version its text was, and the label it followed, if one. */
export interface ResolvedReference {
	name: string;
	version: number;
	label: string | null;
}

/**
 * Why a prompt's references could not be spliced in, PostHog's
 * `PromptReferenceResolutionError`: 404 when what it names is gone, 409 when
 * it is in a state writes refuse to make, the name of the prompt at fault.
 */
export interface ReferenceProblem {
	status: 404 | 409;
	reference_name: string;
	detail: string;
}

class Unresolvable extends Error {
	readonly problem: ReferenceProblem;
	constructor(problem: ReferenceProblem) {
		super(problem.detail);
		this.problem = problem;
	}
}

/** The text a reference splices in, by its tag, kept across a request's prompts. */
type Spliced = Map<string, { text: string; version: number }>;

// ---------------------------------------------------------------------------
// Shapes.

/** A version of a prompt, as PostHog's `LLMPromptSerializer` shows it. */
export interface StoredPrompt {
	/** The version's own id, a time-ordered UUID, PostHog's per version. */
	id: string;
	name: string;
	/** Its content as served: a text prompt's text, other JSON written out as Python writes it. */
	prompt: string;
	/** Whether its content is text, where references live. */
	text: boolean;
	config: Record<string, unknown> | null;
	version: number;
	version_description: string | null;
	/** The token that wrote this version, or `oauth:<id>`. */
	created_by: string;
	created_at: number;
	updated_at: number;
	deleted: boolean;
	is_latest: boolean;
	latest_version: number;
	version_count: number;
	first_version_created_at: number;
	outline: OutlineEntry[];
	/** The labels pointing at this version, by name. */
	labels: string[];
}

/** A label of a prompt, as PostHog's `LLMPromptLabelSerializer` shows it. */
export interface StoredPromptLabel {
	id: string;
	name: string;
	prompt_name: string;
	version: number;
	created_by: string;
	created_at: number;
	updated_at: number;
}

/** A prompt as a fetch by name answers it, PostHog's `LLMPromptPublicSerializer`. */
export interface FetchedPrompt {
	id: string;
	name: string;
	/** As served: its references spliced in where asked. */
	prompt: string;
	config: Record<string, unknown> | null;
	version: number;
	created_at: number;
	updated_at: number;
	deleted: false;
	/** The label it was fetched by. */
	label?: string;
	is_latest: boolean;
	latest_version: number;
	version_count: number;
	first_version_created_at: number;
	/** Where references were resolved: what was spliced in, in order of first appearance. */
	resolved_references?: ResolvedReference[];
	/** The headings of what is served. */
	outline: OutlineEntry[];
}

/** A prompt as a list shows it, PostHog's `LLMPromptListSerializer`: its content, a preview or neither. */
export interface PromptListRow extends Omit<StoredPrompt, "prompt"> {
	prompt?: string;
	prompt_preview?: string;
	prompt_size_bytes: number;
	/** Every label of the prompt, on any version. */
	all_labels: Array<{ name: string; version: number }>;
	/** Null unless a labeled list resolved references. */
	resolved_references: ResolvedReference[] | null;
}

/** A version's summary, PostHog's `LLMPromptVersionSummarySerializer`. */
export interface PromptVersionSummary {
	id: string;
	version: number;
	version_description: string | null;
	created_by: string;
	created_at: number;
	is_latest: boolean;
	labels: string[];
}

/** A prompt that references another, with the label it follows or the version it pins. */
export interface PromptReferencedBy {
	name: string;
	label: string | null;
	version: number | null;
}

/** PostHog's list orderings: by a field, `-` first for descending. */
export const PROMPT_ORDERINGS = [
	"name",
	"-name",
	"created_at",
	"-created_at",
	"updated_at",
	"-updated_at",
	"version",
	"-version",
	"latest_version",
	"-latest_version",
	"version_count",
	"-version_count",
	"first_version_created_at",
	"-first_version_created_at",
	"prompt_size_bytes",
	"-prompt_size_bytes",
] as const;

export type PromptOrdering = (typeof PROMPT_ORDERINGS)[number];

/** How much of each prompt a list or a fetch answers: PostHog's `content`. */
export type PromptContent = "full" | "preview" | "none";

export interface PromptListQuery {
	/** In the name or the content as PostgreSQL writes JSON out, any case. */
	search?: string;
	/** Written by this token, or `oauth:<id>`. */
	created_by?: string;
	/** Each prompt at the version this label points to, those without it left out; else the latest. */
	label?: string;
	content: PromptContent;
	/** With `label` and full content: references spliced in. */
	resolve: boolean;
	order_by: PromptOrdering;
	limit: number;
	offset: number;
	/** The most a page's content may weigh, in bytes: it ends before the prompt that would pass it, never empty. */
	max_bytes: number;
}

export interface NewPrompt extends Writer {
	name: string;
	/** Any JSON: text is a JSON string. */
	prompt: unknown;
	config: Record<string, unknown> | null;
	version_description: string | null;
}

/** A publish, PostHog's `publish_prompt_version`: from `base_version`, the latest. */
export interface PromptPublish extends Writer {
	base_version: number;
	prompt?: unknown;
	edits?: Array<{ old: string; new: string }>;
	/** Left out, the latest's is carried forward; null clears it. */
	config?: Record<string, unknown> | null;
	version_description: string | null;
}

interface PromptRow extends Record<string, SqlStorageValue> {
	seq: number;
	id: string;
	name: string;
	version: number;
	is_latest: number;
	deleted: number;
	prompt: string;
	is_text: number;
	size_bytes: number;
	version_description: string | null;
	created_by: string;
	created_at: number;
	updated_at: number;
}

/** What a list sorts by: a row less its content, and its name's history. */
interface Candidate extends Record<string, SqlStorageValue> {
	seq: number;
	id: string;
	name: string;
	version: number;
	created_at: number;
	updated_at: number;
	size_bytes: number;
	latest_version: number;
	version_count: number;
	first_version_created_at: number | null;
}

/** What a version's summary reads. */
interface SummaryRow extends Record<string, SqlStorageValue> {
	seq: number;
	id: string;
	version: number;
	is_latest: number;
	version_description: string | null;
	created_by: string;
	created_at: number;
}

interface LabelRow extends Record<string, SqlStorageValue> {
	id: string;
	prompt_name: string;
	name: string;
	prompt_seq: number;
	created_by: string;
	created_at: number;
	updated_at: number;
	version: number;
}

interface History {
	latest_version: number;
	version_count: number;
	first_version_created_at: number;
}

/** Each live name's history: how many versions, the latest, and when version 1 was written. */
const HISTORY_SQL = `SELECT name, max(version) AS latest_version, count(*) AS version_count,
	min(CASE WHEN version = 1 THEN created_at END) AS first_version_created_at
	FROM prompts WHERE deleted = 0 GROUP BY name`;

/** A row's content, read back. */
const contentOf = (row: { prompt: string }): unknown => JSON.parse(row.prompt) as unknown;

/** A list's order: PostHog's field, ascending or with `-` descending, then `-id`. */
function ordering(order: PromptOrdering): (a: Candidate, b: Candidate) => number {
	const descending = order.startsWith("-");
	const field = (descending ? order.slice(1) : order) as Exclude<PromptOrdering, `-${string}`>;
	const value = (row: Candidate): number | string =>
		field === "name"
			? row.name
			: field === "prompt_size_bytes"
				? row.size_bytes
				: field === "first_version_created_at"
					? (row.first_version_created_at ?? row.created_at)
					: row[field];
	return (a, b) => {
		const left = value(a);
		const right = value(b);
		const by = left < right ? -1 : left > right ? 1 : 0;
		if (by !== 0) return descending ? -by : by;
		return a.id < b.id ? 1 : a.id > b.id ? -1 : 0;
	};
}

/**
 * Python's `uuid.UUID(text)`: braces, hyphens and a `urn:uuid:` prefix
 * aside, 32 hex digits; as the canonical lower-case form, or null.
 */
export function uuidOf(text: string): string | null {
	const hex = text
		.replaceAll("urn:", "")
		.replaceAll("uuid:", "")
		.replace(/^[{}]+|[{}]+$/g, "")
		.replaceAll("-", "");
	if (!/^[0-9a-fA-F]{32}$/.test(hex)) return null;
	const h = hex.toLowerCase();
	return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/** Python's `str.count`: non-overlapping occurrences. */
function occurrences(text: string, needle: string): number {
	let count = 0;
	let at = text.indexOf(needle);
	while (at !== -1) {
		count++;
		at = text.indexOf(needle, at + needle.length);
	}
	return count;
}

const editRefusal = (detail: string, index: number) =>
	refuse(400, "invalid_value", detail, "edits", { edit_index: index });

/**
 * PostHog's `apply_prompt_edits`: each edit's `old` found exactly once, in
 * order; JSON laid out with two spaces to be edited, and read back.
 */
function applyEdits(content: unknown, edits: ReadonlyArray<{ old: string; new: string }>): unknown {
	const isText = typeof content === "string";
	let text = isText ? content : pythonJson(content, "indent");
	edits.forEach((edit, index) => {
		const count = occurrences(text, edit.old);
		if (count === 0) throw editRefusal("Text to replace was not found in the prompt.", index);
		if (count > 1)
			throw editRefusal(
				`Text to replace matches ${count} times — provide more context to make it unique.`,
				index,
			);
		const at = text.indexOf(edit.old);
		text = `${text.slice(0, at)}${edit.new}${text.slice(at + edit.old.length)}`;
	});
	let result: unknown = text;
	if (!isText) {
		try {
			result = JSON.parse(text) as unknown;
		} catch (error) {
			throw editRefusal(
				`Edits produced invalid JSON: ${error instanceof Error ? error.message : "it is not JSON"}`,
				edits.length - 1,
			);
		}
	}
	if (payloadBytes(result) > MAX_PROMPT_PAYLOAD_BYTES)
		throw editRefusal(
			`Resulting prompt exceeds the ${MAX_PROMPT_PAYLOAD_BYTES} byte size limit.`,
			edits.length - 1,
		);
	return result;
}

/** The project's prompts, over the library object's SQL: each write one transaction. */
export class Prompts {
	private readonly sql: Sql;
	private readonly transact: Transact;

	constructor(sql: Sql, transact: Transact) {
		this.sql = sql;
		this.transact = transact;
	}

	// ---- Reading ------------------------------------------------------------

	private latestRow(name: string): PromptRow | null {
		return (
			this.sql
				.exec<PromptRow>(
					"SELECT * FROM prompts WHERE name = ? AND deleted = 0 AND is_latest = 1",
					name,
				)
				.toArray()[0] ?? null
		);
	}

	private versionRow(name: string, version: number): PromptRow | null {
		return (
			this.sql
				.exec<PromptRow>(
					"SELECT * FROM prompts WHERE name = ? AND version = ? AND deleted = 0",
					name,
					version,
				)
				.toArray()[0] ?? null
		);
	}

	private rowBySeq(seq: number): PromptRow | null {
		return (
			this.sql.exec<PromptRow>("SELECT * FROM prompts WHERE seq = ?", seq).toArray()[0] ?? null
		);
	}

	private configOf(seq: number): Record<string, unknown> | null {
		return parsed<Record<string, unknown> | null>(
			this.sql
				.exec<{ config: string }>("SELECT config FROM prompt_configs WHERE prompt_seq = ?", seq)
				.toArray()[0]?.config,
			null,
		);
	}

	private labelRow(name: string, label: string): LabelRow | null {
		return (
			this.sql
				.exec<LabelRow>(
					`SELECT l.*, p.version FROM prompt_labels l JOIN prompts p ON p.seq = l.prompt_seq
					 WHERE l.prompt_name = ? AND l.name = ?`,
					name,
					label,
				)
				.toArray()[0] ?? null
		);
	}

	/** The live version a label points to. */
	private labeledRow(name: string, label: string): PromptRow | null {
		const found = this.labelRow(name, label);
		if (!found) return null;
		const row = this.rowBySeq(found.prompt_seq);
		return row && row.deleted === 0 ? row : null;
	}

	private live(name: string): boolean {
		return (
			this.sql
				.exec<{ n: number }>(
					"SELECT count(*) AS n FROM prompts WHERE name = ? AND deleted = 0",
					name,
				)
				.toArray()[0]?.n !== 0
		);
	}

	private liveVersions(name: string): number[] {
		return this.sql
			.exec<{ version: number }>(
				"SELECT version FROM prompts WHERE name = ? AND deleted = 0 ORDER BY version, created_at, id",
				name,
			)
			.toArray()
			.map((row) => row.version);
	}

	/**
	 * A path's prompt, PostHog's `_resolve_prompt_name`: a name, or the id of
	 * any of its versions, a name like a UUID winning the tie. Null for an id
	 * no live version has.
	 */
	resolveName(segment: string): string | null {
		const id = uuidOf(segment);
		if (id === null || this.live(segment)) return segment;
		return (
			this.sql
				.exec<{ name: string }>("SELECT name FROM prompts WHERE id = ? AND deleted = 0", id)
				.toArray()[0]?.name ?? null
		);
	}

	private history(name: string): History | null {
		const row = this.sql
			.exec<{
				latest_version: number | null;
				version_count: number;
				first_version_created_at: number | null;
			}>(
				`SELECT max(version) AS latest_version, count(*) AS version_count,
					min(CASE WHEN version = 1 THEN created_at END) AS first_version_created_at
				 FROM prompts WHERE deleted = 0 AND name = ?`,
				name,
			)
			.toArray()[0];
		if (!row || row.latest_version === null) return null;
		return {
			latest_version: row.latest_version,
			version_count: row.version_count,
			first_version_created_at: row.first_version_created_at ?? 0,
		};
	}

	/** The labels pointing at each of these versions, by name. */
	private labelsOn(seqs: readonly number[]): Map<number, string[]> {
		const out = new Map<number, string[]>();
		const rows = inParts(seqs).flatMap((part) =>
			this.sql
				.exec<{ prompt_seq: number; name: string }>(
					`SELECT prompt_seq, name FROM prompt_labels WHERE prompt_seq IN (${marks(part)})`,
					...part,
				)
				.toArray(),
		);
		for (const row of rows) out.set(row.prompt_seq, [...(out.get(row.prompt_seq) ?? []), row.name]);
		for (const names of out.values()) names.sort(byCodePoint);
		return out;
	}

	/** A version as PostHog's serializer shows it, less its content: its history its name's. */
	private viewOf(
		row: PromptRow | Candidate,
		content: unknown,
		history: History | null,
		labels: string[],
	): Omit<StoredPrompt, "prompt"> {
		const full = row as PromptRow;
		return {
			id: row.id,
			name: row.name,
			text: typeof content === "string",
			config: this.configOf(row.seq),
			version: row.version,
			version_description: full.version_description,
			created_by: full.created_by,
			created_at: row.created_at,
			updated_at: row.updated_at,
			deleted: full.deleted === 1,
			is_latest: full.is_latest === 1,
			latest_version: history?.latest_version ?? row.version,
			version_count: history?.version_count ?? 1,
			first_version_created_at:
				history && history.first_version_created_at !== 0
					? history.first_version_created_at
					: row.created_at,
			outline: promptOutline(content),
			labels,
		};
	}

	private stored(row: PromptRow): StoredPrompt {
		const content = contentOf(row);
		const view = this.viewOf(
			row,
			content,
			this.history(row.name),
			this.labelsOn([row.seq]).get(row.seq) ?? [],
		);
		return { ...view, prompt: promptText(content) };
	}

	/**
	 * PostHog's `assemble_prompt_payload`: each tag replaced by the text of
	 * the version it names, read once a request however often it is
	 * written, refused rather than answered with a tag or a hole; what was
	 * spliced in, in order of first appearance.
	 */
	private assemble(
		name: string,
		text: string,
		spliced: Spliced,
	): { prompt: string; resolved_references: ResolvedReference[] } {
		if (!holdsReferences(text)) return { prompt: text, resolved_references: [] };
		const resolved: ResolvedReference[] = [];
		const seen = new Set<string>();
		let bytes = utf8Size(text);
		const prompt = text.replace(
			references(),
			(tag, child: string, pinned: string | undefined, followed: string | undefined) => {
				const reference = {
					name: child,
					version: pinned === undefined ? null : Number(pinned),
					label: followed ?? null,
				};
				const key = referenceKey(reference);
				let found = spliced.get(key);
				if (!found) {
					const row =
						reference.version === null
							? this.labeledRow(child, reference.label as string)
							: this.versionRow(child, reference.version);
					if (!row) {
						const selector =
							reference.version === null
								? `label '${reference.label}'`
								: `version ${reference.version}`;
						throw new Unresolvable({
							status: 404,
							reference_name: child,
							detail: `This prompt references '${child}' at ${selector}, which no longer exists.`,
						});
					}
					if (row.is_text !== 1)
						throw new Unresolvable({
							status: 409,
							reference_name: child,
							detail: `The referenced prompt '${child}' is not plain text and cannot be spliced in.`,
						});
					const childText = contentOf(row) as string;
					if (holdsReferences(childText))
						throw new Unresolvable({
							status: 409,
							reference_name: child,
							detail: `The referenced prompt '${child}' contains references of its own and cannot be spliced in.`,
						});
					found = { text: childText, version: row.version };
					spliced.set(key, found);
				}
				if (!seen.has(key)) {
					seen.add(key);
					resolved.push({ name: child, version: found.version, label: reference.label });
				}
				bytes += utf8Size(found.text) - utf8Size(tag);
				if (bytes > MAX_PROMPT_PAYLOAD_BYTES)
					throw new Unresolvable({
						status: 409,
						reference_name: name,
						detail: `The prompt with all referenced content included exceeds ${MAX_PROMPT_PAYLOAD_BYTES} bytes. Shorten the prompt or its referenced prompts.`,
					});
				return found.text;
			},
		);
		return { prompt, resolved_references: resolved };
	}

	/**
	 * PostHog's fetch by name (`get_prompt_by_name_from_cache` and the view's
	 * `get_by_name`): the latest version, the one asked, or the one a label
	 * points to, with its name's history; its references spliced in where
	 * `resolve` asks. `missing` where there is none: `id` where the path
	 * names a version's id no live version has, which PostHog answers before
	 * it looks for the version asked.
	 */
	fetch(
		segment: string,
		selector: { version?: number; label?: string },
		resolve: boolean,
	):
		| { prompt: FetchedPrompt }
		| { missing: "id" | "version" }
		| { unresolvable: ReferenceProblem } {
		const name = this.resolveName(segment);
		if (name === null) return { missing: "id" };
		const latest = this.latestRow(name);
		if (!latest) return { missing: "version" };
		let row: PromptRow | null;
		if (selector.label !== undefined) row = this.labeledRow(name, selector.label);
		else if (selector.version === undefined || selector.version === latest.version) row = latest;
		else row = this.versionRow(name, selector.version);
		if (!row) return { missing: "version" };
		const view = this.stored(row);
		let served = view.prompt;
		let outline = view.outline;
		let resolved: ResolvedReference[] | undefined;
		if (resolve) {
			try {
				const assembled = view.text
					? this.assemble(name, served, new Map())
					: { prompt: served, resolved_references: [] };
				if (assembled.prompt !== served) outline = markdownOutline(assembled.prompt);
				served = assembled.prompt;
				resolved = assembled.resolved_references;
			} catch (error) {
				if (error instanceof Unresolvable) return { unresolvable: error.problem };
				throw error;
			}
		}
		return {
			prompt: {
				id: view.id,
				name: view.name,
				prompt: served,
				config: view.config,
				version: view.version,
				created_at: view.created_at,
				updated_at: view.updated_at,
				deleted: false,
				...(selector.label === undefined ? {} : { label: selector.label }),
				is_latest: view.version === view.latest_version,
				latest_version: view.latest_version,
				version_count: view.version_count,
				first_version_created_at: view.first_version_created_at,
				...(resolved === undefined ? {} : { resolved_references: resolved }),
				outline,
			},
		};
	}

	/**
	 * PostHog's list: each live prompt at its latest version, or at the one
	 * `label` points to; `search` in the name or the content, any case;
	 * PostHog's orderings, `-id` after each; a page of them. A labeled list
	 * of full content splices references in, a prompt whose references
	 * cannot resolve failing it whole, as PostHog fails it: a short page reads
	 * as the last. `count` is every prompt the list holds.
	 */
	list(
		query: PromptListQuery,
	): { prompts: PromptListRow[]; count: number } | { unresolvable: ReferenceProblem } {
		const where = ["p.deleted = 0"];
		const bindings: unknown[] = [];
		if (query.label !== undefined) {
			where.push("p.seq IN (SELECT prompt_seq FROM prompt_labels WHERE name = ?)");
			bindings.push(query.label);
		} else where.push("p.is_latest = 1");
		if (query.created_by !== undefined) {
			where.push("p.created_by = ?");
			bindings.push(query.created_by);
		}
		let candidates = this.sql
			.exec<Candidate>(
				`SELECT p.seq, p.id, p.name, p.version, p.created_at, p.updated_at, p.size_bytes,
					h.latest_version, h.version_count, h.first_version_created_at
				 FROM prompts p JOIN (${HISTORY_SQL}) h ON h.name = p.name WHERE ${where.join(" AND ")}`,
				...bindings,
			)
			.toArray();
		const search = query.search?.toLowerCase();
		if (search) {
			const kept = this.searched(where, bindings, search);
			candidates = candidates.filter((one) => kept.has(one.seq));
		}
		candidates.sort(ordering(query.order_by));
		const page = candidates.slice(query.offset, query.offset + query.limit);
		const labels = this.labelsOn(page.map((one) => one.seq));
		const allLabels = this.allLabels([...new Set(page.map((one) => one.name))]);
		const rows: PromptListRow[] = [];
		const spliced: Spliced = new Map();
		let bytes = 0;
		for (const candidate of page) {
			const row = this.rowBySeq(candidate.seq) as PromptRow;
			const content = contentOf(row);
			const text = promptText(content);
			const out: PromptListRow = {
				...this.viewOf(
					row,
					content,
					{
						latest_version: candidate.latest_version,
						version_count: candidate.version_count,
						first_version_created_at: candidate.first_version_created_at ?? 0,
					},
					labels.get(row.seq) ?? [],
				),
				prompt_size_bytes: row.size_bytes,
				all_labels: allLabels.get(row.name) ?? [],
				resolved_references: null,
			};
			if (query.content === "preview") out.prompt_preview = promptPreview(text);
			if (query.content === "full") {
				out.prompt = text;
				if (query.label !== undefined && query.resolve) {
					if (!out.text || !holdsReferences(text)) out.resolved_references = [];
					else {
						try {
							const assembled = this.assemble(row.name, text, spliced);
							out.prompt = assembled.prompt;
							out.resolved_references = assembled.resolved_references;
							out.outline = markdownOutline(assembled.prompt);
						} catch (error) {
							if (!(error instanceof Unresolvable)) throw error;
							return {
								unresolvable: {
									...error.problem,
									detail: `Prompt '${row.name}': ${error.problem.detail}`,
								},
							};
						}
					}
				}
				const weight = utf8Size(out.prompt);
				if (rows.length > 0 && bytes + weight > query.max_bytes) break;
				bytes += weight;
			}
			rows.push(out);
		}
		return { prompts: rows, count: candidates.length };
	}

	/**
	 * The rows a search keeps: the name or the content as PostgreSQL writes
	 * JSON out, holding the text in any case, as PostHog's `icontains` asks;
	 * read a few at a time, so no search holds every prompt's content at once.
	 */
	private searched(
		where: readonly string[],
		bindings: readonly unknown[],
		search: string,
	): Set<number> {
		const kept = new Set<number>();
		let after = 0;
		for (;;) {
			const batch = this.sql
				.exec<{ seq: number; name: string; prompt: string }>(
					`SELECT p.seq, p.name, p.prompt FROM prompts p WHERE ${where.join(" AND ")} AND p.seq > ?
					 ORDER BY p.seq LIMIT ?`,
					...bindings,
					after,
					SEARCH_BATCH,
				)
				.toArray();
			if (batch.length === 0) return kept;
			for (const row of batch) {
				if (
					row.name.toLowerCase().includes(search) ||
					pythonJson(contentOf(row)).toLowerCase().includes(search)
				)
					kept.add(row.seq);
				after = row.seq;
			}
		}
	}

	/** Every label of these prompts, on any version: PostHog's `all_labels`. */
	private allLabels(
		names: readonly string[],
	): Map<string, Array<{ name: string; version: number }>> {
		const out = new Map<string, Array<{ name: string; version: number }>>();
		const rows = inParts(names).flatMap((part) =>
			this.sql
				.exec<{ prompt_name: string; name: string; version: number }>(
					`SELECT l.prompt_name, l.name, p.version FROM prompt_labels l JOIN prompts p ON p.seq = l.prompt_seq
					 WHERE l.prompt_name IN (${marks(part)})`,
					...part,
				)
				.toArray(),
		);
		for (const row of rows)
			out.set(row.prompt_name, [
				...(out.get(row.prompt_name) ?? []),
				{ name: row.name, version: row.version },
			]);
		for (const labels of out.values()) labels.sort((a, b) => byCodePoint(a.name, b.name));
		return out;
	}

	/**
	 * PostHog's `resolve/name/{name}/`: a version — the latest, the one
	 * asked, or the one of `version_id` — with a page of the prompt's
	 * versions, newest first, every label it has, and what references it.
	 * Null where there is no such version.
	 */
	versions(
		name: string,
		query: {
			version?: number;
			version_id?: string;
			limit: number;
			offset?: number;
			before_version?: number;
		},
	): {
		prompt: StoredPrompt;
		versions: PromptVersionSummary[];
		has_more: boolean;
		labels: StoredPromptLabel[];
		referenced_by: PromptReferencedBy[];
	} | null {
		let row: PromptRow | null;
		if (query.version_id !== undefined)
			row =
				this.sql
					.exec<PromptRow>(
						`SELECT * FROM prompts WHERE name = ? AND id = ? AND deleted = 0${query.version === undefined ? "" : " AND version = ?"}`,
						name,
						query.version_id,
						...(query.version === undefined ? [] : [query.version]),
					)
					.toArray()[0] ?? null;
		else
			row =
				query.version === undefined ? this.latestRow(name) : this.versionRow(name, query.version);
		if (!row) return null;
		const before = query.before_version;
		const page = this.sql
			.exec<SummaryRow>(
				`SELECT seq, id, version, is_latest, version_description, created_by, created_at
				 FROM prompts WHERE name = ? AND deleted = 0${before === undefined ? "" : " AND version < ?"}
				 ORDER BY version DESC, created_at DESC, id DESC LIMIT ? OFFSET ?`,
				name,
				...(before === undefined ? [] : [before]),
				query.limit + 1,
				before === undefined ? (query.offset ?? 0) : 0,
			)
			.toArray();
		const labels = this.labelsOn(page.map((one) => one.seq));
		return {
			prompt: this.stored(row),
			versions: page.slice(0, query.limit).map((one) => ({
				id: one.id,
				version: one.version,
				version_description: one.version_description,
				created_by: one.created_by,
				created_at: one.created_at,
				is_latest: one.is_latest === 1,
				labels: labels.get(one.seq) ?? [],
			})),
			has_more: page.length > query.limit,
			labels: this.sql
				.exec<LabelRow>(
					`SELECT l.*, p.version FROM prompt_labels l JOIN prompts p ON p.seq = l.prompt_seq
					 WHERE l.prompt_name = ?`,
					name,
				)
				.toArray()
				.map(labelOf)
				.sort((a, b) => byCodePoint(a.name, b.name)),
			referenced_by: this.referencesTo(name),
		};
	}

	/**
	 * PostHog's `get_active_references_to`: the prompts whose latest or
	 * labeled version references this one, with the label or version each
	 * uses, by name, at most 100. A reference only an old, unlabeled version
	 * holds cannot be fetched, and so does not count; nor does one to itself.
	 */
	referencesTo(child: string): PromptReferencedBy[] {
		return this.sql
			.exec<{ name: string; label: string | null; version: number | null }>(
				`SELECT DISTINCT r.parent_name AS name, r.child_label AS label, r.child_version AS version
				 FROM prompt_references r JOIN prompts p ON p.seq = r.prompt_seq
				 WHERE r.child_name = ? AND p.deleted = 0 AND r.parent_name <> ?
					AND (p.is_latest = 1 OR EXISTS (SELECT 1 FROM prompt_labels l WHERE l.prompt_seq = p.seq))
				 ORDER BY name, label IS NULL, label, version IS NULL, version
				 LIMIT ?`,
				child,
				child,
				MAX_ACTIVE_REFERENCE_RESULTS,
			)
			.toArray()
			.map((row) => ({ name: row.name, label: row.label, version: row.version }));
	}

	/** PostHog's `get_active_referencing_parent_names`: the names of those, sorted. */
	private referencingNames(child: string): string[] {
		return [...new Set(this.referencesTo(child).map((one) => one.name))].sort(byCodePoint);
	}

	/** PostHog's `get_active_parents_referencing_label`: those following this label, by name, at most 100. */
	referencingLabel(child: string, label: string): string[] {
		return this.sql
			.exec<{ name: string }>(
				`SELECT DISTINCT r.parent_name AS name FROM prompt_references r JOIN prompts p ON p.seq = r.prompt_seq
				 WHERE r.child_name = ? AND r.child_label = ? AND p.deleted = 0 AND r.parent_name <> ?
					AND (p.is_latest = 1 OR EXISTS (SELECT 1 FROM prompt_labels l WHERE l.prompt_seq = p.seq))
				 ORDER BY name LIMIT ?`,
				child,
				label,
				child,
				MAX_ACTIVE_REFERENCE_RESULTS,
			)
			.toArray()
			.map((row) => row.name)
			.sort(byCodePoint);
	}

	// ---- Writing ------------------------------------------------------------

	/**
	 * PostHog's `validate_prompt_references`: content whose references cannot
	 * resolve refused before its row is written; and none at all in a prompt
	 * others reference, so references stay one level deep.
	 */
	private checkReferences(name: string, content: unknown): void {
		if (parsePromptReferences(promptText(content)).length === 0) return;
		const referencedBy = this.referencingNames(name);
		if (referencedBy.length > 0)
			throw refuse(
				400,
				"referenced_prompt_cannot_reference",
				`This prompt is referenced by ${referencedBy.join(", ")}. A referenced prompt cannot contain references of its own.`,
			);
		this.checkTargets(name, content);
	}

	/**
	 * PostHog's `validate_reference_targets`: in text alone, at most 20, none
	 * to itself, each to a version or label there is, of text without
	 * references of its own; and the whole, spliced, at most 1,000,000 bytes,
	 * each tag weighed as often as it is written.
	 */
	private checkTargets(name: string, content: unknown): void {
		const text = promptText(content);
		const all = parsePromptReferences(text);
		const unique = [...new Map(all.map((one) => [referenceKey(one), one])).values()].sort(
			(a, b) =>
				byCodePoint(a.name, b.name) ||
				(a.version ?? 0) - (b.version ?? 0) ||
				byCodePoint(a.label ?? "", b.label ?? ""),
		);
		if (unique.length === 0) return;
		if (typeof content !== "string")
			throw refuse(
				400,
				"reference_in_non_text_prompt",
				"References are only supported in plain-text prompts. Move the reference into a plain-text prompt or remove it.",
			);
		if (unique.length > MAX_PROMPT_REFERENCES)
			throw refuse(
				400,
				"too_many_references",
				`A prompt can reference at most ${MAX_PROMPT_REFERENCES} other prompts. Remove some references and try again.`,
			);
		const counts = new Map<string, number>();
		for (const one of all) counts.set(referenceKey(one), (counts.get(referenceKey(one)) ?? 0) + 1);
		let bytes = utf8Size(text);
		for (const [tag] of text.matchAll(references())) bytes -= utf8Size(tag);
		const gone = (reference: PromptReference) =>
			refuse(
				400,
				"reference_not_found",
				`The referenced prompt '${reference.name}' does not exist. Create it first or remove the reference.`,
			);
		for (const reference of unique) {
			if (reference.name === name)
				throw refuse(
					400,
					"self_reference",
					`A prompt cannot reference itself. Remove the reference to '${reference.name}' or point it at another prompt.`,
				);
			let target: PromptRow | null;
			if (reference.version === null) {
				target = this.labeledRow(reference.name, reference.label as string);
				if (!target) {
					if (!this.live(reference.name)) throw gone(reference);
					throw refuse(
						400,
						"reference_label_not_found",
						`Prompt '${reference.name}' has no label '${reference.label}'. Create the label first or pin a version instead.`,
					);
				}
			} else {
				target = this.versionRow(reference.name, reference.version);
				if (!target) {
					if (!this.live(reference.name)) throw gone(reference);
					throw refuse(
						400,
						"reference_version_not_found",
						`Prompt '${reference.name}' has no version ${reference.version}. Pin an existing version or use a label.`,
					);
				}
			}
			if (target.is_text !== 1)
				throw refuse(
					400,
					"reference_not_text",
					`Prompt '${reference.name}' cannot be referenced because its content is not plain text.`,
				);
			const targetText = contentOf(target) as string;
			if (holdsReferences(targetText))
				throw refuse(
					400,
					"nested_reference",
					`Prompt '${reference.name}' contains references of its own. Referenced prompts cannot contain references.`,
				);
			bytes += utf8Size(targetText) * (counts.get(referenceKey(reference)) ?? 1);
		}
		if (bytes > MAX_PROMPT_PAYLOAD_BYTES)
			throw refuse(
				400,
				"assembled_too_large",
				`The prompt with all referenced content included exceeds ${MAX_PROMPT_PAYLOAD_BYTES} bytes. Shorten the prompt or its referenced prompts.`,
			);
	}

	/** A version written, its config beside it and its references recorded: PostHog's `record_prompt_references`. */
	private insertVersion(
		fields: {
			name: string;
			content: unknown;
			config: Record<string, unknown> | null;
			version: number;
			version_description: string | null;
		},
		writer: Writer,
	): PromptRow {
		const values = [
			uuidT(writer.now),
			fields.name,
			fields.version,
			JSON.stringify(fields.content),
			typeof fields.content === "string" ? 1 : 0,
			utf8Size(pythonJson(fields.content)),
			fields.version_description,
			writer.by,
			writer.now,
			writer.now,
		];
		const config = fields.config === null ? null : JSON.stringify(fields.config);
		// Each row as it would be written: the version's, with its sequence, `is_latest` and
		// `deleted`; its config's, with the version's sequence.
		const over =
			rowOverflow([0, ...values, 1, 0], { prompt: fields.content }) ??
			(config === null ? null : rowOverflow([0, config], { config: fields.config }));
		if (over)
			throw refuse(
				400,
				"limit_exceeded",
				rowOverflowDetail("A prompt's version", over),
				over.field,
			);
		this.sql.exec(
			`INSERT INTO prompts (id, name, version, is_latest, deleted, prompt, is_text, size_bytes,
				version_description, created_by, created_at, updated_at)
			 VALUES (?, ?, ?, 1, 0, ?, ?, ?, ?, ?, ?, ?)`,
			...values,
		);
		const row = this.latestRow(fields.name) as PromptRow;
		if (config !== null)
			this.sql.exec(
				"INSERT INTO prompt_configs (prompt_seq, config) VALUES (?, ?)",
				row.seq,
				config,
			);
		const seen = new Set<string>();
		for (const reference of parsePromptReferences(promptText(fields.content))) {
			const key = referenceKey(reference);
			if (seen.has(key)) continue;
			seen.add(key);
			this.sql.exec(
				"INSERT INTO prompt_references (prompt_seq, parent_name, child_name, child_version, child_label) VALUES (?, ?, ?, ?, ?)",
				row.seq,
				fields.name,
				reference.name,
				reference.version,
				reference.label,
			);
		}
		return row;
	}

	/** PostHog's create: version 1, its name free among the live, its references resolvable. */
	create(input: NewPrompt): Outcome<StoredPrompt> {
		return written(this.transact, () => {
			if (this.live(input.name))
				throw refuse(400, "unique", "A prompt with this name already exists.", "name");
			this.checkReferences(input.name, input.prompt);
			const row = this.insertVersion(
				{
					name: input.name,
					content: input.prompt,
					config: input.config,
					version: 1,
					version_description: input.version_description,
				},
				input,
			);
			return this.stored(row);
		});
	}

	/**
	 * PostHog's `publish_prompt_version`: the next version from the latest,
	 * which `base_version` must be; its content sent, edited, or carried
	 * forward, and its config sent or carried. Null for no live prompt.
	 */
	publish(segment: string, change: PromptPublish): Outcome<StoredPrompt> | null {
		return written(this.transact, () => {
			const name = this.resolveName(segment);
			const current = name === null ? null : this.latestRow(name);
			if (name === null || !current) return null;
			if (change.base_version !== current.version)
				throw refuse(
					409,
					"conflict",
					"The prompt changed since you opened it. Reload the latest version and try again.",
					undefined,
					{ current_version: current.version },
				);
			if (current.version >= MAX_PROMPT_VERSION)
				throw refuse(
					400,
					"invalid_value",
					`Prompt has reached the maximum of ${MAX_PROMPT_VERSION} versions. Archive and recreate the prompt to continue publishing.`,
				);
			const content =
				change.edits !== undefined
					? applyEdits(contentOf(current), change.edits)
					: change.prompt !== undefined
						? change.prompt
						: contentOf(current);
			this.checkReferences(name, content);
			const config = change.config === undefined ? this.configOf(current.seq) : change.config;
			this.sql.exec("UPDATE prompts SET is_latest = 0 WHERE seq = ?", current.seq);
			const row = this.insertVersion(
				{
					name,
					content,
					config,
					version: current.version + 1,
					version_description: change.version_description,
				},
				change,
			);
			return this.stored(row);
		});
	}

	/**
	 * PostHog's `archive_prompt`: every live version soft-deleted and every
	 * label removed, the name free again and nothing to restore; refused while
	 * another prompt's latest or labeled version references it. The versions
	 * archived, or null for no live prompt.
	 */
	archive(name: string, now: number): Outcome<number[]> | null {
		return written(this.transact, () => {
			const versions = this.liveVersions(name);
			if (versions.length === 0) return null;
			const referencing = this.referencingNames(name);
			if (referencing.length > 0)
				throw refuse(
					409,
					"conflict",
					`This prompt is referenced by ${referencing.join(", ")}. Remove those references before archiving.`,
					undefined,
					{ referencing_prompts: referencing },
				);
			this.sql.exec(
				"UPDATE prompts SET deleted = 1, is_latest = 0, updated_at = ? WHERE name = ? AND deleted = 0",
				now,
				name,
			);
			this.sql.exec("DELETE FROM prompt_labels WHERE prompt_name = ?", name);
			return versions;
		});
	}

	/**
	 * PostHog's `duplicate_prompt`: the latest version's content and config
	 * copied to a new name at version 1, its references checked again. Null
	 * for no live prompt of the name.
	 */
	duplicate(name: string, newName: string, writer: Writer): Outcome<StoredPrompt> | null {
		return written(this.transact, () => {
			const source = this.latestRow(name);
			if (!source) return null;
			if (this.live(newName))
				throw refuse(400, "unique", "A prompt with this name already exists.", "new_name");
			const content = contentOf(source);
			this.checkReferences(newName, content);
			const row = this.insertVersion(
				{
					name: newName,
					content,
					config: this.configOf(source.seq),
					version: 1,
					version_description: null,
				},
				writer,
			);
			return this.stored(row);
		});
	}

	/**
	 * PostHog's `set_prompt_label`: a label made, or moved, to a version.
	 * Pointing it activates the version's content, so its references must
	 * resolve now; and a label others reference must point at text without
	 * references. A prompt holds 50 labels; moving one is always allowed.
	 */
	setLabel(
		name: string,
		label: string,
		version: number,
		writer: Writer,
	): Outcome<{ label: StoredPromptLabel; previous_version: number | null; created: boolean }> {
		return written(this.transact, () => {
			const existing = this.labelRow(name, label);
			const target = this.versionRow(name, version);
			if (!target) throw refuse(404, "not_found", `Prompt '${name}' has no version ${version}.`);
			const content = contentOf(target);
			const isText = typeof content === "string";
			if (isText && holdsReferences(content)) this.checkTargets(name, content);
			const referencing = this.referencingLabel(name, label);
			if (referencing.length > 0) {
				if (!isText)
					throw refuse(
						400,
						"label_target_not_text",
						`Label '${label}' is referenced by ${referencing.join(", ")} and cannot point at a version whose content is not plain text.`,
					);
				if (holdsReferences(content))
					throw refuse(
						400,
						"label_target_has_references",
						`Label '${label}' is referenced by ${referencing.join(", ")} and cannot point at a version that contains references. Choose a version without references.`,
					);
			}
			if (existing) {
				if (existing.prompt_seq !== target.seq)
					this.sql.exec(
						"UPDATE prompt_labels SET prompt_seq = ?, updated_at = ? WHERE id = ?",
						target.seq,
						writer.now,
						existing.id,
					);
				return {
					label: labelOf(this.labelRow(name, label) as LabelRow),
					previous_version: existing.version,
					created: false,
				};
			}
			const held =
				this.sql
					.exec<{ n: number }>(
						"SELECT count(*) AS n FROM prompt_labels WHERE prompt_name = ?",
						name,
					)
					.toArray()[0]?.n ?? 0;
			if (held >= MAX_PROMPT_LABELS)
				throw refuse(
					400,
					"invalid_value",
					`This prompt has reached the maximum of ${MAX_PROMPT_LABELS} labels. Remove a label to add a new one.`,
				);
			this.sql.exec(
				`INSERT INTO prompt_labels (id, prompt_name, name, prompt_seq, created_by, created_at, updated_at)
				 VALUES (?, ?, ?, ?, ?, ?, ?)`,
				uuidT(writer.now),
				name,
				label,
				target.seq,
				writer.by,
				writer.now,
				writer.now,
			);
			return {
				label: labelOf(this.labelRow(name, label) as LabelRow),
				previous_version: null,
				created: true,
			};
		});
	}

	/** PostHog's `remove_prompt_label`: refused while others reference it. */
	removeLabel(name: string, label: string): Outcome<true> {
		return written(this.transact, () => {
			const found = this.labelRow(name, label);
			if (!found) throw refuse(404, "not_found", `Label '${label}' not found on prompt '${name}'.`);
			const referencing = this.referencingLabel(name, label);
			if (referencing.length > 0)
				throw refuse(
					409,
					"conflict",
					`This label is referenced by ${referencing.join(", ")}. Remove those references before deleting the label.`,
					undefined,
					{ referencing_prompts: referencing },
				);
			this.sql.exec("DELETE FROM prompt_labels WHERE id = ?", found.id);
			return true as const;
		});
	}
}

const labelOf = (row: LabelRow): StoredPromptLabel => ({
	id: row.id,
	name: row.name,
	prompt_name: row.prompt_name,
	version: row.version,
	created_by: row.created_by,
	created_at: row.created_at,
	updated_at: row.updated_at,
});
