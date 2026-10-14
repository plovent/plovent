/**
 * The queue's consumer (API.md §5.43), held to PostHog's tests of the run
 * workflow at `019dfc5109` (`posthog/temporal/ai_observability/
 * test_run_evaluation.py`): a user's error turns the evaluation off and
 * emits nothing, telling the project only where this run turned it off
 * (`test_terminal_user_error_disables_emails_without_emitting_evaluation_event`,
 * `…_does_not_email_when_evaluation_was_already_disabled`,
 * `test_disable_evaluation_activity`), a success turns nothing off
 * (`test_successful_execution_does_not_disable_evaluation`), a local run
 * emits once (`TestRunLocalEvaluationActivity`), a backfilled verdict sits
 * at its generation's time, a rate limit is tried again after its
 * `Retry-After` without turning anything off
 * (`test_custom_provider_rate_limit_retries_without_disabling_the_evaluation`).
 * The runners are stubbed here: each is held to its own tests (`judge`,
 * `hog`, `sentiment`).
 *
 * PostHog emails the evaluation's members; here the project's internal
 * destinations hear `$ai_evaluation_auto_disabled`. Temporal's replay,
 * patches and activity plumbing have no counterpart and are left out, as
 * is `test_a_missing_generation_gets_two_retries_before_it_fails_the_run`:
 * PostHog retries a generation not yet copied to its `ai_events` table,
 * where here the generation travels in the message, or in R2 until it is
 * judged.
 *
 * Plovent's own, marked so: the daily cap, a run whose evaluation is gone,
 * off or retargeted, a trace or session unit handed to its Workflow once, a
 * generation read back from R2, a key's last use recorded once a batch,
 * and a message settled once.
 */

import { MemoryFlagStore } from "@plovent/flags";
import { describe, expect, it } from "vitest";
import {
	consumeEvaluations,
	type EvaluationConsumerDeps,
	type EvaluationRunners,
	type QueuedRun,
	retryDelaySeconds,
} from "./consumer.ts";
import { MAX_STATUS_REASON_DETAIL_LENGTH, truncateErrorDetail } from "./errors.ts";
import type { EvaluationEvent } from "./event.ts";
import { RetryableRateLimitError } from "./models/errors.ts";
import { NonRetryableRunError } from "./runerror.ts";
import type {
	EvaluationResult,
	EvaluationRunMessage,
	GenerationEvent,
	StoredEvaluation,
	UnitParams,
} from "./types.ts";

const NOW = Date.parse("2026-10-04T12:00:00Z");
const PROJECT = "proj-1";

function evaluation(fields: Partial<StoredEvaluation> = {}): StoredEvaluation {
	return {
		id: "eval-1",
		name: "Hog eval",
		description: "",
		directory_id: null,
		enabled: true,
		status: "active",
		status_reason: null,
		status_reason_detail: null,
		evaluation_type: "hog",
		evaluation_config: { source: "return true", bytecode: [] },
		output_type: "boolean",
		output_config: {},
		conditions: [{ id: "c1", rollout_percentage: 100, properties: [] }],
		target: "generation",
		target_config: {},
		model_configuration: null,
		created_at: NOW - 1000,
		updated_at: NOW - 1000,
		created_by: null,
		deleted: false,
		...fields,
	};
}

/** PostHog's `create_mock_event_data`. */
function generation(fields: Partial<GenerationEvent> = {}): GenerationEvent {
	return {
		uuid: "gen-1",
		event: "$ai_generation",
		distinct_id: "user-1",
		timestamp: "2026-10-04T11:59:00.000Z",
		properties: {
			$ai_trace_id: "trace-1",
			$ai_input: [{ role: "user", content: "What is 2+2?" }],
			$ai_output_choices: [{ role: "assistant", content: "4" }],
		},
		...fields,
	};
}

function runMessage(fields: Partial<EvaluationRunMessage> = {}): EvaluationRunMessage {
	return {
		kind: "evaluation_run",
		project: PROJECT,
		evaluation: "eval-1",
		target: "generation",
		event: generation(),
		trace_id: "trace-1",
		ai_session_id: null,
		session_id: null,
		condition_id: "c1",
		...fields,
	};
}

