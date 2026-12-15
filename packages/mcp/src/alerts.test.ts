/**
 * An alert an agent sets up itself, over MCP, on the `agent` template (API.md
 * §5.29, §9): `create_alert` saves its question as an insight, makes the
 * alert at once, and asks a person to approve where it sends; approved, the
 * destination is made as the person, and the alert's next firing reaches it.
 * Turning it off and deleting it are the agent's to do at once.
 */

import { execFileSync } from "node:child_process";
import { type ApiOptions, handleApi } from "@plovent/api";
import { activeAlertDestinations } from "../../destinations/src/index.ts";
import { afterAll, describe, expect, it, vi } from "vitest";
import { alertsProject } from "../../api/src/alerts.fixture.ts";
import { nodeSql } from "../../destinations/src/sql.fixture.ts";
import { LOCAL_CATALOG } from "../../query/src/index.ts";
import { type Made, madeEngine } from "../../query/src/made.fixture.ts";
import { handleMcp, MODERN } from "./index.ts";

type Json = Record<string, unknown>;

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

const PAGE = "https://auth.example/approve";
const DISCORD = "https://discord.com/api/webhooks/123/secret-token";

const signups = (day: string, n: number): Made[] =>
	Array.from({ length: n }, (_, i) => ({
		person: `p${i}`,
		event: "signed_up",
		at: `${day} 10:00:00`,
	}));

/** A project with alerts, destinations and approvals, and an MCP endpoint over its API. */
function setup() {
	const { engine, done } = madeEngine([...signups("2026-10-01", 3), ...signups("2026-10-02", 4)]);
	cleanups.push(done);
	const flags = { listed: async () => [] as unknown[] };
	const p = alertsProject(nodeSql(), {
		at: "2026-10-02T12:00:00Z",
		engine,
		build: { catalog: LOCAL_CATALOG, dialect: "duckdb" },
		destinations: { sql: nodeSql() },
		approvalPage: (id, project) => `${PAGE}?request=${id}&project=${project}`,
		// The internal destinations a firing reaches: those made for the alert, on.
		targets: async (event) =>
			activeAlertDestinations(await flags.listed(), String(event.properties.alert_id)),
	});
	flags.listed = () => p.flags.listHogFunctions();
	const api = async (request: Request, caller?: unknown, via?: unknown) =>
		(await handleApi(request, p.env, {
			...p.options,
			...(caller ? { caller } : {}),
			...(via ? { via } : {}),
		} as ApiOptions)) ?? new Response(null, { status: 404 });
	const tool = async (token: string, name: string, args: Json) => {
		const response = await handleMcp(
			new Request("https://example.com/v0/mcp", {
				method: "POST",
				headers: {
					authorization: `Bearer ${token}`,
					"content-type": "application/json",
					accept: "application/json, text/event-stream",
					"mcp-protocol-version": MODERN,
					"mcp-method": "tools/call",
					"mcp-name": name,
				},
				body: JSON.stringify({
					jsonrpc: "2.0",
					id: 1,
					method: "tools/call",
					params: {
						_meta: {
							"io.modelcontextprotocol/protocolVersion": MODERN,
							"io.modelcontextprotocol/clientCapabilities": {},
						},
						name,
						arguments: args,
					},
				}),
			}),
			{ api: api as never },
		);
		return ((await response.json()) as { result: Json }).result;
	};
	return { p, tool };
}

const ALERT = {
	name: "Sign-ups dropped",
	question: { kind: "trend", series: [{ event: "signed_up" }] },
	condition: { type: "absolute_value" },
	config: { type: "TrendsAlertConfig", series_index: 0 },
	threshold: { configuration: { type: "absolute", bounds: { lower: 5 } } },
	destinations: [{ type: "discord", webhook_url: DISCORD }],
};

