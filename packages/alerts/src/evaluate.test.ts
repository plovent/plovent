/**
 * PostHog's tests of how an alert's evaluation fails
 * (`products/alerts/backend/evaluation/test/test_dispatcher.py` at
 * `6e7cc9f`), and the cases of `posthog/temporal/tests/
 * test_alerts_activities.py`'s `TestEvaluateAlert` that sort an
 * evaluation's failure, on `evaluateAlert`. PostHog's dispatcher turns a
 * query its runner refuses into an extraction error, which disables the
 * alert, and leaves a remembered ClickHouse failure on the ordinary path;
 * here the question is asked as `/v0/query` answers it, and its failure is
 * the API's: a question it refuses as asked (400, 422, 501) disables the
 * alert with the reason, coded `invalid_configuration`; one it cannot answer
 * now (429, 5xx, or no answer at all) throws `QuestionUnanswered` for the
 * Workflow to try again, PostHog's transient ClickHouse errors.
 *
 * Left out: the AI detector's unavailability (`LLMDetectorUnavailableError`)
 * and a query killed by its own cancellation, rows of
 * `test_evaluate_reraises_ch_transient_error` with nothing of them here.
 * The rest of `evaluateAlert`'s sorting is Plovent's own, marked so.
 */

import { describe, expect, it } from "vitest";
import {
	type EvaluatedAlert,
	type EvaluatedInsight,
	evaluateAlert,
	QuestionUnanswered,
} from "./evaluate.ts";
import { ALERTS_NOT_SUPPORTED } from "./question.ts";

type Json = Record<string, unknown>;

/** A daily trend of pageviews, as an insight saves it. */
const DAY_TREND: Json = { v: 1, kind: "trend", series: [{ event: "$pageview" }] };

const alert = (fields: Partial<EvaluatedAlert> = {}): EvaluatedAlert => ({
	id: "alert-1",
	condition: { type: "absolute_value" },
	config: { type: "TrendsAlertConfig", series_index: 0 },
	threshold: { type: "absolute", bounds: { upper: 100 } },
	detector_config: null,
	evaluation_delay_intervals: 0,
	calculation_interval: "daily",
	...fields,
});

const insight = (question: Json = DAY_TREND): EvaluatedInsight => ({ id: 7, question });

/** The API's refusal, as `/v0/query` throws it. */
const refusal = (status: number, code: string, detail: string): Error =>
	Object.assign(new Error(detail), { status, body: { type: "invalid_request", code, detail } });

/** A daily trend's answer: a value a day from 2026-09-10, the last the day under way. */
const dayAnswer = (values: number[]) => ({
	kind: "trend",
	results: {
		periods: values.map((_, i) => `2026-09-${String(10 + i).padStart(2, "0")}T00:00:00Z`),
		series: [
			{
				series: 0,
				label: "$pageview",
				event: "$pageview",
				math: "total",
				values,
				total: values.reduce((sum, value) => sum + value, 0),
			},
		],
	},
	meta: {},
});

const evaluate = (
	evaluated: EvaluatedAlert,
	ask: (question: Json) => Promise<unknown>,
	saved: EvaluatedInsight = insight(),
) => evaluateAlert(evaluated, saved, ask, { timezone: "UTC" });

describe("test_dispatcher", () => {
	it.each([
		[
			"Funnels require at least two steps.-Funnels require at least two steps.",
			"Funnels require at least two steps.",
		],
		["detail1-Action ID 7 does not exist!", "Action ID 7 does not exist!"],
	])("test_a_rejected_insight_becomes_an_extraction_error[%s]", async (_id, detail) => {
		const outcome = await evaluate(alert(), async () => {
			throw refusal(400, "invalid_value", detail);
		});
		expect(outcome).toEqual({ kind: "disable", reason: detail, code: "invalid_configuration" });
	});

	it("test_a_breaker_replay_keeps_the_ordinary_failure_path", async () => {
		// The engine failed a sound question: tried again, then an errored check; never disabled.
		await expect(
			evaluate(alert(), async () => {
				throw refusal(502, "engine_failed", "Query read too many bytes.");
			}),
		).rejects.toThrow(QuestionUnanswered);
	});

	it("test_a_successful_extraction_passes_through", async () => {
		const outcome = await evaluate(alert(), async () => dayAnswer([50, 120, 30]));
		expect(outcome).toEqual({
			kind: "result",
			result: {
				value: 120,
				breaches: [
					"The insight value ($pageview) for previous day (120) is more than upper threshold (100)",
				],
			},
		});
	});
});

