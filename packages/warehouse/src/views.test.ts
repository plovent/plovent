/**
 * The lineage graph's walks (API.md §5.37), held to PostHog's tests at
 * `938cae8f0d` (MIT): `products/data_modeling/backend/test/test_cycle_detection.py`
 * — an edge that would close a cycle refused, as `Edge.save` refuses one —
 * and `posthog/temporal/tests/data_modeling/test_execute_dag_workflow.py`'s
 * `TestDagExecutionLevels` and `TestDAGUtils`: Kahn's levels, and who is
 * upstream and downstream of whom. Edges are `source → target`: the target
 * reads the source.
 */

import { describe, expect, it } from "vitest";
import {
	closesCycle,
	CycleError,
	downstreamOf,
	type Edge,
	executionLevels,
	reach,
} from "./views.ts";

const edges = (...pairs: Array<[string, string]>): Edge[] =>
	pairs.map(([source, target]) => ({ source, target }));

describe("test_cycle_detection.py: LinkedListCycleDetectionTest", () => {
	const chain = Array.from({ length: 24 }, (_, i): [string, string] => [`ll_${i}`, `ll_${i + 1}`]);
	it.each([
		[0, 24, false],
		[0, 5, false],
		[0, 2, false],
		[0, 0, true],
		[1, 0, true],
		[5, 0, true],
		[24, 0, true],
	])("test_linked_list_dag [%i -> %i]", (source, target, cycles) => {
		expect(closesCycle(edges(...chain), `ll_${target}`, [`ll_${source}`])).toBe(cycles);
	});
});

describe("test_cycle_detection.py: TreeCycleDetectionTest", () => {
	const tree: Array<[string, string]> = [];
	for (let i = 0; i < 5; i++) {
		tree.push(["root", `c${i}`]);
		for (let j = 0; j < 5; j++) tree.push([`c${i}`, `c${i}_${j}`]);
	}
	it.each([
		["root", "c0_0", false],
		["root", "c2_0", false],
		["root", "c4_0", false],
		["c0", "c1_0", false],
		["c0", "c2_0", false],
		["c0", "c4_0", false],
		["c1_0", "c0", false],
		["c2_0", "c0", false],
		["c4_0", "c0", false],
		["c0", "c1", false],
		["c0", "c2", false],
		["c0", "c4", false],
		["c0_0", "c1_1", false],
		["c0_0", "c2_2", false],
		["c0_0", "c4_4", false],
		["root", "root", true],
		["c0", "root", true],
		["c2", "root", true],
		["c4", "root", true],
		["c0_0", "root", true],
		["c2_0", "root", true],
		["c4_0", "root", true],
		["c0_0", "c0", true],
		["c0_2", "c0", true],
		["c0_4", "c0", true],
	])("test_tree_like_dag [%s -> %s]", (source, target, cycles) => {
		expect(closesCycle(edges(...tree), target, [source])).toBe(cycles);
	});
});

describe("test_execute_dag_workflow.py: TestDagExecutionLevels", () => {
	it.each([
		[
			"linear_chain",
			["a", "b", "c"],
			[
				["a", "b"],
				["b", "c"],
			],
			[["a"], ["b"], ["c"]],
		],
		[
			"y_shape",
			["a", "b", "c", "d"],
			[
				["a", "c"],
				["b", "c"],
				["c", "d"],
			],
			[["a", "b"], ["c"], ["d"]],
		],
		[
			"diamond_shape",
			["a", "b", "c", "d"],
			[
				["a", "b"],
				["a", "c"],
				["b", "d"],
				["c", "d"],
			],
			[["a"], ["b", "c"], ["d"]],
		],
		["no_dependencies", ["a", "b", "c"], [], [["a", "b", "c"]]],
		["single_node", ["a"], [], [["a"]]],
		[
			"x_shape",
			["a", "b", "c", "d", "e"],
			[
				["a", "c"],
				["b", "c"],
				["c", "d"],
				["c", "e"],
			],
			[["a", "b"], ["c"], ["d", "e"]],
		],
	] as Array<[string, string[], Array<[string, string]>, string[][]]>)(
		"test_topological_sort [%s]",
		(_row, nodes, pairs, expected) => {
			const levels = executionLevels(nodes, edges(...pairs));
			expect(levels.length).toBe(expected.length);
			levels.forEach((level, i) => expect(new Set(level)).toEqual(new Set(expected[i])));
		},
	);

	it("test_raises_on_cycle", () => {
		expect(() =>
			executionLevels(["a", "b", "c"], edges(["a", "b"], ["b", "c"], ["c", "a"])),
		).toThrow(CycleError);
	});

	it("an empty run has no levels", () => {
		expect(executionLevels([], [])).toEqual([]);
	});
});

