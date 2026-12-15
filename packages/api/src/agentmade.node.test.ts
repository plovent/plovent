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
		person: () => p.issue([...WRITES, "sql:read"], true),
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

	/** Tokens that read requests: the agent that asks, a reader who decides nothing, and a person. */
	const readers = async (p: ReturnType<typeof project>) => ({
		agent: await p.issue([...WRITES, "activity_log:read"]),
		reader: await p.issue(["activity_log:read"]),
		person: await p.issue([...WRITES, "sql:read", "activity_log:read"], true),
	});
	/** Every read of a request by a token, as text; and the request as the store keeps it. */
	const reads = (p: ReturnType<typeof project>) => ({
		shown: async (id: unknown, token: string) => {
			const answers = [];
			for (const path of ["/v0/approvals", `/v0/approvals/${id}`]) {
				const got = await p.call("GET", path, undefined, token);
				expect(got.status, JSON.stringify(got.body)).toBe(200);
				answers.push(JSON.stringify(got.body));
			}
			return answers.join("\n");
		},
		kept: async (id: unknown) =>
			JSON.stringify(await p.flags.requests({ op: "get", id: Number(id), now: p.now() })),
	});

	it("shows a password asked of a link, and the one made, to no one who reads the request but whoever could decide it", async () => {
		const p = project();
		const { agent, reader, person } = await readers(p);
		const { shown, kept } = reads(p);
		// A person's insight, its link asking for a password.
		const { id } = await p.insight();
		const path = `/v0/insights/${id}/sharing`;
		const on = await p.call("PATCH", path, { enabled: true, password_required: true });
		expect(on.status, JSON.stringify(on.body)).toBe(200);
		// The agent names the password: its answer, and anyone's read, say only that it did.
		const named = { raw_password: "hunter2-hunter2", note: "for the board" };
		const asked = await p.call("POST", `${path}/passwords`, named, agent);
		expect(asked.status, JSON.stringify(asked.body)).toBe(202);
		const request = asked.body.request as Json;
		expect(request.body).toEqual({ raw_password: { secret: true }, note: "for the board" });
		for (const token of [agent, reader]) {
			expect(await shown(request.id, token)).not.toContain("hunter2");
		}
		// What is shown is no call: sent as one, it is refused.
		expect((await p.call("POST", `${path}/passwords`, request.body, person)).status).toBe(400);
		// Whoever could decide it reads the call whole while it waits; the store keeps it, to make it.
		const waiting = await p.call("GET", `/v0/approvals/${request.id}`, undefined, person);
		expect(waiting.body.body).toEqual(named);
		expect(await kept(request.id)).toContain("hunter2");
		// Approved, the password is the approver's answer, this once; the request shows and keeps none.
		const approved = await p.call("POST", `/v0/approvals/${request.id}/approve`, {}, person);
		expect(approved.status, JSON.stringify(approved.body)).toBe(200);
		expect(approved.body.answer).toMatchObject({ password: "hunter2-hunter2" });
		expect(approved.body.request).toMatchObject({
			status: "applied",
			body: { raw_password: { secret: true }, note: "for the board" },
			result: { status: 201, body: { password: { secret: true }, note: "for the board" } },
		});
		expect(JSON.stringify(approved.body.request)).not.toContain("hunter2");
		for (const token of [agent, reader, person]) {
			expect(await shown(request.id, token)).not.toContain("hunter2");
		}
		expect(await kept(request.id)).not.toContain("hunter2");
		// One the route makes is the same: answered to whoever approved, read by no one after.
		const made = await p.call("POST", `${path}/passwords`, { note: "made" }, agent);
		expect(made.status, JSON.stringify(made.body)).toBe(202);
		const second = (made.body.request as Json).id;
		const answered = await p.call("POST", `/v0/approvals/${second}/approve`, {}, person);
		expect(answered.status, JSON.stringify(answered.body)).toBe(200);
		const password = (answered.body.answer as Json).password as string;
		expect(password.length).toBeGreaterThanOrEqual(8);
		expect((answered.body.request as Json).result).toMatchObject({
			body: { password: { secret: true }, note: "made" },
		});
		for (const token of [agent, reader, person]) {
			expect(await shown(second, token)).not.toContain(password);
		}
		expect(await kept(second)).not.toContain(password);
		// Denied, a request keeps the password it named no more than one made does.
		const again = await p.call(
			"POST",
			`${path}/passwords`,
			{ raw_password: "correct-horse" },
			agent,
		);
		const third = (again.body.request as Json).id;
		expect(await kept(third)).toContain("correct-horse");
		const denied = await p.call("POST", `/v0/approvals/${third}/deny`, {}, person);
		expect(denied.status, JSON.stringify(denied.body)).toBe(200);
		expect(await kept(third)).not.toContain("correct-horse");
		expect(await shown(third, person)).not.toContain("correct-horse");
	});

	it("shows a link a request made as the record keeps one, by its token's last characters: the link is read from the share", async () => {
		const p = project();
		const { agent, reader, person } = await readers(p);
		const { shown, kept } = reads(p);
		// The agent's own insight: its link is a person's to turn on.
		const { id } = await p.insight(agent);
		const path = `/v0/insights/${id}/sharing`;
		const asked = await p.call("PATCH", path, { enabled: true }, agent);
		expect(asked.status, JSON.stringify(asked.body)).toBe(202);
		const request = (asked.body.request as Json).id;
		const approved = await p.call("POST", `/v0/approvals/${request}/approve`, {}, person);
		expect(approved.status, JSON.stringify(approved.body)).toBe(200);
		// The approver is answered the link, as the route answers anyone who turns one on.
		const { access_token: token, url } = approved.body.answer as {
			access_token: string;
			url: string;
		};
		expect(token.length).toBeGreaterThan(20);
		expect(url).toContain(token);
		// The request shows that there is one, and which: never the token, nor the URL that carries it.
		const link = {
			enabled: true,
			access_token: { secret: true },
			access_token_suffix: token.slice(-6),
			url: { secret: true },
		};
		expect(approved.body.request).toMatchObject({ status: "applied", result: { body: link } });
		for (const reading of [agent, reader, person]) {
			const text = await shown(request, reading);
			expect(text).not.toContain(token);
			expect(text).toContain(`"access_token_suffix":"${token.slice(-6)}"`);
		}
		expect(await kept(request)).not.toContain(token);
		// As the record of the change keeps it.
		const entries = (await p.call("GET", `/v0/activity?scope=Insight&item_id=${id}&limit=5`)).body
			.entries as Json[];
		const entry = await p.call("GET", `/v0/activity/${entries[0]?.id}`, undefined, reader);
		expect(entry.body.after).toMatchObject({ access_token_suffix: token.slice(-6) });
		// The agent reads the link where a link is read: the share itself, with what that needs.
		const read = await p.call("GET", path, undefined, agent);
		expect(read.body).toMatchObject({ enabled: true, access_token: token, url });
		expect((await p.call("GET", path, undefined, reader)).status).toBe(403);
		// A person's link rotated at an agent's asking is shown and kept the same.
		const theirs = await p.insight();
		const other = `/v0/insights/${theirs.id}/sharing`;
		expect((await p.call("PATCH", other, { enabled: true })).status).toBe(200);
		const rotating = await p.call("POST", `${other}/refresh`, undefined, agent);
		expect(rotating.status, JSON.stringify(rotating.body)).toBe(202);
		const second = (rotating.body.request as Json).id;
		const rotated = await p.call("POST", `/v0/approvals/${second}/approve`, {}, person);
		expect(rotated.status, JSON.stringify(rotated.body)).toBe(200);
		const fresh = (rotated.body.answer as Json).access_token as string;
		expect((rotated.body.request as Json).result).toMatchObject({
			body: { access_token: { secret: true }, access_token_suffix: fresh.slice(-6) },
		});
		for (const reading of [agent, reader, person]) {
			expect(await shown(second, reading)).not.toContain(fresh);
		}
		expect(await kept(second)).not.toContain(fresh);
	});

	it("shows and keeps a dashboard's link and its password as an insight's", async () => {
		const p = project();
		const scopes = [...BOARD_WRITES, "activity_log:read"];
		const agent = await p.issue(scopes);
		const person = await p.issue(scopes, true);
		const reader = await p.issue(["activity_log:read"]);
		const { shown, kept } = reads(p);
		// The agent's own dashboard: its link is a person's to turn on.
		const own = `/v0/dashboards/${await p.dashboard(agent)}/sharing`;
		const asked = await p.call("PATCH", own, { enabled: true }, agent);
		expect(asked.status, JSON.stringify(asked.body)).toBe(202);
		const approved = await p.call("POST", "/v0/approvals/1/approve", {}, person);
		expect(approved.status, JSON.stringify(approved.body)).toBe(200);
		const token = (approved.body.answer as Json).access_token as string;
		expect((approved.body.request as Json).result).toMatchObject({
			body: {
				access_token: { secret: true },
				access_token_suffix: token.slice(-6),
				url: { secret: true },
			},
		});
		// A person's dashboard: a password the agent names for its link.
		const theirs = `/v0/dashboards/${await p.dashboard()}/sharing`;
		const on = await p.call("PATCH", theirs, { enabled: true, password_required: true });
		expect(on.status, JSON.stringify(on.body)).toBe(200);
		const named = await p.call(
			"POST",
			`${theirs}/passwords`,
			{ raw_password: "hunter2-hunter2" },
			agent,
		);
		expect(named.status, JSON.stringify(named.body)).toBe(202);
		expect((named.body.request as Json).body).toEqual({ raw_password: { secret: true } });
		const made = await p.call("POST", "/v0/approvals/2/approve", {}, person);
		expect(made.status, JSON.stringify(made.body)).toBe(200);
		expect(made.body.answer).toMatchObject({ password: "hunter2-hunter2" });
		expect((made.body.request as Json).result).toMatchObject({
			body: { password: { secret: true } },
		});
		for (const id of [1, 2]) {
			for (const reading of [agent, reader, person]) {
				const text = await shown(id, reading);
				expect(text).not.toContain(token);
				expect(text).not.toContain("hunter2");
			}
		}
		expect(await kept(1)).not.toContain(token);
		expect(await kept(2)).not.toContain("hunter2");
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
		expect(settings).toMatchObject({ alerts_per_day: 10, real_time_alerts: 2, live_alerts: 5 });
		const told = (await p.call("GET", "/v0", undefined, agent)).body as {
			writes: { alerts: Json };
		};
		expect(told.writes.alerts).toEqual({ per_day: 10, real_time: 2, live: 5 });
	});
});
