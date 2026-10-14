/**
 * Annotations (API.md §5.30): PostHog's dated notes on charts
 * (`products/annotations/backend/api/annotation.py` at `6e7cc9f`), kept in
 * the project's library object (`@plovent/library`), which checks their
 * pointers to insights and dashboards in the same transaction.
 *
 * Read as PostHog's `AnnotationSerializer` reads them, in its words, its
 * fields' lengths counted in code points as Python counts them; this API's
 * own rules where they differ: unknown fields refused, a scope `project`
 * unless sent, an insight's or a dashboard's scope needing its pointer,
 * instants with an offset (§3.4), and pages by cursor.
 */

import {
	ANNOTATION_SCOPES,
	type AnnotationChange,
	type AnnotationFields,
	type AnnotationQuery,
	type AnnotationScope,
	CREATION_TYPES,
	isRefused,
	type LibraryClient,
	type StoredAnnotation,
	type Writer,
} from "@plovent/library";
import { INSTANT_FORMS, parseInstant } from "@plovent/query";
import {
	booleanField,
	charField,
	choiceField,
	DRF,
	integerField,
	objectBody,
	onlyFields,
	refusalError,
	searchSmartSplit,
} from "./drf.ts";
import { invalid, notFound } from "./errors.ts";
import { decodeKeyset, encodeKeyset } from "./keyset.ts";
import { one, readParams } from "./params.ts";
import { wholeParam } from "./savedinsights.ts";
import { type Clock, instantOf, iso } from "./time.ts";

/** PostHog's `content`: a `CharField(max_length=8192)`. */
export const MAX_CONTENT = 8192;
/** PostHog's `emoji`: a `CharField(max_length=16)`, room for one grapheme of several code points. */
export const MAX_EMOJI = 16;

/** A page: 100 unless asked, 1,000 at most (PostHog's default page is its 1,000, with no most). */
const PAGE_DEFAULT = 100;
const PAGE_MOST = 1000;

/** What an annotation is written with: PostHog's fields less its read-only ones. */
const WRITABLE = [
	"content",
	"date_marker",
	"creation_type",
	"dashboard_item",
	"dashboard_id",
	"deleted",
	"scope",
	"emoji",
	"hidden_in_user_interface",
];

/** PostHog's read-only fields, and its user, named when sent. */
const READ_ONLY: Record<string, string> = Object.fromEntries(
	[
		"id",
		"insight_short_id",
		"insight_name",
		"insight_derived_name",
		"dashboard_name",
		"created_by",
		"created_at",
		"updated_at",
	].map((field) => [field, `\`${field}\` is read only: leave it out`]),
);

/** An annotation as the API answers with it: PostHog's fields, `created_by` the token's id. */
export function annotationJson(annotation: StoredAnnotation) {
	return {
		id: annotation.id,
		content: annotation.content,
		date_marker: annotation.date_marker === null ? null : iso(annotation.date_marker),
		creation_type: annotation.creation_type,
		dashboard_item: annotation.insight_id,
		dashboard_id: annotation.dashboard_id,
		dashboard_name: annotation.dashboard_name,
		insight_short_id: annotation.insight_short_id,
		insight_name: annotation.insight_name,
		insight_derived_name: annotation.insight_derived_name,
		created_by: annotation.created_by,
		created_at: annotation.created_at === null ? null : iso(annotation.created_at),
		updated_at: iso(annotation.updated_at),
		deleted: annotation.deleted,
		scope: annotation.scope,
		emoji: annotation.emoji,
		hidden_in_user_interface: annotation.hidden_in_user_interface,
	};
}

const noAnnotation = (id: string) => notFound(`there is no annotation with the id ${id}`);

/** The id a path names, or no such annotation. */
function idOf(text: string): number {
	if (!/^[1-9][0-9]{0,14}$/.test(text)) throw noAnnotation(text);
	return Number(text);
}

/** DRF's `PrimaryKeyRelatedField` of an insight: its id, as a number or digits. */
function insightPk(value: unknown): number | null {
	if (value === null) return null;
	if (typeof value === "number" && Number.isSafeInteger(value)) return value;
	if (typeof value === "string" && /^-?\d{1,15}$/.test(value)) return Number(value);
	throw invalid("incorrect_type", DRF.pkType(value), "dashboard_item");
}

/** DRF's `IntegerField` of a dashboard's id, which takes digits too. */
function dashboardPk(value: unknown): number | null {
	if (typeof value === "string" && /^-?\d{1,15}$/.test(value.trim())) return Number(value.trim());
	return integerField(value, "dashboard_id", true);
}

