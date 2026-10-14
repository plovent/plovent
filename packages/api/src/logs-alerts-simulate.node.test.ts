/**
 * A logs alert's simulation (API.md §5.41), held to PostHog's tests of it
 * at `019dfc5109` (`products/logs/backend/test/test_alerts_api.py`):
 * `TestLogsAlertAPI`'s simulate tests, `TestSimulateEvaluatorParity` and
 * `TestSimulateEvaluatorLifecycleParity`. Each test is named after PostHog's,
 * a parameterized one's rows after their names. The refusals are in
 * `logs-alerts.node.test.ts`.
 *
 * Where PostHog's simulate tests mock `AlertCheckQuery.execute_bucketed`,
 * these count real records through DuckDB: a bucket's records written
 * inside it. The evaluator PostHog drives with its Temporal activities is
 * the Workflow's here (`runLogsAlertCheck`, its counts `askLogsAlertCounts`),
 * a tick at each check time; PostHog pins the team's shard offset to 0 so
 * its checks fall on the canonical grid, and so each check here is due on
 * it. `date_from` is `from`; the scope is a logs question's.
 *
 * Left out: nothing of these classes, but PostHog's Kafka checkpoint (it
 * patches it away; here no manifests are read) and its `MagicMock` produce
 * result (here every event is taken).
 */

import { execFileSync } from "node:child_process";
import { LOCAL_CATALOG } from "@plovent/query";
import { logRowOf, logsEngine } from "@plovent/query/logs-fixture";
import type { LogRow } from "@plovent/schema";
import { afterAll, describe, expect, it } from "vitest";
import { nodeSql } from "../../destinations/src/sql.fixture.ts";
import { askLogsAlertCounts } from "./api.ts";
import { type Json, type LogsAlertsProject, logsAlertsProject } from "./logs-alerts.fixture.ts";

