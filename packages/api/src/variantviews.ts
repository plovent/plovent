/**
 * An experiment's variants as their visitors saw them (API.md §5.18, the
 * internal plan's C3), as two questions and a saved experiment's two
 * routes:
 *
 * - `experiment_replays`: a variant's recordings, newest first, from its
 *   people's first exposure, each said converted or not by the experiment's
 *   metric, and whether it held an error or a rage click; filtered by any one.
 * - `experiment_heatmap`: a variant's heatmap, its places' points counted and
 *   per 1,000 of its exposed sessions, so variants of any weights compare;
 *   and the recording to lay it over, one of the variant's own on the page.
 *
 * Who is in a variant is its results' reading (`@plovent/query`'s
 * `variants.ts`): bots, cookieless visitors held in the control, a global
 * holdout's people and those in two variants are in none.
 */

import {
	anchorUrlPattern,
	type HeatmapScope,
	type PageHeatmapQuery,
	pageHeatmapQuery,
	patternOf,
	pythonRound,
	readPageHeatmap,
	readVariantReplays,
	type TimeWindow,
	variantCtes,
	variantReplaysQuery,
	variantSessionsQuery,
} from "@plovent/query";
import { armsOf, type ExperimentRead, experimentQuestion, resolvedMetrics } from "@plovent/flags";
import { conflict, invalid, json, notFound } from "./errors.ts";
import { readExperimentScope } from "./experiments.ts";
import { readable } from "./filters.ts";
import {
	type Answering,
	answerAll,
	outcomeMeta,
	readQuestion,
	type WholeQuestion,
} from "./question.ts";
import type {
	ExperimentExposuresQuestion,
	ExperimentHeatmapQuestion,
	ExperimentReplaysQuestion,
} from "./schema.ts";
import type { ExperimentsAsked } from "./savedexperiments.ts";

type Json = Record<string, unknown>;

/** What the scope reads of a variant question: the experiment's own fields, as `experiment_exposures` has them. */
function scopeQuestion(
	question: ExperimentReplaysQuestion | ExperimentHeatmapQuestion,
): ExperimentExposuresQuestion {
	const {
		kind: _kind,
		variant: _variant,
		limit: _limit,
		metric: _metric,
		filter: _filter,
		type: _type,
		url_exact: _exact,
		url_pattern: _pattern,
		viewport_width_min: _min,
		viewport_width_max: _max,
		...scope
	} = question as unknown as Record<string, unknown>;
	return { ...scope, kind: "experiment_exposures" } as ExperimentExposuresQuestion;
}

