/**
 * Views' cadence tiers as the project's object keeps and fires them (API.md
 * §5.37), held to the store parts of PostHog's tests at `938cae8f0d` (MIT),
 * `products/data_modeling/backend/test/`: `test_node_frequency.py` (targets
 * and anchors kept, sources resolved, the graph built), `test_schedule_reconcile.py`
 * (tiers created, rewritten, swept, pinned, refused and clamped, and a
 * reconcile never failing the write that asked) and
 * `test_schedule_materialization.py` (a target written through, refused,
 * and cleared by a revert). What they test of Temporal, of PostHog's first
 * scheduler and of seeding targets from it is not here.
 *
 * Then Plovent's own: the alarm firing a tier at its time in the project's
 * zone, skipping a fire while its last run goes on, running once after the
 * object slept, starting nothing for a tier of plain views; a revenue view
 * taking its tables' cadence; and a view's bounds.
 */

import { nextTierFireTime, tier, tierKey } from "@plovent/modeling";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nodeSql } from "../../destinations/src/sql.fixture.ts";
import {
	isModelRefusal,
	type ModelRunParams,
	Models,
	type RunStarter,
	type ViewInput,
} from "./models.ts";
import type { WarehouseSchema } from "./records.ts";
import { schema, source } from "./records.fixture.ts";
import { WarehouseState } from "./store.ts";
import type { StoredView } from "./views.ts";

// A Thursday, midnight UTC.
const NOW = Date.parse("2026-10-01T00:00:00Z");
const M15 = 15 * 60;
const H1 = 3600;
const H6 = 6 * H1;
const H12 = 12 * H1;
const DAY = 24 * H1;

beforeEach(() => {
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(NOW);
});
afterEach(() => vi.useRealTimers());

/** The object's models over `node:sqlite` in a zone, and a run starter that records each run. */
function setup(zone = "UTC") {
	const sql = nodeSql();
	const tables = new WarehouseState(sql);
	const started: ModelRunParams[] = [];
	const statuses = new Map<string, "running" | "gone" | "unknown">();
	const failing = { start: false };
	const runs: RunStarter = {
		start: async (params) => {
			if (failing.start) throw new Error("the MODEL_RUNS Workflow is down");
			started.push(params);
		},
		status: async (runId) => statuses.get(runId) ?? "running",
	};
	let id = 0;
	const models = new Models(
		sql,
		tables,
		"test",
		runs,
		() => Date.now(),
		() => `00000000-0000-7000-8000-${String(++id).padStart(12, "0")}`,
		zone,
	);
	/** A view made as the API makes one: its target checked. */
	const make = (
		name: string,
		parents: string[] = ["posthog:events"],
		given: Partial<ViewInput> = {},
	) => {
		const made = models.create({
			name,
			query: { kind: "sql", query: "SELECT 1 AS a" },
			description: null,
			columns: [{ name: "a", type: "integer" }],
			parents,
			sync_frequency: null,
			max_bytes: null,
			by: null,
			...given,
		});
		if (isModelRefusal(made)) throw new Error(made.refused.detail);
		return made;
	};
	/** A view changed straight in, past every check, as PostHog's tests write a node. */
	const put = (view: StoredView, given: Partial<StoredView>) =>
		models.state.putView({ ...(models.state.view(view.id) as StoredView), ...given });
	/** A synced table, its schema and source, as a sync leaves them. */
	const synced = (name: string, given: Partial<WarehouseSchema> = {}) => {
		const sourceId = `src-${name}`;
		const tableId = `tbl-${name}`;
		tables.putSource(source({ id: sourceId }));
		tables.putTable({
			id: tableId,
			name,
			namespace: "warehouse",
			table: name,
			external_data_source_id: sourceId,
			columns: {},
			column_order: [],
			row_count: 0,
			created_via: "source",
			created_by: null,
			created_at: NOW,
			updated_at: NOW,
			deleted: false,
			deleted_at: null,
		});
		tables.putSchema(
			schema({ id: `sch-${name}`, source_id: sourceId, table_id: tableId, ...given }),
		);
		return `table:${name}`;
	};
	const tiers = () => models.tiers.tiers().map((one) => ({ key: one.key, nodes: one.node_ids }));
	return { sql, tables, models, started, statuses, failing, make, put, synced, tiers };
}

