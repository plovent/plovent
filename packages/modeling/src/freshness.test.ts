/**
 * PostHog's tests of freshness (`products/data_modeling/backend/test/
 * test_freshness.py` at `938cae8f0d`, MIT), case by case: effective
 * cadences, validation and its refusals, target bounds and their blame,
 * bounds folded across graphs, drift, clamping, and floors and ceilings in
 * one pass. `TestNormalizeSeedTarget` is left out with the function it
 * tests. Then Plovent's own: each refusal's exact words.
 */

import { describe, expect, it } from "vitest";
import {
	allConsumerCeilings,
	allSourceFloors,
	clampToSourceFloor,
	computeEffectiveCadences,
	computeTargetBounds,
	type Edge,
	formatCadence,
	humanizeCadence,
	type InvalidTarget,
	findInvalidTargets,
	intersectTargetBounds,
	isSatisfiable,
	SCHEDULABLE_BUCKETS,
	STREAMING,
	type TargetOption,
	UnsatisfiableFrequencyError,
	UnsupportedFrequencyTargetError,
	validateDeclaredTarget,
} from "./freshness.ts";
// The sources' own frequencies, which the buckets must each be one of.
import { secondsToSyncFrequency, syncFrequencyToSeconds } from "../../warehouse/src/schedule.ts";

const M5 = 5 * 60;
const M15 = 15 * 60;
const M45 = 45 * 60;
const H1 = 3600;
const H6 = 6 * H1;
const H12 = 12 * H1;
const DAY = 24 * H1;
const DAY30 = 30 * DAY;
const DAY45 = 45 * DAY;

const map = <V>(entries: Record<string, V>): Map<string, V> => new Map(Object.entries(entries));
const set = (...ids: string[]): Set<string> => new Set(ids);

describe("TestComputeEffectiveCadences", () => {
	it.each<[string, Set<string>, Edge[], Record<string, number>, Record<string, number | null>]>([
		// chain src->a->b: a with no target inherits b's target
		[
			"chain_inherits",
			set("a", "b"),
			[
				["src", "a"],
				["a", "b"],
			],
			{ b: H1 },
			{ a: H1, b: H1 },
		],
		// diamond: shared parent mA takes the tightest of its two consumers
		[
			"diamond_takes_tightest_child",
			set("mA", "epA", "epB"),
			[
				["src", "mA"],
				["mA", "epA"],
				["mA", "epB"],
			],
			{ epA: H1, epB: M15 },
			{ mA: M15, epA: H1, epB: M15 },
		],
		// own target tighter than children wins (you may be more frequent than consumers need)
		[
			"own_target_tighter_than_children",
			set("mA", "epA", "epB"),
			[
				["mA", "epA"],
				["mA", "epB"],
			],
			{ mA: M5, epA: H1, epB: M15 },
			{ mA: M5, epA: H1, epB: M15 },
		],
		// transitive demand propagates past an intermediate node with no target
		[
			"transitive_two_levels",
			set("a", "b", "c", "d"),
			[
				["src", "a"],
				["a", "b"],
				["b", "c"],
				["b", "d"],
			],
			{ c: M15, d: H1 },
			{ a: M15, b: M15, c: M15, d: H1 },
		],
		// a leaf with no target and no consumers is unscheduled; its None must not poison the parent
		["unscheduled_leaf_is_none", set("a", "b"), [["a", "b"]], { a: H1 }, { a: H1, b: null }],
	])("test_effective_cadence %s", (_name, nodes, edges, targets, expected) => {
		expect(computeEffectiveCadences({ nodes, edges, declaredTargets: map(targets) })).toEqual(
			map(expected),
		);
	});

	it("test_deep_chain_does_not_overflow", () => {
		// prod DAGs can chain far past Python's recursion limit; propagation must stay iterative
		const depth = 5000;
		const nodes = new Set(Array.from({ length: depth }, (_, i) => `n${i}`));
		const edges: Edge[] = Array.from({ length: depth - 1 }, (_, i) => [`n${i}`, `n${i + 1}`]);
		const result = computeEffectiveCadences({
			nodes,
			edges,
			declaredTargets: map({ [`n${depth - 1}`]: H1 }),
		});
		expect(result.get("n0")).toEqual(H1);
	});

	it("test_cycle_raises_instead_of_hanging", () => {
		// corrupt graphs exist in prod; a cycle must fail loud, not loop or overflow
		expect(() =>
			computeEffectiveCadences({
				nodes: set("a", "b"),
				edges: [
					["a", "b"],
					["b", "a"],
				],
				declaredTargets: map({ a: H1 }),
			}),
		).toThrow(/cycle/);
	});
});