interface Delivered extends QueuedRun {
	outcome: "pending" | "acked" | { retried: number | undefined };
}

function delivered(body: unknown, attempts = 1): Delivered {
	const message: Delivered = {
		body,
		attempts,
		outcome: "pending",
		ack() {
			message.outcome = "acked";
		},
		retry(options) {
			message.outcome = { retried: options?.delaySeconds };
		},
	};
	return message;
}

const PASS: EvaluationResult = {
	result_type: "boolean",
	verdict: true,
	reasoning: "Correct",
	allows_na: false,
};

const HOG_ERROR: EvaluationResult = {
	result_type: "boolean",
	verdict: false,
	reasoning: "Must return boolean, got int: 42",
	allows_na: false,
	skipped: true,
	skip_reason: "hog_error",
	terminal_user_error: true,
	status_reason: "hog_error",
};

async function project(evaluations: StoredEvaluation[] = [evaluation()]) {
	const store = new MemoryFlagStore();
	for (const one of evaluations) await store.putEvaluationDoc("evaluation", { ...one });
	const captured: EvaluationEvent[] = [];
	const internal: { project: string; event: string; properties: Record<string, unknown> }[] = [];
	const started: { id: string; params: UnitParams }[] = [];
	const forgotten: string[] = [];
	const r2 = new Map<string, string>();
	let runners: EvaluationRunners = {
		judge: async () => PASS,
		hog: async () => PASS,
		sentiment: async () => PASS,
	};
	const deps: EvaluationConsumerDeps = {
		definitions: async () => (await store.list()).evaluations,
		store: () => store,
		forget: async (p) => void forgotten.push(p),
		runners: {
			judge: (...args) => runners.judge(...args),
			hog: (...args) => runners.hog(...args),
			sentiment: (...args) => runners.sentiment(...args),
		},
		dailyRuns: 10_000,
		spilled: {
			get: async (key) => r2.get(key) ?? null,
			delete: async (key) => void r2.delete(key),
		},
		capture: async (_p, events) => void captured.push(...events),
		internal: async (p, event) =>
			void internal.push({ project: p, event: event.event, properties: event.properties }),
		units: {
			createBatch: async (batch) => {
				const fresh = batch.filter((item) => !started.some((s) => s.id === item.id));
				started.push(...fresh);
				return fresh;
			},
		},
		now: () => NOW,
	};
	const run = (...messages: Delivered[]) => consumeEvaluations(messages, deps);
	return {
		store,
		deps,
		captured,
		internal,
		started,
		forgotten,
		r2,
		run,
		setRunners: (next: Partial<EvaluationRunners>) => {
			runners = { ...runners, ...next };
		},
		kept: async (id = "eval-1") =>
			(await store.evaluationDoc("evaluation", id)) as unknown as StoredEvaluation,
	};
}

