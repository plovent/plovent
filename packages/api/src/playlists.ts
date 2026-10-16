/**
 * Session recording playlists (API.md §5.32, REPLAY.md §5): PostHog's
 * collections and saved filters
 * (`posthog/session_recordings/session_recording_playlist_api.py` at
 * `6e7cc9f`), kept in the project's library object (`@plovent/library`),
 * and its "Frustration signals" synthetic collection
 * (`synthetic_playlists.py`).
 *
 * A saved filter's `filters` is this API's `recordings` question (§5.8)
 * without its `kind`, `limit` or `cursor`, checked as `/v0/query` reads
 * one on every write. A playlist's recordings are that question asked: a
 * collection's pins, a saved filter's search, a synthetic collection's
 * sessions — a page at a time, as `/v0/query` answers `recordings`.
 *
 * PostHog's checks and their words; this API's where they differ: unknown
 * fields refused, a saved filter's filters kept when a change leaves them
 * out, a malformed session id refused, a pin's absence no error, pages by
 * cursor, and the recordings needing `session_recording:read`.
 */

import {
	AnswerError,
	frustratedSessions,
	MAX_FRUSTRATED_SESSIONS,
	type QueryPlan,
} from "@plovent/query";
import {
	isRefused,
	type LibraryClient,
	type Pin,
	PLAYLIST_ORDERS,
	PLAYLIST_TYPES,
	type PlaylistAfter,
	type PlaylistOrder,
	type PlaylistQuery,
	type PlaylistType,
	type StoredPlaylist,
	SYNTHETIC_PLAYLIST_ADD_ERROR,
	syntheticOf,
	type Writer,
} from "@plovent/library";
import { recordingExpiry, sessionBlocks } from "@plovent/replay";
import * as v from "valibot";
import {
	booleanField,
	charField,
	choiceField,
	DRF,
	objectBody,
	onlyFields,
	refusalError,
} from "./drf.ts";
import { ApiError, invalid, notFound } from "./errors.ts";
import { decodeKeyset, encodeKeyset } from "./keyset.ts";
import { one, readParams } from "./params.ts";
import { type Answering, buildOf, engineError, priced, readQuestion } from "./question.ts";
import type { Recordings } from "./recordings.ts";
import { rerooted, wholeParam } from "./savedinsights.ts";
import { type RecordingsQuestion, SessionId } from "./schema.ts";
import { type Clock, instantOf, iso } from "./time.ts";

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

/** PostHog's `PLAYLIST_LIST_MAX_LIMIT`, and its page: 100. */
const PAGE_DEFAULT = 100;
const PAGE_MOST = 500;

/** A playlist's recordings, a page at a time: PostHog's `SESSION_RECORDINGS_DEFAULT_LIMIT`, 50. */
const RECORDINGS_DEFAULT = 50;
const RECORDINGS_MOST = 1000;

/** PostHog's bulk pin, at most 20 ids a request. */
export const MAX_BULK = 20;

/** The pins a collection's recordings are looked for among: its newest, a question's most ids. */
export const MAX_PINS_ASKED = 1000;

/** PostHog's `LOOKBACK_DAYS`: what "Frustration signals" reads. */
const FRUSTRATION_LOOKBACK_MS = 7 * DAY_MS;

/** PostHog's `CharField(max_length=400)`: a playlist's name and derived name. */
const MAX_NAME = 400;

/** What a question takes that a saved filter does not: it is asked a page at a time, at `…/recordings`. */
const NOT_SAVED = ["kind", "limit", "cursor", "dry_run", "max_bytes"];

const noPlaylist = (shortId: string) =>
	notFound(`there is no recording playlist with the short id ${shortId}`);

const EMPTY_SAVED_FILTERS = {
	count: null,
	has_more: null,
	watched_count: null,
	increased: null,
	last_refreshed_at: null,
};

/**
 * A playlist as the API answers with it: PostHog's fields, `created_by`
 * the token's id, and `recordings_counts` in PostHog's shape — a
 * collection's live pins, a synthetic one's sessions where they are known;
 * nothing watched, there being no users here, and no saved filter's count,
 * which PostHog's hourly job keeps.
 */
