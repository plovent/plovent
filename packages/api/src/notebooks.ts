/**
 * Notebooks (API.md §5.31): PostHog's notebooks, their core
 * (`products/notebooks/backend/presentation/views/notebook.py` at
 * `6e7cc9f`), kept in the project's library object (`@plovent/library`):
 * a markdown document with component tags, saved at versions, searched,
 * filtered by what it refers to, and with revisions.
 *
 * A notebook is its `markdown`: PostHog's ProseMirror wrapper and its
 * rich-text format are refused, by name. One `PATCH` does what PostHog's
 * `PATCH` and `collab/markdown_save` do: markdown saved at the version it
 * was made from, or refused with what it missed.
 *
 * An embedded `<Query query={…}>` holds this API's question, a
 * `POST /v0/query` body or `{"kind": "sql", "query", "window"}`, checked
 * on every save as `/v0/query` and `/v0/sql` read them; PostHog's query
 * nodes are refused, naming the shape; a saved insight is `<Insight id>`.
 */

import {
	inlineQueries,
	isRefused,
	type LibraryClient,
	MAX_MARKDOWN_BYTES,
	NOTEBOOK_ORDERS,
	type NotebookAfter,
	type NotebookOrder,
	type NotebookQuery,
	type NotebookRevision,
	type NotebookSummary,
	type StoredNotebook,
	type Writer,
} from "@plovent/library";
import * as v from "valibot";
import {
	booleanField,
	charField,
	codePoints,
	integerField,
	objectBody,
	onlyFields,
	refusalError,
} from "./drf.ts";
import { ApiError, invalid, json, notFound, tooLarge } from "./errors.ts";
import { problemOf } from "./issues.ts";
import { decodeKeyset, encodeKeyset } from "./keyset.ts";
import { refuseNul } from "./nul.ts";
import { one, readParams } from "./params.ts";
import { readQuestion } from "./question.ts";
import { wholeParam } from "./savedinsights.ts";
import { Sql } from "./schema.ts";
import { type Clock, instantOf, iso } from "./time.ts";

/** A notebook's write may be this big: 1 MiB of markdown, as JSON, and the rest. */
export const MAX_NOTEBOOK_BODY_BYTES = 1_179_648;

/** PostHog's `title`: a `CharField(max_length=256)`. */
export const MAX_TITLE = 256;

/** A page: 100 unless asked, 1,000 at most (PostHog's default page, 100). */
const PAGE_DEFAULT = 100;
const PAGE_MOST = 1000;

/** What PostHog's notebook takes that this one does not, each named when sent. */
const NOT_TAKEN: Record<string, string> = {
	content:
		"`content` is PostHog's ProseMirror document: a notebook here is its markdown, sent as `markdown`",
	text_content: "`text_content` is the markdown itself, which search reads: leave it out",
	variables: "notebook variables are for SQL and Python cells, which are not built here",
	_create_in_folder: "there are no folders here",
};

/** A notebook as a list shows it. */
export function notebookSummaryJson(notebook: NotebookSummary) {
	return {
		id: notebook.id,
		short_id: notebook.short_id,
		title: notebook.title,
		deleted: notebook.deleted,
		created_at: iso(notebook.created_at),
		created_by: notebook.created_by,
		last_modified_at: iso(notebook.last_modified_at),
		last_modified_by: notebook.last_modified_by,
	};
}

/** A notebook as the API answers with it: the list's fields, its markdown, version and references. */
export function notebookJson(notebook: StoredNotebook) {
	return {
		...notebookSummaryJson(notebook),
		markdown: notebook.markdown,
		version: notebook.version,
		references: notebook.references.map((reference) => ({
			type: reference.type,
			id: reference.id,
			tag: reference.tag,
			...(reference.group_type_index === undefined
				? {}
				: { group_type_index: reference.group_type_index }),
		})),
	};
}

const noNotebook = (shortId: string) =>
	notFound(`there is no notebook with the short id ${shortId}`);

