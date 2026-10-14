/**
 * Dashboard filters, as a saved question takes them (API.md §5.28): a
 * dashboard's `filters` and a tile's `filters_overrides` are partial
 * questions in this API's own field names, laid over the insight's question
 * with PostHog's precedence (`posthog/hogql_queries/apply_dashboard_filters.py`,
 * `utils/dashboard_filter_conflicts.py` and `QueryRunner.apply_dashboard_filters`
 * at `6e7cc9f`):
 *
 * - The layers, lowest first: the question; the dashboard's; the tile's,
 *   which alone applies where it says `ignore_dashboard_filters`.
 * - `window` is one unit: a layer that sets either end replaces the whole.
 * - `breakdowns` (with `breakdown_limit` and `breakdown_hide_other`, PostHog's
 *   `breakdown_filter`), `interval` and `filter_test_accounts` are replaced
 *   by a higher layer that sets them; `interval` never a trend's `total`,
 *   which here is its display, not its periods.
 * - Filters stack, all of them holding, but a lower layer's filter a higher
 *   one provably contradicts — `Chrome` against `Firefox` on `$browser` — is
 *   dropped first, so the higher one wins rather than the answer being
 *   nothing.
 * - A field a question's kind does not take is skipped for it, as PostHog
 *   skips one: a retention's `interval` is its period, which a dashboard
 *   never sets.
 * - An insight's SQL and a metrics question take the window alone: SQL's
 *   replaces its own, as an endpoint's run window does, and PostHog's
 *   metrics runner takes only a dashboard's dates.
 */

/** A property filter, as a question and a dashboard's layer write it. */
export interface OverlayFilter {
	type: string;
	key?: string | number;
	operator?: string;
	value?: unknown;
	group_type_index?: number;
}

/** A dashboard's `filters`, or a tile's `filters_overrides`, as checked: its filters flat. */
export interface Layer {
	window?: { from?: string | number; to?: string | number };
	filters?: OverlayFilter[];
	breakdowns?: unknown[];
	breakdown_limit?: number;
	breakdown_hide_other?: boolean;
	interval?: string;
	filter_test_accounts?: boolean;
	/** A tile's only: its own layer alone applies. */
	ignore_dashboard_filters?: boolean;
}

/** A question, as JSON: what the overlay changes in it. */
export type QuestionJson = Record<string, unknown> & { kind: string };

const BREAKDOWN_FIELDS = ["breakdowns", "breakdown_limit", "breakdown_hide_other"] as const;
const SCALARS = ["interval", "filter_test_accounts"] as const;

/** Which of a layer's fields each saved kind takes; the rest are skipped for it. */
const TAKES: Record<string, ReadonlySet<string>> = {
	trend: new Set(["breakdowns", "breakdown_limit", "breakdown_hide_other", "interval"]),
	funnel: new Set(["breakdowns", "breakdown_limit", "interval"]),
	retention: new Set(["breakdowns", "breakdown_limit"]),
	stickiness: new Set(["interval"]),
	lifecycle: new Set(["interval"]),
};

const takes = (kind: string, field: string) => TAKES[kind]?.has(field) === true;

/** The kinds a layer lays only its window over: an insight's SQL, whose window replaces its own, and a metrics question. */
const WINDOW_ONLY: ReadonlySet<string> = new Set(["sql", "metrics"]);

// ---------------------------------------------------------------------------
// PostHog's `filters_contradict`.

const POSITIVE_EXACT = new Set(["exact", "in"]);
const NEGATIVE_EXACT = new Set(["is_not", "not_in"]);
/** Operators no unset value matches: `_MATCHES_ONLY_SET_VALUES`. */
const MATCHES_ONLY_SET = new Set([
	...POSITIVE_EXACT,
	"icontains",
	"starts_with",
	"ends_with",
	"regex",
	"is_set",
]);
/** Filters never compared: a cohort's, an expression's (PostHog's `hogql`), what a person did. */
const INCOMPARABLE = new Set(["cohort", "sql", "behavioral"]);

const isLeaf = (value: unknown): value is OverlayFilter =>
	typeof value === "object" &&
	value !== null &&
	!Array.isArray(value) &&
	typeof (value as { type?: unknown }).type === "string";

