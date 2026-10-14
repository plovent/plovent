/**
 * The pure part of PostHog's tests of a graph's frequencies
 * (`products/data_modeling/backend/test/test_node_frequency.py` at
 * `938cae8f0d`, MIT): an anchor out of range refused; how each source
 * floors; a target propagating over a streamed source; a synced table's
 * floor refusing a finer target. Storing targets and anchors is the
 * warehouse object's, and seeding them is PostHog's first scheduler's.
 * Then plovent's own sources: `exchange_rate`, revenue views, the unknown.
 */

import { describe, expect, it } from "vitest";
import {
	allSourceFloors,
	computeEffectiveCadences,
	STREAMING,
	UnsatisfiableFrequencyError,
	validateDeclaredTarget,
} from "./freshness.ts";
import {
	buildFrequencyGraph,
	checkAnchorMinutes,
	type LineageSource,
	resolveSourceIntervals,
	viewTargetBounds,
} from "./node-frequency.ts";

const M15 = 15 * 60;
const H6 = 6 * 3600;
const DAY = 24 * 3600;

const EVENTS: LineageSource = { id: "posthog:events", name: "events", kind: "stream" };

function synced(
	name: string,
	syncFrequencySeconds: number | null,
	shouldSync = true,
): LineageSource {
	return { id: `table:${name}`, name, kind: "synced", syncFrequencySeconds, shouldSync };
}

describe("TestFrequencyTargetAccessors", () => {
	it.each([
		["negative", -1],
		["full_week", 10080],
	])("test_anchor_out_of_range_is_rejected %s", (_name, anchor) => {
		expect(() => checkAnchorMinutes(anchor)).toThrow(RangeError);
	});
});

describe("TestResolveSourceIntervals", () => {
	it("test_posthog_builtin_is_streaming_unflagged", () => {
		const { sourceIntervals, bestEffortSourceIds } = resolveSourceIntervals([EVENTS]);
		expect(sourceIntervals).toEqual(new Map([[EVENTS.id, STREAMING]]));
		expect(bestEffortSourceIds).toEqual(new Set());
	});

	it("test_unknown_origin_is_streaming_but_flagged", () => {
		const mystery: LineageSource = { id: "mystery", name: "mystery", kind: "unknown" };
		const { sourceIntervals, bestEffortSourceIds } = resolveSourceIntervals([mystery]);
		expect(sourceIntervals).toEqual(new Map([[mystery.id, STREAMING]]));
		expect(bestEffortSourceIds).toEqual(new Set([mystery.id]));
	});

	it("test_scheduled_import_uses_its_interval", () => {
		const source = synced("stripe_charges", H6);
		const { sourceIntervals, bestEffortSourceIds } = resolveSourceIntervals([source]);
		expect(sourceIntervals).toEqual(new Map([[source.id, H6]]));
		expect(bestEffortSourceIds).toEqual(new Set());
	});

	it.each<[string, number | null, boolean]>([
		["manual_never_synced", null, true],
		["paused_schema", H6, false],
	])("test_unscheduled_import_is_streaming_but_flagged %s", (_name, interval, shouldSync) => {
		const source = synced("stripe_charges", interval, shouldSync);
		const { sourceIntervals, bestEffortSourceIds } = resolveSourceIntervals([source]);
		expect(sourceIntervals).toEqual(new Map([[source.id, STREAMING]]));
		expect(bestEffortSourceIds).toEqual(new Set([source.id]));
	});
});

describe("TestBuildFrequencyGraph", () => {
	it("test_endpoint_target_propagates_to_matview_over_streamed_source", () => {
		const graph = buildFrequencyGraph({
			views: [
				{ id: "mv", name: "mv" },
				{ id: "ep", name: "ep", targetSeconds: M15 },
			],
			sources: [EVENTS],
			edges: [
				[EVENTS.id, "mv"],
				["mv", "ep"],
			],
		});
		const effective = computeEffectiveCadences(graph);

		expect(effective.get("mv")).toEqual(M15);
		const floor = allSourceFloors(graph.edges, graph.sourceIntervals).get("mv") ?? STREAMING;
		expect(floor).toEqual(STREAMING);
	});

	it("test_imported_source_floor_makes_a_tighter_descendant_unsatisfiable", () => {
		const source = synced("stripe_charges", H6);
		const graph = buildFrequencyGraph({
			views: [{ id: "mv", name: "mv" }],
			sources: [source],
			edges: [[source.id, "mv"]],
		});

		const floor = allSourceFloors(graph.edges, graph.sourceIntervals).get("mv") ?? STREAMING;
		expect(floor).toEqual(H6);
		expect(() =>
			validateDeclaredTarget({
				nodeId: "mv",
				target: M15,
				edges: graph.edges,
				declaredTargets: graph.declaredTargets,
				sourceIntervals: graph.sourceIntervals,
			}),
		).toThrow(UnsatisfiableFrequencyError);
	});
});