describe("TestRunEvaluationWorkflow", () => {
	it("test_terminal_user_error_disables_emails_without_emitting_evaluation_event", async () => {
		const p = await project();
		p.setRunners({ hog: async () => HOG_ERROR });
		const message = delivered(runMessage());
		await p.run(message);
		expect(message.outcome).toBe("acked");
		// No $ai_evaluation: terminal user errors must not emit one.
		expect(p.captured).toEqual([]);
		const kept = await p.kept();
		expect(kept.enabled).toBe(false);
		expect(kept.status).toBe("error");
		expect(kept.status_reason).toBe("hog_error");
		expect(kept.status_reason_detail).toBe("Must return boolean, got int: 42");
		// Where PostHog emails, the project's internal destinations hear it.
		expect(p.internal).toEqual([
			{
				project: PROJECT,
				event: "$ai_evaluation_auto_disabled",
				properties: {
					evaluation_id: "eval-1",
					evaluation_name: "Hog eval",
					status_reason: "hog_error",
					reason:
						"The Hog evaluation code failed. Fix the code before re-enabling this evaluation.",
					disabled_at: new Date(NOW).toISOString(),
				},
			},
		]);
		expect(p.forgotten).toEqual([PROJECT]);
	});

	it("test_terminal_user_error_does_not_email_when_evaluation_was_already_disabled", async () => {
		// Disabled by an earlier run, but still in this location's copy: its runs keep failing.
		const p = await project();
		p.setRunners({ hog: async () => HOG_ERROR });
		await p.run(delivered(runMessage()));
		const definitions = await p.deps.definitions(PROJECT, NOW);
		p.deps.definitions = async () => ({
			...(definitions ?? { keys: [], config: null }),
			evaluations: [{ ...evaluation(), updated_at: NOW - 1000 }],
		});
		p.internal.length = 0;
		await p.run(delivered(runMessage()));
		expect(p.internal).toEqual([]);
		expect(p.captured).toEqual([]);
	});

	it.each([
		["active", true],
		["paused", false],
	] as const)("test_disable_evaluation_activity[%s]", async (initialStatus, expectedDisabled) => {
		const { disableEvaluation } = await import("./consumer.ts");
		const p = await project([evaluation({ status: initialStatus, enabled: expectedDisabled })]);
		const disabled = await disableEvaluation(
			p.store,
			"eval-1",
			"hog_error",
			"Must return boolean, got int: 42",
			NOW,
		);
		const kept = await p.kept();
		expect(disabled).toBe(expectedDisabled);
		expect(kept.enabled).toBe(false);
		expect(kept.status).toBe("error");
		expect(kept.status_reason).toBe("hog_error");
		expect(kept.status_reason_detail).toBe("Must return boolean, got int: 42");
		const again = await disableEvaluation(
			p.store,
			"eval-1",
			"hog_error",
			"Must return boolean, got int: 42",
			NOW,
		);
		expect(again).toBe(false);
	});

	it("test_successful_execution_does_not_disable_evaluation", async () => {
		const p = await project([evaluation({ evaluation_type: "llm_judge" })]);
		await p.run(delivered(runMessage()));
		expect((await p.kept()).enabled).toBe(true);
		expect(p.captured).toHaveLength(1);
		expect(p.captured[0]?.properties.$ai_evaluation_result).toBe(true);
	});

	it("test_custom_provider_rate_limit_retries_without_disabling_the_evaluation", async () => {
		const p = await project([evaluation({ evaluation_type: "llm_judge" })]);
		p.setRunners({
			judge: async () => {
				throw new RetryableRateLimitError("slow down", "7", NOW);
			},
		});
		const message = delivered(runMessage());
		await p.run(message);
		expect(message.outcome).toEqual({ retried: 7 });
		expect((await p.kept()).enabled).toBe(true);
		expect(p.captured).toEqual([]);
	});
});

