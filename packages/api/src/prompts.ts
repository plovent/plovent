/**
 * Prompts (API.md §5.42): PostHog's managed prompts, kept in the project's
 * library object, under `/v0/prompts` by name, and at the path PostHog's
 * SDKs fetch them from, `/posthog/api/environments/@current/llm_prompts/…`.
 * PostHog's `LLMPromptViewSet` and serializers (`posthog/api/llm_prompt.py`,
 * `llm_prompt_serializers.py` at `019dfc5109`): their fields, their checks in
 * their order and words, their misses and their conflicts.
 *
 * `llm_prompt:read` reads and `llm_prompt:write` writes, PostHog's scopes.
 * A prompt's text is whatever the project's people wrote.
 */

import {
	isRefused,
	type FetchedPrompt,
	type LibraryClient,
	MAX_PROMPT_PAYLOAD_BYTES,
	payloadBytes,
	PROMPT_ORDERINGS,
	type PromptContent,
	type PromptListRow,
	type PromptOrdering,
	promptPreview,
	type ReferenceProblem,
	type StoredPrompt,
	type StoredPromptLabel,
	uuidOf,
} from "@plovent/library";
import { charCount, isWellFormed, pyStrip } from "@plovent/skills";
import { charField, DRF, objectBody, onlyFields, pythonType, refusalError } from "./drf.ts";
import type { EndpointCache } from "./endpoints.ts";
import { ApiError, invalid, json, notConfigured } from "./errors.ts";
import { one, readParams } from "./params.ts";
import { wholeParam } from "./savedinsights.ts";
import { iso } from "./time.ts";

type Json = Record<string, unknown>;

/** PostHog's `max_length` of a prompt's name, a label's, and a version's note. */
const NAME_MOST = 255;
const LABEL_MOST = 128;
const DESCRIPTION_MOST = 400;
/** PostHog's `DEFAULT_VERSION_PAGE_SIZE`, and its most. */
const VERSIONS_DEFAULT = 50;
const VERSIONS_MOST = 100;
/** A list's page: PostHog's 100 unless asked, 1,000 at most. */
const LIST_DEFAULT = 100;
const LIST_MOST = 1000;
/** What a page of full content weighs at most: it ends before the prompt that would pass it. */
export const PROMPT_PAGE_BYTES = 8 * 1024 * 1024;
/** How long a location keeps an SDK's answer: PostHog's label TTL, for every answer. */
export const PROMPT_ANSWER_SECONDS = 60;
/** How long a location remembers that its prompts changed: longer than any answer it keeps. */
const GENERATION_SECONDS = 2 * PROMPT_ANSWER_SECONDS;

/** What a request about prompts is answered with. */
export interface PromptsContext {
	/** The project's library object: without it, prompts answer `not_configured`. */
	library: LibraryClient | undefined;
	/** Who writes, and when. */
	by: string;
	now: number;
	/** The location's cache of the SDKs' fetches, dropped here on a change. */
	cache: EndpointCache | undefined;
	/** The project, which the location's cache is kept by. */
	project: string;
}

function libraryOf(ctx: PromptsContext): LibraryClient {
	if (!ctx.library)
		throw notConfigured(
			"prompts need the LIBRARY Durable Object, which this deployment has not bound",
		);
	return ctx.library;
}

// ---------------------------------------------------------------------------
// The location's cache of the SDKs' fetches.

const generationKey = (project: string) => `prompts-generation:${project}`;

/** What a location keeps a project's answers under: a change starts a new generation. */
async function generationOf(cache: EndpointCache, project: string): Promise<string> {
	const kept = (await cache.get(generationKey(project))) as { generation?: string } | null;
	return kept?.generation ?? "0";
}

/**
 * A change made here, seen here at once: every answer this location keeps of
 * the project's prompts is dropped, by starting a new generation; elsewhere,
 * within the minute an answer is kept.
 */
export async function forgetPrompts(
	cache: EndpointCache | undefined,
	project: string,
): Promise<void> {
	await cache?.put(generationKey(project), { generation: crypto.randomUUID() }, GENERATION_SECONDS);
}

// ---------------------------------------------------------------------------
// Fields and parameters, in DRF's and PostHog's words.

