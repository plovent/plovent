/**
 * The project's global holdout (API.md §5.55, internal-plan C2): made,
 * changed and rotated through `POST /v0/global_holdout`, read through
 * `GET /v0/global_holdout`, its cumulative lift through `GET
 * /v0/global_holdout/lift`, and a size suggested from the project's traffic
 * through `GET /v0/global_holdout/suggest`.
 *
 * - **Who changes it:** full access alone, a person or a full-access token.
 *   It decides what a share of every visitor is shown for a quarter, across
 *   every experiment, which no one flag's limits cover; and rotating or
 *   turning it off would let an agent wipe a lift it did not like. A
 *   limited credential reads it and its lift, and is refused a change as it
 *   is the guardrails' (`agent_no_limits`).
 * - **Its lift** is an `experiment` question per metric and view, the two
 *   cohorts its arms (`global_holdout` in the question): every event of a
 *   person not cookieless, each in the cohort their first distinct id is
 *   drawn into, their metric from their first event in the view, CUPED's
 *   covariate where the metric takes one, read by the always-valid
 *   sequential test, the held cohort the baseline. The metrics are the
 *   shared metrics the project names: its primary conversion and its
 *   revenue. Two views: the last 28 days, and since the round started.
 * - **Its ledger:** what was launched, shipped, cut, ended and graduated in
 *   the round, from the activity record, so a lift is read beside what made
 *   it.
 */

import {
	type ActivityEntry,
	changedHoldout,
	currentRound,
	DEFAULT_HOLDOUT_SIZE,
	DEFAULT_ROTATE_DAYS,
	GLOBAL_HOLDOUT_SETTING,
	type GlobalHoldoutSettings,
	globalHoldoutFor,
	globalHoldoutSettingsOf,
	type HoldoutRound,
	MAX_HOLDOUT_SIZE,
	MAX_ROTATE_DAYS,
	MIN_HOLDOUT_SIZE,
	MIN_ROTATE_DAYS,
	roundsOf,
	ruleOf,
	shippedAt,
	type StoredSavedMetric,
} from "@plovent/flags";
import {
	DEFAULT_CUPED_LOOKBACK_DAYS,
	DEFAULT_SEQUENTIAL_TUNING_PARAMETER,
	type ExperimentResults,
	HOLDOUT_ARM,
	holdoutPower,
	MEASUREMENT_ARM,
	spreadOf,
	suggestHoldoutSize,
} from "@plovent/query";
import * as v from "valibot";
import { ApiError, invalid, json } from "./errors.ts";
import { GlobalHoldoutRequest } from "./globalholdoutschema.ts";
import { problemOf } from "./issues.ts";
import { one, readParams } from "./params.ts";
import { readQuestion, type WholeQuestion } from "./question.ts";
import type { ExperimentsAsked } from "./savedexperiments.ts";
import { iso } from "./time.ts";

const DAY_MS = 86_400_000;

type Json = Record<string, unknown>;

/** The views of a lift: the last 28 days, and since the round started. */
export const LIFT_VIEW_DAYS = 28;

/** The level its intervals are read at, two-sided, always valid. */
const ALPHA = 0.05;

/** What everything here reads of the project: its holdout, its experiments and its shared metrics. */
async function readHoldout(a: ExperimentsAsked) {
	const [settings, listed, saved] = await Promise.all([
		a.store.projectSettings(),
		a.store.experiments({ op: "list" }),
		a.store.experiments({ op: "saved_metrics" }),
	]);
	return {
		holdout: globalHoldoutSettingsOf(settings[GLOBAL_HOLDOUT_SETTING]),
		experiments: listed.experiments,
		flags: listed.flags,
		saved: saved.saved,
	};
}

type Read = Awaited<ReturnType<typeof readHoldout>>;

function roundJson(round: HoldoutRound) {
	return {
		number: round.number,
		size: round.size,
		started_at: iso(round.started_at),
		ends_at: iso(round.ends_at),
		ended_at: round.ended_at === null ? null : iso(round.ended_at),
		ended_by: round.ended_by,
	};
}

/** A named metric, as said: its id and name, or null for none. */
function metricJson(id: number | null, saved: readonly StoredSavedMetric[]) {
	if (id === null) return null;
	const metric = saved.find((one) => one.id === id);
	return { id, name: metric?.name ?? null, missing: metric === undefined };
}

