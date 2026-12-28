/**
 * Error tracking's channels (API.md §5.22, `errordestinations.ts`): listed
 * from the project's internal destinations hearing an issue made, reopened,
 * spiking or past its threshold, cut to where they send; made as a message
 * channel's function an event, a webhook's one function, or a coding
 * agent's preset; renamed, turned on or off, their events and where they
 * send changed; deleted, a function hearing other events too keeping them;
 * tested for real through what was kept, a coding agent's session never;
 * and a limited credential's that would send anew asked of a person.
 */

import { secretBox, SqlDestinations, type StoredHogFunction } from "@plovent/destinations";
import { MemoryFlagStore } from "@plovent/flags";
import { describe, expect, it } from "vitest";
import { nodeSql } from "../../destinations/src/sql.fixture.ts";
import { type ApiEnv, handleApi } from "./api.ts";
import { libraryProject } from "./library.fixture.ts";
import { MemoryTokenStore } from "./tokens.ts";

type Json = Record<string, unknown>;

const ADMIN = "admin-secret-for-tests";
const ENV: ApiEnv = {
	ADMIN_TOKEN: ADMIN,
	PROJECT_ID: "test",
	PUBLIC_URL: "https://plovent.example",
};
const KEY = btoa(String.fromCharCode(...new Uint8Array(32).map((_, i) => i)));

const CREATED = "$error_tracking_issue_created";
const REOPENED = "$error_tracking_issue_reopened";
const SPIKING = "$error_tracking_issue_spiking";
const THRESHOLD = "$error_tracking_issue_threshold";
const SLACK = "https://hooks.slack.com/services/T0/B0/x";

async function project() {
	const { library } = libraryProject(nodeSql());
	const flags = new MemoryFlagStore();
	const tokens = new MemoryTokenStore();
	const clock = { now: Date.parse("2026-12-15T12:00:00Z") };
	const object = new SqlDestinations(nodeSql(), () => clock.now);
	const box = await secretBox(KEY);
	const sent: { url: string; body: string }[] = [];
	const fetch = async (url: string, init?: RequestInit) => {
		sent.push({ url, body: init?.body ? await new Response(init.body).text() : "" });
		return new Response("{}", { status: 200 });
	};
	const call = async (method: string, path: string, body?: unknown, token = ADMIN) => {
		clock.now += 1000;
		const response = await handleApi(
			new Request(`https://example.com${path}`, {
				method,
				headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
				...(body === undefined ? {} : { body: JSON.stringify(body) }),
			}),
			ENV,
			{
				tokens,
				library,
				flags,
				now: () => clock.now,
				destinations: { object, box, fetch },
				approvalPage: (id, project) =>
					`https://auth.example/approve?request=${id}&project=${project}`,
			},
		);
		if (!response) throw new Error(`nothing answered ${method} ${path}`);
		const text = await response.text();
		return {
			status: response.status,
			headers: response.headers,
			body: (text ? JSON.parse(text) : {}) as Json,
		};
	};
	const issue = async (scopes: string[]) => {
		const made = await call("POST", "/v0/tokens", { label: "an agent", scopes });
		if (made.status !== 201) throw new Error(JSON.stringify(made.body));
		return made.body.token as string;
	};
	const kept = async () =>
		((await flags.listHogFunctions()) as unknown as StoredHogFunction[]).filter(
			(fn) => !fn.deleted,
		);
	const list = async () =>
		(await call("GET", "/v0/error_tracking/destinations")).body.destinations as Json[];
	return { call, issue, kept, list, sent, box, clock };
}

const eventsOf = (fn: StoredHogFunction) => (fn.filters.events ?? []).map((event) => event.id);

