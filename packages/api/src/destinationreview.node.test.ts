/**
 * Destinations a limited credential writes (API.md §5.25, §5.45): a write
 * that would make one send anew — a new one, one turned back on or brought
 * back, a change to where or what it sends — is asked of a person as a
 * change request, and made as them once they approve it; turning one off,
 * deleting it, renaming it and a mocked test are made at once; a real test
 * send is refused; full access writes as before.
 */

import { secretBox, SqlDestinations } from "@plovent/destinations";
import { MemoryFlagStore } from "@plovent/flags";
import { describe, expect, it } from "vitest";
import { nodeSql } from "../../destinations/src/sql.fixture.ts";
import { type ApiEnv, handleApi } from "./api.ts";
import { MemoryTokenStore } from "./tokens.ts";

type Json = Record<string, unknown>;

const ADMIN = "admin-secret-for-tests";
const ENV: ApiEnv = {
	ADMIN_TOKEN: ADMIN,
	PROJECT_ID: "test",
	PUBLIC_URL: "https://plovent.example",
};
const KEY = btoa(String.fromCharCode(...new Uint8Array(32).map((_, i) => i)));

async function project() {
	const flags = new MemoryFlagStore();
	const tokens = new MemoryTokenStore();
	const clock = { now: Date.parse("2026-10-21T12:00:00Z") };
	const object = new SqlDestinations(nodeSql(), () => clock.now);
	const box = await secretBox(KEY);
	const sent: string[] = [];
	const fetch = async (url: string) => {
		sent.push(url);
		return new Response("{}", { status: 200 });
	};
	const call = async (method: string, path: string, body?: unknown, token = ADMIN) => {
		const response = await handleApi(
			new Request(`https://example.com${path}`, {
				method,
				headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
				...(body === undefined ? {} : { body: JSON.stringify(body) }),
			}),
			ENV,
			{
				tokens,
				flags,
				now: () => clock.now,
				destinations: { object, box, fetch },
				approvalPage: (id, project) =>
					`https://auth.example/approve?request=${id}&project=${project}`,
			},
		);
		if (!response) throw new Error(`nothing answered ${method} ${path}`);
		const text = await response.text();
		return { status: response.status, body: (text ? JSON.parse(text) : {}) as Json };
	};
	const issue = async (scopes: string[], fullAccess = false) => {
		const made = await call("POST", "/v0/tokens", {
			label: fullAccess ? "Ada" : "an agent",
			scopes,
			...(fullAccess ? { full_access: true } : {}),
		});
		if (made.status !== 201) throw new Error(JSON.stringify(made.body));
		return made.body.token as string;
	};
	return { call, issue, flags, sent, clock, box };
}

/** A webhook to a host, as `template-webhook` makes one. */
const hook = (url: string, enabled = true) => ({
	name: "Orders hook",
	type: "destination",
	template_id: "template-webhook",
	enabled,
	inputs: { url: { value: url } },
	filters: { events: [{ id: "purchase", type: "events" }] },
});