const at = (iso: string) => Date.parse(iso);

describe("test_node_frequency.py: TestFrequencyTargetAccessors", () => {
	it("test_round_trip", () => {
		const s = setup();
		const view = s.make("events_view");
		s.models.update(view.id, { sync_frequency: "15min" });
		expect(s.models.state.view(view.id)?.sync_frequency).toBe("15min");
	});

	it("test_none_clears_the_target", () => {
		const s = setup();
		const view = s.make("events_view");
		s.models.update(view.id, { sync_frequency: "15min" });
		s.models.update(view.id, { sync_frequency: null });
		expect(s.models.state.view(view.id)?.sync_frequency).toBeNull();
	});

	it("test_setting_target_preserves_sibling_system_state", () => {
		const s = setup();
		const view = s.make("events_view");
		const suspended = {
			at: NOW,
			reason: "boom",
			job_id: "j",
			query_fingerprint: view.query_revision,
		};
		s.put(view, { suspended });
		s.models.update(view.id, { sync_frequency: "1hour" });
		expect(s.models.state.view(view.id)).toMatchObject({ suspended, sync_frequency: "1hour" });
	});

	it("test_anchor_and_target_share_the_frequency_key_without_clobbering", () => {
		const s = setup();
		const view = s.make("events_view");
		s.models.update(view.id, { sync_frequency: "1hour" });
		s.models.setAnchor(view.id, 120);
		expect(s.models.state.view(view.id)).toMatchObject({
			sync_frequency: "1hour",
			anchor_minutes: 120,
		});
		s.models.setAnchor(view.id, null);
		expect(s.models.state.view(view.id)).toMatchObject({
			sync_frequency: "1hour",
			anchor_minutes: null,
		});
	});

	it.each([
		["negative", -1],
		["full_week", 10080],
	])("test_anchor_out_of_range_is_rejected %s", (_name, anchor) => {
		const s = setup();
		const view = s.make("events_view");
		expect(s.models.setAnchor(view.id, anchor)).toEqual({
			refused: {
				status: 400,
				code: "invalid_value",
				detail: `anchor_minutes must be in [0, 10080), got ${anchor}`,
				attr: "anchor_minutes",
			},
		});
		expect(s.models.state.view(view.id)?.anchor_minutes).toBeUndefined();
	});
});

describe("test_node_frequency.py: TestResolveSourceIntervals", () => {
	it("test_posthog_builtin_is_streaming_unflagged", () => {
		const s = setup();
		s.make("events_view", ["posthog:events"]);
		const graph = s.models.frequencyGraph();
		expect(graph.sourceIntervals.get("posthog:events")).toBe(0);
		expect(graph.bestEffortSourceIds).toEqual(new Set());
	});

	it("test_unknown_origin_is_streaming_but_flagged", () => {
		const s = setup();
		// A revenue view the API has said nothing of reads what nobody can tell.
		s.make("mystery_view", ["posthog:mystery"]);
		const graph = s.models.frequencyGraph();
		expect(graph.sourceIntervals.get("posthog:mystery")).toBe(0);
		expect(graph.bestEffortSourceIds).toEqual(new Set(["posthog:mystery"]));
	});

	it("test_scheduled_import_uses_its_interval", () => {
		const s = setup();
		const charges = s.synced("stripe_charges", { sync_frequency_interval: H6 });
		s.make("charges_view", [charges]);
		const graph = s.models.frequencyGraph();
		expect(graph.sourceIntervals.get(charges)).toBe(H6);
		expect(graph.bestEffortSourceIds).toEqual(new Set());
	});

	it.each<[string, Partial<WarehouseSchema>]>([
		// a table set up but never given a sync method has nothing scheduled
		["manual_never_synced", { sync_type: null }],
		["paused_schema", { sync_frequency_interval: H6, should_sync: false }],
	])("test_unscheduled_import_is_streaming_but_flagged %s", (_name, given) => {
		const s = setup();
		const charges = s.synced("stripe_charges", given);
		s.make("charges_view", [charges]);
		const graph = s.models.frequencyGraph();
		expect(graph.sourceIntervals.get(charges)).toBe(0);
		expect(graph.bestEffortSourceIds).toEqual(new Set([charges]));
	});
});

