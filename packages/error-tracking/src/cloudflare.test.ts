/**
 * Cloudflare Workers Issues as Plovent reads them (`cloudflare.ts`): the
 * deliveries and occurrences captured live on 2026-10-09
 * (`fixtures/cloudflare-issues.json`, undocumented by Cloudflare then), read
 * into an issue, occurrences and events; and the issues object's index of
 * occurrences, in memory, and what an erasure leaves of it.
 */

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { Diagnosis } from "./diagnosis.ts";
import {
	CLOUDFLARE_ISSUE_EVENT,
	CLOUDFLARE_OCCURRENCE_DAYS,
	CLOUDFLARE_OCCURRENCE_EVENT,
	type CloudflareIssueAlert,
	cloudflareIssueEvent,
	type CloudflareOccurrence,
	type CloudflareOccurrenceRow,
	cloudflareIssueUrl,
	cloudflareOccurrenceEvent,
	cloudflareOccurrenceRow,
	cloudflareStore,
	cloudflareUuid,
	isCloudflareAccountId,
	MapCloudflareTables,
	nextCloudflarePage,
	readCloudflareDelivery,
	readCloudflareOccurrences,
} from "./cloudflare.ts";
import type { LinkItem } from "./process.ts";
import { memoryIssueStore } from "./store.ts";

const FIXTURES = JSON.parse(
	readFileSync(new URL("./fixtures/cloudflare-issues.json", import.meta.url).pathname, "utf8"),
) as {
	webhook_test_message: { body: unknown };
	webhook_issue_start: { body: Record<string, unknown> };
	occurrences_result: unknown[];
};

const ACCOUNT = "0123456789abcdef0123456789abcdef";
const DAY = 24 * 60 * 60 * 1000;

function alertOf(body: unknown = FIXTURES.webhook_issue_start.body): CloudflareIssueAlert {
	const read = readCloudflareDelivery(body);
	if (read?.kind !== "issue") throw new Error("not an issue");
	return read.alert;
}

describe("a delivery, as Cloudflare's Issues automation sent it", () => {
	it("reads the destination's test message as one", () => {
		expect(readCloudflareDelivery(FIXTURES.webhook_test_message.body)).toEqual({
			kind: "test",
			text: expect.stringContaining("This is a test message"),
		});
	});

	it("reads an issue's start: its id, title, type, status, count, fingerprint, Workers and link", () => {
		expect(alertOf()).toEqual({
			correlation_id: "bdb2dc02-b5b8-4aed-8713-ca8f4416c1b7",
			state: "start",
			policy_name: "Workers Issues: plovent probe capture (temporary)",
			sent_at: 1791562981000,
			issue: {
				id: "92b443ef-cd3f-43c6-8483-ca0e682f342b",
				title: "plovent probe: a logged error · at Object.fetch (probe.js)",
				type: "log",
				status: "active",
				count: 2,
				fingerprint: "a1cd51cd6ddfbc3bb320e2d3abb25462",
				first_observed: Date.parse("2026-10-09T16:22:36.349Z"),
				last_observed: Date.parse("2026-10-09T16:22:38.642Z"),
				services: ["plovent-issues-probe"],
			},
			dashboard_url:
				"https://dash.cloudflare.com/<account_id>/workers/services/view/plovent-issues-probe/production/issues/92b443ef-cd3f-43c6-8483-ca0e682f342b",
		});
	});

	it("reads an end by its state, and another alert type as another", () => {
		const body = FIXTURES.webhook_issue_start.body;
		expect(alertOf({ ...body, alert_event: "ALERT_STATE_EVENT_END" }).state).toBe("end");
		expect(readCloudflareDelivery({ ...body, alert_type: "workers_usage_alert" })).toEqual({
			kind: "other",
			alert_type: "workers_usage_alert",
		});
	});

	it("reads nothing of a body that is neither, nor an issue without an id", () => {
		expect(readCloudflareDelivery("text")).toBeNull();
		expect(readCloudflareDelivery({})).toBeNull();
		expect(
			readCloudflareDelivery({ alert_type: "workers_observability_real_time_issue" }),
		).toBeNull();
		const body = FIXTURES.webhook_issue_start.body;
		const data = body.data as { issue: Record<string, unknown> };
		expect(
			readCloudflareDelivery({ ...body, data: { ...data, issue: { ...data.issue, id: "" } } }),
		).toBeNull();
	});

	it("makes the issue's link from the account and its Worker where the text names none", () => {
		const alert = { ...alertOf(), dashboard_url: null };
		expect(cloudflareIssueUrl(alert, ACCOUNT)).toBe(
			`https://dash.cloudflare.com/${ACCOUNT}/workers/services/view/plovent-issues-probe/production/issues/92b443ef-cd3f-43c6-8483-ca0e682f342b`,
		);
	});

	it("knows an account id: 32 hex characters", () => {
		expect(isCloudflareAccountId(ACCOUNT)).toBe(true);
		expect(isCloudflareAccountId("0123")).toBe(false);
		expect(isCloudflareAccountId(ACCOUNT.toUpperCase())).toBe(false);
	});
});