describe("TestValidateFrequencyTarget", () => {
	it.each<
		[string, string, number, Edge[], Record<string, number>, Record<string, number>, boolean]
	>([
		// in range against a streamed source -> ok
		[
			"streamed_15min_ok",
			"a",
			M15,
			[
				["src", "a"],
				["a", "ep"],
			],
			{ ep: M15 },
			{ src: STREAMING },
			true,
		],
		// fresher than an imported source can deliver -> rejected
		["below_imported_floor", "a", M15, [["src", "a"]], {}, { src: H6 }, false],
		// staler than a downstream consumer needs -> rejected
		["above_descendant_ceiling", "a", DAY, [["a", "ep"]], { ep: M15 }, {}, false],
		// exactly on an imported floor -> ok
		["on_imported_floor_ok", "a", H6, [["src", "a"]], {}, { src: H6 }, true],
		// exactly on a descendant ceiling -> ok (bounds are inclusive at both ends)
		["on_descendant_ceiling_ok", "a", M15, [["a", "ep"]], { ep: M15 }, {}, true],
		// floor 6h > ceiling 15min: no target is accepted, at either end of the range
		[
			"unsatisfiable_rejects_floor_end",
			"a",
			H6,
			[
				["src", "a"],
				["a", "ep"],
			],
			{ ep: M15 },
			{ src: H6 },
			false,
		],
		[
			"unsatisfiable_rejects_ceiling_end",
			"a",
			M15,
			[
				["src", "a"],
				["a", "ep"],
			],
			{ ep: M15 },
			{ src: H6 },
			false,
		],
	])("test_validate %s", (_name, nodeId, target, edges, targets, sourceIntervals, ok) => {
		const validate = () =>
			validateDeclaredTarget({
				nodeId,
				target,
				edges,
				declaredTargets: map(targets),
				sourceIntervals: map(sourceIntervals),
			});
		if (ok) validate();
		else expect(validate).toThrow(UnsatisfiableFrequencyError);
	});

	it.each([
		// 45min would silently degrade to hourly in the spec builder
		["non_divisor_of_hour", 45 * 60],
		// sub-minute would crash the spec builder with a zero-division
		["sub_minute", 30],
	])("test_non_bucket_target_is_rejected %s", (_name, target) => {
		expect(() =>
			validateDeclaredTarget({
				nodeId: "a",
				target,
				edges: [],
				declaredTargets: new Map(),
				sourceIntervals: new Map(),
			}),
		).toThrow(UnsupportedFrequencyTargetError);
	});

	it.each<[string, number, Edge[], Record<string, number>, Record<string, number>, string]>([
		// rejected on the ceiling: the message must name the consumer's demand, not just the refusal
		["ceiling", DAY, [["a", "ep"]], { ep: M15 }, {}, "15 minutes"],
		// rejected on the floor: the message must name what the sources can actually deliver
		["floor", M15, [["src", "a"]], {}, { src: H6 }, "6 hours"],
	])(
		"test_rejection_names_the_frequency_to_pick_instead %s",
		(_name, target, edges, targets, sourceIntervals, expected) => {
			const message = refusal(() =>
				validateDeclaredTarget({
					nodeId: "a",
					target,
					edges,
					declaredTargets: map(targets),
					sourceIntervals: map(sourceIntervals),
				}),
			);
			expect(message).toContain(expected);
			// A direction promises cadences the picker may not offer: nothing is faster than a 15min
			// ceiling, and nothing is slower than a 30day floor.
			expect(message).not.toContain("or faster");
			expect(message).not.toContain("or slower");
		},
	);

	it("test_crossed_bounds_name_both_sides_and_suggest_no_cadence", () => {
		// 6h source under a 15min endpoint: every cadence is illegal, so a "pick X instead"
		// here would name a value the picker cannot offer.
		const message = refusal(() =>
			validateDeclaredTarget({
				nodeId: "a",
				target: H6,
				edges: [
					["src", "a"],
					["a", "ep"],
				],
				declaredTargets: map({ ep: M15 }),
				sourceIntervals: map({ src: H6 }),
				names: map({ src: "stripe_invoices", ep: "daily_revenue" }),
			}),
		);
		expect(message).toContain("stripe_invoices");
		expect(message).toContain("daily_revenue");
		expect(message).not.toContain("Pick ");
	});

	// sources sync this fast, model tiers do not run this fast
	it.each([
		["one_minute", 60],
		["five_minutes", M5],
	])(
		"test_sub_15min_target_is_refused_even_when_the_source_delivers_that_fast %s",
		(_name, target) => {
			expect(() =>
				validateDeclaredTarget({
					nodeId: "a",
					target,
					edges: [["src", "a"]],
					declaredTargets: new Map(),
					sourceIntervals: map({ src: target }),
				}),
			).toThrow(UnsupportedFrequencyTargetError);
		},
	);

	it("test_supported_targets_are_canonical_sync_frequency_buckets", () => {
		// Plovent's sources' frequencies are packages/warehouse's, PostHog's warehouse_sources'
		for (const interval of SCHEDULABLE_BUCKETS) {
			const label = secondsToSyncFrequency(interval);
			expect(label, `${interval} is not a canonical sync-frequency bucket`).not.toBeNull();
			expect(syncFrequencyToSeconds(label as string)).toEqual(interval);
		}
	});
});