/**
 * A notebook's write: JSON of at most `MAX_NOTEBOOK_BODY_BYTES`, counted in
 * bytes, and holding no NUL, as no body does (`nul.ts`, §3.6): its queries
 * are questions and SQL a client asks as written.
 */
export async function readNotebookBody(request: Request): Promise<unknown> {
	const bytes = await request.arrayBuffer();
	if (bytes.byteLength > MAX_NOTEBOOK_BODY_BYTES) throw tooLarge(MAX_NOTEBOOK_BODY_BYTES);
	let body: unknown;
	try {
		body = JSON.parse(new TextDecoder().decode(bytes)) as unknown;
	} catch {
		throw invalid("invalid_json", "the body is not JSON");
	}
	refuseNul(body);
	return body;
}

/** PostHog's query nodes are PascalCase kinds: `InsightVizNode`, `HogQLQuery`, … */
const POSTHOG_KIND = /^[A-Z][A-Za-z]*$/;

/**
 * Every `<Query>` in the markdown, held to what it must be: this API's
 * question, as `/v0/query` reads one, or SQL, as `/v0/sql` reads it; the
 * error said of `markdown`, naming the tag's line and the field.
 */
function checkQueries(markdown: string): void {
	for (const embedded of inlineQueries(markdown)) {
		const at = `the \`<Query>\` on line ${embedded.line + 1}`;
		const query = embedded.query;
		if (query === null || typeof query !== "object" || Array.isArray(query)) {
			throw invalid(
				"invalid_value",
				`${at} needs \`query={…}\`: a question, as \`POST /v0/query\` takes it, or \`{"kind": "sql", "query", "window"}\``,
				"markdown",
			);
		}
		const { kind, ...rest } = query as Record<string, unknown>;
		if (typeof kind === "string" && POSTHOG_KIND.test(kind)) {
			throw invalid(
				"invalid_value",
				`${at} holds PostHog's \`${kind}\`: here a query is this API's question, as \`POST /v0/query\` takes it, or \`{"kind": "sql", "query", "window"}\`; a saved insight is \`<Insight id="…" />\``,
				"markdown",
			);
		}
		try {
			if (kind === "sql") {
				const parsed = v.safeParse(Sql, rest);
				if (!parsed.success) throw problemOf(parsed.issues, "a SQL question");
			} else {
				readQuestion(query);
			}
		} catch (error) {
			if (!(error instanceof ApiError)) throw error;
			const where = error.body.attr ? ` (at \`${error.body.attr}\`)` : "";
			throw new ApiError(error.status, {
				...error.body,
				detail: `${at}: ${error.body.detail}${where}`,
				attr: "markdown",
			});
		}
	}
}

/** `markdown`: a string of at most 1 MiB of UTF-8, its `<Query>` tags checked. */
function readMarkdown(value: unknown): string {
	if (typeof value !== "string") throw invalid("invalid", "Not a valid string.", "markdown");
	const bytes = new TextEncoder().encode(value).length;
	if (bytes > MAX_MARKDOWN_BYTES) {
		throw invalid(
			"max_length",
			`A notebook's markdown holds at most ${MAX_MARKDOWN_BYTES} bytes of UTF-8; this is ${bytes}`,
			"markdown",
		);
	}
	checkQueries(value);
	return value;
}

const readTitle = (value: unknown) =>
	charField(value, "title", { max: MAX_TITLE, allowNull: true, allowBlank: true });

/** Python's `str.isalnum()`: letters and numbers, any script. */
const ALNUM = /^[\p{L}\p{N}]+$/u;

/**
 * `POST /v0/notebooks`: a notebook made, at version 0, from its `title`,
 * `markdown` and, where sent, its `short_id`.
 */
