/**
 * Evaluation backfills (API.md §5.43): an evaluation rerun over a window of
 * the last 30 days, as PostHog's `EvaluationBackfillViewSet` answers it
 * (products/ai_observability/backend/api/evaluation_backfills.py at
 * 019dfc5109): listed, estimated, started, read and cancelled under the
 * evaluation they rerun. A backfill is a document of the project's flags
 * object (`@plovent/evaluations`' `StoredEvaluationBackfill`); the
 * `EVALUATION_BACKFILLS` Workflow walks it (`backfill.ts`), started and
 * cancelled through the deployment's `backfills`.
 *
 * A window is held to what can be judged and read back: within the last 30
 * days, ending 30 seconds ago, and for a trace or session ending before the
 * live path has finished grading its units (its settle horizon). The
 * evaluation must be enabled, the backfill's condition sets — its own, or
 * the evaluation's — must be at least one, each read as a question's filters
 * (`readFilters`), and an evaluation runs one backfill at a time. The
 * estimate and the start count the window's units by one priced read
 * (`backfillReads`), the same predicate the walk pages through.
 *
 * Where plovent differs, by design:
 * - **No liveness probe.** PostHog asks Temporal whether a running row's
 *   workflow still runs before it refuses a second backfill, and releases the
 *   row when it does not. Here a walk that keeps failing, or outruns its
 *   instance's steps, stops its backfill itself, and a cancel always ends
 *   one; so a running backfill is refused a second, and nothing is probed.
 * - **A start that fails is undone**: the backfill is deleted and the
 *   request answers 502. An instance that started regardless finds no
 *   backfill on its first tick, and ends.
 * - **No drop threshold**: plovent keeps an event whatever its age, so a
 *   verdict stamped at its unit's time is never dropped, and the window is
 *   not held to one.
 * - **Conditions are a question's filters**: one a question cannot read
 *   (PostHog's `hogql` among them, which here is SQL's `sql`) is refused as
 *   PostHog refuses one its strict reading cannot apply.
 * - Errors take this API's layout; the list is `{backfills, has_more}`;
 *   `created_by` is the token's id.
 * - Not built: access control, throttles, and PostHog's analytics events.
 */

import {
	type BackfillCondition,
	type BackfillRead,
	type BackfillReads,
	cancelBackfill,
	type GenerationEvent,
	INGESTION_LAG_MARGIN_SECONDS,
	putBackfill,
	readBackfill,
	settleHorizonMs,
	type StoredEvaluation,
	type StoredEvaluationBackfill,
} from "@plovent/evaluations";
import type { EvaluationDoc, FlagStore } from "@plovent/flags";
import {
	type BackfillConditionSet,
	type BackfillQuery,
	type BuildOptions,
	backfillCandidatePage,
	backfillCandidatesQuery,
	backfillCountQuery,
	backfillGenerationsQuery,
	backfillScanStart,
	backfillScopeOf,
	type FilterNode,
	lateBuilt,
	type QueryPlan,
	readTime,
	Zone,
} from "@plovent/query";
import * as v from "valibot";
import { actionIdsIn, loadActions } from "./actions.ts";
import { eachRow } from "./aitraces.ts";
import { cohortIdsIn, loadCohorts } from "./cohorts.ts";
import { booleanField, charField, DRF, objectBody, onlyFields, pythonType } from "./drf.ts";
import { ApiError, invalid, json, notConfigured, notFound } from "./errors.ts";
import type { EvaluationRoute } from "./evaluationroutes.ts";
import { readFilters } from "./filters.ts";
import { groupTypesOf, namesGroupTypes } from "./groups.ts";
import { readParams } from "./params.ts";
import { type Answering, buildOf, priced } from "./question.ts";
import { pageParams } from "./savedinsights.ts";
import { Filters } from "./schema.ts";
import { type Clock, iso } from "./time.ts";

const DAY_MS = 86_400_000;

/** How far back a backfill reaches (`AI_EVENTS_RETENTION_DAYS`). */
export const BACKFILL_RETENTION_DAYS = 30;

/**
 * How far short of now a window ends (`BACKFILL_AI_EVENTS_LAG`): a
 * generation is read back for its run, and one this new may not be readable
 * yet.
 */