describe.skipIf(!hasDuckDb())("an alert an agent sets up over MCP", () => {
	it("is made at once; its destination waits for a person, then hears its firing", async () => {
		const { p, tool } = setup();
		const agent = await p.issue(["agent"]);
		const made = await tool(agent, "create_alert", ALERT);
		expect(made.isError, JSON.stringify(made)).toBe(false);
		const answer = made.structuredContent as Json;
		const alert = answer.alert as Json;
		expect(alert).toMatchObject({ name: "Sign-ups dropped", state: "Not firing" });
		expect(answer.insight).toMatchObject({ name: "Sign-ups dropped" });
		expect(answer.destinations).toEqual([
			{
				type: "discord",
				status: "waiting_for_approval",
				change_request: {
					id: 1,
					approve_url: `${PAGE}?request=1&project=test`,
					expires_at: expect.any(String),
				},
			},
		]);
		expect(answer.detail).toContain(`show your user ${PAGE}?request=1&project=test`);
		expect(await p.flags.listHogFunctions()).toEqual([]);
		// The request says which alert it is for, where it sends, and what approving it needs:
		// the webhook whole to whoever could decide it, as this caller could.
		const request = (await p.call("GET", "/v0/approvals/1")).body;
		expect(request).toMatchObject({
			scope: "Destination",
			operation: "createAlertDestination",
			item_key: `for the alert "Sign-ups dropped" (${alert.id as string})`,
			via: "mcp",
			tool: "create_alert",
			body: { type: "discord", webhook_url: DISCORD },
		});
		expect(request.needs).toEqual(
			expect.arrayContaining(["alert:write", "hog_function:write", "query:read"]),
		);

		// Not firing yet with nowhere to send: the check runs, and tells no one.
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(p.now());
		try {
			await p.object.alarm();
		} finally {
			vi.useRealTimers();
		}
		expect(await p.check(alert.id as string)).toEqual(["prepare", "evaluate", "record", "notify"]);
		const first = (await p.call("GET", `/v0/alerts/${alert.id as string}`)).body;
		expect(first).toMatchObject({ state: "Firing" });
		expect((first.checks as Json[])[0]).toMatchObject({ targets_notified: false });

		// An editor's cap holds no `hog_function:write`: refused before the request is claimed.
		const editor = await p.issue(["alert:write", "query:read", "activity_log:read"], true);
		const refused = await p.call("POST", "/v0/approvals/1/approve", {}, editor);
		expect(refused.status).toBe(403);
		expect(refused.body).toMatchObject({ extra: { scope: "hog_function:write" } });
		expect((await p.call("GET", "/v0/approvals/1")).body.status).toBe("pending");
		// What the page's token carries for an admin: what deciding needs, and what the call needs again.
		const admin = await p.issue(
			["alert:write", "hog_function:write", "query:read", "activity_log:read"],
			true,
		);
		const approved = await p.call("POST", "/v0/approvals/1/approve", {}, admin);
		expect(approved.status, JSON.stringify(approved.body)).toBe(200);
		const destinations = await p.flags.listHogFunctions();
		expect(destinations.length).toBeGreaterThan(0);

		// Its next firing reaches the destination.
		p.later(24 * 60 * 60_000);
		await p.check(alert.id as string);
		const read = (await p.call("GET", `/v0/alerts/${alert.id as string}`)).body;
		const latest = (read.checks as Json[])[0] as Json;
		expect(latest).toMatchObject({ targets_notified: true });
		expect(latest.deliveries).toEqual([
			expect.objectContaining({
				template: "discord",
				target_id: expect.toBeOneOf(destinations.map((fn) => (fn as { id: string }).id)),
			}),
		]);
		expect(JSON.stringify(latest.deliveries)).not.toContain("secret-token");
	});

	it("is the agent's to turn off and delete at once; full access makes its destinations directly", async () => {
		const { p, tool } = setup();
		const agent = await p.issue(["agent"]);
		const { destinations: _none, ...quiet } = ALERT;
		const own = await tool(agent, "create_alert", quiet);
		const ownId = ((own.structuredContent as Json).alert as Json).id as string;
		const off = await tool(agent, "update_alert", { id: ownId, enabled: false });
		expect(off.isError, JSON.stringify(off)).toBe(false);
		expect(off.structuredContent).toMatchObject({ enabled: false });
		const deleted = await tool(agent, "delete_alert", { id: ownId });
		expect(deleted).toMatchObject({ isError: false, structuredContent: { deleted: true } });
		expect((await p.call("GET", `/v0/alerts/${ownId}`)).status).toBe(404);

		const person = await p.issue(
			["alert:write", "insight:write", "hog_function:write", "query:read"],
			true,
		);
		const made = await tool(person, "create_alert", ALERT);
		const answer = made.structuredContent as Json;
		expect(answer.destinations).toEqual([
			{ type: "discord", status: "made", hog_function_ids: expect.any(Array) },
		]);
		const id = (answer.alert as Json).id as string;
		// A person's alert: the agent's turning it off waits for a person (§5.45).
		const asked = await tool(agent, "update_alert", { id, enabled: false });
		expect(asked.structuredContent).toMatchObject({
			refused: { code: "agent_not_yours" },
			change_request: { id: 1, status: "pending" },
		});
		expect((await p.call("GET", `/v0/alerts/${id}`)).body.enabled).toBe(true);
		const gone = await tool(person, "delete_alert", { id });
		expect(gone).toMatchObject({ isError: false, structuredContent: { deleted: true } });
		// Its destinations went with it.
		expect(activeAlertDestinations(await p.flags.listHogFunctions(), id)).toEqual([]);
	});

	it("refuses an alert that says nothing to watch, before asking anything", async () => {
		const { p, tool } = setup();
		const agent = await p.issue(["agent"]);
		const { question: _question, ...rest } = ALERT;
		const refused = await tool(agent, "create_alert", rest);
		expect(refused.isError).toBe(true);
		expect(JSON.stringify(refused.content)).toContain("`insight`");
	});
});

