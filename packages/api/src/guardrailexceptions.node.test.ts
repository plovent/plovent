/**
 * Guardrails' exceptions per exposed one, asked as their check asks it
 * (`@plovent/flags`' `guardrails.ts`, API.md §5.45): through `askSaved`, as
 * the points Workflow asks it, over events in DuckDB. A plain flag's rollout
 * against its misses, each one's exceptions the client's `$exception` and
 * the server's `$cloudflare_issue_occurrence`, its Workers' errors a
 * Cloudflare connection records under the span's person (§5.22).
 */

import { execFileSync } from "node:child_process";
import { EXCEPTIONS_METRIC, MemoryFlagStore, NOT_SERVED } from "@plovent/flags";
import { LOCAL_CATALOG } from "@plovent/query";
import { type Made, madeEngine } from "@plovent/query/made";
import { afterAll, describe, expect, it } from "vitest";
import { type ApiEnv, askSaved } from "./api.ts";

function hasDuckDb(): boolean {
	try {
		execFileSync("duckdb", ["--version"], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
}

const ENV: ApiEnv = { ADMIN_TOKEN: "admin-secret-for-tests", PROJECT_ID: "test" };
const NOW = Date.parse("2026-10-09T17:00:00Z");
const FLAG = "checkout";

/** A call to the rolled-out flag: served, or missed by its rollout, as plovent's client says so. */
const called = (person: string, served: boolean): Made => ({
	person,
	event: "$feature_flag_called",
	at: "2026-10-09T10:00:00Z",
	properties: {
		$feature_flag: FLAG,
		$feature_flag_response: served,
		...(served ? {} : { $feature_flag_reason_code: "rollout_miss" }),
	},
});

const ev = (person: string, event: string, at: string): Made => ({ person, event, at });

// r1 and r2 served, n1 and n2 missed. r1 fails at the client and at the server, r2 at the
// server only, n1 at the client; and a Worker's error with no person on its span is the
// Worker's, never exposed.
const EVENTS: Made[] = [
	called("r1", true),
	ev("r1", "$exception", "2026-10-09T10:01:00Z"),
	ev("r1", "$cloudflare_issue_occurrence", "2026-10-09T10:01:00Z"),
	called("r2", true),
	ev("r2", "$cloudflare_issue_occurrence", "2026-10-09T11:00:00Z"),
	called("n1", false),
	ev("n1", "$exception", "2026-10-09T12:00:00Z"),
	called("n2", false),
	ev("n2", "$pageview", "2026-10-09T10:05:00Z"),
	ev("cloudflare-worker:shop", "$cloudflare_issue_occurrence", "2026-10-09T10:30:00Z"),
];

/** What a plain flag's watch asks: its rollout against its misses, by a sequential test. */
const QUESTION = {
	kind: "experiment",
	flag: FLAG,
	variants: [NOT_SERVED, "true"],
	baseline: NOT_SERVED,
	rollout_misses_as: NOT_SERVED,
	window: { from: "2026-10-09T09:00:00Z", to: "2026-10-09T17:00:00Z" },
	timezone: "UTC",
	multiple_variants: "exclude",
	metric: EXCEPTIONS_METRIC,
	stats: { method: "frequentist", sequential: true, alpha: 0.05 },
};

describe.skipIf(!hasDuckDb())("guardrails' exceptions per exposed one, asked", () => {
	const { engine, done } = madeEngine(EVENTS, [], []);
	afterAll(done);

	it("count each exposed one's errors at the server beside those at the client", async () => {
		const answer = (await askSaved(
			ENV,
			{
				flags: new MemoryFlagStore(),
				now: () => NOW,
				engine,
				build: { catalog: LOCAL_CATALOG, dialect: "duckdb" },
			},
			QUESTION,
		)) as { results: { baseline: Record<string, unknown>; variant_results: unknown[] } };
		expect(answer.results.baseline).toMatchObject({
			key: NOT_SERVED,
			number_of_samples: 2,
			sum: 1,
		});
		expect(answer.results.variant_results).toMatchObject([
			{ key: "true", number_of_samples: 2, sum: 3 },
		]);
	});
});