describe("test_node_frequency.py: TestBuildFrequencyGraph", () => {
	it("test_endpoint_target_propagates_to_matview_over_streamed_source", () => {
		const s = setup();
		const mv = s.make("mv", ["posthog:events"]);
		const ep = s.make("ep", [mv.id], { sync_frequency: "15min" });
		expect(s.tiers()).toEqual([{ key: tierKey(M15), nodes: [mv.id, ep.id].sort() }]);
		expect(s.models.frequencyGraph().sourceIntervals.get("posthog:events")).toBe(0);
	});

	it("test_imported_source_floor_makes_a_tighter_descendant_unsatisfiable", () => {
		const s = setup();
		const charges = s.synced("stripe_charges", { sync_frequency_interval: H6 });
		const mv = s.make("mv", [charges]);
		expect(s.models.update(mv.id, { sync_frequency: "15min" })).toEqual({
			refused: {
				status: 400,
				code: "invalid",
				detail:
					"Can't refresh every 15 minutes: stripe_charges only syncs every 6 hours. Pick 6 hours instead.",
			},
		});
		expect(s.models.state.view(mv.id)?.sync_frequency).toBeNull();
	});

	it("Plovent: a view made with a target its sources cannot meet is refused, and nothing is kept", () => {
		// PostHog validates inside the create's transaction and rolls it back; here the
		// target is checked before anything is written
		const s = setup();
		const charges = s.synced("stripe_charges", { sync_frequency_interval: H6 });
		const made = s.models.create({
			name: "too_fresh",
			query: { kind: "sql", query: "SELECT 1 AS a" },
			description: null,
			columns: [],
			parents: [charges],
			sync_frequency: "15min",
			max_bytes: null,
			by: null,
		});
		expect(made).toMatchObject({
			refused: {
				status: 400,
				detail: expect.stringContaining("stripe_charges only syncs every 6 hours"),
			},
		});
		expect(s.models.state.views()).toEqual([]);
		expect(s.models.state.edges()).toEqual([]);
		expect(s.tiers()).toEqual([]);
	});
});

