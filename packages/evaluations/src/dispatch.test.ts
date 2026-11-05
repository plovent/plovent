/**
 * Sampling generations at ingest (`dispatch.ts`), held to PostHog's tests of
 * its evaluation scheduler at `019dfc5109`:
 * `nodejs/src/ai-observability/evaluation-scheduler/evaluation-scheduler.test.ts`,
 * 41 of its 45 cases, and of
 * `nodejs/src/ai-observability/services/temporal.service.test.ts` the 8 of its
 * 31 that are not Temporal's client, `resolveSettleConfig`'s 6 and
 * `workflowSafeId`'s 2 (here `unitInstanceId`'s). Each test is named after
 * PostHog's, under its `describe`s; a parameterized one's rows take their
 * title from their values, as PostHog's do.
 *
 * Asserted as PostHog asserts, over the `Event` rows ingest stores rather than
 * Kafka messages. What PostHog's `eachBatchEvaluationScheduler` starts as a
 * workflow is a message on a fake queue, through `evaluationDispatcher`: its
 * `startEvaluationRunWorkflow` is a generation's run, its
 * `startAggregateEvaluationWorkflow` a trace's or a session's. Its `execHog`
 * mock is a spy on `@plovent/hog`'s `exec` that lets the VM run, so the
 * hand-written bytecode PostHog's tests pass returns what they say it does.
 * Where Plovent differs by design:
 * - A batch is one project's: ingest dispatches each project's stored events
 *   with its id, so `groupEventsByTeam`'s grouping is that call, and its test
 *   holds each project's generations to that project's evaluations.
 * - A condition reads a destination's filter globals, a superset of the
 *   scheduler's: the person is `{id, properties}`, and the properties are as
 *   the SDK sent them, with `$session_id` and `$groups` put back from the
 *   columns ingest keeps them in.
 * - The definitions copy is one read where PostHog makes two, so
 *   `unwrapOrLog`'s fallback is the dispatcher's: a failed read is logged,
 *   its reason as text, and matches nothing. Its three tests are that.
 * - Ingest reads no provider key. PostHog's gate is off in its config
 *   (`LLMA_EVAL_SCHEDULER_PROVIDER_KEY_GATING: false`), so a judge with no
 *   key, a sentiment evaluation and a judge whose key cannot be read are all
 *   queued, and the consumer finds the key's state when it judges.
 * - Taggers are not built; the matcher's tests of them run with an object of
 *   a tagger's shape, which is what its `Matchable` contract is about.
 * - A Workflow instance id is at most 100 characters of `[A-Za-z0-9_-]`, so
 *   `unitInstanceId` hashes a unit id that would break either rule, where
 *   PostHog's `workflowSafeId` hashes one past 128 characters.
 *
 * Left out:
 * - Kafka: `filterAndParseMessages`' "handles malformed JSON gracefully" and
 *   "filters out messages without llma header". The dispatcher is handed
 *   parsed, stored rows, and keeps generations by name, which is what is
 *   left of that describe's first test.
 * - The provider key gate closing, off in PostHog's config and not built:
 *   "does not start evaluation workflows when the configured provider key is
 *   not ok" and "does not start tagger workflows when the configured provider
 *   key is not ok".
 * - `temporal.service.test.ts`' other 23: the Temporal client's connection,
 *   TLS and codec, its workflow ids, arguments and failures, which a queued
 *   message replaces.
 *
 * Plovent's own, in the last `describe`: the md5 bucket pinned to values
 * computed apart, the first set winning, a trace sampled whole and a
 * generation alone, a session target needing its trace id, what a run
 * carries, conditions as destinations' compiler makes them, only `true`
 * matching, evaluations enabled and not deleted, runs from generations alone,
 * a failing evaluation kept from the others, the R2 spill and the batching
 * (both measured in UTF-8 bytes), an event the batch did not store never
 * matched (through ingest's own `ingest()`), and unit instance ids Workflows
 * takes.
 */

import { createHash, randomUUID } from "node:crypto";
import { compileFilters, type FilterContext, wireProperties } from "@plovent/destinations";
import { exec } from "@plovent/hog";
import type { Event } from "@plovent/schema";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ingest } from "../../ingest/src/pipeline.ts";
import type { IngestDeps, PersonOutcome } from "../../ingest/src/ports.ts";
import {
	checkConditionMatch,
	checkRolloutPercentage,
	conditionGlobals,
	type EvaluationDispatchDeps,
	evaluationDispatcher,
	extractEvaluationContext,
	matchGenerations,
	resolveSettleConfig,
	sendRuns,
	shouldTriggerEvaluation,
	unitInstanceId,
} from "./dispatch.ts";
import type { ConditionSet, EvaluationRunMessage, StoredEvaluation } from "./types.ts";

// PostHog's tests mock `execHog`; this spies on the VM's `exec` and lets it run.
vi.mock("@plovent/hog", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@plovent/hog")>();
	return { ...actual, exec: vi.fn(actual.exec) };
});

const mockExecHog = vi.mocked(exec);

const NOW = Date.UTC(2026, 9, 4, 12);
/** PostHog's tests' `teamId`. */
const PROJECT = "1";
const FILTERS: FilterContext = { actions: new Map() };

/** PostHog's `createAiGenerationEvent`, as the row ingest stores. */
function createAiGenerationEvent(data: Partial<Event> = {}): Event {
	return {
		event_id: randomUUID(),
		project_id: PROJECT,
		event: "$ai_generation",
		timestamp: NOW - 1000,
		ingested_at: NOW,
		distinct_id: "distinct_id_1",
		person_id: "0199a3c1-0000-7000-8000-0000000000aa",
		person_key: "8000000000aa0000",
		session_id: null,
		window_id: null,
		properties: JSON.stringify({
			$ai_model: "gpt-4",
			$ai_input: ["test input"],
			$ai_output_choices: ["test output"],
		}),
		person_properties: "{}",
		person_created_at: NOW - 60_000,
		person_mode: "full",
		groups: "{}",
		elements_chain: null,
		lib: null,
		lib_version: null,
		url: null,
		host: null,
		pathname: null,
		referrer: null,
		country: null,
		region: null,
		city: null,
		browser: null,
		os: null,
		device_type: null,
		referring_domain: null,
		utm_source: null,
		utm_medium: null,
		utm_campaign: null,
		utm_term: null,
		utm_content: null,
		decision_id: null,
		sample_interval: null,
		...data,
	};
}

/** PostHog's `createEvaluation`: enabled unless said, with one condition set that has no bytecode. */
function createEvaluation(evaluation: Partial<StoredEvaluation> = {}): StoredEvaluation {
	const enabled = evaluation.enabled ?? true;
	return {
		id: randomUUID(),
		name: "Test Evaluation",
		description: "",
		directory_id: null,
		enabled,
		status: enabled ? "active" : "paused",
		status_reason: null,
		status_reason_detail: null,
		evaluation_type: "llm_judge",
		evaluation_config: { prompt: "Test prompt" },
		output_type: "boolean",
		output_config: {},
		conditions: [{ id: "condition-1", rollout_percentage: 100, properties: [] }],
		target: "generation",
		target_config: {},
		model_configuration: null,
		created_at: NOW,
		updated_at: NOW,
		created_by: null,
		deleted: false,
		...evaluation,
	};
}

