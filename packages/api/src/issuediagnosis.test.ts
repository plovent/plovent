// An issue's AI diagnosis as the project's object keeps it on Durable Object
// SQLite in workerd (API.md §5.22): held to what `@plovent/error-tracking`'s
// diagnosis.test.ts holds it to in memory.

import { type Diagnosis, objectIssueStore } from "@plovent/error-tracking";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

const NOW = Date.parse("2026-11-08T12:00:00Z");
const DAY = 86_400_000;

describe("IssuesDO, as it keeps a project's diagnoses", () => {
	it("claims, writes and limits them, and keeps the config", async () => {
		const store = objectIssueStore(env.ISSUES, `diagnoses${Math.random()}`);
		await store.updateDiagnosisConfig({ daily_limit: 2 });
		const ask = { issue_id: "issue-a", incident_id: "incident-1", by: "incident" as const };
		expect(await store.claimDiagnosis(ask, NOW)).toMatchObject({
			claimed: true,
			config: { daily_limit: 2, enabled: true },
		});
		expect(await store.claimDiagnosis(ask, NOW + 1)).toEqual({ claimed: false, reason: "running" });
		const running = (await store.diagnosis("issue-a")) as Diagnosis;
		const summary = {
			what_happened: "a",
			likely_cause: "Likely b",
			who_is_affected: "c",
			suggested_next_step: "d",
		};
		await store.finishDiagnosis({ ...running, state: "ready", summary, finished_at: NOW + 2 });
		expect(await store.diagnosis("issue-a")).toMatchObject({ state: "ready", summary });
		expect(await store.claimDiagnosis(ask, NOW + 3)).toEqual({ claimed: false, reason: "written" });
		expect(
			await store.claimDiagnosis({ ...ask, by: "person", again: true }, NOW + 4),
		).toMatchObject({ claimed: true });
		expect(
			await store.claimDiagnosis(
				{ issue_id: "issue-b", incident_id: null, by: "incident" },
				NOW + 5,
			),
		).toEqual({ claimed: false, reason: "over_limit" });
		expect(
			await store.claimDiagnosis(
				{ issue_id: "issue-b", incident_id: null, by: "incident" },
				NOW + DAY,
			),
		).toMatchObject({ claimed: true });
		expect(await store.diagnosis("issue-c")).toBeNull();
	});
});
