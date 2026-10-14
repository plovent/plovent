/**
 * Journeys (API.md §5.11): the `paths` question, PostHog's newer paths, its
 * `PathsV2Query` (`products/product_analytics/backend/hogql_queries/paths_v2/`
 * and `presentation/paths_v2.py` at `6e7cc9f`): its grid, the people behind
 * each of its numbers (`actors`), and the funnel each of its segments is.
 * `@plovent/query`'s `journeys.ts` builds its SQL; PostHog's first paths are
 * `paths_v1`.
 */

import {
	FilterProblem,
	itemOf,
	JOURNEY_BOUNDS,
	JOURNEY_OTHER,
	JOURNEY_UNIT_SECONDS,
	type JourneyElement,
	type JourneyItem,
	JOURNEYS_DEFAULTS,
	type JourneysQuery,
	type JourneyUnit,
	journeysDetailQuery,
	journeysQuery,
	type PathCleaning,
	patternOf,
	readJourneys,
	type StepSource,
} from "@plovent/query";
import { invalid } from "./errors.ts";
import { type Answering, answerAll, fromTheStart, outcomeMeta, settingOf } from "./question.ts";
import type { ActorsQuestion, PathsQuestion } from "./schema.ts";
import { windowOf } from "./time.ts";

type Span = { value: number; unit: JourneyUnit };
type ItemInput = { event: string; label?: string | null | undefined };

/** A gap or a window, in seconds, within PostHog's funnels' bounds for its unit. */
function secondsOf(span: Span, attr: string): number {
	const [least, most] = JOURNEY_BOUNDS[span.unit];
	if (span.value < least || span.value > most) {
		throw invalid(
			"invalid_value",
			`\`${attr}\` is from ${least} to ${most} ${span.unit}s, as PostHog's funnels' windows`,
			`${attr}.value`,
		);
	}
	return span.value * JOURNEY_UNIT_SECONDS[span.unit];
}

const asItem = (given: ItemInput): JourneyItem => ({
	event: given.event,
	label: given.label ?? null,
});

/** The item as its source reads it: its event a source's, and labelled where the source names its items. */
function sourcedItem(sources: readonly StepSource[], given: ItemInput, attr: string): JourneyItem {
	const source = sources.find((one) => one.event === given.event);
	if (!source) {
		throw invalid(
			"invalid_value",
			`\`${given.event}\` is no step source's event, so no item is of it`,
			`${attr}.event`,
		);
	}
	if (source.naming_property !== undefined && (given.label ?? null) === null) {
		throw invalid(
			"missing_field",
			`\`${given.event}\`'s items are named by \`${source.naming_property}\`: \`label\` names one`,
			`${attr}.label`,
		);
	}
	return itemOf(sources, asItem(given));
}

const sameItem = (a: JourneyItem, b: JourneyItem) =>
	a.event === b.event && (a.label ?? "") === (b.label ?? "");

/** The question's journeys, checked as PostHog's validators check them, and its setting. */
export async function journeysOf(question: PathsQuestion, answering: Answering) {
	const setting = settingOf(question, answering);
	const window = windowOf(
		await fromTheStart(question.window, answering, setting.clock, "day"),
		"-7d",
		setting.clock,
	);
	const sources: StepSource[] = question.step_sources
		? question.step_sources.map((source) => ({
				event: source.event,
				...(source.naming_property === undefined
					? {}
					: { naming_property: source.naming_property }),
			}))
		: [...JOURNEYS_DEFAULTS.sources];
	if (new Set(sources.map((source) => source.event)).size !== sources.length) {
		throw invalid("invalid_value", "each step source is its own event", "step_sources");
	}
	const anchor = question.anchor
		? {
				type: question.anchor.type,
				item: sourcedItem(sources, question.anchor.item, "anchor.item"),
			}
		: undefined;
	const excluded = (question.excluded_items ?? []).map(asItem);
	if (anchor && excluded.some((item) => sameItem(itemOf(sources, item), anchor.item))) {
		throw invalid(
			"invalid_value",
			"the anchor is an excluded item, so no journey could reach it",
			"excluded_items",
		);
	}
	for (const [i, cleaning] of (question.path_cleaning_filters ?? []).entries()) {
		try {
			patternOf(cleaning.regex, `path_cleaning_filters[${i}].regex`);
		} catch (error) {
			if (error instanceof FilterProblem) throw invalid(error.code, error.message, error.attr);
			throw error;
		}
	}
	// PostHog's: the project's first, unless asked not to, then the question's own.
	const cleaning: PathCleaning[] = [
		...(question.apply_project_path_cleaning === false
			? []
			: (answering.settings?.path_cleaning_filters ?? [])),
		...(question.path_cleaning_filters ?? []),
	];
	const query: JourneysQuery = {
		window,
		sources,
		max_steps: question.max_steps ?? JOURNEYS_DEFAULTS.max_steps,
		max_rows_per_step: question.max_rows_per_step ?? JOURNEYS_DEFAULTS.max_rows_per_step,
		gap_s: secondsOf(question.gap ?? JOURNEYS_DEFAULTS.gap, "gap"),
		collapse_repeats: question.collapse_repeats ?? JOURNEYS_DEFAULTS.collapse_repeats,
		...(anchor ? { anchor } : {}),
		window_s: secondsOf(
			question.conversion_window ?? JOURNEYS_DEFAULTS.conversion_window,
			"conversion_window",
		),
		...(excluded.length ? { excluded } : {}),
		...(cleaning.length ? { cleaning } : {}),
		...(setting.filters ? { filters: setting.filters } : {}),
		person_properties: setting.person_properties,
	};
	return { setting, query };
}

