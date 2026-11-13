/**
 * `error_issues` (API.md §5.22), held to PostHog's
 * `test_error_tracking_query_runner.py` at `6e7cc9f`, on its fixture: three
 * issues of one fingerprint each, events three, two and one hours before
 * 2020-01-10 12:11, the first issue's from both users. Its windows are
 * Plovent's, `[from, to)` and their ends floored to five minutes, so
 * `date_from: "all"` is asked as a window from 2019, its relative windows as
 * instants, and its frozen now, 2022-01-10 12:11, as 12:15, past the events
 * it makes at 12:10. Left out: the ClickHouse
 * overlay and pending updates, which a read of the issues object needs
 * none of; roles; and the SQL's column names.
 */

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import {
	memoryIssueStore,
	PENDING_FAILURE,
	rawFrameHash,
	readRawFrame,
	writeSourceAndMap,
} from "@plovent/error-tracking";
import { MemoryFlagStore } from "@plovent/flags";
import { LOCAL_CATALOG } from "@plovent/query";
import { type Made, madeEngine } from "@plovent/query/made";
import { personKeyFor } from "@plovent/schema";
import { afterAll, describe, expect, it } from "vitest";
import { type ApiEnv, handleApi } from "./api.ts";
import { searchTokens } from "./errorissues.ts";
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

const ISSUE_ONE = "01936e7f-d7ff-7314-b2d4-7627981e34f0";
const ISSUE_TWO = "01936e80-5e69-7e70-b837-871f5cdad28b";
const ISSUE_THREE = "01936e80-aa51-746f-aec4-cdf16a5c5332";
const ALL = { from: "2019-01-01" };