/** The holdout as the API answers it: none, or its settings, rounds and whom its round holds. */
function holdoutJson(read: Read, now: number, limited: boolean) {
	const { holdout } = read;
	if (!holdout) return { global_holdout: null, can_change: !limited };
	const round = currentRound(holdout, now);
	const evaluated = globalHoldoutFor(holdout, read.experiments, read.flags, now);
	const byFlag = new Map(read.flags.map((flag) => [flag.id, flag]));
	const held = read.experiments.flatMap((experiment) => {
		if (experiment.deleted || experiment.external) return [];
		const flag =
			experiment.feature_flag_id === null ? undefined : byFlag.get(experiment.feature_flag_id);
		const rule = ruleOf(experiment, flag);
		if (!rule || evaluated?.controls?.[String(rule.experiment_id)] === undefined) return [];
		const shipped = shippedAt(experiment, flag);
		return [
			{
				id: experiment.id,
				name: experiment.name,
				flag: experiment.feature_flag_key,
				status:
					shipped !== null
						? "shipped"
						: experiment.start_date !== null && experiment.end_date === null
							? "running"
							: experiment.start_date === null
								? "draft"
								: "ended",
				shipped_at: shipped === null ? null : iso(shipped),
				control: evaluated.controls[String(rule.experiment_id)],
			},
		];
	});
	return {
		global_holdout: {
			enabled: holdout.enabled,
			size: holdout.size,
			measurement_size: holdout.size,
			rotate_days: holdout.rotate_days,
			round: round ? roundJson(round) : null,
			rounds: roundsOf(holdout, now).map(roundJson),
			metrics: {
				conversion: metricJson(holdout.metrics.conversion, read.saved),
				revenue: metricJson(holdout.metrics.revenue, read.saved),
			},
			// Each experiment whose split its held people are kept out of now, by its control.
			holds: held,
			released: evaluated?.released ?? [],
			left_out:
				"Cookieless visitors and bots are in neither cohort. Releases and rollouts that are no experiment, and changes deployed without a flag, reach both cohorts: they are not in the lift.",
			created_at: iso(holdout.created_at),
			created_by: holdout.created_by,
			updated_at: iso(holdout.updated_at),
		},
		can_change: !limited,
	};
}

/** `GET /v0/global_holdout`: the project's global holdout, null where it has none. */
export async function globalHoldout(a: ExperimentsAsked): Promise<Response> {
	return json(holdoutJson(await readHoldout(a), a.now(), a.limited === true));
}

/** A new seed for a round's salt: random, as a rule's seed is. */
const newSeed = () => crypto.randomUUID();

/**
 * `POST /v0/global_holdout`: make it, change its size, how long rounds
 * last, its metrics, turn it off or on, or `rotate` it now. Full access's
 * alone. A change of who is held ends the round running and starts the
 * next, kept so its report stays readable; one of its metrics or round
 * length moves no one.
 */
export async function setGlobalHoldout(a: ExperimentsAsked): Promise<Response> {
	if (a.limited) {
		throw new ApiError(403, {
			type: "permission_denied",
			code: "agent_no_limits",
			detail:
				"The global holdout is set with full access: it decides what a share of every visitor is shown for a round, across every experiment. Ask a person.",
			attr: "global_holdout",
			extra: { limited: true },
		});
	}
	const body = await a.request.json().catch(() => {
		throw invalid("invalid_body", "the body is JSON");
	});
	const parsed = v.safeParse(GlobalHoldoutRequest, body ?? {});
	if (!parsed.success) throw problemOf(parsed.issues, "the global holdout");
	const asked = parsed.output;
	const read = await readHoldout(a);
	const now = a.now();
	for (const role of ["conversion", "revenue"] as const) {
		const id = asked.metrics?.[role];
		if (typeof id === "number" && !read.saved.some((metric) => metric.id === id)) {
			throw invalid(
				"invalid_value",
				`there is no shared metric with the id ${id}: make one (POST /v0/experiment_saved_metrics) first`,
				`metrics.${role}`,
			);
		}
	}
	if (asked.rotate && !currentRound(read.holdout, now)) {
		throw invalid(
			"invalid_value",
			"no round runs to rotate: turn it on, which starts one",
			"rotate",
		);
	}
	const next: GlobalHoldoutSettings = changedHoldout(
		read.holdout,
		{
			...(asked.enabled === undefined ? {} : { enabled: asked.enabled }),
			...(asked.size === undefined ? {} : { size: asked.size }),
			...(asked.rotate_days === undefined ? {} : { rotate_days: asked.rotate_days }),
			...(asked.metrics ? { metrics: asked.metrics } : {}),
			...(asked.rotate ? { rotate: true } : {}),
		},
		now,
		newSeed(),
		a.by,
	);
	const written = await a.store.changeProjectSettings({ [GLOBAL_HOLDOUT_SETTING]: next }, now);
	if ("refused" in written) {
		throw invalid("invalid_value", "the project's settings would be too large", "global_holdout");
	}
	// Who is held changes what `/flags` answers: its copies go.
	await a.forget();
	return json(holdoutJson({ ...read, holdout: next }, now, false));
}

