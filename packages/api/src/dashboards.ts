/**
 * Dashboards and their tiles (API.md §5.28), PostHog's
 * (`products/dashboards/backend/api/dashboard.py` at `6e7cc9f`), kept in the
 * project's library object (`@plovent/library`): checked here for their
 * shape, in PostHog's words where it has them, and there for what only the
 * stored state can refuse.
 *
 * A dashboard's `filters` and a tile's `filters_overrides` are partial
 * questions in this API's field names (`overlay.ts`), checked when stored as
 * a question's own fields are: their filters as a question would read them,
 * their window's instants, PostHog's `OR` groups refused.
 *
 * Reading a dashboard asks nothing: its tiles hold their insights' questions
 * as saved. `GET …/answers` asks them (`answers.ts`).
 */

import type {
	DashboardChange as StoredChange,
	DashboardView,
	LibraryClient,
	Refusal,
	StoredDashboard,
	StoredText,
	TileView,
	Writer,
} from "@plovent/library";
import * as v from "valibot";
import { tagsOf } from "./actions.ts";
import { ApiError, conflict, invalid, notFound } from "./errors.ts";
import { checkFilters } from "./filters.ts";
import { problemOf } from "./issues.ts";
import { type Layer, flattenFilters } from "./overlay.ts";
import { one, readParams } from "./params.ts";
import { booleanParam, insightJson, pageParams, rerooted } from "./savedinsights.ts";
import {
	CopyTileRequest,
	DashboardChange,
	DashboardFilters,
	DashboardRequest,
	DeleteTileRequest,
	InsightTileRequest,
	MoveTileRequest,
	ReorderTilesRequest,
	TextTileChange,
	TextTileRequest,
	TileFilters,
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

/** PostHog's `Text.body`: `CharField(max_length=4000)`. */
export const MAX_TEXT_LENGTH = 4000;

const isObject = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

export const noDashboard = (id: string) => notFound(`there is no dashboard with the id ${id}`);

/** A dashboard's id from its path: a whole number, or no dashboard. */
export function dashboardIdOf(id: string): number {
	if (!/^[1-9][0-9]{0,14}$/.test(id)) throw noDashboard(id);
	return Number(id);
}

/** What the library object refused, as the API says it. */
export function refusedBy(refusal: Refusal): ApiError {
	if (refusal.status === 404) return notFound(refusal.detail);
	if (refusal.status === 409) return conflict(refusal.detail);
	return invalid(refusal.code, refusal.detail, refusal.attr);
}

function done<T>(outcome: T | { refused: Refusal }): T {
	if (isObject(outcome) && "refused" in outcome) throw refusedBy(outcome.refused as Refusal);
	return outcome as T;
}

// ---------------------------------------------------------------------------
// Filters: the layers a dashboard and a tile lay over their insights' questions.

/**
 * PostHog's refusal of an `OR` group, said where it is: a dashboard's
 * filters are AND-combined (`_validated_filters`).
 */
function refuseAnyGroups(filters: unknown, attr: string): void {
	if (!Array.isArray(filters)) return;
	for (const [i, item] of filters.entries()) {
		if (!isObject(item)) continue;
		if ("any" in item) {
			throw invalid(
				"invalid_value",
				"Property groups must be AND-combined; OR groups are not supported",
				`${attr}[${i}]`,
			);
		}
		if ("all" in item) refuseAnyGroups(item.all, `${attr}[${i}].all`);
	}
}

/**
 * A layer as a request sends it, looked at before its shape is: an object
 * (an array is not one, whatever its keys), with no `OR` group.
 */
function precheckLayer(value: unknown, attr: string): void {
	if (value === undefined || value === null) return;
	if (!isObject(value)) throw invalid("invalid_value", `\`${attr}\` must be an object`, attr);
	refuseAnyGroups(value.filters, `${attr}.filters`);
}

/**
 * A dashboard's `filters`, or a tile's `filters_overrides` (`tile`), or what
 * a request lays over either: checked as a question's fields are, and kept
 * with its filters flat, as PostHog keeps a dashboard's.
 */
export function readLayer(raw: unknown, attr: string, clock: Clock, tile: boolean): Layer {
	if (!isObject(raw)) throw invalid("invalid_value", `\`${attr}\` must be an object`, attr);
	refuseAnyGroups(raw.filters, `${attr}.filters`);
	const parsed = v.safeParse(tile ? TileFilters : DashboardFilters, raw);
	if (!parsed.success)
		throw rerooted(
			problemOf(parsed.issues, tile ? "a tile's filters" : "a dashboard's filters"),
			attr,
		);
	const layer = { ...parsed.output } as Layer & Record<string, unknown>;
	if (Array.isArray(raw.filters)) {
		const flat = flattenFilters(raw.filters);
		checkFilters(flat, `${attr}.filters`, clock, {
			behavioral:
				"a dashboard's filters are property filters: what a person did is a question's own",
			sessions: true,
		});
		if (flat.length > 0) layer.filters = flat;
		else delete layer.filters;
	}
	const window = parsed.output.window;
	if (window?.from !== undefined && window.from !== "all")
		instantOf(window.from, "from", clock, `${attr}.window.from`);
	if (window?.to !== undefined) instantOf(window.to, "to", clock, `${attr}.window.to`);
	return layer;
}

/**
 * A JSON parameter laid over a dashboard's or a tile's own filters, key by
 * key, as PostHog merges `filters_override` and `tile_filters_override`.
 */
export function overrideParam(
	params: URLSearchParams,
	name: "filters_override" | "tile_filters_override",
	clock: Clock,
): Layer | undefined {
	const raw = params.get(name);
	if (raw === null || raw === "") return undefined;
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		throw invalid("invalid_json", `Invalid JSON passed in ${name} parameter`, name);
	}
	return readLayer(parsed, name, clock, name === "tile_filters_override");
}