/** PostHog's fixture, and what each test adds to it. */
function project() {
	const issues = memoryIssueStore();
	const events: Made[] = [];
	const persons: Record<string, Json> = {
		user_2: { email: "email@posthog.com", name: "Test User" },
	};
	const createIssue = (id: string, fingerprint: string, name: string, at: string) => {
		const ms = Date.parse(at);
		issues.tables.putIssue({
			id,
			status: "active",
			severity: null,
			name,
			description: "",
			created_at: ms,
		});
		issues.tables.putFingerprint({
			fingerprint,
			issue_id: id,
			version: 0,
			first_seen: ms,
			created_at: ms,
		});
	};
	/** PostHog's `create_events_and_issue`. */
	const createEventsAndIssue = (
		id: string,
		fingerprint: string,
		people: string[],
		at: string,
		extra: {
			properties?: Json;
			name?: string;
			session?: string;
			groups?: Record<string, string>;
		} = {},
	) => {
		createIssue(id, fingerprint, extra.name ?? "", at);
		for (const person of people) {
			events.push({
				person,
				event: "$exception",
				at,
				...(extra.session === undefined ? {} : { session: extra.session }),
				...(extra.groups ? { groups: extra.groups } : {}),
				properties: {
					$exception_issue_id: id,
					$exception_fingerprint: fingerprint,
					...extra.properties,
				},
				person_properties: persons[person] ?? {},
			});
		}
	};
	createEventsAndIssue(
		ISSUE_ONE,
		"issue_one_fingerprint",
		["user_1", "user_2"],
		"2020-01-10T09:11:00Z",
		{
			name: "TypeError",
		},
	);
	createEventsAndIssue(ISSUE_TWO, "issue_two_fingerprint", ["user_1"], "2020-01-10T10:11:00Z", {
		name: "ReferenceError",
	});
	createEventsAndIssue(ISSUE_THREE, "issue_three_fingerprint", ["user_2"], "2020-01-10T11:11:00Z");

	const objects = new Map<string, Uint8Array>();
	const symbolSets = {
		get: async (key: string) => {
			const found = objects.get(key);
			return found ? { size: found.length, arrayBuffer: async () => found.slice().buffer } : null;
		},
	} as unknown as R2Bucket;
	/** When the events table last took a commit, as its manifests say: unset, unknown. */
	const table: { committedAt?: number } = {};
	const ask = async (question: Json, now = "2022-01-10T12:15:00Z", settings?: Json) => {
		const { engine, done } = madeEngine(events);
		cleanups.push(done);
		const flags = new MemoryFlagStore();
		if (settings) await flags.changeProjectSettings(settings, Date.parse(now));
		await flags.setGroupTypes({ "0": "organization", "1": "project" }, Date.parse(now));
		const response = await handleApi(
			new Request("https://example.com/v0/query", {
				method: "POST",
				headers: { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" },
				body: JSON.stringify({ kind: "error_issues", window: ALL, ...question }),
			}),
			ENV,
			{
				tokens: new MemoryTokenStore(),
				flags,
				issues,
				symbolSets,
				now: () => Date.parse(now),
				engine,
				...(table.committedAt === undefined
					? {}
					: {
							tableFiles: async () => ({
								snapshot_id: "1",
								committed_at: table.committedAt,
								files: [],
							}),
						}),
				build: { catalog: LOCAL_CATALOG, dialect: "duckdb" },
			},
		);
		if (!response) throw new Error("not an API path");
		return { status: response.status, body: (await response.json()) as Json };
	};
	const results = async (question: Json, now?: string) => {
		const answer = await ask(question, now);
		expect(answer.status, JSON.stringify(answer.body)).toBe(200);
		return (answer.body.results as { issues: Array<Json & { id: string; aggregations: Json }> })
			.issues;
	};
	const ids = async (question: Json, now?: string) =>
		(await results(question, now)).map((one) => one.id);
	return { issues, objects, table, events, createIssue, createEventsAndIssue, ask, results, ids };
}

describe.skipIf(!hasDuckDb())("test_error_tracking_query_runner.py", () => {
	it("test_issue_grouping: one issue, its two occurrences", async () => {
		const { results } = project();
		const [only, ...rest] = await results({ issue: ISSUE_ONE });
		expect(rest).toEqual([]);
		expect([only?.id, only?.aggregations.occurrences]).toEqual([ISSUE_ONE, 2]);
	});

	it("the answer's shape, PostHog's issue but its assignee", async () => {
		const { results } = project();
		const [one] = await results({ issue: ISSUE_ONE, buckets: 1 }, "2020-01-12T00:00:00Z");
		expect(one).toEqual({
			id: ISSUE_ONE,
			status: "active",
			severity: null,
			name: "TypeError",
			description: "",
			first_seen: "2020-01-10T09:11:00Z",
			last_seen: "2020-01-10T09:11:00Z",
			library: null,
			function: null,
			source: null,
			first_event: null,
			last_event: null,
			provisional: false,
			since_committed: null,
			aggregations: {
				occurrences: 2,
				sessions: 0,
				users: 2,
				volume_buckets: [{ label: "2019-01-01T00:00:00Z", value: 2 }],
			},
		});
	});

	it("test_search_query: a word in the exceptions' types", async () => {
		const { createEventsAndIssue, results } = project();
		const at = "2022-01-10T12:10:00Z";
		createEventsAndIssue(
			"01936e81-b0ce-7b56-8497-791e505b0d0c",
			"fingerprint_DatabaseNotFoundX",
			["user_1"],
			at,
			{
				properties: {
					$exception_list: [{ type: "DatabaseNotFoundX", value: "this is the same error message" }],
					$exception_types: "['DatabaseNotFoundX']",
				},
			},
		);
		createEventsAndIssue(
			"01936e81-f5ce-79b1-99f1-f0e9675fcfef",
			"fingerprint_DatabaseNotFoundY",
			["user_1"],
			at,
			{
				properties: {
					$exception_list: [{ type: "DatabaseNotFoundY", value: "this is the same error message" }],
					$exception_types: "['DatabaseNotFoundY']",
				},
			},
		);
		createEventsAndIssue(
			"01936e82-241e-7e27-b47d-6659c54eb0be",
			"fingerprint_xyz",
			["user_2"],
			at,
			{
				properties: { $exception_types: "['xyz']" },
			},
		);
		const found = (
			await results({
				window: { from: "2022-01-09T00:00:00Z", to: "2022-01-11T12:11:00Z" },
				search: "databasenot",
			})
		).sort((a, b) => (a.id < b.id ? -1 : 1));
		expect(
			found.map((one) => [
				one.id,
				one.aggregations.occurrences,
				one.aggregations.sessions,
				one.aggregations.users,
			]),
		).toEqual([
			["01936e81-b0ce-7b56-8497-791e505b0d0c", 1, 0, 1],
			["01936e81-f5ce-79b1-99f1-f0e9675fcfef", 1, 0, 1],
		]);
	});

	it("test_search_query_matches_current_issue_id_and_event_text: a UUID finds its issue, and the text naming it", async () => {
		const { createIssue, events, issues, ids } = project();
		const current = "01936e85-0000-7000-8000-00000000c0de";
		createIssue(current, "new_issue_fingerprint", "", "2022-01-10T12:00:00Z");
		await issues.mergeIssues(current, [ISSUE_THREE]);
		events.push({
			person: "user_1",
			event: "$exception",
			at: "2022-01-10T12:10:00Z",
			properties: {
				$exception_issue_id: ISSUE_TWO,
				$exception_fingerprint: "issue_two_fingerprint",
				$exception_values: `An error mentions ${current}`,
			},
		});
		expect(new Set(await ids({ search: ` ${current.toUpperCase()} ` }))).toEqual(
			new Set([current, ISSUE_TWO]),
		);
	});

	it("test_empty_search_query", async () => {
		const { ids } = project();
		expect(await ids({ search: "probs not found" })).toEqual([]);
	});

	it("test_search_query_with_multiple_search_items: every word, each in any field", async () => {
		const { createEventsAndIssue, results } = project();
		const at = "2022-01-10T12:10:00Z";
		const properties = (type: string) => ({
			$exception_types: `['${type}']`,
			$exception_values: "['this is the same error message']",
			$exception_sources: "['posthog/clickhouse/client/execute.py']",
		});
		createEventsAndIssue(
			"01936e81-b0ce-7b56-8497-791e505b0d0c",
			"fingerprint_DatabaseNotFoundX",
			["user_1"],
			at,
			{
				properties: properties("DatabaseNotFoundX"),
			},
		);
		createEventsAndIssue(
			"01936e81-f5ce-79b1-99f1-f0e9675fcfef",
			"fingerprint_DatabaseNotFoundY",
			["user_2"],
			at,
			{
				properties: properties("DatabaseNotFoundY"),
			},
		);
		const found = await results({ search: "databasenotfoundX clickhouse/client/execute.py" });
		expect(
			found.map((one) => [one.id, one.aggregations.occurrences, one.aggregations.users]),
		).toEqual([["01936e81-b0ce-7b56-8497-791e505b0d0c", 1, 1]]);
	});

	it("test_search_person_properties: the person's email", async () => {
		const { createEventsAndIssue, events, ids } = project();
		createEventsAndIssue(
			"684bd8ae-498f-4548-bc05-e621b5b5b9aa",
			"fingerprint_DatabaseNotFoundX",
			["david"],
			"2022-01-10T12:10:00Z",
		);
		(events.at(-1) as Made).person_properties = { email: "david@posthog.com" };
		expect(await ids({ search: "david@posthog.com" })).toEqual([
			"684bd8ae-498f-4548-bc05-e621b5b5b9aa",
		]);
	});

	it("test_only_returns_exception_events", async () => {
		const { events, ids } = project();
		events.push({
			person: "user_1",
			event: "$pageview",
			at: "2020-01-10T12:11:00Z",
			properties: { $exception_issue_id: ISSUE_ONE },
		});
		expect((await ids({})).length).toBe(3);
	});

	it("test_correctly_counts_session_ids: '' is none", async () => {
		const { events, results } = project();
		for (const session of [
			"0190a0a0-0000-7000-8000-000000000001",
			"0190a0a0-0000-7000-8000-000000000002",
			"",
		]) {
			events.push({
				person: "user_1",
				event: "$exception",
				at: "2022-01-10T12:10:00Z",
				session,
				properties: {
					$exception_issue_id: ISSUE_ONE,
					$exception_fingerprint: "issue_one_fingerprint",
				},
			});
		}
		const [one] = await results({ issue: ISSUE_ONE });
		expect(one?.aggregations.sessions).toBe(2);
	});

	it("test_correctly_counts_persons", async () => {
		const { results } = project();
		const [one] = await results({ issue: ISSUE_ONE });
		expect(one?.aggregations.users).toBe(2);
	});

	it("test_hogql_filters: a person property", async () => {
		const { ids } = project();
		const found = await ids({
			filters: [
				{ any: [{ type: "person", key: "email", operator: "exact", value: "email@posthog.com" }] },
			],
		});
		expect(new Set(found)).toEqual(new Set([ISSUE_ONE, ISSUE_THREE]));
	});

	it("test_ordering: last seen, newest first; first seen, oldest first", async () => {
		const { ids } = project();
		expect(await ids({ order_by: "last_seen" })).toEqual([ISSUE_THREE, ISSUE_TWO, ISSUE_ONE]);
		expect(await ids({ order_by: "first_seen" })).toEqual([ISSUE_ONE, ISSUE_TWO, ISSUE_THREE]);
	});

	it("test_status: by the issue's status now", async () => {
		const { issues, ids, results } = project();
		await issues.updateIssue(ISSUE_ONE, { status: "resolved", severity: "low" });
		expect(await ids({ status: "resolved", issue: ISSUE_ONE })).toEqual([ISSUE_ONE]);
		await issues.updateIssue(ISSUE_ONE, {
			status: "active",
			severity: "critical",
			name: "Updated TypeError",
		});
		expect(await ids({ status: "resolved" })).not.toContain(ISSUE_ONE);
		const [one] = await results({ status: "active", issue: ISSUE_ONE });
		expect([one?.status, one?.severity, one?.name]).toEqual([
			"active",
			"critical",
			"Updated TypeError",
		]);
		expect(await ids({})).toEqual([ISSUE_THREE, ISSUE_TWO, ISSUE_ONE]);
		expect(await ids({ status: "all" })).toEqual([ISSUE_THREE, ISSUE_TWO, ISSUE_ONE]);
	});

	it("test_overrides_aggregation: a merged fingerprint's occurrences count in the issue it is in now", async () => {
		const { issues, results } = project();
		await issues.mergeIssues(ISSUE_ONE, [ISSUE_THREE]);
		const found = await results({ order_by: "occurrences" });
		expect(found.map((one) => [one.id, one.aggregations.occurrences])).toEqual([
			[ISSUE_ONE, 3],
			[ISSUE_TWO, 1],
		]);
	});

	it("test_issue_filters, test_filter_group_operator", async () => {
		const { ids } = project();
		expect(
			await ids({
				issue_filters: [
					{ type: "error_tracking_issue", key: "name", operator: "exact", value: ["TypeError"] },
				],
			}),
		).toEqual([ISSUE_ONE]);
		const either = [
			{ type: "error_tracking_issue", key: "name", operator: "exact", value: ["TypeError"] },
			{ type: "error_tracking_issue", key: "name", operator: "exact", value: ["ReferenceError"] },
		];
		expect(new Set(await ids({ issue_filters: [{ any: either }] }))).toEqual(
			new Set([ISSUE_ONE, ISSUE_TWO]),
		);
		expect(await ids({ issue_filters: either })).toEqual([]);
	});

	it("test_issue_severity_filter: exact, is_set, is_not_set", async () => {
		const { issues, ids } = project();
		await issues.updateIssue(ISSUE_ONE, { severity: "high" });
		const severity = (operator: string, value?: string) => ({
			issue_filters: [
				{ type: "error_tracking_issue", key: "severity", operator, ...(value ? { value } : {}) },
			],
		});
		expect(await ids(severity("exact", "high"))).toEqual([ISSUE_ONE]);
		expect(await ids(severity("is_set"))).toEqual([ISSUE_ONE]);
		expect(new Set(await ids(severity("is_not_set")))).toEqual(new Set([ISSUE_TWO, ISSUE_THREE]));
	});

	it("test_event_filter_group_operator: OR and AND of event properties", async () => {
		const { createEventsAndIssue, ids } = project();
		const at = "2022-01-10T12:10:00Z";
		createEventsAndIssue("01936e80-aa51-746f-aec4-cdf16a5c5333", "firefox", ["user_1"], at, {
			properties: { $browser: "Firefox" },
		});
		createEventsAndIssue("01936e80-aa51-746f-aec4-cdf16a5c5334", "chrome", ["user_1"], at, {
			properties: { $browser: "Chrome" },
		});
		createEventsAndIssue("01936e80-aa51-746f-aec4-cdf16a5c5335", "safari", ["user_1"], at, {
			properties: { $browser: "Safari" },
		});
		const browsers = [
			{ type: "event", key: "$browser", operator: "exact", value: ["Firefox"] },
			{ type: "event", key: "$browser", operator: "exact", value: ["Chrome"] },
		];
		expect(new Set(await ids({ filters: [{ any: browsers }] }))).toEqual(
			new Set(["01936e80-aa51-746f-aec4-cdf16a5c5333", "01936e80-aa51-746f-aec4-cdf16a5c5334"]),
		);
		expect(await ids({ filters: browsers })).toEqual([]);
	});

	it("test_person_id_filter", async () => {
		const { createEventsAndIssue, ids } = project();
		const at = "2022-01-10T12:10:00Z";
		const arthur = "0190a0a0-0000-7000-8000-00000000a7a7";
		// The person, by the key its events carry, as ingest folds it from the id.
		createEventsAndIssue(
			"684bd8ae-498f-4548-bc05-e621b5b5b9ab",
			"fingerprint_DatabaseNotFound1",
			[personKeyFor(arthur)],
			at,
		);
		createEventsAndIssue(
			"684bd8ae-498f-4548-bc05-e621b5b5b9ac",
			"fingerprint_DatabaseNotFound2",
			["foo"],
			at,
		);
		expect(await ids({ person_id: arthur })).toEqual(["684bd8ae-498f-4548-bc05-e621b5b5b9ab"]);
	});

	it("test_group_key_filter", async () => {
		const { createEventsAndIssue, ids } = project();
		const at = "2022-01-10T12:10:00Z";
		createEventsAndIssue(
			"784bd8ae-498f-4548-bc05-e621b5b5b9a1",
			"fingerprint_group_a",
			["user_1"],
			at,
			{ groups: { organization: "org:acme" } },
		);
		createEventsAndIssue(
			"784bd8ae-498f-4548-bc05-e621b5b5b9a2",
			"fingerprint_group_b",
			["user_2"],
			at,
			{ groups: { organization: "org:widgets" } },
		);
		createEventsAndIssue(
			"784bd8ae-498f-4548-bc05-e621b5b5b9a3",
			"fingerprint_project_1",
			["user_1"],
			at,
			{ groups: { project: "project:alpha" } },
		);
		expect(await ids({ group: { group_type_index: 0, key: "org:acme" } })).toEqual([
			"784bd8ae-498f-4548-bc05-e621b5b5b9a1",
		]);
		expect(await ids({ group: { group_type_index: 0, key: "org:widgets" } })).toEqual([
			"784bd8ae-498f-4548-bc05-e621b5b5b9a2",
		]);
		expect(await ids({ group: { group_type_index: 1, key: "project:alpha" } })).toEqual([
			"784bd8ae-498f-4548-bc05-e621b5b5b9a3",
		]);
		expect(await ids({ group: { group_type_index: 0, key: "nonexistent" } })).toEqual([]);
	});

	it("test_first_seen_filters", async () => {
		const { ids } = project();
		const cutoff = "2020-01-10T10:11:00Z";
		const firstSeen = (operator: string) => ({
			issue_filters: [{ type: "error_tracking_issue", key: "first_seen", operator, value: cutoff }],
		});
		expect(await ids(firstSeen("gte"), "2020-01-10T12:11:00Z")).toEqual([ISSUE_THREE, ISSUE_TWO]);
		expect(await ids(firstSeen("lt"), "2020-01-10T12:11:00Z")).toEqual([ISSUE_ONE]);
	});

	it("test_volume_aggregation_simple: three bins of a day", async () => {
		const { results } = project();
		const found = await results(
			{ buckets: 3, window: { from: "2020-01-10T00:00:00Z", to: "2020-01-11T00:00:00Z" } },
			"2020-01-12T00:00:00Z",
		);
		expect(found.length).toBe(3);
		for (const one of found) expect((one.aggregations.volume_buckets as Json[]).length).toBe(3);
		const bins = (found[0] as { aggregations: Json }).aggregations.volume_buckets as Json[];
		expect(bins.map((bin) => bin.value)).toEqual([0, 1, 0]);
		expect(bins.map((bin) => bin.label)).toEqual([
			"2020-01-10T00:00:00Z",
			"2020-01-10T08:00:00Z",
			"2020-01-10T16:00:00Z",
		]);
	});

	it("test_volume_aggregation_counts_only: no bins", async () => {
		const { results } = project();
		const found = await results(
			{ buckets: 0, window: { from: "2020-01-10T00:00:00Z", to: "2020-01-11T00:00:00Z" } },
			"2020-01-12T00:00:00Z",
		);
		expect(found.length).toBe(3);
		for (const one of found) {
			expect(one.aggregations.volume_buckets).toEqual([]);
			expect(one.aggregations.occurrences as number).toBeGreaterThanOrEqual(1);
		}
	});

	it("test_volume_aggregation_advanced: left-closed bins, an event on a bin's edge in the next", async () => {
		const { createIssue, events, results } = project();
		const issue = "e9ac529f-ac1c-4a96-bd3a-102334368d64";
		createIssue(issue, "fingerprint", "", "2025-05-04T00:00:00Z");
		for (let hour = 0; hour < 24; hour++) {
			for (let person = 0; person < 5; person++) {
				events.push({
					person: `${issue}_${hour}_${person}`,
					event: "$exception",
					at: new Date(Date.parse("2025-05-05T00:00:00Z") - hour * 3_600_000).toISOString(),
					properties: {
						$exception_issue_id: issue,
						$exception_fingerprint: "fingerprint",
						$exception_list: [],
					},
				});
			}
		}
		const [one] = await results(
			{ buckets: 4, issue, window: { from: "2025-05-04T00:00:00Z", to: "2025-05-06T00:00:00Z" } },
			"2025-05-05T00:00:00Z",
		);
		const bins = (one as { aggregations: Json }).aggregations.volume_buckets as Json[];
		expect(bins.map((bin) => bin.value)).toEqual([55, 60, 5, 0]);
	});

	it("test_rejects_invalid_params, test_canonicalizes_uuid_params", async () => {
		const { ask, results } = project();
		for (const [field, value] of [
			["issue", "test-distinct-id"],
			["person_id", "test-distinct-id"],
			["search", Array.from({ length: 101 }, () => "token").join(" ")],
		]) {
			const refused = await ask({ [field as string]: value });
			expect(refused.status, field).toBe(400);
		}
		const [one] = await results({ issue: ISSUE_ONE.replaceAll("-", "").toUpperCase() });
		expect(one?.id).toBe(ISSUE_ONE);
	});

	it("first and last events, when asked", async () => {
		const { results } = project();
		const [one] = await results({ issue: ISSUE_ONE, first_event: true, last_event: true });
		expect(one?.first_event).toMatchObject({
			distinct_id: "d-user_1",
			timestamp: "2020-01-10T09:11:00Z",
		});
		expect(one?.last_event).toMatchObject({
			distinct_id: "d-user_2",
			timestamp: "2020-01-10T09:11:00Z",
		});
		const first = one?.first_event as Json;
		expect(JSON.parse(first.properties as string)).toMatchObject({
			$exception_issue_id: ISSUE_ONE,
		});
	});

	it("lists an issue first seen after the table's last commit from its shards, provisional", async () => {
		const { issues, table, results } = project();
		table.committedAt = Date.parse("2022-01-10T12:05:00Z");
		const newIssue = "019a0000-0000-7000-8000-0000000000aa";
		const at = Date.parse("2022-01-10T12:10:00Z");
		await issues.link(
			[
				{
					fingerprint: "fresh",
					newIssueId: newIssue,
					name: "RangeError",
					description: "fresh",
					firstSeen: at,
					eventId: "019a0000-0000-7000-8000-0000000000ab",
				},
			],
			at,
		);
		const listed = await results({ last_event: true, buckets: 2 });
		expect(listed[0]).toMatchObject({
			id: newIssue,
			name: "RangeError",
			provisional: true,
			since_committed: 1,
			first_seen: "2022-01-10T12:10:00Z",
			last_seen: "2022-01-10T12:10:00Z",
			aggregations: null,
			last_event: null,
			function: null,
		});
		// The table's issues: committed, none of theirs after that commit.
		expect(listed.slice(1).map((one) => [one.provisional, one.since_committed])).toEqual([
			[false, 0],
			[false, 0],
			[false, 0],
		]);
		expect(await results({ issue: newIssue })).toHaveLength(1);
		// What its shards can't say of it: a filter on its events, or a search.
		expect(
			(await results({ person_id: "01936e7f-0000-7000-8000-000000000000" })).map((one) => one.id),
		).not.toContain(newIssue);
		expect((await results({ search: "RangeError" })).map((one) => one.id)).not.toContain(newIssue);
		// Without the commit's time, the table's alone.
		table.committedAt = undefined;
		const unknown = await results({});
		expect(unknown.map((one) => one.id)).not.toContain(newIssue);
		expect(unknown.every((one) => one.since_committed === null)).toBe(true);
	});

	it("a last event stored while its map was loading is served translated, once the map is saved", async () => {
		const { issues, objects, createEventsAndIssue, results } = project();
		const issue = "019a0000-0000-7000-8000-000000000001";
		const url = "https://cdn.example.com/static/chunk.js";
		const fixture = (name: string) =>
			readFileSync(
				new URL(
					`../../error-tracking/src/fixtures/sourcemaps/js-source-scopes/simple/${name}`,
					import.meta.url,
				).pathname,
				"utf8",
			);
		const rawFrame = {
			lineno: 1,
			colno: 11,
			filename: url,
			function: "t",
			in_app: true,
			synthetic: false,
		};
		const frame = {
			// As ingest names it: the hash of its raw frame, which a translation holds it to.
			raw_id: `${await rawFrameHash(readRawFrame({ platform: "web:javascript", ...rawFrame }))}/0`,
			mangled_name: "t",
			line: 1,
			column: 11,
			source: "/static/chunk.js",
			in_app: true,
			lang: "javascript",
			resolved: false,
			resolve_failure: `${PENDING_FAILURE}${url}`,
			synthetic: false,
			suspicious: false,
			junk_drawer: { raw_frame: rawFrame },
		};
		createEventsAndIssue(issue, "pending_fingerprint", ["user_1"], "2020-01-10T11:30:00Z", {
			properties: {
				$exception_list: [
					{ type: "Error", value: "wat", stacktrace: { type: "resolved", frames: [frame] } },
				],
				$exception_sources: ["/static/chunk.js"],
				$exception_functions: [],
				$exception_symbolication: "pending",
			},
		});
		// The plain list's row: its stored names, none translated yet.
		expect((await results({ issue }))[0]).toMatchObject({ function: null });
		const pendingNow = await results({ issue, last_event: true });
		const stored = pendingNow[0]?.last_event as Json;
		expect(JSON.parse(stored.properties as string)).toMatchObject({
			$exception_symbolication: "pending",
		});

		// The map loaded after the batch: saved, as the resolver saves a fetched one.
		const key = "symbolsets/one";
		objects.set(
			key,
			writeSourceAndMap({
				minifiedSource: fixture("minified.js"),
				sourcemap: fixture("minified.js.map"),
			}),
		);
		await issues.saveFetchedSymbolSet(url, key, "hash", Date.parse("2020-01-10T11:31:00Z"));
		const [one] = await results({ issue, last_event: true });
		const last = one?.last_event as Json;
		const served = JSON.parse(last.properties as string) as Json;
		expect(served).toMatchObject({
			$exception_symbolication: "translated",
			$exception_functions: ["abcd"],
			$exception_list: [
				{
					stacktrace: { frames: [{ resolved: true, resolved_name: "abcd", raw_id: frame.raw_id }] },
				},
			],
		});
		expect(one).toMatchObject({ function: "abcd" });
		expect(served.$exception_sources).toEqual([one?.source]);
		// The list's row names it translated without its last event asked.
		const [row] = await results({ issue });
		expect(row).toMatchObject({ function: "abcd", source: one?.source, last_event: null });
	});

	it("an issue's events: `events` with `issue`, a merged fingerprint's included", async () => {
		const { issues, ask } = project();
		await issues.mergeIssues(ISSUE_ONE, [ISSUE_THREE]);
		const answer = await ask({
			kind: "events",
			issue: ISSUE_ONE,
			columns: ["distinct_id", "properties.$exception_fingerprint"],
		});
		expect(answer.status, JSON.stringify(answer.body)).toBe(200);
		const rows = (answer.body.results as { rows: unknown[][] }).rows;
		expect(rows).toEqual([
			["d-user_2", "issue_three_fingerprint"],
			// At one time, by id, newest first.
			["d-user_2", "issue_one_fingerprint"],
			["d-user_1", "issue_one_fingerprint"],
		]);
		const none = await ask({ kind: "events", issue: ISSUE_THREE, columns: ["distinct_id"] });
		expect((none.body.results as { rows: unknown[][] }).rows).toEqual([]);
	});

	it("paged, with a tie-break by id", async () => {
		const { results } = project();
		const page = await results({ limit: 2, offset: 1, order_by: "occurrences" });
		// Two and three have one occurrence each: by id after.
		expect(page.map((one) => one.id)).toEqual([ISSUE_TWO, ISSUE_THREE]);
	});
});

describe("TestSearchTokenizer", () => {
	it("test_tokenizer", () => {
		const cases: Array<[string, string[]]> = [
			[
				`This is a "quoted string" and this is 'another one' with some words`,
				[
					"This",
					"is",
					"a",
					"quoted string",
					"and",
					"this",
					"is",
					"another one",
					"with",
					"some",
					"words",
				],
			],
			[
				`Empty quotes: "" and '' should be preserved`,
				["Empty", "quotes:", "", "and", "", "should", "be", "preserved"],
			],
			[`Nested "quotes 'are' tricky" to handle`, ["Nested", "quotes 'are' tricky", "to", "handle"]],
			[
				`Unmatched quotes: "open quote and 'partial quote`,
				["Unmatched", "quotes:", "open", "quote", "and", "partial", "quote"],
			],
			["Multiple     spaces      between words", ["Multiple", "spaces", "between", "words"]],
			[
				"Special characters: @#$% should be treated as words",
				["Special", "characters:", "@#$%", "should", "be", "treated", "as", "words"],
			],
			[
				`Single quotes at "start" and 'end' of string`,
				["Single", "quotes", "at", "start", "and", "end", "of", "string"],
			],
			[`"Entire string is quoted"`, ["Entire string is quoted"]],
			[
				`Escaped quotes: "He said "Hello" to me"`,
				["Escaped", "quotes:", "He said ", "Hello", "to", "me"],
			],
		];
		for (const [input, output] of cases) expect(searchTokens(input), input).toEqual(output);
	});
});