describe("test_schedule_reconcile.py: TestReconcileDagSchedules", () => {
	it("test_creates_tier_scoped_schedule_and_deletes_stale_one", () => {
		const s = setup();
		s.models.tiers.apply(
			{ steps: [{ op: "create", key: tierKey(H1), tier: tier(H1), nodeIds: ["gone"] }] },
			() => null,
			"UTC",
			NOW,
		);
		const mv = s.make("mv", ["posthog:events"]);
		const ep = s.make("ep", [mv.id], { sync_frequency: "15min" });
		// one 15min tier, scoped to exactly the two schedulable nodes; the stale 1h one gone
		expect(s.tiers()).toEqual([{ key: tierKey(M15), nodes: [mv.id, ep.id].sort() }]);
	});

	it("test_rewrites_persisting_tier_without_create_or_delete", () => {
		const s = setup();
		const mv = s.make("mv", ["posthog:events"]);
		s.make("ep", [mv.id], { sync_frequency: "15min" });
		const before = s.models.tiers.tier(tierKey(M15));
		// an edit made once the fire is due, before the alarm has taken it
		const edited = (before?.next_fire as number) + 60_000;
		vi.setSystemTime(edited);
		s.models.update(mv.id, { description: "an edit" });
		const after = s.models.tiers.tier(tierKey(M15));
		// rewritten in place: the same tier, its next fire kept, so the fire due is not lost
		expect(after).toMatchObject({
			key: tierKey(M15),
			next_fire: before?.next_fire,
			created_at: NOW,
		});
		expect(after?.updated_at).toBe(edited);
	});

	it("test_anchored_node_gets_its_own_pinned_schedule", () => {
		const s = setup("America/New_York");
		const spread = s.make("spread", ["posthog:events"], { sync_frequency: "15min" });
		const pinned = s.make("pinned", ["posthog:events"], { sync_frequency: "15min" });
		s.models.setAnchor(pinned.id, 120);
		// the raw anchor (02:00) reduces to phase 0 within a 15min cadence, and the tier key
		// carries the canonical phase so equivalent anchors share one tier
		expect(s.tiers()).toEqual([
			{ key: tierKey(M15), nodes: [spread.id] },
			{ key: tierKey(M15, 0), nodes: [pinned.id] },
		]);
		// pinned in UTC, whatever the project's zone: the next quarter-hour on the hour's grid
		expect(s.models.tiers.tier(tierKey(M15, 0))?.next_fire).toBe(at("2026-10-01T00:15:00Z"));
	});

	it("test_apply_saved_query_frequency_anchor_writes_nodes_and_queues_reconcile", () => {
		const s = setup();
		const view = s.make("daily", ["posthog:events"], { sync_frequency: "24hour" });
		expect(s.models.setAnchor(view.id, 120)).toMatchObject({ anchor_minutes: 120 });
		expect(s.tiers()).toEqual([{ key: tierKey(DAY, 120), nodes: [view.id] }]);
		s.models.setAnchor(view.id, null);
		expect(s.models.state.view(view.id)?.anchor_minutes).toBeNull();
		expect(s.tiers()).toEqual([{ key: tierKey(DAY), nodes: [view.id] }]);
	});

	it("test_winds_down_tier_schedules_when_all_targets_cleared", () => {
		const s = setup();
		const ep = s.make("ep", ["posthog:events"], { sync_frequency: "15min" });
		expect(s.tiers()).toHaveLength(1);
		s.models.update(ep.id, { sync_frequency: null });
		expect(s.tiers()).toEqual([]);
	});

	it("Plovent: a view deleted leaves its tier, as PostHog's delete reconciles its DAG", () => {
		const s = setup();
		const kept = s.make("kept", ["posthog:events"], { sync_frequency: "15min" });
		const gone = s.make("gone", ["posthog:events"], { sync_frequency: "15min" });
		expect(s.models.delete(gone.id)).toBe(true);
		expect(s.tiers()).toEqual([{ key: tierKey(M15), nodes: [kept.id] }]);
	});

	it("test_refuses_non_bucket_tier_before_touching_temporal", () => {
		const s = setup();
		const ep = s.make("ep", ["posthog:events"], { sync_frequency: "1hour" });
		// a target no API write would take, written straight in
		s.put(ep, { sync_frequency: "45min" });
		expect(s.models.reconcileTiers()).toBeNull();
		// refused before any tier was written: the 1h tier stands
		expect(s.tiers()).toEqual([{ key: tierKey(H1), nodes: [ep.id] }]);
	});

	it("test_clamps_a_target_finer_than_its_source_can_deliver", () => {
		const s = setup();
		const charges = s.synced("stripe_charges", { sync_frequency_interval: H6 });
		const mv = s.make("mv", [charges]);
		// the target drifted below the source's floor (the import later slowed to 6h)
		s.put(mv, { sync_frequency: "15min" });
		const result = s.models.reconcileTiers();
		// clamped to the 6h source floor, not the declared 15min
		expect(s.tiers()).toEqual([{ key: tierKey(H6), nodes: [mv.id] }]);
		expect(result?.clamped).toEqual([
			{ nodeId: mv.id, demanded: M15, sourceFloor: H6, clampedTo: H6 },
		]);
	});

	it("test_sweeps_legacy_schedule_when_dag_has_no_schedulable_nodes", () => {
		const s = setup();
		s.models.tiers.apply(
			{ steps: [{ op: "create", key: tierKey(DAY), tier: tier(DAY), nodeIds: ["gone"] }] },
			() => null,
			"UTC",
			NOW,
		);
		s.models.reconcileTiers();
		expect(s.tiers()).toEqual([]);
	});
});

