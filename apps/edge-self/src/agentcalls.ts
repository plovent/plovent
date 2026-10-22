/**
 * Where the record of each tool call goes (API.md §5.48), an MCP tool call
 * the MCP server noted or a REST request by a limited credential the API
 * noted: the project's library object, a batch at a time off the response
 * path, and nowhere else — never the events' stream nor the usage object —
 * so no call counts toward the project's daily quota or shows in a question.
 * One recorder an isolate, so calls made at once go together. A failure that
 * claims its tool's alert is told to the project's internal destinations as
 * `$agent_tool_failed`.
 *
 * And which REST requests are recorded: one from the internet. Not the MCP
 * server's own, which it asks the API in-process as each tool call's part,
 * already recorded as that call; nor one through a service binding's
 * entrypoint — the auth Worker's pages', a person's (`AuthPages`), or a
 * site's own Worker's (`Site`). An entrypoint is reached only by a Worker on
 * the account that binds it, and its mark is the `Request` object itself,
 * never a header, so no caller from outside can wear it to hide its calls.
 */

import { type AgentCall, type ApiOptions, toolFailedEvent } from "@plovent/api";
import type { InternalEvent } from "@plovent/destinations";
import { type LibraryDO, objectLibrary } from "@plovent/library";
import { batchedCalls, type RecordedCall } from "@plovent/mcp";

type Recorder = (call: RecordedCall, waitUntil: (promise: Promise<unknown>) => void) => void;
type Tell = (project: string, event: InternalEvent) => Promise<unknown>;

const recorders = new WeakMap<object, Recorder>();

/**
 * The deployment's recorder of tool calls; none without the library object.
 * A failing tool is told with `tell`, where the deployment has destinations;
 * a telling that fails gives its claim back, so the tool's next failure is
 * told, as PostHog's masker releases what it could not deliver.
 */
export function agentCallsOf(
	env: { LIBRARY?: DurableObjectNamespace<LibraryDO> },
	tell?: Tell,
): Recorder | undefined {
	const { LIBRARY } = env;
	if (!LIBRARY) return undefined;
	let recorder = recorders.get(env);
	if (!recorder) {
		recorder = batchedCalls(async (project, calls) => {
			const library = objectLibrary(LIBRARY, project);
			const failing = await library.recordAgentCalls(calls);
			if (!tell) return;
			for (const call of failing) {
				try {
					await tell(project, toolFailedEvent(call));
				} catch (error) {
					console.error(
						"a failing tool not told",
						error instanceof Error ? error.message : "error",
					);
					await library.releaseToolAlert(call.tool, call.at);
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
 * What records a REST request (API.md §5.48): a request from the internet,
 * where the library object is bound. Nothing for one through an entrypoint,
 * whatever it carries. The MCP server's calls never come here: they are
 * asked in-process, with options of their own.
 */
export function restCallsOf(
	env: { LIBRARY?: DurableObjectNamespace<LibraryDO> },
	request: Request,
	waitUntil: (promise: Promise<unknown>) => void,
	tell?: Tell,
): Pick<ApiOptions, "agentCalls"> {
	if (BOUND.has(request)) return {};
	const recorder = agentCallsOf(env, tell);
	if (!recorder) return {};
	return {
		agentCalls: (project: string, call: AgentCall) => recorder({ project, call }, waitUntil),
	};
}
