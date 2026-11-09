// The issues object's Cloudflare link on Durable Object SQLite in workerd,
// held to what `@plovent/error-tracking`'s cloudflare.test.ts holds it to in
// memory: the connection kept and removed, each delivery claimed once, the
// occurrences kept once and pruned past their window, the joins by session
// and person, and an erasure's forgetting a person, in lists longer than one
// statement may bind (SQL_LIMITS_STRICT, API.md §5.22, §7.4).

import {
	CLOUDFLARE_OCCURRENCE_DAYS,
	type CloudflareConnection,
	type CloudflareOccurrenceRow,
	type Diagnosis,
	objectIssueStore,
	projectObjectName,
	uuidV7,
} from "@plovent/error-tracking";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

const project = () => `cloudflare${Math.random()}`;
const NOW = Date.parse("2026-10-09T17:00:00Z");
const DAY = 24 * 60 * 60 * 1000;

const connection: CloudflareConnection = {
	account_id: "0123456789abcdef0123456789abcdef",
	sealed: "v1.sealed",
	created_at: NOW - DAY,
	updated_at: NOW - DAY,
	last_delivery_at: null,
	last_error: null,
	last_error_at: null,
};

const row = (n: number, more: Partial<CloudflareOccurrenceRow> = {}): CloudflareOccurrenceRow => ({
	id: `occurrence-${String(n).padStart(4, "0")}`,
	issue_id: "issue-a",
	at: NOW - n * 1000,
	session_id: `session-${n}`,
	distinct_id: `person-${n % 3}`,
	ray_id: `ray${n}`,
	trace_id: null,
	title: "boom",
	error: "Error: boom",
	worker: "shop",
	version: null,
	status: 500,
	url: null,
	issue_url: "https://dash.cloudflare.com/",
	...more,
});

const ids = (rows: readonly CloudflareOccurrenceRow[]) => rows.map((one) => one.id);