describe("TestRunLocalEvaluationActivity", () => {
	it("test_hog_eval_executes_and_emits_in_one_activity", async () => {
		const p = await project();
		const message = delivered(runMessage());
		await p.run(message);
		expect(message.outcome).toBe("acked");
		expect(p.captured).toHaveLength(1);
		expect(p.captured[0]).toMatchObject({
			event: "$ai_evaluation",
			distinct_id: "user-1",
			timestamp: new Date(NOW).toISOString(),
		});
		expect(p.captured[0]?.properties).toMatchObject({
			$ai_evaluation_id: "eval-1",
			$ai_evaluation_runtime: "hog",
			$ai_target_event_id: "gen-1",
			$ai_trace_id: "trace-1",
		});
	});

	it("test_terminal_hog_error_returns_without_emitting", async () => {
		const p = await project();
		p.setRunners({ hog: async () => HOG_ERROR });
		await p.run(delivered(runMessage()));
		expect(p.captured).toEqual([]);
	});

	it("test_backfilled_hog_eval_is_stamped_at_the_source_event", async () => {
		const p = await project();
		await p.run(delivered(runMessage({ backfill_id: "bf-1" })));
		const [emitted] = p.captured;
		expect(emitted?.properties.$ai_evaluation_trigger).toBe("backfill");
		expect(emitted?.properties.$ai_evaluation_backfill_id).toBe("bf-1");
		// Inside the generation's second, not at the run's time.
		expect(Date.parse(emitted?.timestamp ?? "")).toBeGreaterThanOrEqual(
			Date.parse("2026-10-04T11:59:00.000Z"),
		);
		expect(Date.parse(emitted?.timestamp ?? "")).toBeLessThan(
			Date.parse("2026-10-04T11:59:01.000Z"),
		);
	});

	it("test_sentiment_without_user_messages_emits_skipped_event", async () => {
		const p = await project([
			evaluation({ evaluation_type: "sentiment", output_type: "sentiment" }),
		]);
		p.setRunners({
			sentiment: async () => ({
				result_type: "sentiment",
				reasoning: "No user messages found; sentiment evaluation skipped.",
				skipped: true,
				skip_reason: "no_user_messages",
			}),
		});
		await p.run(delivered(runMessage()));
		expect(p.captured[0]?.properties).toMatchObject({
			$ai_evaluation_skipped: true,
			$ai_evaluation_skip_reason: "no_user_messages",
		});
	});

	it("test_emit_failure_raises_the_typed_error", async () => {
		// The event did not land: the run is tried again, and its uuid counts it once.
		const p = await project();
		p.deps.capture = async () => {
			throw new Error("the stream refused the batch");
		};
		const message = delivered(runMessage());
		await p.run(message);
		expect(message.outcome).toEqual({ retried: retryDelaySeconds(1) });
	});

	it("test_emit_event_uuid_is_stable_across_activity_attempts", async () => {
		const p = await project();
		await p.run(delivered(runMessage()));
		await p.run(delivered(runMessage(), 2));
		expect(p.captured).toHaveLength(2);
		expect(p.captured[0]?.uuid).toBe(p.captured[1]?.uuid);
	});
});

