/**
 * Insights, dashboards and alerts a limited credential writes (API.md
 * §5.45): those limited credentials made are theirs to change, turn off and
 * delete at once; a change to one a person made is asked of a person as a
 * change request, and made as them once they approve it, so that an agent
 * fooled by planted text cannot quietly silence a person's alerts. An
 * insight's or a dashboard's share link a limited credential would open is a
 * person's to approve (§5.47), its own's too. One it cannot see is 404, as
 * the write would answer, never a request that says it is there. Full
 * access writes as before.
 */

import { describe, expect, it } from "vitest";
import { nodeSql } from "../../destinations/src/sql.fixture.ts";
import { alertsProject, type Json } from "./alerts.fixture.ts";

const QUESTION: Json = { kind: "trend", series: [{ event: "$pageview" }], interval: "total" };

const ALERT = (insight: number): Json => ({
	insight,
	condition: { type: "absolute_value" },
	config: { type: "TrendsAlertConfig", series_index: 0 },
	threshold: { configuration: { type: "absolute", bounds: { upper: 100 } } },
	name: "Pageviews spiked",
});

const WRITES = ["insight:write", "alert:write", "query:read"];

function project() {
	const p = alertsProject(nodeSql(), {
		approvalPage: (id, project) => `https://auth.example/approve?request=${id}&project=${project}`,
	});
	return {
		...p,
		agent: () => p.issue(WRITES),
		person: () => p.issue([...WRITES, "metrics:read", "sql:read"], true),
		insight: async (token?: string) => {
			const made = await p.call(
				"POST",
				"/v0/insights",
				{ name: "Pageviews", question: QUESTION },
				...(token ? [token] : []),
			);
			expect(made.status, JSON.stringify(made.body)).toBe(201);
			return made.body as Json & { id: number };
		},
		dashboard: async (token?: string, name = "Weekly") => {
			const made = await p.call("POST", "/v0/dashboards", { name }, ...(token ? [token] : []));
			expect(made.status, JSON.stringify(made.body)).toBe(201);
			return made.body.id as number;
		},
		alert: async (insight: number, token?: string) => {
			const made = await p.call("POST", "/v0/alerts", ALERT(insight), ...(token ? [token] : []));
			expect(made.status, JSON.stringify(made.body)).toBe(201);
			return made.body.id as string;
		},
	};
}

describe("an insight a limited credential changes (§5.45)", () => {
	it("is changed and deleted at once where limited credentials made it", async () => {
		const p = project();
		const agent = await p.agent();
		const { id } = await p.insight(agent);
		const renamed = await p.call("PATCH", `/v0/insights/${id}`, { name: "Signups" }, agent);
		expect(renamed.status, JSON.stringify(renamed.body)).toBe(200);
		expect(renamed.body.name).toBe("Signups");
		// Another agent's is as much theirs: what decides is who made it, a limited credential or a person.
		const other = await p.agent();
		const gone = await p.call("PATCH", `/v0/insights/${id}`, { deleted: true }, other);
		expect(gone.status, JSON.stringify(gone.body)).toBe(200);
	});

	it("waits for a person where a person made it, and is changed as them once approved", async () => {
		const p = project();
		const { id } = await p.insight();
		const agent = await p.agent();
		const asked = await p.call("PATCH", `/v0/insights/${id}`, { name: "Signups" }, agent);
		expect(asked.status, JSON.stringify(asked.body)).toBe(202);
		expect(asked.body).toMatchObject({
			approval_required: true,
			request: {
				scope: "Insight",
				item_id: String(id),
				item_key: "Pageviews",
				operation: "updateInsight",
				approve_url: "https://auth.example/approve?request=1&project=test",
			},
			refused: { code: "agent_not_yours" },
		});
		expect((await p.call("GET", `/v0/insights/${id}`)).body.name).toBe("Pageviews");
		const deleting = await p.call("PATCH", `/v0/insights/${id}`, { deleted: true }, agent);
		expect(deleting.status).toBe(202);
		const approved = await p.call("POST", "/v0/approvals/1/approve", {}, await p.person());
		expect(approved.status, JSON.stringify(approved.body)).toBe(200);
		expect((await p.call("GET", `/v0/insights/${id}`)).body.name).toBe("Signups");
	});

	it("is a person's to change at once with full access, whoever made it", async () => {
		const p = project();
		const { id } = await p.insight(await p.agent());
		const changed = await p.call("PATCH", `/v0/insights/${id}`, { name: "Mine" }, await p.person());
		expect(changed.status, JSON.stringify(changed.body)).toBe(200);
	});
});

