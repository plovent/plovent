/**
 * Incremental views (API.md §5.37), held to PostHog's tests at `938cae8f0d`
 * (MIT): `products/data_warehouse/backend/tests/api/
 * test_saved_query_incremental.py`, each named after PostHog's. Then
 * plovent's own: the setting read as PostHog's serializer reads one, and
 * runs end to end — played through `runModels` over the project's real
 * object, SQL answered by DuckDB as Basin SQL would answer it, tables written
 * to an in-memory catalog and read back: a first run's rebuild and an update
 * of its window alone; a rebuild keyed on event time cut into key ranges
 * priced near a gigabyte; an update whose columns changed, or whose filter
 * cannot be applied, rebuilt; and an erasure's debt paid by a rebuild.
 *
 * Where plovent differs by design (§5.37): plovent SQL with a window of its
 * own for HogQL — `date_trunc` for `toStartOfDay` — and that window's start
 * must not move; a change of the query names the revision it was read at;
 * `run` of a view never materialized is 400, so the run cases materialize
 * first; and `check_incremental`'s per-caller throttle is not built.
 */

import { definitionFingerprint } from "@plovent/sql";
import type { QueryPlan } from "@plovent/query";
import {
	commitOnce,
	describeColumns,
	ensureTable,
	type StoredView,
	type ViewTable,
	writeBatch,
} from "@plovent/warehouse";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { modelPlanner } from "./api.ts";
import { at, hasDuckDbIceberg, type Project, viewsProject } from "./fixtures/views.ts";
import {
	CHECK_INCREMENTAL_MAX_QUERY_LENGTH,
	cutRange,
	SLICE_TARGET_BYTES,
} from "./view-incremental.ts";

const NOW = Date.parse("2026-10-01T00:00:00Z");
const DAY = 86_400_000;
const VIEWS = "/v0/warehouse_saved_queries";
const CHECK = `${VIEWS}/check_incremental`;
const WINDOW = { from: "2026-09-01" };
const GROUPED =
	"SELECT date_trunc('day', timestamp) AS day, count(*) AS c FROM events GROUP BY day";
const UNGROUPED_KEY =
	"SELECT date_trunc('day', timestamp) AS day, event, count(*) AS c FROM events GROUP BY day, event";
const CONFIG = { enabled: true, incremental_key: "day", unique_key: ["day"] };

type Json = Record<string, unknown>;

beforeEach(() => {
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(NOW);
});
afterEach(() => vi.useRealTimers());

let p: Project;
beforeEach(async () => {
	p = await viewsProject({
		events: [
			{ person: "a", event: "login", at: "2026-09-10T01:00:00Z" },
			{ person: "b", event: "login", at: "2026-09-10T02:00:00Z" },
			{ person: "a", event: "$pageview", at: "2026-09-11T03:00:00Z" },
		],
	});
});
afterEach(() => p.done());

const sql = (text = GROUPED, window: unknown = WINDOW) => ({ kind: "sql", query: text, window });

/** PostHog's `_create`: `daily_events`, its query and, where given, its setting. */
const create = (text = GROUPED, incremental?: unknown) =>
	p.call("POST", VIEWS, {
		name: "daily_events",
		query: sql(text),
		...(incremental === undefined ? {} : { incremental }),
	});

/** A view as the object keeps it. */
const stored = (id: unknown) => p.views.view(String(id)) as StoredView;