describe("occurrences, as Cloudflare's occurrences endpoint answered", () => {
	it("reads each one's error, Worker, request and the span's user and session", () => {
		const [newest, older] = readCloudflareOccurrences(FIXTURES.occurrences_result);
		expect(newest).toEqual({
			id: "01M4GQJHSJ0000000000000003",
			at: 1791562958642,
			error: {
				name: "Error",
				message: "plovent probe: a logged error",
				mechanism: "structured-log",
				handled: true,
				stack: "    at Object.fetch (probe.js:16:21)",
				signature: "error|plovent probe: a logged error|at Object.fetch (probe.js)",
			},
			worker: { name: "plovent-issues-probe", version: "784546f0-694d-4088-b351-ffb7c8e16aae" },
			invocation: {
				id: "8b72ba8edec90e4e5e3c405e11801f26",
				type: "fetch",
				trace_id: "09bb0520c96c5d74d84770f323da8fe0",
				span_id: "c01e0286fbaf1000",
				ray_id: "a47eb9ab6e0fc481",
				status: 500,
				url: "https://plovent-issues-probe.<subdomain>.workers.dev/logged",
				method: "GET",
				path: "/logged",
			},
			country: "CA",
			user_agent: "curl/8.7.1",
			user: "plovent-probe-visitor",
			session: "plovent-probe-session",
		});
		expect(older?.id).toBe("01M4GQJFHX0000000000000003");
	});

	it("passes over an entry with no id or time, and an answer that is no list", () => {
		expect(readCloudflareOccurrences([{ id: "x" }, { timestamp: 1 }, null, "x"])).toEqual([]);
		expect(readCloudflareOccurrences({ result: [] })).toEqual([]);
	});

	it("finds the next page by a cursor or a page short of the last, and none otherwise", () => {
		expect(nextCloudflarePage({ result_info: { cursor: "a b" } }, 1)).toBe("cursor=a%20b");
		expect(nextCloudflarePage({ result_info: { cursors: { after: "c" } } }, 1)).toBe("cursor=c");
		expect(nextCloudflarePage({ result_info: { page: 1, total_pages: 3 } }, 1)).toBe("page=2");
		expect(nextCloudflarePage({ result_info: { page: 3, total_pages: 3 } }, 3)).toBeNull();
		expect(nextCloudflarePage({ success: true, result: [] }, 1)).toBeNull();
	});
});

