/**
 * One issue's panels (API.md §5.22): `error_issue_breakdowns`, held to
 * PostHog's `test_error_tracking_breakdowns_query_runner.py`,
 * `error_issue_releases`, held to `test_error_tracking_releases_query_runner.py`,
 * and `error_issue_correlation`, held to
 * `test_error_tracking_issue_correlation_query_runner.py` and, as that holds
 * only its columns, to its runner's code; all at `6e7cc9f`. Their windows
 * are plovent's, `[from, to)`, their ends floored to five minutes: PostHog's
 * events at its frozen now, the end of its window, are made earlier, and
 * its event at a window's end is one outside it here. Its clamps
 * of `resolution` and `maxReleases` are refusals here, as plovent refuses
 * any number out of range, and its folding is held where PostHog holds it,
 * on the fold itself.
 */

import { execFileSync } from "node:child_process";
import { memoryIssueStore } from "@plovent/error-tracking";
import { MemoryFlagStore } from "@plovent/flags";
import { LOCAL_CATALOG, MAX_QUERY_RELEASES, UTC } from "@plovent/query";
import type { Made } from "@plovent/query/made";
import { madeEngine } from "@plovent/query/made";
import { afterAll, describe, expect, it } from "vitest";
import { type ApiEnv, handleApi } from "./api.ts";
import {
	foldReleases,
	MAX_RELEASES,
	MAX_RESOLUTION,
	releaseCap,
	releaseGrid,
	versionTuple,
} from "./issuepanels.ts";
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

const ISSUE_ID = "01936e7f-d7ff-7314-b2d4-7627981e34f0";
const OTHER_ISSUE_ID = "01936e7f-d7ff-7314-b2d4-7627981e34f1";

