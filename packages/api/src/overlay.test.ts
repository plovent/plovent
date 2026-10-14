/**
 * Dashboard filters laid over a saved question (`overlay.ts`), held to
 * PostHog's tests of the code it ports, at `6e7cc9f`:
 * `posthog/hogql_queries/utils/test/test_dashboard_filter_conflicts.py`,
 * `posthog/hogql_queries/test/test_merge_filters_by_priority.py`,
 * `posthog/hogql_queries/test/test_dashboard_filters_overrides.py`, and
 * `test_dashboard_with_query_insight_and_filters` of
 * `products/product_analytics/backend/models/test/test_insight_model.py`.
 * Each test is named after PostHog's, a parameterized one's rows as pytest
 * names them; their filters are this API's, which are PostHog's but for
 * names: `window` for `date_from` and `date_to`, `filters` for `properties`,
 * `breakdowns` for `breakdown_filter`, `filter_test_accounts`, `{"all": …}`
 * and `{"any": …}` groups for `PropertyGroupFilter`s.
 *
 * Left out: `explicitDate` and `filter_override_context` (what was
 * overridden, which this API does not report), keys that are not text and
 * `OR` groups in a layer (the API refuses both before a layer is stored:
 * `dashboards.node.test.ts`), and warehouse series.
 */

import { describe, expect, it } from "vitest";
import {
	filtersContradict,
	flattenFilters,
	type Layer,
	mergeLayers,
	type OverlayFilter,
	overlay,
	type QuestionJson,
} from "./overlay.ts";

const event = (key: string, operator: string | undefined, value?: unknown): OverlayFilter => ({
	key,
	type: "event",
	...(operator === undefined ? {} : { operator }),
	...(value === undefined ? {} : { value }),
});

describe("test_dashboard_filter_conflicts.py: TestFiltersContradict", () => {
	const cases: Array<[string, unknown, unknown, boolean]> = [
		[
			"same exact value is compatible",
			event("k", "exact", ["a"]),
			event("k", "exact", ["a"]),
			false,
		],
		[
			"disjoint exact values contradict",
			event("k", "exact", ["a"]),
			event("k", "exact", ["b"]),
			true,
		],
		[
			"overlapping exact values are compatible",
			event("k", "exact", ["a", "b"]),
			event("k", "exact", ["b", "c"]),
			false,
		],
		[
			"exact contradicts is_not on the same value",
			event("k", "exact", ["a"]),
			event("k", "is_not", ["a"]),
			true,
		],
		[
			"exact and is_not on different values are compatible",
			event("k", "exact", ["a"]),
			event("k", "is_not", ["b"]),
			false,
		],
		["exact and is_set stack", event("k", "exact", ["a"]), event("k", "is_set"), false],
		["exact contradicts is_not_set", event("k", "exact", ["a"]), event("k", "is_not_set"), true],
		[
			"is_not and is_not_set are compatible (negation matches unset)",
			event("k", "is_not", ["a"]),
			event("k", "is_not_set"),
			false,
		],
		[
			"different keys never contradict",
			event("a", "exact", ["x"]),
			event("b", "exact", ["y"]),
			false,
		],
		[
			"same key on different group types does not contradict",
			{ key: "name", type: "group", group_type_index: 0, operator: "exact", value: ["x"] },
			{ key: "name", type: "group", group_type_index: 1, operator: "exact", value: ["y"] },
			false,
		],
		[
			"cohort filters are never compared",
			{ key: "id", type: "cohort", operator: "exact", value: [1] },
			{ key: "id", type: "cohort", operator: "exact", value: [2] },
			false,
		],
		[
			"icontains contradicts not_icontains that excludes the needle",
			event("k", "icontains", ["Goog"]),
			event("k", "not_icontains", ["goog"]),
			true,
		],
		[
			"regex contradicts not_regex with the identical pattern",
			event("k", "regex", ["^a$"]),
			event("k", "not_regex", ["^a$"]),
			true,
		],
		[
			"starts_with contradicts not_starts_with that excludes its prefix",
			event("k", "starts_with", ["/docs/api"]),
			event("k", "not_starts_with", ["/Docs"]),
			true,
		],
		[
			"ends_with does not contradict not_ends_with with an unrelated suffix",
			event("k", "ends_with", ["@posthog.com"]),
			event("k", "not_ends_with", ["@gmail.com"]),
			false,
		],
		[
			"boolean and its lowercase string form are the same value",
			event("k", "exact", [true]),
			event("k", "is_not", ["true"]),
			true,
		],
		["non-dict values never contradict", event("k", "exact", ["a"]), "values", false],
	];
	for (const [name, a, b, expected] of cases) {
		it(`test_filters_contradict_${name.replaceAll(/[^a-z0-9]+/gi, "_")}`, () => {
			expect(filtersContradict(a as OverlayFilter, b as OverlayFilter)).toBe(expected);
			// Contradiction is symmetric.
			expect(filtersContradict(b as OverlayFilter, a as OverlayFilter)).toBe(expected);
		});
	}

	it("compares an expression's or a behavioral filter never, as PostHog its `hogql` (plovent's own)", () => {
		for (const type of ["sql", "behavioral"])
			expect(
				filtersContradict({ type, key: "x", value: "a" }, { type, key: "x", value: "b" }),
			).toBe(false);
	});
});