describe("as events", () => {
	it("gives each a UUIDv5 of its name, the same each time", async () => {
		// Python's `uuid.uuid5(UUID("5c2e0d8a-7d64-4f0b-9b36-1f6b2f0d9e41"), name)`.
		expect(await cloudflareUuid("occurrence:01M4GQJHSJ0000000000000003")).toBe(
			"143afba0-5735-5882-a1c8-6e8deabb5848",
		);
		expect(await cloudflareUuid("issue:bdb2dc02-b5b8-4aed-8713-ca8f4416c1b7:start")).toBe(
			"7d8d6235-b27b-5741-aee9-a62cd596aa16",
		);
	});

	it("records the issue under itself, never a person, with no place guessed", async () => {
		const event = await cloudflareIssueEvent(alertOf(), ACCOUNT, 0);
		expect(event).toEqual({
			event: CLOUDFLARE_ISSUE_EVENT,
			uuid: "7d8d6235-b27b-5741-aee9-a62cd596aa16",
			distinct_id: "cloudflare-issue:92b443ef-cd3f-43c6-8483-ca0e682f342b",
			timestamp: "2026-10-09T16:23:01.000Z",
			properties: {
				$process_person_profile: false,
				$geoip_disable: true,
				$lib: "plovent-cloudflare-issues",
				$cloudflare_issue_id: "92b443ef-cd3f-43c6-8483-ca0e682f342b",
				$cloudflare_issue_title: "plovent probe: a logged error · at Object.fetch (probe.js)",
				$cloudflare_issue_type: "log",
				$cloudflare_issue_url: expect.stringContaining("/issues/92b443ef"),
				$cloudflare_issue_status: "active",
				$cloudflare_issue_count: 2,
				$cloudflare_issue_fingerprint: "a1cd51cd6ddfbc3bb320e2d3abb25462",
				$cloudflare_issue_first_observed: "2026-10-09T16:22:36.349Z",
				$cloudflare_issue_last_observed: "2026-10-09T16:22:38.642Z",
				$cloudflare_workers: ["plovent-issues-probe"],
				$cloudflare_alert_state: "start",
				$cloudflare_alert_correlation_id: "bdb2dc02-b5b8-4aed-8713-ca8f4416c1b7",
				$cloudflare_policy_name: "Workers Issues: plovent probe capture (temporary)",
			},
		});
	});

	it("records an occurrence under the span's person and session, with its request's Ray ID and trace", async () => {
		const [occurrence] = readCloudflareOccurrences(FIXTURES.occurrences_result);
		const event = await cloudflareOccurrenceEvent(
			alertOf(),
			ACCOUNT,
			occurrence as CloudflareOccurrence,
		);
		expect(event.event).toBe(CLOUDFLARE_OCCURRENCE_EVENT);
		expect(event.uuid).toBe("143afba0-5735-5882-a1c8-6e8deabb5848");
		expect(event.distinct_id).toBe("plovent-probe-visitor");
		expect(event.timestamp).toBe(new Date(1791562958642).toISOString());
		expect(event.properties).toMatchObject({
			$process_person_profile: false,
			$geoip_disable: true,
			$session_id: "plovent-probe-session",
			$cloudflare_issue_id: "92b443ef-cd3f-43c6-8483-ca0e682f342b",
			$cloudflare_occurrence_id: "01M4GQJHSJ0000000000000003",
			$cloudflare_user_id: "plovent-probe-visitor",
			$cloudflare_error_name: "Error",
			$cloudflare_error_message: "plovent probe: a logged error",
			$cloudflare_error_handled: true,
			$cloudflare_worker: "plovent-issues-probe",
			$cloudflare_worker_version: "784546f0-694d-4088-b351-ffb7c8e16aae",
			$cf_ray: "a47eb9ab6e0fc481",
			$trace_id: "09bb0520c96c5d74d84770f323da8fe0",
			$cloudflare_status_code: 500,
			$cloudflare_path: "/logged",
			$cloudflare_country: "CA",
		});
	});

	it("records an occurrence no span named under its Worker, without a session", async () => {
		const [occurrence] = readCloudflareOccurrences([
			{ ...(FIXTURES.occurrences_result[0] as object), context: {} },
		]);
		const event = await cloudflareOccurrenceEvent(
			alertOf(),
			ACCOUNT,
			occurrence as CloudflareOccurrence,
		);
		expect(event.distinct_id).toBe("cloudflare-worker:plovent-issues-probe");
		expect(event.properties).not.toHaveProperty("$session_id");
		expect(event.properties).not.toHaveProperty("$cloudflare_user_id");
	});
});

