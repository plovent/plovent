/**
 * The result a run answers when it judges nothing: PostHog's
 * `build_skipped_evaluation_result`
 * (posthog/temporal/ai_observability/evaluation_types.py at 019dfc5109).
 * A boolean skip carries `verdict` (`false`, or null where N/A is allowed),
 * numeric and categorical ones none; one that allows N/A says it does not
 * apply.
 */

import type { EvaluationResult } from "./types.ts";

export function buildSkippedEvaluationResult(options: {
	outputType: string;
	allowsNa: boolean;
	reasoning: string;
	skipReason: string;
	verdict?: boolean | null;
}): EvaluationResult {
	const { outputType, allowsNa, reasoning, skipReason } = options;
	const verdict = options.verdict === undefined ? false : options.verdict;
	const result: EvaluationResult = {
		result_type:
			outputType === "categorical"
				? "categorical"
				: outputType === "numeric"
					? "numeric"
					: "boolean",
		reasoning,
		allows_na: allowsNa,
		skipped: true,
		skip_reason: skipReason,
	};
	if (outputType !== "numeric" && outputType !== "categorical")
		result.verdict = allowsNa ? null : verdict;
	if (allowsNa) result.applicable = false;
	return result;
}