/** A project of issues and their events, and a question asked of it at `now`. */
function project(now: string) {
	const issues = memoryIssueStore();
	const events: Made[] = [];
	/** PostHog's `create_issue`: an issue and its fingerprints. */
	const createIssue = (id: string, fingerprints: string[]) => {
		const ms = Date.parse(now);
		issues.tables.putIssue({
			id,
			status: "active",
			severity: null,
			name: "",
			description: "",
			created_at: ms,
		});
		for (const fingerprint of fingerprints) {
			issues.tables.putFingerprint({
				fingerprint,
				issue_id: id,
				version: 0,
				first_seen: ms,
				created_at: ms,
			});
		}
	};
	/** An exception of an issue, linked to it as ingestion links it. */
	const raise = (issue: string, fingerprint: string, at: string, properties: Json = {}) => {
		events.push({
			person: "user",
			event: "$exception",
			at,
			properties: {
				$exception_issue_id: issue,
				$exception_fingerprint: fingerprint,
				...properties,
			},
		});
	};
	const ask = async (question: Json) => {
		const { engine, done } = madeEngine(events);
		cleanups.push(done);
		const response = await handleApi(
			new Request("https://example.com/v0/query", {
				method: "POST",
				headers: { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" },
				body: JSON.stringify(question),
			}),
			ENV,
			{
				tokens: new MemoryTokenStore(),
				flags: new MemoryFlagStore(),
				issues,
				now: () => Date.parse(now),
				engine,
				build: { catalog: LOCAL_CATALOG, dialect: "duckdb" },
			},
		);
		if (!response) throw new Error("not an API path");
		return { status: response.status, body: (await response.json()) as Json };
	};
	return { issues, events, createIssue, raise, ask };
}

type Breakdowns = Record<
	string,
	{ values: Array<{ value: string; count: number }>; total_count: number }
>;

describe.skipIf(!hasDuckDb())("test_error_tracking_breakdowns_query_runner.py", () => {
	const NOW = "2024-01-10T12:00:00Z";
	/** PostHog's events at its frozen now, a minute before the window's end. */
	const AT = "2024-01-10T11:59:00Z";
	const FINGERPRINT = "test_fingerprint";

	const breakdowns = async (made: ReturnType<typeof project>, question: Json) => {
		const answer = await made.ask({
			kind: "error_issue_breakdowns",
			issue: ISSUE_ID,
			window: { from: "-7d" },
			...question,
		});
		expect(answer.status, JSON.stringify(answer.body)).toBe(200);
		return answer.body.results as Breakdowns;
	};

	it("test_breakdown_with_limit", async () => {
		const made = project(NOW);
		made.createIssue(ISSUE_ID, [FINGERPRINT]);
		for (const [browser, count] of [
			["A", 10],
			["B", 8],
			["C", 6],
			["D", 4],
			["E", 2],
			["F", 1],
		] as const) {
			for (let i = 0; i < count; i++) made.raise(ISSUE_ID, FINGERPRINT, AT, { $browser: browser });
		}
		const results = await breakdowns(made, {
			breakdown_properties: ["$browser"],
			max_values_per_property: 3,
		});
		expect(results.$browser).toEqual({
			values: [
				{ value: "A", count: 10 },
				{ value: "B", count: 8 },
				{ value: "C", count: 6 },
			],
			total_count: 31,
		});
	});

	it("test_breakdown_with_special_character_property_name", async () => {
		const made = project(NOW);
		made.createIssue(ISSUE_ID, [FINGERPRINT]);
		made.raise(ISSUE_ID, FINGERPRINT, AT, { "completion%": "50%" });
		const results = await breakdowns(made, {
			breakdown_properties: ["completion%"],
			max_values_per_property: 3,
		});
		expect(results["completion%"]).toEqual({
			values: [{ value: "50%", count: 1 }],
			total_count: 1,
		});
	});

	it("test_rejects_malformed_issue_id", async () => {
		const made = project(NOW);
		const answer = await made.ask({
			kind: "error_issue_breakdowns",
			issue: "test-distinct-id",
			breakdown_properties: ["$browser"],
			window: { from: "-7d" },
		});
		expect(answer.status).toBe(400);
		expect(answer.body).toMatchObject({ code: "invalid_value", attr: "issue" });
	});

	it("test_multiple_breakdown_properties: ties by value", async () => {
		const made = project(NOW);
		made.createIssue(ISSUE_ID, [FINGERPRINT]);
		const raise = (count: number, properties: Json) => {
			for (let i = 0; i < count; i++) made.raise(ISSUE_ID, FINGERPRINT, AT, properties);
		};
		raise(5, { $browser: "Chrome", $os: "Windows" });
		raise(3, { $browser: "Firefox", $os: "macOS" });
		raise(2, { $browser: "Safari", $os: "macOS" });
		const results = await breakdowns(made, {
			breakdown_properties: ["$browser", "$os"],
			max_values_per_property: 3,
		});
		expect(Object.keys(results).sort()).toEqual(["$browser", "$os"]);
		expect(results.$browser?.values).toHaveLength(3);
		expect(results.$browser?.total_count).toBe(10);
		expect(results.$browser?.values[0]).toEqual({ value: "Chrome", count: 5 });
		expect(results.$os).toEqual({
			values: [
				{ value: "Windows", count: 5 },
				{ value: "macOS", count: 5 },
			],
			total_count: 10,
		});
	});

	it("test_breakdown_respects_property_filters", async () => {
		const made = project(NOW);
		made.createIssue(ISSUE_ID, [FINGERPRINT]);
		for (let i = 0; i < 5; i++) {
			made.raise(ISSUE_ID, FINGERPRINT, AT, { $browser: "Chrome", $os: "Windows" });
		}
		for (let i = 0; i < 3; i++) {
			made.raise(ISSUE_ID, FINGERPRINT, AT, { $browser: "Firefox", $os: "macOS" });
		}
		const results = await breakdowns(made, {
			breakdown_properties: ["$browser", "$os"],
			filters: [{ type: "event", key: "$browser", operator: "exact", value: ["Chrome"] }],
		});
		expect(results).toEqual({
			$browser: { values: [{ value: "Chrome", count: 5 }], total_count: 5 },
			$os: { values: [{ value: "Windows", count: 5 }], total_count: 5 },
		});
	});

	it("test_breakdown_with_null_values", async () => {
		const made = project(NOW);
		made.createIssue(ISSUE_ID, [FINGERPRINT]);
		for (let i = 0; i < 5; i++) made.raise(ISSUE_ID, FINGERPRINT, AT, { $browser: "Chrome" });
		for (let i = 0; i < 3; i++) made.raise(ISSUE_ID, FINGERPRINT, AT);
		const results = await breakdowns(made, {
			breakdown_properties: ["$browser"],
			max_values_per_property: 3,
		});
		expect(results.$browser).toEqual({
			values: [
				{ value: "Chrome", count: 5 },
				{ value: "$$_posthog_breakdown_null_$$", count: 3 },
			],
			total_count: 8,
		});
	});

	it("test_breakdown_respects_date_range", async () => {
		const made = project(NOW);
		made.createIssue(ISSUE_ID, [FINGERPRINT]);
		for (let i = 0; i < 10; i++) {
			made.raise(ISSUE_ID, FINGERPRINT, "2024-01-01T12:00:00Z", { $browser: "OldBrowser" });
		}
		for (let i = 0; i < 5; i++) made.raise(ISSUE_ID, FINGERPRINT, AT, { $browser: "Chrome" });
		const results = await breakdowns(made, {
			breakdown_properties: ["$browser"],
			max_values_per_property: 3,
		});
		expect(results.$browser).toEqual({ values: [{ value: "Chrome", count: 5 }], total_count: 5 });
	});

	it("only the issue's occurrences, its moved fingerprints' included; '' is a value; a property named twice once", async () => {
		const made = project(NOW);
		made.createIssue(ISSUE_ID, [FINGERPRINT]);
		made.createIssue(OTHER_ISSUE_ID, ["merged"]);
		made.raise(ISSUE_ID, FINGERPRINT, AT, { $browser: "" });
		made.raise(OTHER_ISSUE_ID, "merged", AT, { $browser: "Chrome" });
		made.raise(OTHER_ISSUE_ID, "merged", AT, { $browser: "Chrome" });
		made.events.push({
			person: "user",
			event: "$pageview",
			at: AT,
			properties: { $exception_issue_id: ISSUE_ID, $browser: "Pageview" },
		});
		const before = await breakdowns(made, { breakdown_properties: ["$browser", "$browser"] });
		expect(before).toEqual({ $browser: { values: [{ value: "", count: 1 }], total_count: 1 } });
		await made.issues.mergeIssues(ISSUE_ID, [OTHER_ISSUE_ID]);
		expect(await breakdowns(made, { breakdown_properties: ["$browser"] })).toEqual({
			$browser: {
				values: [
					{ value: "Chrome", count: 2 },
					{ value: "", count: 1 },
				],
				total_count: 3,
			},
		});
	});

	it("no occurrence, no property; the window 7 days before its end unless said", async () => {
		const made = project(NOW);
		made.raise(ISSUE_ID, FINGERPRINT, "2024-01-03T11:59:00Z", { $browser: "Old" });
		made.raise(ISSUE_ID, FINGERPRINT, "2024-01-03T12:01:00Z", { $browser: "New" });
		const answer = await made.ask({
			kind: "error_issue_breakdowns",
			issue: ISSUE_ID,
			breakdown_properties: ["$browser"],
		});
		expect(answer.body.results).toEqual({
			$browser: { values: [{ value: "New", count: 1 }], total_count: 1 },
		});
		expect(answer.body.meta).toMatchObject({
			window: { from: "2024-01-03T12:00:00Z", to: "2024-01-10T12:00:00Z" },
		});
		const none = await made.ask({
			kind: "error_issue_breakdowns",
			issue: OTHER_ISSUE_ID,
			breakdown_properties: ["$browser"],
		});
		expect(none.body.results).toEqual({});
		const column = await made.ask({
			kind: "error_issue_breakdowns",
			issue: ISSUE_ID,
			breakdown_properties: ["$browser", "$groups"],
		});
		expect(column.status).toBe(400);
		expect(column.body).toMatchObject({ attr: "breakdown_properties[1]" });
	});
});

type Series = {
	counts: number[];
	total: number;
	first_seen: string | null;
	last_seen: string | null;
};
type Release = Series & { namespace: string | null; version: string | null; build: string | null };
type Releases = {
	releases: Release[];
	date_from: string;
	date_to: string;
	buckets: string[];
	bucket_seconds: number;
	other: Series | null;
	other_release_count: number;
	unattributed: Series | null;
	release_count: number;
	release_count_truncated: boolean;
	namespaces: string[];
	total: number;
};

const WEEK = { from: "2024-01-01T00:00:00Z", to: "2024-01-08T00:00:00Z" };

describe.skipIf(!hasDuckDb())("test_error_tracking_releases_query_runner.py", () => {
	const NOW = "2024-01-10T12:00:00Z";

	/** PostHog's `create_exception`: an occurrence of a release, or of none. */
	const exception = (
		made: ReturnType<typeof project>,
		issue: string,
		fingerprint: string,
		at: string,
		release: readonly [string, string | null, string | null] | null,
	) => {
		const properties: Json = {};
		if (release) {
			const [namespace, version, build] = release;
			properties.$app_namespace = namespace;
			if (version !== null) properties.$app_version = version;
			if (build !== null) properties.$app_build = build;
		}
		made.raise(issue, fingerprint, at, properties);
	};

	/** PostHog's `run_query`: a week in seven bins. */
	const runQuery = async (made: ReturnType<typeof project>, question: Json = {}) => {
		const answer = await made.ask({
			kind: "error_issue_releases",
			issue: ISSUE_ID,
			window: WEEK,
			resolution: 7,
			...question,
		});
		expect(answer.status, JSON.stringify(answer.body)).toBe(200);
		return answer.body.results as Releases;
	};

	it("test_folds_releases_across_merged_fingerprints", async () => {
		const made = project(NOW);
		const MERGED = "01936e7f-d7ff-7314-b2d4-7627981e34f2";
		made.createIssue(ISSUE_ID, ["fp-a"]);
		made.createIssue(MERGED, ["fp-b"]);
		made.createIssue(OTHER_ISSUE_ID, ["fp-other"]);
		const ios = ["com.example.ios", "2.9.0", "1502"] as const;
		const oldIos = ["com.example.ios", "2.8.0", "1460"] as const;
		const android = ["com.example.android", "2.9.0", "20901"] as const;
		for (const [fingerprint, day, release] of [
			["fp-a", 1, oldIos],
			["fp-b", 2, oldIos],
			["fp-a", 4, ios],
			["fp-b", 4, ios],
			["fp-a", 5, ios],
			["fp-a", 5, android],
			["fp-a", 3, null],
			["fp-other", 4, ios],
		] as const) {
			const issue =
				fingerprint === "fp-a" ? ISSUE_ID : fingerprint === "fp-b" ? MERGED : OTHER_ISSUE_ID;
			exception(made, issue, fingerprint, `2024-01-0${day}T10:00:00Z`, release);
		}
		await made.issues.mergeIssues(ISSUE_ID, [MERGED]);
		const response = await runQuery(made, { max_releases: 2 });
		expect(response.bucket_seconds).toBe(24 * 60 * 60);
		expect(response.buckets).toHaveLength(7);
		// Newest first appearance on top.
		expect(response.releases.map((r) => [r.namespace, r.version, r.build, r.total])).toEqual([
			["com.example.android", "2.9.0", "20901", 1],
			["com.example.ios", "2.9.0", "1502", 3],
		]);
		expect(response.releases[1]?.counts).toEqual([0, 0, 0, 2, 1, 0, 0]);
		expect(response.releases[1]?.first_seen).toBe("2024-01-04T00:00:00Z");
		expect(response.releases[1]?.last_seen).toBe("2024-01-05T00:00:00Z");
		expect(response.other?.counts).toEqual([1, 1, 0, 0, 0, 0, 0]);
		expect(response.other_release_count).toBe(1);
		expect(response.unattributed?.total).toBe(1);
		expect(response.release_count).toBe(3);
		expect(response.namespaces).toEqual(["com.example.android", "com.example.ios"]);
		expect(response.total).toBe(7);
		expect(response).toMatchObject({
			date_from: "2024-01-01T00:00:00Z",
			date_to: "2024-01-08T00:00:00Z",
			release_count_truncated: false,
		});
		expect(response.buckets[0]).toBe("2024-01-01T00:00:00Z");
	});

	it("test_app_namespace_filter_and_occurrence_order", async () => {
		const made = project(NOW);
		made.createIssue(ISSUE_ID, ["fp-a"]);
		for (const [release, count] of [
			[["com.example.ios", "2.9.1", "1507"], 1],
			[["com.example.ios", "2.8.0", "1460"], 3],
			[["com.example.android", "2.9.0", "20901"], 2],
		] as const) {
			for (let i = 0; i < count; i++) {
				exception(made, ISSUE_ID, "fp-a", "2024-01-04T10:00:00Z", release);
			}
		}
		exception(made, ISSUE_ID, "fp-a", "2024-01-04T10:00:00Z", null);
		const response = await runQuery(made, {
			app_namespace: "com.example.ios",
			order_by: "occurrences",
		});
		expect(response.releases.map((r) => [r.version, r.total])).toEqual([
			["2.8.0", 3],
			["2.9.1", 1],
		]);
		expect(response.unattributed).toBeNull();
		expect(response.release_count).toBe(2);
		expect(response.namespaces).toEqual(["com.example.android", "com.example.ios"]);
		expect(response.total).toBe(4);
	});

	it("test_latest_orders_by_first_seen_then_version", async () => {
		const made = project(NOW);
		made.createIssue(ISSUE_ID, ["fp-a"]);
		for (const [day, release] of [
			[1, ["com.example.ios", "3.0.0", "1600"]],
			[1, ["com.example.ios", "2.9.0", "1502"]],
			[2, ["com.example.ios", null, null]],
			[3, ["com.example.ios", "3a1b2c", null]],
			[4, ["com.example.ios", "2.8.0", "1460"]],
		] as const) {
			exception(made, ISSUE_ID, "fp-a", `2024-01-0${day}T10:00:00Z`, release);
		}
		const response = await runQuery(made);
		// An old release that reappears late ranks first, and a hash orders like any other version.
		// Releases that share a first bucket order by version number. Unversioned releases sort last.
		expect(response.releases.map((r) => r.version)).toEqual([
			"2.8.0",
			"3a1b2c",
			"3.0.0",
			"2.9.0",
			null,
		]);
	});

	it("test_counts_an_event_at_the_inclusive_range_end: here the window's last second, its end outside it", async () => {
		const made = project(NOW);
		made.createIssue(ISSUE_ID, ["fp-a"]);
		exception(made, ISSUE_ID, "fp-a", "2024-01-07T23:59:59Z", ["com.example.ios", "3.0.0", "1600"]);
		exception(made, ISSUE_ID, "fp-a", "2024-01-08T00:00:00Z", ["com.example.ios", "3.0.0", "1600"]);
		const response = await runQuery(made);
		expect(response.releases[0]?.counts).toEqual([0, 0, 0, 0, 0, 0, 1]);
		expect(response.total).toBe(1);
	});

	it("test_clamps_resolution: refused out of range; the grid's bounds at its ends", async () => {
		const made = project(NOW);
		for (const resolution of [10 ** 9, -1, 0, 1.5]) {
			const answer = await made.ask({
				kind: "error_issue_releases",
				issue: ISSUE_ID,
				window: WEEK,
				resolution,
			});
			expect(answer.status, String(resolution)).toBe(400);
			expect(answer.body).toMatchObject({ attr: "resolution" });
		}
		const window = { from: new Date(WEEK.from), to: new Date(WEEK.to) };
		for (const [resolution, most] of [
			[MAX_RESOLUTION, MAX_RESOLUTION + 1],
			[1, 2],
		] as const) {
			const grid = releaseGrid(window, resolution);
			expect(grid.starts.length).toBeGreaterThanOrEqual(1);
			expect(grid.starts.length).toBeLessThanOrEqual(most);
		}
		// What PostHog clamps to, were it asked.
		expect(releaseGrid(window, 10 ** 9).starts.length).toBeLessThanOrEqual(MAX_RESOLUTION + 1);
		expect(releaseGrid(window, -1).starts.length).toBeLessThanOrEqual(2);
	});

	it("test_caps_max_releases: refused past 1,000; the fold lists 1,000", async () => {
		const made = project(NOW);
		const answer = await made.ask({
			kind: "error_issue_releases",
			issue: ISSUE_ID,
			window: WEEK,
			max_releases: 10 ** 6,
		});
		expect(answer.status).toBe(400);
		expect(answer.body).toMatchObject({ attr: "max_releases" });
		const window = { from: new Date(WEEK.from), to: new Date(WEEK.to) };
		const grid = releaseGrid(window, 7);
		const bucket = grid.starts.at(-1) as number;
		const rows = Array.from({ length: MAX_RELEASES + 1 }, (_, i) => ({
			namespace: "com.example.ios",
			version: String(i),
			build: null,
			bucket,
			occurrences: 1,
		}));
		const response = foldReleases(rows, window, grid, {
			max_releases: 10 ** 6,
			cap: releaseCap(grid),
			zone: UTC,
		});
		expect(response.releases).toHaveLength(MAX_RELEASES);
		expect(response.other_release_count).toBe(1);
		expect(response.other?.counts).toEqual([0, 0, 0, 0, 0, 0, 1]);
	});

	it("test_flags_a_release_count_the_query_capped", () => {
		const window = { from: new Date(WEEK.from), to: new Date(WEEK.to) };
		const grid = releaseGrid(window, 7);
		expect(releaseCap(grid)).toBe(MAX_QUERY_RELEASES);
		const bucket = grid.starts.at(-1) as number;
		const rows = (count: number) =>
			Array.from({ length: count }, (_, i) => ({
				namespace: "com.example.ios",
				version: String(i),
				build: null,
				bucket,
				occurrences: 1,
			}));
		const fold = (count: number) =>
			foldReleases(rows(count), window, grid, { cap: releaseCap(grid), zone: UTC });
		expect(fold(MAX_QUERY_RELEASES).release_count_truncated).toBe(true);
		expect(fold(MAX_QUERY_RELEASES - 1).release_count_truncated).toBe(false);
		// Where their bins would be more rows than an answer holds, fewer.
		expect(releaseCap(releaseGrid(window, 40))).toBe(Math.floor(100_000 / 42));
	});

	it("test_rejects_malformed_issue_id", async () => {
		const made = project(NOW);
		const answer = await made.ask({ kind: "error_issue_releases", issue: "not-a-uuid" });
		expect(answer.status).toBe(400);
		expect(answer.body).toMatchObject({ code: "invalid_value", attr: "issue" });
	});

	it("bins a minute wide at least, from a multiple of their width; the query caps the releases it hands back", async () => {
		const made = project(NOW);
		made.createIssue(ISSUE_ID, ["fp-a"]);
		exception(made, ISSUE_ID, "fp-a", "2024-01-10T11:00:30Z", ["web", "1.0", "1"]);
		exception(made, ISSUE_ID, "fp-a", "2024-01-10T11:01:10Z", [
			"web",
			"1.0",
			1 as unknown as string,
		]);
		exception(made, ISSUE_ID, "fp-a", "2024-01-10T11:59:59Z", ["web", "1.1", null]);
		const response = await runQuery(made, {
			window: { from: "2024-01-10T11:00:30Z", to: "2024-01-10T12:00:00Z" },
			resolution: 1000,
		});
		expect(response.bucket_seconds).toBe(60);
		expect(response.buckets[0]).toBe("2024-01-10T11:00:00Z");
		expect(response.buckets).toHaveLength(60);
		// A numeric build and its text are one release.
		expect(response.releases.map((r) => [r.version, r.build, r.total, r.first_seen])).toEqual([
			["1.1", null, 1, "2024-01-10T11:59:00Z"],
			["1.0", "1", 2, "2024-01-10T11:00:00Z"],
		]);
		expect(response.releases[1]?.counts.slice(0, 2)).toEqual([1, 1]);
	});
});

describe("PostHog's `version_tuple`", () => {
	it("test_version_tuple_bounds_digit_runs", () => {
		expect(versionTuple(`${"1".repeat(5000)}.2`)).toEqual([BigInt("1".repeat(18))]);
		expect(versionTuple("2.9.0")).toEqual([2n, 9n, 0n]);
		expect(versionTuple("3a1b2c")).toEqual([3n]);
		expect(versionTuple("v1.0")).toEqual([]);
		expect(versionTuple(null)).toEqual([]);
	});
});

describe.skipIf(!hasDuckDb())("test_error_tracking_issue_correlation_query_runner.py", () => {
	const NOW = "2022-01-10T12:11:00Z";
	const RESOLVED = "01936e7f-d7ff-7314-b2d4-7627981e34f3";

	/** Sessions of the last 6 hours, and some outside them. */
	function sessions() {
		const made = project(NOW);
		made.createIssue(ISSUE_ID, ["fp"]);
		made.createIssue(RESOLVED, ["fp-resolved"]);
		made.issues.tables.putIssue({
			...(made.issues.tables.issue(RESOLVED) as NonNullable<
				ReturnType<typeof made.issues.tables.issue>
			>),
			status: "resolved",
		});
		const event = (session: string, name: string, at: string, properties: Json = {}) =>
			made.events.push({ person: session, event: name, at, session, properties });
		const exception = (session: string, at: string, issue = ISSUE_ID, lib = "web") =>
			made.events.push({
				person: session,
				event: "$exception",
				at,
				session,
				properties: {
					$exception_issue_id: issue,
					$exception_fingerprint: issue === ISSUE_ID ? "fp" : "fp-resolved",
					$lib: lib,
				},
			});
		// Both: the exception, then the page view.
		exception("s1", "2022-01-10T10:00:00Z");
		event("s1", "$pageview", "2022-01-10T10:05:00Z");
		// The page view alone, and another issue's exception.
		event("s2", "$pageview", "2022-01-10T09:00:00Z");
		exception("s2", "2022-01-10T09:01:00Z", RESOLVED);
		// The exception alone, the issue's latest.
		exception("s3", "2022-01-10T11:00:00Z", ISSUE_ID, "posthog-node");
		// Neither, twice.
		event("s4", "other", "2022-01-10T08:00:00Z");
		event("s5", "other", "2022-01-10T08:30:00Z");
		// The page view, then the exception: counted in none.
		event("s6", "$pageview", "2022-01-10T10:00:00Z");
		exception("s6", "2022-01-10T10:05:00Z");
		// No session, and before the window: not counted.
		made.events.push({
			person: "none",
			event: "$exception",
			at: "2022-01-10T11:30:00Z",
			properties: { $exception_issue_id: ISSUE_ID, $exception_fingerprint: "fp" },
		});
		exception("s7", "2022-01-10T06:00:00Z");
		return made;
	}

	it("test_column_names: PostHog's but its assignee and external issues", async () => {
		const made = sessions();
		const answer = await made.ask({ kind: "error_issue_correlation", events: ["$pageview"] });
		expect(answer.status, JSON.stringify(answer.body)).toBe(200);
		const [row] = answer.body.results as Json[];
		expect(Object.keys(row ?? {})).toEqual([
			"id",
			"status",
			"name",
			"description",
			"first_seen",
			"last_seen",
			"library",
			"event",
			"odds_ratio",
			"population",
		]);
	});

	it("each active issue against each event, where all four counts are above 0", async () => {
		const made = sessions();
		const answer = await made.ask({
			kind: "error_issue_correlation",
			events: ["$pageview", "purchase", "$pageview"],
		});
		expect(answer.body.results).toEqual([
			{
				id: ISSUE_ID,
				status: "active",
				name: "",
				description: "",
				first_seen: "2022-01-10T12:11:00Z",
				last_seen: "2022-01-10T11:00:00Z",
				library: "posthog-node",
				event: "$pageview",
				odds_ratio: 2,
				population: { both: 1, success_only: 1, exception_only: 1, neither: 2 },
			},
		]);
		// The 6 hours before now, its ends floored to five minutes.
		expect(answer.body.meta).toMatchObject({
			window: { from: "2022-01-10T06:10:00Z", to: "2022-01-10T12:10:00Z" },
		});
		// A resolved issue's sessions count, but it is not listed.
		made.issues.tables.putIssue({
			...(made.issues.tables.issue(RESOLVED) as NonNullable<
				ReturnType<typeof made.issues.tables.issue>
			>),
			status: "active",
		});
		const both = await made.ask({ kind: "error_issue_correlation", events: ["$pageview"] });
		expect((both.body.results as Json[]).map((row) => row.id)).toEqual([ISSUE_ID]);
	});
});