describe("the issues object's index of occurrences, in memory", () => {
	const NOW = Date.parse("2026-10-09T17:00:00Z");
	const store = () => {
		const tables = new MapCloudflareTables();
		return {
			tables,
			store: cloudflareStore(
				() => tables,
				(write) => write(),
			),
		};
	};
	const rowsOf = () => {
		const alert = alertOf();
		return readCloudflareOccurrences(FIXTURES.occurrences_result).map((one) =>
			cloudflareOccurrenceRow(alert, ACCOUNT, one),
		);
	};

	it("claims a delivery once, and gives a claim back", async () => {
		const { store: kept } = store();
		expect(await kept.claimCloudflareDelivery("a:start", NOW)).toBe(true);
		expect(await kept.claimCloudflareDelivery("a:start", NOW)).toBe(false);
		await kept.releaseCloudflareDelivery("a:start");
		expect(await kept.claimCloudflareDelivery("a:start", NOW)).toBe(true);
	});

	it("keeps each occurrence once, and says which ids are new", async () => {
		const { store: kept } = store();
		const rows = rowsOf();
		const ids = rows.map((row) => row.id);
		expect(await kept.unseenCloudflareOccurrences(ids)).toEqual(ids);
		expect(await kept.keepCloudflareOccurrences(rows, NOW)).toEqual(ids);
		expect(await kept.unseenCloudflareOccurrences([...ids, "new"])).toEqual(["new"]);
		expect(await kept.keepCloudflareOccurrences(rows, NOW)).toEqual([]);
	});

	it("answers by session, by person, by issue and since a time, newest first", async () => {
		const { store: kept } = store();
		const rows = rowsOf();
		const elsewhere = { ...rows[0], id: "other", session_id: "s2", distinct_id: "p2", at: NOW - 1 };
		await kept.keepCloudflareOccurrences([...rows, elsewhere as CloudflareOccurrenceRow], NOW);
		const bySession = await kept.cloudflareOccurrences({
			session_ids: ["plovent-probe-session"],
			limit: 10,
		});
		expect(bySession.map((row) => row.id)).toEqual([
			"01M4GQJHSJ0000000000000003",
			"01M4GQJFHX0000000000000003",
		]);
		expect(
			(await kept.cloudflareOccurrences({ distinct_ids: ["p2"], limit: 10 })).map((row) => row.id),
		).toEqual(["other"]);
		expect(
			(
				await kept.cloudflareOccurrences({
					session_ids: ["plovent-probe-session"],
					distinct_ids: ["p2"],
					limit: 2,
				})
			).map((row) => row.id),
		).toEqual(["other", "01M4GQJHSJ0000000000000003"]);
		expect(await kept.cloudflareOccurrences({ issue_id: "none", limit: 10 })).toEqual([]);
		expect(
			(await kept.cloudflareOccurrences({ since: 1791562958000, limit: 10 })).map((row) => row.id),
		).toEqual(["other", "01M4GQJHSJ0000000000000003"]);
	});

	it("drops what is past the window as it keeps more", async () => {
		const { store: kept, tables } = store();
		const [row] = rowsOf();
		await kept.keepCloudflareOccurrences(
			[{ ...(row as CloudflareOccurrenceRow), id: "old", at: NOW - 40 * DAY }],
			NOW - 40 * DAY,
		);
		expect(tables.rows.has("old")).toBe(true);
		// Kept at NOW, the window reaches back CLOUDFLARE_OCCURRENCE_DAYS: forty days is past it.
		expect(CLOUDFLARE_OCCURRENCE_DAYS).toBeLessThan(40);
		await kept.keepCloudflareOccurrences([row as CloudflareOccurrenceRow], NOW);
		expect(tables.rows.has("old")).toBe(false);
	});

	it("notes the last delivery and the last read's error on the connection", async () => {
		const { store: kept } = store();
		await kept.putCloudflareConnection({
			account_id: ACCOUNT,
			sealed: "v1.x",
			created_at: 1,
			updated_at: 1,
			last_delivery_at: null,
			last_error: null,
			last_error_at: null,
		});
		await kept.claimCloudflareDelivery("a:start", NOW);
		await kept.noteCloudflareRead("Cloudflare answered 403", NOW);
		expect(await kept.cloudflareConnection()).toMatchObject({
			last_delivery_at: NOW,
			last_error: "Cloudflare answered 403",
			last_error_at: NOW,
		});
		await kept.noteCloudflareRead(null, NOW + 1);
		expect(await kept.cloudflareConnection()).toMatchObject({
			last_error: null,
			last_error_at: null,
		});
		expect(await kept.deleteCloudflareConnection()).toBe(true);
		expect(await kept.cloudflareConnection()).toBeNull();
		expect(await kept.deleteCloudflareConnection()).toBe(false);
	});
});