/** The variant asked, checked against the experiment's. */
function variantOf(question: { variant: string }, keys: readonly string[]): string {
	if (!keys.includes(question.variant)) {
		throw invalid(
			"invalid_value",
			`\`${question.variant}\` is none of the variants: ${keys.map((key) => `\`${key}\``).join(", ")}`,
			"variant",
		);
	}
	return question.variant;
}

/** A group experiment's units are groups, whose sessions are no one's. */
function personal(scope: { group?: string }): void {
	if (scope.group !== undefined) {
		throw invalid(
			"invalid_value",
			"a group experiment's units are groups, whose sessions are no one's: its variants have no recordings or heatmaps of their own",
			"aggregation_group_type_index",
		);
	}
}

/** `experiment_replays`: a variant's recordings, newest first. */
export async function askExperimentReplays(
	question: ExperimentReplaysQuestion,
	answering: Answering,
) {
	const { scope, metric, setting } = readExperimentScope(
		scopeQuestion(question),
		answering,
		question.metric,
	);
	personal(scope);
	const variant = variantOf(
		question,
		scope.arms.map((arm) => arm.key),
	);
	if ((question.filter === "converted" || question.filter === "not_converted") && !metric) {
		throw invalid(
			"invalid_value",
			"whether a session converted is the experiment's metric's: send `metric`",
			"filter",
		);
	}
	const limit = question.limit ?? 20;
	const asked = {
		scope,
		variant,
		limit,
		now: setting.clock.now,
		...(metric ? { metric } : {}),
		...(question.filter ? { filter: question.filter } : {}),
	};
	const window: TimeWindow = { from: scope.from, to: scope.to };
	const [outcome] = await answerAll(
		[{ build: (given) => variantReplaysQuery(asked, given), window }],
		question,
		setting,
		answering,
	);
	if (!outcome) throw new Error("a variant's recordings' plan answered nothing");
	const meta = outcomeMeta(outcome, setting.zone);
	if (outcome.dry) return { kind: "experiment_replays", results: null, meta };
	const read = readVariantReplays(asked, outcome.answered.result.rows);
	return {
		kind: "experiment_replays",
		results: {
			variant,
			rows: read.rows.map((row) => ({
				...row,
				start_time: setting.zone.iso(Date.parse(utc(row.start_time))),
				end_time: setting.zone.iso(Date.parse(utc(row.end_time))),
				first_exposure_time: setting.zone.iso(Date.parse(utc(row.first_exposure_time))),
			})),
			has_more: read.has_more,
		},
		meta,
	};
}

/** A time as the engines write it, read as UTC. */
const utc = (text: string) => (/[zZ]|[+-]\d\d:?\d\d$/.test(text) ? text : `${text}Z`);

/** `experiment_heatmap`: a variant's places, counted and per 1,000 of its exposed sessions. */
export async function askExperimentHeatmap(
	question: ExperimentHeatmapQuestion,
	answering: Answering,
) {
	const { scope, setting } = readExperimentScope(scopeQuestion(question), answering);
	personal(scope);
	const variant = variantOf(
		question,
		scope.arms.map((arm) => arm.key),
	);
	if (question.url_exact !== undefined && question.url_pattern !== undefined) {
		throw invalid(
			"invalid_value",
			"a heatmap reads one page or a pattern of them: `url_exact` or `url_pattern`, not both",
			"url_pattern",
		);
	}
	let url: HeatmapScope["url"];
	if (question.url_exact !== undefined) url = { exact: question.url_exact };
	if (question.url_pattern !== undefined) {
		const pattern = anchorUrlPattern(question.url_pattern);
		readable(() => patternOf(pattern, "url_pattern"));
		url = { pattern };
	}
	const type = question.type ?? "click";
	if (type === "scrolldepth") {
		throw invalid("invalid_value", "a variant's heatmap is of points, not scroll depth", "type");
	}
	const scaled = (pixels: number) => pythonRound(pixels / 16);
	const viewport = {
		...(question.viewport_width_min === undefined
			? {}
			: { min: scaled(question.viewport_width_min) }),
		...(question.viewport_width_max === undefined
			? {}
			: { max: scaled(question.viewport_width_max) }),
	};
	const variantScope = { scope, variant };
	const heatmap = (given: Parameters<typeof variantCtes>[1]): PageHeatmapQuery => ({
		from: scope.from,
		through: scope.to,
		type,
		...(url ? { url } : {}),
		...(Object.keys(viewport).length ? { viewport } : {}),
		aggregation: "total_count",
		hide_zero: true,
		limit: question.limit ?? 500,
		offset: 0,
		exposure: {
			flag: scope.flag,
			variant,
			...(scope.cookieless === "visit_days" || scope.cookieless === "visits"
				? { cookieless: true }
				: {}),
		},
		within: variantCtes(variantScope, given),
	});
	const window: TimeWindow = { from: scope.from, to: scope.to };
	const [points, sessions, snapshot] = await answerAll(
		[
			{ build: (given) => pageHeatmapQuery(heatmap(given), given), window },
			{ build: (given) => variantSessionsQuery(variantScope, given), window },
			{
				build: (given) =>
					variantReplaysQuery(
						{
							...variantScope,
							limit: 1,
							now: setting.clock.now,
							...(url && "exact" in url ? { page: url.exact } : {}),
						},
						given,
					),
				window,
			},
		],
		question,
		setting,
		answering,
	);
	if (!points || !sessions || !snapshot)
		throw new Error("a variant's heatmap's plans answered fewer");
	const meta = outcomeMeta(points, setting.zone);
	if (points.dry || sessions.dry || snapshot.dry) {
		return { kind: "experiment_heatmap", results: null, meta };
	}
	const counted = sessions.answered.result.rows[0] ?? {};
	const exposed = Number(counted.weighted ?? 0);
	const read = readPageHeatmap({ limit: question.limit ?? 500 }, points.answered.result.rows);
	const shown = readVariantReplays({ limit: 1 }, snapshot.answered.result.rows).rows[0];
	return {
		kind: "experiment_heatmap",
		results: {
			variant,
			exposed_sessions: exposed,
			exposed_people: Number(counted.people ?? 0),
			rows: read.results.map((row) => ({
				...row,
				per_1000_sessions: exposed > 0 ? (row.count * 1000) / exposed : null,
			})),
			has_more: read.has_more,
			snapshot: shown
				? {
						session_id: shown.session_id,
						first_exposure_time: setting.zone.iso(Date.parse(utc(shown.first_exposure_time))),
						first_url: shown.first_url,
					}
				: null,
		},
		meta,
	};
}

// ---------------------------------------------------------------------------
// A saved experiment's.

/** The saved experiment, started, and its flag's arms; refused where it has none to show. */
async function startedOf(a: ExperimentsAsked) {
	const id = Number(a.id);
	const read: ExperimentRead | null = Number.isSafeInteger(id)
		? await a.store.experiments({ op: "get", id })
		: null;
	if (!read) throw notFound(`there is no experiment with the id ${a.id}`);
	const e = read.experiment;
	if (e.start_date === null) {
		throw invalid("invalid_value", "Experiment has not been started yet", "start_date");
	}
	const arms = armsOf(e, read.flag ?? undefined);
	if (!arms) throw conflict(`the flag ${e.feature_flag_key} no longer has this experiment's rule`);
	return { read, e, arms };
}