describe.skipIf(!hasDuckDbIceberg())(
	"test_saved_query_incremental.py: TestSavedQueryIncremental",
	() => {
		it("test_saving_an_eligible_incremental_config_round_trips", async () => {
			const response = await create(GROUPED, CONFIG);
			expect(response.status, JSON.stringify(response.body)).toBe(201);
			expect(stored(response.body.id).incremental).toEqual({ ...CONFIG, lookback_seconds: 0 });
			expect(at(response.body, "incremental.incremental_key")).toBe("day");
		});

		it("test_an_ineligible_query_is_rejected_with_the_reason", async () => {
			const response = await create(UNGROUPED_KEY, CONFIG);
			expect(response.status).toBe(400);
			expect(response.body.attr).toBe("incremental");
			expect(String(response.body.detail)).toContain("GROUP BY");
		});

		it("test_a_disabled_config_skips_the_eligibility_check", async () => {
			const response = await create(UNGROUPED_KEY, { ...CONFIG, enabled: false });
			expect(response.status, JSON.stringify(response.body)).toBe(201);
		});

		it("test_incremental_history_comes_from_saved_state", async () => {
			const created = await create();
			expect(created.body.has_incremental_history).toBe(false);
			const view = stored(created.body.id);
			p.views.putView({ ...view, incremental_state: { has_incremental_history: true } });
			const response = await p.call("GET", `${VIEWS}/${view.id}`);
			expect(response.status).toBe(200);
			expect(response.body.has_incremental_history).toBe(true);
		});

		it("test_disabled_legacy_config_counts_as_incremental_history", async () => {
			const response = await create(GROUPED, { ...CONFIG, enabled: false });
			expect(response.status, JSON.stringify(response.body)).toBe(201);
			expect(response.body.has_incremental_history).toBe(true);
		});

		it("test_incremental_state_is_read_only", async () => {
			const created = await create(GROUPED, CONFIG);
			const response = await p.call("PATCH", `${VIEWS}/${String(created.body.id)}`, {
				incremental_state: { watermark: "2026-01-01T00:00:00+00:00" },
			});
			expect(response.status, JSON.stringify(response.body)).toBe(200);
			expect(stored(created.body.id).incremental_state).toBeNull();
		});

		it("test_changing_the_query_alone_is_checked_against_the_stored_config", async () => {
			const created = await create(GROUPED, CONFIG);
			const response = await p.call("PATCH", `${VIEWS}/${String(created.body.id)}`, {
				query: sql(UNGROUPED_KEY),
				// plovent: a change of the query names the revision it was read at.
				edited_history_id: created.body.latest_history_id,
			});
			expect(response.status).toBe(400);
			expect(String(response.body.detail)).toContain("GROUP BY");
		});

		it("test_check_incremental_reports_candidates_without_a_config", async () => {
			const response = await p.call("POST", CHECK, { query: GROUPED });
			expect(response.status, JSON.stringify(response.body)).toBe(200);
			expect(response.body.key_candidates).toEqual(["day"]);
			expect(response.body.eligible).toBe(true);
		});

		it("test_check_incremental_reports_blockers_for_a_config", async () => {
			const response = await p.call("POST", CHECK, {
				query: `${GROUPED} LIMIT 10`,
				incremental_key: "day",
				unique_key: ["day"],
			});
			expect(response.status, JSON.stringify(response.body)).toBe(200);
			expect(response.body.eligible).toBe(false);
			expect(
				(response.body.blockers as string[]).some((blocker) => blocker.includes("LIMIT")),
			).toBe(true);
		});

		it("test_check_incremental_expands_star_to_real_columns", async () => {
			const response = await p.call("POST", CHECK, { query: "SELECT * FROM events" });
			expect(response.status, JSON.stringify(response.body)).toBe(200);
			expect(response.body.key_candidates).toContain("timestamp");
			expect(response.body.key_candidates).not.toContain("*");
		});

		it("test_a_star_query_saves_with_a_config_naming_an_expanded_column", async () => {
			const response = await create("SELECT * FROM events", {
				enabled: true,
				incremental_key: "timestamp",
				unique_key: ["uuid"],
			});
			expect(response.status, JSON.stringify(response.body)).toBe(201);
		});

		it("test_check_incremental_rejects_an_oversized_query", async () => {
			const oversized = `SELECT 1 -- ${"x".repeat(CHECK_INCREMENTAL_MAX_QUERY_LENGTH)}`;
			const response = await p.call("POST", CHECK, { query: oversized });
			expect(response.status).toBe(400);
			expect(response.body.attr).toBe("query");
		});

		it("test_run_with_full_refresh_clears_the_watermark", async () => {
			const created = await create(GROUPED, CONFIG);
			// plovent: `run` asks for a view materialized.
			await p.call("POST", `${VIEWS}/${String(created.body.id)}/materialize`);
			const view = stored(created.body.id);
			p.views.putView({
				...view,
				incremental_state: {
					watermark: "2026-01-01T00:00:00+00:00",
					definition_fingerprint: "abc",
				},
			});
			const response = await p.call("POST", `${VIEWS}/${view.id}/run`, { full_refresh: true });
			expect(response.status, JSON.stringify(response.body)).toBe(200);
			expect(stored(view.id).incremental_state ?? {}).not.toHaveProperty("watermark");
		});

		it("test_run_without_full_refresh_leaves_the_watermark", async () => {
			const created = await create(GROUPED, CONFIG);
			await p.call("POST", `${VIEWS}/${String(created.body.id)}/materialize`);
			const view = stored(created.body.id);
			p.views.putView({ ...view, incremental_state: { watermark: "2026-01-01T00:00:00+00:00" } });
			const response = await p.call("POST", `${VIEWS}/${view.id}/run`, {});
			expect(response.status, JSON.stringify(response.body)).toBe(200);
			expect(stored(view.id).incremental_state?.watermark).toBe("2026-01-01T00:00:00+00:00");
		});
	},
);

