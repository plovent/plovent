/**
 * A project's site audit as the hourly cron, the API and a run ask it
 * (API.md §5.72): the project's ad accounts object's (`AdsDO`) `audit…`
 * methods, through its stub.
 */

import type { AdsDO } from "../ads/object.ts";
import type { AuditListed, AuditTick } from "./object.ts";
import type { IndexNowPlan, IndexNowPost, IndexNowState } from "./indexnow.ts";
import type { AuditTableKind } from "./tables.ts";
import type { SetupProblem } from "../ads/types.ts";
import type {
	AuditConfig,
	AuditRun,
	AuditRunContext,
	AuditRunOutcome,
	AuditUrl,
	InspectPlan,
} from "./types.ts";

const answered = <T>(call: unknown) => call as Promise<T>;

/** A project's site audit, kept in its ad accounts object. */
export function objectSiteAudit(namespace: DurableObjectNamespace<AdsDO>, project: string) {
	const stub = () => namespace.getByName(`ads:${project}`);
	return {
		tick: (config: AuditConfig | null) =>
			answered<AuditTick>(stub().auditTick(project, structuredClone(config))),
		runs: (limit?: number) => answered<AuditRun[]>(stub().auditRuns(project, limit)),
		tables: () => answered<AuditTableKind[]>(stub().auditTables(project)),
		startRun: (runId: string) =>
			answered<AuditRunContext | null>(stub().auditStartRun(project, runId)),
		active: (runId: string) => answered<boolean>(stub().auditActive(project, runId)),
		listed: (runId: string, listed: AuditListed) =>
			answered<AuditUrl[]>(stub().auditListed(project, runId, structuredClone(listed))),
		fetched: (
			runId: string,
			step: number,
			urls: string[],
			requests: number,
			findings: Record<string, string[]>,
		) =>
			answered<undefined>(
				stub().auditFetched(project, runId, step, urls, requests, structuredClone(findings)),
			),
		inspectPlan: (runId: string) => answered<InspectPlan>(stub().auditInspectPlan(project, runId)),
		inspected: (
			runId: string,
			step: number,
			urls: string[],
			requests: number,
			problems: Array<{ property: string; problem: SetupProblem }>,
		) =>
			answered<undefined>(
				stub().auditInspected(project, runId, step, urls, requests, structuredClone(problems)),
			),
		finishRun: (runId: string, outcome: AuditRunOutcome) =>
			answered<AuditRun | null>(stub().auditFinishRun(project, runId, structuredClone(outcome))),
		tablesMade: (kinds: AuditTableKind[]) =>
			answered<undefined>(stub().auditTablesMade(project, kinds)),
		indexNowPlan: (runId: string) =>
			answered<IndexNowPlan | null>(stub().auditIndexNowPlan(project, runId)),
		indexNowPosted: (
			runId: string,
			post: { host: string; urls: string[]; status: number | null },
		) =>
			answered<IndexNowPost | null>(
				stub().auditIndexNowPosted(project, runId, structuredClone(post)),
			),
		indexNow: (limit?: number) => answered<IndexNowState>(stub().auditIndexNow(project, limit)),
	};
}

export type SiteAuditClient = ReturnType<typeof objectSiteAudit>;
