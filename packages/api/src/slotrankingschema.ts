/**
 * Variant triage before traffic (API.md §5.57, the internal plan's
 * D2): what its routes take and answer, for the OpenAPI document and the
 * MCP server's `rank_variants` and `slots`.
 */

import * as v from "valibot";
import type { OperationId } from "./operations.ts";

const describe = <T extends v.GenericSchema>(schema: T, text: string) =>
	v.pipe(schema, v.description(text));

const Json = v.record(v.string(), v.unknown());
const VariantKey = v.pipe(v.string(), v.regex(/^(?!control$)[A-Za-z0-9_-]{1,64}$/u));
const Order = v.picklist(["variant_first", "control_first"]);
const Choice = v.picklist(["first", "second", "cant_tell"]);
const Verdict = v.picklist(["likely_better", "likely_worse", "cant_tell"]);

export const SlotRankingRequest = v.strictObject({
	variants: v.optional(
		describe(
			v.pipe(v.array(VariantKey), v.minLength(1), v.maxLength(19)),
			"The test variants to rank; every one rendered unless sent",
		),
	),
	votes_per_pair: v.optional(
		describe(
			v.pipe(
				v.number(),
				v.integer(),
				v.minValue(8),
				v.maxValue(32),
				v.check((n) => n % 2 === 0, "an even number: half in each order"),
			),
			"Votes each variant takes against the control, half in each order: 8 unless sent, at most 32",
		),
	),
});

export const SlotRankingVotes = v.strictObject({
	votes: describe(
		v.pipe(
			v.array(
				v.strictObject({
					trial: v.optional(describe(v.pipe(v.string(), v.maxLength(16)), "The trial's id")),
					pair: v.optional(describe(VariantKey, "Or its pair, the variant, with `order`")),
					order: v.optional(Order),
					choice: describe(Choice, "What the judge answered"),
				}),
			),
			v.minLength(1),
			v.maxLength(640),
		),
		"Each `{trial, choice}`, or `{pair, order, choice}` for the pair's next open trial in that order",
	),
});

const Images = v.array(v.object({ viewport: v.string(), url: v.string() }));

const Tally = v.object({ variant: v.number(), control: v.number(), cant_tell: v.number() });

const Prior = v.nullable(
	v.object({
		lift: describe(v.number(), "On the control's rate or mean: +5% likely better, −5% worse"),
		n: describe(v.number(), "Pseudo-observations it is worth: at most 10"),
	}),
);

const Result = v.object({
	variant: v.string(),
	verdict: describe(Verdict, "Never a predicted winner"),
	reason: describe(
		v.picklist(["decided", "incomplete", "no_preference", "order_flip", "margin"]),
		"Why: `order_flip` where its preference does not hold in each order alone, `margin` where the sign test's p is above 0.1",
	),
	votes: v.object({ variant_first: Tally, control_first: Tally }),
	preference: describe(
		v.number(),
		"−1 to 1: each order's (variant − control) over its votes, the orders averaged, so a position cancels",
	),
	p_value: describe(v.nullable(v.number()), "The exact two-sided sign test over decisive votes"),
	position_bias: describe(
		v.nullable(v.number()),
		"−1 to 1: how much more the panel picked whichever it was shown first",
	),
	prior: describe(Prior, "For a bandit's arm (E1), once complete and where the predictor is on"),
});

const Predictor = v.object({
	enabled: describe(
		v.boolean(),
		"Off where 20 or more decided predictions are not shown better than chance",
	),
	reason: v.string(),
	resolved: describe(v.number(), "Decisive predictions whose variant's outcome was decisive"),
	hits: v.number(),
	accuracy: describe(v.nullable(v.number()), "Consistent accuracy: hits over resolved"),
	interval: describe(v.nullable(v.array(v.number())), "Its Wilson 95% interval"),
	flat: describe(v.number(), "Decisive predictions whose variant came out flat"),
	abstained: describe(v.number(), "Can't tell predictions scored"),
	pending: describe(v.number(), "Predictions whose experiment has not decided them"),
});

const Published = v.array(
	v.object({
		source: v.string(),
		measure: v.string(),
		value: v.number(),
		chance: v.number(),
		note: v.string(),
	}),
);