describe("test_merge_filters_by_priority.py: TestMergeFiltersByPriority", () => {
	for (const [name, dashboard, tile, expected] of [
		["both empty", undefined, undefined, {}],
		["only dashboard", { window: { from: "-30d" } }, undefined, { window: { from: "-30d" } }],
		["only tile", undefined, { window: { from: "-7d" } }, { window: { from: "-7d" } }],
		["empty tile keeps dashboard", { window: { from: "-30d" } }, {}, { window: { from: "-30d" } }],
	] as const) {
		it(`test_returns_single_layer_when_other_absent_${name.replaceAll(" ", "_")}`, () => {
			expect(mergeLayers(dashboard as Layer | undefined, tile as Layer | undefined)).toEqual(
				expected,
			);
		});
	}

	for (const [name, dashboardFta, tileFta] of [
		["tile forces test accounts on", false, true],
		// False is a meaningful override (force off), so it must beat a dashboard true too.
		["tile forces test accounts off", true, false],
	] as const) {
		it(`test_tile_scalar_fields_win_over_dashboard_${name.replaceAll(" ", "_")}`, () => {
			expect(
				mergeLayers(
					{ interval: "day", filter_test_accounts: dashboardFta },
					{ interval: "week", filter_test_accounts: tileFta },
				),
			).toEqual({ interval: "week", filter_test_accounts: tileFta });
		});
	}

	it("test_dashboard_scalar_kept_when_tile_leaves_it_unset", () => {
		const breakdowns = [{ type: "event", property: "$browser" }];
		const merged = mergeLayers({ interval: "day", filter_test_accounts: true }, { breakdowns });
		expect(merged.interval).toBe("day");
		expect(merged.filter_test_accounts).toBe(true);
		expect(merged.breakdowns).toEqual(breakdowns);
	});

	for (const [name, tile, expected] of [
		["no tile breakdown inherits dashboard breakdown", {}, [{ type: "event", property: "$os" }]],
		["empty tile breakdown clears dashboard breakdown", { breakdowns: [] }, []],
	] as const) {
		it(`test_tile_breakdown_null_inherits_empty_clears_${name.replaceAll(" ", "_")}`, () => {
			const merged = mergeLayers(
				{ breakdowns: [{ type: "event", property: "$os" }], breakdown_limit: 5 },
				{ ...tile, interval: "week" } as Layer,
			);
			expect(merged.breakdowns).toEqual(expected);
			// The breakdown is one unit: its limit goes with the dashboard's breakdowns.
			expect(merged.breakdown_limit).toBe(name.startsWith("empty") ? undefined : 5);
		});
	}

	it("test_properties_on_different_keys_are_and_combined_dashboard_first", () => {
		const dashboard = event("$country", undefined, "US");
		const tile = event("$browser", undefined, "Chrome");
		expect(mergeLayers({ filters: [dashboard] }, { filters: [tile] }).filters).toEqual([
			dashboard,
			tile,
		]);
	});

	it("test_tile_property_replaces_dashboard_property_when_they_contradict", () => {
		// Disjoint exact sets on the same key can never both match, so the tile wins outright rather than
		// AND-ing (which would zero out results).
		const dashboard = event("$browser", "exact", ["Chrome", "Safari"]);
		const tile = event("$browser", "exact", ["Firefox"]);
		expect(mergeLayers({ filters: [dashboard] }, { filters: [tile] }).filters).toEqual([tile]);
	});

	it("test_compatible_properties_on_same_key_stack_instead_of_replacing", () => {
		// `utm_source = google` and `utm_source is set` describe a valid combined set, so both apply.
		const dashboard = event("utm_source", "exact", ["google"]);
		const tile = event("utm_source", "is_set");
		expect(mergeLayers({ filters: [dashboard] }, { filters: [tile] }).filters).toEqual([
			dashboard,
			tile,
		]);
	});

	it("test_date_range_treated_as_a_unit_when_tile_sets_a_bound", () => {
		// The tile sets only `from`, so the dashboard's `to` must not leak through.
		expect(
			mergeLayers({ window: { from: "-30d", to: "-1d" } }, { window: { from: "-7d" } }).window,
		).toEqual({ from: "-7d" });
	});

	it("test_dashboard_date_range_kept_when_tile_has_no_dates", () => {
		expect(
			mergeLayers(
				{ window: { from: "-30d", to: "-1d" } },
				{ filters: [event("$browser", undefined, "Chrome")] },
			).window,
		).toEqual({ from: "-30d", to: "-1d" });
	});

	it("test_same_key_on_different_group_types_are_not_treated_as_the_same_filter", () => {
		const dashboard: OverlayFilter = {
			key: "name",
			value: "Acme",
			type: "group",
			group_type_index: 0,
		};
		const tile: OverlayFilter = { key: "name", value: "Beta", type: "group", group_type_index: 1 };
		expect(mergeLayers({ filters: [dashboard] }, { filters: [tile] }).filters).toEqual([
			dashboard,
			tile,
		]);
	});

	it("test_and_property_group_dicts_are_flattened_for_conflict_resolution", () => {
		const country = event("$country", undefined, "US");
		const chrome = event("$browser", "exact", ["Chrome"]);
		const firefox = event("$browser", "exact", ["Firefox"]);
		const merged = mergeLayers(
			{ filters: flattenFilters([{ all: [country, chrome] }]) },
			{ filters: flattenFilters([{ all: [firefox] }]) },
		);
		expect(merged.filters).toEqual([country, firefox]);
	});
});