// ---------------------------------------------------------------------------
// As the API answers with them.

export function textJson(text: StoredText) {
	return {
		id: text.id,
		body: text.body,
		created_at: iso(text.created_at),
		created_by: text.created_by,
		last_modified_at: iso(text.last_modified_at),
		last_modified_by: text.last_modified_by,
	};
}

export function tileJson(view: TileView) {
	const { tile } = view;
	return {
		id: tile.id,
		order: view.order,
		layouts: tile.layouts,
		color: tile.color,
		filters_overrides: tile.filters_overrides,
		show_description: tile.show_description,
		transparent_background: tile.transparent_background,
		insight: view.insight ? insightJson(view.insight) : null,
		text: view.text ? textJson(view.text) : null,
	};
}

export function dashboardSummaryJson(
	dashboard: StoredDashboard,
	match?: Searched<unknown>["match"],
) {
	return {
		id: dashboard.id,
		name: dashboard.name,
		description: dashboard.description,
		pinned: dashboard.pinned,
		tags: dashboard.tags,
		filters: dashboard.filters,
		creation_mode: dashboard.creation_mode,
		deleted: dashboard.deleted,
		created_at: iso(dashboard.created_at),
		created_by: dashboard.created_by,
		...(match ? { search_match_type: match } : {}),
	};
}

export function dashboardJson(view: DashboardView) {
	return { ...dashboardSummaryJson(view.dashboard), tiles: view.tiles.map(tileJson) };
}

// ---------------------------------------------------------------------------
// Dashboards.

const bodyOf = (body: unknown, what: string): Record<string, unknown> => {
	if (!isObject(body)) throw invalid("invalid_value", `the body must be a JSON object: ${what}`);
	return body;
};

/** `GET /v0/dashboards/{id}`; a deleted one is not there. */
export async function dashboardAt(store: LibraryClient, id: string): Promise<DashboardView> {
	const found = await store.dashboard(dashboardIdOf(id));
	if (!found) throw noDashboard(id);
	return found;
}