/** A shared metric as an `experiment` question's metric: its kept doc less what names it. */
function questionMetric(metric: StoredSavedMetric): Json {
	const {
		uuid: _uuid,
		name: _name,
		goal: _goal,
		breakdowns: _breakdowns,
		...asked
	} = metric.metric;
	return asked;
}

/** The round a lift reads: the one asked by number, else the one running, else the last. */
function roundAsked(holdout: GlobalHoldoutSettings, params: URLSearchParams, now: number) {
	const rounds = roundsOf(holdout, now);
	const asked = one(params, "round", 12);
	if (asked !== undefined) {
		const number = Number(asked);
		const round = rounds.find((r) => r.number === number);
		if (!round) {
			throw invalid(
				"invalid_value",
				`there is no round ${asked}: its rounds are ${rounds.map((r) => r.number).join(", ") || "none"}`,
				"round",
			);
		}
		return round;
	}
	const last = rounds.at(-1);
	if (!last) throw invalid("invalid_value", "the global holdout has had no round yet", "round");
	return last;
}

/**
 * One metric's cumulative lift over a view: the `experiment` question of
 * the two cohorts, CUPED where the metric takes it, else without.
 */
async function liftOne(
	a: ExperimentsAsked,
	round: HoldoutRound,
	metric: StoredSavedMetric,
	window: { from: number; to: number },
	run: Json,
): Promise<Json> {
	const question = (cuped: boolean): Json => ({
		kind: "experiment",
		flag: "$global_holdout",
		variants: [HOLDOUT_ARM, MEASUREMENT_ARM],
		baseline: HOLDOUT_ARM,
		global_holdout: { salt: round.salt, size: round.size },
		exposure: { event: null },
		window: { from: iso(window.from), to: iso(window.to) },
		timezone: a.zone,
		multiple_variants: "first_seen",
		metric: questionMetric(metric),
		stats: {
			method: "frequentist",
			sequential: true,
			alpha: ALPHA,
			...(cuped ? { cuped: { enabled: true, lookback_days: DEFAULT_CUPED_LOOKBACK_DAYS } } : {}),
		},
		...run,
	});
	let cuped = true;
	let answer: unknown;
	try {
		answer = await a.ask(readQuestion(question(true)) as WholeQuestion);
	} catch (error) {
		// A metric CUPED cannot adjust (a threshold, a ratio, a session property) is read without.
		if (!(error instanceof ApiError) || error.body.attr !== "stats.cuped") throw error;
		cuped = false;
		answer = await a.ask(readQuestion(question(false)) as WholeQuestion);
	}
	const results = (answer as { results?: ExperimentResults | null }).results ?? null;
	const meta = (answer as { meta?: Json }).meta ?? null;
	const measured = results?.variant_results.find((one) => one.key === MEASUREMENT_ARM);
	const interval =
		measured?.method === "frequentist" ? (measured.confidence_interval ?? null) : null;
	const people = {
		holdout: results?.baseline.number_of_samples ?? 0,
		measurement: measured?.number_of_samples ?? 0,
	};
	const holdoutMean =
		results && results.baseline.number_of_samples > 0
			? results.baseline.sum / results.baseline.number_of_samples
			: null;
	const elapsed = Math.max(1, (window.to - round.started_at) / DAY_MS);
	const roundDays = (round.ends_at - round.started_at) / DAY_MS;
	return {
		from: iso(window.from),
		to: iso(window.to),
		cuped,
		holdout: {
			people: people.holdout,
			mean: holdoutMean,
		},
		measurement: {
			people: people.measurement,
			mean:
				measured && measured.number_of_samples > 0
					? measured.sum / measured.number_of_samples
					: null,
		},
		lift:
			measured?.method === "frequentist"
				? {
						delta: measured.delta,
						interval,
						p_value: measured.p_value,
						significant: measured.significant,
					}
				: null,
		power: holdoutPower({
			interval,
			people,
			holdout_mean: holdoutMean,
			alpha: ALPHA,
			tuning: DEFAULT_SEQUENTIAL_TUNING_PARAMETER,
			elapsed_days: elapsed,
			round_days: roundDays,
		}),
		...(results === null ? { results: null } : {}),
		meta,
	};
}