describe("error tracking's channels (§5.22)", () => {
	it("makes a Slack channel a function an event, each with its message, listed as one cut to its host", async () => {
		const p = await project();
		const made = await p.call("POST", "/v0/error_tracking/destinations", {
			type: "slack",
			webhook_url: SLACK,
		});
		expect(made.status, JSON.stringify(made.body)).toBe(201);
		expect(made.body).toMatchObject({
			name: "Issues → Slack",
			type: "slack",
			events: [CREATED, REOPENED, SPIKING, THRESHOLD],
			enabled: true,
			status: "healthy",
			webhook_url: "https://hooks.slack.com",
		});
		const fns = await p.kept();
		expect(fns.map(eventsOf)).toEqual([[CREATED], [REOPENED], [SPIKING], [THRESHOLD]]);
		expect(fns.map((fn) => fn.name)).toEqual([
			"Issues → Slack (created)",
			"Issues → Slack (reopened)",
			"Issues → Slack (spiking)",
			"Issues → Slack (past its threshold)",
		]);
		// Its URL a secret, never in a read.
		expect(JSON.stringify(await p.list())).not.toContain("T0/B0");
		expect(JSON.stringify(fns.map((fn) => fn.inputs))).not.toContain("T0/B0");
		// One sending there already is refused; one elsewhere, of another kind, is made.
		const again = await p.call("POST", "/v0/error_tracking/destinations", {
			type: "slack",
			webhook_url: SLACK,
		});
		expect(again.status).toBe(400);
		const hook = await p.call("POST", "/v0/error_tracking/destinations", {
			type: "webhook",
			webhook_url: "https://hooks.example/errors?key=s3cret",
			events: [THRESHOLD, CREATED],
			name: "Pager",
		});
		expect(hook.body).toMatchObject({
			name: "Pager",
			type: "webhook",
			events: [CREATED, THRESHOLD],
			webhook_url: "https://hooks.example",
		});
		expect((hook.body.hog_function_ids as string[]).length).toBe(1);
		expect((await p.list()).map((one) => one.type)).toEqual(["slack", "webhook"]);
		// What it refuses: another kind, an event of another product, a Slack URL that isn't Slack's.
		for (const body of [
			{ type: "zapier", webhook_url: "https://hooks.example/z" },
			{ type: "webhook", webhook_url: "https://hooks.example/y", events: ["$pageview"] },
			{ type: "slack", webhook_url: "https://hooks.example/s" },
			{ type: "webhook", webhook_url: "https://hooks.example/y", hog: "fetch('x')" },
		]) {
			expect((await p.call("POST", "/v0/error_tracking/destinations", body)).status).toBe(400);
		}
	});

	it("changes a channel's name, events, where it sends, and turns it off and on", async () => {
		const p = await project();
		const made = await p.call("POST", "/v0/error_tracking/destinations", {
			type: "discord",
			webhook_url: "https://discord.com/api/webhooks/1/a",
			events: [CREATED, SPIKING],
		});
		const id = made.body.id as string;
		const path = `/v0/error_tracking/destinations/${id}`;
		// Spiking alone: created's function goes; then reopened's is made, with its message.
		const fewer = await p.call("PATCH", path, { events: [SPIKING] });
		expect(fewer.status, JSON.stringify(fewer.body)).toBe(200);
		expect(fewer.body.events).toEqual([SPIKING]);
		const more = await p.call(
			"PATCH",
			`/v0/error_tracking/destinations/${fewer.body.id as string}`,
			{
				events: [REOPENED, SPIKING],
				name: "Errors channel",
			},
		);
		expect(more.body).toMatchObject({ name: "Errors channel", events: [REOPENED, SPIKING] });
		let fns = await p.kept();
		expect(fns.map((fn) => [eventsOf(fn), fn.name])).toEqual([
			[[SPIKING], "Errors channel (spiking)"],
			[[REOPENED], "Errors channel (reopened)"],
		]);
		expect(JSON.stringify(fns[1]?.inputs)).toContain("reopened");
		// Somewhere else: each function's webhook, its message kept.
		const moved = await p.call(
			"PATCH",
			`/v0/error_tracking/destinations/${more.body.id as string}`,
			{
				webhook_url: "https://discord.com/api/webhooks/2/b",
			},
		);
		expect(moved.status, JSON.stringify(moved.body)).toBe(200);
		fns = await p.kept();
		expect(fns.map((fn) => (fn.inputs as Json).webhookUrl)).toMatchObject([
			{ value: "https://discord.com/api/webhooks/2/b" },
			{ value: "https://discord.com/api/webhooks/2/b" },
		]);
		const off = await p.call("PATCH", `/v0/error_tracking/destinations/${more.body.id as string}`, {
			enabled: false,
		});
		expect(off.body).toMatchObject({ enabled: false, status: "off" });
		expect((await p.kept()).every((fn) => !fn.enabled)).toBe(true);
		// Not a channel: 404.
		const missing = await p.call(
			"PATCH",
			"/v0/error_tracking/destinations/0193a0a0-0000-7000-8000-000000000001",
			{ enabled: true },
		);
		expect(missing.status).toBe(404);
	});

	it("makes a coding agent's preset with its secrets kept, never hearing an issue made", async () => {
		const p = await project();
		const refused = await p.call("POST", "/v0/error_tracking/destinations", {
			type: "claude_code_routine",
			inputs: { routine_id: "trig_1", token: "tok" },
			events: [CREATED],
		});
		expect(refused.status).toBe(400);
		const made = await p.call("POST", "/v0/error_tracking/destinations", {
			type: "claude_code_routine",
			inputs: { routine_id: "trig_1", token: "sk-test-token" },
		});
		expect(made.status, JSON.stringify(made.body)).toBe(201);
		expect(made.body).toMatchObject({
			type: "claude_code_routine",
			events: [REOPENED, SPIKING, THRESHOLD],
			webhook_url: "https://api.anthropic.com",
		});
		const [fn] = await p.kept();
		expect(JSON.stringify(fn)).not.toContain("sk-test-token");
		// Its template's first-party filter, kept.
		expect(JSON.stringify(fn?.filters.properties)).toContain("first_party");
		// A new routine id, the token kept; a test would start a session, so it isn't sent.
		const changed = await p.call(
			"PATCH",
			`/v0/error_tracking/destinations/${made.body.id as string}`,
			{
				inputs: { routine_id: "trig_2" },
			},
		);
		expect(changed.status, JSON.stringify(changed.body)).toBe(200);
		const [after] = await p.kept();
		if (!after) throw new Error("no function kept");
		expect((after.inputs as Json).routine_id).toMatchObject({ value: "trig_2" });
		const secrets = await p.box.open<Json>(after.encrypted_inputs as string, after.id);
		expect(secrets.token).toMatchObject({ value: "sk-test-token" });
		const test = await p.call(
			"POST",
			`/v0/error_tracking/destinations/${made.body.id as string}/test`,
		);
		expect(test.status).toBe(409);
		expect(p.sent).toEqual([]);
	});

	it("returns the Cursor PR setting without exposing credentials", async () => {
		const p = await project();
		const made = await p.call("POST", "/v0/error_tracking/destinations", {
			type: "cursor_agent",
			inputs: {
				repository: "https://github.com/example/site",
				api_key: "private-key",
				auto_create_pr: false,
			},
		});
		expect(made.status, JSON.stringify(made.body)).toBe(201);
		expect(made.body.auto_create_pr).toBe(false);
		expect(JSON.stringify(made.body)).not.toContain("private-key");
		const updated = await p.call(
			"PATCH",
			`/v0/error_tracking/destinations/${made.body.id as string}`,
			{ inputs: { auto_create_pr: true } },
		);
		expect(updated.body.auto_create_pr).toBe(true);
		expect((await p.list())[0]?.auto_create_pr).toBe(true);
	});
	it("tests a channel for real through what was kept, once", async () => {
		const p = await project();
		const made = await p.call("POST", "/v0/error_tracking/destinations", {
			type: "webhook",
			webhook_url: "https://hooks.example/errors",
		});
		const tested = await p.call(
			"POST",
			`/v0/error_tracking/destinations/${made.body.id as string}/test`,
		);
		expect(tested.status, JSON.stringify(tested.body)).toBe(200);
		expect(tested.body).toMatchObject({ event: CREATED, status: "success", errors: [] });
		expect(p.sent.map((one) => one.url)).toEqual(["https://hooks.example/errors"]);
		expect(p.sent[0]?.body).toContain("[TEST]");
	});

	it("limits real test sends across channels and releases capacity after a minute", async () => {
		const p = await project();
		const make = async (path: string) => {
			const result = await p.call("POST", "/v0/error_tracking/destinations", {
				type: "webhook",
				webhook_url: `https://hooks.example/${path}`,
			});
			expect(result.status).toBe(201);
			return result.body.id as string;
		};
		const first = await make("first");
		const second = await make("second");
		const test = (id: string) => p.call("POST", `/v0/error_tracking/destinations/${id}/test`);
		for (let n = 0; n < 10; n++) expect((await test(first)).status).toBe(200);
		const rejected = await test(second);
		expect(rejected.status).toBe(429);
		expect(rejected.headers.get("retry-after")).toBe("50");
		expect(p.sent).toHaveLength(10);
		p.clock.now += 60000;
		expect((await test(second)).status).toBe(200);
	});
	it("deletes a channel, a function hearing other events too keeping them", async () => {
		const p = await project();
		const shared = await p.call("POST", "/v0/hog_functions", {
			type: "internal_destination",
			template_id: "template-webhook",
			enabled: true,
			name: "Everything",
			inputs: { url: { value: "https://hooks.example/all" } },
			filters: {
				source: "internal-events",
				events: [
					{ id: CREATED, type: "events" },
					{ id: "$change_request_created", type: "events" },
				],
			},
		});
		expect(shared.status, JSON.stringify(shared.body)).toBe(201);
		const listed = await p.list();
		expect(listed).toMatchObject([{ name: "Everything", type: "webhook", events: [CREATED] }]);
		const gone = await p.call(
			"DELETE",
			`/v0/error_tracking/destinations/${shared.body.id as string}`,
		);
		expect(gone.status).toBe(204);
		expect(await p.list()).toEqual([]);
		const [fn] = await p.kept();
		expect(fn && eventsOf(fn)).toEqual(["$change_request_created"]);
		// A channel of its own is deleted whole.
		const made = await p.call("POST", "/v0/error_tracking/destinations", {
			type: "teams",
			webhook_url: "https://example.webhook.office.com/webhookb2/a/IncomingWebhook/b/c",
		});
		await p.call(
			"DELETE",
			`/v0/error_tracking/destinations/${(made.body.hog_function_ids as string[])[2]}`,
		);
		expect(await p.list()).toEqual([]);
		expect(await p.kept()).toHaveLength(1);
	});

	it("asks a person before a limited credential's channel sends; turning one off is made at once", async () => {
		const p = await project();
		const agent = await p.issue(["hog_function:write", "hog_function:read"]);
		const asked = await p.call(
			"POST",
			"/v0/error_tracking/destinations",
			{ type: "webhook", webhook_url: "https://hooks.example/errors?key=s3cret", name: "Pager" },
			agent,
		);
		expect(asked.status, JSON.stringify(asked.body)).toBe(202);
		expect(asked.body).toMatchObject({
			request: { scope: "Destination", item_key: "Pager", operation: "createErrorDestination" },
		});
		expect(JSON.stringify(asked.body)).not.toContain("s3cret");
		expect(await p.kept()).toEqual([]);
		const made = await p.call("POST", "/v0/error_tracking/destinations", {
			type: "webhook",
			webhook_url: "https://hooks.example/errors",
		});
		const path = `/v0/error_tracking/destinations/${made.body.id as string}`;
		expect((await p.call("PATCH", path, { enabled: false }, agent)).status).toBe(200);
		expect((await p.call("PATCH", path, { enabled: true }, agent)).status).toBe(202);
		expect((await p.call("PATCH", path, { name: "Quiet" }, agent)).status).toBe(200);
	});
});