describe("a destination a limited credential writes (§5.25)", () => {
	it("waits for a person to make it, and is made as theirs once they approve", async () => {
		const p = await project();
		const agent = await p.issue(["agent"]);
		const asked = await p.call("POST", "/v0/hog_functions", hook("https://hooks.example/a"), agent);
		expect(asked.status, JSON.stringify(asked.body)).toBe(202);
		expect(asked.body).toMatchObject({
			approval_required: true,
			request: {
				scope: "Destination",
				item_id: null,
				item_key: "Orders hook",
				operation: "createHogFunction",
				approve_url: "https://auth.example/approve?request=1&project=test",
			},
			refused: { code: "agent_destination_review" },
		});
		expect((await p.flags.listHogFunctions()).length).toBe(0);
		// An agent never approves; one without the destination's write scope cannot either.
		expect((await p.call("POST", "/v0/approvals/1/approve", {}, agent)).status).toBe(403);
		const flagsOnly = await p.issue(["feature_flag:write"], true);
		expect((await p.call("POST", "/v0/approvals/1/approve", {}, flagsOnly)).status).toBe(403);
		const person = await p.issue(["hog_function:write"], true);
		const approved = await p.call("POST", "/v0/approvals/1/approve", {}, person);
		expect(approved.status, JSON.stringify(approved.body)).toBe(200);
		const made = await p.flags.listHogFunctions();
		expect(made).toHaveLength(1);
		expect(made[0]).toMatchObject({ name: "Orders hook", enabled: true });
		expect((made[0] as unknown as { created_by: string }).created_by).not.toBe(
			((asked.body.request as Json).principal as Json).id,
		);
	});

	it("waits for a change to where or what it sends, or turning it back on; not for the rest", async () => {
		const p = await project();
		const made = await p.call("POST", "/v0/hog_functions", hook("https://hooks.example/a"));
		expect(made.status).toBe(201);
		const id = made.body.id as string;
		const path = `/v0/hog_functions/${id}`;
		const agent = await p.issue(["hog_function:write"]);
		// What sends nothing new is made at once.
		for (const body of [{ name: "Orders" }, { description: "Paid orders" }, { enabled: false }]) {
			const direct = await p.call("PATCH", path, body, agent);
			expect(direct.status, JSON.stringify(body)).toBe(200);
		}
		// What would send anew waits.
		const asks = [
			{ enabled: true },
			{ inputs: { url: { value: "https://elsewhere.example/b" } } },
			{ filters: { events: [{ id: "$pageview", type: "events" }] } },
			{ hog: "fetch('https://elsewhere.example/c', {})" },
		];
		for (const body of asks) {
			const asked = await p.call("PATCH", path, body, agent);
			expect(asked.status, JSON.stringify(body)).toBe(202);
			expect(asked.body.request).toMatchObject({
				scope: "Destination",
				item_id: id,
				operation: "updateHogFunction",
			});
		}
		const kept = (await p.flags.getHogFunction(id)) as unknown as Json;
		expect(kept).toMatchObject({ enabled: false, name: "Orders" });
		// Approved, the change is made as the person; one asked against an older version is stale.
		const person = await p.issue(["hog_function:write"], true);
		expect((await p.call("POST", "/v0/approvals/2/approve", {}, person)).status).toBe(200);
		const moved = (await p.flags.getHogFunction(id)) as unknown as { inputs: Json };
		expect(JSON.stringify(moved.inputs)).toContain("elsewhere.example/b");
		const stale = await p.call("POST", "/v0/approvals/3/approve", {}, person);
		expect(stale.status).toBe(409);
		expect(stale.body.code).toBe("request_stale");
		// Deleting one is made at once; bringing it back waits.
		expect((await p.call("PATCH", path, { deleted: true }, agent)).status).toBe(200);
		expect((await p.call("PATCH", path, { deleted: false }, agent)).status).toBe(202);
	});

	it("shows a request's call with its secret inputs only as sent, as the destination's own reads do", async () => {
		const p = await project();
		const agent = await p.issue(["agent"]);
		const reader = await p.issue(["activity_log:read"]);
		const keyed = {
			name: "Keyed hook",
			type: "destination",
			enabled: true,
			hog: "fetch(inputs.url);",
			inputs_schema: [
				{ key: "url", type: "string", label: "URL", required: true },
				{ key: "key", type: "string", label: "Key", secret: true, required: true },
			],
			inputs: { url: { value: "https://hooks.example/a" }, key: { value: "sk-first-secret" } },
			filters: { events: [{ id: "purchase", type: "events" }] },
		};
		// What the agent is answered, and what anyone reading the record reads: where it sends, never the key.
		const asked = await p.call("POST", "/v0/hog_functions", keyed, agent);
		expect(asked.status, JSON.stringify(asked.body)).toBe(202);
		expect((asked.body.request as Json).body).toMatchObject({
			inputs: { url: { value: "https://hooks.example/a" }, key: { secret: true } },
		});
		const read = async () => {
			const answers = [];
			for (const path of ["/v0/approvals", "/v0/approvals/1", "/v0/approvals/2"]) {
				answers.push(JSON.stringify((await p.call("GET", path, undefined, reader)).body));
			}
			return answers.join("\n");
		};
		expect(JSON.stringify(asked.body)).not.toContain("sk-first-secret");
		expect(await read()).not.toContain("sk-first-secret");
		expect(await read()).toContain("https://hooks.example/a");
		// Whoever could decide it is shown the call as it was sent, to see what they would approve.
		const person = await p.issue(["hog_function:write", "activity_log:read"], true);
		const waiting = await p.call("GET", "/v0/approvals/1", undefined, person);
		expect(waiting.body.body).toMatchObject({
			inputs: { url: { value: "https://hooks.example/a" }, key: { value: "sk-first-secret" } },
		});
		/** A request as the store keeps it: its call whole while it may be made, as shown once decided. */
		const kept = async (id: number) =>
			JSON.stringify(await p.flags.requests({ op: "get", id, now: p.clock.now }));
		expect(await kept(1)).toContain("sk-first-secret");
		// Approved, it is made with the key it was asked with, sealed; the answer shows none either.
		const approved = await p.call("POST", "/v0/approvals/1/approve", {}, person);
		expect(approved.status, JSON.stringify(approved.body)).toBe(200);
		expect(JSON.stringify(approved.body)).not.toContain("sk-first-secret");
		expect(await kept(1)).not.toContain("sk-first-secret");
		const [made] = (await p.flags.listHogFunctions()) as unknown as Array<{
			id: string;
			encrypted_inputs: string | null;
		}>;
		expect(made?.encrypted_inputs).toMatch(/^v1\./);
		expect(await p.box.open(String(made?.encrypted_inputs), String(made?.id))).toMatchObject({
			key: { value: "sk-first-secret" },
		});
		// A change names no schema: the function's own, as kept, tells which input is the secret.
		const change = await p.call(
			"PATCH",
			`/v0/hog_functions/${String(made?.id)}`,
			{ inputs: { url: { value: "https://hooks.example/b" }, key: { value: "sk-next-secret" } } },
			agent,
		);
		expect(change.status, JSON.stringify(change.body)).toBe(202);
		expect((change.body.request as Json).body).toEqual({
			inputs: { url: { value: "https://hooks.example/b" }, key: { secret: true } },
		});
		expect(await read()).not.toContain("sk-next-secret");
		expect(await read()).toContain("https://hooks.example/b");
		expect(await kept(2)).toContain("sk-next-secret");
		// Decided, it is shown the same, and kept so.
		const denied = await p.call("POST", "/v0/approvals/2/deny", {}, person);
		expect(denied.status, JSON.stringify(denied.body)).toBe(200);
		expect(JSON.stringify(denied.body)).not.toContain("sk-");
		expect(await read()).not.toContain("sk-");
		expect(await kept(2)).not.toContain("sk-");
		expect(await kept(2)).toContain("https://hooks.example/b");
	});

	it("tests with mocked sends at once, and refuses a real send", async () => {
		const p = await project();
		const made = await p.call("POST", "/v0/hog_functions", hook("https://hooks.example/a"));
		const path = `/v0/hog_functions/${made.body.id as string}/invocations`;
		const test = {
			configuration: {},
			globals: { event: { uuid: "e1", event: "purchase", distinct_id: "d", properties: {} } },
		};
		const agent = await p.issue(["hog_function:write"]);
		const mocked = await p.call("POST", path, test, agent);
		expect(mocked.status, JSON.stringify(mocked.body)).toBe(200);
		expect(p.sent).toEqual([]);
		const real = await p.call("POST", path, { ...test, mock_async_functions: false }, agent);
		expect(real.status).toBe(403);
		expect(real.body).toMatchObject({ code: "agent_real_send", extra: { limited: true } });
		expect(p.sent).toEqual([]);
		const person = await p.issue(["hog_function:write"], true);
		const sent = await p.call("POST", path, { ...test, mock_async_functions: false }, person);
		expect(sent.status, JSON.stringify(sent.body)).toBe(200);
		expect(p.sent).toEqual(["https://hooks.example/a"]);
	});

	it("is written directly with full access, and refused where the project asks no person", async () => {
		const p = await project();
		const person = await p.issue(["hog_function:write"], true);
		expect(
			(await p.call("POST", "/v0/hog_functions", hook("https://hooks.example/a"), person)).status,
		).toBe(201);
		await p.call("PATCH", "/v0/project/settings", { agent_writes: { approvals: false } });
		const agent = await p.issue(["agent"]);
		const refused = await p.call("POST", "/v0/hog_functions", hook("https://x.example/"), agent);
		expect(refused.status).toBe(403);
		expect(refused.body).toMatchObject({ code: "agent_destination_review", asks_person: false });
	});
});
