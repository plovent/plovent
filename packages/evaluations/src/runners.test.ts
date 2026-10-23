/**
 * Plovent's own: the runners a deployment judges with (`runners.ts`), as
 * the queue's consumer, a unit's Workflow and a one-off run call them — the
 * judge, Hog and sentiment each reached through its own module, and a run
 * on the deployment's own models refused for good, rather than tried again,
 * where the deployment has no `AI` binding or no gateway to run it on.
 * What each runner does is held to PostHog's tests in `judge.test.ts`,
 * `hog.test.ts` and `sentiment.test.ts`.
 */

import { describe, expect, it } from "vitest";
import { compileEvaluationHog } from "./compile.ts";
import type { RunContext } from "./consumer.ts";
import { bindingTransport } from "./models/binding.fixture.ts";
import type { ModelTransport } from "./models/types.ts";
import { NonRetryableRunError } from "./runerror.ts";
import { evaluationRunners } from "./runners.ts";
import type { GenerationEvent, StoredEvaluation } from "./types.ts";

const GEMMA = "@cf/google/gemma-4-26b-a4b-it";

function evaluation(fields: Partial<StoredEvaluation> = {}): StoredEvaluation {
	return {
		id: "eval-1",
		name: "Judge",
		description: "",
		directory_id: null,
		enabled: true,
		status: "active",
		status_reason: null,
		status_reason_detail: null,
		evaluation_type: "llm_judge",
		evaluation_config: { prompt: "Is this response factually accurate?" },
		output_type: "boolean",
		output_config: {},
		conditions: [{ id: "c1", rollout_percentage: 100, properties: [] }],
		target: "generation",
		target_config: {},
		model_configuration: { provider: "workers_ai", model: GEMMA, provider_key_id: null },
		created_at: 0,
		updated_at: 0,
		created_by: null,
		deleted: false,
		...fields,
	};
}

const GENERATION: GenerationEvent = {
	uuid: "0198f6d2-0000-7000-8000-000000000001",
	event: "$ai_generation",
	distinct_id: "user-1",
	timestamp: "2026-10-07T00:00:00.000Z",
	properties: {
		$ai_input: [{ role: "user", content: "What is 2+2?" }],
		$ai_output_choices: [{ role: "assistant", content: "4" }],
	},
};

const CONTEXT: RunContext = {
	project: "proj-1",
	keys: [],
	activeKeyId: null,
	now: 0,
	keyUsed: () => undefined,
};

const noBinding: ModelTransport = {
	fetch: () => Promise.reject(new Error("no call is made")),
};

describe("Plovent: the deployment's runners", () => {
	it("judges on Workers AI through the binding, the call priced", async () => {
		const { transport, calls } = bindingTransport([
			{
				choices: [
					{
						index: 0,
						finish_reason: "stop",
						message: {
							role: "assistant",
							content: JSON.stringify({ reasoning: "Correct.", verdict: true }),
						},
					},
				],
				usage: { prompt_tokens: 3000, completion_tokens: 200, total_tokens: 3200 },
			},
		]);
		const runners = evaluationRunners({ transport, box: null });

		const result = await runners.judge(evaluation(), GENERATION, CONTEXT);

		expect(calls.map((call) => call.model)).toEqual([GEMMA]);
		expect(result).toMatchObject({
			verdict: true,
			key_type: "workers_ai",
			input_cost_usd: 0.0003,
			output_cost_usd: 0.00006,
		});
	});

	it("refuses for good a judge on Workers AI without the binding, calling nothing", async () => {
		const runners = evaluationRunners({ transport: noBinding, box: null });
		await expect(runners.judge(evaluation(), GENERATION, CONTEXT)).rejects.toBeInstanceOf(
			NonRetryableRunError,
		);
	});

	it("refuses for good a judge on AI Gateway's catalogue where no gateway is named", async () => {
		const { transport, calls } = bindingTransport([]);
		const runners = evaluationRunners({ transport, box: null });
		const judged = evaluation({
			model_configuration: {
				provider: "ai_gateway",
				model: "openai/gpt-5-mini",
				provider_key_id: null,
			},
		});
		const run = runners.judge(judged, GENERATION, CONTEXT);
		await expect(run).rejects.toBeInstanceOf(NonRetryableRunError);
		await expect(run).rejects.toThrow(/AI_GATEWAY/);
		expect(calls).toEqual([]);
	});

	it("runs Hog on the Hog VM, with no model and no binding", async () => {
		const runners = evaluationRunners({ transport: noBinding, box: null });
		const hog = evaluation({
			evaluation_type: "hog",
			evaluation_config: {
				source: "return output like '%4%'",
				bytecode: compileEvaluationHog("return output like '%4%'"),
			},
			model_configuration: null,
		});
		await expect(runners.hog(hog, GENERATION)).resolves.toMatchObject({
			result_type: "boolean",
			verdict: true,
		});
	});

	it("classifies sentiment on Clef, and refuses it for good without the binding", async () => {
		const sentiment = evaluation({
			evaluation_type: "sentiment",
			evaluation_config: { source: "user_messages" },
			output_type: "sentiment",
			model_configuration: null,
		});
		const event: GenerationEvent = {
			...GENERATION,
			properties: { $ai_input: [{ role: "user", content: "I love this answer." }] },
		};
		const { transport } = bindingTransport([
			{
				model: "clef-flash",
				answers: {
					sentiment: {
						type: "choice",
						choice: "positive",
						probabilities: { negative: 0.02, neutral: 0.08, positive: 0.9 },
						confidence: 0.9,
					},
				},
				usage: { input_tokens: 61, output_tokens: 0 },
			},
		]);

		const result = await evaluationRunners({ transport, box: null }).sentiment(sentiment, event);
		expect(result).toMatchObject({ result_type: "sentiment", sentiment_label: "positive" });

		await expect(
			evaluationRunners({ transport: noBinding, box: null }).sentiment(sentiment, event),
		).rejects.toBeInstanceOf(NonRetryableRunError);
	});
});