describe("TestComputeTargetBounds", () => {
	// src syncs every 6h, and endpoint `ep` downstream refreshes every 12h,
	// so only 6h and 12h are legal for `a` — every other cadence is withheld by one side or the other.
	const EDGES: Edge[] = [
		["src", "a"],
		["a", "ep"],
	];
	const TARGETS = map({ ep: H12 });
	const INTERVALS = map({ src: H6 });

	const options = (overrides: {
		nodeId?: string;
		edges?: Edge[];
		declaredTargets?: Map<string, number>;
		sourceIntervals?: Map<string, number>;
	}) => {
		const bounds = computeTargetBounds({
			nodeId: overrides.nodeId ?? "a",
			edges: overrides.edges ?? EDGES,
			declaredTargets: overrides.declaredTargets ?? TARGETS,
			sourceIntervals: overrides.sourceIntervals ?? INTERVALS,
		});
		return { bounds, options: byValue(bounds.options) };
	};

	it.each<[string, number, string | null, string | null]>([
		["below_floor", M15, "source", "src"],
		["at_floor", H6, null, null],
		["at_ceiling", H12, null, null],
		["above_ceiling", DAY, "consumer", "ep"],
	])(
		"test_each_option_carries_the_node_that_withholds_it %s",
		(_name, value, blockedBy, blocker) => {
			const option = options({}).options.get(value) as TargetOption;
			expect(option.allowed).toEqual(blockedBy === null);
			expect(option.blockedBy).toEqual(blockedBy);
			expect(option.blocker).toEqual(blocker);
		},
	);

	it("test_blame_names_the_originating_source_not_the_nearest_parent", () => {
		const { bounds } = options({
			nodeId: "c",
			edges: [
				["src", "a"],
				["a", "b"],
				["b", "c"],
			],
			declaredTargets: new Map(),
		});
		expect(bounds.floor).not.toBeNull();
		expect(bounds.floor?.blocker).toEqual("src");
	});

	// a 5min source delivers faster than any tier runs, so it blocks nothing and needs no explaining
	it("test_a_source_faster_than_every_cadence_sets_no_visible_floor", () => {
		const result = options({ declaredTargets: new Map(), sourceIntervals: map({ src: M5 }) });
		expect(result.bounds.floor).toBeNull();
		expect([...result.options.values()].every((option) => option.allowed)).toBe(true);
	});

	it("test_crossed_bounds_leave_nothing_pickable", () => {
		const { bounds } = options({ declaredTargets: map({ ep: M15 }) });
		expect(isSatisfiable(bounds)).toBe(false);
	});
});