describe("plovent: its sources", () => {
	it("keeps an anchor anywhere in the week", () => {
		for (const anchor of [0, 1560, 10079]) expect(() => checkAnchorMinutes(anchor)).not.toThrow();
		expect(() => checkAnchorMinutes(1.5)).toThrow("anchor_minutes must be in [0, 10080), got 1.5");
	});

	it("floors what reads exchange_rate at a day", () => {
		const graph = buildFrequencyGraph({
			views: [{ id: "fx", name: "fx" }],
			sources: [{ id: "posthog:exchange_rate", name: "exchange_rate", kind: "exchange_rate" }],
			edges: [["posthog:exchange_rate", "fx"]],
		});
		expect(allSourceFloors(graph.edges, graph.sourceIntervals).get("fx")).toEqual(DAY);
		expect(graph.bestEffortSourceIds).toEqual(new Set());
	});

	it("gives a revenue view its tables' cadence, and blames the table", () => {
		const invoices = synced("stripe_invoices", H6);
		const charges = synced("stripe_charges", DAY);
		const graph = buildFrequencyGraph({
			views: [{ id: "mrr", name: "mrr" }],
			sources: [invoices, charges],
			revenueViews: [
				{
					id: "revenue:stripe.revenue_item",
					name: "stripe.revenue_item",
					tables: [invoices.id, charges.id],
				},
			],
			edges: [["revenue:stripe.revenue_item", "mrr"]],
		});

		const { bounds } = viewTargetBounds(graph, "mrr");
		expect(bounds.floor).toEqual({ value: H6, blocker: invoices.id });
		expect(graph.nodes).toEqual(new Set(["mrr"]));
		expect(() =>
			validateDeclaredTarget({
				nodeId: "mrr",
				target: M15,
				edges: graph.edges,
				declaredTargets: graph.declaredTargets,
				sourceIntervals: graph.sourceIntervals,
				names: graph.names,
			}),
		).toThrow("stripe_invoices only syncs every 6 hours. Pick 6 hours instead.");
	});

	it("reads a revenue view of events as streaming", () => {
		const graph = buildFrequencyGraph({
			views: [{ id: "v", name: "v" }],
			sources: [EVENTS],
			revenueViews: [{ id: "revenue:events.revenue_item", name: "x", tables: [EVENTS.id] }],
			edges: [["revenue:events.revenue_item", "v"]],
		});
		expect(allSourceFloors(graph.edges, graph.sourceIntervals).get("v")).toEqual(STREAMING);
		expect(graph.bestEffortSourceIds).toEqual(new Set());
	});

	it("flags what an edge names but nothing describes, and only upstream of a view", () => {
		const paused = synced("hubspot_contacts", H6, false);
		const graph = buildFrequencyGraph({
			views: [
				{ id: "a", name: "a" },
				{ id: "b", name: "b" },
			],
			sources: [EVENTS, paused],
			edges: [
				["table:gone", "a"],
				[paused.id, "b"],
				[EVENTS.id, "b"],
			],
		});

		expect(graph.bestEffortSourceIds).toEqual(new Set(["table:gone", paused.id]));
		expect(graph.sourceIntervals.get("table:gone")).toEqual(STREAMING);
		expect(viewTargetBounds(graph, "a").bestEffortSourceIds).toEqual(new Set(["table:gone"]));
		expect(viewTargetBounds(graph, "b").bestEffortSourceIds).toEqual(new Set([paused.id]));
	});

	it("keeps the targets, anchors and names of views", () => {
		const graph = buildFrequencyGraph({
			views: [
				{ id: "v1", name: "orders", targetSeconds: H6, anchorMinutes: 120 },
				{ id: "v2", name: "daily", targetSeconds: null, anchorMinutes: null },
			],
			sources: [EVENTS],
			edges: [[EVENTS.id, "v1"]],
		});
		expect(graph.declaredTargets).toEqual(new Map([["v1", H6]]));
		expect(graph.declaredAnchors).toEqual(new Map([["v1", 120]]));
		expect(graph.names).toEqual(
			new Map([
				["v1", "orders"],
				["v2", "daily"],
				[EVENTS.id, "events"],
			]),
		);
	});
});