describe("an alert a limited credential changes (§5.45)", () => {
	it("is turned off and deleted at once where limited credentials made it", async () => {
		const p = project();
		const agent = await p.agent();
		const { id: insight } = await p.insight();
		// An alert on a person's insight is the agent's: making one changes nothing of theirs.
		const id = await p.alert(insight, agent);
		const off = await p.call("PATCH", `/v0/alerts/${id}`, { enabled: false }, agent);
		expect(off.status, JSON.stringify(off.body)).toBe(200);
		expect((await p.call("DELETE", `/v0/alerts/${id}`, undefined, agent)).status).toBe(204);
	});

	it("waits for a person to turn off or delete one a person made", async () => {
		const p = project();
		const { id: insight } = await p.insight();
		const id = await p.alert(insight);
		const agent = await p.agent();
		const off = await p.call("PATCH", `/v0/alerts/${id}`, { enabled: false }, agent);
		expect(off.status, JSON.stringify(off.body)).toBe(202);
		expect(off.body).toMatchObject({
			request: {
				scope: "Alert",
				item_id: id,
				item_key: "Pageviews spiked",
				operation: "updateAlert",
			},
			refused: { code: "agent_not_yours" },
		});
		const deleting = await p.call("DELETE", `/v0/alerts/${id}`, undefined, agent);
		expect(deleting.status, JSON.stringify(deleting.body)).toBe(202);
		expect(deleting.body).toMatchObject({ request: { id: 2, operation: "deleteAlert" } });
		expect((await p.call("GET", `/v0/alerts/${id}`)).body.enabled).toBe(true);
		// An agent never approves its own.
		expect((await p.call("POST", "/v0/approvals/1/approve", {}, agent)).status).toBe(403);
		const person = await p.person();
		const approved = await p.call("POST", "/v0/approvals/1/approve", {}, person);
		expect(approved.status, JSON.stringify(approved.body)).toBe(200);
		expect((await p.call("GET", `/v0/alerts/${id}`)).body.enabled).toBe(false);
		const deleted = await p.call("POST", "/v0/approvals/2/approve", {}, person);
		expect(deleted.status, JSON.stringify(deleted.body)).toBe(200);
		expect((await p.call("GET", `/v0/alerts/${id}`)).status).toBe(404);
	});
});

describe("an insight's share link a limited credential opens (§5.47)", () => {
	it("waits for a person, its own insight's too; turning it off is at once", async () => {
		const p = project();
		const agent = await p.agent();
		const { id } = await p.insight(agent);
		const path = `/v0/insights/${id}/sharing`;
		const asked = await p.call("PATCH", path, { enabled: true }, agent);
		expect(asked.status, JSON.stringify(asked.body)).toBe(202);
		expect(asked.body).toMatchObject({
			request: { scope: "Insight", operation: "updateInsightSharing" },
			refused: { code: "agent_share_review" },
		});
		expect((await p.call("GET", path)).body.enabled).toBe(false);
		const approved = await p.call("POST", "/v0/approvals/1/approve", {}, await p.person());
		expect(approved.status, JSON.stringify(approved.body)).toBe(200);
		expect((await p.call("GET", path)).body.enabled).toBe(true);
		const off = await p.call("PATCH", path, { enabled: false }, agent);
		expect(off.status, JSON.stringify(off.body)).toBe(200);
	});

	it("waits for a person to change a person's insight's link at all", async () => {
		const p = project();
		const { id } = await p.insight();
		const off = await p.call(
			"PATCH",
			`/v0/insights/${id}/sharing`,
			{ enabled: false },
			await p.agent(),
		);
		expect(off.status, JSON.stringify(off.body)).toBe(202);
		expect(off.body).toMatchObject({ refused: { code: "agent_not_yours" } });
	});
});