export async function createNotebook(store: LibraryClient, raw: unknown, writer: Writer) {
	const body = objectBody(raw);
	onlyFields(body, ["title", "markdown", "short_id"], "a notebook", {
		...NOT_TAKEN,
		version: "a new notebook is at version 0: leave `version` out",
		deleted: "a notebook is made not deleted: leave `deleted` out",
	});
	// PostHog's: taken where sent, though read-only otherwise.
	const shortId = body.short_id;
	if (shortId !== undefined && shortId !== null && shortId !== "" && shortId !== false) {
		if (typeof shortId !== "string" || !ALNUM.test(shortId) || codePoints(shortId) > 12)
			throw invalid(
				"invalid_input",
				"short_id must be an alphanumeric string up to 12 characters.",
				"short_id",
			);
	}
	const outcome = await store.createNotebook({
		title: body.title === undefined ? null : readTitle(body.title),
		markdown: body.markdown === undefined ? "" : readMarkdown(body.markdown),
		...(typeof shortId === "string" && shortId !== "" ? { short_id: shortId } : {}),
		...writer,
	});
	if (isRefused(outcome)) throw refusalError(outcome.refused);
	return outcome.notebook;
}

/**
 * `GET /v0/notebooks/{short_id}`: one not deleted; 304 with no body where
 * `If-None-Match` is its version, as PostHog's answers.
 */
export async function notebookAt(
	store: LibraryClient,
	shortId: string,
	request: Request,
): Promise<Response> {
	const found = await store.notebook(shortId);
	if (!found) throw noNotebook(shortId);
	if (request.headers.get("if-none-match") === String(found.version))
		return new Response(null, { status: 304 });
	return json(notebookJson(found));
}

/**
 * `PATCH /v0/notebooks/{short_id}`: its title, its markdown at the version
 * it was made from, or `deleted`. Behind the stored version, 409 with the
 * changes missed, or 410 where they are no longer kept.
 */
export async function updateNotebook(
	store: LibraryClient,
	shortId: string,
	raw: unknown,
	writer: Writer,
) {
	const body = objectBody(raw);
	onlyFields(body, ["title", "markdown", "version", "deleted"], "a change to a notebook", {
		...NOT_TAKEN,
		short_id: "a notebook's short id cannot change: leave `short_id` out",
	});
	const markdown = body.markdown === undefined ? undefined : readMarkdown(body.markdown);
	const version =
		body.version === undefined ? undefined : (integerField(body.version, "version") as number);
	if (markdown !== undefined && version === undefined) {
		throw invalid(
			"missing_field",
			"Saving markdown needs the `version` it was made from: the `version` a read of the notebook answered",
			"version",
		);
	}
	const outcome = await store.updateNotebook(shortId, {
		...(body.title === undefined ? {} : { title: readTitle(body.title) }),
		...(markdown === undefined ? {} : { markdown, version: version as number }),
		...(body.deleted === undefined
			? {}
			: { deleted: booleanField(body.deleted, "deleted") as boolean }),
		...writer,
	});
	if (!outcome) throw noNotebook(shortId);
	if (isRefused(outcome)) throw refusalError(outcome.refused);
	return outcome.notebook;
}

// ---------------------------------------------------------------------------
// The list, and revisions.

const LIST_PARAMS = [
	"search",
	"contains",
	"created_by",
	"last_modified_by",
	"user",
	"date_from",
	"date_to",
	"order",
	"limit",
	"cursor",
];

function orderParam(params: URLSearchParams): { field: NotebookOrder; descending: boolean } {
	const value = one(params, "order", 32);
	if (value === undefined) return { field: "last_modified_at", descending: true };
	const field = value.replace(/^-/, "");
	if (!(NOTEBOOK_ORDERS as readonly string[]).includes(field)) {
		throw invalid(
			"invalid_value",
			`\`order\` must be ${NOTEBOOK_ORDERS.map((one) => `\`${one}\``).join(", ")}, each with \`-\` first for descending`,
			"order",
		);
	}
	return { field: field as NotebookOrder, descending: value.startsWith("-") };
}

