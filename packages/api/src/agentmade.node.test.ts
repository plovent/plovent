/**
 * Insights and alerts a limited credential writes (API.md §5.45): those
 * limited credentials made are theirs to change, turn off and delete at
 * once; a change to one a person made is asked of a person as a change
 * request, and made as them once they approve it, so that an agent fooled
 * by planted text cannot quietly silence a person's alerts. An insight's
 * share link a limited credential would open is a person's to approve
 * (§5.47), its own insight's too. Full access writes as before.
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