const BOARD_WRITES = ["dashboard:write", "insight:write", "query:read"];

describe("a dashboard a limited credential changes (§5.45)", () => {
	it("is changed, its tiles too, at once where limited credentials made it", async () => {
		const p = project();
		const agent = await p.issue(BOARD_WRITES);
		const id = await p.dashboard(agent);
		const renamed = await p.call("PATCH", `/v0/dashboards/${id}`, { name: "Mine" }, agent);
		expect(renamed.status, JSON.stringify(renamed.body)).toBe(200);
		const tile = await p.call(
			"POST",
			`/v0/dashboards/${id}/create_text_tile`,
			{ body: "notes" },
			agent,
		);
		expect(tile.status, JSON.stringify(tile.body)).toBe(201);
	});

	it("waits for a person where a person made it, its tiles and its deletion too, and is changed as them once approved", async () => {
		const p = project();
		const id = await p.dashboard();
		const agent = await p.issue(BOARD_WRITES);
		const asked = await p.call("PATCH", `/v0/dashboards/${id}`, { name: "Renamed" }, agent);
		expect(asked.status, JSON.stringify(asked.body)).toBe(202);
		expect(asked.body).toMatchObject({
			approval_required: true,
			request: {
				scope: "Dashboard",
				item_id: String(id),
				item_key: "Weekly",
				operation: "updateDashboard",
				needs: ["dashboard:write"],
			},
			refused: { code: "agent_not_yours" },
		});
		const tile = await p.call(
			"POST",
			`/v0/dashboards/${id}/create_text_tile`,
			{ body: "planted" },
			agent,
		);
		expect(tile.status, JSON.stringify(tile.body)).toBe(202);
		const gone = await p.call("PATCH", `/v0/dashboards/${id}`, { deleted: true }, agent);
		expect(gone.status, JSON.stringify(gone.body)).toBe(202);
		const board = (await p.call("GET", `/v0/dashboards/${id}`)).body;
		expect(board).toMatchObject({ name: "Weekly", tiles: [] });
		// An agent never approves its own, nor another's.
		const own = await p.call("POST", "/v0/approvals/1/approve", {}, agent);
		expect(own.status).toBe(403);
		expect(own.body).toMatchObject({ code: "agent_cannot_approve" });
		const person = await p.issue(["dashboard:write"], true);
		const approved = await p.call("POST", "/v0/approvals/1/approve", {}, person);
		expect(approved.status, JSON.stringify(approved.body)).toBe(200);
		expect((await p.call("GET", `/v0/dashboards/${id}`)).body.name).toBe("Renamed");
	});

	it("waits for a person where a tile moves onto a person's dashboard", async () => {
		const p = project();
		const agent = await p.issue(BOARD_WRITES);
		const mine = await p.dashboard(agent, "Mine");
		const theirs = await p.dashboard();
		await p.call("POST", `/v0/dashboards/${mine}/create_text_tile`, { body: "notes" }, agent);
		const tileId = ((await p.call("GET", `/v0/dashboards/${mine}`)).body.tiles as Json[])[0]
			?.id as number;
		const moved = await p.call(
			"POST",
			`/v0/dashboards/${mine}/move_tile`,
			{ to_dashboard: theirs, tile: { id: tileId } },
			agent,
		);
		expect(moved.status, JSON.stringify(moved.body)).toBe(202);
		expect(moved.body).toMatchObject({ refused: { code: "agent_not_yours" } });
	});

	it("is 404 where there is none, or it is deleted: never a change request", async () => {
		const p = project();
		const agent = await p.issue(BOARD_WRITES);
		const missing = await p.call("PATCH", "/v0/dashboards/999", { name: "x" }, agent);
		expect(missing.status, JSON.stringify(missing.body)).toBe(404);
		const id = await p.dashboard();
		await p.call("PATCH", `/v0/dashboards/${id}`, { deleted: true });
		for (const [method, path, body] of [
			["PATCH", `/v0/dashboards/${id}`, { name: "x" }],
			["POST", `/v0/dashboards/${id}/create_text_tile`, { body: "x" }],
			["PATCH", `/v0/dashboards/${id}/sharing`, { enabled: true }],
		] as const) {
			const answered = await p.call(method, path, body, agent);
			expect(answered.status, `${method} ${path}: ${JSON.stringify(answered.body)}`).toBe(404);
		}
		expect((await p.call("GET", "/v0/approvals")).body.requests).toEqual([]);
	});
});