describe("test_schedule_reconcile.py: TestMaybeReconcileDag", () => {
	it("test_dag_with_no_schedule_regains_a_tier", () => {
		const s = setup();
		const ep = s.make("ep", ["posthog:events"], { sync_frequency: "15min" });
		s.sql.exec("DELETE FROM tiers");
		s.models.update(ep.id, { description: "any write" });
		expect(s.tiers()).toEqual([{ key: tierKey(M15), nodes: [ep.id] }]);
	});

	it("test_tiered_dag_reconciles_after_commit", () => {
		const s = setup();
		const first = s.make("first", ["posthog:events"], { sync_frequency: "15min" });
		const second = s.make("second", ["posthog:events"], { sync_frequency: "15min" });
		expect(s.tiers()).toEqual([{ key: tierKey(M15), nodes: [first.id, second.id].sort() }]);
	});

	it("test_reconcile_failure_never_raises_past_commit", () => {
		const s = setup();
		const broken = s.make("broken", ["posthog:events"]);
		s.put(broken, { sync_frequency: "45min" });
		const other = s.make("other", ["posthog:events"]);
		const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
		expect(s.models.update(other.id, { description: "still saved" })).toMatchObject({
			description: "still saved",
		});
		expect(errors).toHaveBeenCalledWith(
			"Freshness schedule reconcile failed",
			"refusing to reconcile: tiers (45min) are not schedulable cadence buckets",
		);
		errors.mockRestore();
	});
});

describe("test_schedule_materialization.py: TestScheduleMaterializationV2Guard", () => {
	it("test_virgin_dag_is_born_on_tiers", async () => {
		const s = setup();
		const view = s.make("view");
		const done = await s.models.materialize(view.id, "12hour", null);
		expect(done && !isModelRefusal(done) && done.view.sync_frequency).toBe("12hour");
		expect(s.tiers()).toEqual([{ key: tierKey(H12), nodes: [view.id] }]);
		expect(s.started.map((run) => run.nodes)).toEqual([[view.id]]);
	});

	it("test_rejected_frequency_leaves_a_virgin_dag_unbootstrapped", async () => {
		const s = setup();
		const charges = s.synced("stripe_charges", { sync_frequency_interval: H6 });
		const view = s.make("view", [charges]);
		const done = await s.models.materialize(view.id, "15min", null);
		expect(isModelRefusal(done)).toBe(true);
		expect(s.tiers()).toEqual([]);
		expect(s.models.state.view(view.id)).toMatchObject({
			is_materialized: false,
			sync_frequency: null,
		});
		expect(s.started).toEqual([]);
	});

	it("test_writes_target_through_and_nulls_interval", () => {
		const s = setup();
		const view = s.make("view");
		s.models.update(view.id, { sync_frequency: "12hour" });
		expect(s.models.state.view(view.id)?.sync_frequency).toBe("12hour");
		expect(s.tiers()).toEqual([{ key: tierKey(H12), nodes: [view.id] }]);
	});

	it("test_revert_materialization_on_tiered_clears_target", async () => {
		// without this a reverted matview stays in its cadence tier and keeps materializing
		const s = setup();
		const view = s.make("view");
		await s.models.materialize(view.id, "12hour", null);
		s.models.revert(view.id);
		expect(s.models.state.view(view.id)?.sync_frequency).toBeNull();
		expect(s.tiers()).toEqual([]);
	});

	it("test_surfaces_invalid_frequency_without_disabling", async () => {
		const s = setup();
		const view = s.make("view");
		await s.models.materialize(view.id, "24hour", null);
		const done = await s.models.materialize(view.id, "45min", null);
		expect(done).toEqual({
			refused: {
				status: 400,
				code: "invalid",
				detail:
					"Can't refresh every 45 minutes. Pick one of: 15min, 30min, 1hour, 6hour, 12hour, 1day, 7day, 30day.",
			},
		});
		// the rejected write leaves the view as it was: materialized, at its old cadence
		expect(s.models.state.view(view.id)).toMatchObject({
			is_materialized: true,
			sync_frequency: "24hour",
		});
	});
});

