// What drops exceptions at ingest, a limited credential's asked of a person
// (API.md §5.22, §5.45): a suppression rule made or changed, and an issue
// suppressed, itself or by a merge into one that is. Everything else of error
// tracking an agent's token changes at once.

import { memoryIssueStore, uuidV7 } from "@plovent/error-tracking";
import { MemoryFlagStore } from "@plovent/flags";
import { describe, expect, it } from "vitest";
import { nodeSql } from "../../destinations/src/sql.fixture.ts";
import { type Json, libraryProject } from "./library.fixture.ts";

const PAGE = (id: number, project: string) =>
	`https://auth.example.com/approve?request=${id}&project=${project}`;
const TYPES = [
	{ type: "event", key: "$exception_types", operator: "exact", value: ["ChunkLoadError"] },
];

function setup() {
	const issues = memoryIssueStore();
	const p = libraryProject(nodeSql(), {
		flags: new MemoryFlagStore(),
		approvalPage: PAGE,
		issues,
	});
	const token = async (agent: boolean) => {
		const made = await p.call("POST", "/v0/tokens", {
			label: agent ? "an agent" : "Ada",
			scopes: agent ? ["agent"] : ["error_tracking:read", "error_tracking:write"],
			...(agent ? {} : { full_access: true }),
		});
		expect(made.status, JSON.stringify(made.body)).toBe(201);
		return made.body.token as string;
	};
	const link = async (fingerprint: string) => {
		const [linked] = await issues.link(
			[
				{
					fingerprint,
					newIssueId: uuidV7(Date.now()),
					name: "TypeError",
					description: fingerprint,
					firstSeen: Date.now(),
				},
			],
			Date.now(),
		);
		return linked?.issueId as string;
	};
	const status = async (id: string) =>
		(await p.call("GET", `/v0/error_tracking/issues/${id}`)).body.status;
	return { ...p, issues, token, link, status };
}

