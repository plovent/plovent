/**
 * A project's AI visibility as the API, the hourly cron and a run ask it
 * (API.md §5.72): the project's ad accounts object's (`AdsDO`) `ai…`
 * methods, through its stub.
 */

import type { AdsDO } from "../ads/object.ts";
import type { SetupProblem } from "../ads/types.ts";
import type {
	AiGate,
	AiProviderChange,
	AiRecorded,
	AiRunContext,
	AiTick,
	AiVisibilityStatus,
	NewAiProvider,
} from "./object.ts";
import type {
	AiCheck,
	AiEngineId,
	AiProvider,
	AiProviderConnection,
	AiStop,
	AiVisibilityConfig,
	AiVisibilityRun,
} from "./types.ts";

const answered = <T>(call: unknown) => call as Promise<T>;

/** A project's AI visibility, kept in its ad accounts object. */
export function objectAiVisibility(namespace: DurableObjectNamespace<AdsDO>, project: string) {
	const stub = () => namespace.getByName(`ads:${project}`);
	return {
		status: () => answered<AiVisibilityStatus>(stub().aiStatus(project)),
		sealed: (provider: AiProvider) => answered<string | null>(stub().aiSealed(project, provider)),
		tick: (config: AiVisibilityConfig | null) =>
			answered<AiTick>(stub().aiTick(project, structuredClone(config))),
		runNow: (config: AiVisibilityConfig | null, by: string | null) =>
			answered<AiTick>(stub().aiRunNow(project, structuredClone(config), by)),
		connect: (input: NewAiProvider, sealed: string) =>
			answered<AiProviderConnection>(stub().aiConnect(project, structuredClone(input), sealed)),
		update: (provider: AiProvider, change: AiProviderChange, sealed?: string) =>
			answered<AiProviderConnection | null>(
				stub().aiUpdate(project, provider, structuredClone(change), sealed),
			),
		remove: (provider: AiProvider) =>
			answered<AiProviderConnection | null>(stub().aiRemove(project, provider)),
		startRun: (runId: string) => answered<AiRunContext | null>(stub().aiStartRun(project, runId)),
		gate: (runId: string, engine: AiEngineId) =>
			answered<AiGate>(stub().aiGate(project, runId, engine)),
		record: (runId: string, check: AiCheck, halt: SetupProblem | null) =>
			answered<AiRecorded>(
				stub().aiRecord(project, runId, structuredClone(check), structuredClone(halt)),
			),
		pending: (limit?: number) => answered<AiCheck[]>(stub().aiPending(project, limit)),
		written: (runId: string, ids: string[]) =>
			answered<undefined>(stub().aiWritten(project, runId, [...ids])),
		finishRun: (runId: string, outcome: { stopped: AiStop | null; error?: SetupProblem | null }) =>
			answered<AiVisibilityRun | null>(
				stub().aiFinishRun(project, runId, structuredClone(outcome)),
			),
	};
}

export type AiVisibilityClient = ReturnType<typeof objectAiVisibility>;
