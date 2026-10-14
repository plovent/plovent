/**
 * Insights (API.md §5.28): questions saved, PostHog's insights
 * (`products/product_analytics/backend/presentation/insight.py` at
 * `6e7cc9f`), kept in the project's library object (`@plovent/library`).
 *
 * An insight holds a question, exactly what `POST /v0/query` takes, read by
 * the same reader when it is written — so a question `/v0/query` would refuse
 * is never saved — with its version, `"v": 1`, added; of PostHog's insight
 * kinds, and without the run options, which an answer takes as parameters.
 * Reading an insight never asks its question: `GET …/answer` does.
 *
 * Checked as PostHog's serializer checks one, in its words where it has
 * them; this API's own rules where they differ — unknown fields refused,
 * `filters` (PostHog's legacy definition) among them.
 */

import {
	INSIGHT_ORDERS,
	type InsightListQuery,
	type InsightOrder,
	type LibraryClient,
	type StoredInsight,
	type Writer,
} from "@plovent/library";
import * as v from "valibot";
import { actionIdsIn, tagsOf } from "./actions.ts";
import { ApiError, invalid, notConfigured, notFound } from "./errors.ts";
import { problemOf } from "./issues.ts";
import { one, readParams } from "./params.ts";
import { readQuestion } from "./question.ts";
import {
	INSIGHT_KINDS,
	InsightChange,
	InsightRequest,
	QUESTION_VERSION,
	RUN_OPTIONS,
	SAVED_KINDS,
} from "./schema.ts";
import {
	byName,
	descriptionField,
	fieldSearch,
	nameField,
	type Searched,
	searchTerm,
} from "./search.ts";
import { type Clock, instantOf, iso } from "./time.ts";

/** The most `display` holds, as JSON: 16 KB. */
export const MAX_DISPLAY_BYTES = 16 * 1024;

/** A page of a list: 100 unless asked, 1,000 at most. */
const PAGE_DEFAULT = 100;
const PAGE_MOST = 1000;

/**
 * Stored questions written for an older version, upgraded on read to the
 * current one: by the version they were written for, each step to the next.
 * Empty at version 1; a change to the question schema adds its step here,
 * as PostHog upgrades every stored query on read, and no row is rewritten.
 */
const UPGRADES: ReadonlyMap<
	number,
	(question: Record<string, unknown>) => Record<string, unknown>
> = new Map();

const isObject = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * An error about a question, said of where it stands in the body: `attr`,
 * and the field it names in `detail`, put under `prefix`.
 */
export function rerooted(error: ApiError, prefix: string): ApiError {
	const attr = error.body.attr;
	const at = attr === undefined || attr === "" ? prefix : `${prefix}.${attr}`;
	let detail = error.body.detail;
	if (attr) {
		const cut = Math.max(attr.lastIndexOf("."), attr.lastIndexOf("["));
		for (const named of [attr, ...(cut > 0 ? [attr.slice(0, cut)] : [])]) {
			if (detail.includes(`\`${named}\``)) {
				detail = detail.replace(`\`${named}\``, `\`${prefix}.${named}\``);
				break;
			}
		}
	}
	return new ApiError(error.status, { ...error.body, detail, attr: at }, error.headers);
}

/**
 * A question as an insight saves it, or the error saying what is wrong with
 * it, said of `attr`: its version checked and set, the run options refused,
 * a saved kind, and what `/v0/query`'s own reader accepts. With the actions
 * it names, which `GET /v0/actions/{id}/references` finds it by.
 */
export function readSavedQuestion(
	raw: unknown,
	attr = "question",
	kinds: readonly string[] = SAVED_KINDS,
): { question: Record<string, unknown>; actions: number[] } {
	if (!isObject(raw)) {
		throw invalid(
			"invalid_value",
			`\`${attr}\` must be a question: an object such as \`{"kind": "trend", "series": [{"event": "$pageview"}]}\``,
			attr,
		);
	}
	const { v: version, ...written } = raw;
	let asked = written;
	if (version !== undefined) {
		if (version !== QUESTION_VERSION && !(typeof version === "number" && UPGRADES.has(version))) {
			throw invalid(
				"invalid_value",
				`\`${attr}.v\` is the version the question was written for: ${QUESTION_VERSION}, or left out`,
				`${attr}.v`,
			);
		}
		asked = currentQuestion(raw);
		delete asked.v;
	}
	for (const option of RUN_OPTIONS) {
		if (option in asked) {
			throw invalid(
				"invalid_value",
				`\`${option}\` is for asking a question, not for saving one: \`GET /v0/insights/{id}/answer\` takes it`,
				`${attr}.${option}`,
			);
		}
	}
	if (!(kinds as readonly unknown[]).includes(asked.kind) || asked.kind === "sql") {
		throw invalid(
			"invalid_value",
			`\`${attr}.kind\` must be one of ${kinds.map((kind) => `\`${kind}\``).join(", ")}: PostHog's insight kinds${typeof asked.kind === "string" && asked.kind !== "sql" ? `; \`${asked.kind}\` is asked at \`POST /v0/query\`, not saved` : ""}`,
			`${attr}.kind`,
		);
	}
	try {
		readQuestion(asked);
	} catch (error) {
		throw error instanceof ApiError ? rerooted(error, attr) : error;
	}
	return { question: { v: QUESTION_VERSION, ...asked }, actions: actionIdsIn(asked) };
}

