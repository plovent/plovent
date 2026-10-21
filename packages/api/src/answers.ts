/**
 * Saved questions' answers (API.md §5.28): `GET /v0/insights/{id}/answer`
 * and `GET /v0/dashboards/{id}/answers`, PostHog's insight read with
 * `refresh` and its dashboard's `run_insights`.
 *
 * Each asks a saved question as `POST /v0/query` asks one — the same
 * `ask()`, cache, pricing and hourly budget — so a saved insight and the same
 * question asked directly share their cached answer. Unlike PostHog's, whose
 * every read is cache-only, an answer always answers: cached, else computed.
 *
 * On a dashboard, each insight's question has the dashboard's filters and
 * its tile's laid over it (`overlay.ts`); each tile is answered on its own,
 * and fails on its own, its error where its answer would be, as PostHog's
 * tile degrades in place.
 *
 * An insight's SQL is answered as `POST /v0/sql` answers, whole: its
 * variables' defaults spliced in, 100 rows unless its own `LIMIT` says, its
 * window the dashboard's or the tile's where they give one (§5.28).
 */

import type { DashboardView, LibraryClient, StoredInsight, TileView } from "@plovent/library";
import { ApiError, invalid } from "./errors.ts";
import { type Layer, overlay, type QuestionJson } from "./overlay.ts";
import { readParams } from "./params.ts";
import { readQuestion, type WholeQuestion } from "./question.ts";
import { dashboardAt, idParam, overrideParam } from "./dashboards.ts";
import { booleanParam, currentQuestion, insightAt, rerooted, wholeParam } from "./savedinsights.ts";
import type { Scope } from "./scopes.ts";
import type { SqlDefinition } from "./sql.ts";
import type { Clock } from "./time.ts";

/** How many of a dashboard's tiles are asked at once: R2 SQL answers one query at a time anyway. */
export const TILES_AT_ONCE = 4;

/** What an answer takes besides its question: PostHog's `refresh`, and this API's budget options. */
interface RunOptions {
	refresh?: boolean;
	dry_run?: boolean;
	max_bytes?: number;
}

function runOptions(params: URLSearchParams): RunOptions {
	const refresh = booleanParam(params, "refresh");
	const dryRun = booleanParam(params, "dry_run");
	const maxBytes = wholeParam(params, "max_bytes", 1, Number.MAX_SAFE_INTEGER);
	return {
		...(refresh === undefined ? {} : { refresh }),
		...(dryRun === undefined ? {} : { dry_run: dryRun }),
		...(maxBytes === undefined ? {} : { max_bytes: maxBytes }),
	};
}

/** A layer and what is laid over it key by key, as PostHog merges an override over the stored filters. */
const merged = (stored: Record<string, unknown>, over: Layer | undefined): Layer =>
	({ ...stored, ...over }) as Layer;

/** An insight's SQL as it runs: its definition, the layers' window over its own, and the run's budget. */
export interface SqlAsked {
	definition: SqlDefinition;
	dry_run?: boolean;
	max_bytes?: number;
}

/**
 * The question a tile or insight runs: its own, the layers over it, and as
 * `/v0/query` reads it; or its SQL, as `POST /v0/sql` answers it.
 */
export type Effective = {
	/** As shown: the saved question with the layers laid over it, and its version. */
	shown: Record<string, unknown>;
} & (
	| { /** As asked: read by `/v0/query`'s reader, with the run options. */ question: WholeQuestion }
	| { sql: SqlAsked }
);

export function effective(
	insight: StoredInsight,
	dashboard: Layer | undefined,
	tile: Layer | undefined,
	options: RunOptions,
): Effective {
	const { v: version, ...saved } = currentQuestion(insight.question);
	const laid = overlay(saved as QuestionJson, dashboard, tile);
	if (laid.kind === "sql") {
		// Never cached, as `/v0/sql` is not: `refresh` changes nothing.
		const { refresh: _refresh, ...budget } = options;
		return {
			shown: { v: version, ...laid },
			sql: { definition: laid as unknown as SqlDefinition, ...budget },
		};
	}
	let question: WholeQuestion;
	try {
		question = readQuestion({ ...laid, ...options }) as WholeQuestion;
	} catch (error) {
		throw error instanceof ApiError ? rerooted(error, "question") : error;
	}
	return { shown: { v: version, ...laid }, question };
}

