/**
 * Error tracking as exceptions arrive, through the API (API.md §5.22): the
 * spike detection and the spikes found, held to PostHog's views
 * (`spike_detection_config.py`, `spike_events.py` at PostHog `5593f28637`);
 * each issue's counts as they arrive and its Cloudflare pivot; a person's
 * reopening told to the project's destinations, as PostHog's
 * `produce_issue_lifecycle_event_on_commit` tells them; and a recording's
 * requests by Ray ID.
 */

import { type LinkItem, memoryIssueStore, uuidV7 } from "@plovent/error-tracking";
import { compressBlock, type RecordingStore } from "@plovent/replay";
import { recordingBlockKey } from "@plovent/schema";
import { describe, expect, it } from "vitest";
import { type ApiEnv, type ApiOptions, handleApi } from "./api.ts";
import type { Recordings } from "./recordings.ts";
import { iso } from "./time.ts";
import { MemoryTokenStore } from "./tokens.ts";

const ADMIN = "admin-secret-for-tests";
const ENV: ApiEnv = { ADMIN_TOKEN: ADMIN, PROJECT_ID: "test" };
const NOW = Date.parse("2026-10-09T12:00:00Z");
/** Cloudflare's traces view, where no connection names the account. */
const TRACES = "https://dash.cloudflare.com/?to=/:account/observability/traces";

type Json = Record<string, unknown>;

