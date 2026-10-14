/**
 * The `EVALUATION_UNITS` Workflow: one instance per evaluation and trace or
 * session unit, started by the consumer when the unit's first generation
 * matches (`consumer.ts`, `dispatch.ts`'s `unitInstanceId`), which settles
 * the unit and then judges it whole (`aggregate.ts`) — PostHog's
 * `run-aggregate-evaluation` Temporal workflow
 * (posthog/temporal/ai_observability/run_aggregate_evaluation.py at
 * 019dfc5109), whose workflow id makes a unit judged once, as the instance
 * id does here.
 *
 * A live unit's clock starts when its instance was created, PostHog's
 * workflow start: the server's time when the unit was first matched, not
 * the client's `first_seen`, which a skewed clock could put hours off. The
 * project's flags object, its reads and its runs are the deployment's: a
 * Worker hands them in, as alert checks are handed theirs.
 */

import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import {
	type AggregateDeps,
	runAggregateEvaluation,
	type UnitRunResult,
	type UnitSteps,
} from "./aggregate.ts";
import type { UnitParams } from "./types.ts";

/**
 * The Workflow class a Worker exports, given what a unit's run needs of the
 * deployment for one project, from the Worker's bindings.
 */
export function evaluationUnitsWorkflow<Env>(depsOf: (env: Env, project: string) => AggregateDeps) {
	return class EvaluationUnitsWorkflow extends WorkflowEntrypoint<Env, UnitParams> {
		override async run(
			event: Readonly<WorkflowEvent<UnitParams>>,
			step: WorkflowStep,
		): Promise<UnitRunResult> {
			const params = event.payload;
			const steps: UnitSteps = {
				do: (name, config, run) => step.do(name, config, run as never) as never,
				sleep: (name, ms) => step.sleep(name, ms),
			};
			return runAggregateEvaluation(
				steps,
				params,
				depsOf(this.env, params.project),
				event.timestamp.getTime(),
			);
		}
	};
}