/**
 * A saved question as a dashboard's tile asks it, for what asks it outside a
 * request — a subscription's delivery (§5.40): the dashboard's filters and
 * the tile's laid over it, as these answers lay them, read as `/v0/query`
 * reads it; or, for SQL, as `POST /v0/sql` answers it. The question as
 * shown, with its version, and which it is.
 */
export function laidQuestion(
	question: Record<string, unknown>,
	dashboard: Record<string, unknown> | null,
	tile: Record<string, unknown> | null,
): { shown: Record<string, unknown>; sql: boolean } {
	// Only its question is read of the insight.
	const laid = effective(
		{ question } as StoredInsight,
		(dashboard ?? undefined) as Layer | undefined,
		(tile ?? undefined) as Layer | undefined,
		{},
	);
	return { shown: laid.shown, sql: "sql" in laid };
}

// ---------------------------------------------------------------------------
// One insight.

export type InsightAsked = { insight: StoredInsight } & Effective;

/**
 * `GET /v0/insights/{id}/answer`, read: the insight, and its question as it
 * runs — on `dashboard`, with that dashboard's filters and its tile's laid
 * over it, where PostHog's `from_dashboard` is; with `filters_override` and
 * `tile_filters_override` merged over those, key by key, as PostHog merges
 * them. A dashboard the insight has no tile on is refused, where PostHog
 * ignores it.
 */
export async function readInsightAnswer(
	store: LibraryClient,
	ref: string,
	url: URL,
	clock: Clock,
): Promise<InsightAsked> {
	const params = readParams(url, [
		"refresh",
		"dry_run",
		"max_bytes",
		"dashboard",
		"filters_override",
		"tile_filters_override",
	]);
	const insight = await insightAt(store, ref);
	const dashboardOverride = overrideParam(params, "filters_override", clock);
	const tileOverride = overrideParam(params, "tile_filters_override", clock);
	const dashboardId = idParam(params, "dashboard");
	let dashboard: Layer | undefined = dashboardOverride;
	let tile: Layer | undefined = tileOverride;
	if (dashboardId !== undefined) {
		const view = await store.dashboard(dashboardId);
		const placed = view?.tiles.find((one) => one.insight?.id === insight.id);
		if (!view || !placed) {
			throw invalid(
				"invalid_value",
				`insight ${insight.short_id} has no tile on a dashboard with the id ${dashboardId}`,
				"dashboard",
			);
		}
		dashboard = merged(view.dashboard.filters, dashboardOverride);
		tile = merged(placed.tile.filters_overrides, tileOverride);
	}
	return { insight, ...effective(insight, dashboard, tile, runOptions(params)) };
}

/** Its answer, beside the question that was asked. */
export function insightAnswerJson(asked: InsightAsked, answer: unknown) {
	return {
		insight: { id: asked.insight.id, short_id: asked.insight.short_id },
		question: asked.shown,
		answer,
	};
}

// ---------------------------------------------------------------------------
// A dashboard's.

/** What answering a dashboard is given: the caller's scopes, and `/v0/query`'s own asking. */
export interface Answerer {
	/** The scope a question needs, as `/v0/query` chooses it. */
	scopeOf(question: WholeQuestion): Scope;
	/** Whether the caller holds it: asked of the router, which checks only the scopes the operation lists. */
	holds(scope: Scope): boolean;
	ask(question: WholeQuestion): Promise<unknown>;
	/** An insight's SQL, answered as `POST /v0/sql` answers it. */
	askSql(sql: SqlAsked): Promise<unknown>;
}

/** An error, as a tile carries it: the API's own body, or a fault, named, not dumped. */
function errorOf(error: unknown) {
	if (error instanceof ApiError) return error.body;
	console.error(
		"a dashboard tile failed",
		error instanceof Error ? `${error.name}: ${error.message}` : "error",
	);
	return {
		type: "server_error",
		code: "internal",
		detail: "something went wrong on the server; its logs say what",
	};
}