describe("IssuesDO, as it keeps a project's Cloudflare link", () => {
	it("finds occurrences by their Ray ID, an old table's kept ones too once it gains the column", async () => {
		const name = project();
		// The occurrences table as deployed objects made it, before Ray IDs were a column.
		const object = env.ISSUES.getByName(projectObjectName(name));
		await runInDurableObject(object, (_, state) => {
			state.storage.sql.exec(`CREATE TABLE cloudflare_occurrences (
				id TEXT PRIMARY KEY, issue_id TEXT NOT NULL, at INTEGER NOT NULL,
				session_id TEXT, distinct_id TEXT, doc TEXT NOT NULL)`);
			const old = row(1, { ray_id: "a47eb99cdc207ac0" });
			state.storage.sql.exec(
				"INSERT INTO cloudflare_occurrences (id, issue_id, at, session_id, distinct_id, doc) VALUES (?, ?, ?, ?, ?, ?)",
				old.id,
				old.issue_id,
				old.at,
				old.session_id,
				old.distinct_id,
				JSON.stringify(old),
			);
		});
		const store = objectIssueStore(env.ISSUES, name);
		await store.keepCloudflareOccurrences([row(2, { ray_id: "8f00000000000002" })], NOW);
		const found = await store.cloudflareOccurrences({
			ray_ids: ["A47EB99CDC207AC0-LHR", "8f00000000000002-AMS"],
			limit: 10,
		});
		expect(ids(found).sort()).toEqual(["occurrence-0001", "occurrence-0002"]);
		expect(await store.cloudflareOccurrences({ ray_ids: ["ffff"], limit: 10 })).toEqual([]);
	});

	it("keeps the connection, notes each delivery and read on it, and removes it", async () => {
		const store = objectIssueStore(env.ISSUES, project());
		expect(await store.cloudflareConnection()).toBeNull();
		await store.putCloudflareConnection(connection);
		expect(await store.claimCloudflareDelivery("alert:start", NOW)).toBe(true);
		expect(await store.claimCloudflareDelivery("alert:start", NOW + 1)).toBe(false);
		await store.releaseCloudflareDelivery("alert:start");
		expect(await store.claimCloudflareDelivery("alert:start", NOW + 2)).toBe(true);
		await store.noteCloudflareRead("Cloudflare answered 403", NOW + 3);
		expect(await store.cloudflareConnection()).toEqual({
			...connection,
			last_delivery_at: NOW + 2,
			last_error: "Cloudflare answered 403",
			last_error_at: NOW + 3,
		});
		await store.noteCloudflareRead(null, NOW + 4);
		expect(await store.cloudflareConnection()).toMatchObject({
			last_error: null,
			last_error_at: null,
		});
		expect(await store.deleteCloudflareConnection()).toBe(true);
		expect(await store.deleteCloudflareConnection()).toBe(false);
		expect(await store.cloudflareConnection()).toBeNull();
	});

	it("forgets a delivery after a week, so its id may come again", async () => {
		const store = objectIssueStore(env.ISSUES, project());
		expect(await store.claimCloudflareDelivery("alert:start", NOW)).toBe(true);
		expect(await store.claimCloudflareDelivery("alert:start", NOW + 8 * DAY)).toBe(true);
	});

	it("keeps each occurrence once, and says which of more than a statement binds are new", async () => {
		const store = objectIssueStore(env.ISSUES, project());
		const rows = Array.from({ length: 150 }, (_, n) => row(n));
		expect(await store.keepCloudflareOccurrences(rows, NOW)).toHaveLength(150);
		expect(await store.keepCloudflareOccurrences([row(0), row(150)], NOW)).toEqual([
			"occurrence-0150",
		]);
		const asked = Array.from({ length: 200 }, (_, n) => row(n).id);
		expect(await store.unseenCloudflareOccurrences(asked)).toEqual(asked.slice(151));
	});

	it("joins by session and by person, newest first, however many are asked", async () => {
		const store = objectIssueStore(env.ISSUES, project());
		await store.keepCloudflareOccurrences(
			[...Array.from({ length: 120 }, (_, n) => row(n)), row(500, { issue_id: "issue-b" })],
			NOW,
		);
		const sessions = Array.from({ length: 110 }, (_, n) => `session-${n + 10}`);
		const bySession = await store.cloudflareOccurrences({ session_ids: sessions, limit: 1000 });
		expect(ids(bySession)).toEqual(Array.from({ length: 110 }, (_, n) => row(n + 10).id));
		const both = await store.cloudflareOccurrences({
			session_ids: ["session-1"],
			distinct_ids: ["person-2"],
			limit: 3,
		});
		expect(ids(both)).toEqual([row(1).id, row(2).id, row(5).id]);
		const ofIssue = await store.cloudflareOccurrences({ issue_id: "issue-b", limit: 10 });
		expect(ids(ofIssue)).toEqual([row(500).id]);
		const since = await store.cloudflareOccurrences({
			distinct_ids: ["person-0"],
			since: NOW - 10_000,
			limit: 10,
		});
		expect(ids(since)).toEqual([row(0).id, row(3).id, row(6).id, row(9).id]);
	});

	it("drops occurrences past their window as more are kept", async () => {
		const store = objectIssueStore(env.ISSUES, project());
		await store.keepCloudflareOccurrences([row(1, { at: NOW - 40 * DAY }), row(2)], NOW - 20 * DAY);
		await store.keepCloudflareOccurrences([row(3)], NOW);
		const kept = await store.cloudflareOccurrences({ limit: 10 });
		expect(ids(kept)).toEqual([row(2).id, row(3).id]);
		expect(CLOUDFLARE_OCCURRENCE_DAYS).toBe(30);
	});
});