describe("test_merge_filters_by_priority.py: TestDashboardFilterFromDict", () => {
	it("test_property_group_dict_is_flattened_instead_of_raising", () => {
		const chrome = event("$browser", undefined, "Chrome");
		expect(flattenFilters([{ all: [{ all: [chrome] }] }])).toEqual([chrome]);
	});
});

describe("test_merge_filters_by_priority.py: TestIgnoreDashboardFilters", () => {
	const DASHBOARD: Layer = {
		window: { from: "-30d" },
		filters: [event("$browser", undefined, "Chrome")],
		interval: "day",
		filter_test_accounts: true,
	};

	for (const [name, dashboard] of [
		["dashboard has filters", DASHBOARD],
		["dashboard empty", undefined],
	] as const) {
		it(`test_flag_drops_dashboard_layer_and_keeps_tile_values_${name.replaceAll(" ", "_")}`, () => {
			expect(
				mergeLayers(dashboard, { ignore_dashboard_filters: true, window: { from: "-7d" } }),
			).toEqual({ window: { from: "-7d" } });
		});
	}

	it("test_flag_only_tile_yields_empty_effective_filters", () => {
		expect(mergeLayers(DASHBOARD, { ignore_dashboard_filters: true })).toEqual({});
	});

	it("test_false_flag_merges_normally_and_is_stripped", () => {
		expect(
			mergeLayers(
				{ window: { from: "-30d" } },
				{ ignore_dashboard_filters: false, interval: "week" },
			),
		).toEqual({ window: { from: "-30d" }, interval: "week" });
	});

	for (const [name, tile, expected] of [
		["no tile override", undefined, { window: { from: "-30d" } }],
		["tile override present", { interval: "week" }, { window: { from: "-30d" }, interval: "week" }],
	] as const) {
		it(`test_flag_in_base_layer_is_stripped_without_dropping_the_layer_${name.replaceAll(" ", "_")}`, () => {
			const base: Layer = { ignore_dashboard_filters: true, window: { from: "-30d" } };
			expect(mergeLayers(base, tile as Layer | undefined)).toEqual(expected);
		});
	}
});

const trend = (fields: Record<string, unknown> = {}): QuestionJson => ({
	kind: "trend",
	series: [{ event: "$pageview" }],
	...fields,
});