/** PostHog's `createEvaluationCondition`. */
function createEvaluationCondition(overrides: Partial<ConditionSet> = {}): ConditionSet {
	return {
		id: `condition-${randomUUID()}`,
		rollout_percentage: 100,
		properties: [],
		...overrides,
	};
}

/** A condition set compiled as the API compiles one: its properties, by destinations' filter compiler. */
function compiledCondition(
	properties: unknown[],
	overrides: Partial<ConditionSet> = {},
): ConditionSet {
	const compiled = compileFilters({ properties }, FILTERS);
	return createEvaluationCondition({
		properties,
		bytecode: compiled.bytecode ?? null,
		bytecode_error: compiled.bytecode_error ?? null,
		...overrides,
	});
}

/** A tagger, as PostHog's `createTagger` makes one: not built here, but `Matchable`. */
interface Tagger {
	id: string;
	team_id: number;
	name: string;
	enabled: boolean;
	tagger_type: string;
	tagger_config: { prompt: string; tags: { name: string }[]; min_tags: number; max_tags: number };
	conditions: ConditionSet[];
}

function createTagger(tagger: Partial<Tagger> = {}): Tagger {
	return {
		id: randomUUID(),
		team_id: 1,
		name: "Test Tagger",
		enabled: tagger.enabled ?? true,
		tagger_type: "llm",
		tagger_config: {
			prompt: "Tag this",
			tags: [{ name: "billing" }, { name: "analytics" }],
			min_tags: 0,
			max_tags: 2,
		},
		conditions: [{ id: "condition-1", rollout_percentage: 100, properties: [] }],
		...tagger,
	};
}

/** The globals a stored generation's conditions read. */
const globalsOf = (event: Event) => conditionGlobals(PROJECT, event);

/**
 * PostHog's `eachBatchEvaluationScheduler`, with a fake queue: one batch of
 * stored events dispatched, and what was queued once the work handed to
 * `waitUntil` was done.
 */
async function eachBatchEvaluationScheduler(
	events: Event[],
	evaluations: unknown[],
	overrides: Partial<EvaluationDispatchDeps> = {},
) {
	const batches: EvaluationRunMessage[][] = [];
	const waiting: Promise<unknown>[] = [];
	const definitions = vi.fn<EvaluationDispatchDeps["definitions"]>(async () => ({
		evaluations: { evaluations, keys: [], config: null },
		groupTypes: {},
	}));
	evaluationDispatcher({
		definitions,
		send: async (messages) => void batches.push(messages),
		waitUntil: (promise) => void waiting.push(promise),
		now: () => NOW,
		...overrides,
	}).dispatch(PROJECT, events);
	await Promise.all(waiting);
	return { queued: batches.flat(), batches, definitions };
}

/** What PostHog starts with `startAggregateEvaluationWorkflow`: a trace's or a session's runs. */
const aggregateRuns = (runs: EvaluationRunMessage[]) =>
	runs.filter((run) => run.target !== "generation");
/** And with `startEvaluationRunWorkflow`: a generation's. */
const generationRuns = (runs: EvaluationRunMessage[]) =>
	runs.filter((run) => run.target === "generation");