export const BACKFILL_EVENTS_LAG_MS = 30_000;

/** What a write may send: PostHog's `EvaluationBackfillRequestSerializer`'s fields. */
const REQUEST_FIELDS = ["window_start", "window_end", "conditions", "rerun_existing"];
const CONDITION_FIELDS: ReadonlySet<string> = new Set(["id", "rollout_percentage", "properties"]);

const isObject = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

const sent = (body: Record<string, unknown>, key: string): boolean =>
	Object.hasOwn(body, key) && body[key] !== undefined;

const required = (attr: string): ApiError => invalid("required", DRF.required, attr);

// ---- The request, as PostHog's serializer reads it ----------------------------------------

const DATETIME =
	/^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T ](\d{1,2}):(\d{1,2})(?::(\d{1,2})(?:[.,](\d{1,6})\d*)?)?\s*(Z|[+-]\d{2}(?::?\d{2})?)?)?$/i;

/**
 * DRF's `DateTimeField` as Django's `parse_datetime` reads one, as
 * `evaluations.ts` reads one: ISO 8601, in UTC where it names no offset;
 * epoch ms.
 */
function dateTimeField(value: unknown, attr: string): number {
	const match = typeof value === "string" ? DATETIME.exec(value) : null;
	const fail = () =>
		invalid(
			"invalid",
			"Datetime has wrong format. Use one of these formats instead: YYYY-MM-DDThh:mm[:ss[.uuuuuu]][+HH:MM|-HH:MM|Z].",
			attr,
		);
	if (!match) throw fail();
	const [year, month, day, hour, minute, second] = match
		.slice(1, 7)
		.map((part) => Number(part ?? 0)) as [number, number, number, number, number, number];
	const zone = match[8];
	let offsetMinutes = 0;
	if (zone && zone.toUpperCase() !== "Z") {
		const digits = zone.replace(":", "");
		const sign = digits.startsWith("-") ? -1 : 1;
		offsetMinutes = sign * (Number(digits.slice(1, 3)) * 60 + Number(digits.slice(3, 5) || "0"));
	}
	const wall = Date.UTC(
		year,
		month - 1,
		day,
		hour,
		minute,
		second,
		Math.trunc(Number(`0.${match[7] ?? "0"}`) * 1000),
	);
	// What `Date.UTC` rolls over — the 31st of April, hour 25 — Python refuses.
	const check = new Date(wall);
	if (
		Number.isNaN(wall) ||
		check.getUTCFullYear() !== year ||
		check.getUTCMonth() !== month - 1 ||
		check.getUTCDate() !== day ||
		check.getUTCHours() !== hour ||
		check.getUTCMinutes() !== minute ||
		check.getUTCSeconds() !== second
	)
		throw fail();
	return wall - offsetMinutes * 60_000;
}

/** DRF's `FloatField` with its bounds, of JSON: a finite number. */
function floatField(value: unknown, attr: string, min: number, max: number): number {
	if (value === null) throw invalid("null", DRF.null, attr);
	if (typeof value !== "number" || !Number.isFinite(value))
		throw invalid("invalid", "A valid number is required.", attr);
	if (value < min)
		throw invalid("min_value", `Ensure this value is greater than or equal to ${min}.`, attr);
	if (value > max)
		throw invalid("max_value", `Ensure this value is less than or equal to ${max}.`, attr);
	return value;
}

/** A condition set as the request sends one (`EvaluationConditionSerializer`), as an evaluation takes it. */
interface SentCondition {
	id: string;
	rollout_percentage: number;
	properties: unknown[];
}

