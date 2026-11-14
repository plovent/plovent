/**
 * The project's global holdout (API.md §5.55, the internal plan's
 * C2): what its routes take and answer, for the OpenAPI document.
 */

import * as v from "valibot";
import type { OperationId } from "./operations.ts";

const describe = <T extends v.GenericSchema>(schema: T, text: string) =>
	v.pipe(schema, v.description(text));

const Json = v.record(v.string(), v.unknown());

const MetricId = v.nullable(v.pipe(v.number(), v.integer(), v.minValue(1)));

export const GlobalHoldoutRequest = describe(
	v.strictObject({
		enabled: v.optional(
			describe(
				v.boolean(),
				"On or off. Off ends the round running and releases its held people; on again starts a new round, drawn afresh. Made without it, it is on",
			),
		),
		size: v.optional(
			describe(
				v.pipe(
					v.number(),
					v.minValue(0.5),
					v.maxValue(20),
					v.check((x) => Math.abs(x * 100 - Math.round(x * 100)) < 1e-9, "Invalid size: to 0.01"),
				),
				"Percent held out, from 0.5 to 20; as many again are measured beside them. 5 where it is made without it. A new size ends the round running and starts a new one: who is held changes",
			),
		),
		rotate_days: v.optional(
			describe(
				v.pipe(v.number(), v.integer(), v.minValue(14), v.maxValue(365)),
				"How long a round lasts before its held people are released and the next round is drawn with a new salt: 90 unless said. Changing it moves no one",
			),
		),
		metrics: v.optional(
			describe(
				v.strictObject({
					conversion: v.optional(MetricId),
					revenue: v.optional(MetricId),
				}),
				"The shared metrics (`/v0/experiment_saved_metrics`, by id) its lift is read on: the project's primary conversion and its revenue; null for none",
			),
		),
		rotate: v.optional(
			describe(
				v.literal(true),
				"End the round running now and draw the next: its held people released, its report kept readable by its number",
			),
		),
	}),
	"Make, change, rotate or turn off the project's global holdout. Full access alone",
);

const Round = v.object({
	number: v.number(),
	size: v.number(),
	started_at: v.string(),
	ends_at: v.string(),
	ended_at: v.nullable(v.string()),
	ended_by: v.nullable(v.picklist(["rotation", "rotated", "resized", "off"])),
});

const NamedMetric = v.nullable(
	v.object({ id: v.number(), name: v.nullable(v.string()), missing: v.boolean() }),
);

export const GlobalHoldout = describe(
	v.object({
		global_holdout: v.nullable(
			v.object({
				enabled: v.boolean(),
				size: describe(v.number(), "Percent held out"),
				measurement_size: describe(v.number(), "Percent measured beside them: the same"),
				rotate_days: v.number(),
				round: describe(v.nullable(Round), "The round running now; null while it is off"),
				rounds: describe(v.array(Round), "Every round, earliest first"),
				metrics: v.object({ conversion: NamedMetric, revenue: NamedMetric }),
				holds: describe(
					v.array(
						v.object({
							id: v.number(),
							name: v.string(),
							flag: v.string(),
							status: v.picklist(["draft", "running", "ended", "shipped"]),
							shipped_at: v.nullable(v.string()),
							control: v.string(),
						}),
					),
					"Each experiment whose split, or whose ship in this round, its held people are kept out of now: shown `control`",
				),
				released: describe(
					v.array(v.number()),
					"Experiments, by the id their rule carries, shipped before the round started: their winner is everyone's",
				),
				left_out: v.string(),
				created_at: v.string(),
				created_by: v.string(),
				updated_at: v.string(),
			}),
		),
		can_change: describe(v.boolean(), "Whether this credential may change it: full access alone"),
	}),
	"The project's global holdout: null where it has none",
);

const Power = v.object({
	status: v.picklist(["measurable", "not_measurable"]),
	reason: v.nullable(v.string()),
	detectable_now: describe(
		v.nullable(v.number()),
		"The relative lift it would tell from none now, four times in five: 0.04 is ±4%",
	),
	detectable_at_end: describe(
		v.nullable(v.number()),
		"The same by the round's end, if people keep arriving at their pace so far",
	),
	statement: v.string(),
});

const View = v.object({
	from: v.string(),
	to: v.string(),
	cuped: describe(
		v.boolean(),
		"Whether CUPED adjusted it: a metric with a threshold, a ratio or a session property is read without",
	),
	holdout: v.object({ people: v.number(), mean: v.nullable(v.number()) }),
	measurement: v.object({ people: v.number(), mean: v.nullable(v.number()) }),
	lift: describe(
		v.nullable(
			v.object({
				delta: v.nullable(v.number()),
				interval: v.nullable(v.tuple([v.number(), v.number()])),
				p_value: v.nullable(v.number()),
				significant: v.nullable(v.boolean()),
			}),
		),
		"The measured cohort against the held one, relative, with its always-valid interval at 95%",
	),
	power: Power,
	meta: v.nullable(Json),
});

