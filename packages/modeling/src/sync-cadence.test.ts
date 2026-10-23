/**
 * Plovent's own tests of a view's `sync_frequency` and its bounds. PostHog
 * tests the bounds through its API (`products/data_warehouse/backend/tests/
 * api/test_saved_query.py`, `test_a_withheld_cadence_names_the_view_that_
 * withholds_it` and its neighbours, at `938cae8f0d`), which Plovent ports
 * through its own API; these hold the same expectations of the payload
 * alone, and the frequencies' words.
 */

import { describe, expect, it } from "vitest";
import { buildFrequencyGraph, type LineageSource, viewTargetBounds } from "./node-frequency.ts";
import {
	MATERIALIZE_SYNC_FREQUENCY_CHOICES,
	SYNC_FREQUENCY_CHOICES,
	secondsToSyncFrequency,
	syncFrequencyBounds,
	syncFrequencyToSeconds,
	unboundedSyncFrequencyBounds,
} from "./sync-cadence.ts";

const H6 = 6 * 3600;

const EVENTS: LineageSource = { id: "posthog:events", name: "events", kind: "stream" };

/** An upstream view whose only consumer declares a 6-hour target. */
const withConsumer = buildFrequencyGraph({
	views: [
		{ id: "v-up", name: "upstream_view" },
		{ id: "v-consumer", name: "consumer_view", targetSeconds: H6 },
	],
	sources: [EVENTS],
	edges: [
		[EVENTS.id, "v-up"],
		["v-up", "v-consumer"],
	],
});

describe("Plovent: sync_frequency", () => {
	it("maps every choice to its interval and back", () => {
		for (const choice of MATERIALIZE_SYNC_FREQUENCY_CHOICES) {
			expect(secondsToSyncFrequency(syncFrequencyToSeconds(choice))).toEqual(choice);
		}
		expect(syncFrequencyToSeconds("never")).toBeNull();
		expect(secondsToSyncFrequency(null)).toBeNull();
		expect(SYNC_FREQUENCY_CHOICES).toContain("never");
		expect(MATERIALIZE_SYNC_FREQUENCY_CHOICES).not.toContain("never");
	});

	it("refuses what is no choice in PostHog's words", () => {
		expect(() => syncFrequencyToSeconds("5min")).toThrow("Frequency 5min is not supported");
		expect(() => syncFrequencyToSeconds("constructor")).toThrow(
			"Frequency constructor is not supported",
		);
		expect(() => secondsToSyncFrequency(45 * 60)).toThrow(
			"Frequency interval 0:45:00 is not supported",
		);
	});
});

describe("Plovent: sync_frequency_bounds", () => {
	const names = withConsumer.names;

	it("offers the per-view cadence options", () => {
		const bounds = syncFrequencyBounds(viewTargetBounds(withConsumer, "v-consumer"), names);
		expect(bounds.frequency_mode).toEqual("tiered");
		expect(bounds.options.map((option) => option.cadence)).toEqual([
			"15min",
			"30min",
			"1hour",
			"6hour",
			"12hour",
			"24hour",
			"7day",
			"30day",
		]);
		expect(bounds.options.every((option) => option.allowed)).toBe(true);
	});

	it("names the view that withholds a cadence", () => {
		const bounds = syncFrequencyBounds(viewTargetBounds(withConsumer, "v-up"), names);

		const blocked = new Map(
			bounds.options.filter((option) => !option.allowed).map((option) => [option.cadence, option]),
		);
		expect([...blocked.keys()].sort()).toEqual(["12hour", "24hour", "30day", "7day"]);
		expect(blocked.get("24hour")?.blocked_by).toEqual("consumer");
		expect(blocked.get("24hour")?.blocker).toEqual({ id: "v-consumer", name: "consumer_view" });
		expect(bounds.ceiling).toEqual({
			label: "6 hours",
			blocker: { id: "v-consumer", name: "consumer_view" },
		});
		expect(bounds.floor).toBeNull();
	});

	it("names nothing it may not, keeping the direction", () => {
		const bounds = syncFrequencyBounds(viewTargetBounds(withConsumer, "v-up"), new Map());

		const daily = bounds.options.find((option) => option.cadence === "24hour");
		expect(daily).toEqual({
			cadence: "24hour",
			allowed: false,
			blocked_by: "consumer",
			blocker: null,
		});
		expect(bounds.ceiling).toEqual({ label: "6 hours", blocker: null });
	});

	it("lists the best-effort sources upstream, saying when one is withheld", () => {
		const paused: LineageSource = {
			id: "table:hubspot_contacts",
			name: "hubspot_contacts",
			kind: "synced",
			syncFrequencySeconds: H6,
			shouldSync: false,
		};
		const graph = buildFrequencyGraph({
			views: [{ id: "v", name: "v" }],
			sources: [paused],
			edges: [
				[paused.id, "v"],
				["table:gone", "v"],
			],
		});
		const resolved = viewTargetBounds(graph, "v");

		expect(syncFrequencyBounds(resolved, graph.names)).toMatchObject({
			floor: null,
			best_effort_sources: [
				{ id: "table:gone", name: "table:gone" },
				{ id: paused.id, name: "hubspot_contacts" },
			],
			best_effort_sources_withheld: false,
		});
		expect(syncFrequencyBounds(resolved, new Map([[paused.id, "hubspot_contacts"]]))).toMatchObject(
			{
				best_effort_sources: [{ id: paused.id, name: "hubspot_contacts" }],
				best_effort_sources_withheld: true,
			},
		);
	});

	it("names the slow source as the floor, in the refusal's words", () => {
		const slow: LineageSource = {
			id: "table:stripe_invoices",
			name: "stripe_invoices",
			kind: "synced",
			syncFrequencySeconds: H6,
			shouldSync: true,
		};
		const graph = buildFrequencyGraph({
			views: [{ id: "v", name: "v" }],
			sources: [slow],
			edges: [[slow.id, "v"]],
		});
		const bounds = syncFrequencyBounds(viewTargetBounds(graph, "v"), graph.names);
		expect(bounds.floor).toEqual({
			label: "6 hours",
			blocker: { id: slow.id, name: "stripe_invoices" },
		});
		expect(
			bounds.options
				.filter((option) => option.blocked_by === "source")
				.map((option) => option.cadence),
		).toEqual(["15min", "30min", "1hour"]);
	});

	it("offers nothing where no lineage governs the cadence", () => {
		expect(unboundedSyncFrequencyBounds("managed_viewset")).toEqual({
			frequency_mode: "managed_viewset",
			options: [],
			floor: null,
			ceiling: null,
			best_effort_sources: [],
			best_effort_sources_withheld: false,
		});
	});
});