describe("Evaluation Scheduler", () => {
	afterEach(() => {
		vi.clearAllMocks();
	});

	describe("filterAndParseMessages", () => {
		it("filters messages by productTrack header and parses JSON", () => {
			// No header and no parsing here: what is left is that only generations start runs.
			const evaluation = createEvaluation({
				conditions: [createEvaluationCondition({ bytecode: ["_H", 1, 32, true] })],
			});
			const result = matchGenerations(
				PROJECT,
				[
					createAiGenerationEvent(),
					createAiGenerationEvent({ event: "$pageview", properties: "{}" }),
					createAiGenerationEvent(),
				],
				[evaluation],
			);

			expect(result).toHaveLength(2);
			for (const run of result) expect(run.event?.event).toContain("$ai");
		});
	});

	describe("groupEventsByTeam", () => {
		it("groups events by team_id", async () => {
			// Ingest dispatches each project's stored events with its id, as the
			// batches here are: each project's generations meet its own evaluations.
			const evaluations = new Map(
				["1", "2", "3"].map((team) => [
					team,
					createEvaluation({
						conditions: [createEvaluationCondition({ bytecode: ["_H", 1, 32, true] })],
					}),
				]),
			);
			const queued: EvaluationRunMessage[] = [];
			const waiting: Promise<unknown>[] = [];
			const dispatcher = evaluationDispatcher({
				definitions: async (project) => ({
					evaluations: { evaluations: [evaluations.get(project)] },
				}),
				send: async (messages) => void queued.push(...messages),
				waitUntil: (promise) => void waiting.push(promise),
				now: () => NOW,
			});
			const events = [1, 1, 2, 3, 1].map((team) =>
				createAiGenerationEvent({ project_id: String(team) }),
			);
			for (const team of ["1", "2", "3"])
				dispatcher.dispatch(
					team,
					events.filter((event) => event.project_id === team),
				);
			await Promise.all(waiting);

			const grouped = new Map<string, EvaluationRunMessage[]>();
			for (const run of queued)
				grouped.set(run.project, [...(grouped.get(run.project) ?? []), run]);
			expect(grouped.size).toBe(3);
			expect(grouped.get("1")).toHaveLength(3);
			expect(grouped.get("2")).toHaveLength(1);
			expect(grouped.get("3")).toHaveLength(1);
			for (const run of queued) expect(run.evaluation).toBe(evaluations.get(run.project)?.id);
		});

		it("handles empty array", () => {
			const evaluation = createEvaluation({
				conditions: [createEvaluationCondition({ bytecode: ["_H", 1, 32, true] })],
			});
			expect(matchGenerations(PROJECT, [], [evaluation])).toEqual([]);
		});
	});

	describe("checkRolloutPercentage", () => {
		it("always includes when rollout is 100%", () => {
			expect(checkRolloutPercentage("event-1", 100)).toBe(true);
			expect(checkRolloutPercentage("event-2", 100)).toBe(true);
			expect(checkRolloutPercentage("any-event", 100)).toBe(true);
		});

		it("is deterministic for same event id", () => {
			const result1 = checkRolloutPercentage("event-123", 50);
			const result2 = checkRolloutPercentage("event-123", 50);
			expect(result1).toBe(result2);
		});

		it("excludes some events at 0% rollout", () => {
			expect(checkRolloutPercentage("event-1", 0)).toBe(false);
			expect(checkRolloutPercentage("event-2", 0)).toBe(false);
		});

		it("includes roughly correct percentage of events", () => {
			const testEventIds = Array.from({ length: 1000 }, (_, i) => `event-${i}`);
			const included = testEventIds.filter((eventId) => checkRolloutPercentage(eventId, 30));

			// Should be roughly 30%, allow 5% variance
			expect(included.length).toBeGreaterThan(250);
			expect(included.length).toBeLessThan(350);
		});
	});

	describe("checkConditionMatch", () => {
		it("passes person properties from event to bytecode execution globals", () => {
			const personProperties = { is_internal: true, plan: "enterprise" };
			const eventProperties = { $ai_model: "gpt-4" };
			const event = createAiGenerationEvent({
				person_properties: JSON.stringify(personProperties),
				properties: JSON.stringify(eventProperties),
			});
			const condition = createEvaluationCondition({
				bytecode: ["_H", 1, 32, true],
				rollout_percentage: 100,
			});

			checkConditionMatch(globalsOf(event), condition);

			expect(mockExecHog).toHaveBeenCalledWith(
				condition.bytecode,
				expect.objectContaining({
					globals: expect.objectContaining({
						event: "$ai_generation",
						distinct_id: event.distinct_id,
						person: expect.objectContaining({ properties: personProperties }),
						// Ingest's columns put back, its `groups` among them.
						properties: { ...eventProperties, $groups: {} },
					}),
				}),
			);
		});

		it("handles empty person properties gracefully", () => {
			const event = createAiGenerationEvent({ person_properties: "{}" });
			const condition = createEvaluationCondition({
				bytecode: ["_H", 1, 32, true],
				rollout_percentage: 100,
			});

			checkConditionMatch(globalsOf(event), condition);

			expect(mockExecHog).toHaveBeenCalledWith(
				condition.bytecode,
				expect.objectContaining({
					globals: expect.objectContaining({
						person: expect.objectContaining({ properties: {} }),
					}),
				}),
			);
		});

		it("handles missing person properties gracefully", () => {
			const event = createAiGenerationEvent();
			// Simulate missing person_properties by deleting it
			delete (event as Partial<Event>).person_properties;
			const condition = createEvaluationCondition({
				bytecode: ["_H", 1, 32, true],
				rollout_percentage: 100,
			});

			checkConditionMatch(globalsOf(event), condition);

			expect(mockExecHog).toHaveBeenCalledWith(
				condition.bytecode,
				expect.objectContaining({
					globals: expect.objectContaining({
						person: expect.objectContaining({ properties: {} }),
					}),
				}),
			);
		});
	});

	describe("EvaluationMatcher", () => {
		it("returns disabled when evaluation is not enabled", () => {
			const event = createAiGenerationEvent();
			const evaluation = createEvaluation({ enabled: false });

			const result = shouldTriggerEvaluation(globalsOf(event), evaluation);

			expect(result).toEqual({ matched: false, reason: "disabled" });
		});

		it("returns no_conditions when evaluation has no conditions", () => {
			const event = createAiGenerationEvent();
			const evaluation = createEvaluation({ enabled: true, conditions: [] });

			const result = shouldTriggerEvaluation(globalsOf(event), evaluation);

			expect(result).toEqual({ matched: false, reason: "no_conditions" });
		});

		it("returns filtered when bytecode returns false", () => {
			const event = createAiGenerationEvent();
			const evaluation = createEvaluation({
				enabled: true,
				conditions: [
					createEvaluationCondition({ rollout_percentage: 100, bytecode: ["_H", 1, 32, false] }),
				],
			});

			const result = shouldTriggerEvaluation(globalsOf(event), evaluation);

			expect(result).toEqual({ matched: false, reason: "filtered" });
		});

		it("returns filtered when bytecode has error", () => {
			const event = createAiGenerationEvent();
			const evaluation = createEvaluation({
				enabled: true,
				conditions: [
					createEvaluationCondition({ rollout_percentage: 100, bytecode_error: "Failed" }),
				],
			});

			const result = shouldTriggerEvaluation(globalsOf(event), evaluation);

			expect(result).toEqual({ matched: false, reason: "filtered" });
		});

		it("returns matched when condition matches and user in rollout", () => {
			const event = createAiGenerationEvent({ distinct_id: "user-1" });
			const evaluation = createEvaluation({
				enabled: true,
				conditions: [
					createEvaluationCondition({
						id: "cond-1",
						rollout_percentage: 100,
						bytecode: ["_H", 1, 32, true],
					}),
				],
			});

			const result = shouldTriggerEvaluation(globalsOf(event), evaluation);

			expect(result).toEqual({ matched: true, conditionId: "cond-1" });
		});

		it("tries multiple conditions until one matches", () => {
			const event = createAiGenerationEvent();
			const evaluation = createEvaluation({
				enabled: true,
				conditions: [
					createEvaluationCondition({
						id: "cond-1",
						rollout_percentage: 100,
						bytecode: ["_H", 1, 32, false],
					}),
					createEvaluationCondition({
						id: "cond-2",
						rollout_percentage: 100,
						bytecode: ["_H", 1, 32, true],
					}),
				],
			});

			const result = shouldTriggerEvaluation(globalsOf(event), evaluation);

			expect(result).toEqual({ matched: true, conditionId: "cond-2" });
		});

		it("respects rollout percentage", () => {
			// Test with 0% rollout - should never match due to sampling
			const event = createAiGenerationEvent({ event_id: "event-test-uuid" });
			const evaluation = createEvaluation({
				enabled: true,
				conditions: [
					createEvaluationCondition({ rollout_percentage: 0, bytecode: ["_H", 1, 32, true] }),
				],
			});

			const result = shouldTriggerEvaluation(globalsOf(event), evaluation);

			expect(result).toEqual({ matched: false, reason: "filtered" });
		});

		it("passes person properties to bytecode execution", () => {
			const personProperties = { is_internal: true, email: "test@example.com" };
			const event = createAiGenerationEvent({
				person_properties: JSON.stringify(personProperties),
			});
			const evaluation = createEvaluation({
				enabled: true,
				conditions: [
					createEvaluationCondition({
						id: "cond-1",
						rollout_percentage: 100,
						bytecode: ["_H", 1, 32, true],
					}),
				],
			});

			shouldTriggerEvaluation(globalsOf(event), evaluation);

			expect(mockExecHog).toHaveBeenCalledWith(
				["_H", 1, 32, true],
				expect.objectContaining({
					globals: expect.objectContaining({
						person: expect.objectContaining({ properties: personProperties }),
					}),
				}),
			);
		});

		it("matches taggers using the same Matchable contract as evaluations", () => {
			const event = createAiGenerationEvent();
			const tagger = createTagger({
				enabled: true,
				conditions: [
					createEvaluationCondition({
						id: "cond-1",
						rollout_percentage: 100,
						bytecode: ["_H", 1, 32, true],
					}),
				],
			});

			const result = shouldTriggerEvaluation(globalsOf(event), tagger);

			expect(result).toEqual({ matched: true, conditionId: "cond-1" });
		});

		it("returns disabled for a disabled tagger without consulting bytecode", () => {
			const event = createAiGenerationEvent();
			const tagger = createTagger({ enabled: false });

			const result = shouldTriggerEvaluation(globalsOf(event), tagger);

			expect(result).toEqual({ matched: false, reason: "disabled" });
			expect(mockExecHog).not.toHaveBeenCalled();
		});
	});

	describe("unwrapOrLog", () => {
		it("returns the value when the promise was fulfilled", async () => {
			const evaluation = createEvaluation({
				conditions: [createEvaluationCondition({ bytecode: ["_H", 1, 32, true] })],
			});

			const { queued } = await eachBatchEvaluationScheduler(
				[createAiGenerationEvent()],
				[evaluation],
			);

			expect(queued.map((run) => run.evaluation)).toEqual([evaluation.id]);
		});

		it("returns an empty object and logs when rejected", async () => {
			const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);

			const { queued } = await eachBatchEvaluationScheduler([createAiGenerationEvent()], [], {
				definitions: async () => {
					throw new Error("db down");
				},
			});

			expect(queued).toEqual([]);
			expect(errorSpy).toHaveBeenCalledWith("generations not matched to evaluations", {
				project: PROJECT,
				error: "db down",
			});

			errorSpy.mockRestore();
		});

		it("coerces non-Error rejection reasons to string for the log payload", async () => {
			const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);

			await eachBatchEvaluationScheduler([createAiGenerationEvent()], [], {
				// oxlint-disable-next-line typescript/prefer-promise-reject-errors -- a reason that is no Error is what is tested
				definitions: () => Promise.reject("plain string failure"),
			});

			expect(errorSpy).toHaveBeenCalledWith("generations not matched to evaluations", {
				project: PROJECT,
				error: "plain string failure",
			});

			errorSpy.mockRestore();
		});
	});

	describe("extractEvaluationContext", () => {
		/** A stored generation's ids, read from its properties as the SDK sent them. */
		const contextOf = (event: Event) => extractEvaluationContext(wireProperties(event));

		it("extracts string trace, session, and ai session ids", () => {
			// Ingest keeps `$session_id` in its column; the properties as sent put it back.
			const event = createAiGenerationEvent({
				session_id: "session-1",
				properties: JSON.stringify({ $ai_trace_id: "trace-1", $ai_session_id: "ai-session-1" }),
			});

			expect(contextOf(event)).toEqual({
				traceId: "trace-1",
				sessionId: "session-1",
				aiSessionId: "ai-session-1",
			});
		});

		it("coerces numeric trace ids to strings", () => {
			const event = createAiGenerationEvent({
				properties: JSON.stringify({ $ai_trace_id: 0 }),
			});

			expect(contextOf(event)).toEqual({ traceId: "0", sessionId: null, aiSessionId: null });
		});

		it("returns nulls for missing or empty ids", () => {
			const event = createAiGenerationEvent({
				properties: JSON.stringify({ $ai_trace_id: "", $ai_input: "hi" }),
			});

			expect(contextOf(event)).toEqual({ traceId: null, sessionId: null, aiSessionId: null });
		});

		it("returns nulls on malformed properties JSON", () => {
			const event = createAiGenerationEvent({ properties: "not json{" });

			expect(contextOf(event)).toEqual({ traceId: null, sessionId: null, aiSessionId: null });
		});
	});

	describe("EvaluationMatcher sampling key", () => {
		it("samples on the provided key instead of the event uuid", () => {
			const evaluation = createEvaluation({
				conditions: [
					createEvaluationCondition({ bytecode: ["_H", 1, 32, true], rollout_percentage: 50 }),
				],
			});
			const keys = Array.from({ length: 100 }, (_, i) => `trace-${i}`);
			const includedKey = keys.find((key) => checkRolloutPercentage(key, 50));
			const excludedKey = keys.find((key) => !checkRolloutPercentage(key, 50));
			expect(includedKey).toBeDefined();
			expect(excludedKey).toBeDefined();
			const globals = globalsOf(createAiGenerationEvent());

			const includedResult = shouldTriggerEvaluation(globals, evaluation, includedKey);
			const excludedResult = shouldTriggerEvaluation(globals, evaluation, excludedKey);

			expect(includedResult.matched).toBe(true);
			expect(excludedResult.matched).toBe(false);
		});
	});

	describe("eachBatchEvaluationScheduler trace-target evaluations", () => {
		it("starts the aggregate workflow with trace context and the resolved fixed-window settle config", async () => {
			const event = createAiGenerationEvent({
				properties: JSON.stringify({ $ai_trace_id: "trace-abc", $session_id: null }),
			});
			const evaluation = createEvaluation({
				id: "eval-1",
				target: "trace",
				target_config: { window_seconds: 900 },
				conditions: [
					createEvaluationCondition({ bytecode: ["_H", 1, 32, true], rollout_percentage: 100 }),
				],
			});

			const { queued } = await eachBatchEvaluationScheduler([event], [evaluation]);

			expect(aggregateRuns(queued)).toEqual([
				expect.objectContaining({
					evaluation: "eval-1",
					event: expect.objectContaining({ uuid: event.event_id }),
					target: "trace",
					trace_id: "trace-abc",
					session_id: null,
					settle: { strategy: "fixed_window", window_seconds: 900 },
				}),
			]);
			expect(generationRuns(queued)).toEqual([]);
		});

		it("falls back to the default window when target_config has none", async () => {
			const event = createAiGenerationEvent({
				properties: JSON.stringify({ $ai_trace_id: "trace-abc", $session_id: null }),
			});
			const evaluation = createEvaluation({
				id: "eval-1",
				target: "trace",
				conditions: [
					createEvaluationCondition({ bytecode: ["_H", 1, 32, true], rollout_percentage: 100 }),
				],
			});

			const { queued } = await eachBatchEvaluationScheduler([event], [evaluation]);

			expect(aggregateRuns(queued)).toEqual([
				expect.objectContaining({
					evaluation: "eval-1",
					event: expect.objectContaining({ uuid: event.event_id }),
					target: "trace",
					trace_id: "trace-abc",
					session_id: null,
					settle: { strategy: "fixed_window", window_seconds: 1800 },
				}),
			]);
			expect(generationRuns(queued)).toEqual([]);
		});

		it("passes the resolved inactivity settle config for inactivity evals", async () => {
			const event = createAiGenerationEvent({
				properties: JSON.stringify({ $ai_trace_id: "trace-xyz" }),
			});
			const evaluation = createEvaluation({
				target: "trace",
				target_config: { strategy: "inactivity", quiet_period_seconds: 120 },
				conditions: [
					createEvaluationCondition({ bytecode: ["_H", 1, 32, true], rollout_percentage: 100 }),
				],
			});

			const { queued } = await eachBatchEvaluationScheduler([event], [evaluation]);

			expect(aggregateRuns(queued)).toEqual([
				expect.objectContaining({
					evaluation: evaluation.id,
					target: "trace",
					session_id: null,
					settle: { strategy: "inactivity", quiet_period_seconds: 120, max_age_seconds: 7200 },
				}),
			]);
		});

		it("skips trace-target evaluations when the event carries no trace id", async () => {
			const event = createAiGenerationEvent({
				properties: JSON.stringify({ $ai_input: "hi" }),
			});
			const evaluation = createEvaluation({
				target: "trace",
				conditions: [
					createEvaluationCondition({ bytecode: ["_H", 1, 32, true], rollout_percentage: 100 }),
				],
			});

			const { queued } = await eachBatchEvaluationScheduler([event], [evaluation]);

			expect(aggregateRuns(queued)).toEqual([]);
			expect(generationRuns(queued)).toEqual([]);
		});

		it("keeps dispatching the per-generation workflow for generation-target evaluations", async () => {
			const event = createAiGenerationEvent({
				properties: JSON.stringify({ $ai_trace_id: "trace-1" }),
			});
			const evaluation = createEvaluation({
				target: "generation",
				conditions: [
					createEvaluationCondition({ bytecode: ["_H", 1, 32, true], rollout_percentage: 100 }),
				],
			});

			const { queued } = await eachBatchEvaluationScheduler([event], [evaluation]);

			expect(generationRuns(queued)).toEqual([
				{
					kind: "evaluation_run",
					project: PROJECT,
					evaluation: evaluation.id,
					target: "generation",
					event: {
						uuid: event.event_id,
						event: "$ai_generation",
						distinct_id: event.distinct_id,
						timestamp: new Date(event.timestamp).toISOString(),
						// As the SDK sent them, ingest's `groups` column put back.
						properties: { $ai_trace_id: "trace-1", $groups: {} },
					},
					trace_id: "trace-1",
					ai_session_id: null,
					session_id: null,
					condition_id: evaluation.conditions[0]?.id,
				},
			]);
			expect(aggregateRuns(queued)).toEqual([]);
		});

		it("dispatches a session evaluation keyed on $ai_session_id", async () => {
			// Ingest keeps `$session_id` in its column.
			const event = createAiGenerationEvent({
				session_id: "ph-session-1",
				properties: JSON.stringify({ $ai_trace_id: "trace-abc", $ai_session_id: "ai-session-9" }),
			});
			const evaluation = createEvaluation({
				id: "eval-1",
				target: "session",
				target_config: {
					strategy: "inactivity",
					quiet_period_seconds: 3600,
					max_age_seconds: 86400,
				},
				conditions: [
					createEvaluationCondition({ bytecode: ["_H", 1, 32, true], rollout_percentage: 100 }),
				],
			});

			const { queued } = await eachBatchEvaluationScheduler([event], [evaluation]);

			expect(aggregateRuns(queued)).toEqual([
				expect.objectContaining({
					evaluation: "eval-1",
					target: "session",
					ai_session_id: "ai-session-9",
					session_id: "ph-session-1",
				}),
			]);
		});

		it("skips a session evaluation when the generation carries no $ai_session_id", async () => {
			// $session_id is present and $ai_session_id is not. This is the common case: 100% of
			// measured generations carry $session_id, only 7.4% carry $ai_session_id, and the two
			// are never equal.
			const event = createAiGenerationEvent({
				session_id: "ph-session-1",
				properties: JSON.stringify({ $ai_trace_id: "trace-abc" }),
			});
			const evaluation = createEvaluation({
				id: "eval-1",
				target: "session",
				target_config: {
					strategy: "inactivity",
					quiet_period_seconds: 3600,
					max_age_seconds: 86400,
				},
				conditions: [
					createEvaluationCondition({ bytecode: ["_H", 1, 32, true], rollout_percentage: 100 }),
				],
			});

			const { queued } = await eachBatchEvaluationScheduler([event], [evaluation]);

			expect(aggregateRuns(queued)).toEqual([]);
			expect(generationRuns(queued)).toEqual([]);
		});

		it("samples a session atomically across its traces, keyed on the ai session id", async () => {
			// A rollout below 100 must decide once per session, not once per trace. Driving two
			// different session ids through a fixed 50% rollout and checking that every trace of
			// a given session lands on the same in/out decision catches per-trace sampling: with
			// per-trace sampling, checkRolloutPercentage would be called with each trace id
			// individually and could split a single session's traces across both outcomes.
			const evaluation = createEvaluation({
				id: "eval-1",
				target: "session",
				target_config: {
					strategy: "inactivity",
					quiet_period_seconds: 3600,
					max_age_seconds: 86400,
				},
				conditions: [
					createEvaluationCondition({ bytecode: ["_H", 1, 32, true], rollout_percentage: 50 }),
				],
			});

			const sessionIds = ["ai-session-in", "ai-session-out"];
			const [includedSessionId, excludedSessionId] = sessionIds
				.map((id) => [id, checkRolloutPercentage(id, 50)] as const)
				.sort(([, aIncluded], [, bIncluded]) => Number(bIncluded) - Number(aIncluded))
				.map(([id]) => id);

			const events = ["trace-1", "trace-2", "trace-3"].map((traceId, i) =>
				createAiGenerationEvent({
					properties: JSON.stringify({
						$ai_trace_id: traceId,
						$ai_session_id: i < 2 ? includedSessionId : excludedSessionId,
					}),
				}),
			);
			const { queued } = await eachBatchEvaluationScheduler(events, [evaluation]);

			const dispatchedSessionIds = aggregateRuns(queued).map((run) => run.ai_session_id);

			expect(dispatchedSessionIds).toEqual([includedSessionId, includedSessionId]);
		});
	});

	describe("eachBatchEvaluationScheduler batching", () => {
		it("fetches definitions for every team in the batch", async () => {
			// A batch is one project's: its definitions are read once for it.
			const { definitions } = await eachBatchEvaluationScheduler(
				[createAiGenerationEvent(), createAiGenerationEvent(), createAiGenerationEvent()],
				[],
			);

			expect(definitions).toHaveBeenCalledTimes(1);
			expect(definitions).toHaveBeenCalledWith(PROJECT, NOW);
		});

		it("skips Postgres entirely when the batch has no $ai_generation events", async () => {
			const { queued, definitions } = await eachBatchEvaluationScheduler(
				["$pageview", "$ai_span", "$ai_trace", "$ai_embedding"].map((event) =>
					createAiGenerationEvent({ event }),
				),
				[
					createEvaluation({
						conditions: [createEvaluationCondition({ bytecode: ["_H", 1, 32, true] })],
					}),
				],
			);

			expect(definitions).not.toHaveBeenCalled();
			expect(queued).toEqual([]);
		});
	});

	describe("eachBatchEvaluationScheduler provider key gate", () => {
		it("still starts evaluation workflows for evaluations with no pinned provider key", async () => {
			const event = createAiGenerationEvent();
			const evaluation = createEvaluation({
				model_configuration: { provider: "openai", model: "gpt-5-mini", provider_key_id: null },
				conditions: [
					createEvaluationCondition({
						id: "cond-1",
						bytecode: ["_H", 1, 32, true],
						rollout_percentage: 100,
					}),
				],
			});

			const { queued } = await eachBatchEvaluationScheduler([event], [evaluation]);

			expect(generationRuns(queued)).toEqual([
				expect.objectContaining({
					evaluation: evaluation.id,
					event: expect.objectContaining({ uuid: event.event_id }),
				}),
			]);
		});

		it("does not provider-key gate sentiment evaluations", async () => {
			const event = createAiGenerationEvent();
			const evaluation = createEvaluation({
				evaluation_type: "sentiment",
				evaluation_config: { source: "user_messages" },
				output_type: "sentiment",
				output_config: {},
				model_configuration: { provider: "openai", model: "gpt-5-mini", provider_key_id: "key-1" },
				conditions: [
					createEvaluationCondition({
						id: "cond-1",
						bytecode: ["_H", 1, 32, true],
						rollout_percentage: 100,
					}),
				],
			});

			const { queued } = await eachBatchEvaluationScheduler([event], [evaluation], {
				// The key is in `error`: ingest does not read it.
				definitions: async () => ({
					evaluations: {
						evaluations: [evaluation],
						keys: [{ id: "key-1", state: "error", updated_at: NOW }],
						config: null,
					},
				}),
			});

			expect(generationRuns(queued)).toEqual([
				expect.objectContaining({
					evaluation: evaluation.id,
					event: expect.objectContaining({ uuid: event.event_id }),
				}),
			]);
		});

		it("fails open when provider key lookup fails", async () => {
			// There is no lookup to fail: a judge pinned to a key the copy does not hold is queued.
			const event = createAiGenerationEvent();
			const evaluation = createEvaluation({
				model_configuration: { provider: "openai", model: "gpt-5-mini", provider_key_id: "key-1" },
				conditions: [
					createEvaluationCondition({
						id: "cond-1",
						bytecode: ["_H", 1, 32, true],
						rollout_percentage: 100,
					}),
				],
			});

			const { queued } = await eachBatchEvaluationScheduler([event], [evaluation]);

			expect(generationRuns(queued)).toEqual([
				expect.objectContaining({
					evaluation: evaluation.id,
					event: expect.objectContaining({ uuid: event.event_id }),
				}),
			]);
		});
	});
});