export const GlobalHoldoutLift = describe(
	v.object({
		round: Round,
		size: v.number(),
		measurement_size: v.number(),
		metrics: describe(
			v.record(
				v.string(),
				v.object({
					metric: v.nullable(Json),
					goal: v.optional(v.string()),
					status: v.optional(v.literal("not_measurable")),
					reason: v.optional(v.string()),
					views: v.optional(v.record(v.string(), v.union([View, v.object({ error: Json })]))),
				}),
			),
			"`conversion` and `revenue`: each its metric and, by view (`28d`, `since_start`), its lift and power, or why it is not measurable",
		),
		ledger: describe(
			v.array(Json),
			"What the round launched, shipped, cut, ended and graduated, earliest first",
		),
		left_out: v.string(),
	}),
	"The round's cumulative lift on the project's primary conversion and revenue metrics",
);

export const GlobalHoldoutSuggestion = describe(
	v.object({
		metric: v.object({ id: v.number(), name: v.string() }),
		target: v.number(),
		rotate_days: v.number(),
		people_28d: v.number(),
		suggestion: v.object({
			size: v.nullable(v.number()),
			target: v.number(),
			detectable: v.nullable(v.number()),
			detectable_at_default: v.nullable(v.number()),
			statement: v.string(),
		}),
		limits: v.object({ min: v.number(), max: v.number(), default: v.number() }),
		meta: v.nullable(Json),
	}),
	"A size for the global holdout from the project's traffic and its metric's spread",
);

export const COMPONENTS = {
	GlobalHoldoutRequest,
	GlobalHoldout,
	GlobalHoldoutLift,
	GlobalHoldoutSuggestion,
};

type Name = keyof typeof COMPONENTS;
type Doc = Record<string, unknown>;

/** The helpers `openapi.ts` writes its operations with. */
export interface DocHelpers {
	answer: (description: string, name: Name) => Doc;
	body: (name: Name) => Doc;
	failures: (...statuses: number[]) => Doc;
	query: (name: string, description: string, schema?: Record<string, unknown>) => Doc;
}

type HoldoutOperation = Extract<
	OperationId,
	"globalHoldout" | "setGlobalHoldout" | "globalHoldoutLift" | "suggestGlobalHoldout"
>;

/** What each of the global holdout's operations does, takes and answers. */
export function globalHoldoutDocs(h: DocHelpers): Record<HoldoutOperation, Doc> {
	const { answer, body, failures, query } = h;
	return {
		globalHoldout: {
			summary:
				"The project's global holdout (§5.55): its size, rounds, the metrics its lift is read on, and the experiments its held people are kept out of now",
			responses: {
				"200": answer("The global holdout", "GlobalHoldout"),
				...failures(401, 403, 429),
			},
		},
		setGlobalHoldout: {
			summary:
				"Make, change, rotate or turn off the global holdout (§5.55): a share of people held from every experiment and every ship of a round, as many measured beside them. Full access alone; a limited credential is refused (`agent_no_limits`)",
			requestBody: { required: true, ...body("GlobalHoldoutRequest") },
			responses: {
				"200": answer("The global holdout", "GlobalHoldout"),
				...failures(400, 401, 403, 429),
			},
		},
		globalHoldoutLift: {
			summary:
				"A round's cumulative lift (§5.55): each named metric, the measured cohort against the held one, over the last 28 days and since the round started, CUPED-adjusted where it can be, by the always-valid sequential test, what it can detect at this traffic, and the round's ledger",
			parameters: [
				query("round", "A round's number: the running one, else the last, unless said"),
				query("view", "`28d`, `since_start` or `both`, the default"),
				query("refresh", "`true` reads again past the cache"),
				query("dry_run", "`true` prices it without reading"),
				query("max_bytes", "The most each question may read"),
			],
			responses: {
				"200": answer("Its lift", "GlobalHoldoutLift"),
				...failures(400, 401, 403, 429),
			},
		},
		suggestGlobalHoldout: {
			summary:
				"A size for the global holdout (§5.55): the least, from 1% to 20%, whose round would detect `target` at the last 28 days' traffic and the metric's spread, and what the default 5% would detect",
			parameters: [
				query("target", "The relative lift to detect: 0.05, ±5%, unless said"),
				query("metric", "A shared metric's id: the holdout's conversion metric unless said"),
				query("rotate_days", "The round's length: the holdout's, else 90"),
			],
			responses: {
				"200": answer("A suggestion", "GlobalHoldoutSuggestion"),
				...failures(400, 401, 403, 429),
			},
		},
	};
}