/** The strings of a body whole: a half of a surrogate pair cannot be written as UTF-8. */
function checkWellFormed(value: unknown, attr: string): void {
	if (typeof value === "string") {
		if (!isWellFormed(value))
			throw invalid(
				"invalid",
				"This text holds half of a surrogate pair, which is not Unicode.",
				attr || undefined,
			);
		return;
	}
	if (Array.isArray(value)) {
		value.forEach((item, index) => checkWellFormed(item, `${attr}[${index}]`));
		return;
	}
	if (value !== null && typeof value === "object")
		for (const [key, item] of Object.entries(value)) {
			checkWellFormed(key, attr);
			checkWellFormed(item, attr ? `${attr}.${key}` : key);
		}
}

/** A field a body must hold, DRF's "This field is required." otherwise. */
function present(body: Json, key: string, attr = key): unknown {
	if (!Object.hasOwn(body, key) || body[key] === undefined)
		throw invalid("required", DRF.required, attr);
	return body[key];
}

/** PostHog's `validate_prompt_name_value`, after DRF's length: not `new`, PostHog's characters only. */
function nameField(value: unknown, attr: string): string {
	const name = charField(value, attr, { max: NAME_MOST }) as string;
	if (name.toLowerCase() === "new")
		throw invalid("reserved_name", "'new' is a reserved name and cannot be used.", attr);
	if (!/^[a-zA-Z0-9_-]+$/.test(name))
		throw invalid(
			"invalid_name",
			"Only letters, numbers, hyphens (-) and underscores (_) are allowed.",
			attr,
		);
	return name;
}

/**
 * PostHog's `validate_prompt_label_name_value`: trimmed; 1 to 128
 * characters; not `latest`, which is every prompt's newest version; not
 * digits alone, which read as a version; lowercase letters, digits, `.`,
 * `-` and `_`, a letter or digit at each end.
 */