/** Reads an insight's SQL as saved SQL is read (§5.36), against the project's tables: the API's. */
export type SqlReader = (raw: Record<string, unknown>) => Promise<Record<string, unknown>>;

/**
 * A question as an insight saves it (§5.28): one of PostHog's insight kinds,
 * or `metrics`, read as `readSavedQuestion` reads one; or SQL, read as an SQL
 * endpoint's query is, each variable with its default, and kept with its
 * version too.
 */
export async function readInsightQuestion(
	raw: unknown,
	attr: string,
	readSql: SqlReader | undefined,
): Promise<{ question: Record<string, unknown>; actions: number[] }> {
	if (!isObject(raw) || raw.kind !== "sql") return readSavedQuestion(raw, attr, INSIGHT_KINDS);
	const { v: version, ...written } = raw;
	if (version !== undefined && version !== QUESTION_VERSION) {
		throw invalid(
			"invalid_value",
			`\`${attr}.v\` is the version the question was written for: ${QUESTION_VERSION}, or left out`,
			`${attr}.v`,
		);
	}
	if (!readSql)
		throw notConfigured("SQL needs its parser, which this deployment has not been given");
	return { question: { v: QUESTION_VERSION, ...(await readSql(written)) }, actions: [] };
}

/** A stored question at the current version: upgraded, step by step, from the one it was written for. */
export function currentQuestion(stored: Record<string, unknown>): Record<string, unknown> {
	let { v: version, ...question } = stored;
	while (typeof version === "number" && version !== QUESTION_VERSION) {
		const upgrade = UPGRADES.get(version);
		if (!upgrade) break;
		question = upgrade(question);
		version = version + 1;
	}
	return { v: QUESTION_VERSION, ...question };
}

/** An insight as the API answers with it. */
export function insightJson(insight: StoredInsight, match?: Searched<unknown>["match"]) {
	return {
		id: insight.id,
		short_id: insight.short_id,
		name: insight.name,
		derived_name: insight.derived_name,
		description: insight.description,
		question: currentQuestion(insight.question),
		display: insight.display,
		favorited: insight.favorited,
		tags: insight.tags,
		deleted: insight.deleted,
		dashboard_tiles: insight.dashboard_tiles.map((tile) => ({
			id: tile.id,
			dashboard_id: tile.dashboard_id,
		})),
		created_at: iso(insight.created_at),
		created_by: insight.created_by,
		last_modified_at: iso(insight.last_modified_at),
		last_modified_by: insight.last_modified_by,
		updated_at: iso(insight.updated_at),
		...(match ? { search_match_type: match } : {}),
	};
}

export const noInsight = (ref: string) =>
	notFound(`there is no insight with the id or short id ${ref}`);

/** `display`, as kept: an object or null, at most 16 KB. */
function checkDisplay(display: unknown): void {
	if (display === undefined || display === null) return;
	if (new TextEncoder().encode(JSON.stringify(display)).length > MAX_DISPLAY_BYTES) {
		throw invalid(
			"invalid_value",
			`\`display\` is kept as written, and holds at most ${MAX_DISPLAY_BYTES} bytes of JSON`,
			"display",
		);
	}
}

/**
 * PostHog's legacy definition, refused by name: an insight is a question
 * here (§11), and `filters` would otherwise be refused as any unknown field
 * is, saying less.
 */
function refuseLegacy(body: Record<string, unknown>): void {
	if ("filters" in body) {
		throw invalid(
			"unknown_field",
			"an insight does not take `filters`, PostHog's legacy definition: send its `question`, as `POST /v0/query` takes one",
			"filters",
		);
	}
}

const bodyOf = (body: unknown, what: string): Record<string, unknown> => {
	if (!isObject(body)) throw invalid("invalid_value", `the body must be a JSON object: ${what}`);
	return body;
};