describe("an erasure, in the issues object", () => {
	const NOW = Date.parse("2026-10-09T17:00:00Z");
	/** Ada's anonymous id, merged into their person when they signed in: what the Worker's spans name them by. */
	const ADA = "0b3f9a2e-5c1d-4e8f-9a7b-2c4d6e8f0a1b";
	const BO = "6f1e2d3c-4b5a-4987-8a6b-5c4d3e2f1a0b";
	const occurrence = (
		id: string,
		distinctId: string | null,
		sessionId: string | null,
	): CloudflareOccurrenceRow => ({
		...(readCloudflareOccurrences(FIXTURES.occurrences_result).map((one) =>
			cloudflareOccurrenceRow(alertOf(), ACCOUNT, one),
		)[0] as CloudflareOccurrenceRow),
		id,
		at: NOW - 60_000,
		distinct_id: distinctId,
		session_id: sessionId,
	});
	const exception = (
		fingerprint: string,
		occurred: NonNullable<LinkItem["occurrence"]>,
	): LinkItem => ({
		fingerprint,
		newIssueId: `0192a3b4-c5d6-7e8f-9a0b-${fingerprint.padStart(12, "0")}`,
		name: `Error ${fingerprint}`,
		description: "boom",
		firstSeen: NOW,
		occurrence: occurred,
	});

	/** Ada's errors in the browser and at the Worker, and Bo's beside them. */
	const kept = async () => {
		const store = memoryIssueStore();
		const [ada, bo] = await store.link(
			[
				exception("a", {
					distinct_id: "ada@example.com",
					anonymous_id: ADA,
					session_id: "browser-session",
					ray_id: "8f2a3b4c5d6e7f80-AMS",
				}),
				exception("b", {
					distinct_id: "bo@example.com",
					anonymous_id: BO,
					session_id: "bo-session",
				}),
			],
			NOW,
		);
		await store.keepCloudflareOccurrences(
			[
				occurrence("under-their-id", ADA, "worker-session"),
				// No `user.id` on these spans; their sessions are Ada's.
				occurrence("in-their-worker-session", null, "worker-session"),
				occurrence("in-their-browser-session", null, "browser-session"),
				occurrence("bos", BO, "bo-session"),
			],
			NOW,
		);
		return { store, ada: ada?.issueId as string, bo: bo?.issueId as string };
	};

	it("deletes the Worker's occurrences under their ids and in their sessions, and forgets whose an issue's latest was", async () => {
		const { store, ada, bo } = await kept();
		// Diagnoses written from them, one shown only their browser session, and Bo's.
		const diagnosed = async (issueId: string, visitors: string[]) => {
			await store.claimDiagnosis({ issue_id: issueId, incident_id: null, by: "person" }, NOW);
			const running = (await store.diagnosis(issueId)) as Diagnosis;
			await store.finishDiagnosis({ ...running, state: "ready", finished_at: NOW, visitors });
		};
		await diagnosed(ada, ["browser-session"]);
		await diagnosed(bo, ["bo@example.com", "bo-session"]);
		expect(await store.eraseVisitors(["ada@example.com", ADA])).toEqual({
			cloudflare_occurrences: 3,
			activity: 1,
			thresholds: 1,
			incidents: 1,
			diagnoses: 1,
		});
		expect(await store.diagnosis(ada)).toBeNull();
		expect(await store.diagnosis(bo)).toMatchObject({ state: "ready" });
		expect((await store.cloudflareOccurrences({ limit: 10 })).map((row) => row.id)).toEqual([
			"bos",
		]);
		const live = await store.live([ada, bo], NOW);
		// Their issue keeps its counts, and nothing of whom or which request it was.
		expect(live[ada]).toMatchObject({
			last_hour: 1,
			activity: {
				session_id: null,
				distinct_id: null,
				anonymous_id: null,
				ray_id: null,
				trace_id: null,
			},
		});
		expect(live[bo]?.activity).toMatchObject({ distinct_id: "bo@example.com", anonymous_id: BO });
		expect(store.lifecycle.thresholds([ada]).get(ada)?.visitors).toEqual([]);
		expect(store.lifecycle.thresholds([bo]).get(bo)?.visitors).toEqual(["bo@example.com"]);
		// Nothing left names them, or answers for their ids or sessions.
		expect(JSON.stringify([...store.cloudflare.rows.values()])).not.toContain(ADA);
		expect(
			await store.cloudflareOccurrences({
				distinct_ids: ["ada@example.com", ADA],
				session_ids: ["worker-session", "browser-session"],
				limit: 10,
			}),
		).toEqual([]);
		expect(await store.eraseVisitors(["ada@example.com", ADA])).toEqual({
			cloudflare_occurrences: 0,
			activity: 0,
			thresholds: 0,
			incidents: 0,
			diagnoses: 0,
		});
	});

	it("never keeps or records them again from Cloudflare, which still has them, until they are past the window", async () => {
		const { store } = await kept();
		await store.eraseVisitors(["ada@example.com", ADA]);
		const again = [
			occurrence("under-their-id", ADA, "worker-session"),
			occurrence("in-their-browser-session", null, "browser-session"),
		];
		// The ids alone are kept, and their times: no id or session of theirs.
		expect([...store.cloudflare.erased.keys()].sort()).toEqual([
			"in-their-browser-session",
			"in-their-worker-session",
			"under-their-id",
		]);
		expect(
			await store.unseenCloudflareOccurrences([...again.map((row) => row.id), "a-new-one"]),
		).toEqual(["a-new-one"]);
		expect(await store.keepCloudflareOccurrences(again, NOW)).toEqual([]);
		expect(await store.cloudflareOccurrences({ distinct_ids: [ADA], limit: 10 })).toEqual([]);
		// Past the window, Cloudflare has long dropped them, and so are they.
		await store.keepCloudflareOccurrences(
			[occurrence("later", null, null)],
			NOW + (CLOUDFLARE_OCCURRENCE_DAYS + 1) * DAY,
		);
		expect(store.cloudflare.erased.size).toBe(0);
	});
});