describe("test_execute_dag_workflow.py: TestDAGUtils", () => {
	/** PostHog's `_get_edge_lookup`: each target's direct sources. */
	const upstream = (pairs: Array<[string, string]>) => {
		const all = edges(...pairs);
		const targets = [...new Set(pairs.map(([, target]) => target))];
		return Object.fromEntries(targets.map((target) => [target, reach(all, [target], "up", 1)]));
	};
	/** `_get_dependent_lookup`: each source's direct targets. */
	const dependents = (pairs: Array<[string, string]>) => {
		const all = edges(...pairs);
		const sources = [...new Set(pairs.map(([source]) => source))];
		return Object.fromEntries(sources.map((source) => [source, reach(all, [source], "down", 1)]));
	};

	it.each([
		[
			"single_source_multiple_targets",
			[
				["a", "b"],
				["a", "c"],
			],
			{ b: new Set(["a"]), c: new Set(["a"]) },
		],
		[
			"multiple_sources_single_target",
			[
				["a", "c"],
				["b", "c"],
			],
			{ c: new Set(["a", "b"]) },
		],
		["empty_edges", [], {}],
		[
			"linear_chain",
			[
				["a", "b"],
				["b", "c"],
				["c", "d"],
			],
			{ b: new Set(["a"]), c: new Set(["b"]), d: new Set(["c"]) },
		],
	] as Array<[string, Array<[string, string]>, Record<string, Set<string>>]>)(
		"test_edge_lookup [%s]",
		(_row, pairs, expected) => {
			expect(upstream(pairs)).toEqual(expected);
		},
	);

	it.each([
		[
			"single_source_multiple_targets",
			[
				["a", "b"],
				["a", "c"],
			],
			{ a: new Set(["b", "c"]) },
		],
		[
			"multiple_sources_single_target",
			[
				["a", "c"],
				["b", "c"],
			],
			{ a: new Set(["c"]), b: new Set(["c"]) },
		],
		["empty_edges", [], {}],
		[
			"linear_chain",
			[
				["a", "b"],
				["b", "c"],
				["c", "d"],
			],
			{ a: new Set(["b"]), b: new Set(["c"]), c: new Set(["d"]) },
		],
	] as Array<[string, Array<[string, string]>, Record<string, Set<string>>]>)(
		"test_dependent_lookup [%s]",
		(_row, pairs, expected) => {
			expect(dependents(pairs)).toEqual(expected);
		},
	);

	const down = (pairs: Array<[string, string]>) =>
		Object.fromEntries(downstreamOf(edges(...pairs)));

	it.each([
		[
			"linear_chain",
			[
				["a", "b"],
				["b", "c"],
				["c", "d"],
			],
			{ a: ["b", "c", "d"], b: ["c", "d"], c: ["d"], d: [] },
		],
		[
			"fork",
			[
				["a", "b"],
				["a", "c"],
			],
			{ a: ["b", "c"], b: [], c: [] },
		],
		[
			"join",
			[
				["a", "c"],
				["b", "c"],
			],
			{ a: ["c"], b: ["c"], c: [] },
		],
		[
			"diamond",
			[
				["a", "b"],
				["a", "c"],
				["b", "d"],
				["c", "d"],
			],
			{ a: ["b", "c", "d"], b: ["d"], c: ["d"], d: [] },
		],
		["empty_edges", [], {}],
	] as Array<[string, Array<[string, string]>, Record<string, string[]>]>)(
		"test_downstream_lookup [%s]",
		(_row, pairs, expected) => {
			expect(down(pairs)).toEqual(
				Object.fromEntries(Object.entries(expected).map(([k, v]) => [k, new Set(v)])),
			);
		},
	);

	it("test_downstream_lookup_shared_paths", () => {
		expect(
			down([
				["a", "c"],
				["b", "c"],
				["b", "d"],
				["c", "e"],
				["d", "e"],
			]),
		).toEqual({
			a: new Set(["c", "e"]),
			b: new Set(["c", "d", "e"]),
			c: new Set(["e"]),
			d: new Set(["e"]),
			e: new Set(),
		});
	});

	it("test_downstream_lookup_multiple_roots", () => {
		expect(
			down([
				["a", "d"],
				["b", "d"],
				["c", "e"],
				["d", "f"],
				["e", "f"],
			]),
		).toEqual({
			a: new Set(["d", "f"]),
			b: new Set(["d", "f"]),
			c: new Set(["e", "f"]),
			d: new Set(["f"]),
			e: new Set(["f"]),
			f: new Set(),
		});
	});
});