export function playlistJson(playlist: StoredPlaylist, sessions: number | null = null) {
	return {
		id: playlist.id,
		short_id: playlist.short_id,
		name: playlist.name,
		derived_name: playlist.derived_name,
		description: playlist.description,
		pinned: playlist.pinned,
		created_at: playlist.created_at === null ? null : iso(playlist.created_at),
		created_by: playlist.created_by,
		deleted: playlist.deleted,
		filters: playlist.filters,
		last_modified_at: playlist.last_modified_at === null ? null : iso(playlist.last_modified_at),
		last_modified_by: playlist.last_modified_by,
		recordings_counts: {
			collection: playlist.is_synthetic
				? {
						count: sessions === null || sessions === 0 ? null : sessions,
						has_more: false,
						watched_count: null,
						increased: null,
						last_refreshed_at: null,
					}
				: { count: playlist.pin_count > 0 ? playlist.pin_count : null, watched_count: null },
			saved_filters: EMPTY_SAVED_FILTERS,
		},
		type: playlist.type,
		is_synthetic: playlist.is_synthetic,
	};
}

/**
 * A saved filter's `filters`: a `recordings` question less what only an
 * asking takes, read as `/v0/query` reads one, its errors said of where
 * they stand under `filters`. `{}` is no filters.
 */
export function readSavedFilter(value: unknown): Record<string, unknown> {
	if (value === null) throw invalid("null", DRF.null, "filters");
	if (typeof value !== "object" || Array.isArray(value)) {
		throw invalid(
			"invalid_value",
			'`filters` must be an object: a `recordings` question, such as `{"window": {"from": "-3d"}, "events": ["$rageclick"]}`',
			"filters",
		);
	}
	const filters = value as Record<string, unknown>;
	if (Object.keys(filters).length === 0) return filters;
	for (const key of NOT_SAVED) {
		if (key in filters) {
			throw invalid(
				"unknown_field",
				`\`filters\` is a \`recordings\` question without \`${key}\`: a saved filter is asked a page at a time, at \`GET …/recordings\``,
				`filters.${key}`,
			);
		}
	}
	try {
		readQuestion({ ...filters, kind: "recordings" });
	} catch (error) {
		throw error instanceof ApiError ? rerooted(error, "filters") : error;
	}
	return filters;
}

const readName = (value: unknown, attr: string) =>
	charField(value, attr, { max: MAX_NAME, allowNull: true, allowBlank: true });

const readDescription = (value: unknown) =>
	charField(value, "description", { allowBlank: true }) as string;

/** PostHog's read-only fields, named when sent. */
const READ_ONLY = Object.fromEntries(
	[
		"id",
		"short_id",
		"created_at",
		"created_by",
		"last_modified_at",
		"last_modified_by",
		"recordings_counts",
		"is_synthetic",
	].map((field) => [field, `\`${field}\` is read only: leave it out`]),
);

const WRITABLE = ["name", "derived_name", "description", "pinned", "deleted", "filters", "type"];

/**
 * `POST /v0/session_recording_playlists`: a collection or a saved filter,
 * PostHog's `create`, its type required and its filters checked by it.
 */
export async function createPlaylist(store: LibraryClient, raw: unknown, writer: Writer) {
	const body = objectBody(raw);
	onlyFields(body, WRITABLE, "a recording playlist", {
		...READ_ONLY,
		_create_in_folder: "there are no folders here",
	});
	if (body.deleted !== undefined)
		throw invalid(
			"unknown_field",
			"a playlist is made not deleted: leave `deleted` out",
			"deleted",
		);
	const type =
		body.type === undefined || body.type === null
			? null
			: choiceField(body.type, PLAYLIST_TYPES, "type");
	if (type === null)
		throw invalid(
			"invalid_input",
			"Must provide a valid playlist type: either filters or collection",
		);
	const sent =
		body.filters === undefined
			? {}
			: body.filters !== null && typeof body.filters === "object" && !Array.isArray(body.filters)
				? (body.filters as Record<string, unknown>)
				: null;
	if (type === "collection" && sent !== null && Object.keys(sent).length > 0)
		throw invalid("invalid_input", "You cannot create a collection with filters");
	if (type === "filters" && sent !== null && Object.keys(sent).length === 0)
		throw invalid("invalid_input", "You must provide a valid filters when creating a saved filter");
	const filters = body.filters === undefined ? {} : readSavedFilter(body.filters);
	return store.createPlaylist({
		name: body.name === undefined ? null : readName(body.name, "name"),
		derived_name:
			body.derived_name === undefined ? null : readName(body.derived_name, "derived_name"),
		description: body.description === undefined ? "" : readDescription(body.description),
		pinned: body.pinned === undefined ? false : (booleanField(body.pinned, "pinned") as boolean),
		type,
		filters,
		...writer,
	});
}

