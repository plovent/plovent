/**
 * The run's steps as Workflow steps: PostHog's retry policies
 * (`pipeline/entrypoint.py` at `6e7cc9f`), and its non-retryable errors
 * failing the run at once.
 */

import type { WorkflowStep } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { retryable } from "./run.ts";
import { S3Error } from "./s3.ts";
import { stepConfig, workflowSteps } from "./workflow.ts";

/** A Workflow's step, trying a callback until it returns or `tries` run out, then throwing what it last threw. */
function fakeStep(tries: number) {
	const attempts: number[] = [];
	const step = {
		do: async (
			_name: string,
			_config: unknown,
			run: (ctx: { attempt: number }) => Promise<unknown>,
		) => {
			let last: unknown;
			for (let attempt = 1; attempt <= tries; attempt++) {
				attempts.push(attempt);
				try {
					// A step's result is kept as JSON.
					return JSON.parse(JSON.stringify((await run({ attempt })) ?? null) ?? "null");
				} catch (error) {
					last = error;
				}
			}
			throw last;
		},
	};
	return { steps: workflowSteps(step as unknown as WorkflowStep), attempts };
}

describe("a run's steps as Workflow steps", () => {
	it("keeps what a step returns", async () => {
		const { steps } = fakeStep(3);
		expect(await steps.do("start", async () => ({ run: "r1" }))).toEqual({ run: "r1" });
		expect(await steps.do("log", async () => undefined)).toBeUndefined();
	});

	it("does not retry S3 refusing the request: the run fails at once, with its type", async () => {
		const { steps, attempts } = fakeStep(5);
		const refused = new S3Error(
			404,
			"NoSuchBucket",
			"CreateMultipartUpload",
			"The specified bucket does not exist",
		);
		const thrown = await steps
			.do("upload", async () => {
				throw refused;
			})
			.catch((error: unknown) => error as Error);
		expect(attempts).toEqual([1]);
		expect(thrown.name).toBe("ClientError");
		expect(thrown.message).toBe(refused.message);
		expect(retryable(thrown)).toBe(false);
	});

	it("retries S3 failing, and marks what still failed when the retries ran out", async () => {
		const { steps, attempts } = fakeStep(4);
		const thrown = await steps
			.do("upload", async () => {
				throw new S3Error(503, "SlowDown", "UploadPart", "Please reduce your request rate.");
			})
			.catch((error: unknown) => error as Error);
		expect(attempts).toEqual([1, 2, 3, 4]);
		expect(thrown.name).toBe("ClientError");
		expect(retryable(thrown)).toBe(true);
	});

	it("does not retry an integration gone", async () => {
		const { steps, attempts } = fakeStep(5);
		const gone = Object.assign(new Error("The batch export's integration is gone: give it one"), {
			name: "MissingIntegrationError",
		});
		const thrown = await steps
			.do("upload", async () => {
				throw gone;
			})
			.catch((error: unknown) => error as Error);
		expect(attempts).toEqual([1]);
		expect(thrown.name).toBe("MissingIntegrationError");
	});
});

describe("PostHog's retry policies", () => {
	const delayOf = (config: ReturnType<typeof stepConfig>, attempt: number) => {
		const delay = config.retries?.delay as (input: { ctx: { attempt: number } }) => string;
		return delay({ ctx: { attempt } });
	};

	it("backs staging off from a second to 10 minutes, the upload to an hour, the bookkeeping from 10 seconds to a minute", () => {
		const stage = stepConfig({ kind: "stage", interval: "hour" });
		const upload = stepConfig({ kind: "upload", interval: "hour" });
		const bookkeeping = stepConfig();
		expect([1, 2, 3, 10, 11, 20].map((attempt) => delayOf(stage, attempt))).toEqual([
			"1 seconds",
			"2 seconds",
			"4 seconds",
			"512 seconds",
			"600 seconds",
			"600 seconds",
		]);
		expect(delayOf(upload, 13)).toBe("3600 seconds");
		expect([1, 2, 3, 4].map((attempt) => delayOf(bookkeeping, attempt))).toEqual([
			"10 seconds",
			"20 seconds",
			"40 seconds",
			"60 seconds",
		]);
		expect(stage.retries?.limit).toBe(10_000);
	});

	it("gives each step its interval's timeout", () => {
		const timeouts = (["hour", "day", "week", "every 5 minutes", "every 15 minutes"] as const).map(
			(interval) => [
				stepConfig({ kind: "stage", interval }).timeout,
				stepConfig({ kind: "upload", interval }).timeout,
			],
		);
		expect(timeouts).toEqual([
			["2 hours", "6 hours"],
			["6 hours", "1 day"],
			["1 day", "3 days"],
			["20 minutes", "20 minutes"],
			["20 minutes", "20 minutes"],
		]);
		expect(stepConfig().timeout).toBe("5 minutes");
	});
});