/** The submitted condition sets, each checked as an evaluation's are. */
function readConditions(value: unknown): SentCondition[] {
	if (value === null) throw invalid("null", DRF.null, "conditions");
	if (!Array.isArray(value))
		throw invalid(
			"not_a_list",
			`Expected a list of items but got type "${pythonType(value)}".`,
			"conditions",
		);
	return value.map((item, i) => {
		const at = `conditions[${i}]`;
		if (!isObject(item)) throw invalid("invalid", DRF.notObject(item), at);
		for (const key of Object.keys(item)) {
			if (!CONDITION_FIELDS.has(key))
				throw invalid("unknown_field", `a condition does not take \`${key}\``, `${at}.${key}`);
		}
		if (!sent(item, "id")) throw required(`${at}.id`);
		const id = charField(item.id, `${at}.id`, { max: 100 }) as string;
		const rollout = sent(item, "rollout_percentage")
			? floatField(item.rollout_percentage, `${at}.rollout_percentage`, 0, 100)
			: 100;
		let properties: unknown[] = [];
		if (sent(item, "properties")) {
			const given = item.properties;
			if (given === null) throw invalid("null", DRF.null, `${at}.properties`);
			if (!Array.isArray(given))
				throw invalid(
					"not_a_list",
					`Expected a list of items but got type "${pythonType(given)}".`,
					`${at}.properties`,
				);
			given.forEach((property, j) => {
				if (!isObject(property))
					throw invalid(
						"not_a_dict",
						`Expected a dictionary of items but got type "${pythonType(property)}".`,
						`${at}.properties[${j}]`,
					);
			});
			properties = given;
		}
		return { id, rollout_percentage: rollout, properties };
	});
}

/** A backfill's request (`EvaluationBackfillRequestSerializer`): its window, conditions and rerun flag. */
interface BackfillRequest {
	window_start: number;
	window_end: number;
	/** Undefined: the evaluation's own. */
	conditions: SentCondition[] | undefined;
	rerun_existing: boolean;
}

function readRequest(raw: unknown): BackfillRequest {
	const body = objectBody(raw);
	onlyFields(body, REQUEST_FIELDS, "a backfill");
	if (!sent(body, "window_start")) throw required("window_start");
	const windowStart = dateTimeField(body.window_start, "window_start");
	if (!sent(body, "window_end")) throw required("window_end");
	const windowEnd = dateTimeField(body.window_end, "window_end");
	const conditions = sent(body, "conditions") ? readConditions(body.conditions) : undefined;
	const rerun = sent(body, "rerun_existing")
		? (booleanField(body.rerun_existing, "rerun_existing") as boolean)
		: false;
	// No span check: the clamp narrows a range wider than the window rather than refusing it.
	if (windowStart >= windowEnd)
		throw invalid("invalid", "The start of the range must be before the end.");
	return {
		window_start: windowStart,
		window_end: windowEnd,
		conditions,
		rerun_existing: rerun,
	};
}

// ---- What the store keeps -----------------------------------------------------------------

const asBackfill = (doc: EvaluationDoc): StoredEvaluationBackfill =>
	doc as unknown as StoredEvaluationBackfill;

/** The evaluation the path names, deleted ones never: PostHog's `_evaluation_for_url`. */
async function evaluationFor(store: FlagStore, id: string): Promise<StoredEvaluation> {
	const doc = await store.evaluationDoc("evaluation", id);
	const evaluation = doc ? (doc as unknown as StoredEvaluation) : null;
	if (!evaluation || evaluation.deleted)
		throw notFound(
			`No evaluation '${id}' in this project. List the project's evaluations to look one up by name.`,
		);
	return evaluation;
}

/** One of the evaluation's backfills. */
async function backfillFor(
	store: FlagStore,
	evaluation: StoredEvaluation,
	id: string,
): Promise<StoredEvaluationBackfill> {
	const backfill = await readBackfill(store, id);
	if (!backfill || backfill.evaluation_id !== evaluation.id)
		throw notFound(`No backfill '${id}' of this evaluation. List its backfills to find one.`);
	return backfill;
}

/** The workflow starts and cancels backfills; without it, none can be. */
function backfillsOf(
	route: EvaluationRoute,
): NonNullable<NonNullable<EvaluationRoute["deps"]>["backfills"]> {
	const backfills = route.deps?.backfills;
	if (!backfills)
		throw notConfigured(
			"backfills need the EVALUATION_BACKFILLS Workflow, which this deployment has not bound",
		);
	return backfills;
}

/**
 * A backfill as PostHog's `EvaluationBackfillSerializer` answers it, its
 * fields in its order; times as this API writes them, `created_by` the token's
 * id.
 */