describe("TemporalService", () => {
	describe("resolveSettleConfig", () => {
		it.each([
			// Trace keeps its fixed_window fallback: rows saved before strategies existed mean that.
			["trace" as const, undefined, { strategy: "fixed_window", window_seconds: 1800 }],
			["trace" as const, {}, { strategy: "fixed_window", window_seconds: 1800 }],
			[
				"trace" as const,
				{ strategy: "inactivity" as const },
				{ strategy: "inactivity", quiet_period_seconds: 300, max_age_seconds: 7200 },
			],
			// Sessions have no legacy rows, so a session config is always complete server-side and
			// must never pick up the trace fallbacks.
			[
				"session" as const,
				{ strategy: "inactivity" as const, quiet_period_seconds: 86400, max_age_seconds: 604800 },
				{ strategy: "inactivity", quiet_period_seconds: 86400, max_age_seconds: 604800 },
			],
			[
				"session" as const,
				{ strategy: "fixed_window" as const, window_seconds: 604800 },
				{ strategy: "fixed_window", window_seconds: 604800 },
			],
		])("resolves %s %j", (target, input, expected) => {
			expect(resolveSettleConfig(input, target)).toEqual(expected);
		});

		it("does not apply trace fallbacks to an incomplete session config", () => {
			expect(resolveSettleConfig({ strategy: "inactivity" }, "session")).toEqual({
				strategy: "inactivity",
				quiet_period_seconds: 3600,
				max_age_seconds: 86400,
			});
		});
	});

	describe("workflowSafeId", () => {
		// The unit's part of its Workflow instance id: `unitInstanceId`'s.
		const EVALUATION = "0199a3c1-0000-7000-8000-0000000000e1";
		const unitPart = (id: string) => id.slice(`eval-${EVALUATION}-trace-`.length);

		it("keeps short ids as-is", () => {
			expect(unitPart(unitInstanceId(EVALUATION, "trace", "trace-789"))).toBe("trace-789");
		});

		it("hashes oversized ids deterministically", () => {
			const longId = "x".repeat(500);

			const safeId = unitPart(unitInstanceId(EVALUATION, "trace", longId));

			expect(safeId).toHaveLength(32);
			expect(safeId).toBe(unitPart(unitInstanceId(EVALUATION, "trace", longId)));
			expect(safeId).not.toBe(unitPart(unitInstanceId(EVALUATION, "trace", `${longId}y`)));
		});
	});
});