describe("a limited credential's suppression of exceptions", () => {
	it("makes a rule only once a person approves it, as a change request", async () => {
		const p = setup();
		const agent = await p.token(true);
		const person = await p.token(false);
		const asked = await p.call(
			"POST",
			"/v0/error_tracking/suppression_rules",
			{ filters: TYPES },
			agent,
		);
		expect(asked.status, JSON.stringify(asked.body)).toBe(202);
		expect(asked.body).toMatchObject({
			approval_required: true,
			request: {
				operation: "createSuppressionRule",
				scope: "Project",
				item_key: "a new error suppression rule",
				needs: expect.arrayContaining(["error_tracking:write"]),
			},
			refused: { code: "agent_suppression_review" },
		});
		expect((await p.call("GET", "/v0/error_tracking/suppression_rules")).body.rules).toEqual([]);
		const approved = await p.call("POST", "/v0/approvals/1/approve", {}, person);
		expect(approved.status, JSON.stringify(approved.body)).toBe(200);
		expect(approved.body).toMatchObject({ applied: true, answer: { filters: TYPES } });
		const rules = (await p.call("GET", "/v0/error_tracking/suppression_rules")).body
			.rules as Json[];
		expect(rules.map((rule) => rule.filters)).toEqual([TYPES]);
		const id = rules[0]?.id as string;
		// What it drops changed waits too; its order and its deletion do not.
		expect(
			(
				await p.call(
					"PATCH",
					`/v0/error_tracking/suppression_rules/${id}`,
					{ sampling_rate: 0.5 },
					agent,
				)
			).status,
		).toBe(202);
		expect(
			(
				await p.call(
					"PATCH",
					"/v0/error_tracking/suppression_rules/reorder",
					{ orders: { [id]: 3 } },
					agent,
				)
			).status,
		).toBe(204);
		expect(
			(await p.call("DELETE", `/v0/error_tracking/suppression_rules/${id}`, undefined, agent))
				.status,
		).toBe(204);
	});

	it("suppresses an issue, or merges into a suppressed one, only once a person approves", async () => {
		const p = setup();
		const agent = await p.token(true);
		const person = await p.token(false);
		const [one, two, three] = [await p.link("a"), await p.link("b"), await p.link("c")];
		const asked = await p.call(
			"PATCH",
			`/v0/error_tracking/issues/${one}`,
			{ status: "suppressed" },
			agent,
		);
		expect(asked.status, JSON.stringify(asked.body)).toBe(202);
		expect(asked.body).toMatchObject({
			request: { operation: "updateIssue", item_key: `error issue ${one}, suppressed` },
		});
		expect(await p.status(one)).toBe("active");
		const bulk = await p.call(
			"POST",
			"/v0/error_tracking/issues/bulk",
			{ action: "set_status", ids: [two], status: "suppressed" },
			agent,
		);
		expect(bulk.status, JSON.stringify(bulk.body)).toBe(202);
		expect(await p.status(two)).toBe("active");
		// Any other status is made at once.
		expect(
			(await p.call("PATCH", `/v0/error_tracking/issues/${two}`, { status: "resolved" }, agent))
				.status,
		).toBe(200);
		expect(await p.status(two)).toBe("resolved");
		expect((await p.call("POST", "/v0/approvals/1/approve", {}, person)).body).toMatchObject({
			applied: true,
		});
		expect(await p.status(one)).toBe("suppressed");
		// Merged into the suppressed issue, another's exceptions would be dropped too.
		const merge = await p.call(
			"POST",
			`/v0/error_tracking/issues/${one}/merge`,
			{ ids: [three] },
			agent,
		);
		expect(merge.status, JSON.stringify(merge.body)).toBe(202);
		expect(await p.status(three)).toBe("active");
		// Merged into an active one, at once.
		expect(
			(await p.call("POST", `/v0/error_tracking/issues/${three}/merge`, { ids: [two] }, agent))
				.body,
		).toEqual({ success: true });
	});

	it("turns the threshold off only once a person approves; its numbers and severity at once", async () => {
		const p = setup();
		const agent = await p.token(true);
		const person = await p.token(false);
		const threshold = async () => (await p.call("GET", "/v0/error_tracking/threshold_config")).body;
		expect((await threshold()).enabled).toBe(true);
		const tuned = await p.call(
			"PATCH",
			"/v0/error_tracking/threshold_config",
			{ occurrences: 500, window_minutes: 60 },
			agent,
		);
		expect(tuned.status, JSON.stringify(tuned.body)).toBe(200);
		const asked = await p.call(
			"PATCH",
			"/v0/error_tracking/threshold_config",
			{ enabled: false },
			agent,
		);
		expect(asked.status, JSON.stringify(asked.body)).toBe(202);
		expect(asked.body).toMatchObject({
			request: {
				operation: "updateThresholdConfig",
				item_key: "the error threshold, turned off",
			},
			refused: { code: "agent_threshold_off" },
		});
		expect(await threshold()).toMatchObject({ enabled: true, occurrences: 500 });
		expect((await p.call("POST", "/v0/approvals/1/approve", {}, person)).body).toMatchObject({
			applied: true,
		});
		expect((await threshold()).enabled).toBe(false);
		// Off already, said again, and back on: at once.
		for (const enabled of [false, true]) {
			expect(
				(await p.call("PATCH", "/v0/error_tracking/threshold_config", { enabled }, agent)).status,
			).toBe(200);
		}
		// Spike detection's numbers and an issue's severity are triage.
		expect(
			(
				await p.call(
					"PATCH",
					"/v0/error_tracking/spike_detection_config",
					{ multiplier: 50 },
					agent,
				)
			).status,
		).toBe(200);
		const id = await p.link("a");
		const severity = await p.call(
			"PATCH",
			`/v0/error_tracking/issues/${id}`,
			{ severity: "low" },
			agent,
		);
		expect(severity.status, JSON.stringify(severity.body)).toBe(200);
	});

	it("is made at once by a person with full access", async () => {
		const p = setup();
		const person = await p.token(false);
		const id = await p.link("a");
		expect(
			(await p.call("POST", "/v0/error_tracking/suppression_rules", { filters: TYPES }, person))
				.status,
		).toBe(201);
		expect(
			(await p.call("PATCH", `/v0/error_tracking/issues/${id}`, { status: "suppressed" }, person))
				.status,
		).toBe(200);
	});
});