describe("IssuesDO, as an erasure forgets a person", () => {
	it("deletes the Worker's occurrences under any of their ids or in their sessions, past a statement's binds, and keeps them deleted", async () => {
		const store = objectIssueStore(env.ISSUES, project());
		// Their browser's latest error, under their distinct id, with the anonymous id
		// (`person-0`) the Worker's spans name them by.
		const [theirs] = await store.link(
			[
				{
					fingerprint: "a",
					newIssueId: uuidV7(NOW),
					name: "Error a",
					description: "boom",
					firstSeen: NOW,
					occurrence: {
						distinct_id: "ada@example.com",
						anonymous_id: "person-0",
						session_id: "browser-session",
					},
				},
			],
			NOW,
		);
		await store.keepCloudflareOccurrences(
			[
				...Array.from({ length: 120 }, (_, n) => row(n)),
				// No `user.id` on these spans: one in a Worker session of theirs, one in their browser's.
				row(900, { distinct_id: null, session_id: "session-3" }),
				row(901, { distinct_id: null, session_id: "browser-session" }),
			],
			NOW,
		);
		// More ids than one statement binds, as a person merged many times has.
		const aliases = Array.from({ length: 100 }, (_, n) => `alias-${n}`);
		// A diagnosis written from one alias past a statement's first binds, and another's.
		for (const [issueId, visitors] of [
			["diagnosed-theirs", ["alias-95"]],
			["diagnosed-other", ["someone-else"]],
		] as const) {
			await store.claimDiagnosis({ issue_id: issueId, incident_id: null, by: "person" }, NOW);
			const running = (await store.diagnosis(issueId)) as Diagnosis;
			await store.finishDiagnosis({
				...running,
				state: "ready",
				finished_at: NOW,
				visitors: [...visitors],
			});
		}
		// An alert's exception of theirs, a later one kept over an earlier; another's.
		const exceptionAlert = (issue: string, at: string, visitor: string, value: string) => ({
			issue_id: issue,
			exception_timestamp: at,
			occurrence: { distinct_id: visitor, session_id: null },
			exception_props: { $exception_list: [{ type: "Error", value }] },
		});
		await store.keepAlertExceptions(
			[
				exceptionAlert("alerted-theirs", "2026-10-09T16:59:00Z", "alias-3", "later"),
				exceptionAlert("alerted-theirs", "2026-10-09T16:58:00Z", "alias-3", "earlier"),
				exceptionAlert("alerted-other", "2026-10-09T16:59:00Z", "someone-else", "other"),
			],
			NOW,
		);
		expect(await store.alertException("alerted-theirs")).toEqual({
			$exception_list: [{ type: "Error", value: "later" }],
		});
		expect(await store.eraseVisitors(["ada@example.com", ...aliases, "person-0"])).toEqual({
			// person-0's forty, and the two in their sessions.
			cloudflare_occurrences: 42,
			activity: 1,
			thresholds: 1,
			incidents: 1,
			diagnoses: 2,
		});
		expect(await store.alertException("alerted-theirs")).toBeNull();
		expect(await store.alertException("alerted-other")).not.toBeNull();
		expect(await store.diagnosis("diagnosed-theirs")).toBeNull();
		expect(await store.diagnosis("diagnosed-other")).toMatchObject({ state: "ready" });
		const left = await store.cloudflareOccurrences({ limit: 1000 });
		expect(left).toHaveLength(80);
		expect(left.some((one) => one.distinct_id === "person-0")).toBe(false);
		expect(
			await store.cloudflareOccurrences({
				session_ids: ["session-3", "browser-session"],
				limit: 10,
			}),
		).toEqual([]);
		const id = theirs?.issueId as string;
		expect((await store.live([id], NOW))[id]).toMatchObject({
			last_hour: 1,
			activity: { session_id: null, distinct_id: null, anonymous_id: null },
		});
		// Read again from Cloudflare, which keeps them for days: neither kept nor recorded.
		expect(await store.unseenCloudflareOccurrences([row(0).id, row(900).id, row(1).id])).toEqual(
			[],
		);
		expect(await store.keepCloudflareOccurrences([row(0), row(901), row(500)], NOW)).toEqual([
			row(500).id,
		]);
		// Gone with the window, as the occurrences are.
		await store.keepCloudflareOccurrences([row(501)], NOW + (CLOUDFLARE_OCCURRENCE_DAYS + 1) * DAY);
		expect(await store.unseenCloudflareOccurrences([row(0).id])).toEqual([row(0).id]);
	});
});
