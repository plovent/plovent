/**
 * A flag's outcome as `/flags` carries it (FLAGS.md §3).
 *
 * - **v3, the response**: the Rules v2 record (PostHog#107732). The typed
 *   value, the contract's reason, and the deciding rule's fields that
 *   `rules/response_presence.json` requires of that reason. Seeds never
 *   leave the server.
 * - **v2, the legacy projection**, for PostHog's SDKs, which all still ask
 *   for it. Delete it, and its tests, once they ask for v3. It follows how
 *   PostHog's service projects a config version 2 flag (`get_match_v2` in
 *   `rust/feature-flags/src/flags/flag_matching.rs`, and PostHog#107733 for
 *   strings):
 *   - a boolean is `enabled`, a string is `enabled` with the string as
 *     `variant`, a number or an object is `enabled` with its JSON as the
 *     payload, and a default left to the caller is off (the contract's
 *     legacy rendering, 2.3.0; PostHog#107733);
 *   - the reason is Rules v1's: a group flag whose group the request does
 *     not name is `no_group_type`, off;
 *   - PostHog has not projected experiments yet. Here an experiment's
 *     variant gives its value like any rule, and the reasons Rules v1 has no
 *     word for (`experiment_paused`, `cookieless_control`, `bot_control`, `arm_cut`,
 *     `global_holdout`, `router`, `routed`, `url_expanded`, `dependency_error`)
 *     are sent as they are.
 */

import type { EvaluationError, FlagResult, Outcome } from "@plovent/flags/portable";
import type { FeatureFlagDetail, FeatureFlagRecord } from "@plovent/wire-posthog";

/** Why a flag failed, for a person reading the response. */
const FAILURES: Record<EvaluationError | "dependency_error", string> = {
	missing_context: "A rule needs a person property that is not known",
	invalid_property: "A rule compares a person property that cannot be compared that way",
	invalid_regex: "A rule's regular expression cannot run",
	person_unavailable: "The person's stored properties could not be read",
	group_unavailable: "The group's stored properties could not be read",
	dependency_error: "A flag or cohort this one depends on is missing, in a cycle, or failed",
};

const failureOf = (outcome: Outcome): string | null =>
	outcome.reason === "error"
		? FAILURES[outcome.error]
		: outcome.reason === "dependency_error"
			? FAILURES.dependency_error
			: null;

/** The rule's place, counted from one as people read it. */
const nth = (outcome: Outcome) => ("rule" in outcome ? outcome.rule.index + 1 : 0);

function v3Description(outcome: Outcome): string {
	const n = nth(outcome);
	switch (outcome.reason) {
		case "targeting_match":
			return `Matched rule ${n}`;
		case "experiment_split":
			return `Assigned variant ${outcome.variant_key} by rule ${n}`;
		case "rollout_miss":
			return `Rule ${n} rollout miss`;
		case "experiment_paused":
			return `Rule ${n}'s experiment is paused`;
		case "holdout":
			return `Held out by rule ${n}`;
		case "cookieless_control":
			return `Rule ${n} holds cookieless visitors in its control`;
		case "bot_control":
			return `Rule ${n} shows bots its control`;
		case "arm_cut":
			return `Rule ${n} shows its control in place of a cut variant`;
		case "global_holdout":
			return `Rule ${n} shows its control to the global holdout`;
		case "router":
			return outcome.held
				? `Rule ${n} holds this visitor in the router's holdout`
				: `Routed to variant ${outcome.variant_key} by rule ${n}`;
		case "routed":
			return `Rule ${n} shows its control: a router decides its slot`;
		case "url_expanded":
			return "Tagged by an ad, landed off the router's pages";
		case "no_rule_match":
			return "No rule matched";
		case "missing_group_key":
			return "The request names no group of the flag's group type";
		default:
			return failureOf(outcome) as string;
	}
}