function sameProperty(a: OverlayFilter, b: OverlayFilter): boolean {
	for (const filter of [a, b]) {
		if (filter.key === undefined || filter.key === null) return false;
		if (INCOMPARABLE.has(filter.type)) return false;
	}
	return a.key === b.key && a.type === b.type && a.group_type_index === b.group_type_index;
}

/** A value as PostHog compares one: `true` and `"true"` alike, the rest as text. */
const canonical = (value: unknown): string =>
	typeof value === "boolean" ? (value ? "true" : "false") : String(value);

/** Its values, or none for a filter without any, which matches as though absent. */
function valuesOf(filter: OverlayFilter): string[] | null {
	const value = filter.value;
	if (value === null || value === undefined) return null;
	const values = Array.isArray(value) ? value : [value];
	return values.length === 0 ? null : values.map(canonical);
}

/** Whether `a`, a filter that holds for some values, is denied whole by `b`. */
function contradictsOneWay(
	opA: string,
	valuesA: string[] | null,
	opB: string,
	valuesB: string[] | null,
): boolean {
	if (opB === "is_not_set" && MATCHES_ONLY_SET.has(opA))
		return opA === "is_set" || valuesA !== null;
	if (valuesA === null || valuesB === null) return false;
	if (POSITIVE_EXACT.has(opA)) {
		if (NEGATIVE_EXACT.has(opB)) return valuesA.every((one) => valuesB.includes(one));
		if (POSITIVE_EXACT.has(opB)) return !valuesA.some((one) => valuesB.includes(one));
	}
	const fold = (values: string[]) => values.map((one) => one.toLowerCase());
	if (opA === "icontains" && opB === "not_icontains") {
		const negatives = fold(valuesB);
		return fold(valuesA).every((positive) =>
			negatives.some((negative) => positive.includes(negative)),
		);
	}
	if (
		(opA === "starts_with" && opB === "not_starts_with") ||
		(opA === "ends_with" && opB === "not_ends_with")
	) {
		const negatives = fold(valuesB);
		const anchored = (text: string, by: string) =>
			opA === "starts_with" ? text.startsWith(by) : text.endsWith(by);
		return fold(valuesA).every((positive) =>
			negatives.some((negative) => anchored(positive, negative)),
		);
	}
	if (opA === "regex" && opB === "not_regex")
		return valuesA.length === 1 && valuesB.length === 1 && valuesA[0] === valuesB[0];
	return false;
}

/**
 * Whether two filters on one property could never both hold, PostHog's
 * `filters_contradict`: `exact` values the other excludes, or none in
 * common; a contained text the other forbids; the same pattern required and
 * forbidden; any value against `is_not_set`. Anything not provably so is
 * compatible, and stacks.
 */
export function filtersContradict(a: OverlayFilter, b: OverlayFilter): boolean {
	if (!sameProperty(a, b)) return false;
	const opA = a.operator ?? "exact";
	const opB = b.operator ?? "exact";
	const valuesA = valuesOf(a);
	const valuesB = valuesOf(b);
	return (
		contradictsOneWay(opA, valuesA, opB, valuesB) || contradictsOneWay(opB, valuesB, opA, valuesA)
	);
}

// ---------------------------------------------------------------------------
// The layers.

/** A layer's filters, flattened: `all` groups to their filters, as PostHog's `flatten_property_leaves`. */
export function flattenFilters(filters: readonly unknown[]): OverlayFilter[] {
	return filters.flatMap((item) => {
		if (isLeaf(item)) return [item];
		const group = item as { all?: unknown[] };
		return Array.isArray(group.all) ? flattenFilters(group.all) : [];
	});
}

const windowSet = (layer: Layer) =>
	layer.window !== undefined && (layer.window.from !== undefined || layer.window.to !== undefined);

const breakdownSet = (layer: Layer) => BREAKDOWN_FIELDS.some((field) => layer[field] !== undefined);

/** A layer without the tile's flag, which acts only in a tile's own. */
function withoutFlag(layer: Layer): Layer {
	const { ignore_dashboard_filters: _flag, ...rest } = layer;
	return rest;
}

/**
 * The dashboard's and the tile's layers as one, PostHog's
 * `merge_filters_by_priority`: the tile's alone where it ignores the
 * dashboard's; else the tile's window, breakdown, interval and test-account
 * filtering where it sets them, and the filters of both, the dashboard's
 * that the tile's contradict dropped.
 */
