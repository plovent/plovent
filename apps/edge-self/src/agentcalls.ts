/**
 * Where the record of each tool call goes (API.md §5.48), an MCP tool call
 * the MCP server noted or a REST request by a limited credential the API
 * noted: the project's library object, a batch at a time off the response
 * path, and nowhere else — never the events' stream nor the usage object —
 * so no call counts toward the project's daily quota or shows in a question.
 * One recorder an isolate, so calls made at once go together. A failure that
 * claims its tool's alert is told to the project's internal destinations as
 * `$agent_tool_failed`, and an answer that claims its tool's recovery as
 * `$agent_tool_recovered`.
 *
 * And which REST requests are recorded: one from the internet, to one of the
 * API's paths, `/v0`'s or PostHog's that the API answers as its own
 * (`isApiPath`), so posthog-cli's call is recorded as the same call by
 * `/v0`'s is. Not the MCP server's own, which it asks the API in-process as
 * each tool call's part, already recorded as that call; nor one through a
 * service binding's entrypoint — the auth Worker's pages', a person's
 * (`AuthPages`), or a site's own Worker's (`Site`). An entrypoint is reached
 * only by a Worker on the account that binds it, and its mark is the
 * `Request` object itself, never a header, so no caller from outside can
 * wear it to hide its calls.
 */

import {
	type AgentCall,
	type ApiOptions,
	isApiPath,
	isFailure,
	toolFailedEvent,
	toolRecoveredEvent,
} from "@plovent/api";
import type { InternalEvent } from "@plovent/destinations";
import { type LibraryDO, objectLibrary } from "@plovent/library";
import { batchedCalls, type RecordedCall } from "@plovent/mcp";

type Recorder = (call: RecordedCall, waitUntil: (promise: Promise<unknown>) => void) => void;
type Tell = (project: string, event: InternalEvent) => Promise<unknown>;
/** How many failures of one tool in 30 minutes tell it failing: the project's `agent_calls.failures_to_tell`. */
type FailuresToTell = (project: string) => Promise<number>;

const recorders = new WeakMap<object, Recorder>();

/**
 * The deployment's recorder of tool calls; none without the library object.
 * A failing tool is told with `tell`, where the deployment has destinations,
 * once as many failed as `failuresToTell` says, read only for a batch that
 * holds a failure; and a tool told failing that answers again, once. A
 * telling that fails gives its claim back, so the tool's next failure, or
 * answer, is told, as PostHog's masker releases what it could not deliver.
 */
export function agentCallsOf(
	env: { LIBRARY?: DurableObjectNamespace<LibraryDO> },
	tell?: Tell,
	failuresToTell?: FailuresToTell,
): Recorder | undefined {
	const { LIBRARY } = env;
	if (!LIBRARY) return undefined;
	let recorder = recorders.get(env);
	if (!recorder) {
		recorder = batchedCalls(async (project, calls) => {
			const library = objectLibrary(LIBRARY, project);
			const threshold =
				failuresToTell && calls.some(isFailure) ? await failuresToTell(project).catch(() => 1) : 1;
			const told = await library.recordAgentCalls(calls, threshold);
			if (!tell) return;
			// A failure not told was never failing to those who hear: its tool's recovery is not told either.
			const untold = new Set<string>();
			for (const call of told.failed) {
				try {
					await tell(project, toolFailedEvent(call));
				} catch (error) {
					console.error(
						"a failing tool not told",
						error instanceof Error ? error.message : "error",
					);
					untold.add(call.tool);
					await library.releaseToolAlert(call.tool, call.at);
				}
			}
			for (const call of told.recovered) {
				if (untold.has(call.tool)) continue;
				try {
					await tell(project, toolRecoveredEvent(call));
				} catch (error) {
					console.error(
						"a recovered tool not told",
						error instanceof Error ? error.message : "error",
					);
					await library.releaseToolRecovery(call.tool, call.at);
				}
			}
		});
		recorders.set(env, recorder);
	}
	return recorder;
}

/** Requests that came through a service binding's entrypoint: the account's own Workers. */
const BOUND = new WeakSet<Request>();

/** A request marked as come through an entrypoint, never the internet: its REST calls go unrecorded. */
export function throughBinding(request: Request): Request {
	BOUND.add(request);
	return request;
}

/**
 * What records a REST request (API.md §5.48): a request from the internet to
 * one of the API's paths, PostHog's among them, where the library object is
 * bound. Nothing for one through an entrypoint, whatever it carries; nor for
 * any other path, ingest's, which the API answers nothing of. The MCP
 * server's calls never come here: they are asked in-process, with options of
 * their own.
 */
export function restCallsOf(
	env: { LIBRARY?: DurableObjectNamespace<LibraryDO> },
	request: Request,
	waitUntil: (promise: Promise<unknown>) => void,
	tell?: Tell,
	failuresToTell?: FailuresToTell,
): Pick<ApiOptions, "agentCalls"> {
	if (BOUND.has(request) || !isApiPath(new URL(request.url).pathname)) return {};
	const recorder = agentCallsOf(env, tell, failuresToTell);
	if (!recorder) return {};
	return {
		agentCalls: (project: string, call: AgentCall) => recorder({ project, call }, waitUntil),
	};
}