/** Records for `/flags`: v3, and what a request naming no version gets. */
export function v3Records(
	flags: ReadonlyMap<string, FlagResult>,
): Record<string, FeatureFlagRecord> {
	const out: Record<string, FeatureFlagRecord> = {};
	for (const [key, flag] of flags) {
		const { outcome } = flag;
		const failed = failureOf(outcome) !== null;
		const metadata: FeatureFlagRecord["metadata"] = {
			id: flag.id,
			version: flag.version,
			config_version: 2,
			description: null,
			payload: null,
			has_experiment: flag.has_experiment,
		};
		if ("rule" in outcome) {
			metadata.rule_type = outcome.rule.rule_type;
			metadata.rule_id = outcome.rule.id;
		}
		if ("experiment_id" in outcome && outcome.experiment_id !== undefined) {
			metadata.experiment_id = outcome.experiment_id;
		}
		if (
			outcome.reason === "experiment_split" ||
			outcome.reason === "cookieless_control" ||
			outcome.reason === "bot_control" ||
			outcome.reason === "arm_cut" ||
			outcome.reason === "global_holdout" ||
			outcome.reason === "router" ||
			outcome.reason === "routed"
		) {
			metadata.variant_key = outcome.variant_key;
		}
		// A bandit's version, which the exposure reports for the results to read (§5.59).
		if (outcome.reason === "experiment_split" && outcome.weights_version !== undefined) {
			metadata.weights_version = outcome.weights_version;
		}
		// A contextual policy's decision, which the exposure reports for its training (§5.59).
		if (outcome.reason === "experiment_split" && outcome.policy) {
			metadata.policy = { ...outcome.policy };
		}
		if (outcome.reason === "holdout") metadata.holdout_id = outcome.holdout_id;
		if (outcome.reason === "router" && outcome.holdout_id !== undefined) {
			metadata.holdout_id = outcome.holdout_id;
		}
		out[key] = {
			key,
			value: "value" in outcome ? outcome.value : null,
			...(failed ? { failed: true as const } : {}),
			reason: {
				code: outcome.reason,
				condition_index: "rule" in outcome ? outcome.rule.index : null,
				description: v3Description(outcome),
			},
			metadata,
		};
	}
	return out;
}

// The legacy v2 projection, below: delete it once PostHog's SDKs ask for v3.

function v2Reason(outcome: Outcome): FeatureFlagDetail["reason"] {
	const index = "rule" in outcome ? outcome.rule.index : null;
	switch (outcome.reason) {
		case "targeting_match":
		case "experiment_split":
			return {
				code: "condition_match",
				condition_index: index,
				description: `Matched condition set ${nth(outcome)}`,
			};
		case "rollout_miss":
			return {
				code: "out_of_rollout_bound",
				condition_index: index,
				description: "Out of rollout bound",
			};
		case "holdout":
			return {
				code: "holdout_condition_value",
				condition_index: index,
				description: "Holdout condition value",
			};
		case "experiment_paused":
			return {
				code: "experiment_paused",
				condition_index: index,
				description: "Experiment paused",
			};
		case "cookieless_control":
			return {
				code: "cookieless_control",
				condition_index: index,
				description: "Cookieless visitors held in the control",
			};
		case "bot_control":
			return {
				code: "bot_control",
				condition_index: index,
				description: "Bots shown the control",
			};
		case "arm_cut":
			return {
				code: "arm_cut",
				condition_index: index,
				description: "Control shown in place of a cut variant",
			};
		case "global_holdout":
			return {
				code: "global_holdout",
				condition_index: index,
				description: "Control shown to the global holdout",
			};
		case "router":
			return {
				code: "router",
				condition_index: index,
				description: outcome.held ? "Held in the router's holdout" : "Routed by a router",
			};
		case "routed":
			return {
				code: "routed",
				condition_index: index,
				description: "Control shown where a router decides the slot",
			};
		case "url_expanded":
			return {
				code: "url_expanded",
				condition_index: null,
				description: "Tagged by an ad, landed off the router's pages",
			};
		case "no_rule_match":
			return {
				code: "no_condition_match",
				condition_index: null,
				description: "No matching condition set",
			};
		case "missing_group_key":
			return { code: "no_group_type", condition_index: null, description: "No group type" };
		case "error":
			return {
				code:
					outcome.error === "person_unavailable" || outcome.error === "group_unavailable"
						? "database_unavailable"
						: "flag_evaluation_error",
				condition_index: null,
				description: FAILURES[outcome.error],
			};
		case "dependency_error":
			return {
				code: "dependency_error",
				condition_index: null,
				description: FAILURES.dependency_error,
			};
	}
}

/** Records for `/flags?v=2`, the legacy projection. */
export function v2Details(
	flags: ReadonlyMap<string, FlagResult>,
): Record<string, FeatureFlagDetail> {
	const out: Record<string, FeatureFlagDetail> = {};
	for (const [key, flag] of flags) {
		const { outcome } = flag;
		const failed = failureOf(outcome) !== null;
		const value = "value" in outcome ? outcome.value : null;
		// Zero and the empty object are values: on, with the value as the payload.
		const typed = typeof value === "number" || (value !== null && typeof value === "object");
		out[key] = {
			key,
			enabled: value === true || typeof value === "string" || typed,
			variant: typeof value === "string" ? value : null,
			...(failed ? { failed: true as const } : {}),
			reason: v2Reason(outcome),
			metadata: {
				id: flag.id,
				version: flag.version,
				description: null,
				payload: typed ? JSON.stringify(value) : null,
				has_experiment: flag.has_experiment,
			},
		};
	}
	return out;
}