describe("a dashboard's share link a limited credential opens (§5.47)", () => {
	it("waits for a person, its own dashboard's too; turning it off is at once", async () => {
		const p = project();
		const agent = await p.issue(BOARD_WRITES);
		const id = await p.dashboard(agent);
		const path = `/v0/dashboards/${id}/sharing`;
		const asked = await p.call("PATCH", path, { enabled: true }, agent);
		expect(asked.status, JSON.stringify(asked.body)).toBe(202);
		expect(asked.body).toMatchObject({
			request: { scope: "Dashboard", operation: "updateDashboardSharing" },
			refused: { code: "agent_share_review" },
		});
		expect((await p.call("GET", path)).body.enabled).toBe(false);
		const person = await p.issue(["dashboard:write", "query:read"], true);
		const approved = await p.call("POST", "/v0/approvals/1/approve", {}, person);
		expect(approved.status, JSON.stringify(approved.body)).toBe(200);
		expect((await p.call("GET", path)).body.enabled).toBe(true);
		const off = await p.call("PATCH", path, { enabled: false }, agent);
		expect(off.status, JSON.stringify(off.body)).toBe(200);
		// Its password taken off opens it as much.
		const opened = await p.call("PATCH", path, { password_required: false }, agent);
		expect(opened.status, JSON.stringify(opened.body)).toBe(202);
	});

	it("waits for a person to change a person's dashboard's link at all, its passwords too", async () => {
		const p = project();
		const id = await p.dashboard();
		const agent = await p.issue(BOARD_WRITES);
		const off = await p.call("PATCH", `/v0/dashboards/${id}/sharing`, { enabled: false }, agent);
		expect(off.status, JSON.stringify(off.body)).toBe(202);
		expect(off.body).toMatchObject({ refused: { code: "agent_not_yours" } });
		const rotated = await p.call("POST", `/v0/dashboards/${id}/sharing/refresh`, {}, agent);
		expect(rotated.status, JSON.stringify(rotated.body)).toBe(202);
		const password = await p.call(
			"POST",
			`/v0/dashboards/${id}/sharing/passwords`,
			{ raw_password: "a-long-password" },
			agent,
		);
		expect(password.status, JSON.stringify(password.body)).toBe(202);
	});

	it("refuses one whose questions the credential may not ask, 403, never asking a person to publish them", async () => {
		const p = project();
		const { id: insight } = await p.insight();
		// The agent's own dashboard, holding a person's insight whose question it may not ask.
		const agent = await p.issue(["dashboard:write", "insight:read"]);
		const id = await p.dashboard(agent);
		const placed = await p.call("POST", `/v0/dashboards/${id}/create_insight_tile`, { insight });
		expect(placed.status, JSON.stringify(placed.body)).toBe(201);
		const asked = await p.call("PATCH", `/v0/dashboards/${id}/sharing`, { enabled: true }, agent);
		expect(asked.status, JSON.stringify(asked.body)).toBe(403);
		expect(asked.body).toMatchObject({ code: "missing_scope", extra: { scope: "query:read" } });
		expect((await p.call("GET", "/v0/approvals")).body.requests).toEqual([]);
	});
});

describe("an insight's share link a limited credential may not see (§5.47)", () => {
	it("is 404 where the insight is not there, never a change request", async () => {
		const p = project();
		const agent = await p.agent();
		const missing = await p.call("PATCH", "/v0/insights/999/sharing", { enabled: true }, agent);
		expect(missing.status, JSON.stringify(missing.body)).toBe(404);
		expect((await p.call("GET", "/v0/approvals")).body.requests).toEqual([]);
	});
});