/**
 * `POST /v0/dashboards`, PostHog's `create`: with `use_dashboard`, a
 * duplicate of it, its tiles the same insights and texts, or with
 * `duplicate_tiles` copies of them; its filters unless others are sent.
 */
export async function createDashboard(
	store: LibraryClient,
	raw: unknown,
	writer: Writer,
	clock: Clock,
): Promise<DashboardView> {
	const body = bodyOf(raw, "a dashboard");
	precheckLayer(body.filters, "filters");
	const parsed = v.safeParse(DashboardRequest, body);
	if (!parsed.success) throw problemOf(parsed.issues, "a dashboard");
	const fields = parsed.output;
	if (fields.duplicate_tiles !== undefined && fields.use_dashboard === undefined) {
		throw invalid(
			"invalid_value",
			"`duplicate_tiles` copies the tiles of `use_dashboard`, which is not given",
			"duplicate_tiles",
		);
	}
	// Sent and not empty, as PostHog reads `filters`: else a duplicate takes its source's.
	const filters =
		fields.filters !== undefined && Object.keys(fields.filters).length > 0
			? readLayer(body.filters, "filters", clock, false)
			: undefined;
	return done(
		await store.createDashboard({
			name: fields.name ?? null,
			description: fields.description ?? "",
			pinned: fields.pinned ?? false,
			tags: tagsOf(fields.tags ?? []),
			...(filters ? { filters: filters as Record<string, unknown> } : {}),
			...(fields.use_dashboard === undefined ? {} : { use_dashboard: fields.use_dashboard }),
			...(fields.duplicate_tiles === undefined ? {} : { duplicate_tiles: fields.duplicate_tiles }),
			...writer,
		}),
	).dashboard;
}

/**
 * `PATCH /v0/dashboards/{id}`, PostHog's `update`: its fields, `filters`
 * replaced, deleted (with `delete_insights`) or brought back, its tiles'
 * display, and tiles duplicated onto it.
 */
export async function updateDashboard(
	store: LibraryClient,
	idText: string,
	raw: unknown,
	writer: Writer,
	clock: Clock,
): Promise<DashboardView> {
	const id = dashboardIdOf(idText);
	const body = bodyOf(raw, "a change to a dashboard");
	precheckLayer(body.filters, "filters");
	if (Array.isArray(body.tiles))
		for (const [i, tile] of body.tiles.entries())
			if (isObject(tile)) precheckLayer(tile.filters_overrides, `tiles[${i}].filters_overrides`);
	const parsed = v.safeParse(DashboardChange, body);
	if (!parsed.success) throw problemOf(parsed.issues, "a change to a dashboard");
	const { tiles, duplicate_tiles, filters, tags, ...fields } = parsed.output;
	const change: StoredChange = {
		...fields,
		...(tags === undefined ? {} : { tags: tagsOf(tags) }),
		...(filters === undefined
			? {}
			: { filters: readLayer(body.filters, "filters", clock, false) as Record<string, unknown> }),
		...(tiles === undefined
			? {}
			: {
					tiles: tiles.map((tile, i) => {
						const at = `tiles[${i}]`;
						const { filters_overrides, ...display } = tile;
						return {
							...display,
							...(filters_overrides === undefined
								? {}
								: {
										filters_overrides:
											filters_overrides === null
												? {}
												: (readLayer(
														(body.tiles as Record<string, unknown>[])[i]?.filters_overrides,
														`${at}.filters_overrides`,
														clock,
														true,
													) as Record<string, unknown>),
									}),
							at,
						};
					}),
				}),
		...(duplicate_tiles === undefined
			? {}
			: {
					duplicate_tiles: duplicate_tiles.map((one) => ({
						id: one.id,
						layouts: one.layouts ?? {},
					})),
				}),
		...writer,
	};
	const outcome = await store.updateDashboard(id, change);
	if (!outcome) throw noDashboard(idText);
	return done(outcome).dashboard;
}

/**
 * `GET /v0/dashboards`, PostHog's list: pinned first, then by name; with
 * `search`, PostHog's, over the name, description and tags, best first.
 * `{"dashboards", "has_more"}`.
 */
