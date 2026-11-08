// An issue's exceptions counted after the events table's last commit (API.md
// §5.22, the urgent errors path's step 8): from the shards' five-minute
// buckets within the hour, and from their hours past it, as a table idle for
// hours commits nothing and its last commit is long past.

import { describe, expect, it } from "vitest";
import { memoryIssueStore } from "./store.ts";

const NOW = Date.parse("2026-11-08T12:00:00Z");
const DAY = 86_400_000;

describe("an issue's exceptions since a table's last commit, however long ago", () => {
	it("counts from the hour's buckets, else from the two days of hours, else says nothing", async () => {
		const store = memoryIssueStore();
		const link = (fingerprint: string, at: number) =>
			store.link(
				[
					{
						fingerprint,
						newIssueId: `issue-${fingerprint}`,
						name: "E",
						description: "d",
						firstSeen: at,
					},
				],
				at,
			);
		const at = NOW;
		const [linked] = await link("a", at);
		await link("a", at + 60_000);
		const id = linked?.issueId as string;
		// Within the hour: the five-minute buckets.
		expect((await store.live([id], at + 10 * 60_000, at - 60_000))[id]?.since).toBe(2);
		// The table idle for hours: its last commit long past, the hours count.
		expect((await store.live([id], at + 3 * 3_600_000, at - 5 * 3_600_000))[id]?.since).toBe(2);
		// Past the two days kept: nothing said.
		expect((await store.live([id], at + 3_600_000, at - 3 * DAY))[id]?.since).toBeUndefined();
	});
});