/** What the round launched, shipped, cut, ended and graduated, from the activity record, earliest first. */
async function ledgerOf(a: ExperimentsAsked, round: HoldoutRound): Promise<Json[]> {
	const kept: Record<string, readonly string[]> = {
		Experiment: ["launched", "shipped", "ended", "variant_cut", "variant_restored", "resumed"],
		FeatureFlag: ["graduated", "archived"],
	};
	const entries: ActivityEntry[] = [];
	for (const scope of ["Experiment", "FeatureFlag"] as const) {
		const { entries: listed } = await a.store.activity({
			op: "list",
			query: {
				scope,
				since: round.started_at,
				...(round.ended_at === null ? {} : { until: round.ended_at }),
				limit: 200,
			},
		});
		entries.push(...listed.filter((entry) => kept[scope]?.includes(entry.activity)));
	}
	return entries
		.sort((x, y) => x.at - y.at || x.id - y.id)
		.map((entry) => ({
			at: iso(entry.at),
			activity: entry.activity,
			scope: entry.scope,
			id: entry.item_id,
			name: entry.item_key,
			experiment_id: entry.experiment_id,
			by: entry.principal.label,
			activity_id: entry.id,
		}));
}

/**
 * `GET /v0/global_holdout/lift?round=&view=`: each named metric's
 * cumulative lift, the measured cohort against the held one, over the last
 * 28 days and since the round started (`view` one of them), with what it
 * can tell at this traffic, and the round's ledger.
 */
export async function globalHoldoutLift(a: ExperimentsAsked): Promise<Response> {
	const params = readParams(a.url, ["round", "view", "refresh", "dry_run", "max_bytes"]);
	const read = await readHoldout(a);
	if (!read.holdout) {
		throw invalid(
			"invalid_value",
			"the project has no global holdout: make one (POST /v0/global_holdout)",
			"global_holdout",
		);
	}
	const now = a.now();
	const round = roundAsked(read.holdout, params, now);
	const view = one(params, "view", 20) ?? "both";
	if (!["both", "28d", "since_start"].includes(view)) {
		throw invalid("invalid_value", "`view` is `28d`, `since_start` or `both`", "view");
	}
	const run: Json = {
		...(params.get("refresh") === "true" ? { refresh: true } : {}),
		...(params.get("dry_run") === "true" ? { dry_run: true } : {}),
		...((): Json => {
			const max = Number(params.get("max_bytes") ?? Number.NaN);
			return Number.isInteger(max) && max > 0 ? { max_bytes: max } : {};
		})(),
	};
	const to = Math.min(now, round.ended_at ?? now);
	const windows: Array<[string, { from: number; to: number }]> = [];
	if (view !== "since_start") {
		windows.push(["28d", { from: Math.max(round.started_at, to - LIFT_VIEW_DAYS * DAY_MS), to }]);
	}
	if (view !== "28d") windows.push(["since_start", { from: round.started_at, to }]);
	const metrics: Json = {};
	for (const role of ["conversion", "revenue"] as const) {
		const id = read.holdout.metrics[role];
		const metric = id === null ? undefined : read.saved.find((one) => one.id === id);
		if (!metric) {
			metrics[role] = {
				metric: metricJson(id, read.saved),
				status: "not_measurable",
				reason:
					id === null
						? `No ${role} metric is named: name a shared metric as \`metrics.${role}\` (POST /v0/global_holdout).`
						: `The shared metric ${id} is gone: name another.`,
			};
			continue;
		}
		const views: Json = {};
		for (const [name, window] of windows) {
			try {
				views[name] = await liftOne(a, round, metric, window, run);
			} catch (error) {
				views[name] = { error: error instanceof ApiError ? error.body : { code: "internal" } };
			}
		}
		metrics[role] = {
			metric: { id: metric.id, name: metric.name },
			goal: metric.metric.goal ?? "increase",
			views,
		};
	}
	return json({
		round: roundJson(round),
		size: round.size,
		measurement_size: round.size,
		metrics,
		ledger: await ledgerOf(a, round),
		left_out:
			"Cookieless visitors and bots are in neither cohort. Releases and rollouts that are no experiment, and changes deployed without a flag, reach both cohorts: they are not in the lift, which is what the round's experiments and ships did, together.",
	});
}

