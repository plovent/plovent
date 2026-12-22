/**
 * Attribution as the URL holds it, and what the screen says of its answer
 * (API.md §5.70): the goal's event, what of a visit a row is, how far back a
 * visit is credited, which conversions count, and the model the rows are
 * ordered by, so a view of it is a link. What the URL leaves unsaid the
 * question leaves unsaid too, and the answer says what the project's own is.
 */

import * as v from "valibot";

import type { AnswerTo, Question } from "../../lib/api.ts";
import { isOwn } from "../../lib/events.ts";
import type { Table } from "../../lib/table.ts";

export type AttributionQuestion = Question<"attribution">;
export type Results = NonNullable<AnswerTo<AttributionQuestion>["results"]>;
export type Model = Results["models"][number];
export type Breakdown = Results["breakdown"];

/** The models, in the answer's order, as a column is headed and explained. */
export const MODELS: Record<Model, { label: string; title: string }> = {
	first_touch: { label: "First touch", title: "All of a conversion to the first visit before it" },
	last_touch: { label: "Last touch", title: "All of a conversion to the last visit before it" },
	linear: { label: "Linear", title: "A conversion shared equally among the visits before it" },
	time_decay: {
		label: "Time decay",
		title: "A conversion shared among the visits before it, the recent ones more",
	},
	position_based: {
		label: "Position based",
		title: "40% to the first visit, 40% to the last, 20% shared among those between",
	},
};
export const MODEL_ORDER = Object.keys(MODELS) as Model[];

/** What of a visit a row is. */
export const BREAKDOWNS: Record<Breakdown, string> = {
	channel_type: "Channel",
	utm_source: "UTM source",
	utm_medium: "UTM medium",
	utm_campaign: "UTM campaign",
	utm_term: "UTM term",
	utm_content: "UTM content",
	referring_domain: "Referring site",
	entry_pathname: "Entry page",
	link: "Campaign link",
	google_organic_landing: "Google organic landing",
};
export const DEFAULT_BREAKDOWN: Breakdown = "channel_type";

/** The lookbacks the screen offers, in days: the API takes any whole number from 1 to 90. */
export const LOOKBACKS = [1, 7, 14, 30, 60, 90] as const;

/** The rows a page of the table asks for. */
export const ROWS = 100;

/**
 * The search the attribution screen keeps. What doesn't parse is dropped, so
 * a shared link always opens.
 */
export const AttributionSearch = v.object({
	goal: v.fallback(v.optional(v.pipe(v.string(), v.minLength(1), v.maxLength(400))), undefined),
	by: v.fallback(v.optional(v.picklist(Object.keys(BREAKDOWNS) as Breakdown[])), undefined),
	lookback: v.fallback(
		v.optional(v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(90))),
		undefined,
	),
	/** Each person's first conversion alone. */
	first: v.fallback(v.optional(v.literal(true)), undefined),
	/** Direct visits left out. */
	direct: v.fallback(v.optional(v.literal(false)), undefined),
	model: v.fallback(v.optional(v.picklist(MODEL_ORDER)), undefined),
});
export type AttributionSearch = v.InferOutput<typeof AttributionSearch>;

/** The question the screen asks of a goal, over the range: only what the URL says. */
export function attributionQuestion(
	goal: string,
	search: Omit<AttributionSearch, "goal">,
	from: string,
): AttributionQuestion {
	return {
		kind: "attribution",
		window: { from },
		conversion_goal: { event: goal },
		breakdown: search.by ?? DEFAULT_BREAKDOWN,
		...(search.lookback === undefined ? {} : { lookback_days: search.lookback }),
		...(search.first ? { conversions: "first" as const } : {}),
		...(search.direct === false ? { exclude_direct: true } : {}),
		...(search.model ? { order_by: { model: search.model } } : {}),
		limit: ROWS,
	};
}

const count = new Intl.NumberFormat("en", { maximumFractionDigits: 0 });
const days = (n: number) => (n === 1 ? "day" : `${n} days`);

/**
 * The totals, said: how many conversions, how many could be credited, and
 * why the rest could not. Counts are whole where the project isn't sampled.
 */
export function totalsSentence(totals: Results["totals"], lookback: number): string {
	const n = (value: number) => count.format(value);
	if (totals.conversions === 0) return "No conversions in this range.";
	const parts = [
		`${n(totals.conversions)} ${totals.conversions === 1 ? "conversion" : "conversions"}`,
		`${n(totals.attributed)} credited to a visit`,
	];
	if (totals.unattributed > 0) {
		parts.push(`${n(totals.unattributed)} with no visit in the ${days(lookback)} before`);
	}
	if (totals.unlinked > 0) {
		parts.push(`${n(totals.unlinked)} from visitors counted without an id`);
	}
	return `${parts.join(", ")}.`;
}

/** A credited figure: parts of a conversion, to one decimal where it isn't whole. */
export function formatCredit(value: number): string {
	const rounded = Math.round(value * 10) / 10;
	return new Intl.NumberFormat("en", {
		minimumFractionDigits: Number.isInteger(rounded) ? 0 : 1,
		maximumFractionDigits: 1,
	}).format(rounded);
}

/** A value, as sent: no currency is named, since none is known. */
export const formatValue = (value: number) =>
	new Intl.NumberFormat("en", { maximumFractionDigits: value < 100 ? 2 : 0 }).format(value);

/** The most goals offered to start from. */
const MOST_GOALS = 5;

/** An SDK's events a visit may be said to have led to, where the site sends none of its own. */
const SDK_GOALS = ["$identify", "$autocapture"];

/** Events likely to be a goal: those the site named itself, the busiest first, then an SDK's. */
export const likelyGoals = (events: readonly string[]): string[] =>
	[...events.filter(isOwn), ...SDK_GOALS.filter((one) => events.includes(one))].slice(
		0,
		MOST_GOALS,
	);

/** The rows to take away: each value's visitors and its credit under every model, with the value credited where there is any. */
export const creditTable = (results: Results, valued: boolean): Table => ({
	columns: [
		BREAKDOWNS[results.breakdown],
		"Visitors",
		"Touched",
		...MODEL_ORDER.flatMap((model) => [
			MODELS[model].label,
			...(valued ? [`${MODELS[model].label} value`] : []),
		]),
	],
	rows: results.rows.map((row) => [
		row.breakdown_value,
		row.visitors,
		row.influenced_conversions,
		...MODEL_ORDER.flatMap((model) => [
			row[model].conversions,
			...(valued ? [row[model].value ?? 0] : []),
		]),
	]),
});