/** PostHog's `tile_ids`: comma-separated ids, each once, in the order given. */
function tileIdsParam(params: URLSearchParams): number[] {
	const raw = params.get("tile_ids");
	if (raw === null || raw.trim() === "") return [];
	const parts = raw
		.split(",")
		.map((part) => part.trim())
		.filter(Boolean);
	if (!parts.every((part) => /^[0-9]{1,15}$/.test(part)))
		throw invalid(
			"invalid_value",
			"tile_ids must be a comma-separated list of integers.",
			"tile_ids",
		);
	return [...new Set(parts.map(Number))];
}

type Estimate = { bytes: number; billed_bytes: number; cost_usd: number; files: number };

/**
 * `GET /v0/dashboards/{id}/answers`, PostHog's `run_insights` as JSON: each
 * insight tile's question, the dashboard's filters and its own laid over
 * it, asked in reading order, or only those `tile_ids` names; text tiles
 * skipped. Each tile's `order` is its place among all the dashboard's.
 */
export async function dashboardAnswers(
	store: LibraryClient,
	id: string,
	url: URL,
	clock: Clock,
	answerer: Answerer,
) {
	const params = readParams(url, [
		"refresh",
		"dry_run",
		"max_bytes",
		"tile_ids",
		"filters_override",
	]);
	const options = runOptions(params);
	const dashboardOverride = overrideParam(params, "filters_override", clock);
	const wanted = tileIdsParam(params);
	const view: DashboardView = await dashboardAt(store, id);
	let tiles: TileView[] = view.tiles;
	if (wanted.length > 0) {
		const on = new Set(view.tiles.map(({ tile }) => tile.id));
		const unknown = wanted.filter((one) => !on.has(one)).sort((a, b) => a - b);
		if (unknown.length > 0) {
			throw invalid(
				"invalid_value",
				`These tile IDs are not on this dashboard: ${unknown.join(", ")}. Read the dashboard to see the tiles it has.`,
				"tile_ids",
			);
		}
		tiles = tiles.filter(({ tile }) => wanted.includes(tile.id));
	}
	const dashboardLayer = merged(view.dashboard.filters, dashboardOverride);
	const asked = tiles.filter(
		(one): one is TileView & { insight: StoredInsight } => one.insight !== null,
	);
	const answered = Array.from<Record<string, unknown>>({ length: asked.length });
	let next = 0;
	const worker = async () => {
		for (let i = next++; i < asked.length; i = next++) {
			const { tile, order, insight } = asked[i] as TileView & { insight: StoredInsight };
			const shown = {
				id: tile.id,
				order,
				insight: {
					id: insight.id,
					short_id: insight.short_id,
					name: insight.name,
					derived_name: insight.derived_name,
				},
			};
			let laid: Effective | null = null;
			try {
				laid = effective(insight, dashboardLayer, tile.filters_overrides as Layer, options);
				const scope = "sql" in laid ? "sql:read" : answerer.scopeOf(laid.question);
				if (!answerer.holds(scope)) {
					throw new ApiError(403, {
						type: "permission_denied",
						code: "missing_scope",
						detail: `this token does not have \`${scope}\`, which this tile's question needs`,
						extra: { scope },
					});
				}
				const answer =
					"sql" in laid ? await answerer.askSql(laid.sql) : await answerer.ask(laid.question);
				answered[i] = { ...shown, question: laid.shown, answer };
			} catch (error) {
				answered[i] = {
					...shown,
					question: laid?.shown ?? currentQuestion(insight.question),
					error: errorOf(error),
				};
			}
		}
	};
	await Promise.all(Array.from({ length: Math.min(TILES_AT_ONCE, asked.length) }, worker));
	return { tiles: answered, ...(options.dry_run ? estimateOf(answered) : {}) };
}

/** A dry run's price, every tile's added up; none where a tile could not be priced. */
function estimateOf(tiles: ReadonlyArray<Record<string, unknown>>): { estimate?: Estimate } {
	const estimates = tiles.map(
		(tile) => (tile.answer as { meta?: { estimate?: Estimate } } | undefined)?.meta?.estimate,
	);
	if (estimates.length === 0 || estimates.some((one) => one === undefined)) return {};
	return {
		estimate: (estimates as Estimate[]).reduce((a, b) => ({
			bytes: a.bytes + b.bytes,
			billed_bytes: a.billed_bytes + b.billed_bytes,
			cost_usd: a.cost_usd + b.cost_usd,
			files: a.files + b.files,
		})),
	};
}