export function backfillJson(backfill: StoredEvaluationBackfill): Record<string, unknown> {
	return {
		id: backfill.id,
		status: backfill.status,
		target: backfill.target,
		window_start: iso(backfill.window_start),
		window_end: iso(backfill.window_end),
		conditions: backfill.conditions.map((condition) => ({
			properties: condition.properties,
			rollout_percentage: condition.rollout_percentage,
		})),
		rerun_existing: backfill.rerun_existing,
		total_count: backfill.total_count,
		dispatched_count: backfill.dispatched_count,
		skipped_count: backfill.skipped_count,
		failed_count: backfill.failed_count,
		remaining_count: backfill.remaining_count,
		created_by: backfill.created_by,
		created_at: iso(backfill.created_at),
		finished_at: backfill.finished_at === null ? null : iso(backfill.finished_at),
	};
}

// ---- The window and the conditions ---------------------------------------------------------

/**
 * Python's `round(x, 1)`: to the nearest tenth, a tie to the even one. A
 * tenth's tie is a quarter (`x.25`, `x.75`), the only one a float holds
 * exactly, which `toFixed` would take up.
 */
function pythonRoundTenths(value: number): number {
	const quarters = value * 4;
	if (Number.isInteger(quarters) && quarters % 2 !== 0) {
		const tenths = Math.floor(value * 10);
		return (tenths % 2 === 0 ? tenths : tenths + 1) / 10;
	}
	return Number(value.toFixed(1));
}

/**
 * A duration as PostHog's backfill messages say it (`_duration_label`): in
 * minutes, hours or days, to a tenth, "about" where it is no whole number of
 * them.
 */
export function durationLabel(ms: number): string {
	const minutes = ms / 60_000;
	let value: number;
	let unit: string;
	if (minutes < 60) {
		value = minutes;
		unit = "minute";
	} else if (minutes < 24 * 60) {
		value = minutes / 60;
		unit = "hour";
	} else {
		value = minutes / (24 * 60);
		unit = "day";
	}
	const shown = String(pythonRoundTenths(value));
	const label = shown === "1" ? `${shown} ${unit}` : `${shown} ${unit}s`;
	return Number.isInteger(value) ? label : `about ${label}`;
}

/**
 * The window held to what can be judged and read back
 * (`_clamped_window`): ending no later than 30 seconds ago, and for a trace
 * or session no later than its units the live path is still grading; and
 * starting no earlier than 30 days ago. A range left with nothing in it is
 * refused, saying why.
 */
export function clampedWindow(
	evaluation: Pick<StoredEvaluation, "target" | "target_config">,
	request: Pick<BackfillRequest, "window_start" | "window_end">,
	now: number,
): { start: number; end: number } {
	let end = Math.min(request.window_end, now - BACKFILL_EVENTS_LAG_MS);
	const hold = settleHorizonMs(evaluation.target, evaluation.target_config);
	if (hold) {
		// A unit any younger is still filling up: graded now, its verdict would be partial, and the
		// shared instance id would keep the live path from ever grading it whole.
		end = Math.min(end, now - hold);
		if (request.window_start >= end)
			throw invalid(
				"invalid",
				`This evaluation grades a ${evaluation.target} over ${durationLabel(hold - INGESTION_LAG_MARGIN_SECONDS * 1000)}, so a backfill has to end before that. Try a range that ends earlier.`,
			);
	}
	const start = Math.max(request.window_start, now - BACKFILL_RETENTION_DAYS * DAY_MS);
	if (start >= end)
		throw invalid(
			"invalid",
			`The range must end in the past and start within the last ${BACKFILL_RETENTION_DAYS} days.`,
		);
	return { start, end };
}

/**
 * The condition sets to freeze (`_conditions`): the request's, or the
 * evaluation's; none at all is refused, since the walk would read no sets
 * as every generation, where the live path runs nothing.
 */
