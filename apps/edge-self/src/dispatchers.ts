/**
 * Destinations', live alerts' and evaluations' dispatchers, which match
 * ingested events to a project's destinations, live alerts and AI
 * evaluations with Hog, and the matching of internal events: loaded the
 * first time a batch or an event is matched (capture.ts), not as a Worker
 * starts.
 */

export { destinationDispatcher, internalEvents, liveDispatcher } from "@plovent/destinations";
export { evaluationDispatcher } from "@plovent/evaluations";
