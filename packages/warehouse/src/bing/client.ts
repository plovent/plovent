/**
 * A project's Bing Webmaster Tools connections as the API and a read ask
 * them (API.md §5.72): the project's ad accounts object's (`AdsDO`)
 * `bing…` methods, through its stub.
 */

import type { AdsDO } from "../ads/object.ts";
import type {
	BingConnectionChange,
	BingNotStarted,
	BingRunContext,
	BingTest,
	NewBingConnection,
} from "./object.ts";
import type { BingTableKind } from "./tables.ts";
import type { BingConnection, BingRun, BingRunOutcome } from "./types.ts";

const answered = <T>(call: unknown) => call as Promise<T>;

/** A project's Bing Webmaster Tools connections, kept in its ad accounts object. */
export function objectBingWebmaster(namespace: DurableObjectNamespace<AdsDO>, project: string) {
	const stub = () => namespace.getByName(`ads:${project}`);
	return {
		list: () => answered<BingConnection[]>(stub().bingList(project)),
		get: (id: string) => answered<BingConnection | null>(stub().bingGet(project, id)),
		sealed: (id: string) => answered<string | null>(stub().bingSealed(project, id)),
		runs: (id: string, limit?: number) => answered<BingRun[]>(stub().bingRuns(project, id, limit)),
		tables: () => answered<BingTableKind[]>(stub().bingTables(project)),
		connect: (input: NewBingConnection, sealed: string, test: BingTest | null) =>
			answered<BingConnection>(
				stub().bingConnect(project, structuredClone(input), sealed, structuredClone(test)),
			),
		recordTest: (id: string, test: BingTest) =>
			answered<BingConnection | null>(stub().bingRecordTest(project, id, structuredClone(test))),
		update: (id: string, change: BingConnectionChange, sealed?: string) =>
			answered<BingConnection | null>(
				stub().bingUpdate(project, id, structuredClone(change), sealed),
			),
		remove: (id: string) => answered<BingConnection | null>(stub().bingRemove(project, id)),
		syncNow: (id: string, by: string | null) =>
			answered<BingRun | BingNotStarted | null>(stub().bingSyncNow(project, id, by)),
		startRun: (runId: string) =>
			answered<BingRunContext | null>(stub().bingStartRun(project, runId)),
		active: (runId: string) => answered<boolean>(stub().bingActive(project, runId)),
		finishRun: (runId: string, outcome: BingRunOutcome) =>
			answered<BingRun | null>(stub().bingFinishRun(project, runId, structuredClone(outcome))),
		tablesMade: (kinds: BingTableKind[]) =>
			answered<undefined>(stub().bingTablesMade(project, kinds)),
	};
}

export type BingWebmasterClient = ReturnType<typeof objectBingWebmaster>;