/** `paths`: the journeys' grid, and its edges' counts at any step or its chains from the anchor. */
export async function askJourneys(question: PathsQuestion, answering: Answering) {
	const { setting, query } = await journeysOf(question, answering);
	const window = query.window;
	const [grid, detail] = await answerAll(
		[
			{ build: (given) => journeysQuery(query, given), window },
			{ build: (given) => journeysDetailQuery(query, given), window },
		],
		question,
		setting,
		answering,
	);
	if (!grid || !detail) throw new Error("journeys' plans answered nothing");
	const meta = outcomeMeta(grid, setting.zone);
	if (grid.dry || detail.dry) return { kind: "paths", results: null, meta };
	return {
		kind: "paths",
		results: readJourneys(query, grid.answered.result.rows, detail.answered.result.rows),
		meta,
	};
}

type ElementInput = NonNullable<ActorsQuestion["element"]>;

/**
 * The grid's element asked, checked as PostHog's `to_actors_query` checks
 * it; what does not apply to its type is refused, naming it.
 */
export function journeyElementOf(given: ElementInput, query: JourneysQuery): JourneyElement {
	const at = "element";
	const uses: Record<ElementInput["type"], ReadonlyArray<keyof ElementInput>> = {
		node: ["step", "item"],
		other: ["step"],
		drop_off: ["step"],
		edge: ["step", "source", "target", "any_step"],
		chain: ["chain"],
	};
	for (const field of ["step", "item", "source", "target", "any_step", "chain"] as const) {
		if (given[field] !== undefined && !uses[given.type].includes(field)) {
			throw invalid(
				"invalid_value",
				`a ${given.type} is not opened by \`${field}\``,
				`${at}.${field}`,
			);
		}
	}
	const step = () => {
		if (given.step === undefined) {
			throw invalid("missing_field", `a ${given.type} is at a \`step\``, `${at}.step`);
		}
		return given.step;
	};
	const item = (one: ItemInput) => itemOf(query.sources, asItem(one));
	switch (given.type) {
		case "node":
			if (!given.item) throw invalid("missing_field", "a node is an `item`", `${at}.item`);
			return { type: "node", step: step(), item: item(given.item) };
		case "other":
			return { type: "other", step: step() };
		case "drop_off":
			return { type: "drop_off", step: step() };
		case "edge":
			if (given.any_step) {
				if (!given.source || !given.target) {
					throw invalid(
						"missing_field",
						"an edge at any step is between two named items: `source` and `target`",
						`${at}.${given.source ? "target" : "source"}`,
					);
				}
				if (given.step !== undefined) {
					throw invalid("invalid_value", "an edge at any step is at no one `step`", `${at}.step`);
				}
				if (query.anchor) {
					throw invalid(
						"invalid_value",
						"anchored, an edge's people are its chains': `any_step` is unanchored",
						`${at}.any_step`,
					);
				}
				return { type: "any_step_edge", source: item(given.source), target: item(given.target) };
			}
			return {
				type: "edge",
				step: step(),
				...(given.source ? { source: item(given.source) } : {}),
				...(given.target ? { target: item(given.target) } : {}),
			};
		case "chain":
			if (!query.anchor) {
				throw invalid(
					"invalid_value",
					"a chain runs from the anchor: `paths` has none",
					`${at}.chain`,
				);
			}
			if (!given.chain) throw invalid("missing_field", "a chain is its items", `${at}.chain`);
			return { type: "chain", chain: given.chain.map(item) };
	}
}