describe("TestIntersectTargetBounds", () => {
	// the same saved query has a node in two DAGs: one bounded by a 6h source, the other by a
	// 12h consumer. The save path validates against both, so the picker has to as well.
	type OneDag = [Edge[], Map<string, number>, Map<string, number>];
	const fold = (...perDag: OneDag[]) => {
		const bounds = intersectTargetBounds(
			perDag.map(([edges, declaredTargets, sourceIntervals]) =>
				computeTargetBounds({ nodeId: "a", edges, declaredTargets, sourceIntervals }),
			),
		);
		return { bounds, options: byValue(bounds.options) };
	};

	const SLOW_SOURCE: OneDag = [[["src", "a"]], new Map(), map({ src: H6 })];
	const FAST_CONSUMER: OneDag = [[["a", "ep"]], map({ ep: H12 }), new Map()];

	it("test_the_tightest_bound_from_any_dag_wins", () => {
		const { bounds, options } = fold(SLOW_SOURCE, FAST_CONSUMER);
		expect(options.get(M15)?.allowed).toBe(false);
		expect(options.get(DAY)?.allowed).toBe(false);
		expect(bounds.options.filter((option) => option.allowed).map((option) => option.value)).toEqual(
			[H6, H12],
		);
	});

	it("test_each_side_keeps_the_blame_from_the_dag_that_set_it", () => {
		const { bounds } = fold(SLOW_SOURCE, FAST_CONSUMER);
		expect(bounds.floor).not.toBeNull();
		expect(bounds.ceiling).not.toBeNull();
		expect([bounds.floor?.blocker, bounds.ceiling?.blocker]).toEqual(["src", "ep"]);
	});

	it("test_a_dag_that_blocks_nothing_widens_nothing", () => {
		// an unbounded second node must not re-open what the first DAG withholds
		const { bounds, options } = fold(SLOW_SOURCE, [
			[["free", "a"]],
			new Map(),
			map({ free: STREAMING }),
		]);
		expect(bounds.floor).not.toBeNull();
		expect(bounds.floor?.blocker).toEqual("src");
		expect(options.get(M15)?.allowed).toBe(false);
	});

	it("test_no_bounds_anywhere_allows_everything", () => {
		const { bounds, options } = fold([[["free", "a"]], new Map(), map({ free: STREAMING })]);
		expect(bounds.floor).toBeNull();
		expect(bounds.ceiling).toBeNull();
		expect([...options.values()].every((option) => option.allowed)).toBe(true);
	});
});

describe("TestFindInvalidTargets", () => {
	it.each<[string, Edge[], Record<string, number>, Record<string, number>, InvalidTarget[]]>([
		// descendant's 15min target lowers the ancestor's ceiling below its declared 6h
		[
			"ancestor_invalidated_by_descendant_target",
			[
				["src", "a"],
				["a", "ep"],
			],
			{ a: H6, ep: M15 },
			{ src: STREAMING },
			[{ nodeId: "a", declared: H6, sourceFloor: STREAMING, consumerCeiling: M15 }],
		],
		// a source slowing down (6h import) pushes the floor above an existing 15min target
		[
			"target_below_drifted_source_floor",
			[["src", "a"]],
			{ a: M15 },
			{ src: H6 },
			[{ nodeId: "a", declared: M15, sourceFloor: H6, consumerCeiling: null }],
		],
		// everything within bounds -> nothing flagged
		[
			"all_valid",
			[
				["src", "a"],
				["a", "ep"],
			],
			{ a: M15, ep: M15 },
			{ src: STREAMING },
			[],
		],
	])("test_find_invalid_targets %s", (_name, edges, targets, sourceIntervals, expected) => {
		expect(
			findInvalidTargets({
				edges,
				declaredTargets: map(targets),
				sourceIntervals: map(sourceIntervals),
			}),
		).toEqual(expected);
	});
});

describe("TestClampToSourceFloor", () => {
	it.each<
		[
			string,
			Record<string, number | null>,
			Record<string, number>,
			Record<string, number | null>,
			number | null,
		]
	>([
		// finer than the 6h floor -> coarsened to the floor bucket
		["finer_than_floor", { a: M15 }, { src: H6 }, { a: H6 }, H6],
		// floor is not a bucket (45min) -> clamp up to the nearest bucket (1h), never finer
		["non_bucket_floor_rounds_up", { a: M15 }, { src: M45 }, { a: H1 }, H1],
		// a rogue source floor coarser than every bucket clamps to the coarsest (30day),
		// never crashes: the interval column is an unconstrained DurationField
		["floor_beyond_coarsest_clamps_to_coarsest", { a: M15 }, { src: DAY45 }, { a: DAY30 }, DAY30],
		// already at the floor -> untouched
		["at_floor", { a: H6 }, { src: H6 }, { a: H6 }, null],
		// coarser than the floor -> untouched
		["coarser_than_floor", { a: DAY }, { src: H6 }, { a: DAY }, null],
		// streamed source imposes no floor -> never clamped
		["streamed_source", { a: M15 }, { src: STREAMING }, { a: M15 }, null],
		// unscheduled stays unscheduled
		["unscheduled_untouched", { a: null }, { src: H6 }, { a: null }, null],
	])("test_clamp %s", (_name, effective, sourceIntervals, expectedCadences, expectedClampedTo) => {
		const { clamped, changes } = clampToSourceFloor(map(effective), {
			edges: [["src", "a"]],
			sourceIntervals: map(sourceIntervals),
		});
		expect(clamped).toEqual(map(expectedCadences));
		if (expectedClampedTo === null) {
			expect(changes).toEqual([]);
		} else {
			expect(changes).toHaveLength(1);
			expect(changes[0]?.nodeId).toEqual("a");
			expect(changes[0]?.demanded).toEqual(effective.a);
			expect(changes[0]?.sourceFloor).toEqual(sourceIntervals.src);
			expect(changes[0]?.clampedTo).toEqual(expectedClampedTo);
		}
	});
});