/** `POST /v0/insights`: an insight made. */
export async function createInsight(
	store: LibraryClient,
	raw: unknown,
	writer: Writer,
	readSql?: SqlReader,
): Promise<StoredInsight> {
	const body = bodyOf(raw, "an insight");
	refuseLegacy(body);
	if (body.question === undefined || body.question === null) {
		throw invalid(
			"missing_field",
			"Creating an insight needs a question: `question`, as `POST /v0/query` takes one",
			"question",
		);
	}
	const { question, actions } = await readInsightQuestion(body.question, "question", readSql);
	const parsed = v.safeParse(InsightRequest, body);
	if (!parsed.success) throw problemOf(parsed.issues, "an insight");
	checkDisplay(parsed.output.display);
	const fields = parsed.output;
	return store.createInsight({
		name: fields.name ?? null,
		derived_name: fields.derived_name ?? null,
		description: fields.description ?? null,
		question,
		display: fields.display ?? null,
		favorited: fields.favorited ?? false,
		tags: tagsOf(fields.tags ?? []),
		actions,
		...writer,
	});
}

/** `PATCH /v0/insights/{id}`: an insight changed, deleted (`deleted: true`), or brought back. */
export async function updateInsight(
	store: LibraryClient,
	ref: string,
	raw: unknown,
	writer: Writer,
	readSql?: SqlReader,
): Promise<StoredInsight> {
	const body = bodyOf(raw, "a change to an insight");
	refuseLegacy(body);
	if (body.question === null) {
		throw invalid(
			"invalid_value",
			"An insight needs a question. To keep the stored one, leave `question` out of the request",
			"question",
		);
	}
	const saved =
		body.question === undefined
			? undefined
			: await readInsightQuestion(body.question, "question", readSql);
	const parsed = v.safeParse(InsightChange, body);
	if (!parsed.success) throw problemOf(parsed.issues, "a change to an insight");
	checkDisplay(parsed.output.display);
	const { question: _question, tags, ...fields } = parsed.output;
	const changed = await store.updateInsight(ref, {
		...fields,
		...(tags === undefined ? {} : { tags: tagsOf(tags) }),
		...(saved ? { question: saved.question, actions: saved.actions } : {}),
		...writer,
	});
	if (!changed) throw noInsight(ref);
	return changed;
}

/** `GET /v0/insights/{id}`: by id or short id; a deleted one is not there. */
export async function insightAt(store: LibraryClient, ref: string): Promise<StoredInsight> {
	const found = await store.insight(ref);
	if (!found) throw noInsight(ref);
	return found;
}

// ---------------------------------------------------------------------------
// The list.

const LIST_PARAMS = [
	"search",
	"favorited",
	"tags",
	"dashboard",
	"created_by",
	"kind",
	"short_id",
	"modified_after",
	"modified_before",
	"created_after",
	"created_before",
	"order",
	"limit",
	"offset",
];

/** `true` or `false`, or the error naming the parameter. */
export function booleanParam(params: URLSearchParams, name: string): boolean | undefined {
	const value = one(params, name, 5);
	if (value === undefined) return undefined;
	if (value === "true") return true;
	if (value === "false") return false;
	throw invalid("invalid_value", `\`${name}\` must be \`true\` or \`false\``, name);
}

/** A whole number from `min` to `max`, or the error naming the parameter. */
export function wholeParam(
	params: URLSearchParams,
	name: string,
	min: number,
	max: number,
): number | undefined {
	const value = one(params, name, 16);
	if (value === undefined) return undefined;
	const n = Number(value);
	if (!/^[0-9]+$/.test(value) || n < min || n > max) {
		throw invalid(
			"invalid_value",
			`\`${name}\` must be a whole number from ${min} to ${max}`,
			name,
		);
	}
	return n;
}

/** `limit` (1 to 1,000, 100 unless asked) and `offset`. */
export function pageParams(params: URLSearchParams): { limit: number; offset: number } {
	return {
		limit: wholeParam(params, "limit", 1, PAGE_MOST) ?? PAGE_DEFAULT,
		offset: wholeParam(params, "offset", 0, Number.MAX_SAFE_INTEGER) ?? 0,
	};
}

/** Ids, repeated, each a whole number. */
function idsParam(params: URLSearchParams, name: string): number[] | undefined {
	const values = params.getAll(name);
	if (values.length === 0) return undefined;
	return values.map((value) => {
		if (!/^[1-9][0-9]{0,14}$/.test(value)) {
			throw invalid("invalid_value", `\`${name}\` is a dashboard's id, a whole number`, name);
		}
		return Number(value);
	});
}

function instantParam(
	params: URLSearchParams,
	name: string,
	role: "from" | "to",
	clock: Clock,
): number | undefined {
	const value = one(params, name, 64);
	return value === undefined ? undefined : instantOf(value, role, clock, name);
}