/** A literal in this API's SQL (§6). */
const text = (value: string) => `'${value.replaceAll("'", "''")}'`;

/**
 * An events row's item's label in this API's SQL, as the journeys make it:
 * the source's naming property, cleaned by the rules in order, `''` without.
 * Its replacements are Basin SQL's, where `$` is written `$$`.
 */
function labelSql(sources: readonly StepSource[], cleaning: readonly PathCleaning[]): string {
	const named = sources.filter((source) => source.naming_property !== undefined);
	if (named.length === 0) return "''";
	// A property's path, quoted where its name is not a plain one.
	const path = (key: string) =>
		/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key) ? key : `"${key.replaceAll('"', '""')}"`;
	let raw = `CASE ${named
		.map(
			(source) =>
				`WHEN event = ${text(source.event)} THEN properties.${path(source.naming_property as string)}`,
		)
		.join(" ")} END`;
	for (const rule of cleaning) {
		raw = `regexp_replace(${raw}, ${text(rule.regex)}, ${text(rule.alias.replaceAll("$", "$$$$"))}, 'g')`;
	}
	return `coalesce(${raw}, '')`;
}

/**
 * The funnel a displayed segment is, as PostHog's `segment_to_funnel`: an
 * ordered funnel over the question's window and filters, a step for each
 * item — its event, and its label where its source names items — within the
 * gap, or anchored the conversion window; and, from its first step to its
 * last, any event of another item of the journeys left out. Its people at
 * the last step are the segment's: unanchored, an edge's at any step;
 * anchored, a chain's from the anchor.
 */
export async function journeySegmentFunnel(
	question: PathsQuestion,
	given: readonly ItemInput[],
	answering: Answering,
): Promise<Record<string, unknown>> {
	const { query } = await journeysOf(question, answering);
	if (given.some((one) => one.event === JOURNEY_OTHER)) {
		throw invalid("invalid_value", 'an "other" row is no one item, and has no funnel', "items");
	}
	const items = given.map((one, i) => sourcedItem(query.sources, one, `items[${i}]`));
	let ordered = items;
	let window: Span;
	if (query.anchor) {
		if (!sameItem(items[0] as JourneyItem, query.anchor.item)) {
			throw invalid("invalid_value", "an anchored segment's funnel starts at the anchor", "items");
		}
		// An end anchor's chain reads backward: its funnel, forward.
		if (query.anchor.type === "end") ordered = [...items].reverse();
		window =
			(question.conversion_window as Span | undefined) ?? JOURNEYS_DEFAULTS.conversion_window;
	} else {
		if (items.length !== 2) {
			throw invalid("invalid_value", "unanchored, only an edge has a funnel: two items", "items");
		}
		window = (question.gap as Span | undefined) ?? JOURNEYS_DEFAULTS.gap;
	}
	const label = labelSql(query.sources, query.cleaning ?? []);
	const is = (item: JourneyItem) =>
		`(event = ${text(item.event)} AND ${label} = ${text(item.label ?? "")})`;
	const segment: JourneyItem[] = [];
	for (const item of ordered) if (!segment.some((one) => sameItem(one, item))) segment.push(item);
	const universe = [
		`event IN (${query.sources.map((source) => text(source.event)).join(", ")})`,
		...(query.excluded?.length ? [`NOT (${query.excluded.map(is).join(" OR ")})`] : []),
		`NOT (${segment.map(is).join(" OR ")})`,
	];
	const steps = ordered.map((item) => {
		const source = query.sources.find((one) => one.event === item.event);
		return {
			event: item.event,
			...(source?.naming_property === undefined
				? {}
				: { filters: [{ type: "sql", key: `${label} = ${text(item.label ?? "")}` }] }),
		};
	});
	const asked = {
		...(question.window ? { window: question.window } : {}),
		...(question.timezone ? { timezone: question.timezone } : {}),
		...(question.filters ? { filters: question.filters } : {}),
		...(question.filter_test_accounts ? { filter_test_accounts: true } : {}),
		...(question.person_properties ? { person_properties: question.person_properties } : {}),
	};
	return {
		kind: "funnel",
		...asked,
		steps,
		order: "ordered",
		conversion_window: window,
		exclusions: [
			{
				event: null,
				filters: [{ type: "sql", key: universe.join(" AND ") }],
				from_step: 1,
				to_step: ordered.length,
			},
		],
	};
}