describe("test_merge_filters_by_priority.py: TestRemoveQueryPropertiesOverriddenBy", () => {
	it("test_strips_insight_property_the_tile_contradicts", () => {
		const question = trend({
			filters: [event("$browser", undefined, "Chrome"), event("$country", undefined, "US")],
		});
		const tile = { filters: [event("$browser", undefined, "Firefox")] };
		expect(overlay(question, undefined, tile).filters).toEqual([
			event("$country", undefined, "US"),
			event("$browser", undefined, "Firefox"),
		]);
	});

	for (const [kind, field] of [
		["trend", "series"],
		["funnel", "steps"],
		["lifecycle", "series"],
	] as const) {
		it(`test_strips_contradicted_series_property_${kind}`, () => {
			const question: QuestionJson = {
				kind,
				[field]: [
					{
						event: "$pageview",
						filters: [event("$browser", undefined, "Chrome"), event("$country", undefined, "US")],
					},
				],
			};
			const over = { filters: [event("$browser", undefined, "Firefox")] };
			const laid = overlay(question, over, undefined);
			expect((laid[field] as Array<{ filters: unknown }>)[0]?.filters).toEqual([
				event("$country", undefined, "US"),
			]);
			expect(laid.filters).toEqual([event("$browser", undefined, "Firefox")]);
		});
	}

	it("test_keeps_insight_property_compatible_with_the_override", () => {
		// `utm_source = google` and `utm_source is set` combine into a valid set: the insight's is kept.
		const own = event("utm_source", "exact", "google");
		const over = event("utm_source", "is_set");
		expect(overlay(trend({ filters: [own] }), { filters: [over] }, undefined).filters).toEqual([
			own,
			over,
		]);
	});

	it("test_no_op_when_tile_has_no_properties", () => {
		const question = trend({ filters: [event("$browser", undefined, "Chrome")] });
		const laid = overlay(question, undefined, { window: { from: "-7d" } });
		expect(laid.filters).toEqual(question.filters);
		expect(laid.window).toEqual({ from: "-7d" });
	});

	it("test_prunes_matching_leaf_from_property_group", () => {
		const question = trend({
			filters: [
				{ all: [event("$browser", undefined, "Chrome"), event("$country", undefined, "US")] },
			],
		});
		const tile = { filters: [event("$browser", undefined, "Firefox")] };
		expect(overlay(question, undefined, tile).filters).toEqual([
			{ all: [event("$country", undefined, "US")] },
			event("$browser", undefined, "Firefox"),
		]);
	});

	it("test_prunes_matching_leaf_nested_three_levels_deep", () => {
		// AND[OR[AND[leaf]]]: the top list holds all of its filters, then `any`, then `all`.
		const question = trend({
			filters: [
				{
					any: [
						{ all: [event("$browser", undefined, "Chrome"), event("$country", undefined, "US")] },
					],
				},
			],
		});
		const tile = { filters: [event("$browser", undefined, "Firefox")] };
		expect(overlay(question, undefined, tile).filters).toEqual([
			{ any: [{ all: [event("$country", undefined, "US")] }] },
			event("$browser", undefined, "Firefox"),
		]);
	});

	it("drops a group the contradicted filter leaves empty (plovent's own: an empty group is not a question's)", () => {
		const question = trend({ filters: [{ any: [event("$browser", undefined, "Chrome")] }] });
		expect(
			overlay(question, { filters: [event("$browser", undefined, "Firefox")] }, undefined).filters,
		).toEqual([event("$browser", undefined, "Firefox")]);
	});

	it("leaves the saved question as it was (plovent's own: the overlay is a copy)", () => {
		const question = trend({
			filters: [event("$browser", undefined, "Chrome")],
			window: { from: "-7d" },
		});
		const before = structuredClone(question);
		overlay(
			question,
			{ window: { from: "-14d" }, filters: [event("$browser", undefined, "Firefox")] },
			undefined,
		);
		expect(question).toEqual(before);
	});
});

describe("test_dashboard_filters_overrides.py", () => {
	it("test_interval_override_written_onto_interval_supporting_query_trends (and funnel, stickiness, lifecycle)", () => {
		for (const kind of ["trend", "funnel", "stickiness", "lifecycle"])
			expect(overlay({ kind, interval: "day" }, { interval: "week" }, undefined).interval).toBe(
				"week",
			);
	});

	it("test_interval_override_silently_skipped_for_non_interval_query (retention's is its period; paths)", () => {
		for (const kind of ["retention", "paths", "web_overview"]) {
			const laid = overlay({ kind, interval: "month" }, { interval: "week" }, undefined);
			expect(laid.interval).toBe("month");
		}
		expect(overlay({ kind: "paths" }, { interval: "week" }, undefined)).not.toHaveProperty(
			"interval",
		);
	});

	it("never sets a trend's `total`, its display here, not its periods (plovent's own)", () => {
		expect(overlay(trend({ interval: "total" }), { interval: "week" }, undefined).interval).toBe(
			"total",
		);
	});

	it("test_absent_interval_leaves_query_interval_untouched_trends", () => {
		expect(
			overlay(trend({ interval: "day" }), { filter_test_accounts: true }, undefined).interval,
		).toBe("day");
	});

	for (const [name, question, layer, expected] of [
		["forces_on", trend(), { filter_test_accounts: true }, true],
		["forces_off", trend({ filter_test_accounts: true }), { filter_test_accounts: false }, false],
	] as const) {
		it(`test_test_accounts_override_${name}_trends`, () => {
			expect(overlay(question, layer, undefined).filter_test_accounts).toBe(expected);
		});
	}

	it("test_inherit_leaves_query_test_accounts_untouched_trends", () => {
		expect(
			overlay(trend({ filter_test_accounts: true }), { interval: "week" }, undefined)
				.filter_test_accounts,
		).toBe(true);
	});
});