/**
 * `PATCH /v0/session_recording_playlists/{short_id}`: its fields changed,
 * PostHog's `update`; `type` dropped, as PostHog drops it; `filters` left
 * out kept. `deleted: true` deletes it, `false` brings it back.
 */
export async function updatePlaylist(
	store: LibraryClient,
	shortId: string,
	raw: unknown,
	writer: Writer,
) {
	const body = objectBody(raw);
	onlyFields(body, WRITABLE, "a change to a recording playlist", {
		...READ_ONLY,
		_create_in_folder: "there are no folders here",
	});
	if (body.type !== undefined && body.type !== null) choiceField(body.type, PLAYLIST_TYPES, "type");
	const outcome = await store.updatePlaylist(shortId, {
		...(body.name === undefined ? {} : { name: readName(body.name, "name") }),
		...(body.derived_name === undefined
			? {}
			: { derived_name: readName(body.derived_name, "derived_name") }),
		...(body.description === undefined ? {} : { description: readDescription(body.description) }),
		...(body.pinned === undefined
			? {}
			: { pinned: booleanField(body.pinned, "pinned") as boolean }),
		...(body.deleted === undefined
			? {}
			: { deleted: booleanField(body.deleted, "deleted") as boolean }),
		...(body.filters === undefined ? {} : { filters: readSavedFilter(body.filters) }),
		...writer,
	});
	if (!outcome) throw noPlaylist(shortId);
	if (isRefused(outcome)) throw refusalError(outcome.refused);
	return outcome.playlist;
}

/** `GET /v0/session_recording_playlists/{short_id}`: one not deleted, or a synthetic one. */
export async function playlistAt(store: LibraryClient, shortId: string, now: number) {
	const found = await store.playlist(shortId, now);
	if (!found) throw noPlaylist(shortId);
	return found;
}

// ---------------------------------------------------------------------------
// Pins.

/** A session id as a path or a body names one: as capture keeps them. */
function sessionIdOf(value: unknown, attr: string): string {
	const parsed = v.safeParse(SessionId, value);
	if (!parsed.success)
		throw invalid(
			"invalid_value",
			`\`${attr}\` must be a session id: 1 to 70 letters, digits and \`-\``,
			attr,
		);
	return parsed.output;
}

/**
 * What pinning learns of a recording, where the deployment records: when
 * it started and when it expires, from its blocks' listing, so that a
 * collection's count leaves out what has expired and its recordings are
 * looked for over the pins' days. Nothing is refused for a recording not
 * found, as PostHog's `get_or_create` refuses nothing.
 */
async function pinOf(
	sessionId: string,
	recordings: Recordings | undefined,
	project: string,
): Promise<Pin> {
	if (!recordings) return { session_id: sessionId, start_time: null, expires_at: null };
	try {
		const { blocks } = await sessionBlocks(recordings.store, project, sessionId);
		const start = blocks.length ? Math.min(...blocks.map((block) => block.start)) : null;
		return { session_id: sessionId, start_time: start, expires_at: recordingExpiry(blocks) };
	} catch (error) {
		console.error(
			"could not list a pinned recording's blocks",
			error instanceof Error ? error.message : "error",
		);
		return { session_id: sessionId, start_time: null, expires_at: null };
	}
}

/** `POST …/recordings/{session_id}`: a recording pinned to a collection; pinned already, nothing changes. */
export async function pinRecording(
	store: LibraryClient,
	shortId: string,
	sessionId: string,
	recordings: Recordings | undefined,
	project: string,
	now: number,
) {
	const id = sessionIdOf(sessionId, "session_recording_id");
	const outcome = await store.pinRecordings(shortId, [await pinOf(id, recordings, project)], now);
	if (!outcome) throw noPlaylist(shortId);
	if (isRefused(outcome)) throw refusalError(outcome.refused);
	return { success: true };
}