describe("Plovent: the alarm fires the tiers", () => {
	/** A materialized view at a cadence, its first run already played. */
	async function materialized(s: ReturnType<typeof setup>, name: string, frequency: string) {
		const view = s.make(name);
		await s.models.materialize(view.id, frequency, null);
		s.started.length = 0;
		return view;
	}

	it("fires a tier at its time in the project's zone, its views in one scheduled run", async () => {
		const s = setup("America/New_York");
		const view = await materialized(s, "daily", "24hour");
		const fire = nextTierFireTime("test", tier(DAY), "America/New_York", NOW);
		expect(s.models.tiers.tier(tierKey(DAY))?.next_fire).toBe(fire);
		expect(s.models.nextDue()).toBe(fire);
		vi.setSystemTime(fire as number);
		const { started } = await s.models.tick();
		expect(s.started).toEqual([
			{
				project: "test",
				runId: started[0],
				nodes: [view.id],
				trigger: "schedule",
				by: null,
				fullRefresh: false,
			},
		]);
		expect(s.models.tiers.tier(tierKey(DAY))).toMatchObject({
			last_fire: fire,
			last_run: started[0],
			next_fire: (fire as number) + DAY * 1000,
		});
	});

	it("skips a fire while the tier's last run goes on, as PostHog's schedules skip an overlap", async () => {
		const s = setup();
		await materialized(s, "hourly", "1hour");
		const first = s.models.tiers.tier(tierKey(H1))?.next_fire as number;
		vi.setSystemTime(first);
		const { started } = await s.models.tick();
		expect(s.started).toHaveLength(1);
		vi.setSystemTime(first + H1 * 1000);
		await s.models.tick();
		// still running: the fire is skipped, and the next is an hour on
		expect(s.started).toHaveLength(1);
		expect(s.models.tiers.tier(tierKey(H1))?.next_fire).toBe(first + 2 * H1 * 1000);
		s.statuses.set(started[0] as string, "gone");
		vi.setSystemTime(first + 2 * H1 * 1000);
		await s.models.tick();
		expect(s.started).toHaveLength(2);
	});

	it("runs once after the object slept through several fires, not once a fire missed", async () => {
		const s = setup();
		await materialized(s, "quarterly", "15min");
		const first = s.models.tiers.tier(tierKey(M15))?.next_fire as number;
		const woke = first + 2 * H1 * 1000 + 60_000;
		vi.setSystemTime(woke);
		await s.models.tick();
		expect(s.started).toHaveLength(1);
		const next = s.models.tiers.tier(tierKey(M15))?.next_fire as number;
		expect(next).toBeGreaterThan(woke);
		expect(next).toBe(nextTierFireTime("test", tier(M15), "UTC", woke));
	});

	it("starts no run for a tier of plain views: their target only asks what they read to be that fresh", async () => {
		const s = setup();
		const plain = s.make("plain", ["posthog:events"], { sync_frequency: "1hour" });
		expect(s.tiers()).toEqual([{ key: tierKey(H1), nodes: [plain.id] }]);
		const fire = s.models.tiers.tier(tierKey(H1))?.next_fire as number;
		vi.setSystemTime(fire);
		await s.models.tick();
		expect(s.started).toEqual([]);
		expect(s.models.tiers.tier(tierKey(H1))?.next_fire).toBe(fire + H1 * 1000);
	});

	it("runs a materialized view a plain view's target asks to be fresher, in the plain view's tier", async () => {
		const s = setup();
		const mv = await materialized(s, "base", "24hour");
		s.make("reader", [mv.id], { sync_frequency: "1hour" });
		expect(s.tiers()).toEqual([
			{ key: tierKey(H1), nodes: [mv.id, s.models.state.viewNamed("reader")?.id as string].sort() },
		]);
	});

	it("reads the graph as it is at the fire: a view reverted since has no run", async () => {
		const s = setup();
		const view = await materialized(s, "hourly", "1hour");
		const fire = s.models.tiers.tier(tierKey(H1))?.next_fire as number;
		// written straight in, as a change no reconcile followed
		s.put(view, { sync_frequency: null, is_materialized: false });
		vi.setSystemTime(fire);
		await s.models.tick();
		expect(s.started).toEqual([]);
		expect(s.tiers()).toEqual([]);
	});

	it("a run that cannot be started is not tried again in a loop", async () => {
		const s = setup();
		await materialized(s, "hourly", "1hour");
		const fire = s.models.tiers.tier(tierKey(H1))?.next_fire as number;
		s.failing.start = true;
		vi.setSystemTime(fire);
		const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
		await expect(s.models.tick()).resolves.toMatchObject({ started: [] });
		errors.mockRestore();
		expect(s.models.tiers.tier(tierKey(H1))?.next_fire).toBe(fire + H1 * 1000);
	});

	it("moves a spread tier's fire times when the project's zone changes", () => {
		const s = setup();
		s.make("daily", ["posthog:events"], { sync_frequency: "24hour" });
		const utc = s.models.tiers.tier(tierKey(DAY))?.next_fire;
		const moved = new Models(
			s.sql,
			s.tables,
			"test",
			{ start: async () => undefined, status: async () => "gone" },
			() => Date.now(),
			() => "x",
			"Asia/Tokyo",
		);
		moved.reconcileTiers();
		const tokyo = moved.tiers.tier(tierKey(DAY));
		expect(tokyo?.zone).toBe("Asia/Tokyo");
		expect(tokyo?.next_fire).toBe(nextTierFireTime("test", tier(DAY), "Asia/Tokyo", NOW));
		expect(tokyo?.next_fire).not.toBe(utc);
	});
});

