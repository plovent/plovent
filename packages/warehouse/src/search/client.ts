/**
 * A project's Search Console connections as the API and a read ask them
 * (API.md §5.72): the project's ad accounts object's (`AdsDO`) `search…`
 * methods, through its stub.
 */

import type { AdsDO } from "../ads/object.ts";
import type {
	NewSearchConnection,
	SearchPageDay,
	SearchConnectionChange,
	SearchNotStarted,
	SearchRunContext,
	SearchTest,
} from "./object.ts";
import type { SearchTableKind } from "./tables.ts";
import type { SearchConnection, SearchRun, SearchRunOutcome } from "./types.ts";

const answered = <T>(call: unknown) => call as Promise<T>;

/** A project's Search Console connections, kept in its ad accounts object. */
export function objectSearchConsole(namespace: DurableObjectNamespace<AdsDO>, project: string) {
	const stub = () => namespace.getByName(`ads:${project}`);
	return {
		list: () => answered<SearchConnection[]>(stub().searchList(project)),
		get: (id: string) => answered<SearchConnection | null>(stub().searchGet(project, id)),
		byProperty: (property: string) =>
			answered<SearchConnection | null>(stub().searchByProperty(project, property)),
		sealed: (id: string) => answered<string | null>(stub().searchSealed(project, id)),
		runs: (id: string, limit?: number) =>
			answered<SearchRun[]>(stub().searchRuns(project, id, limit)),
		tables: () => answered<SearchTableKind[]>(stub().searchTables(project)),
		connect: (input: NewSearchConnection, sealed: string, test: SearchTest | null) =>
			answered<SearchConnection>(
				stub().searchConnect(project, structuredClone(input), sealed, structuredClone(test)),
			),
		recordTest: (id: string, test: SearchTest) =>
			answered<SearchConnection | null>(
				stub().searchRecordTest(project, id, structuredClone(test)),
			),
		update: (id: string, change: SearchConnectionChange, sealed?: string) =>
			answered<SearchConnection | null>(
				stub().searchUpdate(project, id, structuredClone(change), sealed),
			),
		remove: (id: string) => answered<SearchConnection | null>(stub().searchRemove(project, id)),
		syncNow: (id: string, by: string | null) =>
			answered<SearchRun | SearchNotStarted | null>(stub().searchSyncNow(project, id, by)),
		startRun: (runId: string) =>
			answered<SearchRunContext | null>(stub().searchStartRun(project, runId)),
		active: (runId: string) => answered<boolean>(stub().searchActive(project, runId)),
		finishRun: (runId: string, outcome: SearchRunOutcome) =>
			answered<SearchRun | null>(stub().searchFinishRun(project, runId, structuredClone(outcome))),
		tablesMade: (kinds: SearchTableKind[]) =>
			answered<undefined>(stub().searchTablesMade(project, kinds)),
		pageImpressions: (runId: string, days: SearchPageDay[]) =>
			answered<undefined>(stub().searchPageImpressions(project, runId, structuredClone(days))),
	};
}

export type SearchConsoleClient = ReturnType<typeof objectSearchConsole>;