export function labelName(raw: string, attr?: string): string {
	const value = pyStrip(raw);
	if (!value || charCount(value) > LABEL_MOST)
		throw invalid(
			"invalid_label_name",
			`Label names must be between 1 and ${LABEL_MOST} characters.`,
			attr,
		);
	if (value.toLowerCase() === "latest")
		throw invalid(
			"reserved_label_name",
			"'latest' is a reserved label. It always points to the newest version.",
			attr,
		);
	if (/^\p{Nd}+$/u.test(value))
		throw invalid(
			"invalid_label_name",
			"Label names cannot be numbers only, to avoid confusion with version numbers.",
			attr,
		);
	if (!/^[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?$/.test(value))
		throw invalid(
			"invalid_label_name",
			"Use lowercase letters, numbers, dots (.), hyphens (-) and underscores (_), starting and ending with a letter or number.",
			attr,
		);
	return value;
}

/** PostHog's `validate_prompt_payload_size`: the compact JSON at most 1,000,000 bytes. */
function payloadField(value: unknown, attr: string, label: string): unknown {
	if (payloadBytes(value) > MAX_PROMPT_PAYLOAD_BYTES)
		throw invalid("max_size", `${label} must be ${MAX_PROMPT_PAYLOAD_BYTES} bytes or fewer.`, attr);
	return value;
}

/** PostHog's `validate_prompt_config_value`: an object or null, at most 1,000,000 bytes. */
function configField(value: unknown): Record<string, unknown> | null {
	if (value === null) return null;
	if (typeof value !== "object" || Array.isArray(value))
		throw invalid(
			"invalid_config",
			'Config must be a JSON object, e.g. {"model": "your-model-name", "temperature": 0}.',
			"config",
		);
	return payloadField(value, "config", "Config") as Record<string, unknown>;
}

/** A version's note: at most 400 characters, trimmed, blank as none. */
function descriptionField(value: unknown, allowNull: boolean): string | null {
	const note = charField(value, "version_description", {
		max: DESCRIPTION_MOST,
		allowBlank: true,
		allowNull,
	});
	return note === null ? null : pyStrip(note) || null;
}

/** DRF's `IntegerField` of a body: a whole number, at least `min`. */
function integerBody(value: unknown, attr: string, min: number): number {
	if (value === null) throw invalid("null", DRF.null, attr);
	if (typeof value !== "number" || !Number.isSafeInteger(value))
		throw invalid("invalid", DRF.integer, attr);
	if (value < min)
		throw invalid("min_value", `Ensure this value is greater than or equal to ${min}.`, attr);
	return value;
}

/** DRF's `IntegerField` of a query parameter: `int()` of it, a trailing `.0` let go. */
function integerParam(
	value: string | undefined,
	attr: string,
	min: number,
	max?: number,
): number | undefined {
	if (value === undefined) return undefined;
	if (!/^\s*[+-]?\d+(?:\.0*)?\s*$/.test(value) || value.length > 1000)
		throw invalid("invalid", DRF.integer, attr);
	const n = Number.parseInt(value.trim(), 10);
	if (n < min)
		throw invalid("min_value", `Ensure this value is greater than or equal to ${min}.`, attr);
	if (max !== undefined && n > max)
		throw invalid("max_value", `Ensure this value is less than or equal to ${max}.`, attr);
	return n;
}

/** DRF's `BooleanField`, of a query parameter: its words for true and false. */
const TRUE = new Set([
	"t",
	"T",
	"y",
	"Y",
	"yes",
	"Yes",
	"YES",
	"true",
	"True",
	"TRUE",
	"on",
	"On",
	"ON",
	"1",
]);
const FALSE = new Set([
	"f",
	"F",
	"n",
	"N",
	"no",
	"No",
	"NO",
	"false",
	"False",
	"FALSE",
	"off",
	"Off",
	"OFF",
	"0",
]);

function booleanParam(value: string | undefined, attr: string): boolean | undefined {
	if (value === undefined) return undefined;
	if (TRUE.has(value)) return true;
	if (FALSE.has(value)) return false;
	throw invalid("invalid", DRF.boolean, attr);
}

const CONTENT = ["full", "preview", "none"] as const;

function contentParam(value: string | undefined): PromptContent {
	if (value === undefined) return "full";
	if (!(CONTENT as readonly string[]).includes(value))
		throw invalid("invalid_choice", DRF.choice(value), "content");
	return value as PromptContent;
}

function orderParam(value: string | undefined): PromptOrdering {
	if (value === undefined) return "-created_at";
	if (!(PROMPT_ORDERINGS as readonly string[]).includes(value))
		throw invalid("invalid_choice", DRF.choice(value), "order_by");
	return value as PromptOrdering;
}

/** PostHog's `CharField(max_length=128)` of a label in a query, then its rules. */
function labelParam(value: string | undefined): string | undefined {
	if (value === undefined) return undefined;
	const trimmed = pyStrip(value);
	if (!trimmed) throw invalid("blank", DRF.blank, "label");
	if (charCount(trimmed) > LABEL_MOST)
		throw invalid("max_length", DRF.maxLength(LABEL_MOST), "label");
	return labelName(trimmed, "label");
}

// ---------------------------------------------------------------------------
// Answers.

/** A version as PostHog's `LLMPromptSerializer` shows it, less the activity log's key. */
export function promptJson(prompt: StoredPrompt): Json {
	return {
		id: prompt.id,
		name: prompt.name,
		prompt: prompt.prompt,
		config: prompt.config,
		version: prompt.version,
		version_description: prompt.version_description,
		created_by: prompt.created_by,
		created_at: iso(prompt.created_at),
		updated_at: iso(prompt.updated_at),
		deleted: prompt.deleted,
		is_latest: prompt.is_latest,
		latest_version: prompt.latest_version,
		version_count: prompt.version_count,
		first_version_created_at: iso(prompt.first_version_created_at),
		outline: prompt.outline,
		labels: prompt.labels,
	};
}

/** A fetch's answer, PostHog's `get_by_name` and its `_apply_content_mode`. */
export function fetchedJson(prompt: FetchedPrompt, content: PromptContent): Json {
	const out: Json = {
		id: prompt.id,
		name: prompt.name,
		...(content === "full" ? { prompt: prompt.prompt, config: prompt.config } : {}),
		version: prompt.version,
		created_at: iso(prompt.created_at),
		updated_at: iso(prompt.updated_at),
		deleted: prompt.deleted,
		...(prompt.label === undefined ? {} : { label: prompt.label }),
		is_latest: prompt.is_latest,
		latest_version: prompt.latest_version,
		version_count: prompt.version_count,
		first_version_created_at: iso(prompt.first_version_created_at),
		...(prompt.resolved_references === undefined
			? {}
			: { resolved_references: prompt.resolved_references }),
		outline: prompt.outline,
	};
	if (content === "preview") out.prompt_preview = promptPreview(prompt.prompt);
	return out;
}

/** A list's entry, PostHog's `LLMPromptListSerializer`: its content, a preview or neither. */
export function listedJson(row: PromptListRow): Json {
	const { prompt, prompt_preview: preview, ...rest } = row;
	return {
		id: rest.id,
		name: rest.name,
		...(prompt === undefined ? {} : { prompt }),
		...(prompt === undefined ? {} : { config: rest.config }),
		version: rest.version,
		version_description: rest.version_description,
		created_by: rest.created_by,
		created_at: iso(rest.created_at),
		updated_at: iso(rest.updated_at),
		deleted: rest.deleted,
		is_latest: rest.is_latest,
		latest_version: rest.latest_version,
		version_count: rest.version_count,
		first_version_created_at: iso(rest.first_version_created_at),
		outline: rest.outline,
		labels: rest.labels,
		...(preview === undefined ? {} : { prompt_preview: preview }),
		prompt_size_bytes: rest.prompt_size_bytes,
		all_labels: rest.all_labels,
		resolved_references: rest.resolved_references,
	};
}

/** A label, PostHog's `LLMPromptLabelSerializer`. */
export const labelJson = (label: StoredPromptLabel): Json => ({
	id: label.id,
	name: label.name,
	prompt_name: label.prompt_name,
	version: label.version,
	created_by: label.created_by,
	created_at: iso(label.created_at),
	updated_at: iso(label.updated_at),
});

// ---------------------------------------------------------------------------
// Misses, in PostHog's words.

/** PostHog's `_prompt_not_found_response`: a recovery path for a caller that guessed the name. */
export const noPromptDetail = (name: string): string =>
	`No prompt matching '${name}' in this project. List the project's prompts to see which names exist.`;

/** A fetch's miss: by label, by version, or by name, as PostHog's `get_by_name` words it. */
export function missDetail(name: string, selector: { version?: number; label?: string }): string {
	if (selector.label !== undefined)
		return `No prompt matching '${name}' with label '${selector.label}'. Fetch it without a label to see which labels it has.`;
	if (selector.version !== undefined)
		return `No prompt matching '${name}' at version ${selector.version}. Fetch it without a version to see which versions it has.`;
	return noPromptDetail(name);
}

const noPrompt = (name: string): ApiError =>
	new ApiError(404, { type: "invalid_request", code: "not_found", detail: noPromptDetail(name) });

/** A reference that cannot be spliced in: 404 when what it names is gone, 409 otherwise. */
const unresolvable = (problem: ReferenceProblem): ApiError =>
	new ApiError(problem.status, {
		type: "invalid_request",
		code: problem.status === 404 ? "not_found" : "conflict",
		detail: problem.detail,
		extra: { reference_name: problem.reference_name },
	});

// ---------------------------------------------------------------------------
// Reads.

/** A fetch's parameters, PostHog's `LLMPromptGetByNameQuerySerializer`, in its order. */
interface FetchParams {
	version?: number;
	label?: string;
	content: PromptContent;
	resolve: boolean;
}

function fetchParams(get: (name: string) => string | undefined): FetchParams {
	const version = integerParam(get("version"), "version", 1);
	const label = labelParam(get("label"));
	const content = contentParam(get("content"));
	const resolve = booleanParam(get("resolve"), "resolve") ?? true;
	if (version !== undefined && label !== undefined)
		throw invalid("invalid", "Use either version or label, not both.");
	return {
		...(version === undefined ? {} : { version }),
		...(label === undefined ? {} : { label }),
		content,
		resolve,
	};
}

/**
 * A fetch by name, PostHog's `get_by_name`: the latest version, the one
 * asked, or the one a label points to; its references spliced in unless
 * `resolve=false`, full content only.
 */
async function fetchOf(
	library: LibraryClient,
	segment: string,
	params: FetchParams,
): Promise<
	{ prompt: FetchedPrompt } | { missing: "id" | "version" } | { unresolvable: ReferenceProblem }
> {
	return library.fetchPrompt(
		segment,
		{
			...(params.version === undefined ? {} : { version: params.version }),
			...(params.label === undefined ? {} : { label: params.label }),
		},
		params.resolve && params.content === "full",
	);
}

/** `GET /v0/prompts/{name}`: PostHog's fetch by name, its `name` the prompt's or any of its versions' `id`. */
export async function promptAt(ctx: PromptsContext, segment: string, url: URL): Promise<Json> {
	const params = readParams(url, ["version", "label", "content", "resolve"]);
	const asked = fetchParams((name) => one(params, name, 1000));
	const found = await fetchOf(libraryOf(ctx), segment, asked);
	if ("missing" in found)
		throw new ApiError(404, {
			type: "invalid_request",
			code: "not_found",
			detail: found.missing === "id" ? noPromptDetail(segment) : missDetail(segment, asked),
		});
	if ("unresolvable" in found) throw unresolvable(found.unresolvable);
	return fetchedJson(found.prompt, asked.content);
}

/** A list's parameters, PostHog's `LLMPromptListQuerySerializer`, in its order. */
interface ListParams {
	search?: string;
	created_by?: string;
	label?: string;
	resolve: boolean;
	order_by: PromptOrdering;
	content: PromptContent;
}

function listParams(get: (name: string) => string | undefined): ListParams {
	const search = pyStrip(get("search") ?? "");
	const createdBy = get("created_by");
	const label = labelParam(get("label"));
	const resolve = booleanParam(get("resolve"), "resolve") ?? true;
	const order = orderParam(get("order_by"));
	const content = contentParam(get("content"));
	return {
		...(search ? { search } : {}),
		...(createdBy === undefined ? {} : { created_by: createdBy }),
		...(label === undefined ? {} : { label }),
		resolve,
		order_by: order,
		content,
	};
}

/**
 * `GET /v0/prompts`: PostHog's list, each prompt at its latest version or
 * the one `label` points to, with every label it has; a page, which may end
 * before `limit` where its content would pass 8 MB, `next_offset` saying
 * where the next starts.
 */
export async function listPrompts(ctx: PromptsContext, url: URL): Promise<Json> {
	const params = readParams(url, [
		"search",
		"created_by",
		"label",
		"resolve",
		"order_by",
		"content",
		"limit",
		"offset",
	]);
	const asked = listParams((name) => one(params, name, 1000));
	const limit = wholeParam(params, "limit", 1, LIST_MOST) ?? LIST_DEFAULT;
	const offset = wholeParam(params, "offset", 0, Number.MAX_SAFE_INTEGER) ?? 0;
	const page = await libraryOf(ctx).listPrompts({
		...asked,
		limit,
		offset,
		max_bytes: PROMPT_PAGE_BYTES,
	});
	if ("unresolvable" in page) throw unresolvable(page.unresolvable);
	const next = offset + page.prompts.length;
	return {
		prompts: page.prompts.map(listedJson),
		count: page.count,
		has_more: next < page.count,
		next_offset: next < page.count ? next : null,
	};
}

/**
 * `GET /v0/prompts/{name}/versions`: PostHog's `resolve/name/{name}/` — a
 * version, the latest unless `version` or `version_id` says, and a page of
 * the prompt's versions, newest first; every label it has; what references it.
 */
export async function promptVersions(ctx: PromptsContext, name: string, url: URL): Promise<Json> {
	const params = readParams(url, ["version", "version_id", "offset", "before_version", "limit"]);
	const get = (key: string) => one(params, key, 1000);
	const version = integerParam(get("version"), "version", 1);
	const rawId = get("version_id");
	const versionId = rawId === undefined ? undefined : uuidOf(rawId);
	if (rawId !== undefined && versionId === null)
		throw invalid("invalid", "Must be a valid UUID.", "version_id");
	const offset = integerParam(get("offset"), "offset", 0);
	const before = integerParam(get("before_version"), "before_version", 1);
	const limit = integerParam(get("limit"), "limit", 1, VERSIONS_MOST) ?? VERSIONS_DEFAULT;
	if (offset !== undefined && before !== undefined)
		throw invalid("invalid", "Use either offset or before_version, not both.");
	const found = await libraryOf(ctx).promptVersions(name, {
		...(version === undefined ? {} : { version }),
		...(versionId ? { version_id: versionId } : {}),
		limit,
		...(offset === undefined ? {} : { offset }),
		...(before === undefined ? {} : { before_version: before }),
	});
	if (!found) throw noPrompt(name);
	return {
		prompt: promptJson(found.prompt),
		versions: found.versions.map((one) => ({ ...one, created_at: iso(one.created_at) })),
		has_more: found.has_more,
		labels: found.labels.map(labelJson),
		referenced_by: found.referenced_by,
	};
}

// ---------------------------------------------------------------------------
// Writes.

/** PostHog's read-only fields, named when sent. */
const READ_ONLY: Record<string, string> = Object.fromEntries(
	[
		"id",
		"version",
		"created_by",
		"created_at",
		"updated_at",
		"deleted",
		"is_latest",
		"latest_version",
		"version_count",
		"first_version_created_at",
		"outline",
		"labels",
	].map((field) => [field, `\`${field}\` is read only: leave it out`]),
);

/** `POST /v0/prompts`: PostHog's create, its fields in its serializer's order; 201 at version 1. */
export async function createPrompt(ctx: PromptsContext, raw: unknown): Promise<Json> {
	const library = libraryOf(ctx);
	const body = objectBody(raw);
	onlyFields(body, ["name", "prompt", "config", "version_description"], "a prompt", READ_ONLY);
	checkWellFormed(body, "");
	const name = nameField(present(body, "name"), "name");
	const content = present(body, "prompt");
	if (content === null) throw invalid("null", DRF.null, "prompt");
	payloadField(content, "prompt", "Prompt payload");
	const config = body.config === undefined ? null : configField(body.config);
	const description =
		body.version_description === undefined
			? null
			: descriptionField(body.version_description, true);
	const made = await library.createPrompt({
		name,
		prompt: content,
		config,
		version_description: description,
		by: ctx.by,
		now: ctx.now,
	});
	if (isRefused(made)) throw refusalError(made.refused);
	await forgetPrompts(ctx.cache, ctx.project);
	return promptJson(made);
}

/** PostHog's `LLMPromptEditOperationSerializer`s: each `old` and `new` trimmed, neither blank; at least one. */
function editsField(value: unknown): Array<{ old: string; new: string }> {
	if (!Array.isArray(value))
		throw invalid(
			"not_a_list",
			`Expected a list of items but got type "${pythonType(value)}".`,
			"edits",
		);
	const edits = value.map((item: unknown, index: number) => {
		const at = `edits[${index}]`;
		if (item === null || typeof item !== "object" || Array.isArray(item))
			throw invalid("invalid", DRF.notObject(item), at);
		const edit = item as Json;
		onlyFields(edit, ["old", "new"], "an edit");
		return {
			old: charField(present(edit, "old", `${at}.old`), `${at}.old`) as string,
			new: charField(present(edit, "new", `${at}.new`), `${at}.new`) as string,
		};
	});
	if (edits.length === 0)
		throw invalid("invalid", "At least one edit operation is required.", "edits");
	return edits;
}

/**
 * `PATCH /v0/prompts/{name}`: PostHog's publish — the next version from
 * `base_version`, the latest; `prompt` or `edits`, and `config`, each
 * carried forward where not sent. Its `name` the prompt's, or any of its
 * versions' `id`.
 */
export async function publishPrompt(
	ctx: PromptsContext,
	segment: string,
	raw: unknown,
): Promise<Json> {
	const library = libraryOf(ctx);
	const body = objectBody(raw);
	onlyFields(
		body,
		["prompt", "edits", "config", "base_version", "version_description"],
		"a prompt's new version",
		{
			...READ_ONLY,
			name: "a prompt's name is kept for good: `POST /v0/prompts/{name}/duplicate` copies it under another",
		},
	);
	checkWellFormed(body, "");
	const hasPrompt = body.prompt !== undefined;
	if (hasPrompt) {
		if (body.prompt === null) throw invalid("null", DRF.null, "prompt");
		payloadField(body.prompt, "prompt", "Prompt payload");
	}
	const edits = body.edits === undefined ? undefined : editsField(body.edits);
	const hasConfig = body.config !== undefined;
	const config = hasConfig ? configField(body.config) : undefined;
	const base = integerBody(present(body, "base_version"), "base_version", 1);
	const description =
		body.version_description === undefined
			? null
			: descriptionField(body.version_description, false);
	if (hasPrompt && edits !== undefined)
		throw invalid("invalid", "Provide either 'prompt' or 'edits', not both.");
	if (!hasPrompt && edits === undefined && !hasConfig)
		throw invalid("invalid", "Either 'prompt', 'edits' or 'config' is required.");
	const published = await library.publishPrompt(segment, {
		base_version: base,
		...(hasPrompt ? { prompt: body.prompt } : {}),
		...(edits === undefined ? {} : { edits }),
		...(config === undefined ? {} : { config }),
		version_description: description,
		by: ctx.by,
		now: ctx.now,
	});
	if (published === null) throw noPrompt(segment);
	if (isRefused(published)) throw refusalError(published.refused);
	await forgetPrompts(ctx.cache, ctx.project);
	return promptJson(published);
}

/** `POST /v0/prompts/{name}/archive`: PostHog's archive, every version and label; 204. */
export async function archivePrompt(ctx: PromptsContext, name: string): Promise<void> {
	const archived = await libraryOf(ctx).archivePrompt(name, ctx.now);
	if (archived === null) throw noPrompt(name);
	if (isRefused(archived)) throw refusalError(archived.refused);
	await forgetPrompts(ctx.cache, ctx.project);
}

/** `POST /v0/prompts/{name}/duplicate`: PostHog's duplicate — the latest version copied to `new_name` at version 1; 201. */
export async function duplicatePrompt(
	ctx: PromptsContext,
	name: string,
	raw: unknown,
): Promise<Json> {
	const library = libraryOf(ctx);
	const body = objectBody(raw);
	onlyFields(body, ["new_name"], "a prompt's copy");
	checkWellFormed(body, "");
	const target = nameField(present(body, "new_name"), "new_name");
	const copied = await library.duplicatePrompt(name, target, { by: ctx.by, now: ctx.now });
	if (copied === null) throw noPrompt(name);
	if (isRefused(copied)) throw refusalError(copied.refused);
	await forgetPrompts(ctx.cache, ctx.project);
	return promptJson(copied);
}

/**
 * `PUT /v0/prompts/{name}/labels/{label}`: PostHog's `set_label`, the label
 * made at `version`, 201, or moved there, 200.
 */
export async function setPromptLabel(
	ctx: PromptsContext,
	name: string,
	rawLabel: string,
	raw: unknown,
): Promise<{ status: 200 | 201; body: Json }> {
	const library = libraryOf(ctx);
	const label = labelName(rawLabel);
	const body = objectBody(raw);
	onlyFields(body, ["version"], "a label");
	const version = integerBody(present(body, "version"), "version", 1);
	const set = await library.setPromptLabel(name, label, version, { by: ctx.by, now: ctx.now });
	if (isRefused(set)) throw refusalError(set.refused);
	await forgetPrompts(ctx.cache, ctx.project);
	return { status: set.created ? 201 : 200, body: labelJson(set.label) };
}

/** `DELETE /v0/prompts/{name}/labels/{label}`: PostHog's `delete_label`; 204. */
export async function deletePromptLabel(
	ctx: PromptsContext,
	name: string,
	label: string,
): Promise<void> {
	const removed = await libraryOf(ctx).removePromptLabel(name, label);
	if (isRefused(removed)) throw refusalError(removed.refused);
	await forgetPrompts(ctx.cache, ctx.project);
}

// ---------------------------------------------------------------------------
// The SDKs' path: `/posthog/api/environments/@current/llm_prompts/…`.

/** Where PostHog's SDKs fetch prompts, under the prefix PostHog's protocol is served at. */
const SDK_ROOTS = [
	"/posthog/api/environments/@current/llm_prompts",
	"/posthog/api/environments/%40current/llm_prompts",
];

/** What the SDKs' path asks, or null where a path is not theirs: the list, one prompt, or a path PostHog does not route. */
export function sdkPromptsRoute(
	path: string,
): { kind: "list" } | { kind: "fetch"; name: string } | { kind: "unrouted" } | null {
	const root = SDK_ROOTS.find((one) => path === one || path.startsWith(`${one}/`));
	if (root === undefined) return null;
	const rest = path.slice(root.length);
	if (rest === "") return { kind: "list" };
	const named = /^\/name\/([^/]+)$/.exec(rest);
	if (!named) return { kind: "unrouted" };
	try {
		return { kind: "fetch", name: decodeURIComponent(named[1] as string) };
	} catch {
		return { kind: "unrouted" };
	}
}

/** A query parameter as DRF reads a form: the last given, and an empty one as none. */
const lastOf = (params: URLSearchParams, name: string): string | undefined => {
	const value = params.getAll(name).at(-1);
	return value === undefined || value === "" ? undefined : value;
};

/** DRF's `_positive_int` of `limit` or `offset`: anything else is the default, a limit cut to the most. */
function positive(value: string | undefined, fallback: number, strict: boolean): number {
	if (value === undefined || !/^\s*[+-]?\d+\s*$/.test(value)) return fallback;
	const n = Number.parseInt(value.trim(), 10);
	if (n < 0 || (n === 0 && strict)) return fallback;
	return n;
}

/** PostHog's `{"detail"}`, as its view answers a miss and the SDKs read it. */
const detailOf = (status: number, body: Json): Response => json(body, status);

/** A page's link, DRF's `replace_query_param`: the request's URL, its parameters set and sorted. */
function pageLink(url: URL, set: Record<string, number | null>): string {
	const params = new URLSearchParams(url.search);
	for (const [name, value] of Object.entries(set)) {
		if (value === null) params.delete(name);
		else params.set(name, String(value));
	}
	params.sort();
	return `${url.origin}${url.pathname}?${params.toString()}`;
}

/** What the location keeps of an SDK's answer. */
type Kept =
	| { status: number; body: Json }
	| { status: 200; list: { count: number; results: Json[] }; offset: number; limit: number };

/**
 * The SDKs' fetch, PostHog's `llm_prompts/name/{name}/` and `llm_prompts/`,
 * once the token and the project are checked: PostHog's answers, its misses
 * as its bare `{"detail"}`, and its list paged as DRF pages it, by
 * same-origin `next`. Each answer is kept a minute by the location.
 */
export async function sdkPrompts(
	ctx: PromptsContext,
	route: { kind: "list" } | { kind: "fetch"; name: string },
	url: URL,
): Promise<Response> {
	const library = libraryOf(ctx);
	const get = (name: string) => lastOf(url.searchParams, name);
	if (route.kind === "fetch") {
		const asked = fetchParams(get);
		const answer = await kept(ctx, ["fetch", route.name, asked], async () => {
			const found = await fetchOf(library, route.name, asked);
			if ("missing" in found)
				return {
					status: 404,
					body: {
						detail:
							found.missing === "id" ? noPromptDetail(route.name) : missDetail(route.name, asked),
					},
				};
			if ("unresolvable" in found)
				return {
					status: found.unresolvable.status,
					body: {
						detail: found.unresolvable.detail,
						reference_name: found.unresolvable.reference_name,
					},
				};
			return { status: 200, body: fetchedJson(found.prompt, asked.content) };
		});
		return detailOf(answer.status, "body" in answer ? answer.body : {});
	}
	const asked = listParams(get);
	const limit = Math.min(positive(get("limit"), LIST_DEFAULT, true), LIST_MOST);
	const offset = positive(get("offset"), 0, false);
	const answer = await kept(ctx, ["list", asked, limit, offset], async () => {
		const page = await library.listPrompts({
			...asked,
			limit,
			offset,
			max_bytes: PROMPT_PAGE_BYTES,
		});
		if ("unresolvable" in page)
			return {
				status: page.unresolvable.status,
				body: {
					detail: page.unresolvable.detail,
					reference_name: page.unresolvable.reference_name,
				},
			};
		return {
			status: 200 as const,
			list: { count: page.count, results: page.prompts.map(listedJson) },
			offset,
			limit,
		};
	});
	if (!("list" in answer)) return detailOf(answer.status, answer.body);
	// DRF's links: the next from where this page ended, which may be before `limit` where the page is full.
	const end = answer.offset + answer.list.results.length;
	const previous = answer.offset - answer.limit;
	return json({
		count: answer.list.count,
		next: end < answer.list.count ? pageLink(url, { limit: answer.limit, offset: end }) : null,
		previous:
			answer.offset <= 0
				? null
				: pageLink(url, { limit: answer.limit, offset: previous <= 0 ? null : previous }),
		results: answer.list.results,
	});
}

/** An answer from the location's cache, else made and kept there a minute. */
async function kept(ctx: PromptsContext, key: unknown, make: () => Promise<Kept>): Promise<Kept> {
	const cache = ctx.cache;
	if (!cache) return make();
	const generation = await generationOf(cache, ctx.project);
	const at = `prompts:${ctx.project}:${generation}:${JSON.stringify(key)}`;
	const hit = (await cache.get(at)) as Kept | null;
	if (hit) return hit;
	const answer = await make();
	await cache.put(at, answer, PROMPT_ANSWER_SECONDS);
	return answer;
}