/** `DELETE …/recordings/{session_id}`: unpinned; one not pinned is no error, as PostHog's bulk delete. */
export async function unpinRecording(store: LibraryClient, shortId: string, sessionId: string) {
	const id = sessionIdOf(sessionId, "session_recording_id");
	const outcome = await store.unpinRecordings(shortId, [id], true);
	if (!outcome) throw noPlaylist(shortId);
	if (isRefused(outcome)) throw refusalError(outcome.refused);
	return { success: true };
}

/** A bulk request's ids: PostHog's checks and words, then each a session id. */
function bulkIds(raw: unknown): string[] {
	const body = objectBody(raw);
	onlyFields(body, ["session_recording_ids"], "a bulk request");
	const ids = body.session_recording_ids;
	if (!Array.isArray(ids) || ids.length === 0)
		throw invalid(
			"invalid_input",
			"session_recording_ids must be provided as a non-empty array",
			"session_recording_ids",
		);
	if (ids.length > MAX_BULK)
		throw invalid(
			"invalid_input",
			`Cannot process more than ${MAX_BULK} recordings at once`,
			"session_recording_ids",
		);
	return ids.map((id, i) => sessionIdOf(id, `session_recording_ids[${i}]`));
}

/** `POST …/recordings/bulk_add`: at most 20 pinned, `added_count` the new ones. */
export async function pinRecordings(
	store: LibraryClient,
	shortId: string,
	raw: unknown,
	recordings: Recordings | undefined,
	project: string,
	now: number,
) {
	// PostHog's order: a synthetic collection refused before the ids are read.
	if (syntheticOf(shortId)) throw invalid("invalid_input", SYNTHETIC_PLAYLIST_ADD_ERROR);
	const ids = bulkIds(raw);
	const pins = await Promise.all(ids.map((id) => pinOf(id, recordings, project)));
	const outcome = await store.pinRecordings(shortId, pins, now);
	if (!outcome) throw noPlaylist(shortId);
	if (isRefused(outcome)) throw refusalError(outcome.refused);
	return { success: true, added_count: outcome.added, total_requested: ids.length };
}

/** `POST …/recordings/bulk_delete`: at most 20 unpinned, `deleted_count` those that were pinned. */
export async function unpinRecordings(store: LibraryClient, shortId: string, raw: unknown) {
	const ids = bulkIds(raw);
	const outcome = await store.unpinRecordings(shortId, ids, false);
	if (!outcome) throw noPlaylist(shortId);
	if (isRefused(outcome)) throw refusalError(outcome.refused);
	return { success: true, deleted_count: outcome.deleted, total_requested: ids.length };
}

// ---------------------------------------------------------------------------
// "Frustration signals".

/**
 * PostHog's `_get_frustrated_session_ids`: the sessions of the last 7 days
 * with rage clicks or errors, the most frustrated first. Priced, and
 * refused over budget, as a question is; what it read is the token's.
 */
export async function frustratedSessionIds(answering: Answering): Promise<string[]> {
	const now = answering.now();
	const plan: QueryPlan = frustratedSessions(
		{ from: new Date(now - FRUSTRATION_LOOKBACK_MS), to: new Date(now) },
		buildOf(answering),
	);
	await priced(plan, {}, { max_bytes: answering.maxBytes }, answering);
	try {
		const answer = await answering.engine.run(plan);
		if (answering.meter && answer.scanned_bytes) answering.meter.charge(answer.scanned_bytes);
		return answer.rows
			.map((row) => row.session_id)
			.filter((id): id is string => typeof id === "string" && id !== "")
			.slice(0, MAX_FRUSTRATED_SESSIONS);
	} catch (error) {
		throw engineError(new AnswerError(plan, error));
	}
}

/** A synthetic collection's sessions: kept within the hour, else asked again and kept. */
export async function syntheticSessions(
	store: LibraryClient,
	shortId: string,
	asking: () => Answering,
): Promise<string[]> {
	const answering = asking();
	const now = answering.now();
	const kept = await store.syntheticSessions(shortId, now);
	if (kept) return kept;
	const ids = await frustratedSessionIds(answering);
	await store.keepSyntheticSessions(shortId, ids, now);
	return ids;
}