/** `order`: a field an insight may be ordered by, `-` first for descending. */
function orderParam(params: URLSearchParams): { field: InsightOrder; descending: boolean } | null {
	const value = one(params, "order", 32);
	if (value === undefined) return null;
	const field = value.replace(/^-/, "");
	if (!(INSIGHT_ORDERS as readonly string[]).includes(field)) {
		throw invalid(
			"invalid_value",
			`\`order\` must be ${INSIGHT_ORDERS.map((one) => `\`${one}\``).join(", ")}, each with \`-\` first for descending`,
			"order",
		);
	}
	return { field: field as InsightOrder, descending: value.startsWith("-") };
}

/** The comparison an order sorts rows by: the field, then the id, the same way. */
function comparing(order: { field: InsightOrder; descending: boolean }) {
	const sign = order.descending ? -1 : 1;
	return (
		a: { id: number; name: string | null } & Record<InsightOrder, unknown>,
		b: { id: number; name: string | null } & Record<InsightOrder, unknown>,
	): number => {
		if (order.field === "name") {
			if (a.name === null || b.name === null)
				return (
					sign * ((a.name === null ? 1 : 0) - (b.name === null ? 1 : 0)) || sign * (a.id - b.id)
				);
			return (
				sign *
				(byName(a.name.toLowerCase(), b.name.toLowerCase()) ||
					byName(a.name, b.name) ||
					a.id - b.id)
			);
		}
		return sign * ((a[order.field] as number) - (b[order.field] as number) || a.id - b.id);
	};
}

/**
 * `GET /v0/insights`, as PostHog's list: newest change first, or as `order`
 * says; with `search`, PostHog's, over the name, derived name, description
 * and tags, best first unless `order` says. `{"insights", "has_more"}`.
 */
export async function listInsights(store: LibraryClient, url: URL, clock: Clock) {
	const params = readParams(url, LIST_PARAMS);
	const term = searchTerm(params.get("search"));
	const favorited = booleanParam(params, "favorited");
	const tags = params.getAll("tags").map((tag) => tag.trim().toLowerCase());
	const dashboards = idsParam(params, "dashboard");
	const createdBy = params.getAll("created_by");
	const kinds = params.getAll("kind");
	for (const kind of kinds) {
		if (!(INSIGHT_KINDS as readonly string[]).includes(kind)) {
			throw invalid(
				"invalid_value",
				`\`kind\` must be one of ${INSIGHT_KINDS.map((one) => `\`${one}\``).join(", ")}`,
				"kind",
			);
		}
	}
	const shortId = one(params, "short_id", 32);
	const query: InsightListQuery = {
		...(favorited === undefined ? {} : { favorited }),
		...(tags.length ? { tags } : {}),
		...(dashboards ? { dashboards } : {}),
		...(createdBy.length ? { created_by: createdBy } : {}),
		...(kinds.length ? { kinds } : {}),
		...(shortId === undefined ? {} : { short_id: shortId }),
		...optional("modified_after", instantParam(params, "modified_after", "from", clock)),
		...optional("modified_before", instantParam(params, "modified_before", "to", clock)),
		...optional("created_after", instantParam(params, "created_after", "from", clock)),
		...optional("created_before", instantParam(params, "created_before", "to", clock)),
	};
	const order = orderParam(params);
	const { limit, offset } = pageParams(params);
	if (term === null) {
		const page = await store.listInsights({
			...query,
			order: order ?? { field: "last_modified_at", descending: true },
			limit,
			offset,
		});
		return {
			insights: page.insights.map((insight) => insightJson(insight)),
			has_more: page.has_more,
		};
	}
	const rows = await store.insightSearchRows(query);
	let found = fieldSearch(
		rows,
		term,
		(row) => ({
			fields: [nameField(row.name), { text: row.derived_name }, descriptionField(row.description)],
			alsoExact: row.tags.some((tag) => tag.toUpperCase().includes(term.toUpperCase())),
		}),
		(a, b) =>
			a.name === null || b.name === null
				? (a.name === null ? 1 : 0) - (b.name === null ? 1 : 0) || a.id - b.id
				: byName(a.name, b.name) || a.id - b.id,
	);
	if (order) found = [...found].sort((a, b) => comparing(order)(a.row, b.row));
	const page = found.slice(offset, offset + limit);
	const matches = new Map(page.map(({ row, match }) => [row.id, match]));
	const insights = await store.insightsById(page.map(({ row }) => row.id));
	return {
		insights: insights.map((insight) => insightJson(insight, matches.get(insight.id))),
		has_more: found.length > offset + limit,
	};
}

const optional = <K extends string>(key: K, value: number | undefined) =>
	(value === undefined ? {} : { [key]: value }) as Partial<Record<K, number>>;