describe("TestBatchBounds", () => {
	it.each<[string, Edge[], Record<string, number>, string, number]>([
		// chain src->a->b: the 6h source floors every descendant
		[
			"chain_floors_descendants",
			[
				["src", "a"],
				["a", "b"],
			],
			{ src: H6 },
			"b",
			H6,
		],
		// fan-in of two sources: the join's output changes whenever any input changes,
		// so it follows its freshest input, not its slowest
		[
			"fan_in_takes_freshest_source",
			[
				["srcA", "m"],
				["srcB", "m"],
			],
			{ srcA: H6, srcB: DAY },
			"m",
			H6,
		],
		// a streaming input (events) removes the floor entirely, however slow the other input
		[
			"streaming_input_removes_floor",
			[
				["srcA", "m"],
				["srcB", "m"],
			],
			{ srcA: STREAMING, srcB: DAY },
			"m",
			STREAMING,
		],
		// pure slow lineage keeps its floor even when a sibling branch is fast
		[
			"slow_only_branch_keeps_floor",
			[
				["srcSlow", "a"],
				["srcFast", "b"],
				["a", "c"],
				["b", "c"],
			],
			{ srcSlow: DAY, srcFast: H6 },
			"a",
			DAY,
		],
		// ...while the join of both branches follows the fast one
		[
			"join_follows_fastest_branch",
			[
				["srcSlow", "a"],
				["srcFast", "b"],
				["a", "c"],
				["b", "c"],
			],
			{ srcSlow: DAY, srcFast: H6 },
			"c",
			H6,
		],
		// no ancestor source -> no floor
		["no_source_is_streaming", [["a", "b"]], {}, "b", STREAMING],
	])("test_source_floors %s", (_name, edges, sourceIntervals, nodeId, expected) => {
		expect(allSourceFloors(edges, map(sourceIntervals)).get(nodeId) ?? STREAMING).toEqual(expected);
	});

	it.each<[string, Edge[], Record<string, number>, string, number | null]>([
		// a takes the tightest of its two consumers
		[
			"tightest_consumer",
			[
				["a", "epA"],
				["a", "epB"],
			],
			{ epA: H1, epB: M15 },
			"a",
			M15,
		],
		// transitive: demand propagates up past an untargeted intermediate
		[
			"transitive_demand",
			[
				["a", "b"],
				["b", "c"],
			],
			{ c: H1 },
			"a",
			H1,
		],
		// no descendant declares a target -> no ceiling
		["no_descendant_target", [["a", "b"]], {}, "a", null],
	])("test_consumer_ceilings %s", (_name, edges, declaredTargets, nodeId, expected) => {
		expect(allConsumerCeilings(edges, map(declaredTargets)).get(nodeId) ?? null).toEqual(expected);
	});
});