function frozenConditions(
	evaluation: StoredEvaluation,
	request: BackfillRequest,
): BackfillCondition[] {
	const source = request.conditions ?? evaluation.conditions ?? [];
	if (source.length === 0)
		throw invalid("invalid", "Add at least one condition set to this backfill.");
	return source.map((condition) => ({
		properties: (condition.properties ?? []) as unknown[],
		rollout_percentage: condition.rollout_percentage ?? 100,
	}));
}

/** PostHog's refusal of a filter its strict reading cannot apply, which would otherwise match every unit. */
const unapplicable = (): ApiError =>
	invalid("invalid", "A condition could not be applied. Check the filters and try again.");

/**
 * Each frozen set's filters as a question's, with the actions, cohorts and
 * group types they name, and its share (`build_condition_filter`): a set
 * with no filters matches every generation. One a question cannot read is
 * PostHog's refusal.
 */
export async function backfillConditionSets(
	store: FlagStore,
	conditions: readonly BackfillCondition[],
	clock: Clock,
): Promise<BackfillConditionSet[]> {
	const parsed = v.safeParse(
		v.array(Filters),
		conditions.map((condition) => condition.properties),
	);
	if (!parsed.success) throw unapplicable();
	const named = parsed.output;
	const actionIds = actionIdsIn(named);
	const actions = actionIds.length > 0 ? await loadActions(actionIds, store) : undefined;
	const steps = [...(actions?.values() ?? [])];
	const cohortIds = cohortIdsIn([...named, ...steps]);
	const cohorts = cohortIds.length > 0 ? await loadCohorts(cohortIds, store) : undefined;
	const definitions = [...(cohorts?.values() ?? [])].map((cohort) => cohort.definition);
	const groupTypes =
		namesGroupTypes(named) || namesGroupTypes(steps) || namesGroupTypes(definitions)
			? groupTypesOf(await store.listGroupTypes())
			: undefined;
	return named.map((filters, i) => {
		let filter: FilterNode | undefined;
		try {
			filter = readFilters(filters, `conditions[${i}].properties`, clock, {
				cohorts,
				actions,
				groupTypes,
			});
		} catch (error) {
			if (error instanceof ApiError && error.status === 400) throw unapplicable();
			throw error;
		}
		return {
			...(filter ? { filter } : {}),
			rollout_percentage: conditions[i]?.rollout_percentage ?? 100,
		};
	});
}

// ---- The reads ----------------------------------------------------------------------------

/** A plan priced as a question's is, then read whole. */
async function readAll(
	answering: Answering,
	build: (given: BuildOptions) => QueryPlan,
): Promise<Array<Record<string, unknown>>> {
	const plan = await lateBuilt(build, buildOf(answering), answering.late_index);
	await priced(plan, {}, { max_bytes: answering.maxBytes }, answering);
	const rows: Array<Record<string, unknown>> = [];
	await eachRow(plan, answering, (row) => {
		rows.push(row);
	});
	return rows;
}

/**
 * A backfill's reads of the project's events (`backfill.ts`'s
 * `BackfillReads`), priced and metered as a question's: what the estimate
 * and the start count, and what the Workflow walks. Its conditions are read
 * as a question's filters each time, against the cohorts and actions as
 * they are then, as PostHog compiles them at each read.
 */