describe("plovent: the queue", () => {
	it("tries a failed run again from 10 s, doubling to 60 s, three attempts in all", async () => {
		expect([1, 2, 3, 4, 5].map(retryDelaySeconds)).toEqual([10, 20, 40, 60, 60]);
		const p = await project();
		p.setRunners({
			hog: async () => {
				throw new Error("connection reset");
			},
		});
		const first = delivered(runMessage(), 1);
		const second = delivered(runMessage(), 2);
		const last = delivered(runMessage(), 3);
		await p.run(first, second, last);
		expect(first.outcome).toEqual({ retried: 10 });
		expect(second.outcome).toEqual({ retried: 20 });
		expect(last.outcome).toBe("acked");
	});

	it("drops a run that cannot succeed at once, with no event", async () => {
		const p = await project();
		p.setRunners({
			hog: async () => {
				throw new NonRetryableRunError("Unsupported output type: sentiment");
			},
		});
		const message = delivered(runMessage());
		await p.run(message);
		expect(message.outcome).toBe("acked");
		expect(p.captured).toEqual([]);
	});

	it("drops a generation gone from R2 at once: no retry brings it back", async () => {
		const p = await project();
		const { event: _event, ...rest } = runMessage();
		const message = delivered({ ...rest, spilled: "evaluations/spill/proj-1/missing.json" });
		await p.run(message);
		expect(message.outcome).toBe("acked");
		expect(p.captured).toEqual([]);
	});

	it("drops a run whose evaluation is gone, off, or now aimed at another unit", async () => {
		const p = await project([
			evaluation({ id: "off", enabled: false, status: "paused" }),
			evaluation({ id: "trace", target: "trace" }),
		]);
		const gone = delivered(runMessage({ evaluation: "gone" }));
		const off = delivered(runMessage({ evaluation: "off" }));
		const retargeted = delivered(runMessage({ evaluation: "trace" }));
		await p.run(gone, off, retargeted);
		for (const message of [gone, off, retargeted]) expect(message.outcome).toBe("acked");
		expect(p.captured).toEqual([]);
	});

	it("admits judged runs to the daily cap and counts those past it; Hog is not counted", async () => {
		const p = await project([
			evaluation({ id: "judge", evaluation_type: "llm_judge" }),
			evaluation({ id: "hog" }),
		]);
		p.deps.dailyRuns = 2;
		const judged = [1, 2, 3].map((n) =>
			delivered(runMessage({ evaluation: "judge", event: generation({ uuid: `gen-${n}` }) })),
		);
		const hog = [1, 2, 3].map((n) =>
			delivered(runMessage({ evaluation: "hog", event: generation({ uuid: `gen-${n}` }) })),
		);
		await p.run(...judged, ...hog);
		const runs = p.captured.map((event) => event.properties.$ai_evaluation_id);
		expect(runs.filter((id) => id === "judge")).toHaveLength(2);
		expect(runs.filter((id) => id === "hog")).toHaveLength(3);
		// The one past the cap is not tried again.
		for (const message of [...judged, ...hog]) expect(message.outcome).toBe("acked");
		expect(await p.store.admitEvaluationRuns("2026-10-04", 0, 2)).toEqual({
			admitted: 0,
			runs: 2,
			capped: 1,
		});
	});

	it("hands a trace or session unit to its Workflow, once however many generations match", async () => {
		const p = await project([evaluation({ target: "trace", target_config: {} })]);
		const settle = { strategy: "fixed_window", window_seconds: 1800 } as const;
		const first = delivered(
			runMessage({ target: "trace", settle, event: generation({ properties: {} }) }),
		);
		const second = delivered(
			runMessage({ target: "trace", settle, event: generation({ uuid: "gen-2", properties: {} }) }),
		);
		await p.run(first, second);
		expect(first.outcome).toBe("acked");
		expect(second.outcome).toBe("acked");
		expect(p.started).toHaveLength(1);
		expect(p.started[0]?.params).toMatchObject({
			project: PROJECT,
			evaluation: "eval-1",
			target: "trace",
			unit: "trace-1",
			distinct_id: "user-1",
			first_seen: Date.parse("2026-10-04T11:59:00.000Z"),
			settle,
		});
		expect(p.captured).toEqual([]);
	});

	it("reads a generation too big to queue back from R2, then deletes it", async () => {
		const p = await project();
		p.r2.set("evaluations/spill/proj-1/gen-1-eval-1.json", JSON.stringify(generation()));
		const { event: _event, ...rest } = runMessage();
		await p.run(delivered({ ...rest, spilled: "evaluations/spill/proj-1/gen-1-eval-1.json" }));
		expect(p.captured).toHaveLength(1);
		expect(p.r2.size).toBe(0);
	});

	it("records a key's last use once a batch", async () => {
		const p = await project([evaluation({ evaluation_type: "llm_judge" })]);
		await p.store.putEvaluationDoc("llm_provider_key", {
			id: "key-1",
			updated_at: NOW - 5000,
			last_used_at: null,
			state: "ok",
		});
		p.setRunners({
			judge: async (_evaluation, _event, context) => {
				context.keyUsed("key-1");
				return PASS;
			},
		});
		await p.run(
			delivered(runMessage()),
			delivered(runMessage({ event: generation({ uuid: "gen-2" }) })),
		);
		expect((await p.store.evaluationDoc("llm_provider_key", "key-1"))?.last_used_at).toBe(NOW);
	});

	it("keeps a provider's error on its key cut as a status reason's detail is (plovent's own)", async () => {
		const { applyTerminalError } = await import("./consumer.ts");
		const p = await project([evaluation({ evaluation_type: "llm_judge" })]);
		await p.store.putEvaluationDoc("llm_provider_key", {
			id: "key-1",
			updated_at: NOW - 5000,
			state: "ok",
			error_message: null,
		});
		// The provider's answer, 3 MB of it: past what the key's one row holds.
		const said = `Incorrect API key provided: ${"k".repeat(3_000_000)}`;
		await applyTerminalError(
			await p.kept(),
			{
				result_type: "boolean",
				reasoning: said,
				allows_na: false,
				skipped: true,
				skip_reason: "invalid_provider_key",
				terminal_user_error: true,
				status_reason: "provider_key_invalid",
				is_byok: true,
				key_id: "key-1",
				provider_key_state: "invalid",
			},
			p.store,
			{},
			PROJECT,
			NOW,
		);
		const key = await p.store.evaluationDoc("llm_provider_key", "key-1");
		expect(key?.state).toBe("invalid");
		expect(key?.error_message).toBe(truncateErrorDetail(said));
		expect(String(key?.error_message)).toHaveLength(MAX_STATUS_REASON_DETAIL_LENGTH);
	});

	it("tells the internal destinations when the deployment's own model is not found (plovent's own)", async () => {
		const p = await project([
			evaluation({
				name: "Judge",
				evaluation_type: "llm_judge",
				evaluation_config: { prompt: "Is it right?" },
				model_configuration: { provider: "workers_ai", model: "@cf/nope", provider_key_id: null },
			}),
		]);
		p.setRunners({
			judge: async () => ({
				result_type: "boolean",
				reasoning: "Model not found",
				allows_na: false,
				skipped: true,
				skip_reason: "model_not_found",
				terminal_user_error: true,
				status_reason: "model_not_found",
				is_byok: false,
				key_type: "workers_ai",
			}),
		});
		await p.run(delivered(runMessage()));
		expect((await p.kept()).status_reason).toBe("model_not_found");
		expect(p.internal.map((told) => [told.event, told.properties.status_reason])).toEqual([
			["$ai_evaluation_auto_disabled", "model_not_found"],
		]);
	});

	it("keeps the reason of an evaluation already in error, and turns nothing off again", async () => {
		const { disableEvaluation } = await import("./consumer.ts");
		const p = await project([
			evaluation({
				enabled: false,
				status: "error",
				status_reason: "provider_key_deleted",
				status_reason_detail: null,
			}),
		]);
		expect(await disableEvaluation(p.store, "eval-1", "hog_error", "boom", NOW)).toBe(false);
		const kept = await p.kept();
		expect(kept.status_reason).toBe("provider_key_deleted");
		expect(kept.updated_at).toBe(NOW - 1000);
	});

	it("leaves a message already acknowledged alone when the batch fails after it", async () => {
		const p = await project([evaluation({ id: "trace", target: "trace" }), evaluation()]);
		p.deps.store = () => ({
			evaluationDoc: (kind, id) => p.store.evaluationDoc(kind, id),
			putEvaluationDoc: (kind, doc, write) => p.store.putEvaluationDoc(kind, doc, write),
			admitEvaluationRuns: async () => {
				throw new Error("flags object unreachable");
			},
		});
		const settle = { strategy: "fixed_window", window_seconds: 1800 } as const;
		const unit = delivered(
			runMessage({
				evaluation: "trace",
				target: "trace",
				settle,
				event: generation({ properties: {} }),
			}),
		);
		const judged = delivered(runMessage({ evaluation: "eval-1" }));
		p.deps.definitions = async () => ({
			evaluations: [
				{ ...evaluation({ id: "trace", target: "trace" }) },
				{ ...evaluation({ evaluation_type: "llm_judge" }) },
			],
			keys: [],
			config: null,
		});
		await p.run(unit, judged);
		expect(unit.outcome).toBe("acked");
		expect(judged.outcome).toEqual({ retried: 10 });
	});

	it("drops what is not an evaluation run, and settles each message once", async () => {
		const p = await project();
		const stranger = delivered({ kind: "invocation", project: PROJECT });
		await p.run(stranger);
		expect(stranger.outcome).toBe("acked");
		// A project whose definitions cannot be read: every message tried again, none twice settled.
		p.deps.definitions = async () => {
			throw new Error("flags object unreachable");
		};
		const message = delivered(runMessage());
		await p.run(message);
		expect(message.outcome).toEqual({ retried: 10 });
	});
});