describe("Plovent: sampling generations at ingest", () => {
	afterEach(() => {
		vi.clearAllMocks();
	});

	const TRUE: unknown[] = ["_H", 1, 32, true];
	const sampled = (id: string, rollout: number, bytecode: unknown[] = TRUE) =>
		createEvaluationCondition({ id, rollout_percentage: rollout, bytecode });

	it.each([
		// md5 by `printf %s <key> | md5`: its first 8 hex digits as an integer, % 10000, / 100.
		["event-123", 33.78],
		["trace-abc", 38.57],
		["ai-session-in", 6.13],
		["ai-session-out", 58.19],
	])("buckets %s at %s, as PostHog's md5 does", (key, bucket) => {
		expect(checkRolloutPercentage(key, bucket)).toBe(false);
		expect(checkRolloutPercentage(key, bucket + 0.01)).toBe(true);
	});

	it("the first set that matches and takes the unit wins", () => {
		const globals = globalsOf(createAiGenerationEvent());
		const both = createEvaluation({ conditions: [sampled("first", 100), sampled("second", 100)] });
		expect(shouldTriggerEvaluation(globals, both)).toEqual({ matched: true, conditionId: "first" });
		// A set that matches but leaves the unit out of its sample passes to the next.
		const unsampled = createEvaluation({
			conditions: [sampled("first", 0), sampled("second", 100)],
		});
		expect(shouldTriggerEvaluation(globals, unsampled)).toEqual({
			matched: true,
			conditionId: "second",
		});
	});

	// At 50%, by the buckets above' method: trace-2 is in (10.83) and trace-1 out
	// (92.53); gen-5 is in (7.51) and gen-6 out (77.85).
	it("samples a trace whole, on its trace id", async () => {
		const evaluation = createEvaluation({ target: "trace", conditions: [sampled("half", 50)] });
		const events = [
			createAiGenerationEvent({
				event_id: "gen-6",
				properties: JSON.stringify({ $ai_trace_id: "trace-2" }),
			}),
			createAiGenerationEvent({
				event_id: "gen-5",
				properties: JSON.stringify({ $ai_trace_id: "trace-1" }),
			}),
		];
		const { queued } = await eachBatchEvaluationScheduler(events, [evaluation]);
		expect(queued.map((run) => [run.trace_id, run.event?.uuid])).toEqual([["trace-2", "gen-6"]]);
	});

	it("samples a generation on its own uuid, whatever its trace", async () => {
		const evaluation = createEvaluation({
			target: "generation",
			conditions: [sampled("half", 50)],
		});
		const events = ["gen-5", "gen-6"].map((uuid) =>
			createAiGenerationEvent({
				event_id: uuid,
				properties: JSON.stringify({ $ai_trace_id: "trace-2" }),
			}),
		);
		const { queued } = await eachBatchEvaluationScheduler(events, [evaluation]);
		expect(queued.map((run) => run.event?.uuid)).toEqual(["gen-5"]);
	});

	it("skips a session target whose generation has no trace id", async () => {
		const evaluation = createEvaluation({ target: "session", conditions: [sampled("all", 100)] });
		const event = createAiGenerationEvent({
			properties: JSON.stringify({ $ai_session_id: "ai-session-9" }),
		});
		const { queued } = await eachBatchEvaluationScheduler([event], [evaluation]);
		expect(queued).toEqual([]);
	});

	it("queues the generation as the SDK sent it, and a unit's without its properties", async () => {
		const properties = {
			$ai_trace_id: "trace-1",
			$ai_model: "gpt-5-mini",
			$ai_input: [{ role: "user", content: "hi" }],
		};
		// Ingest keeps `$session_id` and `$groups` in columns: a run carries them back in the properties.
		const event = createAiGenerationEvent({
			session_id: "ph-session-1",
			properties: JSON.stringify(properties),
		});
		const generation = createEvaluation({ conditions: [sampled("all", 100)] });
		const trace = createEvaluation({
			target: "trace",
			target_config: { strategy: "fixed_window", window_seconds: 600 },
			conditions: [sampled("all", 100)],
		});
		const { queued } = await eachBatchEvaluationScheduler([event], [generation, trace]);
		const sent = {
			uuid: event.event_id,
			event: "$ai_generation",
			distinct_id: "distinct_id_1",
			timestamp: "2026-10-04T11:59:59.000Z",
		};
		expect(queued).toEqual([
			{
				kind: "evaluation_run",
				project: PROJECT,
				evaluation: generation.id,
				target: "generation",
				event: {
					...sent,
					properties: { ...properties, $session_id: "ph-session-1", $groups: {} },
				},
				trace_id: "trace-1",
				ai_session_id: null,
				session_id: "ph-session-1",
				condition_id: "all",
			},
			{
				kind: "evaluation_run",
				project: PROJECT,
				evaluation: trace.id,
				target: "trace",
				event: { ...sent, properties: {} },
				trace_id: "trace-1",
				ai_session_id: null,
				session_id: "ph-session-1",
				condition_id: "all",
				settle: { strategy: "fixed_window", window_seconds: 600 },
			},
		]);
	});

	it("runs conditions as destinations' filter compiler compiles them, over the generation as sent", () => {
		const event = createAiGenerationEvent({
			session_id: "ph-session-1",
			person_properties: JSON.stringify({ plan: "enterprise" }),
			properties: JSON.stringify({ $ai_model: "gpt-4", $ai_trace_id: "trace-1" }),
		});
		const matching = compiledCondition([
			{ key: "$ai_model", value: "gpt-4", operator: "exact", type: "event" },
			{ key: "plan", value: "enterprise", operator: "exact", type: "person" },
			{ key: "$session_id", value: "ph-session-1", operator: "exact", type: "event" },
			{ key: "event = '$ai_generation' and distinct_id = 'distinct_id_1'", type: "hogql" },
		]);
		expect(checkConditionMatch(globalsOf(event), matching)).toBe(true);
		const otherModel = compiledCondition([
			{ key: "$ai_model", value: "claude-haiku-4-5", operator: "exact", type: "event" },
		]);
		expect(checkConditionMatch(globalsOf(event), otherModel)).toBe(false);
		// A set with no filters compiles to `true`: every generation.
		expect(checkConditionMatch(globalsOf(event), compiledCondition([]))).toBe(true);
		// One that did not compile keeps why, and no bytecode, and never matches.
		const uncompiled = compiledCondition([{ key: "id", value: 7, type: "cohort" }]);
		expect(uncompiled).toMatchObject({ bytecode: null, bytecode_error: "Cohort 7 does not exist" });
		expect(checkConditionMatch(globalsOf(event), uncompiled)).toBe(false);
	});

	it("matches only on true, and a condition that fails matches nothing", () => {
		const globals = globalsOf(createAiGenerationEvent());
		// A truthy number is not `true`.
		expect(checkConditionMatch(globals, sampled("one", 100, ["_H", 1, 33, 1]))).toBe(false);
		// Bytecode the VM refuses to run, and a call it cannot make.
		expect(checkConditionMatch(globals, sampled("empty", 100, []))).toBe(false);
		expect(
			checkConditionMatch(globals, sampled("call", 100, ["_H", 1, 2, "noSuchFunction", 0])),
		).toBe(false);
	});

	it("matches only evaluations that are enabled and not deleted", () => {
		const running = createEvaluation({ conditions: [sampled("all", 100)] });
		const deleted = createEvaluation({ deleted: true, conditions: [sampled("all", 100)] });
		const disabled = createEvaluation({ enabled: false, conditions: [sampled("all", 100)] });
		const runs = matchGenerations(
			PROJECT,
			[createAiGenerationEvent()],
			[deleted, disabled, running],
		);
		expect(runs.map((run) => run.evaluation)).toEqual([running.id]);
	});

	it("starts runs from $ai_generation alone", () => {
		const evaluation = createEvaluation({ target: "trace", conditions: [sampled("all", 100)] });
		const others = ["$ai_trace", "$ai_span", "$ai_embedding", "$ai_evaluation", "$pageview"].map(
			(event) =>
				createAiGenerationEvent({ event, properties: JSON.stringify({ $ai_trace_id: "trace-1" }) }),
		);
		expect(matchGenerations(PROJECT, others, [evaluation])).toEqual([]);
	});

	it("logs an evaluation that fails by its ids, and still runs the others", async () => {
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
		const running = createEvaluation({ conditions: [sampled("all", 100)] });
		// A document no API writes: its conditions are not a list.
		const broken = { ...createEvaluation(), id: "eval-broken", conditions: null };
		const event = createAiGenerationEvent({ event_id: "gen-1" });

		const { queued } = await eachBatchEvaluationScheduler([event], [broken, running]);

		expect(queued.map((run) => run.evaluation)).toEqual([running.id]);
		expect(errorSpy).toHaveBeenCalledWith("Error processing evaluation", {
			project: PROJECT,
			evaluation: "eval-broken",
			event: "gen-1",
			error: expect.any(String),
		});
		errorSpy.mockRestore();
	});

	it("puts a run too big to queue in R2, measured in UTF-8 bytes", async () => {
		// 50,000 characters, 150,000 bytes: a string's length would have let it through.
		const input = "日".repeat(50_000);
		const event = createAiGenerationEvent({
			event_id: "gen-big",
			properties: JSON.stringify({ $ai_input: input }),
		});
		const evaluation = createEvaluation({ id: "eval-1", conditions: [sampled("all", 100)] });
		const spilled = new Map<string, string>();

		const { queued } = await eachBatchEvaluationScheduler([event], [evaluation], {
			spill: async (key, body) => void spilled.set(key, body),
		});

		const key = "evaluations/spill/1/gen-big-eval-1.json";
		expect(queued).toEqual([
			{
				kind: "evaluation_run",
				project: PROJECT,
				evaluation: "eval-1",
				target: "generation",
				spilled: key,
				trace_id: null,
				ai_session_id: null,
				session_id: null,
				condition_id: "all",
			},
		]);
		expect(JSON.parse(spilled.get(key) ?? "null")).toEqual({
			uuid: "gen-big",
			event: "$ai_generation",
			distinct_id: "distinct_id_1",
			timestamp: "2026-10-04T11:59:59.000Z",
			properties: { $ai_input: input, $groups: {} },
		});
	});

	it("drops a run too big to queue with no R2, or that R2 refuses, logging its ids alone", async () => {
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
		const big = createAiGenerationEvent({
			event_id: "gen-big",
			properties: JSON.stringify({ $ai_input: "secret ".repeat(30_000) }),
		});
		const small = createAiGenerationEvent({ event_id: "gen-small" });
		const evaluation = createEvaluation({ id: "eval-1", conditions: [sampled("all", 100)] });

		const withoutR2 = await eachBatchEvaluationScheduler([big, small], [evaluation]);
		const refused = await eachBatchEvaluationScheduler([big, small], [evaluation], {
			spill: async () => {
				throw new Error("R2 is down");
			},
		});

		expect(withoutR2.queued.map((run) => run.event?.uuid)).toEqual(["gen-small"]);
		expect(refused.queued.map((run) => run.event?.uuid)).toEqual(["gen-small"]);
		const ids = {
			project: PROJECT,
			evaluation: "eval-1",
			event: "gen-big",
			bytes: expect.any(Number),
		};
		expect(errorSpy.mock.calls).toEqual([
			["evaluation run not sent", { ...ids, why: "too big to queue, with no R2 to put it in" }],
			["evaluation run not sent", { ...ids, why: "not put in R2: R2 is down" }],
		]);
		expect(JSON.stringify(errorSpy.mock.calls)).not.toContain("secret");
		errorSpy.mockRestore();
	});

	it("sends off the response path, in batches the queue takes: 100 runs, 240,000 bytes", async () => {
		const evaluation = createEvaluation({ conditions: [sampled("all", 100)] });
		const batches: number[] = [];
		let waiting: Promise<unknown> = Promise.resolve();
		evaluationDispatcher({
			definitions: async () => ({ evaluations: { evaluations: [evaluation] } }),
			send: async (messages) => void batches.push(messages.length),
			waitUntil: (promise) => {
				waiting = promise;
			},
			now: () => NOW,
		}).dispatch(
			PROJECT,
			Array.from({ length: 150 }, () => createAiGenerationEvent()),
		);
		// Nothing is sent before the work handed to `waitUntil` runs.
		expect(batches).toEqual([]);
		await waiting;
		expect(batches).toEqual([100, 50]);

		// 30,000 characters are 90,000 bytes: two runs fill a batch, where their length would fit three.
		const run = (uuid: string): EvaluationRunMessage => ({
			kind: "evaluation_run",
			project: PROJECT,
			evaluation: "eval-1",
			target: "generation",
			event: {
				uuid,
				event: "$ai_generation",
				distinct_id: "distinct_id_1",
				timestamp: "2026-10-04T11:59:59.000Z",
				properties: { $ai_input: "日".repeat(30_000) },
			},
			trace_id: null,
			ai_session_id: null,
			session_id: null,
			condition_id: "all",
		});
		const sizes: number[] = [];
		await sendRuns(["a", "b", "c"].map(run), async (messages) => void sizes.push(messages.length));
		expect(sizes).toEqual([2, 1]);
	});

	it("never matches an event the batch did not store", async () => {
		const evaluation = createEvaluation({ conditions: [sampled("all", 100)] });
		const queued: EvaluationRunMessage[] = [];
		const waiting: Promise<unknown>[] = [];
		const deps: IngestDeps = {
			tenants: { byToken: async () => ({ project_id: PROJECT, enabled: true, quota: null }) },
			people: {
				touches: 0,
				process: async (_project, distinctId, steps): Promise<PersonOutcome> => ({
					results: steps.map(() => ({
						person_id: `person_${distinctId}`,
						properties: {},
						created_at: NOW,
					})),
					cached: true,
				}),
				lookup: async () => null,
			},
			// The sink can never store the first generation: it is too big.
			sink: { emit: async () => ({ too_big: new Set(["gen-too-big"]) }) },
			meter: { record: () => undefined },
			clock: { now: () => NOW },
			evaluations: evaluationDispatcher({
				definitions: async () => ({ evaluations: { evaluations: [evaluation] } }),
				send: async (messages) => void queued.push(...messages),
				waitUntil: (promise) => void waiting.push(promise),
				now: () => NOW,
			}),
		};

		const result = await ingest(
			{
				token: "phc_test",
				sent_at: null,
				bytes: 512,
				events: ["gen-too-big", "gen-stored"].map((uuid) => ({
					event: "$ai_generation",
					uuid,
					properties: { distinct_id: "a", $ai_model: "gpt-5-mini", $ai_trace_id: "trace-1" },
				})),
			},
			deps,
		);
		await Promise.all(waiting);

		expect(Object.fromEntries(result.outcomes)).toEqual({
			"gen-too-big": "too_big",
			"gen-stored": "stored",
		});
		expect(queued.map((run) => run.event?.uuid)).toEqual(["gen-stored"]);
	});

	it("names a unit's Workflow instance in what Workflows takes, hashing a unit id that does not fit", () => {
		const evaluation = "0199a3c1-0000-7000-8000-0000000000e1";
		const md5 = (text: string) => createHash("md5").update(text).digest("hex");
		expect(unitInstanceId(evaluation, "session", "ai-session-9")).toBe(
			`eval-${evaluation}-session-ai-session-9`,
		);
		// A character an instance id cannot hold.
		for (const unit of ["trace/1", "trace 1", "trace.1", "trace-ü"])
			expect(unitInstanceId(evaluation, "trace", unit)).toBe(
				`eval-${evaluation}-trace-${md5(unit)}`,
			);
		// 100 characters is the most an id may have: one more and the unit is hashed.
		const fits = "t".repeat(100 - `eval-${evaluation}-trace-`.length);
		expect(unitInstanceId(evaluation, "trace", fits)).toBe(`eval-${evaluation}-trace-${fits}`);
		expect(unitInstanceId(evaluation, "trace", fits)).toHaveLength(100);
		expect(unitInstanceId(evaluation, "trace", `${fits}t`)).toBe(
			`eval-${evaluation}-trace-${md5(`${fits}t`)}`,
		);
		for (const unit of ["x".repeat(500), "trace/1", fits, "_", "-"]) {
			const id = unitInstanceId(evaluation, "session", unit);
			expect(id.length).toBeLessThanOrEqual(100);
			expect(id).toMatch(/^[a-zA-Z0-9_][a-zA-Z0-9-_]*$/);
		}
	});
});
