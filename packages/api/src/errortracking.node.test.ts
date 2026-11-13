/**
 * Error tracking's resources (API.md §5.22), held to PostHog's tests of
 * them at `6e7cc9f` (`products/error_tracking/backend/tests/api/
 * test_error_tracking_api.py` and the rule views' tests), but for what only
 * PostHog's Django has: assignees and roles, cohorts, external issues, the
 * activity log and lifecycle events.
 */

import { type LinkItem, memoryIssueStore, REST_FINGERPRINT, uuidV7 } from "@plovent/error-tracking";
import { describe, expect, it } from "vitest";
import { type ApiEnv, handleApi } from "./api.ts";
import { MemoryTokenStore } from "./tokens.ts";

const ADMIN = "admin-secret-for-tests";
const ENV: ApiEnv = { ADMIN_TOKEN: ADMIN, PROJECT_ID: "test" };

type Json = Record<string, unknown>;

function project(now = "2025-01-01T00:00:00Z") {
	const issues = memoryIssueStore();
	const tokens = new MemoryTokenStore();
	const clock = { now: Date.parse(now) };
	const call = async (method: string, path: string, body?: unknown) => {
		const response = await handleApi(
			new Request(`https://example.com${path}`, {
				method,
				headers: { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" },
				...(body === undefined ? {} : { body: JSON.stringify(body) }),
			}),
			ENV,
			{ tokens, issues, now: () => clock.now },
		);
		if (!response) throw new Error(`nothing answered ${method} ${path}`);
		const text = await response.text();
		return { status: response.status, body: (text ? JSON.parse(text) : {}) as Json };
	};
	/** PostHog's `create_issue`: an issue with these fingerprints, first seen now. */
	const createIssue = async (fingerprints: string[] = [`fp-${crypto.randomUUID()}`]) => {
		const id = uuidV7(clock.now);
		clock.now += 1;
		const items: LinkItem[] = fingerprints.map((fingerprint) => ({
			fingerprint,
			newIssueId: id,
			name: "Error",
			description: "",
			firstSeen: Date.parse(now),
		}));
		const [first] = await issues.link(items.slice(0, 1), clock.now);
		// Its other fingerprints, moved in as a merge would, but not counted as moves.
		for (const item of items.slice(1)) {
			issues.tables.putFingerprint({
				fingerprint: item.fingerprint,
				issue_id: first?.issueId as string,
				version: 0,
				first_seen: item.firstSeen,
				created_at: clock.now,
			});
		}
		return first?.issueId as string;
	};
	return { call, createIssue, issues, clock };
}

describe("issues: test_error_tracking_api.py", () => {
	it("test_issue_not_found_fingerprint_redirect", async () => {
		const { call, createIssue } = project();
		const merged = await createIssue(["merged_fingerprint"]);
		const deleted = uuidV7();
		expect((await call("GET", `/v0/error_tracking/issues/${deleted}`)).status).toBe(404);
		const redirected = await call(
			"GET",
			`/v0/error_tracking/issues/${deleted}?fingerprint=merged_fingerprint`,
		);
		expect([redirected.status, redirected.body]).toEqual([308, { issue_id: merged }]);
	});

	it("test_issue_fingerprint_does_not_redirect_when_not_merged", async () => {
		const { call, createIssue } = project();
		const id = await createIssue(["fingerprint"]);
		const found = await call("GET", `/v0/error_tracking/issues/${id}?fingerprint=fingerprint`);
		expect([found.status, found.body.id]).toEqual([200, id]);
	});

	it("test_issue_fetch: the shape", async () => {
		const { call, createIssue } = project();
		const id = await createIssue(["fingerprint"]);
		const found = await call("GET", `/v0/error_tracking/issues/${id.toUpperCase()}`);
		expect(found.body).toEqual({
			id,
			status: "active",
			severity: null,
			name: "Error",
			description: "",
			first_seen: "2025-01-01T00:00:00Z",
			created_at: "2025-01-01T00:00:00.001Z",
			// Plovent's: its counts as exceptions arrive, the one that made it here (§5.22).
			live: {
				provisional: true,
				last_5_minutes: 1,
				last_hour: 1,
				last_seen: "2025-01-01T00:00:00.001Z",
			},
			// Plovent's: the run of exceptions it is in (§5.22).
			incident: {
				id: expect.any(String),
				issue_id: id,
				state: "open",
				opened_at: "2025-01-01T00:00:00.001Z",
				last_seen: "2025-01-01T00:00:00.001Z",
				occurrences: 1,
				visitors: 0,
				releases: [],
				ray_ids: [],
				event_ids: [],
			},
		});
	});

	it("test_issue_list_paginates_without_aggregating_all_fingerprints: newest first, the earliest fingerprint's first sighting", async () => {
		const { call, createIssue, issues } = project();
		const ids = [await createIssue(), await createIssue(), await createIssue()];
		const middle = ids[1] as string;
		issues.tables.putFingerprint({
			fingerprint: "earlier",
			issue_id: middle,
			version: 0,
			first_seen: Date.parse("2024-12-01T00:00:00Z"),
			created_at: 0,
		});
		const first = await call("GET", "/v0/error_tracking/issues?limit=1");
		expect((first.body.issues as Json[]).map((one) => one.id)).toEqual([ids[2]]);
		const second = await call(
			"GET",
			`/v0/error_tracking/issues?limit=1&cursor=${first.body.next_cursor as string}`,
		);
		expect(second.body.issues).toEqual([
			expect.objectContaining({ id: middle, first_seen: "2024-12-01T00:00:00Z" }),
		]);
		const last = await call(
			"GET",
			`/v0/error_tracking/issues?limit=1&cursor=${second.body.next_cursor as string}`,
		);
		expect([(last.body.issues as Json[]).length, last.body.next_cursor]).toEqual([1, null]);
	});

	it("test_issue_update", async () => {
		const { call, createIssue } = project();
		const id = await createIssue(["fingerprint"]);
		const changed = await call("PATCH", `/v0/error_tracking/issues/${id}`, {
			status: "resolved",
			severity: "high",
		});
		expect(changed.body).toMatchObject({ id, status: "resolved", severity: "high" });
		const cleared = await call("PATCH", `/v0/error_tracking/issues/${id}`, {
			severity: null,
			name: "Renamed",
			description: "Described",
		});
		expect(cleared.body).toMatchObject({
			severity: null,
			name: "Renamed",
			description: "Described",
		});
		expect(
			(await call("PATCH", `/v0/error_tracking/issues/${uuidV7()}`, { status: "active" })).status,
		).toBe(404);
	});

	it("test_issue_update_rejects_deprecated_status, test_issue_bulk_rejects_deprecated_status", async () => {
		const { call, createIssue } = project();
		const id = await createIssue(["fingerprint"]);
		for (const status of ["archived", "pending_release"]) {
			const refused = await call("PATCH", `/v0/error_tracking/issues/${id}`, { status });
			expect([refused.status, refused.body.attr]).toEqual([400, "status"]);
			const bulk = await call("POST", "/v0/error_tracking/issues/bulk", {
				ids: [id],
				action: "set_status",
				status,
			});
			expect(bulk.status).toBe(400);
		}
		expect((await call("GET", `/v0/error_tracking/issues/${id}`)).body.status).toBe("active");
	});

	it("test_error_tracking_issue_bulk_resolve: ids of no issue passed over", async () => {
		const { call, createIssue } = project();
		const a = await createIssue();
		const b = await createIssue();
		const done = await call("POST", "/v0/error_tracking/issues/bulk", {
			ids: [a, b, uuidV7(), "not-an-id"],
			action: "set_status",
			status: "resolved",
		});
		expect(done.body).toEqual({ success: true });
		for (const id of [a, b]) {
			expect((await call("GET", `/v0/error_tracking/issues/${id}`)).body.status).toBe("resolved");
		}
	});

	it("test_issue_merge: the source's fingerprint moved, counted, and the source gone", async () => {
		const { call, createIssue, issues } = project();
		const one = await createIssue(["fingerprint_one"]);
		const two = await createIssue(["fingerprint_two"]);
		const merged = await call("POST", `/v0/error_tracking/issues/${one}/merge`, { ids: [two] });
		expect([merged.status, merged.body]).toEqual([200, { success: true }]);
		const rows = await issues.fingerprints(one);
		expect(rows.map((row) => [row.fingerprint, row.version]).sort()).toEqual([
			["fingerprint_one", 0],
			["fingerprint_two", 1],
		]);
		expect((await issues.listIssues()).map((issue) => issue.id)).toEqual([one]);
		expect(await issues.overrides()).toEqual([{ fingerprint: "fingerprint_two", issue_id: one }]);
	});

	it("refuses to merge away or split an issue that keeps exceptions past the limit of new issues, saying why", async () => {
		const { call, createIssue, issues } = project();
		const one = await createIssue(["fingerprint_one"]);
		// The rest's issue, as the store makes it once the hour's new issues are spent (§5.22).
		const rest = await createIssue([REST_FINGERPRINT]);
		const merged = await call("POST", `/v0/error_tracking/issues/${one}/merge`, { ids: [rest] });
		expect(merged.status).toBe(400);
		expect(merged.body).toMatchObject({
			code: "past_limit",
			attr: "ids",
			detail:
				"an issue that keeps exceptions past the hourly limit of new issues cannot be merged into another: they are stored under their own fingerprints, which would not follow it",
		});
		const split = await call("POST", `/v0/error_tracking/issues/${rest}/split`, {
			fingerprints: [{ fingerprint: REST_FINGERPRINT }],
		});
		expect([split.status, split.body.code, split.body.attr]).toEqual([
			400,
			"past_limit",
			"fingerprints",
		]);
		expect((await issues.listIssues()).map((issue) => issue.id).toSorted()).toEqual(
			[one, rest].toSorted(),
		);
		expect(await issues.overrides()).toEqual([]);
		// Another issue is merged into it as into any.
		const into = await call("POST", `/v0/error_tracking/issues/${rest}/merge`, { ids: [one] });
		expect([into.status, into.body]).toEqual([200, { success: true }]);
	});

	it("test_issue_merge_drops_stale_source_and_merges_the_rest", async () => {
		const { call, createIssue, issues } = project();
		const target = await createIssue(["fingerprint_target"]);
		const live = await createIssue(["fingerprint_live"]);
		const stale = uuidV7();
		const merged = await call("POST", `/v0/error_tracking/issues/${target}/merge`, {
			ids: [live, stale],
		});
		expect(merged.status).toBe(200);
		expect(await issues.getIssue(live)).toBeNull();
		expect(await issues.issueOfFingerprint("fingerprint_live")).toBe(target);
	});

	it("test_issue_merge_returns_not_found_when_target_issue_is_stale; none to merge is no success", async () => {
		const { call, createIssue, issues } = project();
		const source = await createIssue(["fingerprint_source"]);
		const missing = await call("POST", `/v0/error_tracking/issues/${uuidV7()}/merge`, {
			ids: [source],
		});
		expect(missing.status).toBe(404);
		expect(await issues.issueOfFingerprint("fingerprint_source")).toBe(source);
		const itself = await call("POST", `/v0/error_tracking/issues/${source}/merge`, {
			ids: [source],
		});
		expect(itself.body).toEqual({ success: false });
	});

	it("test_issue_merge_requires_ids", async () => {
		const { call, createIssue } = project();
		const id = await createIssue();
		const refused = await call("POST", `/v0/error_tracking/issues/${id}/merge`, {});
		expect([refused.status, refused.body.type, refused.body.attr]).toEqual([
			400,
			"validation_error",
			"ids",
		]);
	});

	it("test_issue_split", async () => {
		const { call, createIssue, issues } = project();
		const id = await createIssue(["fingerprint_one", "fingerprint_two"]);
		const split = await call("POST", `/v0/error_tracking/issues/${id}/split`, {
			fingerprints: [
				{ fingerprint: "fingerprint_two", name: "Split issue" },
				{ fingerprint: "not_its" },
			],
		});
		expect(split.body.success).toBe(true);
		const made = split.body.new_issue_ids as string[];
		expect(made.length).toBe(1);
		expect((await issues.fingerprints(id)).map((row) => row.fingerprint)).toEqual([
			"fingerprint_one",
		]);
		expect(await issues.getIssue(made[0] as string)).toMatchObject({
			name: "Split issue",
			status: "active",
		});
		expect((await issues.listIssues()).length).toBe(2);
	});

	it("test_issue_split_requires_fingerprint_on_each_entry", async () => {
		const { call, createIssue } = project();
		const id = await createIssue();
		const refused = await call("POST", `/v0/error_tracking/issues/${id}/split`, {
			fingerprints: [{ name: "Missing fingerprint" }],
		});
		expect([refused.status, refused.body.type]).toEqual([400, "validation_error"]);
	});

	it("test_fingerprint_resolve_returns_issue, test_fingerprint_resolve_error_cases", async () => {
		const { call, createIssue } = project();
		const fingerprint = "$uper/strange#fingerprint";
		const id = await createIssue([fingerprint]);
		const found = await call(
			"GET",
			`/v0/error_tracking/fingerprints/resolve?fingerprint=${encodeURIComponent(fingerprint)}`,
		);
		expect([found.body.issue_id, found.body.fingerprint]).toEqual([id, fingerprint]);
		expect((await call("GET", "/v0/error_tracking/fingerprints/resolve")).status).toBe(400);
		expect(
			(await call("GET", "/v0/error_tracking/fingerprints/resolve?fingerprint=does_not_exist"))
				.status,
		).toBe(404);
		const listed = await call("GET", `/v0/error_tracking/fingerprints?issue_id=${id}`);
		expect((listed.body.fingerprints as Json[]).map((one) => one.fingerprint)).toEqual([
			fingerprint,
		]);
		expect((await call("GET", "/v0/error_tracking/fingerprints?issue_id=nope")).body.detail).toBe(
			"issue_id must be a valid UUID",
		);
	});
});

describe("rules", () => {
	const TYPES = [
		{ type: "event", key: "$exception_types", operator: "exact", value: ["ChunkLoadError"] },
	];

	it("a suppression rule: made, listed, changed, reordered, deleted", async () => {
		const { call } = project();
		const made = await call("POST", "/v0/error_tracking/suppression_rules", { filters: TYPES });
		expect([made.status, made.body]).toEqual([
			201,
			{
				id: expect.stringMatching(/^[0-9a-f-]{36}$/),
				filters: TYPES,
				order_key: 0,
				sampling_rate: 1,
				created_at: "2025-01-01T00:00:00Z",
				updated_at: "2025-01-01T00:00:00Z",
			},
		]);
		const id = made.body.id as string;
		const all = await call("POST", "/v0/error_tracking/suppression_rules", {});
		expect(all.body.filters).toEqual([]);
		const changed = await call("PATCH", `/v0/error_tracking/suppression_rules/${id}`, {
			sampling_rate: 0.25,
		});
		expect(changed.body.sampling_rate).toBe(0.25);
		await call("PATCH", "/v0/error_tracking/suppression_rules/reorder", {
			orders: { [id]: 5, [all.body.id as string]: 1 },
		});
		const listed = await call("GET", "/v0/error_tracking/suppression_rules");
		expect((listed.body.rules as Json[]).map((rule) => [rule.id, rule.order_key])).toEqual([
			[all.body.id, 1],
			[id, 5],
		]);
		expect((await call("DELETE", `/v0/error_tracking/suppression_rules/${id}`)).status).toBe(204);
		expect((await call("GET", `/v0/error_tracking/suppression_rules/${id}`)).status).toBe(404);
		// A rule of one kind is no rule of another.
		expect(
			(await call("GET", `/v0/error_tracking/severity_rules/${all.body.id as string}`)).status,
		).toBe(404);
	});

	it("a rule's filters are the exception event's own properties", async () => {
		const { call } = project();
		const refused = await call("POST", "/v0/error_tracking/suppression_rules", {
			filters: [{ type: "person", key: "email", operator: "exact", value: ["a@b.c"] }],
		});
		expect([refused.status, refused.body.attr]).toEqual([400, "filters[0].type"]);
		const regex = await call("POST", "/v0/error_tracking/suppression_rules", {
			filters: [{ type: "event", key: "$exception_values", operator: "regex", value: "(?<=a)b" }],
		});
		expect(regex.status).toBe(400);
	});

	it("a grouping rule needs filters, and names the issue it made", async () => {
		const { call, issues } = project();
		const empty = await call("POST", "/v0/error_tracking/grouping_rules", { filters: [] });
		expect([empty.status, empty.body.detail]).toEqual([
			400,
			"Filters must contain at least one filter value.",
		]);
		const made = await call("POST", "/v0/error_tracking/grouping_rules", {
			filters: TYPES,
			description: "Chunks",
		});
		expect(made.body).toMatchObject({ description: "Chunks", issue: null });
		const id = made.body.id as string;
		const [linked] = await issues.link(
			[
				{
					fingerprint: `custom-rule:${id}`,
					newIssueId: uuidV7(),
					name: "ChunkLoadError",
					description: "",
					firstSeen: 0,
				},
			],
			0,
		);
		const found = await call("GET", `/v0/error_tracking/grouping_rules/${id}`);
		expect(found.body.issue).toEqual({ id: linked?.issueId, name: "ChunkLoadError" });
	});

	it("a severity rule names its severity", async () => {
		const { call } = project();
		const made = await call("POST", "/v0/error_tracking/severity_rules", {
			filters: [],
			severity: "critical",
		});
		expect(made.body).toMatchObject({ severity: "critical", filters: [] });
		const missing = await call("POST", "/v0/error_tracking/severity_rules", { filters: [] });
		expect(missing.status).toBe(400);
	});
});
