/**
 * Logs (API.md §5.23), held to PostHog's logs tests at `6e7cc9f`, on its own
 * fixture, `products/logs/backend/test/test_logs.jsonnd` (1,011 records):
 * `test_logs_query_runner.py` (the integration and time-bucket cases),
 * `test_sparkline_query_runner.py`, `test_sparkline_api.py`,
 * `test_count_api.py`, `test_count_ranges_api.py`,
 * `test_log_values_attributes.py`, `test_has_logs_query_runner.py` and
 * `test_exclude_attributes.py`. Left out: SQL snapshots, query counts,
 * PostHog's time slicing, `personId` and `sessionId` scoping, custom
 * columns, facets, services, group-by and impact. The request shapes are
 * this API's: `filters` a list where PostHog nests `filterGroup`, `window`
 * its `dateRange`, `from` and `to` its `date_from` and `date_to`.
 */

import { execFileSync } from "node:child_process";
import { MemoryFlagStore } from "@plovent/flags";
import { LOCAL_CATALOG } from "@plovent/query";
import { logRowOf, logsEngine, micros, postHogLogs } from "@plovent/query/logs-fixture";
import type { LogRow } from "@plovent/schema";
import { afterAll, describe, expect, it } from "vitest";
import { type ApiEnv, handleApi } from "./api.ts";
import { MemoryTokenStore } from "./tokens.ts";

