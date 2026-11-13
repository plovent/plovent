/**
 * Issues' AI diagnoses as this Worker runs them (the urgent errors path's
 * step 12, API.md §5.22): a Workflow instance each, `ISSUE_DIAGNOSES`.
 *
 * Started two ways: by an alert of the site's own code (`first_party`), each
 * instance named by the alert's id, so the alert's send and its shard's late
 * one start it once, and the project's object writes one an incident; and by
 * a person's ask, claimed by the API before it starts.
 */

import { type DiagnosisKit, type DiagnosisParams, runIssueDiagnosis } from "@plovent/api";
import type { IssueStore } from "@plovent/error-tracking";
import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";

/** The Workflow class a Worker exports, given what a project's diagnosis reads and asks with. */
export function issueDiagnosisWorkflow<Env>(
	kit: (env: Env, project: string) => Promise<DiagnosisKit>,
) {
	return class IssueDiagnosisWorkflow extends WorkflowEntrypoint<Env, DiagnosisParams> {
		override async run(event: WorkflowEvent<DiagnosisParams>, step: WorkflowStep): Promise<void> {
			const params = event.payload;
			await runIssueDiagnosis(
				{ do: (name, config, run) => step.do(name, config as never, run as never) as never },
				await kit(this.env, params.project),
				params,
			);
		}
	};
}

/** What an alert says, as a diagnosis reads it: its event's properties. */
export interface AlertEvent {
	uuid: string;
	properties: Record<string, unknown>;
}

/**
 * How long Cloudflare keeps an instance's params and steps' answers: a day,
 * not the account's most. They hold what the model read, a person's
 * exception and recording among it, which an erasure cannot reach there; the
 * diagnosis kept is the project's object's. A late send of an alert past it
 * makes another instance, whose claim the incident's diagnosis refuses.
 */
export const DIAGNOSIS_RETENTION = { successRetention: "1 day", errorRetention: "1 day" } as const;

/** Whether an alert's event starts a diagnosis: one of the site's own code, naming its issue. */
export function diagnosesAlert(event: AlertEvent): boolean {
	return event.properties.first_party === true && typeof event.properties.issue_id === "string";
}

/**
 * The diagnoses alerts of the site's own code start, one an alert: an
 * instance its id names already made is left as it is. Never thrown: a
 * diagnosis not started leaves the alert sent.
 */
export async function startAlertDiagnoses(
	workflow: Workflow<DiagnosisParams>,
	project: string,
	events: readonly AlertEvent[],
	/** Where each alert's exception is kept, for a person's ask before the table has it. */
	store?: Pick<IssueStore, "keepAlertExceptions">,
): Promise<void> {
	if (store) {
		await store
			.keepAlertExceptions(
				events.map((event) => event.properties),
				Date.now(),
			)
			.catch((error: unknown) => {
				console.error("issue diagnoses: alerts' exceptions not kept", error);
			});
	}
	const wanted = events.filter(diagnosesAlert);
	if (wanted.length === 0) return;
	try {
		// oxlint-disable-next-line typescript/no-deprecated -- the array form, which passes over an id already started; the object form answers it as an error, a change to make with a deployment to check it on
		await workflow.createBatch(
			wanted.map((event) => ({
				id: `alert-${event.uuid}`,
				params: {
					project,
					issue_id: event.properties.issue_id as string,
					by: "incident" as const,
					alert: event.properties,
				},
				retention: DIAGNOSIS_RETENTION,
			})),
		);
	} catch (error) {
		// One made already (a late send of the same alert) fails the batch: each made alone.
		await Promise.all(
			wanted.map((event) =>
				workflow
					.create({
						id: `alert-${event.uuid}`,
						params: {
							project,
							issue_id: event.properties.issue_id as string,
							by: "incident" as const,
							alert: event.properties,
						},
						retention: DIAGNOSIS_RETENTION,
					})
					.catch(() => undefined),
			),
		);
		if (!(error instanceof Error && /already exists/i.test(error.message))) {
			console.error("issue diagnoses: an alert's not started at once", error);
		}
	}
}

/** A person's ask, claimed already by the API: a new instance. */
export async function startAskedDiagnosis(
	workflow: Workflow<DiagnosisParams>,
	project: string,
	issueId: string,
): Promise<void> {
	await workflow.create({
		id: `person-${crypto.randomUUID()}`,
		params: { project, issue_id: issueId, by: "asked", again: true, claimed: true },
		retention: DIAGNOSIS_RETENTION,
	});
}
