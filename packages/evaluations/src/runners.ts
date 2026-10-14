/**
 * How each kind of evaluation runs on a deployment (API.md §5.43): the
 * judge through the model client, on Workers AI or a provider key opened
 * with `ENCRYPTION_KEY`; Hog on the Hog VM; sentiment on Clef. What the
 * consumer (`consumer.ts`), a unit's Workflow and a one-off run call.
 */

import type { SecretBox } from "@plovent/secrets";
import type { EvaluationRunners } from "./consumer.ts";
import { runHogEvalForEvent } from "./hog.ts";
import { executeLlmJudge } from "./judge.ts";
import type { ModelTransport } from "./models/types.ts";
import { NonRetryableRunError } from "./runerror.ts";
import { clefSentimentClassifier, runSentimentEval } from "./sentiment.ts";

/** What the runners call with: where model calls go, and what opens provider keys. */
export interface RunnerKit {
	transport: ModelTransport;
	/** `ENCRYPTION_KEY`'s box; null where it is not set, and no provider key can be opened. */
	box: SecretBox | null;
}

/**
 * Why a judge on the deployment's own models cannot run here, if it cannot:
 * no `AI` binding, which Workers AI and AI Gateway's catalogue both run
 * through, or no gateway for the catalogue. Such a run could never succeed,
 * so none is tried again.
 */
function keylessUnavailable(
	provider: string | undefined,
	transport: ModelTransport,
): string | null {
	if (provider !== "workers_ai" && provider !== "ai_gateway") return null;
	if (!transport.ai)
		return "This deployment has no AI binding, which Workers AI and AI Gateway's catalogue run through.";
	if (provider === "ai_gateway" && !transport.gateway)
		return "This deployment names no AI Gateway (AI_GATEWAY), whose catalogue the judge's model is from.";
	return null;
}

/** The runners for a deployment. */
export function evaluationRunners(kit: RunnerKit): EvaluationRunners {
	const classify = clefSentimentClassifier(kit.transport);
	return {
		judge: async (evaluation, event, context) => {
			const unavailable = keylessUnavailable(
				evaluation.model_configuration?.provider,
				kit.transport,
			);
			if (unavailable) throw new NonRetryableRunError(unavailable);
			return executeLlmJudge(evaluation, event, context, kit);
		},
		hog: runHogEvalForEvent,
		sentiment: async (evaluation, event) => {
			// Clef runs on the binding: without it no run could succeed, so none is tried again.
			if (!kit.transport.ai)
				throw new NonRetryableRunError(
					"Sentiment evaluations run on Workers AI's Clef, and this deployment has no AI binding.",
				);
			return runSentimentEval(evaluation, event, classify);
		},
	};
}