describe.skipIf(!hasDuckDbIceberg())("the setting, plovent's", () => {
	it.each([
		[
			{ enabled: true, unique_key: ["day"] },
			"incremental.incremental_key",
			"This field is required.",
		],
		[
			{ ...CONFIG, incremental_key: " " },
			"incremental.incremental_key",
			"This field may not be blank.",
		],
		[{ ...CONFIG, unique_key: [] }, "incremental.unique_key", "This list may not be empty."],
		[
			{ ...CONFIG, unique_key: "day" },
			"incremental.unique_key",
			'Expected a list of items but got type "str".',
		],
		[{ ...CONFIG, unique_key: ["day", 1] }, "incremental.unique_key.1", "Not a valid string."],
		[{ ...CONFIG, enabled: "yes" }, "incremental.enabled", "Must be a valid boolean."],
		[
			{ ...CONFIG, lookback_seconds: -1 },
			"incremental.lookback_seconds",
			"Ensure this value is greater than or equal to 0.",
		],
		[
			{ ...CONFIG, lookback_seconds: 2_592_001 },
			"incremental.lookback_seconds",
			"Ensure this value is less than or equal to 2592000.",
		],
		[
			{ ...CONFIG, lookback_seconds: 1.5 },
			"incremental.lookback_seconds",
			"A valid integer is required.",
		],
		[{ ...CONFIG, mode: "fast" }, "incremental.mode", "`incremental.mode` is not a field"],
		["day", "incremental", "Invalid data. Expected a dictionary, but got str."],
	])("%j is refused at %s", async (setting, attr, detail) => {
		const response = await create(GROUPED, setting);
		expect(response.status).toBe(400);
		expect(response.body.attr).toBe(attr);
		expect(String(response.body.detail)).toContain(detail);
	});

	it("is read over the setting kept, and null takes it away", async () => {
		const created = await create(GROUPED, { ...CONFIG, lookback_seconds: 3600 });
		const id = String(created.body.id);
		const off = await p.call("PATCH", `${VIEWS}/${id}`, { incremental: { enabled: false } });
		expect(off.status, JSON.stringify(off.body)).toBe(200);
		expect(stored(id).incremental).toEqual({ ...CONFIG, enabled: false, lookback_seconds: 3600 });
		// Turned off, it is no longer incremental, but its history says it was set.
		const listed = await p.call("GET", VIEWS);
		expect(at(listed.body, "views.0.is_incremental")).toBe(false);
		expect(off.body.has_incremental_history).toBe(true);
		const gone = await p.call("PATCH", `${VIEWS}/${id}`, { incremental: null });
		expect(gone.status).toBe(200);
		expect(stored(id).incremental).toBeNull();
		expect(gone.body.incremental).toBeNull();
	});

	it("is checked at a change of anything, against the query kept", async () => {
		const created = await create(UNGROUPED_KEY);
		const id = String(created.body.id);
		const on = await p.call("PATCH", `${VIEWS}/${id}`, { incremental: CONFIG });
		expect(on.status).toBe(400);
		expect(on.body).toMatchObject({ attr: "incremental", code: "invalid" });
		const keyed = await p.call("PATCH", `${VIEWS}/${id}`, {
			incremental: { ...CONFIG, unique_key: ["day", "event"] },
		});
		expect(keyed.status, JSON.stringify(keyed.body)).toBe(200);
		expect(at(await p.call("GET", VIEWS), "body.views.0.is_incremental")).toBe(true);
	});

	it("refuses a window whose start moves: an upsert never takes out what one leaves behind", async () => {
		const response = await p.call("POST", VIEWS, {
			name: "daily_events",
			query: sql(GROUPED, { from: "-30d" }),
			incremental: CONFIG,
		});
		expect(response.status).toBe(400);
		expect(response.body.attr).toBe("incremental");
		expect(String(response.body.detail)).toContain("Its start moves with every run");
		// The check says so where it is given the window, keys or none; a fixed start is no blocker.
		for (const keys of [{}, { incremental_key: "day", unique_key: ["day"] }]) {
			const moving = await p.call("POST", CHECK, {
				query: GROUPED,
				window: { from: "-30d" },
				...keys,
			});
			expect(moving.status, JSON.stringify(moving.body)).toBe(200);
			expect(moving.body.eligible).toBe(false);
			const fixed = await p.call("POST", CHECK, { query: GROUPED, window: WINDOW, ...keys });
			expect(fixed.body.eligible).toBe(true);
		}
	});

	it("answers check_incremental in PostHog's shape, and refuses what it does not take", async () => {
		const response = await p.call("POST", CHECK, {
			query: GROUPED,
			incremental_key: "day",
			unique_key: ["day"],
			lookback_seconds: 3600,
		});
		expect(Object.keys(response.body).sort()).toEqual([
			"blockers",
			"eligible",
			"key_candidate_types",
			"key_candidates",
			"unique_key_candidates",
			"warnings",
		]);
		expect(response.body.key_candidate_types).toMatchObject({ day: "datetime" });
		for (const [body, attr] of [
			[{}, "query"],
			[{ query: "" }, "query"],
			[{ query: GROUPED, lookback_seconds: -1 }, "lookback_seconds"],
			[{ query: GROUPED, unique_key: "day" }, "unique_key"],
			[{ query: GROUPED, enabled: true }, "enabled"],
		] as const) {
			const refused = await p.call("POST", CHECK, body);
			expect(refused.status, JSON.stringify(body)).toBe(400);
			expect(refused.body.attr).toBe(attr);
		}
		// A view token may check: it reads nothing.
		const token = await p.issue(["warehouse_view:read"]);
		expect((await p.call("POST", CHECK, { query: GROUPED }, token)).status).toBe(200);
	});

	it("takes a body of the query's 256 KiB beside what any body may hold, and no more", async () => {
		const query = `SELECT 1 AS a -- ${"x".repeat(CHECK_INCREMENTAL_MAX_QUERY_LENGTH - 20)}`;
		expect((await p.call("POST", CHECK, { query })).status).toBe(200);
		const flood = await p.call("POST", CHECK, { query: GROUPED, pad: "x".repeat(400 * 1024) });
		expect(flood.status).toBe(413);
	});
});