export async function listDashboards(store: LibraryClient, url: URL) {
	const params = readParams(url, ["search", "pinned", "tags", "creation_mode", "limit", "offset"]);
	const term = searchTerm(params.get("search"));
	const pinned = booleanParam(params, "pinned");
	const tags = params.getAll("tags").map((tag) => tag.trim().toLowerCase());
	const mode = one(params, "creation_mode", 16);
	if (mode !== undefined && mode !== "default" && mode !== "duplicate") {
		throw invalid(
			"invalid_value",
			"`creation_mode` must be `default` or `duplicate`",
			"creation_mode",
		);
	}
	const filter = {
		...(pinned === undefined ? {} : { pinned }),
		...(tags.length ? { tags } : {}),
		...(mode === undefined ? {} : { creation_mode: mode as "default" | "duplicate" }),
	};
	const { limit, offset } = pageParams(params);
	if (term === null) {
		const page = await store.listDashboards(filter, limit, offset);
		return {
			dashboards: page.dashboards.map((dashboard) => dashboardSummaryJson(dashboard)),
			has_more: page.has_more,
		};
	}
	const rows = await store.dashboardSearchRows(filter);
	const upper = term.toUpperCase();
	const found = fieldSearch(
		rows,
		term,
		(row) => ({
			fields: [nameField(row.name), descriptionField(row.description)],
			alsoExact: row.tags.some((tag) => tag.toUpperCase().includes(upper)),
		}),
		// PostHog's tiebreakers: pinned first, then by name, then by id.
		(a, b) =>
			(b.pinned ? 1 : 0) - (a.pinned ? 1 : 0) ||
			(a.name === null || b.name === null
				? (a.name === null ? 1 : 0) - (b.name === null ? 1 : 0)
				: byName(a.name, b.name)) ||
			a.id - b.id,
	);
	const page = found.slice(offset, offset + limit);
	const matches = new Map(page.map(({ row, match }) => [row.id, match]));
	const dashboards = await store.dashboardsById(page.map(({ row }) => row.id));
	return {
		dashboards: dashboards.map((dashboard) =>
			dashboardSummaryJson(dashboard, matches.get(dashboard.id)),
		),
		has_more: found.length > offset + limit,
	};
}

// ---------------------------------------------------------------------------
// Tiles.

/** A text tile's body, checked in PostHog's words: `create_text_tile`'s "Tile", `update_text_tile`'s "Text". */
function checkBody(body: unknown, which: "Tile" | "Text"): void {
	if (body === null || body === "")
		throw invalid("invalid_value", `${which} body cannot be empty`, "body");
	if (typeof body === "string" && body.length > MAX_TEXT_LENGTH)
		throw invalid(
			"invalid_value",
			`${which} body cannot exceed ${MAX_TEXT_LENGTH} characters`,
			"body",
		);
}

/**
 * `POST /v0/dashboards/{id}/create_insight_tile`: an insight put on the
 * dashboard, the twin of PostHog's `create_text_tile`; its hidden tile there
 * revived, as PostHog revives one rather than make a second.
 */
export async function createInsightTile(
	store: LibraryClient,
	idText: string,
	raw: unknown,
	writer: Writer,
	clock: Clock,
): Promise<TileView> {
	const id = dashboardIdOf(idText);
	const body = bodyOf(raw, "an insight to put on the dashboard");
	precheckLayer(body.filters_overrides, "filters_overrides");
	const parsed = v.safeParse(InsightTileRequest, body);
	if (!parsed.success) throw problemOf(parsed.issues, "an insight's tile");
	const { insight, filters_overrides, ...display } = parsed.output;
	return done(
		await store.createInsightTile(id, {
			insight: String(insight),
			...display,
			...(filters_overrides === undefined
				? {}
				: {
						filters_overrides: readLayer(
							body.filters_overrides,
							"filters_overrides",
							clock,
							true,
						) as Record<string, unknown>,
					}),
			...writer,
		}),
	).tile;
}