export function backfillReads(store: FlagStore, answering: Answering): BackfillReads {
	const clock = (): Clock => ({
		now: answering.now(),
		weekStart: answering.weekStart,
		zone: Zone.of(answering.zone),
	});
	const queryOf = async (read: BackfillRead): Promise<BackfillQuery> => ({
		evaluation_id: read.evaluation_id,
		target: read.target,
		settle_horizon_ms: read.settle_horizon_ms,
		sets: await backfillConditionSets(store, read.conditions, clock()),
		window: { start: read.window_start, end: read.window_end },
	});
	return {
		async candidates(read) {
			const query = {
				...(await queryOf(read)),
				rerun_existing: read.rerun_existing,
				cursor_timestamp: read.cursor_timestamp,
				cursor_unit_id: read.cursor_unit_id,
				limit: read.limit,
			};
			const rows = await readAll(answering, (given) => backfillCandidatesQuery(query, given));
			return backfillCandidatePage(rows, {
				limit: read.limit,
				scan_start: backfillScanStart(
					read.window_start,
					read.cursor_timestamp,
					read.settle_horizon_ms,
				),
				window_start: read.window_start,
			});
		},
		async count(read) {
			const query = await queryOf(read);
			const rows = await readAll(answering, (given) => backfillCountQuery(query, given));
			return backfillScopeOf(rows[0], read.rerun_existing);
		},
		async generations(units) {
			if (units.length === 0) return [];
			const times = units.map((unit) => unit.unit_timestamp);
			const read = {
				uuids: units.map((unit) => unit.unit_id),
				from: Math.min(...times),
				to: Math.max(...times),
			};
			const rows = await readAll(answering, (given) => backfillGenerationsQuery(read, given));
			const generations = new Map<string, GenerationEvent>();
			for (const row of rows) {
				const uuid = String(row.uuid);
				// An event stored twice is one generation.
				if (generations.has(uuid)) continue;
				const at = readTime(row.timestamp);
				let properties: Record<string, unknown> = {};
				if (typeof row.properties === "string") {
					const parsed: unknown = JSON.parse(row.properties);
					if (isObject(parsed)) properties = parsed;
				} else if (isObject(row.properties)) properties = row.properties;
				generations.set(uuid, {
					uuid,
					event: String(row.event),
					distinct_id:
						row.distinct_id === null || row.distinct_id === undefined
							? ""
							: String(row.distinct_id),
					timestamp: at === null ? "" : new Date(at).toISOString(),
					properties,
				});
			}
			return [...generations.values()];
		},
	};
}

// ---- The routes ---------------------------------------------------------------------------

/** PostHog's `_require_enabled`: the walk would stop on its first tick. */
function requireEnabled(evaluation: StoredEvaluation): void {
	if (!evaluation.enabled) throw invalid("invalid", "Enable the evaluation before backfilling it.");
}

/** The window's units counted, as the walk would find them (`_count`). */
function countUnits(
	route: EvaluationRoute,
	evaluation: StoredEvaluation,
	conditions: readonly BackfillCondition[],
	window: { start: number; end: number },
	rerunExisting: boolean,
) {
	return backfillReads(route.store, route.answering()).count({
		evaluation_id: evaluation.id,
		target: evaluation.target,
		settle_horizon_ms: settleHorizonMs(evaluation.target, evaluation.target_config),
		conditions,
		window_start: window.start,
		window_end: window.end,
		rerun_existing: rerunExisting,
	});
}

/** The evaluation's backfill that is running, if one is. */
async function runningBackfill(
	store: FlagStore,
	evaluation: StoredEvaluation,
): Promise<StoredEvaluationBackfill | null> {
	const docs = (await store.evaluationDocs("evaluation_backfill")).map(asBackfill);
	return (
		docs.find(
			(backfill) => backfill.evaluation_id === evaluation.id && backfill.status === "running",
		) ?? null
	);
}

const RUNNING = "This evaluation already has a running backfill.";

/** `GET /v0/evaluations/{id}/backfills`: the evaluation's backfills, newest first, a page at a time. */
export async function listEvaluationBackfills(route: EvaluationRoute): Promise<Response> {
	const { limit, offset } = pageParams(readParams(route.url, ["limit", "offset"]));
	const evaluation = await evaluationFor(route.store, route.id);
	const backfills = (await route.store.evaluationDocs("evaluation_backfill"))
		.map(asBackfill)
		.filter((backfill) => backfill.evaluation_id === evaluation.id)
		// PostHog's `-created_at, id`: ties by id, so a page's rows do not move between pages.
		.sort((a, b) =>
			a.created_at === b.created_at
				? a.id < b.id
					? -1
					: a.id > b.id
						? 1
						: 0
				: b.created_at - a.created_at,
		);
	return json({
		backfills: backfills.slice(offset, offset + limit).map(backfillJson),
		has_more: backfills.length > offset + limit,
	});
}

/**
 * `POST /v0/evaluations/{id}/backfills/estimate`: what a backfill over the
 * window would run, counted, nothing started (`estimate`).
 */