// ---------------------------------------------------------------------------
// Runs, end to end.

/** A view made incremental and materialized, its first run played. */
async function materialized(text = GROUPED, setting: Json = CONFIG, window: unknown = WINDOW) {
	const created = await p.call("POST", VIEWS, {
		name: "daily_events",
		query: sql(text, window),
		incremental: setting,
	});
	expect(created.status, JSON.stringify(created.body)).toBe(201);
	const id = String(created.body.id);
	const response = await p.call("POST", `${VIEWS}/${id}/materialize`);
	expect(response.status, JSON.stringify(response.body)).toBe(200);
	await p.runAll();
	return id;
}

/** A run of the view asked for and played. */
async function run(id: string, body: Json = {}) {
	const response = await p.call("POST", `${VIEWS}/${id}/run`, body);
	expect(response.status, JSON.stringify(response.body)).toBe(200);
	return p.runAll();
}

/** The view's table, read back, by its key. */
function rowsOf(id: string, order = "1") {
	const table = stored(id).table;
	if (!table) throw new Error("the view has no table");
	return p.tableRows(table.namespace, table.table, order);
}

/** The view's newest job, as the API answers it. */
async function newestJob(id: string) {
	const jobs = (await p.call("GET", `/v0/data_modeling_jobs?saved_query_id=${id}`)).body
		.jobs as Json[];
	return jobs[0] as Json;
}

/** The queries the engine ran since `from` for views' slices, not to describe one. */
const sliceQueries = (from: number) =>
	p.queries.slice(from).filter((one) => !one.includes("AS __described LIMIT"));

/** A day's start as DuckDB writes a `TIMESTAMPTZ`. */
const day = (iso: string) => `${iso} 00:00:00+00`;

/** Every table's manifest: a file this big for each day, from `from`, that day's events in it. */
const daily = (bytes: number, from = "2026-09-01", days = 30) => {
	p.api.tableFiles = async () => ({
		snapshot_id: "1",
		files: Array.from({ length: days }, (_, i) => {
			const start = Date.parse(`${from}T00:00:00Z`) + i * DAY;
			return {
				content: 0 as const,
				file_size: bytes,
				record_count: 1000,
				ingest: { min: start, max: start + DAY - 1 },
				happened: { min: start, max: start + DAY - 1 },
				columns: {},
			};
		}),
	});
};

/** Every table's manifest: one file this big, which any read reads. */
const flat = (bytes: number) => {
	p.api.tableFiles = async () => ({
		snapshot_id: "1",
		files: [{ content: 0 as const, file_size: bytes, record_count: 1, ingest: null, columns: {} }],
	});
};

/** A view of a synced table, `orders`, made incremental on `updated_at` and materialized. */
async function ordersView() {
	const orders = await p.synced("orders", [
		{ id: 1, total: 10, updated_at: "2026-09-10T00:00:00Z" },
		{ id: 2, total: 20, updated_at: "2026-09-11T00:00:00Z" },
	]);
	const id = await materialized(
		"SELECT * FROM orders",
		{ enabled: true, incremental_key: "updated_at", unique_key: ["id"] },
		null,
	);
	/** The table synced again with a column more: `*` answers it too, so an update drifts. */
	const widen = async () => {
		const target = {
			catalog: p.catalog,
			store: p.objects,
			namespace: "warehouse",
			table: "orders",
		};
		const more = [{ id: 3, total: 30, updated_at: "2026-09-12T00:00:00Z", note: "x" }];
		const file = await writeBatch(target, await ensureTable(target, more), more, "orders-1");
		await commitOnce(target, { kind: "append", files: [file] }, "orders:1");
		const metadata = (await p.catalog.loadTable("warehouse", "orders")).metadata;
		p.state.putTable({ ...orders, ...describeColumns(metadata), row_count: 3 });
	};
	return { id, widen };
}

/** A token that may run views. */
const runner = () => p.issue(["warehouse_view:read", "warehouse_view:write", "sql:read"]);