export const SlotRanking = describe(
	v.object({
		id: describe(v.string(), "`rk_…`: vote on it, read it again"),
		slot: v.string(),
		experiment_id: v.number(),
		flag: v.string(),
		status: v.picklist(["collecting", "complete"]),
		votes_per_pair: v.number(),
		prompt: describe(
			v.string(),
			"The exact words each trial is judged with, the same for every one: send them, then the first images, then the second",
		),
		trials: v.optional(
			describe(
				v.array(
					v.object({
						trial: v.string(),
						pair: v.string(),
						order: Order,
						first: v.object({ images: Images }),
						second: v.object({ images: Images }),
						choice: v.nullable(Choice),
					}),
				),
				"Shuffled across pairs: judge each in a fresh context, never saying which is the control",
			),
		),
		open: v.optional(describe(v.array(v.string()), "Trials not voted yet")),
		voted: v.number(),
		needed: v.number(),
		skipped: describe(
			v.array(v.object({ variant: v.string(), reason: v.string() })),
			"Variants left out, and why",
		),
		results: v.array(Result),
		position_bias: v.nullable(v.number()),
		entry_order: describe(
			v.nullable(v.array(v.string())),
			"The order arms enter in, once complete: likely better first; as proposed where the predictor is off",
		),
		predictor: describe(Predictor, "The project's own calibration"),
		published: describe(Published, "What published judges of A/B outcomes measured"),
		use: v.string(),
		refused: v.optional(
			describe(v.array(v.object({ index: v.number(), reason: v.string() })), "Votes not taken"),
		),
		next: v.string(),
	}),
	"A slot's variants triaged against the control by a counterbalanced panel",
);

export const SlotRankingCalibration = describe(
	v.object({
		predictor: Predictor,
		rule: Json,
		published: Published,
		predictions: v.array(
			v.object({
				ranking: v.string(),
				slot: v.string(),
				experiment_id: v.number(),
				variant: v.string(),
				verdict: Verdict,
				enabled: v.boolean(),
				at: v.string(),
				outcome: describe(
					v.nullable(v.picklist(["better", "worse", "flat", "void"])),
					"What its experiment decided: shipped better; cut or lost worse; inconclusive flat; null while undecided",
				),
				scored_at: v.nullable(v.string()),
			}),
		),
	}),
	"The project's variant predictor: its predictions, as scored, and whether it is on",
);

export const COMPONENTS = {
	SlotRankingRequest,
	SlotRankingVotes,
	SlotRanking,
	SlotRankingCalibration,
};

type Name = keyof typeof COMPONENTS;
type Doc = Record<string, unknown>;

/** The helpers `openapi.ts` writes its operations with. */
export interface DocHelpers {
	answer: (description: string, name: Name) => Doc;
	body: (name: Name) => Doc;
	failures: (...statuses: number[]) => Doc;
	key: Doc;
	id: Doc;
}

type RankingOperation = Extract<
	OperationId,
	"rankSlotVariants" | "slotRanking" | "voteSlotRanking" | "slotRankingCalibration"
>;

/** What each operation does, takes and answers. */
export function rankingDocs(h: DocHelpers): Record<RankingOperation, Doc> {
	const { answer, body, failures, key, id } = h;
	return {
		rankSlotVariants: {
			summary:
				"A slot's rendered variants triaged before traffic (§5.57): a counterbalanced panel, each variant against the control in both orders, `votes_per_pair` votes (8 unless sent), shuffled, with the exact neutral prompt and the screenshots' URLs, for the calling agent's own model to judge. Never a predicted winner; advisory: it orders the arms' entry and sets a bandit prior of at most 10 pseudo-observations, never skips traffic, never blocks a launch",
			parameters: [key],
			requestBody: { required: false, ...body("SlotRankingRequest") },
			responses: {
				"201": answer("The panel, to judge and vote on", "SlotRanking"),
				...failures(400, 401, 403, 404, 409, 429),
			},
		},
		slotRanking: {
			summary:
				"A ranking (§5.57): its trials and votes, each variant's verdict so far, and once complete its entry order and priors, beside the published accuracy and the project's own",
			parameters: [id],
			responses: {
				"200": answer("The ranking", "SlotRanking"),
				...failures(401, 403, 404, 429),
			},
		},
		voteSlotRanking: {
			summary:
				"Votes on a ranking's trials (§5.57): `first`, `second` or `cant_tell` each, one a trial, the same again taking nothing more. Once every trial is voted, each variant is likely better, likely worse or can't tell (complete in both orders, preferred in each, the sign test's p ≤ 0.1), kept as a prediction scored when its experiment decides it",
			parameters: [id],
			requestBody: { required: true, ...body("SlotRankingVotes") },
			responses: {
				"200": answer("The ranking after the votes", "SlotRanking"),
				...failures(400, 401, 403, 404, 409, 429),
			},
		},
		slotRankingCalibration: {
			summary:
				"The project's variant predictor (§5.57): its predictions scored against what their experiments decided, its consistent accuracy with a Wilson 95% interval, and whether it is on (off where 20 or more are not shown better than chance)",
			responses: {
				"200": answer("The calibration", "SlotRankingCalibration"),
				...failures(401, 403, 429),
			},
		},
	};
}