/** `POST /v0/dashboards/{id}/create_text_tile`, PostHog's: a markdown text on the dashboard. */
export async function createTextTile(
	store: LibraryClient,
	idText: string,
	raw: unknown,
	writer: Writer,
): Promise<TileView> {
	const id = dashboardIdOf(idText);
	const body = bodyOf(raw, "a text tile");
	checkBody(body.body, "Tile");
	const parsed = v.safeParse(TextTileRequest, body);
	if (!parsed.success) throw problemOf(parsed.issues, "a text tile");
	return done(await store.createTextTile(id, { ...parsed.output, ...writer })).tile;
}

/** `POST /v0/dashboards/{id}/update_text_tile`, PostHog's: a text tile's body, layouts (replaced) or color. */
export async function updateTextTile(
	store: LibraryClient,
	idText: string,
	raw: unknown,
	writer: Writer,
): Promise<TileView> {
	const id = dashboardIdOf(idText);
	const body = bodyOf(raw, "a change to a text tile");
	if ("body" in body) checkBody(body.body, "Text");
	const parsed = v.safeParse(TextTileChange, body);
	if (!parsed.success) throw problemOf(parsed.issues, "a change to a text tile");
	return done(await store.updateTextTile(id, { ...parsed.output, ...writer })).tile;
}

/** `POST /v0/dashboards/{id}/delete_tile`, PostHog's: the tile hidden, the rest pulled up. */
export async function deleteTile(
	store: LibraryClient,
	idText: string,
	raw: unknown,
): Promise<void> {
	const id = dashboardIdOf(idText);
	const parsed = v.safeParse(DeleteTileRequest, bodyOf(raw, "the tile to delete"));
	if (!parsed.success) throw problemOf(parsed.issues, "the tile to delete");
	done(await store.deleteTile(id, parsed.output.tile_id));
}

/** `POST /v0/dashboards/{id}/move_tile`, PostHog's: the source dashboard, as after. */
export async function moveTile(
	store: LibraryClient,
	idText: string,
	raw: unknown,
): Promise<DashboardView> {
	const id = dashboardIdOf(idText);
	const parsed = v.safeParse(MoveTileRequest, bodyOf(raw, "the tile to move"));
	if (!parsed.success) throw problemOf(parsed.issues, "the tile to move");
	return done(await store.moveTile(id, parsed.output.to_dashboard, parsed.output.tile.id))
		.dashboard;
}

/** `POST /v0/dashboards/{id}/copy_tile`, PostHog's: this dashboard, the destination, as after. */
export async function copyTile(
	store: LibraryClient,
	idText: string,
	raw: unknown,
): Promise<DashboardView> {
	const id = dashboardIdOf(idText);
	const parsed = v.safeParse(CopyTileRequest, bodyOf(raw, "the tile to copy"));
	if (!parsed.success) throw problemOf(parsed.issues, "the tile to copy");
	return done(await store.copyTile(id, parsed.output.fromDashboardId, parsed.output.tileId))
		.dashboard;
}

/** `POST /v0/dashboards/{id}/reorder_tiles`, PostHog's: tiles laid out again in this order. */
export async function reorderTiles(
	store: LibraryClient,
	idText: string,
	raw: unknown,
): Promise<DashboardView> {
	const id = dashboardIdOf(idText);
	const parsed = v.safeParse(ReorderTilesRequest, bodyOf(raw, "an order of tiles"));
	if (!parsed.success) throw problemOf(parsed.issues, "an order of tiles");
	return done(
		await store.reorderTiles(id, parsed.output.tile_order, parsed.output.layout ?? "preserve"),
	).dashboard;
}

/** `one` for a parameter that names something by id: a whole number, or none. */
export function idParam(params: URLSearchParams, name: string): number | undefined {
	const value = one(params, name, 16);
	if (value === undefined) return undefined;
	if (!/^[1-9][0-9]{0,14}$/.test(value))
		throw invalid("invalid_value", `\`${name}\` is an id, a whole number`, name);
	return Number(value);
}