describe("Plovent: what views read", () => {
	it("gives a revenue view its tables' cadence, as the API last compiled it", () => {
		const s = setup();
		const charges = s.synced("stripe_charge", { sync_frequency_interval: H6 });
		s.models.noteRevenueLineage({
			"posthog:stripe.charge_revenue_view": [charges, "posthog:exchange_rate"],
		});
		const view = s.make("revenue_daily", ["posthog:stripe.charge_revenue_view"]);
		expect(s.models.update(view.id, { sync_frequency: "1hour" })).toMatchObject({
			refused: {
				detail:
					"Can't refresh every 1 hour: stripe_charge only syncs every 6 hours. Pick 6 hours instead.",
			},
		});
		expect(s.models.update(view.id, { sync_frequency: "6hour" })).toMatchObject({
			sync_frequency: "6hour",
		});
	});

	it("floors what reads exchange_rate at a day", () => {
		const s = setup();
		const view = s.make("fx", ["posthog:exchange_rate"]);
		expect(s.models.update(view.id, { sync_frequency: "12hour" })).toMatchObject({
			refused: {
				detail:
					"Can't refresh every 12 hours: exchange_rate only syncs every 1 day. Pick 1 day instead.",
			},
		});
	});

	it("answers a view's bounds, naming what withholds each cadence", () => {
		const s = setup();
		const upstream = s.make("upstream_view", ["posthog:events"]);
		const consumer = s.make("consumer_view", [upstream.id], { sync_frequency: "6hour" });
		const bounds = s.models.frequencyBounds(upstream.id);
		expect(bounds?.ceiling).toEqual({
			label: "6 hours",
			blocker: { id: consumer.id, name: "consumer_view" },
		});
		expect(
			bounds?.options.filter((option) => !option.allowed).map((option) => option.cadence),
		).toEqual(["12hour", "24hour", "7day", "30day"]);
		expect(s.models.frequencyBounds("nope")).toBeNull();
	});

	it("reports each view's cadence and its tier's next fire", () => {
		const s = setup();
		const mv = s.make("mv", ["posthog:events"]);
		const ep = s.make("ep", [mv.id], { sync_frequency: "6hour" });
		const fire = nextTierFireTime("test", tier(H6), "UTC", NOW);
		expect(s.models.cadences()).toEqual({
			[mv.id]: { cadence: "6hour", next_fire: fire },
			[ep.id]: { cadence: "6hour", next_fire: fire },
		});
	});
});