/**
 * `GET /v0/global_holdout/suggest?target=&metric=`: the least size, from
 * 1% to 20%, whose round would tell `target` (relative, 0.05 unless said)
 * from none, from the last 28 days' people and the metric's spread (the
 * conversion metric named, or `metric`, a shared metric's id), everyone
 * split in two halves to read it; and what the default 5% would tell.
 */
export async function suggestGlobalHoldout(a: ExperimentsAsked): Promise<Response> {
	const params = readParams(a.url, ["target", "metric", "rotate_days", "dry_run", "refresh"]);
	const read = await readHoldout(a);
	const asked = one(params, "metric", 20);
	const id = asked === undefined ? (read.holdout?.metrics.conversion ?? null) : Number(asked);
	const metric = id === null ? undefined : read.saved.find((one) => one.id === id);
	if (!metric) {
		throw invalid(
			"missing_field",
			id === null
				? "name a shared metric as `metric`, or as the holdout's `metrics.conversion`"
				: `there is no shared metric with the id ${String(id)}`,
			"metric",
		);
	}
	const target = Number(one(params, "target", 20) ?? 0.05);
	if (!(target > 0 && target < 1)) {
		throw invalid(
			"invalid_value",
			"`target` is a relative lift between 0 and 1: 0.05 is ±5%",
			"target",
		);
	}
	const days = Number(
		one(params, "rotate_days", 6) ?? read.holdout?.rotate_days ?? DEFAULT_ROTATE_DAYS,
	);
	if (!(Number.isInteger(days) && days >= MIN_ROTATE_DAYS && days <= MAX_ROTATE_DAYS)) {
		throw invalid(
			"invalid_value",
			`\`rotate_days\` is a whole number of days from ${MIN_ROTATE_DAYS} to ${MAX_ROTATE_DAYS}`,
			"rotate_days",
		);
	}
	const now = a.now();
	// Everyone, split in two halves by a salt of its own: the traffic and the spread a holdout would see.
	const halves: HoldoutRound = {
		number: 0,
		salt: "suggest",
		size: 50,
		started_at: now - LIFT_VIEW_DAYS * DAY_MS,
		ends_at: now,
		ended_at: now,
		ended_by: null,
	};
	const read28 = await liftOne(
		a,
		halves,
		metric,
		{ from: halves.started_at, to: now },
		{
			...(params.get("dry_run") === "true" ? { dry_run: true } : {}),
			...(params.get("refresh") === "true" ? { refresh: true } : {}),
		},
	);
	const lift = read28.lift as { interval: [number, number] | null } | null;
	const people =
		Number((read28.holdout as Json).people ?? 0) + Number((read28.measurement as Json).people ?? 0);
	const interval = lift?.interval ?? null;
	// The relative lift's spread per person between the halves, from its interval: 2 × its coefficient of variation.
	const sd =
		interval && people > 1
			? spreadOf(interval, people, DEFAULT_SEQUENTIAL_TUNING_PARAMETER, ALPHA)
			: null;
	const suggestion =
		sd === null
			? null
			: suggestHoldoutSize({
					people,
					days: LIFT_VIEW_DAYS,
					cv: sd / 2,
					target,
					round_days: days,
					alpha: ALPHA,
					tuning: DEFAULT_SEQUENTIAL_TUNING_PARAMETER,
					default_size: DEFAULT_HOLDOUT_SIZE,
				});
	return json({
		metric: { id: metric.id, name: metric.name },
		target,
		rotate_days: days,
		people_28d: people,
		suggestion: suggestion ?? {
			size: null,
			target,
			detectable: null,
			detectable_at_default: null,
			statement:
				"Not measurable: the last 28 days had too few people, or no outcome, to read a spread from.",
		},
		limits: { min: MIN_HOLDOUT_SIZE, max: MAX_HOLDOUT_SIZE, default: DEFAULT_HOLDOUT_SIZE },
		meta: read28.meta ?? null,
	});
}
