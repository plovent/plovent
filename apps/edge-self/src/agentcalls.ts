/**
 * Where the MCP server's record of each tool call goes (API.md §5.48): the
 * project's library object, a batch at a time off the response path, and
 * nowhere else — never the events' stream nor the usage object — so no call
 * counts toward the project's daily quota or shows in a question. One
 * recorder an isolate, so calls made at once go together.
 */

import { type LibraryDO, objectLibrary } from "@plovent/library";
import { batchedCalls, type RecordedCall } from "@plovent/mcp";

type Recorder = (call: RecordedCall, waitUntil: (promise: Promise<unknown>) => void) => void;

const recorders = new WeakMap<object, Recorder>();

/** The deployment's recorder of tool calls; none without the library object. */
export function agentCallsOf(env: {
	LIBRARY?: DurableObjectNamespace<LibraryDO>;
}): Recorder | undefined {
	const { LIBRARY } = env;
	if (!LIBRARY) return undefined;
	let recorder = recorders.get(env);
	if (!recorder) {
		recorder = batchedCalls((project, calls) =>
			objectLibrary(LIBRARY, project).recordAgentCalls(calls),
		);
		recorders.set(env, recorder);
	}
	return recorder;
}