describe.skipIf(!hasDuckDbIceberg())("runs, plovent's", () => {
	it("rebuilds on its first run, then updates only its window, in its own table", async () => {
		const id = await materialized();
		expect(await newestJob(id)).toMatchObject({
			status: "Completed",
			run_mode: "full_refresh",
			full_refresh_reason: "first run",
			rows_materialized: 2,
		});
		expect(rowsOf(id)).toEqual([
			{ day: day("2026-09-10"), c: 2 },
			{ day: day("2026-09-11"), c: 1 },
		]);
		const first = stored(id);
		expect(first.incremental_state).toMatchObject({
			watermark: "2026-09-11T00:00:00.000Z",
			watermark_type: "datetime",
			last_run_mode: "full_refresh",
			has_incremental_history: true,
		});
		expect((await p.call("GET", `${VIEWS}/${id}`)).body.incremental_state).toEqual({
			watermark: "2026-09-11T00:00:00.000Z",
			definition_fingerprint: first.incremental_state?.definition_fingerprint,
			last_full_refresh_at: "2026-10-01T00:00:00.000Z",
			last_run_mode: "full_refresh",
		});

		// Later events: one more on the 11th, one on the 12th, and a late one on the 10th.
		p.setEvents([
			{ person: "a", event: "login", at: "2026-09-10T01:00:00Z" },
			{ person: "b", event: "login", at: "2026-09-10T02:00:00Z" },
			{ person: "c", event: "login", at: "2026-09-10T03:00:00Z" },
			{ person: "a", event: "$pageview", at: "2026-09-11T03:00:00Z" },
			{ person: "b", event: "$pageview", at: "2026-09-11T04:00:00Z" },
			{ person: "a", event: "$pageview", at: "2026-09-12T05:00:00Z" },
		]);
		vi.setSystemTime(NOW + DAY);
		const before = p.queries.length;
		await run(id);
		expect(await newestJob(id)).toMatchObject({
			status: "Completed",
			run_mode: "incremental",
			full_refresh_reason: null,
			rows_materialized: 2,
		});
		// Only its window, from the watermark: the 11th recomputed whole, the 12th new, the 10th as it was.
		expect(rowsOf(id)).toEqual([
			{ day: day("2026-09-10"), c: 2 },
			{ day: day("2026-09-11"), c: 2 },
			{ day: day("2026-09-12"), c: 1 },
		]);
		const ran = sliceQueries(before);
		expect(ran).toHaveLength(1);
		expect(ran[0]).toContain("__incremental");
		expect(ran[0]).toContain("TIMESTAMP '2026-09-11 00:00:00.000'");
		// Its window starts at the watermark too, so only what arrived since is read: an event is
		// dated at most 23 hours, and its lag an hour, after it arrived.
		expect(ran[0]).toContain("__ingest_ts >= TIMESTAMP '2026-09-10 00:00:00.000'");
		const after = stored(id);
		expect(after.table?.table).toBe(first.table?.table);
		expect(after.incremental_state).toMatchObject({
			watermark: "2026-09-12T00:00:00.000Z",
			last_run_mode: "incremental",
		});
	});

	it("reads its lookback again, by whole days for a day's key", async () => {
		const id = await materialized(GROUPED, { ...CONFIG, lookback_seconds: 3600 });
		p.setEvents([
			{ person: "a", event: "login", at: "2026-09-10T01:00:00Z" },
			{ person: "b", event: "login", at: "2026-09-10T02:00:00Z" },
			{ person: "c", event: "login", at: "2026-09-10T23:30:00Z" },
			{ person: "a", event: "$pageview", at: "2026-09-11T03:00:00Z" },
		]);
		const before = p.queries.length;
		await run(id);
		// The watermark less an hour: the 10th's last hour read, its bucket not recomputed.
		expect(sliceQueries(before)[0]).toContain("TIMESTAMP '2026-09-10 23:00:00.000'");
		expect(rowsOf(id)).toEqual([
			{ day: day("2026-09-10"), c: 2 },
			{ day: day("2026-09-11"), c: 1 },
		]);
	});

	it("rebuilds when asked, and when its definition changed", async () => {
		const id = await materialized();
		const first = stored(id).table?.generation;
		await run(id, { full_refresh: true });
		expect(await newestJob(id)).toMatchObject({
			run_mode: "full_refresh",
			full_refresh_reason: "first run",
		});
		expect(stored(id).table?.generation).toBeGreaterThan(first as number);
		const view = (await p.call("GET", `${VIEWS}/${id}`)).body;
		const changed = await p.call("PATCH", `${VIEWS}/${id}`, {
			query: sql(`${GROUPED} `.replace("count(*)", "count(DISTINCT person_id)")),
			edited_history_id: view.latest_history_id,
		});
		expect(changed.status, JSON.stringify(changed.body)).toBe(200);
		await run(id);
		expect(await newestJob(id)).toMatchObject({
			run_mode: "full_refresh",
			full_refresh_reason: "definition changed",
		});
		// Reformatted only, it is not changed.
		const now = (await p.call("GET", `${VIEWS}/${id}`)).body;
		await p.call("PATCH", `${VIEWS}/${id}`, {
			query: sql(
				"select DATE_TRUNC('day', timestamp) as day,\n  count(distinct person_id) as c\nfrom events\ngroup by day",
			),
			edited_history_id: now.latest_history_id,
		});
		await run(id);
		expect(await newestJob(id)).toMatchObject({ run_mode: "incremental" });
	});

	it("cuts a rebuild keyed on event time into key ranges, each priced near a gigabyte", async () => {
		// Each day's events in a file of 300 MB: four days are more than a slice, the month 9 GB.
		p.setEvents([
			{ person: "a", event: "login", at: "2026-09-02T01:00:00Z" },
			{ person: "b", event: "login", at: "2026-09-03T01:00:00Z" },
			{ person: "c", event: "login", at: "2026-09-03T02:00:00Z" },
			{ person: "a", event: "login", at: "2026-09-05T01:00:00Z" },
		]);
		daily(300_000_000);
		const before = p.queries.length;
		const id = await materialized();
		const ran = sliceQueries(before);
		expect(ran.length).toBeGreaterThanOrEqual(8);
		expect(ran.length).toBeLessThanOrEqual(15);
		// Every key range but the first is bounded below, and every one but the last above.
		expect(ran[0]).not.toMatch(/__incremental\."day" >=/);
		expect(ran.at(-1)).not.toMatch(/__incremental\."day" </);
		for (const one of ran.slice(1, -1)) expect(one).toMatch(/>= TIMESTAMP .* AND .*< TIMESTAMP/s);
		expect(rowsOf(id)).toEqual([
			{ day: day("2026-09-02"), c: 1 },
			{ day: day("2026-09-03"), c: 2 },
			{ day: day("2026-09-05"), c: 1 },
		]);
		// Its watermark kept once the view reads the generation they all wrote.
		expect(stored(id).incremental_state).toMatchObject({ watermark: "2026-09-05T00:00:00.000Z" });
		const job = await newestJob(id);
		expect(at(job, "estimate.bytes")).toBe(30 * 300_000_000);
		expect(at(job, "estimate.billed_bytes")).toBe(30 * 300_000_000);
		expect(SLICE_TARGET_BYTES).toBe(1_000_000_000);
	});

	it("rebuilds an update whose columns are no longer the table's, into a new generation", async () => {
		const { id, widen } = await ordersView();
		const first = stored(id).table;
		expect(rowsOf(id)).toHaveLength(2);
		await widen();
		await run(id);
		const job = await newestJob(id);
		expect(job).toMatchObject({ status: "Completed", run_mode: "full_refresh" });
		expect(String(job.full_refresh_reason)).toMatch(
			/^incremental update failed: The query's output changed/,
		);
		const after = stored(id).table;
		expect(after?.generation).toBeGreaterThan(first?.generation as number);
		expect(after?.columns.map((column) => column.name)).toContain("note");
		expect(rowsOf(id, "id")).toHaveLength(3);
		expect(stored(id).incremental_state).toMatchObject({ last_run_mode: "full_refresh" });
	});

	it("rebuilds an update its filter cannot be applied to, the watermark dropped first", async () => {
		const id = await materialized();
		const view = stored(id);
		// A key no longer its output, written straight in, as a save would never let it be: its
		// fingerprint and watermark as a run would have left them.
		const text = "SELECT date_trunc('day', timestamp) AS day FROM events GROUP BY day";
		const keys = { incremental_key: "c", unique_key: ["day"] };
		p.views.putView({
			...view,
			query: { ...view.query, query: text },
			incremental: { ...CONFIG, ...keys },
			incremental_state: {
				...view.incremental_state,
				watermark: 2,
				watermark_type: "int",
				definition_fingerprint: await definitionFingerprint(
					{ query: text, window: view.query.window ?? null, timezone: "UTC" },
					keys,
				),
			},
			columns: [{ name: "day", type: "timestamp" }],
		});
		await run(id);
		const job = await newestJob(id);
		expect(job).toMatchObject({ status: "Completed", run_mode: "full_refresh" });
		expect(String(job.full_refresh_reason)).toMatch(/^incremental update failed: /);
		expect(stored(id).incremental_state ?? {}).not.toHaveProperty("watermark");
	});

	it("rebuilds where the zone its window's date is read in changed", async () => {
		const id = await materialized();
		p.env.PROJECT_TIMEZONE = "Europe/Berlin";
		await run(id);
		expect(await newestJob(id)).toMatchObject({
			run_mode: "full_refresh",
			full_refresh_reason: "definition changed",
		});
		await run(id);
		expect(await newestJob(id)).toMatchObject({ run_mode: "incremental" });
	});

	it("reads a table whole for its compaction, its deletes applied", async () => {
		const id = await materialized();
		p.setEvents([
			{ person: "a", event: "login", at: "2026-09-10T01:00:00Z" },
			{ person: "b", event: "login", at: "2026-09-10T02:00:00Z" },
			{ person: "a", event: "$pageview", at: "2026-09-11T03:00:00Z" },
			{ person: "b", event: "$pageview", at: "2026-09-11T04:00:00Z" },
		]);
		await run(id);
		const view = stored(id);
		const compaction = await modelPlanner(p.env, p.api).compaction?.(view, view.table as ViewTable);
		const plan = compaction?.plan as QueryPlan;
		expect(plan.scans).toEqual([
			{ table: `warehouse:models.${view.table?.table}`, columns: ["day", "c"] },
		]);
		const answer = await p.engine.run(plan);
		const sorted = [...answer.rows].sort((a, b) => String(a.day).localeCompare(String(b.day)));
		expect(sorted).toEqual([
			{ day: day("2026-09-10"), c: 2 },
			{ day: day("2026-09-11"), c: 2 },
		]);
	});

	it("pays an erasure's debt with a rebuild, never an update", async () => {
		const id = await materialized();
		const view = stored(id);
		p.views.putView({
			...view,
			owes_rebuild: { since: Date.now(), last: Date.now() - 1, started: null },
		});
		await run(id);
		expect(await newestJob(id)).toMatchObject({
			run_mode: "full_refresh",
			full_refresh_reason: "rebuild owed for an erasure",
		});
		expect(stored(id).owes_rebuild).toBeNull();
	});
});

