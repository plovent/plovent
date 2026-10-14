/**
 * A sync's steps as Workflow steps: PostHog's tries of its import activity
 * by sync type (`external_data_job.py` at `6e7cc9f`), and a failure it calls
 * non-retryable let through three tries before it ends the sync
 * (`handle_non_retryable_error`).
 */

import type { WorkflowStep } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { schema } from "./records.fixture.ts";
import { attemptsFor, NON_RETRYABLE_ATTEMPTS, workflowSyncSteps } from "./workflow.ts";

/** A Workflow's step, trying a callback until it returns or its retries run out. */
function fakeStep() {
	const attempts: Record<string, number> = {};
	const step = {
		do: async (
			name: string,
			config: { retries?: { limit: number } },
			run: (ctx: { attempt: number }) => Promise<unknown>,
		) => {
			let last: unknown;
			const tries = (config.retries?.limit ?? 0) + 1;
			for (let attempt = 1; attempt <= tries; attempt++) {
				attempts[name] = attempt;
				try {
					return JSON.parse(JSON.stringify((await run({ attempt })) ?? null) ?? "null");
				} catch (error) {
					last = error;
				}
			}
			throw last;
		},
	};
	return { step: step as unknown as WorkflowStep, attempts };
}

describe("tries", () => {
	it("are PostHog's: three for a full refresh, nine otherwise, twenty for a source that resumes", () => {
		expect(attemptsFor(schema({ sync_type: "full_refresh" }), false)).toBe(3);
		expect(attemptsFor(schema({ sync_type: "append" }), false)).toBe(9);
		expect(attemptsFor(schema({ sync_type: "incremental" }), false)).toBe(9);
		expect(attemptsFor(schema({ sync_type: "full_refresh" }), true)).toBe(20);
	});
});

describe("a step", () => {
	it("keeps what it returns", async () => {
		const { step } = fakeStep();
		const steps = workflowSyncSteps(step, 9, () => false);
		expect(await steps.do("batch 0", async () => ({ rows: 3 }))).toEqual({ rows: 3 });
	});

	it("lets a non-retryable failure through three tries, then ends with it, its type kept", async () => {
		const { step, attempts } = fakeStep();
		const steps = workflowSyncSteps(step, 9, (error) => String(error).includes("Invalid API Key"));
		const thrown = await steps
			.do("batch 0", async () => {
				throw Object.assign(new Error("Invalid API Key provided"), { name: "AuthenticationError" });
			})
			.catch((error: unknown) => error);
		expect(attempts["batch 0"]).toBe(NON_RETRYABLE_ATTEMPTS);
		expect(thrown).toMatchObject({
			name: "AuthenticationError",
			message: "Invalid API Key provided",
		});
	});

	it("retries any other failure until the sync's tries run out", async () => {
		const { step, attempts } = fakeStep();
		const steps = workflowSyncSteps(step, 9, () => false);
		await steps
			.do("batch 0", async () => {
				throw new Error("Rate limited");
			})
			.catch(() => undefined);
		expect(attempts["batch 0"]).toBe(9);
	});
});