/** A `date_marker`: an instant, with an offset, or null. */
function dateMarker(value: unknown): number | null {
	if (value === null) return null;
	const at = typeof value === "string" || typeof value === "number" ? parseInstant(value) : null;
	if (at === null) {
		throw invalid(
			"invalid",
			"Datetime has wrong format. Use one of these formats instead: YYYY-MM-DDThh:mm[:ss[.uuuuuu]][+HH:MM|-HH:MM|Z], or epoch milliseconds; a date-time needs its offset",
			"date_marker",
		);
	}
	return at;
}

/**
 * The fields sent, each read as PostHog's serializer reads it, in its
 * order; `Recording scope is deprecated` after them, as PostHog's
 * `validate` says it.
 */
function readFields(raw: unknown, what: string): Partial<AnnotationFields> {
	const body = objectBody(raw);
	onlyFields(body, WRITABLE, what, {
		...READ_ONLY,
		team: "an annotation is the project's its token belongs to: leave `team` out",
		is_emoji: "`is_emoji` moved to PostHog's comments, and is not taken",
		recording_id: "`recording_id` moved to PostHog's comments, and is not taken",
		apply_all: "`apply_all` was replaced by `scope`",
	});
	const fields: Partial<AnnotationFields> = {};
	if ("content" in body)
		fields.content = charField(body.content, "content", {
			max: MAX_CONTENT,
			allowNull: true,
			allowBlank: true,
		});
	if ("date_marker" in body) fields.date_marker = dateMarker(body.date_marker);
	if ("creation_type" in body)
		fields.creation_type = choiceField(body.creation_type, CREATION_TYPES, "creation_type");
	if ("dashboard_item" in body) fields.insight_id = insightPk(body.dashboard_item);
	if ("dashboard_id" in body) fields.dashboard_id = dashboardPk(body.dashboard_id);
	if ("deleted" in body) fields.deleted = booleanField(body.deleted, "deleted") as boolean;
	if ("scope" in body) fields.scope = choiceField(body.scope, ANNOTATION_SCOPES, "scope");
	if ("emoji" in body) {
		// PostHog's `validate_emoji`: blank is none.
		fields.emoji =
			charField(body.emoji, "emoji", { max: MAX_EMOJI, allowNull: true, allowBlank: true }) || null;
	}
	if ("hidden_in_user_interface" in body)
		fields.hidden_in_user_interface = booleanField(
			body.hidden_in_user_interface,
			"hidden_in_user_interface",
			true,
		);
	if (fields.scope === "recording") throw invalid("invalid", "Recording scope is deprecated");
	return fields;
}

/** `POST /v0/annotations`: an annotation made, scoped to the project unless sent. */
export async function createAnnotation(store: LibraryClient, raw: unknown, writer: Writer) {
	if (objectBody(raw).deleted !== undefined)
		throw invalid(
			"unknown_field",
			"a new annotation is not deleted: leave `deleted` out",
			"deleted",
		);
	const { deleted: _deleted, ...sent } = readFields(raw, "an annotation");
	const outcome = await store.createAnnotation({
		content: null,
		date_marker: null,
		scope: "project",
		insight_id: null,
		dashboard_id: null,
		emoji: null,
		creation_type: "USR",
		hidden_in_user_interface: null,
		...sent,
		...writer,
	});
	if (isRefused(outcome)) throw refusalError(outcome.refused);
	return outcome.annotation;
}

/** `GET /v0/annotations/{id}`: one not deleted, unless its parent hides it. */
export async function annotationAt(store: LibraryClient, id: string) {
	const found = await store.annotation(idOf(id));
	if (!found) throw noAnnotation(id);
	return found;
}

/** `PATCH /v0/annotations/{id}`: an annotation changed; `deleted: true` deletes it, `false` brings it back. */
export async function updateAnnotation(
	store: LibraryClient,
	id: string,
	raw: unknown,
	writer: Writer,
) {
	const change: AnnotationChange = { ...readFields(raw, "a change to an annotation"), ...writer };
	const outcome = await store.updateAnnotation(idOf(id), change);
	if (!outcome) throw noAnnotation(id);
	if (isRefused(outcome)) throw refusalError(outcome.refused);
	return outcome.annotation;
}

// ---------------------------------------------------------------------------
// The list.

const LIST_PARAMS = [
	"scope",
	"date_from",
	"date_to",
	"hidden_in_user_interface",
	"search",
	"insight",
	"dashboard",
	"limit",
	"cursor",
];