describe("agents' own limits on alerts (§5.29)", () => {
	const limits = (p: ReturnType<typeof project>, agent_writes: Json) =>
		p.call("PATCH", "/v0/project/settings", { agent_writes });

	it("refuses a limited credential's alert past the day's makes, 429 with when to try again: never a change request", async () => {
		const p = project();
		expect((await limits(p, { alerts_per_day: 2 })).status).toBe(200);
		const { id: insight } = await p.insight();
		const agent = await p.agent();
		await p.alert(insight, agent);
		p.later(60_000);
		await p.alert(insight, agent);
		const refused = await p.call("POST", "/v0/alerts", ALERT(insight), agent);
		expect(refused.status, JSON.stringify(refused.body)).toBe(429);
		expect(refused.body).toMatchObject({
			code: "agent_alert_creates",
			extra: { limited: true },
			blockers: [{ code: "agent_alert_creates", approvable: false }],
		});
		// Until the first of the day's is a day old.
		expect(refused.headers.get("retry-after")).toBe(String(86_400 - 60));
		expect((await p.call("GET", "/v0/approvals")).body.requests).toEqual([]);
		// A person's are theirs: never counted, never held.
		expect((await p.call("POST", "/v0/alerts", ALERT(insight))).status).toBe(201);
		p.later(86_400_000);
		expect((await p.call("POST", "/v0/alerts", ALERT(insight), agent)).status).toBe(201);
	});

	it("holds limited credentials' enabled real-time alerts to their own number, made or changed to", async () => {
		const p = project();
		expect((await limits(p, { real_time_alerts: 1 })).status).toBe(200);
		const { id: insight } = await p.insight();
		const agent = await p.agent();
		const realTime = { ...ALERT(insight), calculation_interval: "real_time" };
		const first = await p.call("POST", "/v0/alerts", realTime, agent);
		expect(first.status, JSON.stringify(first.body)).toBe(201);
		const second = await p.call("POST", "/v0/alerts", realTime, agent);
		expect(second.status, JSON.stringify(second.body)).toBe(403);
		expect(second.body).toMatchObject({
			code: "agent_real_time_alerts",
			extra: { real_time_alerts: 1, limited: true },
		});
		expect((await p.call("GET", "/v0/approvals")).body.requests).toEqual([]);
		// Less often, it is made; changed to real time, it is held again.
		const slower = await p.call(
			"POST",
			"/v0/alerts",
			{ ...realTime, calculation_interval: "every_15_minutes" },
			agent,
		);
		expect(slower.status, JSON.stringify(slower.body)).toBe(201);
		const path = `/v0/alerts/${slower.body.id as string}`;
		const sped = await p.call("PATCH", path, { calculation_interval: "real_time" }, agent);
		expect(sped.status, JSON.stringify(sped.body)).toBe(403);
		expect(sped.body).toMatchObject({ code: "agent_real_time_alerts" });
		// One of theirs turned off makes room.
		const off = await p.call(
			"PATCH",
			`/v0/alerts/${first.body.id as string}`,
			{ enabled: false },
			agent,
		);
		expect(off.status, JSON.stringify(off.body)).toBe(200);
		expect((await p.call("PATCH", path, { calculation_interval: "real_time" }, agent)).status).toBe(
			200,
		);
		// A person's real-time alerts are the project's limit's alone.
		expect((await p.call("POST", "/v0/alerts", realTime)).status).toBe(201);
	});

	it("are the project's to set, with full access, and said to the agent", async () => {
		const p = project();
		const agent = await p.agent();
		// Even one that may change the project's settings otherwise.
		const settler = await p.issue([...WRITES, "project:write"]);
		const refused = await p.call(
			"PATCH",
			"/v0/project/settings",
			{ agent_writes: { alerts_per_day: 100 } },
			settler,
		);
		expect(refused.status).toBe(403);
		expect(refused.body).toMatchObject({ code: "agent_no_limits" });
		const settings = (await p.call("GET", "/v0/project/settings")).body.agent_writes as Json;
		expect(settings).toMatchObject({ alerts_per_day: 10, real_time_alerts: 2 });
		const told = (await p.call("GET", "/v0", undefined, agent)).body as {
			writes: { alerts: Json };
		};
		expect(told.writes.alerts).toEqual({ per_day: 10, real_time: 2 });
	});
});