describe.skipIf(!hasDuckDbIceberg())("what a run may read, slice by slice (§3.9)", () => {
	const LATE_SEPTEMBER = [
		{ person: "a", event: "login", at: "2026-09-22T01:00:00Z" },
		{ person: "b", event: "login", at: "2026-09-22T02:00:00Z" },
		{ person: "a", event: "login", at: "2026-09-25T01:00:00Z" },
	];

	it("runs a rebuild over QUERY_MAX_BYTES in all, each slice within it, inside the project's day", async () => {
		p.setEvents(LATE_SEPTEMBER);
		// Ten days of 1.5 GB: 15 GB in all, where QUERY_MAX_BYTES is 10 GB; a day a slice.
		daily(1_500_000_000, "2026-09-21", 10);
		const before = p.queries.length;
		const id = await materialized(GROUPED, CONFIG, { from: "2026-09-21" });
		expect(await newestJob(id)).toMatchObject({
			status: "Completed",
			estimate: { bytes: 15_000_000_000, billed_bytes: 15_000_000_000 },
		});
		expect(sliceQueries(before)).toHaveLength(10);
		expect(rowsOf(id)).toEqual([
			{ day: day("2026-09-22"), c: 2 },
			{ day: day("2026-09-25"), c: 1 },
		]);
	});

	it("refuses a run over what is left of the project's day before any slice, whoever asked", async () => {
		p.setEvents(LATE_SEPTEMBER);
		daily(300_000_000);
		const id = await materialized();
		expect(await newestJob(id)).toMatchObject({ status: "Completed" });
		p.bindings.MODELING_DAILY_BYTES = "15000000000";
		const before = p.queries.length;
		await run(id, { full_refresh: true });
		expect(sliceQueries(before)).toEqual([]);
		expect(await newestJob(id)).toMatchObject({
			status: "Failed",
			trigger: "manual",
			error:
				"Over the daily budget: the project's runs have read about 9000000000 bytes today, and this one would read about 9000000000 more: MODELING_DAILY_BYTES is 15000000000",
		});
		// The view keeps what it had.
		expect(rowsOf(id)).toEqual([
			{ day: day("2026-09-22"), c: 2 },
			{ day: day("2026-09-25"), c: 1 },
		]);
	});

	it("holds each slice to the view's max_bytes, cut to fit it where it can be", async () => {
		p.setEvents(LATE_SEPTEMBER);
		daily(300_000_000, "2026-09-21", 10);
		const created = await p.call("POST", VIEWS, {
			name: "daily_events",
			query: sql(GROUPED, { from: "2026-09-21" }),
			incremental: CONFIG,
			max_bytes: 500_000_000,
		});
		const id = String(created.body.id);
		const before = p.queries.length;
		await p.call("POST", `${VIEWS}/${id}/materialize`);
		await p.runAll();
		// Two days are more than 500 MB: a day a slice.
		expect(await newestJob(id)).toMatchObject({ status: "Completed" });
		expect(sliceQueries(before)).toHaveLength(10);
		// A day is the least a slice can be, and more than 200 MB.
		await p.call("PATCH", `${VIEWS}/${id}`, { max_bytes: 200_000_000 });
		const after = p.queries.length;
		await run(id, { full_refresh: true });
		expect(sliceQueries(after)).toEqual([]);
		expect((await newestJob(id)).error).toBe(
			"Over budget: slice 1 of 10 would read about 300000000 bytes, over the view's max_bytes, 200000000",
		);
	});

	it("never stops a person's run it admitted for their hour, and charges them all it read", async () => {
		const { id, widen } = await ordersView();
		flat(1_000_000);
		p.env.TOKEN_HOURLY_BYTES = "1500000";
		const token = await runner();
		await widen();
		// The update fits the hour, and drifts; its rebuild would not fit, but the run was admitted.
		expect((await p.call("POST", `${VIEWS}/${id}/run`, {}, token)).status).toBe(200);
		await p.runAll();
		expect(await newestJob(id)).toMatchObject({ status: "Completed", run_mode: "full_refresh" });
		// Both plans were charged, the update's and the rebuild's: the next is refused for the hour.
		expect((await p.call("POST", `${VIEWS}/${id}/run`, {}, token)).status).toBe(200);
		await p.runAll();
		expect((await newestJob(id)).error).toMatch(
			/^Over budget: its token has read 2000000 bytes this hour, and this run would take it to about 3000000: the token's budget is 1500000 bytes an hour/,
		);
	});

	it("charges a person nothing for a run the project's day refused", async () => {
		const { id } = await ordersView();
		flat(60_000_000);
		p.env.TOKEN_HOURLY_BYTES = "100000000";
		p.bindings.MODELING_DAILY_BYTES = "50000000";
		const token = await runner();
		await p.call("POST", `${VIEWS}/${id}/run`, {}, token);
		await p.runAll();
		expect((await newestJob(id)).error).toMatch(/^Over the daily budget: /);
		p.bindings.MODELING_DAILY_BYTES = "100000000000";
		await p.call("POST", `${VIEWS}/${id}/run`, {}, token);
		await p.runAll();
		// Charged for the refused run too, it would be past its hour now.
		expect(await newestJob(id)).toMatchObject({ status: "Completed", trigger: "manual" });
	});
});