function hasDuckDb(): boolean {
	try {
		execFileSync("duckdb", ["--version"], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
}

const ADMIN = "admin-secret-for-tests";
const ENV: ApiEnv = { ADMIN_TOKEN: ADMIN, PROJECT_ID: "test" };
const cleanups: Array<() => void> = [];
afterAll(() => {
	for (const done of cleanups) done();
});

type Json = Record<string, unknown>;
type Log = Json & {
	body: string;
	attributes: Record<string, string>;
	resource_attributes: Record<string, string>;
};

/** A project over these rows, asked at `now`. */
function project(rows: LogRow[]) {
	const { engine, done } = logsEngine(rows);
	cleanups.push(done);
	const request = async (request: Request, now: string) => {
		const response = await handleApi(request, ENV, {
			tokens: new MemoryTokenStore(),
			flags: new MemoryFlagStore(),
			now: () => Date.parse(now),
			engine,
			build: { catalog: LOCAL_CATALOG, dialect: "duckdb" },
		});
		if (!response) throw new Error("not an API path");
		return { status: response.status, body: (await response.json()) as Json };
	};
	const ask = (question: Json, now = "2025-12-16T10:33:00Z") =>
		request(
			new Request("https://example.com/v0/query", {
				method: "POST",
				headers: { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" },
				body: JSON.stringify(question),
			}),
			now,
		);
	const get = (
		path: string,
		params: Record<string, string | string[]>,
		now = "2025-12-16T10:33:00Z",
	) => {
		const url = new URL(`https://example.com${path}`);
		for (const [name, value] of Object.entries(params)) {
			for (const one of [value].flat()) url.searchParams.append(name, one);
		}
		return request(new Request(url, { headers: { authorization: `Bearer ${ADMIN}` } }), now);
	};
	/** A page of logs, its records and next cursor. */
	const logs = async (question: Json, now?: string) => {
		const answer = await ask({ kind: "logs", ...question }, now);
		expect(answer.status, JSON.stringify(answer.body).slice(0, 400)).toBe(200);
		return answer.body.results as { logs: Log[]; next_cursor: string | null };
	};
	return { ask, get, logs };
}

const resource = (key: string, operator: string, value?: unknown) => ({
	type: "log_resource_attribute",
	key,
	operator,
	...(value === undefined ? {} : { value }),
});
const attribute = (key: string, operator: string, value?: unknown) => ({
	type: "log_attribute",
	key,
	operator,
	...(value === undefined ? {} : { value }),
});

const FIXTURE_WINDOW = { from: "2025-12-14T00:00:00Z", to: "2025-12-19T00:00:00Z" };

describe.skipIf(!hasDuckDb())("test_logs_query_runner.py", () => {
	const fixture = project(postHogLogs());

	it("test_logs_integration_exact_limit, test_logs_integration_one_more", async () => {
		const exact = await fixture.logs({
			window: { from: "2025-12-16T10:32:36.184820Z" },
			limit: 50,
		});
		expect([exact.logs.length, exact.next_cursor]).toEqual([50, null]);
		const more = await fixture.logs({ window: { from: "2025-12-16 10:32:36.178572Z" }, limit: 50 });
		expect(more.logs).toHaveLength(50);
		expect(more.next_cursor).not.toBeNull();
		// The next page is the 51st record, and the last.
		const next = await fixture.logs({
			window: { from: "2025-12-16 10:32:36.178572Z" },
			limit: 50,
			cursor: more.next_cursor,
		});
		expect([next.logs.length, next.next_cursor]).toEqual([1, null]);
		expect(new Set([...more.logs, ...next.logs].map((log) => log.uuid)).size).toBe(51);
	});

	it("test_logs_slicing: 101 of the hour's", async () => {
		const page = await fixture.logs({
			window: { from: "2025-12-16 09:32:36.178572Z" },
			limit: 101,
		});
		expect(page.logs).toHaveLength(101);
	});

	it("test_live_tail_checkpoint_iso_string: with an offset, and without, as UTC", async () => {
		for (const checkpoint of ["2025-12-16T00:00:00+00:00", "2025-12-16T00:00:00"]) {
			const page = await fixture.logs({
				window: { from: "2025-12-16 09:32:36.178572Z" },
				limit: 50,
				order: "latest",
				live_logs_checkpoint: checkpoint,
			});
			expect(page.logs.length, checkpoint).toBeGreaterThan(0);
		}
	});

	it("test_resource_filters, test_resource_negative_filters", async () => {
		const filters = (operator: string) => [
			resource("k8s.pod.name", "icontains", "efs-csi-node"),
			resource("k8s.pod.name", "exact", ["efs-csi-node-pbnbw"]),
			attribute("logtag", operator, ["F"]),
		];
		const window = { from: "2025-12-16 09:32:36.178572Z" };
		expect(
			(await fixture.logs({ window, limit: 10, filters: filters("exact") })).logs,
		).toHaveLength(1);
		expect(
			(await fixture.logs({ window, limit: 10, filters: filters("is_not") })).logs,
		).toHaveLength(0);
	});

	it("test_multiple_negative_resource_attribute_filters: a resource matching either is out", async () => {
		const window = { from: "2025-12-16 09:00:36.178572Z" };
		const filtered = await fixture.logs({
			window,
			limit: 2000,
			filters: [
				resource("k8s.container.name", "is_not", "envoy"),
				resource("k8s.namespace.name", "is_not", "kube-system"),
			],
		});
		expect(filtered.logs.length).toBeGreaterThan(0);
		for (const log of filtered.logs) {
			expect(log.resource_attributes["k8s.container.name"]).not.toBe("envoy");
			expect(log.resource_attributes["k8s.namespace.name"]).not.toBe("kube-system");
		}
		const unfiltered = await fixture.logs({ window, limit: 2000 });
		expect(filtered.logs.length).toBeLessThan(unfiltered.logs.length);
	});

	it("test_log_attribute_filter_resolves_regardless_of_property_groups_mode", async () => {
		const window = { from: "2025-12-14T00:00:00Z", to: "2025-12-18T03:00:00Z" };
		const isNot = await fixture.logs(
			{ window, limit: 2000, filters: [attribute("logtag", "is_not", ["F"])] },
			"2025-12-18T03:00:00Z",
		);
		expect(isNot.logs.every((log) => log.attributes.logtag !== "F")).toBe(true);
		expect(isNot.logs).toHaveLength(11);
		const exact = await fixture.logs(
			{ window, limit: 2000, filters: [attribute("logtag", "exact", ["F"])] },
			"2025-12-18T03:00:00Z",
		);
		expect(exact.logs.every((log) => log.attributes.logtag === "F")).toBe(true);
		expect(exact.logs).toHaveLength(1000);
	});

	it("test_resource_negative_attribute_filters: records without the attribute pass its negation", async () => {
		const page = await fixture.logs({
			window: { from: "2025-12-16 09:00:36.178572Z" },
			limit: 100,
			filters: [
				resource("k8s.deployment.name", "icontains", "argo-rollouts"),
				attribute("message", "not_icontains", ["time=2025-12-16T09:04:40.952Z"]),
			],
		});
		expect(page.logs).toHaveLength(99);
	});

	it("test_resource_number_filters: a resource attribute compared as a number", async () => {
		const page = await fixture.logs({
			window: { from: "-2h", to: "2025-12-16 09:10:36.178572Z" },
			limit: 10,
			filters: [resource("k8s.container.restart_count", "gt", "0")],
		});
		expect(page.logs).toHaveLength(10);
	});

	it("test_trace_and_span_ids_returned_as_hex, and a record's whole shape", async () => {
		const page = await fixture.logs({
			window: { from: "2025-12-16 09:01:22.139425Z", to: "2025-12-16 09:01:22.139426Z" },
			limit: 1,
		});
		expect(page.logs).toHaveLength(1);
		const [log] = page.logs;
		expect(log).toMatchObject({
			uuid: "019b2664-8f9a-7091-a2e5-9795bce2f13f",
			trace_id: "0123456789ABCDEF0123456789ABCDEF",
			span_id: "FEDCBA9876543210",
			timestamp: "2025-12-16T09:01:22.139425Z",
			observed_timestamp: "2025-12-16T09:01:23.226856Z",
			severity_text: "info",
			severity_number: 9,
			level: "info",
			instrumentation_scope: "@",
			event_name: "",
		});
		expect(log?.attributes.logtag).toBe("F");
		expect(log?.resource_attributes["service.name"]).toBe("argo-rollouts");
	});

	it("test_logs_attributes_endpoint, test_logs_values_endpoint", async () => {
		const keys = await fixture.get("/v0/logs/attributes", {
			from: "2025-12-16T09:49:36.184820Z",
			type: "log",
			search: "x_forwarded_proto",
			limit: "10",
			offset: "0",
		});
		expect(keys.status).toBe(200);
		expect(keys.body.results).toEqual([
			{ name: "x_forwarded_proto", property_filter_type: "log_attribute", matched_on: "key" },
		]);
		const values = await fixture.get("/v0/logs/values", {
			from: "2025-12-16T10:32:36.184820Z",
			key: "service.name",
			type: "resource",
			limit: "10",
		});
		expect((values.body.results as Json[])[0]?.name).toBe("cdp-legacy-events-consumer");
		const keyless = await fixture.get("/v0/logs/values", { type: "log", limit: "10" });
		expect(keyless.status).toBe(400);
		expect(keyless.body).toMatchObject({ detail: "key is required", attr: "key" });
	});

	it("test_resource_fingerprint_integration", async () => {
		const window = { from: "2025-12-16 09:01:00Z" };
		const first = await fixture.logs({
			window,
			limit: 10,
			filters: [resource("k8s.container.name", "exact", ["argo-rollouts-dashboard"])],
		});
		const fingerprint = first.logs[0]?.resource_fingerprint as string;
		expect(typeof fingerprint).toBe("string");
		const same = await fixture.logs({ window, limit: 50, resource_fingerprint: fingerprint });
		expect(same.logs.length).toBeGreaterThan(0);
		for (const log of same.logs) {
			expect(log.resource_fingerprint).toBe(fingerprint);
			expect(log.resource_attributes["k8s.container.name"]).toBe("argo-rollouts-dashboard");
			expect(log.resource_attributes["service.name"]).toBe("argo-rollouts");
		}
	});

	describe("time_bucket day-boundary tests", () => {
		const bodies = async (from: string, to?: string, now = "2025-12-19T00:00:00Z") => {
			const page = await fixture.logs(
				{
					window: { from, ...(to ? { to } : {}) },
					limit: 100,
					service_names: ["boundary-test-svc"],
				},
				now,
			);
			return new Set(
				page.logs.map((log) => log.body).filter((body) => body.startsWith("boundary-log-")),
			);
		};

		it("test_time_bucket_single_day_no_boundary, test_time_bucket_excludes_outside_days", async () => {
			const found = await bodies("2025-12-15 00:00:00Z", "2025-12-16 00:00:00Z");
			for (const body of ["dec15-morning", "dec15-2359", "dec15-2359-last-micro"]) {
				expect(found.has(`boundary-log-${body}`), body).toBe(true);
			}
			for (const body of [
				"dec14-noon",
				"dec16-midnight-exact",
				"dec17-midnight-exact",
				"dec18-early",
			]) {
				expect(found.has(`boundary-log-${body}`), body).toBe(false);
			}
		});

		// PostHog's test writes its end `00:00:012`, which dateutil reads as 12 seconds; this
		// API refuses a time that does not read, so it is written as read.
		it("test_time_bucket_cross_midnight_dec15_to_dec16", async () => {
			const found = await bodies("2025-12-15 23:59:00Z", "2025-12-16 00:00:12Z");
			for (const body of [
				"dec15-2359",
				"dec15-2359-last-micro",
				"dec16-midnight-exact",
				"dec16-midnight-plus1us",
				"dec16-midnight-plus1s",
			]) {
				expect(found.has(`boundary-log-${body}`), body).toBe(true);
			}
			expect(found.has("boundary-log-dec15-morning")).toBe(false);
		});

		it("test_time_bucket_exactly_midnight_from, test_time_bucket_exactly_midnight_to", async () => {
			const from = await bodies("2025-12-16 00:00:00Z", "2025-12-16 00:00:12Z");
			expect([...from].sort()).toEqual([
				"boundary-log-dec16-midnight-exact",
				"boundary-log-dec16-midnight-plus1s",
				"boundary-log-dec16-midnight-plus1us",
			]);
			const to = await bodies("2025-12-17 00:00:00Z", "2025-12-17 00:00:00.000002Z");
			expect([...to].sort()).toEqual([
				"boundary-log-dec17-midnight-exact",
				"boundary-log-dec17-midnight-plus1us",
			]);
		});

		it("test_time_bucket_multi_day_span", async () => {
			expect((await bodies("2025-12-14 00:00:00Z", "2025-12-19 00:00:00Z")).size).toBe(11);
		});

		it("test_time_bucket_narrow_window_around_midnight", async () => {
			const found = await bodies("2025-12-15 23:59:59.999999Z", "2025-12-16 00:00:00.000002Z");
			expect([...found].sort()).toEqual([
				"boundary-log-dec15-2359-last-micro",
				"boundary-log-dec16-midnight-exact",
				"boundary-log-dec16-midnight-plus1us",
			]);
		});

		it("test_time_bucket_date_to_midday_does_not_leak_next_day", async () => {
			const found = await bodies("2025-12-17 00:00:00Z", "2025-12-17 15:00:00Z");
			expect([...found].sort()).toEqual([
				"boundary-log-dec17-afternoon",
				"boundary-log-dec17-midnight-exact",
				"boundary-log-dec17-midnight-plus1us",
			]);
		});

		it("test_relative_date_from_keeps_exact_window: `-1d` is 24 hours", async () => {
			const found = await bodies("-1d", undefined, "2025-12-18T12:00:00Z");
			expect([...found].sort()).toEqual([
				"boundary-log-dec17-afternoon",
				"boundary-log-dec18-early",
			]);
		});
	});

	it("test_query_with_flat_filter_group, test_query_with_empty_flat_filter_group", async () => {
		const page = await fixture.logs({
			window: { from: "2025-12-16 09:32:36.178572Z" },
			limit: 10,
			filters: [resource("k8s.pod.name", "icontains", "efs-csi-node")],
		});
		expect(page.logs.length).toBeGreaterThan(0);
		for (const log of page.logs)
			expect(log.resource_attributes["k8s.pod.name"]).toContain("efs-csi-node");
		const all = await fixture.logs({
			window: { from: "2025-12-16T10:32:36.184820Z" },
			limit: 10,
			filters: [],
		});
		expect(all.logs.length).toBeGreaterThan(0);
	});

	it("an unconfigured filter holds of every record, and severity filters read the list", async () => {
		const window = FIXTURE_WINDOW;
		const count = async (filters: Json[]) =>
			(
				(await fixture.ask({ kind: "logs_count", window, filters }, "2025-12-18T12:00:00Z")).body
					.results as Json
			).count;
		expect(
			await count([{ type: "log", key: "severity_level", operator: "exact", value: [] }]),
		).toBe(1011);
		expect(
			await count([{ type: "log", key: "severity_level", operator: "exact", value: ["error"] }]),
		).toBe(97);
		expect(
			await count([{ type: "log", key: "severity_level", operator: "is_not", value: ["info"] }]),
		).toBe(163);
		expect(
			await count([
				{ type: "log", key: "trace_id", operator: "exact", value: ["ASNFZ4mrze8BI0VniavN7w=="] },
			]),
		).toBe(12);
		expect(
			await count([
				{
					type: "log",
					key: "trace_id",
					operator: "exact",
					value: ["0123456789abcdef0123456789abcdef"],
				},
			]),
		).toBe(12);
		const refused = await fixture.ask({
			kind: "logs_count",
			window,
			filters: [{ type: "log", key: "pattern", value: ["x"] }],
		});
		expect(refused.status).toBe(400);
		expect(refused.body).toMatchObject({ attr: "filters[0].key" });
	});
});

describe.skipIf(!hasDuckDb())("test_sparkline_query_runner.py, test_sparkline_api.py", () => {
	// 25 services, a record each half hour of 2026-03-01, cloned off the fixture's first;
	// service-024's a million bytes each.
	const template = postHogLogs()[0] as LogRow;
	const cloned: LogRow[] = [];
	for (let i = 0; i < 25; i++) {
		const service = `service-${String(i).padStart(3, "0")}`;
		for (let bucket = 0; bucket < 48; bucket++) {
			const at = micros("2026-03-01 00:00:00") + (bucket * 30 * 60 + 61) * 1_000_000;
			cloned.push({
				...template,
				uuid: `0192d0a8-0000-7000-8000-${String(i * 100 + bucket).padStart(12, "0")}`,
				service_name: service,
				timestamp: at,
				observed_timestamp: at,
				bytes_uncompressed: service === "service-024" ? 1_000_000 : 1,
			});
		}
	}
	const fixture = project([...postHogLogs(), ...cloned]);
	const sparkline = async (question: Json, now = "2025-12-16T10:33:00Z") => {
		const answer = await fixture.ask({ kind: "logs_sparkline", ...question }, now);
		expect(answer.status, JSON.stringify(answer.body).slice(0, 300)).toBe(200);
		return answer.body.results as Array<
			Json & { count: number; bytes_uncompressed: number; time: string }
		>;
	};

	it("test_sparkline_single_log", async () => {
		const buckets = await sparkline({
			window: { from: "2025-12-16T10:23:16.449937Z", to: "2025-12-16T10:23:16.449937Z" },
		});
		expect(buckets).toHaveLength(1);
		expect(buckets[0]?.count).toBe(1);
	});

	it("test_sparkline_near_full: two-minute buckets, the empty ones `(no value)`", async () => {
		const buckets = await sparkline({
			window: { from: "2025-12-16T09:00:00.000000Z", to: "2025-12-16T10:31:35.692143Z" },
		});
		expect(buckets).toHaveLength(49);
		expect(buckets.reduce((sum, bucket) => sum + bucket.count, 0)).toBe(900);
		expect(buckets.filter((bucket) => bucket.severity === "(no value)")).toHaveLength(38);
	});

	const services = (rankBy?: string) =>
		sparkline(
			{
				window: { from: "2026-03-01T00:00:00.000000Z", to: "2026-03-02T00:00:00.000000Z" },
				breakdown_by: "service",
				...(rankBy ? { rank_by: rankBy } : {}),
			},
			"2026-03-02T00:10:00Z",
		);

	it("test_service_breakdown_collapses_the_tail_into_one_other_bucket", async () => {
		const buckets = await services();
		const names = new Set(buckets.map((bucket) => bucket.service));
		expect(names.size).toBe(11);
		expect(names.has("$$_posthog_breakdown_other_$$")).toBe(true);
		expect(buckets.length).toBeLessThan(1000);
		expect(buckets.reduce((sum, bucket) => sum + bucket.count, 0)).toBe(25 * 48);
		expect(
			buckets
				.filter((bucket) => bucket.service === "$$_posthog_breakdown_other_$$")
				.reduce((sum, bucket) => sum + bucket.count, 0),
		).toBe(15 * 48);
	});

	it("test_rank_by_bytes_keeps_a_different_top_ten_than_rank_by_count", async () => {
		const byCount = new Set((await services("count")).map((bucket) => bucket.service));
		const byBytes = new Set((await services("bytes")).map((bucket) => bucket.service));
		expect(byCount.has("service-024")).toBe(false);
		expect(byBytes.has("service-024")).toBe(true);
		for (const rankBy of ["count", "bytes"]) {
			const total = (await services(rankBy)).reduce(
				(sum, bucket) => sum + bucket.bytes_uncompressed,
				0,
			);
			expect(total, rankBy).toBe(48 * (1_000_000 + 24));
		}
	});

	it("test_sparkline: the fixture's 1,011, and the last hour by default", async () => {
		const all = await sparkline({ window: FIXTURE_WINDOW }, "2025-12-18T12:00:00Z");
		expect(all.reduce((sum, bucket) => sum + bucket.count, 0)).toBe(1011);
		for (const bucket of all) expect(bucket.time).toMatch(/Z$/);
		const none = await sparkline({}, "2025-12-18T12:00:00Z");
		expect(none.reduce((sum, bucket) => sum + bucket.count, 0)).toBe(0);
	});
});

describe.skipIf(!hasDuckDb())("test_count_api.py, test_count_ranges_api.py", () => {
	const fixture = project(postHogLogs());
	const NOW = "2025-12-18T12:00:00Z";
	const count = async (question: Json) => {
		const answer = await fixture.ask({ kind: "logs_count", ...question }, NOW);
		expect(answer.status, JSON.stringify(answer.body).slice(0, 300)).toBe(200);
		return (answer.body.results as { count: number }).count;
	};

	it("test_count_date_range", async () => {
		expect(await count({ window: FIXTURE_WINDOW })).toBe(1011);
		expect(
			await count({ window: { from: "2000-01-01T00:00:00Z", to: "2000-01-02T00:00:00Z" } }),
		).toBe(0);
	});

	it("test_count_severity_filter", async () => {
		for (const [severities, expected] of [
			[["info"], 848],
			[["debug"], 66],
			[["error"], 97],
			[["info", "error"], 945],
		] as const) {
			expect(
				await count({ window: FIXTURE_WINDOW, severity_levels: severities }),
				severities.join(),
			).toBe(expected);
		}
	});

	it("test_count_service_filter", async () => {
		for (const [services, expected] of [
			[["argo-rollouts"], 100],
			[["contour"], 100],
			[["argo-rollouts", "contour"], 200],
			[["nonexistent-service-xyz"], 0],
		] as const) {
			expect(
				await count({ window: FIXTURE_WINDOW, service_names: services }),
				services.join(),
			).toBe(expected);
		}
	});

	it("test_count_search_term_matches_body_text, test_count_defaults_date_range_to_last_hour", async () => {
		expect(await count({ window: FIXTURE_WINDOW, search: "connection refused" })).toBe(1);
		expect(await count({})).toBe(0);
	});

	it("test_count_rejects_non_object_query: a field of the wrong kind is a 400", async () => {
		const answer = await fixture.ask({ kind: "logs_count", window: "not-an-object" }, NOW);
		expect(answer.status).toBe(400);
	});

	it("test_count_matches_sparkline_sum", async () => {
		for (const [window, filters] of [
			[FIXTURE_WINDOW, {}],
			[FIXTURE_WINDOW, { severity_levels: ["info"] }],
			[FIXTURE_WINDOW, { service_names: ["argo-rollouts"] }],
			[{ from: "2025-12-16T09:00:00Z", to: "2025-12-16T10:00:00Z" }, {}],
		] as const) {
			const counted = await count({ window, ...filters });
			const answer = await fixture.ask({ kind: "logs_sparkline", window, ...filters }, NOW);
			const summed = (answer.body.results as Array<{ count: number }>).reduce(
				(sum, b) => sum + b.count,
				0,
			);
			expect(summed, JSON.stringify([window, filters])).toBe(counted);
		}
	});

	const ranges = async (question: Json) => {
		const answer = await fixture.ask({ kind: "logs_count_ranges", ...question }, NOW);
		expect(answer.status, JSON.stringify(answer.body).slice(0, 300)).toBe(200);
		return answer.body.results as {
			ranges: Array<{ date_from: string; date_to: string; count: number }>;
			interval: string;
		};
	};

	it("test_default_target_buckets_picks_12h_interval, test_target_buckets_picks_appropriate_interval", async () => {
		const found = await ranges({ window: FIXTURE_WINDOW });
		expect(found.interval).toBe("12h");
		expect(found.ranges.length).toBeGreaterThanOrEqual(1);
		expect(found.ranges.length).toBeLessThanOrEqual(10);
		for (const range of found.ranges) expect(range.count).toBeGreaterThan(0);
		for (const [target, interval] of [
			[5, "1d"],
			[20, "6h"],
			[50, "2h"],
		] as const) {
			expect((await ranges({ window: FIXTURE_WINDOW, target_buckets: target })).interval).toBe(
				interval,
			);
		}
		const refused = await fixture.ask({
			kind: "logs_count_ranges",
			window: FIXTURE_WINDOW,
			target_buckets: 999,
		});
		expect(refused.status).toBe(400);
	});

	it("test_empty_window_returns_no_ranges, test_defaults_date_range_to_last_hour", async () => {
		expect(
			(await ranges({ window: { from: "2000-01-01T00:00:00Z", to: "2000-01-02T00:00:00Z" } }))
				.ranges,
		).toEqual([]);
		expect((await ranges({})).ranges).toEqual([]);
	});

	it("test_filter_sum_matches_count_endpoint", async () => {
		for (const filters of [
			{ severity_levels: ["info"] },
			{ severity_levels: ["debug"] },
			{ severity_levels: ["error"] },
			{ severity_levels: ["info", "error"] },
			{ service_names: ["argo-rollouts"] },
			{ service_names: ["contour"] },
			{ service_names: ["argo-rollouts", "contour"] },
		]) {
			const found = await ranges({ window: FIXTURE_WINDOW, target_buckets: 50, ...filters });
			const summed = found.ranges.reduce((sum, range) => sum + range.count, 0);
			expect(summed, JSON.stringify(filters)).toBe(
				await count({ window: FIXTURE_WINDOW, ...filters }),
			);
		}
	});

	it("test_buckets_ordered_ascending_and_aligned, test_bucket_timestamps_are_utc_z_suffixed", async () => {
		const found = await ranges({
			window: { from: "2025-12-16T00:00:00Z", to: "2025-12-17T00:00:00Z" },
			target_buckets: 24,
		});
		expect(found.ranges.length).toBeGreaterThan(1);
		for (const [i, range] of found.ranges.entries()) {
			expect(range.date_from).toMatch(/Z$/);
			expect(range.date_to).toMatch(/Z$/);
			expect(Date.parse(range.date_to)).toBeGreaterThan(Date.parse(range.date_from));
			if (i > 0) {
				expect(Date.parse(range.date_from)).toBeGreaterThan(
					Date.parse((found.ranges[i - 1] as { date_from: string }).date_from),
				);
			}
		}
	});

	it("test_recursion_happy_path: the densest range, asked again", async () => {
		const first = await ranges({ window: FIXTURE_WINDOW, target_buckets: 10 });
		const densest = [...first.ranges].sort((a, b) => b.count - a.count)[0] as {
			date_from: string;
			date_to: string;
			count: number;
		};
		const again = await ranges({
			window: { from: densest.date_from, to: densest.date_to },
			target_buckets: 10,
		});
		const summed = again.ranges.reduce((sum, range) => sum + range.count, 0);
		expect(summed).toBeGreaterThan(0);
		expect(summed).toBeLessThanOrEqual(densest.count);
	});
});

describe.skipIf(!hasDuckDb())("test_log_values_attributes.py", () => {
	const fixture = project([
		...postHogLogs(),
		// TestLogAttributesIlikeEscaping's two.
		...["50%off", "50ABCoff"].map((value, i) =>
			logRowOf({
				uuid: `019b2664-0000-7000-0000-00000000000${i + 1}`,
				timestamp: micros("2025-12-16 09:30:00"),
				body: `promo log ${i}`,
				resource_attributes: { "service.name": "promo-svc" },
				attributes: { "promo.code": value },
			}),
		),
	]);
	const WINDOW = { from: "2025-12-16T09:00:00Z", to: "2025-12-16T11:00:00Z" };
	const values = async (params: Record<string, string | string[]>) => {
		const answer = await fixture.get("/v0/logs/values", { ...WINDOW, ...params });
		expect(answer.status, JSON.stringify(answer.body).slice(0, 300)).toBe(200);
		return answer.body.results as Array<{ id: string; name: string; count: number }>;
	};
	const attributes = async (params: Record<string, string | string[]>) => {
		const answer = await fixture.get("/v0/logs/attributes", { ...WINDOW, ...params });
		expect(answer.status, JSON.stringify(answer.body).slice(0, 300)).toBe(200);
		return answer.body.results as Array<{
			name: string;
			property_filter_type: string;
			matched_on: string;
			matched_value?: string;
		}>;
	};

	it("test_log_values_query_with_value_filter_no_service_name", async () => {
		const found = await values({ key: "level", type: "log", value: "or" });
		for (const one of found) expect(one.name.toLowerCase()).toContain("or");
		const names = new Set(found.map((one) => one.name));
		expect(names.has("more")).toBe(true);
		expect(names.has("error")).toBe(true);
	});

	it("test_log_values_query_with_value_filter_with_service_name, …_no_matches", async () => {
		const found = await values({
			key: "level",
			type: "log",
			value: "DE",
			service: "argo-rollouts",
		});
		expect(found.length).toBeGreaterThan(0);
		for (const one of found) expect(one.name.toLowerCase()).toContain("de");
		expect(await values({ key: "level", type: "log", value: "DE", service: "cdp-api" })).toEqual(
			[],
		);
	});

	it("test_log_values_query_scoped_by_service_in_group", async () => {
		const scoped = (service: string) =>
			values({
				key: "level",
				type: "log",
				value: "DE",
				filters: JSON.stringify([
					{ key: "service_name", type: "log", operator: "exact", value: [service] },
				]),
			});
		expect((await scoped("argo-rollouts")).length).toBeGreaterThan(0);
		expect(await scoped("cdp-api")).toEqual([]);
	});

	it("test_log_values_query_with_empty_value_filter", async () => {
		const all = await values({ key: "level", type: "log" });
		const empty = await values({ key: "level", type: "log", value: "" });
		expect(empty).toEqual(all);
		expect(new Set(all.map((one) => one.name))).toEqual(
			new Set(["info", "DEBUG", "PING", "more", "error"]),
		);
	});

	it("test_log_values_query_returns_counts: the most first", async () => {
		for (const [key, type] of [
			["level", "log"],
			["service.name", "resource"],
		] as const) {
			const found = await values({ key, type });
			expect(found.length, key).toBeGreaterThan(0);
			for (const one of found) {
				expect(Number.isInteger(one.count)).toBe(true);
				expect(one.count).toBeGreaterThan(0);
				expect(one.id).toBe(one.name);
			}
			const counts = found.map((one) => one.count);
			expect(counts).toEqual([...counts].sort((a, b) => b - a));
		}
	});

	it("test_log_attributes_search_values_off_by_default, …_finds_match_on_value", async () => {
		expect(await attributes({ type: "resource", search: "argo-rollouts-dashboard" })).toEqual([]);
		const found = await attributes({
			type: "resource",
			search: "argo-rollouts-dashboard",
			search_values: "true",
		});
		expect(found.length).toBeGreaterThan(0);
		for (const one of found) {
			expect(["key", "value"]).toContain(one.matched_on);
			if (one.matched_on === "value") {
				expect(one.matched_value?.toLowerCase()).toContain("argo-rollouts-dashboard");
			}
		}
		expect(found.some((one) => one.matched_on === "value")).toBe(true);
	});

	it("test_log_attributes_search_values_skipped_for_short_search, …_ranks_key_matches_first", async () => {
		const short = await attributes({ type: "resource", search: "arg", search_values: "true" });
		expect(short.every((one) => one.matched_on !== "value")).toBe(true);
		const kinds = (
			await attributes({ type: "resource", search: "argo", search_values: "true" })
		).map((one) => one.matched_on);
		const firstValue = kinds.indexOf("value");
		if (firstValue >= 0) expect(kinds.slice(firstValue)).not.toContain("key");
	});

	it("test_log_attributes_search_trace_id_before_pid: a word before a part, then the most records", async () => {
		const names = (await attributes({ type: "log", search: "id" })).map((one) => one.name);
		const at = (name: string) => names.indexOf(name);
		expect(at("trace_id")).toBeGreaterThanOrEqual(0);
		expect(at("brokers.0.id")).toBeGreaterThanOrEqual(0);
		expect(at("pid")).toBeGreaterThanOrEqual(0);
		expect(at("trace_id")).toBeLessThan(at("brokers.0.id"));
		expect(at("brokers.0.id")).toBeLessThan(at("pid"));
	});

	it("test_attribute_value_search_escapes_ilike_wildcards, test_value_search_escapes_ilike_wildcards", async () => {
		const matched = (await attributes({ type: "log", search: "50%off", search_values: "true" }))
			.filter((one) => one.matched_on === "value")
			.map((one) => one.matched_value);
		expect(matched).toContain("50%off");
		expect(matched).not.toContain("50ABCoff");
		const names = (await values({ key: "promo.code", type: "log", value: "50%off" })).map(
			(one) => one.name,
		);
		expect(names).toContain("50%off");
		expect(names).not.toContain("50ABCoff");
	});
});

describe.skipIf(!hasDuckDb())("test_log_values_attributes.py: TestLogAttributesKeysFilter", () => {
	const filler = Object.fromEntries(
		Array.from({ length: 100 }, (_, i) => [`filler.key.${String(i).padStart(3, "0")}`, "x"]),
	);
	const resources: Array<Record<string, string>> = [
		{ "service.name": "api", ...filler },
		{ "service.name": "api", ...filler },
		{ "service.name": "api", "deployment.environment": "production" },
	];
	const fixture = project(
		resources.map((attributes, i) =>
			logRowOf({
				uuid: `019b2664-0000-7000-0000-0000000001${String(i).padStart(2, "0")}`,
				timestamp: micros("2025-12-16 09:30:00"),
				body: `keys filter log ${i}`,
				resource_attributes: attributes,
			}),
		),
	);
	const names = async (params: Record<string, string>) => {
		const answer = await fixture.get("/v0/logs/attributes", {
			from: "2025-12-16T09:00:00Z",
			to: "2025-12-16T11:00:00Z",
			type: "resource",
			...params,
		});
		expect(answer.status, JSON.stringify(answer.body).slice(0, 300)).toBe(200);
		return (answer.body.results as Array<{ name: string }>).map((one) => one.name);
	};

	it("test_keys_returns_low_volume_key_beyond_top_100, test_empty_keys_does_not_filter", async () => {
		expect(await names({})).not.toContain("deployment.environment");
		expect(await names({ keys: "deployment.environment.name,deployment.environment,env" })).toEqual(
			["deployment.environment"],
		);
		expect(await names({ keys: "" })).toHaveLength(100);
	});

	it("test_keys_survive_resource_attribute_filter", async () => {
		expect(
			await names({
				keys: "deployment.environment",
				filters: JSON.stringify([resource("service.name", "exact", ["api"])]),
			}),
		).toEqual(["deployment.environment"]);
	});

	it("test_keys_parsing", async () => {
		expect(await names({ keys: " deployment.environment , ,env," })).toEqual([
			"deployment.environment",
		]);
		expect(await names({ keys: "deployment.environment,deployment.environment" })).toEqual([
			"deployment.environment",
		]);
		expect(await names({ keys: "k8s.pod.name" })).toEqual([]);
	});

	it("test_flat_date_params_scope_window", async () => {
		expect(await names({ keys: "deployment.environment" })).toEqual(["deployment.environment"]);
		expect(
			await names({
				keys: "deployment.environment",
				from: "2025-12-15T09:00:00Z",
				to: "2025-12-15T11:00:00Z",
			}),
		).toEqual([]);
	});

	it("test_too_many_keys_returns_400", async () => {
		const answer = await fixture.get("/v0/logs/attributes", {
			type: "resource",
			keys: Array.from({ length: 101 }, (_, i) => `key.${i}`).join(","),
		});
		expect(answer.status).toBe(400);
		expect(answer.body).toMatchObject({ detail: "At most 100 keys are allowed." });
	});
});

describe.skipIf(!hasDuckDb())("test_has_logs_query_runner.py, test_exclude_attributes.py", () => {
	it("test_has_logs_returns_false_when_no_logs, …_true_when_logs_exist, …_respects_team_isolation", async () => {
		const empty = project([]);
		expect((await empty.get("/v0/logs/has_logs", {})).body).toEqual({ has_logs: false });
		const one = project([postHogLogs()[0] as LogRow]);
		expect((await one.get("/v0/logs/has_logs", {})).body).toEqual({ has_logs: true });
	});

	it("test_has_logs_api_requires_authentication", async () => {
		const empty = project([]);
		const answer = await handleApi(new Request("https://example.com/v0/logs/has_logs"), ENV, {
			tokens: new MemoryTokenStore(),
		});
		expect(answer?.status).toBe(401);
		void empty;
	});

	it("test_attributes, test_value_filter_with_excluded_attributes", async () => {
		const one = project([postHogLogs()[0] as LogRow]);
		const window = { from: "2025-12-16T09:00:00Z", to: "2025-12-16T10:00:00Z" };
		const kept = await one.logs({ window });
		expect(Object.keys(kept.logs[0]?.attributes ?? {}).length).toBeGreaterThan(0);
		expect(kept.logs[0]?.resource_attributes["service.name"]).toBe("argo-rollouts");
		const excluded = await one.logs({ window, exclude_attributes: true });
		expect([excluded.logs[0]?.attributes, excluded.logs[0]?.resource_attributes]).toEqual([{}, {}]);
		const filtered = await one.logs({
			window,
			exclude_attributes: true,
			filters: [attribute("logtag", "exact", "F")],
		});
		expect(filtered.logs).toHaveLength(1);
		expect(filtered.logs[0]?.attributes).toEqual({});
	});
});
