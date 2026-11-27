/**
 * The weekly findings digest as this Worker runs it (API.md §5.58): a
 * Workflow instance a project and week,
 * `FINDINGS_DIGESTS`, started by the hourly cron on Mondays at
 * `FINDINGS_HOUR` UTC, after the daily job has compacted the week's last
 * day. Each instance is named by its project and window's end, so a second
 * start in the hour finds the first.
 */

import {
	digestInstance,
	type FindingsKit,
	type FindingsParams,
	runFindingsDigest,
} from "@plovent/api";
import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";

/** The hour, UTC, Monday's digests start in. */
export const FINDINGS_HOUR = 5;

/** Whether the cron's run is the week's: Monday, at `FINDINGS_HOUR`. */
export function isDigestHour(scheduledTime: number): boolean {
	const at = new Date(scheduledTime);
	return at.getUTCDay() === 1 && at.getUTCHours() === FINDINGS_HOUR;
}

/** The cron's next run of the week's after `scheduledTime`: what the digests' heartbeat is due by, with the cron's allowance. */
export function nextDigestHour(scheduledTime: number): number {
	let at = scheduledTime;
	do at += 3_600_000;
	while (!isDigestHour(at));
	return at;
}

/**
 * How long Cloudflare keeps an instance's params and steps' answers: a week.
 * They hold the digest, counts and the names of what changed, no person's.
 */
export const DIGEST_RETENTION = { successRetention: "7 days", errorRetention: "7 days" } as const;

/** The Workflow class a Worker exports, given what a project's digest reads and tells with. */
export function findingsDigestWorkflow<Env>(
	kit: (env: Env, params: FindingsParams) => Promise<FindingsKit>,
) {
	return class FindingsDigestWorkflow extends WorkflowEntrypoint<Env, FindingsParams> {
		override async run(event: WorkflowEvent<FindingsParams>, step: WorkflowStep): Promise<void> {
			const params = event.payload;
			await runFindingsDigest(
				{ do: (name, config, run) => step.do(name, config as never, run as never) as never },
				await kit(this.env, params),
				params,
			);
		}
	};
}

/**
 * The week's digests started, one instance each project, a hundred a batch;
 * a batch refused (an instance of the week already made) is started one by
 * one, each already made left as it is. Answers how many were started.
 */
export async function startWeeklyDigests(
	workflow: Workflow<FindingsParams>,
	projects: readonly string[],
	at: number,
): Promise<number> {
	let started = 0;
	for (let i = 0; i < projects.length; i += 100) {
		const batch = projects.slice(i, i + 100).map((project) => ({
			id: digestInstance(project, at, "weekly"),
			params: { project, at, by: "weekly" as const },
			retention: DIGEST_RETENTION,
		}));
		try {
			// oxlint-disable-next-line typescript/no-deprecated -- the array form, as the diagnoses' starts use it
			await workflow.createBatch(batch);
			started += batch.length;
		} catch {
			for (const one of batch) {
				try {
					await workflow.create(one);
					started++;
				} catch (error) {
					if (!/already.exists/i.test(error instanceof Error ? error.message : "")) throw error;
				}
			}
		}
	}
	return started;
}