/**
 * A synthetic collection's count, for a list or a read: its sessions where
 * they can be had, else none, as PostHog's counts degrade to none when
 * their source fails.
 */
export async function syntheticCount(
	store: LibraryClient,
	shortId: string,
	asking: () => Answering,
): Promise<number | null> {
	try {
		return (await syntheticSessions(store, shortId, asking)).length;
	} catch (error) {
		// A deployment that asks no questions has none to count, and need not say so each time.
		if (error instanceof ApiError && error.body.code === "not_configured") return null;
		console.error(
			"could not count a synthetic playlist",
			error instanceof Error ? error.message : "error",
		);
		return null;
	}
}

// ---------------------------------------------------------------------------
// A playlist's recordings.

/**
 * The `recordings` question a playlist's recordings are: a collection's
 * pins, newest start first, over the days they started where pinning
 * learned them, else PostHog's year; a saved filter's own question; a
 * synthetic collection's sessions, over the last 8 days. Null for a
 * collection with nothing pinned, which matches nothing.
 */
export async function playlistQuestion(
	store: LibraryClient,
	shortId: string,
	url: URL,
	asking: () => Answering,
	clock: Clock,
): Promise<RecordingsQuestion | null> {
	const now = clock.now;
	const params = readParams(url, ["limit", "cursor"]);
	const limit = wholeParam(params, "limit", 1, RECORDINGS_MOST) ?? RECORDINGS_DEFAULT;
	const cursor = one(params, "cursor", 4096);
	const paging = { limit, ...(cursor === undefined ? {} : { cursor }) };
	if (syntheticOf(shortId)) {
		const ids = await syntheticSessions(store, shortId, asking);
		if (ids.length === 0) return null;
		return {
			kind: "recordings",
			session_ids: ids,
			// Its sessions by id, whoever recorded them: never the project's default leaving some out.
			filter_test_accounts: false,
			// Relative, so that its pages are one question: a cursor keeps the first page's window.
			window: { from: "-8d" },
			order: "start_time",
			...paging,
		} as RecordingsQuestion;
	}
	const playlist = await store.playlist(shortId, now);
	if (!playlist) throw noPlaylist(shortId);
	if (playlist.type === "filters") {
		// Read again as `/v0/query` reads it: what was saved, asked as it is asked now.
		try {
			return readQuestion({
				...playlist.filters,
				kind: "recordings",
				...paging,
			}) as RecordingsQuestion;
		} catch (error) {
			throw error instanceof ApiError && error.body.attr !== "cursor" && error.body.attr !== "limit"
				? rerooted(error, "filters")
				: error;
		}
	}
	// Its newest pins, a question's most: PostHog's collection shows its newest 50.
	const pins = ((await store.playlistPins(shortId)) ?? [])
		.filter((pin) => pin.expires_at === null || pin.expires_at >= now)
		.slice(0, MAX_PINS_ASKED);
	if (pins.length === 0) return null;
	// PostHog's year, or within it the hours the pins started, where pinning learned them:
	// either the same question on every page, which a cursor is good for.
	const yearAgo = instantOf("-1y", "from", clock, "window.from");
	const starts = pins.map((pin) => pin.start_time);
	const known = starts.every((start): start is number => start !== null);
	const from = known ? Math.min(...starts) - HOUR_MS : null;
	return {
		kind: "recordings",
		session_ids: pins.map((pin) => pin.session_id),
		// Pinned by someone, as PostHog's collection shows its pins, whoever recorded them.
		filter_test_accounts: false,
		window:
			from !== null && from >= yearAgo
				? { from, to: Math.max(...(starts as number[])) + HOUR_MS }
				: { from: "-1y" },
		order: "start_time",
		...paging,
	} as RecordingsQuestion;
}

/** What a collection with nothing to look for answers: no recordings, as PostHog's empty id set. */
export const NO_RECORDINGS = {
	kind: "recordings",
	results: { recordings: [], next_cursor: null },
} as const;

// ---------------------------------------------------------------------------
// The list.