describe("test_insight_model.py: test_dashboard_with_query_insight_and_filters (on a trend)", () => {
	const FIREFOX = event("$browser", "exact", ["Firefox"]);
	const CHROME = event("$browser", "exact", ["Chrome"]);
	const MAC = event("$os", "exact", ["Mac OS X"]);
	const cases: Array<[string, Record<string, unknown>, Layer, Record<string, unknown>]> = [
		[
			"query filters are equal when there are no dashboard filters",
			{ window: { from: "-14d", to: "-7d" } },
			{},
			{ window: { from: "-14d", to: "-7d" } },
		],
		[
			"dashboard filters are used when there are no query filters",
			{},
			{ window: { from: "-14d", to: "-7d" } },
			{ window: { from: "-14d", to: "-7d" } },
		],
		[
			"dashboard filters take priority",
			{ window: { from: "-2d", to: "-1d" } },
			{ window: { from: "-4d", to: "-3d" } },
			{ window: { from: "-4d", to: "-3d" } },
		],
		[
			"dashboard filters take priority, even if only one value is set, the other is set to None",
			{ window: { from: "-14d", to: "-7d" } },
			{ window: { from: "all" } },
			{ window: { from: "all" } },
		],
		["if no filters are set then none are outputted", {}, {}, {}],
		[
			"properties from the query are used when there are no dashboard properties",
			{ filters: [FIREFOX] },
			{},
			{ filters: [FIREFOX] },
		],
		[
			"properties from the dashboard are used when there are no query properties",
			{},
			{ filters: [CHROME] },
			{ filters: [CHROME] },
		],
		[
			// PostHog's case stacks Firefox and Chrome, a HogQL query's filters, which it does not strip; a
			// trend's it does (`test_dashboard_property_override_replaces_insight_on_same_key`), so here two
			// filters that can both hold stack, and two that cannot, the dashboard's wins.
			"properties are merged when set in both query and dashboard",
			{ filters: [FIREFOX] },
			{ filters: [MAC] },
			{ filters: [FIREFOX, MAC] },
		],
		[
			"properties on the same key that cannot both hold: the dashboard's (plovent's own row)",
			{ filters: [FIREFOX] },
			{ filters: [CHROME] },
			{ filters: [CHROME] },
		],
	];
	for (const [name, own, dashboard, expected] of cases) {
		it(`test that ${name}`, () => {
			const { kind: _kind, series: _series, ...laid } = overlay(trend(own), dashboard, undefined);
			expect(laid).toEqual(expected);
		});
	}
});

describe("breakdowns (plovent's own: PostHog's `test_dashboard_breakdown_filter_migration` and `test_funnel_breakdown_override` ask theirs)", () => {
	const BROWSER = [{ type: "event", property: "$browser" }];

	it("replaces a trend's, a funnel's and a retention's whole breakdown, `breakdown_path_cleaning` too", () => {
		const laid = overlay(
			trend({
				breakdowns: [{ type: "event", property: "$current_url" }],
				breakdown_limit: 3,
				breakdown_path_cleaning: true,
			}),
			{ breakdowns: BROWSER },
			undefined,
		);
		expect(laid.breakdowns).toEqual(BROWSER);
		expect(laid).not.toHaveProperty("breakdown_limit");
		expect(laid).not.toHaveProperty("breakdown_path_cleaning");
		for (const kind of ["funnel", "retention"])
			expect(
				overlay({ kind }, { breakdowns: BROWSER, breakdown_hide_other: true }, undefined),
			).toEqual({
				kind,
				breakdowns: BROWSER,
			});
	});

	it("leaves a kind without breakdowns as it is", () => {
		for (const kind of ["stickiness", "lifecycle", "paths", "web_stats"])
			expect(overlay({ kind }, { breakdowns: BROWSER }, undefined)).toEqual({ kind });
	});
});
