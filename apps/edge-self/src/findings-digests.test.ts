// Monday's findings digests start once a project and week (API.md §5.58).

import { describe, expect, it } from "vitest";
import { FINDINGS_HOUR, isDigestHour, startWeeklyDigests } from "./findings-digests.ts";

/** A Workflow binding that keeps what it was asked, and refuses an id it made already. */
function workflow() {
	const made = new Map<string, unknown>();
	const create = async (options?: { id?: string; params?: unknown }) => {
		const id = options?.id ?? crypto.randomUUID();
		if (made.has(id)) throw new Error(`instance.already_exists: ${id}`);
		made.set(id, options?.params);
		return { id } as WorkflowInstance;
	};
	return {
		made,
		binding: {
			create,
			createBatch: async (batch: Array<{ id?: string; params?: unknown }>) => {
				if (batch.some((one) => one.id && made.has(one.id)))
					throw new Error("instance.already_exists");
				return Promise.all(batch.map(create));
			},
		} as unknown as Workflow,
	};
}

describe("the week's findings digests", () => {
	it("start on Monday at their hour, and no other", () => {
		expect(isDigestHour(Date.parse(`2026-11-16T0${FINDINGS_HOUR}:15:00Z`))).toBe(true);
		expect(isDigestHour(Date.parse("2026-11-16T04:15:00Z"))).toBe(false);
		expect(isDigestHour(Date.parse(`2026-11-17T0${FINDINGS_HOUR}:15:00Z`))).toBe(false);
	});

	it("start one instance a project and week, a second start finding the first", async () => {
		const { made, binding } = workflow();
		const at = Date.parse("2026-11-16T05:15:00Z");
		expect(await startWeeklyDigests(binding as never, ["a", "b"], at)).toBe(2);
		expect([...made.keys()]).toEqual([
			"findings-weekly-a-2026-11-16",
			"findings-weekly-b-2026-11-16",
		]);
		expect(made.get("findings-weekly-a-2026-11-16")).toEqual({ project: "a", at, by: "weekly" });
		// The cron's run again in the hour, a project added since: only it is started.
		expect(await startWeeklyDigests(binding as never, ["a", "b", "c"], at + 60_000)).toBe(1);
		expect(made.size).toBe(3);
	});
});
