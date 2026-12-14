/**
 * Requests that came through a service binding's entrypoint: the account's
 * own Workers (agentcalls.ts). A module of its own, so that the main module
 * can mark them without loading what records the API's calls.
 */

const BOUND = new WeakSet<Request>();

/** A request marked as come through an entrypoint, never the internet: its REST calls go unrecorded. */
export function throughBinding(request: Request): Request {
	BOUND.add(request);
	return request;
}

/** Whether a request came through an entrypoint (`throughBinding`). */
export function isThroughBinding(request: Request): boolean {
	return BOUND.has(request);
}
