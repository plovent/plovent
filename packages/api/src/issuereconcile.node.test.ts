/**
 * Live issue counts held to the events table, an hour settled (the urgent
 * errors path's step 11): each shard's count of what it linked in the hour
 * against the table's own count of what arrived in it, on DuckDB.
 */

import { execFileSync } from "node:child_process";
import { type LinkItem, memoryShardedIssueStore, uuidV7 } from "@plovent/error-tracking";
import { LOCAL_CATALOG } from "@plovent/query";
import { type Made, madeEngine } from "@plovent/query/made";
import { afterAll, describe, expect, it } from "vitest";
import { type ApiEnv, handleApi } from "./api.ts";
import { reconcileIssueHour, settledHour } from "./issuereconcile.ts";
import { MemoryTokenStore } from "./tokens.ts";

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

const HOUR = Date.parse("2026-11-07T10:00:00Z");
const ADMIN = "admin-secret-for-tests";
const ENV: ApiEnv = { ADMIN_TOKEN: ADMIN, PROJECT_ID: "test" };

describe.skipIf(!hasDuckDb())("issue counts held to the table, an hour settled", () => {
	it("keeps where an issue's linked exceptions and its stored ones differ, and lists it", async () => {
		const store = memoryShardedIssueStore({}, 4);
		const linkAt = async (fingerprint: string, at: number) =>
			(
				await store.link(
					[
						{
							fingerprint,
							newIssueId: uuidV7(at),
							name: fingerprint,
							description: "",
							firstSeen: at,
							eventId: crypto.randomUUID(),
						} satisfies LinkItem,
					],
					at,
				)
			)[0]?.issueId as string;
		const minute = 60_000;
		const whole = await linkAt("whole", HOUR + 10 * minute);
		await linkAt("whole", HOUR + 20 * minute);
		const lost = await linkAt("lost", HOUR + 30 * minute);
		await linkAt("lost", HOUR + 31 * minute);
		await linkAt("lost", HOUR + 32 * minute);
		const unlinked = uuidV7(HOUR);
		const exception = (issue: string, at: number): Made => ({
			person: "p",
			event: "$exception",
			at: new Date(at).toISOString(),
			properties: { $exception_issue_id: issue, $exception_fingerprint: issue },
		});
		const events: Made[] = [
			exception(whole, HOUR + 10 * minute),
			exception(whole, HOUR + 20 * minute),
			// Two of three lost after linking.
			exception(lost, HOUR + 30 * minute),
			// Stored as sent where its link failed.
			exception(unlinked, HOUR + 40 * minute),
			// Another hour's, and not an exception.
			exception(whole, HOUR + 70 * minute),
			{ person: "p", event: "$pageview", at: new Date(HOUR + 5 * minute).toISOString() },
		];
		const { engine, done } = madeEngine(events);
		cleanups.push(done);
		const now = HOUR + 2 * 3_600_000 + 15 * minute;
		expect(settledHour(now)).toBe(HOUR);
		// First asked mid-hour, a project's shards half counted that hour: from the next one on.
		const fresh = memoryShardedIssueStore({}, 4);
		const held = await reconcileIssueHour(
			fresh,
			engine,
			{ project: "test", catalog: LOCAL_CATALOG, dialect: "duckdb" },
			HOUR,
			HOUR + 15 * minute,
		);
		expect(held).toEqual({ hour: HOUR, held: false, issues: 0, drift: [] });
		expect(await fresh.drift(10)).toEqual([]);
		// Asked before the hour began, its shards counted all of it.
		await store.reconcileFrom(HOUR - 30 * minute);
		const reconciled = await reconcileIssueHour(
			store,
			engine,
			{ project: "test", catalog: LOCAL_CATALOG, dialect: "duckdb" },
			HOUR,
			now,
		);
		expect(reconciled.issues).toBe(3);
		expect(reconciled.drift.map((one) => [one.issue_id, one.linked, one.stored]).sort()).toEqual(
			[
				[lost, 3, 1],
				[unlinked, 0, 1],
			].sort(),
		);
		const response = await handleApi(
			new Request("https://example.com/v0/error_tracking/drift", {
				headers: { authorization: `Bearer ${ADMIN}` },
			}),
			ENV,
			{ tokens: new MemoryTokenStore(), issues: store, now: () => now },
		);
		const body = (await response?.json()) as { results: Array<Record<string, unknown>> };
		expect(body.results).toHaveLength(2);
		expect(body.results[0]).toMatchObject({ hour: "2026-11-07T10:00:00Z" });
	});
});