/** An instant parameter: as §3.4 reads one, relative dates in the project's time zone. */
function instantParam(
	params: URLSearchParams,
	name: string,
	role: "from" | "to",
	clock: Clock,
): number | undefined {
	const value = one(params, name, 64);
	return value === undefined ? undefined : instantOf(value, role, clock, name);
}

/**
 * `GET /v0/notebooks`: PostHog's list, the newest change first, without
 * markdown: `search`, `contains`, who made or last changed it, when it last
 * changed, `order`. `{"notebooks", "next_cursor"}`.
 */
export async function listNotebooks(store: LibraryClient, url: URL, clock: Clock, caller: string) {
	const params = readParams(url, LIST_PARAMS);
	const query: Omit<NotebookQuery, "order" | "limit"> = {};
	const search = one(params, "search", 1000);
	if (search !== undefined) query.search = search;
	const contains = one(params, "contains", 1000);
	if (contains !== undefined) query.contains = contains;
	const createdBy = params.getAll("created_by");
	const user = one(params, "user", 8);
	if (user !== undefined && user !== "true")
		throw invalid("invalid_value", "`user` is `true`: notebooks this token made", "user");
	// Both hold where both are asked, as PostHog applies each.
	if (user) query.created_by = !createdBy.length || createdBy.includes(caller) ? [caller] : [];
	else if (createdBy.length) query.created_by = createdBy;
	const lastModifiedBy = params.getAll("last_modified_by");
	if (lastModifiedBy.length) query.last_modified_by = lastModifiedBy;
	// PostHog's `date_from` and `date_to`, on the last change, both ends left out.
	const after = instantParam(params, "date_from", "from", clock);
	const before = instantParam(params, "date_to", "to", clock);
	if (after !== undefined) query.modified_after = after;
	if (before !== undefined) query.modified_before = before;
	const order = orderParam(params);
	const limit = wholeParam(params, "limit", 1, PAGE_MOST) ?? PAGE_DEFAULT;
	const cursor = params.get("cursor");
	const resumed = cursor === null ? undefined : afterOf(decodeKeyset(cursor, "notebooks", params));
	const page = await store.listNotebooks({
		...query,
		order,
		limit,
		...(resumed ? { after: resumed } : {}),
	});
	return {
		notebooks: page.notebooks.map(notebookSummaryJson),
		next_cursor: page.next
			? encodeKeyset("notebooks", params, [page.next.key, page.next.seq])
			: null,
	};
}

function afterOf(value: unknown): NotebookAfter {
	const [key, seq] = Array.isArray(value) ? value : [];
	if (
		!(key === null || typeof key === "string" || typeof key === "number") ||
		!Number.isSafeInteger(seq)
	) {
		throw invalid("invalid_value", "`cursor` is not one this API made", "cursor");
	}
	return { key, seq: seq as number };
}

function revisionJson(revision: NotebookRevision) {
	return {
		version: revision.version,
		title: revision.title,
		...(revision.markdown === undefined ? {} : { markdown: revision.markdown }),
		by: revision.by,
		started_at: iso(revision.started_at),
		at: iso(revision.at),
	};
}

/** `GET /v0/notebooks/{short_id}/revisions`: its revisions, the newest first, without their markdown. */
export async function notebookRevisions(store: LibraryClient, shortId: string) {
	const revisions = await store.notebookRevisions(shortId);
	if (!revisions) throw noNotebook(shortId);
	return { revisions: revisions.map(revisionJson) };
}

/** `GET /v0/notebooks/{short_id}/revisions/{version}`: one, with its markdown. */
export async function notebookRevision(store: LibraryClient, shortId: string, version: string) {
	if (!/^(0|[1-9][0-9]{0,14})$/.test(version))
		throw notFound(`there is no revision at version ${version}`);
	const revision = await store.notebookRevision(shortId, Number(version));
	if (!revision) {
		if (!(await store.notebook(shortId))) throw noNotebook(shortId);
		throw notFound(
			`there is no revision at version ${version}: \`GET …/revisions\` lists those kept`,
		);
	}
	return revisionJson(revision);
}
