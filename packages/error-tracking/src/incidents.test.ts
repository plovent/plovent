/**
 * Incidents (the urgent errors path's step 9): an issue's run of
 * exceptions, from the first after a quiet half hour, kept bounded in each
 * shard and read across them; and forgotten of a person on erasure.
 */

import { describe, expect, it } from "vitest";
import { uuidV7 } from "./exceptions.ts";
import {
	INCIDENT_CLOSED_MS,
	INCIDENT_QUIET_MS,
	INCIDENT_VISITORS,
	incidentState,
	MapLifecycleTables,
	MAX_INCIDENTS,
} from "./lifecycle.ts";
import type { LinkItem } from "./process.ts";
import { memoryShardedIssueStore } from "./sharded.ts";

const NOW = Date.parse("2026-11-07T12:00:00Z");
const SHARDS = 4;

let n = 0;
const item = (fingerprint: string, at: number, extra: Partial<LinkItem> = {}): LinkItem => ({
	fingerprint,
	newIssueId: uuidV7(at),
	name: `Error ${fingerprint}`,
	description: "boom",
	firstSeen: at,
	eventId: `0199a1b2-0000-7000-8000-${String(++n).padStart(12, "0")}`,
	...extra,
});

describe("incidents", () => {
	it("opens one at an issue's first exception, counts its run into it, and opens another after a quiet half hour", async () => {
		const store = memoryShardedIssueStore({}, SHARDS);
		const [first] = await store.link(
			[
				item("a", NOW, {
					release: "1.2.0",
					occurrence: { distinct_id: "d1", ray_id: "8f00000000000001-LHR" },
				}),
				item("a", NOW, { occurrence: { distinct_id: "d2" } }),
			],
			NOW,
		);
		const issue = first?.issueId as string;
		await store.link(
			[item("a", NOW + 60_000, { occurrence: { distinct_id: "d1" } })],
			NOW + 60_000,
		);
		const [one] = await store.incidents(10, issue);
		expect(one).toMatchObject({
			issue_id: issue,
			opened_at: NOW,
			last_seen: NOW + 60_000,
			count: 3,
			visitors: ["d1", "d2"],
			releases: ["1.2.0"],
			ray_ids: ["8f00000000000001-LHR"],
		});
		expect(one?.event_ids).toHaveLength(3);
		expect(incidentState(one as never, NOW + 60_000)).toBe("open");
		expect(incidentState(one as never, NOW + 60_000 + INCIDENT_QUIET_MS)).toBe("quiet");
		expect(incidentState(one as never, NOW + 60_000 + INCIDENT_CLOSED_MS)).toBe("closed");

		// Quiet, not closed: the same run.
		const quietAt = NOW + 60_000 + INCIDENT_QUIET_MS + 1;
		await store.link([item("a", quietAt)], quietAt);
		expect(await store.incidents(10, issue)).toHaveLength(1);
		// Closed: the next exception opens another, the newest first.
		const later = quietAt + INCIDENT_CLOSED_MS;
		await store.link([item("a", later)], later);
		const both = await store.incidents(10, issue);
		expect(both.map((one) => [one.opened_at, one.count])).toEqual([
			[later, 1],
			[NOW, 4],
		]);
	});

	it("reads the project's newest across its shards, and forgets a person in those that counted them", async () => {
		const store = memoryShardedIssueStore({}, SHARDS);
		for (const [i, fingerprint] of ["p", "q", "r", "s", "t"].entries()) {
			await store.link(
				[
					item(fingerprint, NOW + i * 1000, {
						occurrence: { distinct_id: i === 2 ? "gone" : `v${i}`, ray_id: `ray-${i}` },
					}),
				],
				NOW + i * 1000,
			);
		}
		const newest = await store.incidents(3);
		expect(newest.map((one) => one.last_seen)).toEqual([NOW + 4000, NOW + 3000, NOW + 2000]);
		const erased = await store.eraseVisitors(["gone"]);
		expect(erased.incidents).toBe(1);
		const theirs = (await store.incidents(10)).find((one) => one.last_seen === NOW + 2000);
		expect(theirs).toMatchObject({ visitors: [], ray_ids: [], event_ids: [] });
		expect(theirs?.count).toBe(1);
	});

	it("keeps a shard's newest, and an incident's visitors, bounded", () => {
		const tables = new MapLifecycleTables();
		for (let i = 0; i < MAX_INCIDENTS + 5; i++) {
			tables.putIncident({
				id: `i${i}`,
				issue_id: `issue${i}`,
				opened_at: i,
				last_seen: i,
				count: 1,
				visitors: [],
				releases: [],
				ray_ids: [],
				event_ids: [],
			});
		}
		tables.trimIncidents(MAX_INCIDENTS);
		const kept = tables.incidents(1000);
		expect(kept).toHaveLength(MAX_INCIDENTS);
		expect(kept.at(-1)?.last_seen).toBe(5);
		expect(INCIDENT_VISITORS).toBe(100);
	});
});
