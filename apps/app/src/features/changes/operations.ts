/**
 * What a change request asks, as a person says it (API.md §5.45): its
 * operation in words, and what its body sets, where it's a share or a
 * variant. Shared by a flag's or an experiment's waiting requests and the
 * approvals pages.
 */

import type { ChangeRequestObject } from "../../lib/api.ts";

/** The routes' operations, as a person says them. */
export const OPERATIONS: Record<string, string> = {
	createFlag: "make the flag",
	updateFlag: "change the flag",
	deleteFlag: "delete the flag",
	setFlagRollout: "change the flag's rollout",
	enableFlag: "turn the flag on",
	disableFlag: "turn the flag off",
	setFlagGuardrails: "change the flag's guardrails",
	createExperiment: "make the experiment",
	duplicateExperiment: "copy the experiment",
	updateExperiment: "change the experiment",
	launchExperiment: "launch the experiment",
	pauseExperiment: "pause the experiment",
	resumeExperiment: "resume the experiment",
	endExperiment: "end the experiment",
	shipExperimentVariant: "ship a variant",
	setExperimentRollout: "change the experiment's rollout",
	setExperimentGuardrails: "restore the experiment's cut variants",
	resetExperiment: "reset the experiment",
	archiveExperiment: "archive the experiment",
	unarchiveExperiment: "bring the experiment back",
	revertActivity: "put a change back",
	createWebExperiment: "make the web experiment",
	updateWebExperiment: "change the web experiment",
	launchWebExperiment: "launch the web experiment",
	createSurvey: "make the survey",
	updateSurvey: "change the survey",
	launchSurvey: "launch the survey",
	createFeature: "make the early access feature",
	updateFeature: "change the early access feature",
	updateCohort: "change the cohort",
	addCohortPersons: "add people to the cohort",
	removeCohortPersons: "take people out of the cohort",
	createSkill: "make a skill",
	publishSkill: "publish the skill",
	createHogFunction: "make a destination",
	updateHogFunction: "change the destination",
	createAlertDestination: "make an alert's destination",
	updateInsight: "change the insight",
	updateDashboard: "change the dashboard",
	updateAlert: "change the alert",
	deleteAlert: "delete the alert",
	updateBudget: "change the monthly budget",
	createSuppressionRule: "suppress errors",
	updateSuppressionRule: "change an error suppression rule",
	updateThresholdConfig: "turn the error threshold off",
};

/** An operation in words: its own where it has some, else its name. */
export const operationWords = (operation: string) => OPERATIONS[operation] ?? operation;

/** What a request's body asks, where it's a share or a variant. */
export function askedOf(request: Pick<ChangeRequestObject, "body">): string | null {
	const body = request.body as Record<string, unknown> | null;
	if (!body || typeof body !== "object") return null;
	if (typeof body.rollout_percentage === "number") return `to ${body.rollout_percentage}%`;
	if (typeof body.variant_key === "string") return `: ${body.variant_key}`;
	return null;
}

/** A request's statuses, as the page says them. */
export const STATUSES: Record<ChangeRequestObject["status"], string> = {
	pending: "Waiting",
	applying: "Being made",
	applied: "Approved and made",
	denied: "Denied",
	expired: "Expired",
	failed: "Approved, not made",
};

/** How its checks came out, in brief: none, or each kind counted. */
export function checksSummary(request: Pick<ChangeRequestObject, "evidence">): string | null {
	const checks = request.evidence?.checks ?? [];
	if (!checks.length) return null;
	const counted = (status: "pass" | "warn" | "fail") =>
		checks.filter((check) => check.status === status).length;
	return (
		[
			["fail", counted("fail")],
			["warn", counted("warn")],
			["pass", counted("pass")],
		] as const
	)
		.filter(([, n]) => n > 0)
		.map(
			([status, n]) =>
				`${n} ${status === "fail" ? "failed" : status === "warn" ? "warned" : "passed"}`,
		)
		.join(", ");
}