/** PostHog's `hidden_in_user_interface`: `true`, `1` or `yes`, any case; `false`, `0` or `no`; nothing else. */
function hiddenParam(params: URLSearchParams): boolean | undefined {
	const value = one(params, "hidden_in_user_interface", 8);
	if (value === undefined) return undefined;
	const lowered = value.toLowerCase();
	if (["true", "1", "yes"].includes(lowered)) return true;
	if (["false", "0", "no"].includes(lowered)) return false;
	throw invalid(
		"invalid_value",
		"`hidden_in_user_interface` must be `true` or `false` (`1` and `0`, `yes` and `no` will do)",
		"hidden_in_user_interface",
	);
}

/** PostHog's date range: inclusive, in PostHog's words where an instant cannot be read. */
function rangeParam(
	params: URLSearchParams,
	name: "date_from" | "date_to",
	clock: Clock,
): number | undefined {
	const value = params.get(name);
	if (value === null || value === "") return undefined;
	try {
		return instantOf(value, name === "date_from" ? "from" : "to", clock, name);
	} catch {
		throw invalid("invalid", `Invalid date range: ${name} must be ${INSTANT_FORMS}`, name);
	}
}

/**
 * `GET /v0/annotations`: PostHog's list, `-date_marker, -id`, those without
 * a date first; with `insight`, those its chart draws, PostHog's overlay's
 * rules. `{"annotations", "next_cursor"}`.
 */
export async function listAnnotations(store: LibraryClient, url: URL, clock: Clock) {
	const params = readParams(url, LIST_PARAMS);
	const query: Omit<AnnotationQuery, "limit"> = {};
	const scope = one(params, "scope", 64);
	if (scope !== undefined) {
		// PostHog's: "let's allow the more recently used "insight" scope to be used as "dashboard_item"".
		const named = scope === "insight" ? "dashboard_item" : scope;
		if (!(ANNOTATION_SCOPES as readonly string[]).includes(named))
			throw invalid("invalid", `Invalid scope: ${named}`, "scope");
		query.scope = named as AnnotationScope;
	}
	const from = rangeParam(params, "date_from", clock);
	const to = rangeParam(params, "date_to", clock);
	if (from !== undefined && to !== undefined && from > to)
		throw invalid("invalid", "Invalid date range: date_from must be before date_to", "date_from");
	if (from !== undefined) query.from = from;
	if (to !== undefined) query.to = to;
	const search = params.get("search");
	if (search !== null) {
		if (search.includes("\u0000"))
			throw invalid("null_characters_not_allowed", DRF.nullCharacters, "search");
		const terms = searchSmartSplit(search);
		if (terms.length) query.terms = terms;
	}
	const insight = one(params, "insight", 64);
	const dashboard = wholeParam(params, "dashboard", 1, Number.MAX_SAFE_INTEGER);
	if (dashboard !== undefined && insight === undefined)
		throw invalid(
			"missing_field",
			"`dashboard` says which dashboard an insight's chart is on: send `insight` with it",
			"insight",
		);
	if (insight !== undefined)
		query.overlay = { insight, ...(dashboard === undefined ? {} : { dashboard }) };
	const hidden = hiddenParam(params);
	// A chart draws only what is shown, as PostHog's loads `hidden_in_user_interface=false`.
	if (hidden !== undefined) query.hidden = hidden;
	else if (insight !== undefined) query.hidden = false;
	const limit = wholeParam(params, "limit", 1, PAGE_MOST) ?? PAGE_DEFAULT;
	const cursor = params.get("cursor");
	const after = cursor === null ? undefined : afterOf(decodeKeyset(cursor, "annotations", params));
	const outcome = await store.listAnnotations({
		...query,
		limit,
		...(after ? { after } : {}),
	});
	if (isRefused(outcome)) throw refusalError(outcome.refused);
	const last = outcome.annotations.at(-1);
	return {
		annotations: outcome.annotations.map(annotationJson),
		next_cursor:
			outcome.has_more && last
				? encodeKeyset("annotations", params, [last.date_marker, last.id])
				: null,
	};
}

/** A cursor's place: the last annotation's date marker and id. */
function afterOf(value: unknown): { date_marker: number | null; id: number } {
	const [dateMarker, id] = Array.isArray(value) ? value : [];
	if ((dateMarker !== null && !Number.isSafeInteger(dateMarker)) || !Number.isSafeInteger(id)) {
		throw invalid("invalid_value", "`cursor` is not one this API made", "cursor");
	}
	return { date_marker: dateMarker as number | null, id: id as number };
}