function project(options: Partial<ApiOptions> = {}) {
	const issues = memoryIssueStore();
	const tokens = new MemoryTokenStore();
	const clock = { now: NOW };
	const sent: Array<{ project: string; event: Json }> = [];
	const call = async (method: string, path: string, body?: unknown) => {
		const response = await handleApi(
			new Request(`https://example.com${path}`, {
				method,
				headers: { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" },
				...(body === undefined ? {} : { body: JSON.stringify(body) }),
			}),
			ENV,
			{
				tokens,
				issues,
				now: () => clock.now,
				internalEvents: async (to, event) => {
					sent.push({ project: to, event: event as unknown as Json });
				},
				...options,
			},
		);
		if (!response) throw new Error(`nothing answered ${method} ${path}`);
		const text = await response.text();
		return { status: response.status, body: (text ? JSON.parse(text) : {}) as Json };
	};
	const item = (fingerprint: string, occurrence?: LinkItem["occurrence"]): LinkItem => ({
		fingerprint,
		newIssueId: uuidV7(clock.now),
		name: `Error ${fingerprint}`,
		description: "boom",
		firstSeen: clock.now,
		...(occurrence ? { occurrence } : {}),
	});
	return { call, issues, clock, sent, item };
}

describe("the spike detection: PostHog's spike_detection_config", () => {
	it("is PostHog's defaults until changed, and takes any of its fields", async () => {
		const { call } = project();
		expect(await call("GET", "/v0/error_tracking/spike_detection_config")).toEqual({
			status: 200,
			body: { snooze_duration_minutes: 10, multiplier: 10, threshold: 500 },
		});
		const changed = await call("PATCH", "/v0/error_tracking/spike_detection_config", {
			threshold: 50,
		});
		expect(changed).toEqual({
			status: 200,
			body: { snooze_duration_minutes: 10, multiplier: 10, threshold: 50 },
		});
		expect((await call("GET", "/v0/error_tracking/spike_detection_config")).body).toMatchObject({
			threshold: 50,
		});
	});

	it("refuses a field below 1, one not whole, and one it does not have", async () => {
		const { call } = project();
		for (const [body, attr] of [
			[{ multiplier: 0 }, "multiplier"],
			[{ threshold: 2.5 }, "threshold"],
			[{ snooze: 5 }, "snooze"],
		] as const) {
			const refused = await call("PATCH", "/v0/error_tracking/spike_detection_config", body);
			expect(refused.status).toBe(400);
			expect(refused.body.attr).toBe(attr);
		}
	});
});

describe("the threshold: Plovent's own threshold_config", () => {
	it("is five occurrences from three visitors within an hour until changed, and takes any of its fields", async () => {
		const { call } = project();
		expect(await call("GET", "/v0/error_tracking/threshold_config")).toEqual({
			status: 200,
			body: { enabled: true, occurrences: 5, visitors: 3, window_minutes: 60 },
		});
		expect(
			await call("PATCH", "/v0/error_tracking/threshold_config", {
				visitors: 2,
				window_minutes: 15,
			}),
		).toEqual({
			status: 200,
			body: { enabled: true, occurrences: 5, visitors: 2, window_minutes: 15 },
		});
		expect(
			(await call("PATCH", "/v0/error_tracking/threshold_config", { enabled: false })).body,
		).toMatchObject({ enabled: false, visitors: 2 });
		expect((await call("GET", "/v0/error_tracking/threshold_config")).body).toEqual({
			enabled: false,
			occurrences: 5,
			visitors: 2,
			window_minutes: 15,
		});
	});

	it("refuses a number below 1, past its bound or not whole, and a field it does not have", async () => {
		const { call } = project();
		for (const [body, attr] of [
			[{ occurrences: 0 }, "occurrences"],
			[{ visitors: 101 }, "visitors"],
			[{ window_minutes: 10_081 }, "window_minutes"],
			[{ occurrences: 2.5 }, "occurrences"],
			[{ enabled: "yes" }, "enabled"],
			[{ sessions: 3 }, "sessions"],
		] as const) {
			const refused = await call("PATCH", "/v0/error_tracking/threshold_config", body);
			expect(refused.status, JSON.stringify(body)).toBe(400);
			expect(refused.body.attr).toBe(attr);
		}
	});

	it("is what the issues object judges a link by", async () => {
		const { call, issues, clock, item } = project();
		await call("PATCH", "/v0/error_tracking/threshold_config", { occurrences: 2, visitors: 2 });
		const linked = await issues.link(
			[item("a", { distinct_id: "ada" }), item("a", { distinct_id: "bo" })],
			clock.now,
		);
		expect(linked[1]?.notices?.map((notice) => notice.event)).toEqual([
			"$error_tracking_issue_threshold",
		]);
	});
});

describe("incidents: an issue's runs of exceptions", () => {
	it("lists the project's newest, an issue's or a state's alone, and says an issue's latest", async () => {
		const { call, issues, clock, item } = project();
		const [a] = await issues.link(
			[
				item("a", { distinct_id: "ada", ray_id: "8f00000000000001-LHR" }),
				item("a", { distinct_id: "bo" }),
			],
			clock.now,
		);
		const opened = clock.now;
		clock.now += 60_000;
		const [b] = await issues.link([item("b")], clock.now);
		const all = await call("GET", "/v0/error_tracking/incidents");
		expect(all.status).toBe(200);
		const results = all.body.results as Json[];
		expect(results.map((one) => one.issue_id)).toEqual([b?.issueId, a?.issueId]);
		expect(results[1]).toMatchObject({
			state: "open",
			opened_at: iso(opened),
			occurrences: 2,
			// Counted, never named.
			visitors: 2,
			ray_ids: ["8f00000000000001-LHR"],
		});
		const theirs = await call("GET", `/v0/error_tracking/incidents?issue=${a?.issueId}`);
		expect((theirs.body.results as Json[]).map((one) => one.issue_id)).toEqual([a?.issueId]);
		clock.now += 10 * 60_000;
		const quiet = await call("GET", "/v0/error_tracking/incidents?state=quiet");
		expect((quiet.body.results as Json[]).length).toBe(2);
		expect((await call("GET", "/v0/error_tracking/incidents?state=open")).body.results).toEqual([]);
		expect((await call("GET", "/v0/error_tracking/incidents?state=later")).status).toBe(400);
		const view = await call("GET", `/v0/error_tracking/issues/${a?.issueId}`);
		expect(view.body.incident).toMatchObject({
			issue_id: a?.issueId,
			state: "quiet",
			occurrences: 2,
		});
	});
});

describe("the spikes found: PostHog's spike_events", () => {
	it("lists them newest first, filtered and paged, each with its issue", async () => {
		const { call, issues, clock, item } = project();
		await issues.updateSpikeConfig({ threshold: 3, multiplier: 1, snooze_duration_minutes: 1 });
		const [a] = await issues.link([item("a"), item("a"), item("a")], clock.now);
		clock.now += 120_000;
		const [b] = await issues.link([item("b"), item("b"), item("b"), item("b")], clock.now);
		const all = await call("GET", "/v0/error_tracking/spike_events");
		expect(all.status).toBe(200);
		expect(all.body.count).toBe(2);
		expect((all.body.results as Json[]).map((one) => (one.issue as Json).id)).toEqual([
			b?.issueId,
			a?.issueId,
		]);
		expect((all.body.results as Json[])[0]).toMatchObject({
			issue: { id: b?.issueId, name: "Error b", description: "boom" },
			detected_at: iso(clock.now),
			current_bucket_value: 4,
		});
		const one = await call("GET", `/v0/error_tracking/spike_events?issue_ids=${a?.issueId}`);
		expect(one.body.count).toBe(1);
		const paged = await call("GET", "/v0/error_tracking/spike_events?limit=1&order_by=detected_at");
		expect((paged.body.results as Json[]).map((r) => (r.issue as Json).id)).toEqual([a?.issueId]);
		expect(paged.body.next).toContain("offset=1");
		expect(paged.body.previous).toBeNull();
		const later = await call(
			"GET",
			`/v0/error_tracking/spike_events?date_from=${new Date(NOW + 60_000).toISOString()}`,
		);
		expect(later.body.count).toBe(1);
		const wrong = await call("GET", "/v0/error_tracking/spike_events?order_by=name");
		expect([wrong.status, wrong.body.attr]).toEqual([400, "order_by"]);
	});
});

describe("issues as exceptions arrive", () => {
	it("answer each issue's live counts, provisional, and where Cloudflare has its latest", async () => {
		const { call, issues, clock, item } = project();
		const anonymous = "0b3f9a2e-5c1d-4e8f-9a7b-2c4d6e8f0a1b";
		const [made] = await issues.link(
			[
				item("a", {
					session_id: "s-1",
					distinct_id: "ada@example.com",
					anonymous_id: anonymous,
					ray_id: "8f2a3b4c5d6e7f80-AMS",
				}),
			],
			clock.now,
		);
		const id = made?.issueId as string;
		const one = await call("GET", `/v0/error_tracking/issues/${id}`);
		expect(one.body.live).toEqual({
			provisional: true,
			last_5_minutes: 1,
			last_hour: 1,
			last_seen: iso(NOW),
		});
		// The visitor as the Worker's spans name them: their anonymous id, never their distinct id.
		expect(one.body.cloudflare).toEqual({
			"session.id": "s-1",
			"user.id": anonymous,
			ray_id: "8f2a3b4c5d6e7f80-AMS",
			occurred_at: iso(NOW),
			search: ["8f2a3b4c5d6e7f80", "s-1", anonymous],
			observability: "https://dash.cloudflare.com/?to=/:account/workers-and-pages/observability",
		});
		expect(JSON.stringify(one.body.cloudflare)).not.toContain("ada@example.com");
		const list = await call("GET", "/v0/error_tracking/issues");
		expect((list.body.issues as Json[])[0]).toMatchObject({ id, live: { last_hour: 1 } });
	});
});

describe("a person's reopening, told to the project's destinations", () => {
	it("sends `$error_tracking_issue_reopened` for an issue set active, and nothing for one already active", async () => {
		const { call, issues, clock, item, sent } = project();
		const [made] = await issues.link([item("fp-a")], clock.now);
		const id = made?.issueId as string;
		await call("PATCH", `/v0/error_tracking/issues/${id}`, { status: "active" });
		expect(sent).toEqual([]);
		await call("PATCH", `/v0/error_tracking/issues/${id}`, { status: "resolved" });
		await call("PATCH", `/v0/error_tracking/issues/${id}`, { status: "active" });
		expect(sent).toHaveLength(1);
		expect(sent[0]).toMatchObject({
			project: "test",
			event: {
				event: "$error_tracking_issue_reopened",
				distinct_id: id,
				properties: {
					name: "Error fp-a",
					description: "boom",
					issue_description: "boom",
					status: "Active",
					fingerprint: "fp-a",
				},
			},
		});
	});

	it("sends one for each issue a bulk change set active", async () => {
		const { call, issues, clock, item, sent } = project();
		const linked = await issues.link([item("x"), item("y"), item("z")], clock.now);
		const ids = linked.map((one) => one.issueId);
		await call("POST", "/v0/error_tracking/issues/bulk", {
			action: "set_status",
			ids,
			status: "resolved",
		});
		const bulk = await call("POST", "/v0/error_tracking/issues/bulk", {
			action: "set_status",
			ids: ids.slice(0, 2),
			status: "active",
		});
		expect(bulk).toEqual({ status: 200, body: { success: true } });
		expect(sent.map((one) => one.event.distinct_id).sort()).toEqual(ids.slice(0, 2).sort());
	});
});

describe("a recording's requests at Cloudflare", () => {
	const SESSION = "0199a1b2-0000-7000-8000-0000000000aa";

	async function withRecording(lines: string) {
		const objects = new Map<string, Uint8Array>();
		const store: RecordingStore = {
			put: async (key, bytes) => void objects.set(key, bytes),
			get: async (key) => objects.get(key) ?? null,
			list: async (prefix) =>
				[...objects.keys()]
					.filter((key) => key.startsWith(prefix))
					.sort()
					.map((key) => ({ key, uploaded: NOW - 60_000 })),
			delete: async (keys) => {
				for (const key of keys) objects.delete(key);
			},
		};
		const key = recordingBlockKey(
			"30d",
			"test",
			SESSION,
			NOW - 120_000,
			NOW - 60_000,
			"a".repeat(32),
		);
		objects.set(key, await compressBlock(lines));
		const recordings: Recordings = {
			store,
			rows: { send: async () => {} } as unknown as Recordings["rows"],
			hide: async () => ({}),
		};
		return project({ recordings });
	}

	it("lists each request kept with its Ray ID or trace id, counts the failed, and says what to search", async () => {
		const network = {
			type: 6,
			timestamp: NOW - 100_000,
			data: {
				plugin: "rrweb/network@1",
				payload: {
					requests: [
						{
							name: "https://shop.example.com/api/cart",
							method: "POST",
							responseStatus: 502,
							responseHeaders: { "CF-Ray": "8f2a3b4c5d6e7f80-AMS" },
							traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
							timestamp: NOW - 100_500,
						},
						{
							// No Ray ID named, its trace from the recorded traceparent.
							name: "https://shop.example.com/api/stock",
							method: "GET",
							responseStatus: 0,
							requestHeaders: {
								Traceparent: "00-0AF7651916CD43DD8448EB211C80319C-b7ad6b7169203331-01",
							},
							timestamp: NOW - 100_400,
						},
						{
							name: "https://shop.example.com/",
							method: "GET",
							responseStatus: 200,
							responseHeaders: { "cf-ray": "8f2a3b4c5d6e7f81-AMS" },
						},
						{ name: "https://cdn.example.com/app.js", responseStatus: 200 },
					],
				},
			},
		};
		const lines = `["w",{"type":4,"timestamp":${NOW - 110_000}}]\n["w",${JSON.stringify(network)}]\n`;
		const { call } = await withRecording(lines);
		const answer = await call("GET", `/v0/recordings/${SESSION}/cloudflare`);
		expect(answer.status).toBe(200);
		expect(answer.body).toEqual({
			"session.id": SESSION,
			requests: [
				{
					url: "https://shop.example.com/api/cart",
					method: "POST",
					status: 502,
					ray_id: "8f2a3b4c5d6e7f80-AMS",
					trace_id: "4bf92f3577b34da6a3ce929d0e0e4736",
					trace_url: TRACES,
					timestamp: new Date(NOW - 100_500).toISOString(),
				},
				{
					url: "https://shop.example.com/api/stock",
					method: "GET",
					status: 0,
					ray_id: null,
					trace_id: "0af7651916cd43dd8448eb211c80319c",
					trace_url: TRACES,
					timestamp: new Date(NOW - 100_400).toISOString(),
				},
				{
					url: "https://shop.example.com/",
					method: "GET",
					status: 200,
					ray_id: "8f2a3b4c5d6e7f81-AMS",
					trace_id: null,
					trace_url: null,
					timestamp: new Date(NOW - 100_000).toISOString(),
				},
			],
			failed: 2,
			search: [
				"8f2a3b4c5d6e7f80",
				"4bf92f3577b34da6a3ce929d0e0e4736",
				"0af7651916cd43dd8448eb211c80319c",
				SESSION,
			],
			observability: "https://dash.cloudflare.com/?to=/:account/workers-and-pages/observability",
			// No connection names the account: the dashboard asks for it.
			traces: TRACES,
			truncated: false,
			// No Worker's errors recorded in it: the project has no Cloudflare connection.
			occurrences: [],
		});
	});

	it("is not found for a session never recorded", async () => {
		const { call } = await withRecording('["w",{"type":4,"timestamp":1}]\n');
		const missing = await call(
			"GET",
			"/v0/recordings/0199a1b2-0000-7000-8000-0000000000bb/cloudflare",
		);
		expect(missing.status).toBe(404);
	});
});