describe("cutRange", () => {
	const at = (iso: string) => Date.parse(iso);
	/** A range priced at so many bytes a day, by whole days and parts of them. */
	const perDay = (bytes: number) => async (range: { from: number; to: number }) =>
		((range.to - range.from) / DAY) * bytes;

	it("leaves a range priced at a gigabyte or less whole, and one it cannot price", async () => {
		const range = { from: at("2026-09-01T00:00:00Z"), to: at("2026-09-30T00:00:00Z") };
		expect(await cutRange(range, "day", perDay(30_000_000))).toEqual([range]);
		expect(await cutRange(range, "day", async () => null)).toEqual([range]);
	});

	it("halves at whole units, then merges neighbours while they fit", async () => {
		const range = { from: at("2026-09-01T12:00:00Z"), to: at("2026-09-11T00:00:00Z") };
		const cut = await cutRange(range, "day", perDay(300_000_000));
		expect(cut[0]?.from).toBe(range.from);
		expect(cut.at(-1)?.to).toBe(range.to);
		for (const [i, part] of cut.entries()) {
			if (i > 0) expect(part.from).toBe(cut[i - 1]?.to);
			if (i > 0) expect(new Date(part.from).toISOString()).toMatch(/T00:00:00\.000Z$/);
			expect(((part.to - part.from) / DAY) * 300_000_000).toBeLessThanOrEqual(SLICE_TARGET_BYTES);
		}
		// Ten days and a half at 300 MB: about a gigabyte a slice, so four or five, never ten.
		expect(cut.length).toBeGreaterThanOrEqual(4);
		expect(cut.length).toBeLessThanOrEqual(5);
	});

	it("keeps a unit priced over a gigabyte whole: it cannot be cut further", async () => {
		const range = { from: at("2026-09-01T00:00:00Z"), to: at("2026-09-03T00:00:00Z") };
		expect(await cutRange(range, "day", perDay(5_000_000_000))).toEqual([
			{ from: range.from, to: at("2026-09-02T00:00:00Z") },
			{ from: at("2026-09-02T00:00:00Z"), to: range.to },
		]);
	});

	it("cuts to the most a slice may read where that is less than a gigabyte", async () => {
		const range = { from: at("2026-09-01T00:00:00Z"), to: at("2026-09-11T00:00:00Z") };
		const cut = await cutRange(range, "day", perDay(300_000_000), 400_000_000);
		expect(cut).toHaveLength(10);
		expect(await cutRange(range, "day", perDay(30_000_000), 400_000_000)).toEqual([range]);
	});

	it("never cuts into more than its most slices", async () => {
		const range = { from: at("2016-01-01T00:00:00Z"), to: at("2026-01-01T00:00:00Z") };
		const cut = await cutRange(
			range,
			"hour",
			async (part) => ((part.to - part.from) / 3_600_000) * 2e9,
		);
		expect(cut.length).toBeLessThanOrEqual(500);
		expect(cut[0]?.from).toBe(range.from);
		expect(cut.at(-1)?.to).toBe(range.to);
	});
});
