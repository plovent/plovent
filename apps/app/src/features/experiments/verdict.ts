/**
 * What an experiment's results say to do, said for a person: the verdict's
 * decision and reason (API.md §5.39), as against its `recommendation`,
 * which is written for the agent that asked.
 */

import type { ExperimentResults } from "../../lib/api.ts";

type Verdict = NonNullable<ExperimentResults["verdict"]>;

export function headlineOf(verdict: Verdict): string {
	switch (verdict.decision) {
		case "ship":
			return verdict.variant ? `Ship ${verdict.variant}` : "Ship the winner";
		case "keep_control":
			return "Keep the control";
		case "keep_running":
			return "Keep it running";
		default:
			return "Inconclusive";
	}
}

/** Why, in a sentence: from its reason, and what it was sized for. */
export function whyOf(verdict: Verdict): string {
	const max = (verdict.sized_for as { max_duration_days?: number } | null)?.max_duration_days ?? 28;
	const days = verdict.projected_days === null ? null : Math.ceil(verdict.projected_days);
	switch (verdict.reason as string | null) {
		case "unsized":
			return "Nobody in the control has converted yet, so there's nothing to size it against.";
		case "early_significance":
			return "A variant is ahead, but early results can turn back. It hasn't reached the sample it was sized for.";
		case "trade_off":
			return "The winner made a guardrail metric worse. Whether that's worth it is yours to decide.";
		case "harmed":
			return "A variant is making a guardrail metric worse.";
		case "not_enough_traffic":
			return `At its traffic so far, it can't reach a result within its ${max} days.`;
		case "past_max_duration":
			return `It ran past its ${max} days without a result.`;
		case "ended":
			return "It ended without a result.";
		default:
			if (verdict.decision === "ship") return "It's significantly better on the primary metric.";
			if (verdict.decision === "keep_control")
				return "No variant beat the control by the effect it was sized for.";
			return days === null
				? "No result yet."
				: `About ${days} more ${days === 1 ? "day" : "days"} to a result.`;
	}
}