/** Its question for its first primary metric, as its results ask it, of its whole run so far. */
function savedQuestion(
	a: ExperimentsAsked,
	read: ExperimentRead,
	arms: NonNullable<ReturnType<typeof armsOf>>,
) {
	const e = read.experiment;
	const [first] = resolvedMetrics(e, read.saved);
	if (!first) return null;
	const end = e.end_date ?? a.now();
	return experimentQuestion(
		e,
		first,
		arms,
		{ from: e.start_date as number, to: end },
		a.zone,
	) as Json;
}

const param = (url: URL, name: string, max = 4000): string | undefined => {
	const value = url.searchParams.get(name);
	if (value === null || value === "") return undefined;
	if (value.length > max) throw invalid("invalid_value", `\`${name}\` is too long`, name);
	return value;
};

const whole = (url: URL, name: string, min: number, max: number): number | undefined => {
	const value = param(url, name, 20);
	if (value === undefined) return undefined;
	const n = Number(value);
	if (!Number.isSafeInteger(n) || n < min || n > max) {
		throw invalid("invalid_value", `\`${name}\` is a whole number from ${min} to ${max}`, name);
	}
	return n;
};

/** The run settings a saved experiment's question takes from the URL, as its results do. */
function runOf(url: URL): Json {
	return {
		...(url.searchParams.get("refresh") === "true" ? { refresh: true } : {}),
		...(url.searchParams.get("dry_run") === "true" ? { dry_run: true } : {}),
	};
}

/**
 * `GET /v0/experiments/{id}/replays?variant=`: a variant's recordings, its
 * first primary metric saying who converted; `filter` and `limit` as
 * `experiment_replays` takes them.
 */
export async function experimentReplays(a: ExperimentsAsked): Promise<Response> {
	const { read, arms } = await startedOf(a);
	const variant = param(a.url, "variant", 400);
	if (variant === undefined)
		throw invalid("missing_field", "`variant` is the variant's key", "variant");
	const question = savedQuestion(a, read, arms);
	const filter = param(a.url, "filter", 20);
	const limit = whole(a.url, "limit", 1, 100);
	const scope = question ? strip(question) : null;
	if (!scope) throw invalid("invalid_value", "the experiment has no primary metric", "metric");
	const answer = await a.ask(
		readQuestion({
			...scope,
			kind: "experiment_replays",
			metric: question?.metric,
			variant,
			...(filter ? { filter } : {}),
			...(limit ? { limit } : {}),
			...runOf(a.url),
		}) as WholeQuestion,
	);
	return json({ experiment: { id: read.experiment.id }, answer });
}

/**
 * `GET /v0/experiments/{id}/heatmap?variant=`: a variant's heatmap of its
 * run so far; `url_exact` or `url_pattern`, `type`, `viewport_width_min`,
 * `viewport_width_max` and `limit` as `experiment_heatmap` takes them.
 */
export async function experimentHeatmap(a: ExperimentsAsked): Promise<Response> {
	const { read, arms } = await startedOf(a);
	const variant = param(a.url, "variant", 400);
	if (variant === undefined)
		throw invalid("missing_field", "`variant` is the variant's key", "variant");
	const question = savedQuestion(a, read, arms);
	if (!question) throw invalid("invalid_value", "the experiment has no primary metric", "metric");
	const asked: Json = {
		...strip(question),
		kind: "experiment_heatmap",
		variant,
		...runOf(a.url),
	};
	for (const name of ["url_exact", "url_pattern", "type"]) {
		const value = param(a.url, name, name === "type" ? 100 : 4000);
		if (value !== undefined) asked[name] = value;
	}
	for (const name of ["viewport_width_min", "viewport_width_max"]) {
		const value = whole(a.url, name, 0, 1_000_000);
		if (value !== undefined) asked[name] = value;
	}
	const limit = whole(a.url, "limit", 1, 100_000);
	if (limit !== undefined) asked.limit = limit;
	const answer = await a.ask(readQuestion(asked) as WholeQuestion);
	return json({ experiment: { id: read.experiment.id }, answer });
}

/** A results question less what only results read: its scope. */
function strip(question: Json): Json {
	const {
		metric: _metric,
		breakdowns: _breakdowns,
		stats: _stats,
		baseline: _baseline,
		only_matured: _matured,
		kind: _kind,
		...scope
	} = question;
	return scope;
}