function hasDuckDb(): boolean {
	try {
		execFileSync("duckdb", ["--version"], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
}

const cleanups: Array<() => void> = [];
afterAll(() => {
	for (const done of cleanups) done();
});

const LOCAL = { catalog: LOCAL_CATALOG, dialect: "duckdb" } as const;
const BASE = "/v0/logs/alerts";
const SECOND = 1000;
const MINUTE = 60_000;

let serial = 0;

/** A record at this instant, epoch ms, as intake makes one. */
const record = (at: number, fields: Partial<LogRow> = {}): LogRow =>
	logRowOf({
		uuid: `0192d0a8-0000-7000-8000-${String(++serial).padStart(12, "0")}`,
		timestamp: at * 1000,
		...fields,
	});

/** A project over these records, its clock at `at`. */
async function project(rows: LogRow[], at: string): Promise<LogsAlertsProject> {
	const { engine, done } = logsEngine(rows);
	cleanups.push(done);
	return logsAlertsProject(nodeSql(), nodeSql(), { at, engine, build: LOCAL });
}

const ok = (answer: { status: number; body: Json }, status: number) =>
	expect(answer.status, JSON.stringify(answer.body).slice(0, 600)).toBe(status);

interface Bucket {
	timestamp: string;
	count: number;
	threshold_breached: boolean;
	state: string;
	notification: string;
	reason: string;
}

describe.skipIf(!hasDuckDb())("test_alerts_api.py: TestLogsAlertAPI's simulate", () => {
	const FROZEN = "2025-12-16T10:30:00Z";
	const BUCKETS_FROM = Date.parse("2025-12-16T10:00:00Z");

	/**
	 * `_mock_cadence_buckets`: each `(offset, count)` as `count` error records
	 * in the five-minute bucket `offset` minutes after 10:00.
	 */
	const cadenceBuckets = (offsetCounts: Array<[number, number]>): LogRow[] =>
		offsetCounts.flatMap(([offset, count]) =>
			Array.from({ length: count }, (_, i) =>
				record(BUCKETS_FROM + offset * MINUTE + 30 * SECOND + i * 10, { severity_text: "error" }),
			),
		);

	/** `_simulate_payload`. */
	const payload = (overrides: Json = {}): Json => ({
		severity_levels: ["error"],
		threshold_count: 100,
		threshold_operator: "above",
		window_minutes: 5,
		from: "-24h",
		...overrides,
	});

	async function simulated(rows: LogRow[], overrides: Json = {}) {
		const p = await project(rows, FROZEN);
		const response = await p.call("POST", `${BASE}/simulate`, payload(overrides));
		ok(response, 200);
		return response.body as Json & {
			buckets: Bucket[];
			fire_count: number;
			resolve_count: number;
			total_buckets: number;
		};
	}

	it("test_simulate_returns_response_shape", async () => {
		const data = await simulated(
			cadenceBuckets([
				[0, 50],
				[5, 20],
			]),
		);
		for (const key of ["buckets", "fire_count", "resolve_count", "total_buckets"]) {
			expect(data).toHaveProperty(key);
		}
		expect(data.total_buckets).toBeGreaterThan(0);
		const bucket = data.buckets[0] as Bucket;
		for (const key of ["threshold_breached", "state", "notification"]) {
			expect(bucket).toHaveProperty(key);
		}
	});

	it("test_simulate_fills_empty_minutes", async () => {
		// Two buckets ten minutes apart: every five-minute bucket of the day between and around them.
		const data = await simulated(
			cadenceBuckets([
				[0, 50],
				[10, 200],
			]),
			{ window_minutes: 5 },
		);
		expect(data.total_buckets).toBeGreaterThan(10);
		expect(data.buckets).toHaveLength(data.total_buckets);
	});

	it.each([
		// One bucket above the threshold: fires once.
		[
			"fires",
			[[0, 150]],
			{ threshold_count: 100, threshold_operator: "above", window_minutes: 5 },
			{ fire: 1 },
		],
		// It fires, and five minutes on its count is 0: resolves.
		[
			"fires_and_resolves",
			[
				[0, 150],
				[5, 0],
			],
			{ threshold_count: 100, threshold_operator: "above", window_minutes: 5 },
			{ fire: 1, resolve: 1 },
		],
	] as Array<[string, Array<[number, number]>, Json, { fire?: number; resolve?: number }]>)(
		"test_simulate_rolling_window: %s",
		async (_name, buckets, overrides, expected) => {
			const data = await simulated(cadenceBuckets(buckets), overrides);
			if (expected.fire !== undefined)
				expect(data.fire_count).toBeGreaterThanOrEqual(expected.fire);
			if (expected.resolve !== undefined) {
				expect(data.resolve_count).toBeGreaterThanOrEqual(expected.resolve);
			}
		},
	);

	it("test_simulate_n_of_m_delays_firing", async () => {
		// 2 of 3: the first breach alone does not fire; the second does.
		const data = await simulated(
			cadenceBuckets([
				[0, 150],
				[5, 150],
			]),
			{
				threshold_count: 100,
				threshold_operator: "above",
				evaluation_periods: 3,
				datapoints_to_alarm: 2,
				window_minutes: 5,
			},
		);
		const counted = data.buckets.filter((bucket) => bucket.count > 0);
		expect(counted[0]?.state).toBe("not_firing");
		expect(counted[1]?.state).toBe("firing");
		expect(counted[1]?.notification).toBe("fire");
	});

	it("test_simulate_cooldown_suppresses_renotification", async () => {
		// Two spikes ten minutes apart: the second's fire falls within the first's cooldown.
		const data = await simulated(
			cadenceBuckets([
				[0, 200],
				[10, 200],
			]),
			{
				threshold_count: 100,
				threshold_operator: "above",
				cooldown_minutes: 15,
				window_minutes: 5,
			},
		);
		const counted = data.buckets.filter((bucket) => bucket.count > 0);
		expect(counted[0]?.notification).toBe("fire");
		expect(counted[1]?.state).toBe("firing");
		expect(counted[1]?.notification).toBe("none");
		expect(data.fire_count).toBe(1);
	});

	it("test_simulate_empty_results", async () => {
		const data = await simulated([]);
		expect(data.fire_count).toBe(0);
		expect(data.resolve_count).toBe(0);
		expect(data.buckets.every((bucket) => bucket.count === 0)).toBe(true);
	});

	it("test_simulate_echoes_threshold_config", async () => {
		const data = await simulated(cadenceBuckets([[0, 10]]), {
			threshold_count: 42,
			threshold_operator: "below",
		});
		expect(data.threshold_count).toBe(42);
		expect(data.threshold_operator).toBe("below");
	});

	it("test_simulate_rolling_window_excludes_current_bucket", async () => {
		// A check at T counts [T − window, T): the bucket starting at T is the future.
		const data = await simulated(
			cadenceBuckets([
				[0, 0],
				[5, 100],
				[10, 0],
				[15, 0],
				[20, 0],
			]),
			{ window_minutes: 10, threshold_count: 50, from: "-1h" },
		);
		const byOffset = new Map(
			data.buckets.map((bucket) => [
				(Date.parse(bucket.timestamp) - BUCKETS_FROM) / MINUTE,
				bucket.count,
			]),
		);
		const expected = { 0: 0, 5: 0, 10: 100, 15: 100, 20: 0 };
		for (const [offset, count] of Object.entries(expected)) {
			expect([Number(offset), byOffset.get(Number(offset))]).toEqual([Number(offset), count]);
		}
	});

	it("is priced and read as a logs question: a dry run reads nothing, `max_bytes` holds (plovent's own)", async () => {
		const { engine, done } = logsEngine(cadenceBuckets([[0, 150]]));
		cleanups.push(done);
		const p = await logsAlertsProject(nodeSql(), nodeSql(), {
			at: FROZEN,
			engine,
			build: LOCAL,
			tableFiles: async () => ({
				snapshot_id: "1",
				files: [
					{
						content: 0,
						file_size: 50_000_000,
						record_count: 1_000_000,
						ingest: {
							min: Date.parse("2025-12-01T00:00:00Z"),
							max: Date.parse("2025-12-31T00:00:00Z"),
						},
						columns: {
							project_id: 1_000_000,
							timestamp: 4_000_000,
							__ingest_ts: 1_000_000,
							severity_text: 1_000_000,
						},
					},
				],
			}),
		});
		const dry = await p.call("POST", `${BASE}/simulate`, payload({ dry_run: true }));
		ok(dry, 200);
		expect(dry.body.buckets).toBeNull();
		expect(((dry.body.meta as Json).estimate as Json).bytes).toBeGreaterThan(0);
		const capped = await p.call("POST", `${BASE}/simulate`, payload({ max_bytes: 1 }));
		ok(capped, 422);
		expect(capped.body.code).toBe("over_budget");
	});
});

describe.skipIf(!hasDuckDb())("test_alerts_api.py: TestSimulateEvaluatorParity", () => {
	const SERVICE = "parity_test_service";
	const BASE_TIME = Date.parse("2025-12-16T10:00:00Z");
	const BUCKET_COUNTS = [5, 0, 12, 3, 0, 8, 25, 0, 1, 0, 7, 4];
	const rows = BUCKET_COUNTS.flatMap((count, index) =>
		Array.from({ length: count }, (_, i) =>
			record(BASE_TIME + index * 5 * MINUTE + 30 * SECOND + i * 5 * SECOND, {
				service_name: SERVICE,
				body: "parity test",
			}),
		),
	);

	it.each([
		["c1_w5_m3", 1, 5, 3],
		["c5_w15_m3", 5, 15, 3],
		["c10_w30_m3", 10, 30, 3],
	])(
		"test_simulator_rolling_count_matches_evaluator_at_cadence_steps: %s",
		async (_name, cadence, window, m) => {
			const p = await project(rows, "2025-12-16T11:30:00Z");
			const simulation = await p.call("POST", `${BASE}/simulate`, {
				service_names: [SERVICE],
				threshold_count: 100,
				threshold_operator: "above",
				window_minutes: window,
				check_interval_minutes: cadence,
				evaluation_periods: m,
				datapoints_to_alarm: 1,
				from: "-2h",
			});
			ok(simulation, 200);
			const simulated = new Map(
				(simulation.body.buckets as Bucket[]).map((bucket) => [
					Date.parse(bucket.timestamp),
					bucket.count,
				]),
			);
			const end = BASE_TIME + BUCKET_COUNTS.length * 5 * MINUTE + window * MINUTE;
			let compared = 0;
			for (let nca = BASE_TIME; nca <= end; nca += cadence * MINUTE) {
				const count = simulated.get(nca);
				if (count === undefined) continue;
				const [result] = await askLogsAlertCounts(
					p.env,
					p.api,
					[
						{
							scope: { severity_levels: [], service_names: [SERVICE], filters: [] },
							next_check_at: nca,
							window_minutes: window,
							evaluation_periods: m,
							check_interval_minutes: cadence,
						},
					],
					nca,
				);
				const counts = result && "counts" in result ? result.counts : null;
				expect([new Date(nca).toISOString(), counts?.at(-1)]).toEqual([
					new Date(nca).toISOString(),
					count,
				]);
				compared++;
			}
			expect(compared).toBeGreaterThan(0);
		},
	);
});

describe.skipIf(!hasDuckDb())("test_alerts_api.py: TestSimulateEvaluatorLifecycleParity", () => {
	const BASE_TIME = Date.parse("2026-05-03T10:00:00Z");

	/** `_insert_logs`: each minute's records, fifteen seconds in. */
	const minutes = (service: string, countsPerMinute: number[]): LogRow[] =>
		countsPerMinute.flatMap((count, minute) =>
			Array.from({ length: count }, (_, i) =>
				record(BASE_TIME + minute * MINUTE + 15 * SECOND + i * 10, {
					service_name: service,
					body: "lifecycle test",
				}),
			),
		);

	/** `_make_alert`: through the API, its cadence written as PostHog's model takes it. */
	async function made(p: LogsAlertsProject, service: string, overrides: Json = {}) {
		const { check_interval_minutes: cadence = 5, ...fields } = overrides;
		const response = await p.call("POST", BASE, {
			name: "Lifecycle test alert",
			service_names: [service],
			threshold_count: 100,
			threshold_operator: "above",
			window_minutes: 15,
			evaluation_periods: 3,
			datapoints_to_alarm: 2,
			cooldown_minutes: 0,
			enabled: true,
			...fields,
		});
		ok(response, 201);
		const id = response.body.id as string;
		p.sql.exec(
			"UPDATE logs_alerts SET check_interval_minutes = ? WHERE id = ?",
			cadence as number,
			id,
		);
		return { id, cadence: cadence as number };
	}

	type Transition = [string, "fire" | "resolve"];

	/**
	 * `_drive_evaluator`: a tick at each check time from `start` to `end`, the
	 * alert due at each on the canonical grid; its fires and resolves, each at
	 * its minute.
	 */
	async function driven(
		p: LogsAlertsProject,
		alert: { id: string; cadence: number },
		start: number,
		end: number,
	): Promise<Transition[]> {
		for (let nca = start; nca <= end; nca += alert.cadence * MINUTE) {
			p.sql.exec("UPDATE logs_alerts SET next_check_at = ? WHERE id = ?", nca, alert.id);
			p.travel(nca);
			await p.tick();
		}
		return p.sql
			.exec<{ created_at: number; state_before: string; state_after: string }>(
				"SELECT created_at, state_before, state_after FROM logs_alert_events WHERE alert_id = ? ORDER BY created_at, id",
				alert.id,
			)
			.toArray()
			.flatMap((row): Transition[] => {
				const at = new Date(Math.floor(row.created_at / MINUTE) * MINUTE).toISOString();
				if (row.state_before === "not_firing" && row.state_after === "firing")
					return [[at, "fire"]];
				if (row.state_before === "firing" && row.state_after === "not_firing")
					return [[at, "resolve"]];
				return [];
			});
	}

	/** `_run_simulator`: its fires and resolves. */
	async function simulatedTransitions(p: LogsAlertsProject, body: Json): Promise<Transition[]> {
		const response = await p.call("POST", `${BASE}/simulate`, body);
		ok(response, 200);
		return (response.body.buckets as Bucket[]).flatMap((bucket): Transition[] =>
			bucket.notification === "fire" || bucket.notification === "resolve"
				? [[new Date(Date.parse(bucket.timestamp)).toISOString(), bucket.notification]]
				: [],
		);
	}

	/** `_filter_events_to_window`. */
	const within = (events: Transition[], start: number, end: number) =>
		events.filter(([at]) => Date.parse(at) >= start && Date.parse(at) <= end);

	it("test_old_burst_does_not_fire_at_later_nca", async () => {
		const service = "lifecycle_parity_test_old_burst";
		const p = await project(
			minutes(service, [...Array(30).fill(50), ...Array(50).fill(0)]),
			"2026-05-03T09:00:00Z",
		);
		const alert = await made(p, service);
		const start = BASE_TIME + 60 * MINUTE;
		const end = BASE_TIME + 80 * MINUTE;
		expect(within(await driven(p, alert, start, end), start, end)).toEqual([]);
	});

	it("test_only_one_rolling_window_breaches_does_not_fire", async () => {
		const service = "lifecycle_parity_test_one_window";
		const p = await project(
			minutes(service, [...Array(20).fill(0), ...Array(15).fill(8), ...Array(40).fill(0)]),
			"2026-05-03T09:00:00Z",
		);
		const alert = await made(p, service);
		const start = BASE_TIME;
		const end = BASE_TIME + 70 * MINUTE;
		expect(within(await driven(p, alert, start, end), start, end)).toEqual([]);
	});

	it.each([
		["cadence_1min_window_5", 1, 5],
		["cadence_5min_window_15", 5, 15],
		["cadence_10min_window_30", 10, 30],
	])("test_lifecycle_parity_at_cadence: %s", async (name, cadence, window) => {
		// Quiet, a 30-minute burst at 30 a minute, quiet long enough for every window to slide off it.
		const service = `lifecycle_parity_test_${name}`;
		const p = await project(
			minutes(service, [...Array(30).fill(0), ...Array(30).fill(30), ...Array(60).fill(0)]),
			"2026-05-03T09:00:00Z",
		);
		const alert = await made(p, service, {
			check_interval_minutes: cadence,
			window_minutes: window,
			evaluation_periods: 3,
			datapoints_to_alarm: 2,
		});
		const start = BASE_TIME;
		const end = BASE_TIME + 110 * MINUTE;
		p.travel(end + cadence * MINUTE);
		const simulated = within(
			await simulatedTransitions(p, {
				service_names: [service],
				threshold_count: 100,
				threshold_operator: "above",
				window_minutes: window,
				evaluation_periods: 3,
				datapoints_to_alarm: 2,
				cooldown_minutes: 0,
				from: "-3h",
				check_interval_minutes: cadence,
			}),
			start,
			end,
		);
		const evaluated = within(await driven(p, alert, start, end), start, end);
		expect(evaluated).toEqual(simulated);
		expect(evaluated.some(([, kind]) => kind === "fire")).toBe(true);
		expect(evaluated.some(([, kind]) => kind === "resolve")).toBe(true);
	});
});