const LIST_PARAMS = [
	"type",
	"collection_type",
	"pinned",
	"user",
	"created_by",
	"date_from",
	"date_to",
	"search",
	"session_recording_id",
	"order",
	"limit",
	"cursor",
];

/** `true`, the one value these take: PostHog's take any, and `pinned=false` would mean pinned. */
function trueParam(params: URLSearchParams, name: string): boolean {
	const value = one(params, name, 8);
	if (value === undefined) return false;
	if (value !== "true")
		throw invalid("invalid_value", `\`${name}\` is \`true\`, or left out`, name);
	return true;
}

function orderParam(params: URLSearchParams): { field: PlaylistOrder; descending: boolean } {
	const value = one(params, "order", 32);
	if (value === undefined) return { field: "last_modified_at", descending: true };
	const field = value.replace(/^-/, "");
	if (!(PLAYLIST_ORDERS as readonly string[]).includes(field)) {
		throw invalid(
			"invalid_value",
			`\`order\` must be ${PLAYLIST_ORDERS.map((one) => `\`${one}\``).join(", ")}, each with \`-\` first for descending`,
			"order",
		);
	}
	return { field: field as PlaylistOrder, descending: value.startsWith("-") };
}

function afterOf(value: unknown): PlaylistAfter {
	const [key, synthetic, id] = Array.isArray(value) ? value : [];
	if (
		!(key === null || typeof key === "string" || typeof key === "number") ||
		typeof synthetic !== "boolean" ||
		!Number.isSafeInteger(id)
	) {
		throw invalid("invalid_value", "`cursor` is not one this API made", "cursor");
	}
	return { key, synthetic, id: id as number };
}

/**
 * `GET /v0/session_recording_playlists`: the project's playlists and the
 * synthetic ones, PostHog's merge and order; `{"session_recording_playlists",
 * "next_cursor"}`.
 */
export async function listPlaylists(
	store: LibraryClient,
	url: URL,
	clock: Clock,
	caller: string,
	asking: () => Answering,
) {
	const params = readParams(url, LIST_PARAMS);
	const query: Omit<PlaylistQuery, "order" | "limit" | "now"> = {};
	const type = one(params, "type", 32);
	if (type !== undefined) query.type = choiceField(type, PLAYLIST_TYPES, "type") as PlaylistType;
	const collectionType = one(params, "collection_type", 32);
	if (collectionType !== undefined)
		query.collection_type = choiceField(
			collectionType,
			["synthetic", "custom"] as const,
			"collection_type",
		);
	if (trueParam(params, "pinned")) query.pinned = true;
	const createdBy = params.getAll("created_by");
	// Both hold where both are asked, as PostHog applies each.
	if (trueParam(params, "user"))
		query.created_by = !createdBy.length || createdBy.includes(caller) ? [caller] : [];
	else if (createdBy.length) query.created_by = createdBy;
	const from = one(params, "date_from", 64);
	const to = one(params, "date_to", 64);
	if (from !== undefined) query.modified_after = instantOf(from, "from", clock, "date_from");
	if (to !== undefined) query.modified_before = instantOf(to, "to", clock, "date_to");
	const search = one(params, "search", 400);
	if (search !== undefined) query.search = search;
	const session = one(params, "session_recording_id", 70);
	if (session !== undefined)
		query.session_recording_id = sessionIdOf(session, "session_recording_id");
	const order = orderParam(params);
	const limit = wholeParam(params, "limit", 1, PAGE_MOST) ?? PAGE_DEFAULT;
	const cursor = params.get("cursor");
	const after = cursor === null ? undefined : afterOf(decodeKeyset(cursor, "playlists", params));
	const page = await store.listPlaylists({
		...query,
		order,
		limit,
		now: clock.now,
		...(after ? { after } : {}),
	});
	const playlists = await Promise.all(
		page.playlists.map(async (playlist) =>
			playlistJson(
				playlist,
				playlist.is_synthetic ? await syntheticCount(store, playlist.short_id, asking) : null,
			),
		),
	);
	return {
		session_recording_playlists: playlists,
		next_cursor: page.next
			? encodeKeyset("playlists", params, [page.next.key, page.next.synthetic, page.next.id])
			: null,
	};
}