const LIVE = {
	name: "Checkouts surged",
	live: {
		event: "checkout",
		filters: { properties: [{ key: "plan", value: "pro", operator: "exact", type: "event" }] },
		condition: { kind: "count", window_minutes: 5, above: 2 },
	},
	destinations: [{ type: "discord", webhook_url: DISCORD }],
};

describe.skipIf(!hasDuckDb())("a live alert an agent sets up over MCP (API.md §5.29)", () => {
	it("is made live at once, its destination waiting for a person, and read a minute at a time", async () => {
		const { p, tool } = setup();
		const agent = await p.issue(["agent"]);
		const made = await tool(agent, "create_live_alert", LIVE);
		expect(made.isError, JSON.stringify(made)).toBe(false);
		const answer = made.structuredContent as Json;
		const alert = answer.alert as Json;
		expect(alert).toMatchObject({
			name: "Checkouts surged",
			calculation_interval: "live",
			state: "Not firing",
			provisional: true,
			live: { event: "checkout", condition: { kind: "count", above: 2, of: "events" } },
		});
		expect(answer.destinations).toEqual([
			expect.objectContaining({ type: "discord", status: "waiting_for_approval" }),
		]);
		expect(answer.detail).toMatch(
			/^The live alert is made, and counts its event as each is stored\./,
		);
		const id = alert.id as string;
		const at = p.now() + 1_000;
		await p.library.observeLive(
			[
				{
					alert_id: id,
					events: ["a", "b", "c"].map((uuid) => ({ uuid, at, visitor: null, value: null })),
					more: 0,
				},
			],
			at,
		);
		p.later(2_000);
		const status = await tool(agent, "live_alert_status", { id });
		expect(status.isError, JSON.stringify(status)).toBe(false);
		const reading = status.structuredContent as Json;
		expect(reading).toMatchObject({
			alert_id: id,
			state: "Firing",
			threshold: 2,
			last_value: 3,
			drift: { checked_through: null, hours: [] },
			provisional: true,
		});
		// Its last hour, the newest minute last, holding what was counted.
		const minutes = reading.minutes as Json[];
		expect(minutes).toHaveLength(60);
		expect(minutes.at(-1)).toMatchObject({ count: 3 });
		expect(reading.notices).toEqual([
			expect.objectContaining({ kind: "firing", status: "waiting" }),
		]);
	});

	it("holds a limited credential's live alerts to agent_writes.live_alerts", async () => {
		const { p, tool } = setup();
		expect(
			(await p.call("PATCH", "/v0/project/settings", { agent_writes: { live_alerts: 1 } })).status,
		).toBe(200);
		const agent = await p.issue(["agent"]);
		const { destinations: _none, ...quiet } = LIVE;
		expect((await tool(agent, "create_live_alert", quiet)).isError).toBe(false);
		const refused = await tool(agent, "create_live_alert", quiet);
		expect(refused.isError).toBe(true);
		expect(JSON.stringify(refused)).toContain("agent_live_alerts");
	});

	it("reads only a live alert: an id it lacks is refused before asking", async () => {
		const { p, tool } = setup();
		const agent = await p.issue(["agent"]);
		const refused = await tool(agent, "live_alert_status", {});
		expect(refused.isError).toBe(true);
	});
});