export async function estimateEvaluationBackfill(route: EvaluationRoute): Promise<Response> {
	const evaluation = await evaluationFor(route.store, route.id);
	requireEnabled(evaluation);
	const request = readRequest(await route.body());
	const window = clampedWindow(evaluation, request, route.now);
	const conditions = frozenConditions(evaluation, request);
	const scope = await countUnits(route, evaluation, conditions, window, request.rerun_existing);
	return json({
		total_units: scope.to_evaluate,
		already_evaluated_units: scope.already_judged,
		unit: evaluation.target,
		window_start: iso(window.start),
		window_end: iso(window.end),
	});
}

/**
 * `POST /v0/evaluations/{id}/backfills`: the conditions frozen, the window's
 * units counted, the backfill kept, and its walk started (`create`). 201.
 */
export async function createEvaluationBackfill(route: EvaluationRoute): Promise<Response> {
	const backfills = backfillsOf(route);
	const evaluation = await evaluationFor(route.store, route.id);
	requireEnabled(evaluation);
	const request = readRequest(await route.body());
	const window = clampedWindow(evaluation, request, route.now);
	if (await runningBackfill(route.store, evaluation)) throw invalid("invalid", RUNNING);
	const conditions = frozenConditions(evaluation, request);
	const scope = await countUnits(route, evaluation, conditions, window, request.rerun_existing);
	if (scope.to_evaluate === 0)
		throw invalid(
			"invalid",
			scope.already_judged
				? `Every ${evaluation.target} in this range already has a result.`
				: `No ${evaluation.target}s in this range match these conditions. Try a wider range.`,
		);
	const backfill: StoredEvaluationBackfill = {
		id: route.newId(),
		evaluation_id: evaluation.id,
		window_start: window.start,
		window_end: window.end,
		status: "running",
		target: evaluation.target,
		conditions,
		rerun_existing: request.rerun_existing,
		cursor_timestamp: null,
		cursor_unit_id: "",
		total_count: scope.to_evaluate,
		dispatched_count: 0,
		skipped_count: 0,
		failed_count: 0,
		remaining_count: null,
		created_by: route.by,
		created_at: route.now,
		updated_at: route.now,
		finished_at: null,
	};
	// One running an evaluation, as PostHog's constraint keeps one: a create that lost the race to
	// another is refused here.
	const written = await putBackfill(route.store, backfill);
	if ("refused" in written) throw invalid("invalid", RUNNING);
	try {
		await backfills.start(route.project.id, evaluation.id, backfill.id);
	} catch (error) {
		await route.store.deleteEvaluationDoc("evaluation_backfill", backfill.id).catch(() => false);
		console.error(
			"an evaluation backfill did not start",
			error instanceof Error ? `${error.name}: ${error.message}` : "error",
		);
		throw new ApiError(502, {
			type: "server_error",
			code: "backfill_not_started",
			detail: "Couldn't start the backfill. Try again.",
		});
	}
	return json(backfillJson(backfill), 201);
}

/** `GET /v0/evaluations/{id}/backfills/{backfill}`. */
export async function evaluationBackfill(route: EvaluationRoute): Promise<Response> {
	const evaluation = await evaluationFor(route.store, route.id);
	return json(backfillJson(await backfillFor(route.store, evaluation, route.ids[1] ?? "")));
}

/**
 * `POST /v0/evaluations/{id}/backfills/{backfill}/cancel`: a running backfill
 * stopped, its walk cancelled; what it queued already still runs. A
 * finished one is answered as it is (`cancel`).
 */
export async function cancelEvaluationBackfill(route: EvaluationRoute): Promise<Response> {
	const backfills = backfillsOf(route);
	const evaluation = await evaluationFor(route.store, route.id);
	const backfill = await backfillFor(route.store, evaluation, route.ids[1] ?? "");
	if (await cancelBackfill(route.store, backfill.id, route.now)) {
		try {
			await backfills.cancel(route.project.id, backfill.id);
		} catch (error) {
			// The walk reads the backfill at every tick and stops at a cancelled one.
			console.warn(
				"an evaluation backfill's walk was not cancelled",
				error instanceof Error ? error.message : "error",
			);
		}
	}
	return json(backfillJson((await readBackfill(route.store, backfill.id)) ?? backfill));
}