export function mergeLayers(dashboard: Layer | undefined, tile: Layer | undefined): Layer {
	const base = withoutFlag(dashboard ?? {});
	if (!tile || Object.keys(tile).length === 0) return base;
	if (tile.ignore_dashboard_filters) return withoutFlag(tile);
	const top = withoutFlag(tile);
	const merged: Layer = { ...base };
	if (breakdownSet(top)) {
		for (const field of BREAKDOWN_FIELDS) delete merged[field];
		for (const field of BREAKDOWN_FIELDS)
			if (top[field] !== undefined) Object.assign(merged, { [field]: top[field] });
	}
	for (const field of SCALARS)
		if (top[field] !== undefined) Object.assign(merged, { [field]: top[field] });
	if (windowSet(top)) merged.window = top.window;
	const topFilters = top.filters ?? [];
	const kept = (base.filters ?? []).filter(
		(filter) => !topFilters.some((over) => filtersContradict(filter, over)),
	);
	const filters = [...kept, ...topFilters];
	if (filters.length > 0) merged.filters = filters;
	else delete merged.filters;
	return merged;
}

/**
 * Filters a higher layer's contradict, taken out of a question's own: at the
 * top and in its groups at any depth, a group left empty dropped; and a
 * series' or step's own (PostHog's `remove_query_properties_overridden_by`).
 */
function withoutContradicted(
	filters: readonly unknown[],
	over: readonly OverlayFilter[],
): unknown[] {
	return filters.flatMap((item) => {
		if (isLeaf(item)) return over.some((one) => filtersContradict(item, one)) ? [] : [item];
		const group = item as Record<string, unknown>;
		const key = Array.isArray(group.any) ? "any" : Array.isArray(group.all) ? "all" : null;
		if (key === null) return [item];
		const kept = withoutContradicted(group[key] as unknown[], over);
		return kept.length === 0 ? [] : [{ [key]: kept }];
	});
}

/**
 * The question as it runs on a dashboard: its stored question, the
 * dashboard's layer and the tile's merged over it. The stored question is
 * not changed: this is a copy.
 */
export function overlay(
	question: QuestionJson,
	dashboard: Layer | undefined,
	tile: Layer | undefined,
): QuestionJson {
	const layer = mergeLayers(dashboard, tile);
	if (Object.keys(layer).length === 0) return question;
	if (WINDOW_ONLY.has(question.kind)) {
		// SQL and metrics take a dashboard's dates alone, as PostHog's metrics runner does (§5.28).
		if (!windowSet(layer)) return question;
		const { from, to } = layer.window ?? {};
		return {
			...structuredClone(question),
			window: { ...(from === undefined ? {} : { from }), ...(to === undefined ? {} : { to }) },
		};
	}
	const out: QuestionJson = structuredClone(question);
	const over = layer.filters ?? [];
	if (over.length > 0) {
		if (Array.isArray(out.filters)) out.filters = withoutContradicted(out.filters, over);
		for (const field of ["series", "steps"])
			if (Array.isArray(out[field]))
				out[field] = (out[field] as Array<Record<string, unknown>>).map((node) =>
					Array.isArray(node.filters)
						? { ...node, filters: withoutContradicted(node.filters, over) }
						: node,
				);
		out.filters = [...((out.filters as unknown[] | undefined) ?? []), ...over];
	}
	if (windowSet(layer)) {
		const { from, to } = layer.window ?? {};
		out.window = { ...(from === undefined ? {} : { from }), ...(to === undefined ? {} : { to }) };
	}
	if (breakdownSet(layer) && takes(out.kind, "breakdowns")) {
		for (const field of [...BREAKDOWN_FIELDS, "breakdown_path_cleaning"]) delete out[field];
		for (const field of BREAKDOWN_FIELDS)
			if (layer[field] !== undefined && takes(out.kind, field)) out[field] = layer[field];
	}
	if (layer.interval !== undefined && takes(out.kind, "interval") && out.interval !== "total")
		out.interval = layer.interval;
	if (layer.filter_test_accounts !== undefined)
		out.filter_test_accounts = layer.filter_test_accounts;
	return out;
}