describe("TestEvaluateAlert", () => {
	it.each([
		// ClickHouse at capacity: the engine throttled.
		["error0", refusal(429, "throttled", "R2 SQL is throttling the account")],
		// The cluster's memory: the engine failed.
		["error1", refusal(502, "engine_failed", "R2 SQL failed: memory limit exceeded")],
		// A socket timing out, and the network: no answer at all.
		["error2", new Error("socket timed out")],
		["error3", new TypeError("fetch failed")],
	])("test_evaluate_reraises_ch_transient_error[%s]", async (_id, error) => {
		// Thrown, for the Workflow's step to retry: no outcome, so no check written.
		await expect(
			evaluate(alert(), async () => {
				throw error;
			}),
		).rejects.toThrow(QuestionUnanswered);
	});

	it("test_evaluate_records_error_when_the_query_ran_out_of_memory", async () => {
		// The question reads more than the deployment lets one read, and will again at every
		// check: here that is the configuration's (§6.7), and disables the alert with the reason,
		// where PostHog records an error.
		const outcome = await evaluate(alert(), async () => {
			throw refusal(422, "over_budget", "The question would read 12 GB, over the 10 GB limit");
		});
		expect(outcome).toEqual({
			kind: "disable",
			reason: "The question would read 12 GB, over the 10 GB limit",
			code: "invalid_configuration",
		});
	});

	it("test_evaluate_errored_when_permanent_exception", async () => {
		// An answer the evaluation cannot read at all errs the check, its stack kept, not retried.
		let asked = 0;
		const outcome = await evaluate(alert(), async () => {
			asked++;
			return { kind: "trend", results: null };
		});
		expect(asked).toBe(1);
		expect(outcome.kind).toBe("error");
		if (outcome.kind !== "error") return;
		expect(outcome.error.message).toBe("No results found for insight with alert id = alert-1");
		expect(outcome.error.traceback).toContain("No results found");
		expect(outcome.error).not.toHaveProperty("code");
	});
});

describe("evaluateAlert (Plovent's own)", () => {
	const never = async (): Promise<unknown> => {
		throw new Error("the question is never asked");
	};

	it("disables an alert whose config no longer fits, before asking anything, without a code", async () => {
		// PostHog's `prepare_alert`, whose disabled check shows its owner the generic sentence.
		const outcome = await evaluate(alert({ condition: { type: "bogus" } }), never);
		expect(outcome).toEqual({
			kind: "disable",
			reason: "Alert has invalid condition: {'type': 'bogus'}",
		});
	});

	it("disables an alert on an insight that cannot carry one", async () => {
		const outcome = await evaluate(
			alert(),
			never,
			insight({ v: 1, kind: "retention", target_entity: { event: "$pageview" } }),
		);
		expect(outcome).toEqual({ kind: "disable", reason: ALERTS_NOT_SUPPORTED });
	});

	it("errs, the alert staying enabled, where the deployment cannot answer the question", async () => {
		const outcome = await evaluate(alert(), async () => {
			throw refusal(404, "not_configured", "questions need R2 SQL");
		});
		expect(outcome).toEqual({ kind: "error", error: { message: "questions need R2 SQL" } });
	});

	it("disables where the question asks for what is not built", async () => {
		const outcome = await evaluate(alert(), async () => {
			throw refusal(501, "not_implemented", "SQL filters arrive with SQL");
		});
		expect(outcome).toEqual({
			kind: "disable",
			reason: "SQL filters arrive with SQL",
			code: "invalid_configuration",
		});
	});

	it("asks the saved question over the trailing intervals it reads, never compared", async () => {
		const asked: Json[] = [];
		await evaluate(
			alert(),
			async (question) => {
				asked.push(question);
				return dayAnswer([1, 2, 3]);
			},
			insight({ ...DAY_TREND, window: { from: "-30d" }, compare: true, compare_to: "-1w" }),
		);
		expect(asked).toEqual([{ ...DAY_TREND, window: { from: "-2d" }, dedupe: true }]);
	});

	it("asks three intervals for a change, and records a change from nothing as no value", async () => {
		const asked: Json[] = [];
		const outcome = await evaluate(
			alert({
				condition: { type: "relative_increase" },
				threshold: { type: "percentage", bounds: { upper: 0.2 } },
			}),
			async (question) => {
				asked.push(question);
				return dayAnswer([3, 0, 5, 1]);
			},
		);
		expect(asked[0]?.window).toEqual({ from: "-3d" });
		expect(outcome).toEqual({
			kind: "result",
			result: {
				value: null,
				breaches: [
					"The insight value ($pageview) for previous day (inf%) increased more than upper threshold (20.00%)",
				],
			},
		});
	});

	it("asks a detector's history, and scores the last complete interval", async () => {
		const asked: Json[] = [];
		const outcome = await evaluate(
			alert({
				detector_config: { type: "zscore", threshold: 0.95, window: 30, preprocessing: null },
			}),
			async (question) => {
				asked.push(question);
				// 31 days of 10, then a spike, then the day under way.
				return dayAnswer([...Array.from({ length: 31 }, () => 10), 100, 10]);
			},
		);
		// Its 31 samples, and the day under way, dropped before scoring.
		expect(asked[0]?.window).toEqual({ from: "-32d" });
		expect(outcome.kind).toBe("result");
		if (outcome.kind !== "result") return;
		expect(outcome.result.value).toBe(100);
		expect(outcome.result.breaches).toEqual([
			"Anomaly detected in $pageview: value 100.00 (anomaly probability: 100%) using zscore detector",
		]);
	});
});