describe("Plovent: the refusals' words", () => {
	const chain: Edge[] = [
		["src", "a"],
		["a", "ep"],
	];

	it("lists every bucket when the target is none of them", () => {
		expect(
			refusal(() =>
				validateDeclaredTarget({
					nodeId: "a",
					target: M45,
					edges: [],
					declaredTargets: new Map(),
					sourceIntervals: new Map(),
				}),
			),
		).toBe(
			"Can't refresh every 45 minutes. Pick one of: 15min, 30min, 1hour, 6hour, 12hour, 1day, 7day, 30day.",
		);
	});

	it("names the slow source and the finest cadence it allows", () => {
		expect(
			refusal(() =>
				validateDeclaredTarget({
					nodeId: "a",
					target: M15,
					edges: chain,
					declaredTargets: new Map(),
					sourceIntervals: map({ src: H6 }),
					names: map({ src: "stripe_invoices" }),
				}),
			),
		).toBe(
			"Can't refresh every 15 minutes: stripe_invoices only syncs every 6 hours. Pick 6 hours instead.",
		);
	});

	it("names what reads it, generically when it may not be named, and the coarsest cadence allowed", () => {
		expect(
			refusal(() =>
				validateDeclaredTarget({
					nodeId: "a",
					target: DAY,
					edges: chain,
					declaredTargets: map({ ep: H6 }),
					sourceIntervals: new Map(),
				}),
			),
		).toBe(
			"Can't refresh every 1 day: a view or endpoint built on this one refreshes every 6 hours. Pick 6 hours instead.",
		);
	});

	it.each<[string, Record<string, number>, Record<string, number>, string]>([
		[
			"crossed",
			{ ep: M15 },
			{ src: H6 },
			"No cadence works here: an upstream source only syncs every 6 hours, but a view or endpoint built on this one refreshes every 15 minutes. Slow down a view or endpoint built on this one or speed up an upstream source.",
		],
		[
			"source slower than every bucket",
			{},
			{ src: DAY45 },
			"No cadence works here: an upstream source only syncs every 45 days, less often than anything this can refresh at. Speed up an upstream source first.",
		],
	])("says why nothing works: %s", (_name, targets, intervals, expected) => {
		expect(
			refusal(() =>
				validateDeclaredTarget({
					nodeId: "a",
					target: H6,
					edges: chain,
					declaredTargets: map(targets),
					sourceIntervals: map(intervals),
				}),
			),
		).toBe(expected);
	});

	it.each<[number, string, string]>([
		[M15, "15min", "15 minutes"],
		[H1, "1hour", "1 hour"],
		[DAY, "1day", "1 day"],
		[7 * DAY, "7day", "7 days"],
		[90, "0:01:30", "0:01:30"],
		[-30, "-1 day, 23:59:30", "-1 day, 23:59:30"],
	])("formats %d seconds as %s and %s", (seconds, formatted, humanized) => {
		expect(formatCadence(seconds)).toBe(formatted);
		expect(humanizeCadence(seconds)).toBe(humanized);
	});

	it("names the nodes of a cycle as Python lists them", () => {
		expect(() =>
			computeEffectiveCadences({
				nodes: set("b", "a"),
				edges: [
					["a", "b"],
					["b", "a"],
				],
				declaredTargets: new Map(),
			}),
		).toThrow("cycle detected in DAG; unresolved nodes: ['a', 'b']");
	});
});

describe("Plovent: bounds tied, unseen and folded", () => {
	it("blames the first by id of sources equally slow, whatever the order of the edges", () => {
		const edges: Edge[] = [
			["srcB", "m"],
			["srcA", "m"],
		];
		const bounds = computeTargetBounds({
			nodeId: "m",
			edges,
			declaredTargets: new Map(),
			sourceIntervals: map({ srcB: H6, srcA: H6 }),
		});
		expect(bounds.floor).toEqual({ value: H6, blocker: "srcA" });
	});

	it("reports no ceiling when the consumer is as slow as the slowest bucket", () => {
		const bounds = computeTargetBounds({
			nodeId: "a",
			edges: [["a", "ep"]],
			declaredTargets: map({ ep: DAY30 }),
			sourceIntervals: new Map(),
		});
		expect(bounds.ceiling).toBeNull();
		expect(bounds.options.every((option) => option.allowed)).toBe(true);
	});

	it("folds to the coarsest floor and the finest ceiling", () => {
		const bounds = intersectTargetBounds(
			[
				{ source: "hourly", interval: H1, consumer: "daily", target: DAY },
				{ source: "slow", interval: H6, consumer: "twice_daily", target: H12 },
			].map(({ source, interval, consumer, target }) =>
				computeTargetBounds({
					nodeId: "a",
					edges: [
						[source, "a"],
						["a", consumer],
					],
					declaredTargets: map({ [consumer]: target }),
					sourceIntervals: map({ [source]: interval }),
				}),
			),
		);
		expect(bounds.floor).toEqual({ value: H6, blocker: "slow" });
		expect(bounds.ceiling).toEqual({ value: H12, blocker: "twice_daily" });
		expect(bounds.options.filter((option) => option.allowed).map((option) => option.value)).toEqual(
			[H6, H12],
		);
	});
});

function byValue(options: readonly TargetOption[]): Map<number, TargetOption> {
	return new Map(options.map((option) => [option.value, option]));
}

function refusal(call: () => void): string {
	try {
		call();
	} catch (error) {
		return (error as Error).message;
	}
	throw new Error("expected a refusal");
}
