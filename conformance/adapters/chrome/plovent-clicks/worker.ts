/*
 * plovent served locally for the real-browser clicks check
 * (../plovent-clicks.js): the edge's router as a deployment runs it, under
 * `wrangler dev`, which runs it in workerd. A project that records heatmaps
 * and captures dead clicks (`heatmaps_opt_in`, `capture_dead_clicks`), as
 * remote config tells the browser library; events and heatmap points kept in
 * memory; and three routes of its own for the check to read back what reached
 * it: `/__seen`, each request's method and path, `/__events`, the events the
 * sink was handed with their element chains, and `/__heatmaps`, the points.
 * Part of plovent (Apache-2.0).
 */

import { handleRequest } from "../../../../packages/edge/src/index.ts";

const TOKEN = "phc_plovent_real_browsers";

const seen: Array<{ method: string; path: string; contentType: string | null; origin: string | null }> = [];
const events: Array<{ event: string; properties: Record<string, unknown>; elements_chain: string | null }> = [];
const points: unknown[] = [];

const deps = {
	tenants: {
		byToken: async (token: string) =>
			token === TOKEN
				? {
						project_id: "p1",
						enabled: true,
						quota: null,
						heatmaps_opt_in: true,
						capture_dead_clicks: true,
					}
				: null,
	},
	// everyone is a person of their own, as in the router's tests
	people: {
		touches: 0,
		process: async (_project: string, distinctId: string, steps: unknown[]) => ({
			results: steps.map(() => ({ person_id: `person_${distinctId}`, properties: {}, created_at: 0 })),
			cached: false,
		}),
		lookup: async () => null,
	},
	sink: {
		// a canonical event's properties are JSON text, its chain a column of its own
		emit: async (emitted: Array<{ event: string; properties: string; elements_chain: string | null }>) => {
			events.push(
				...emitted.map(({ event, properties, elements_chain }) => ({
					event,
					properties: JSON.parse(properties),
					elements_chain,
				})),
			);
			return undefined;
		},
	},
	heatmaps: {
		emit: async (rows: unknown[]) => {
			points.push(...rows);
		},
	},
	meter: { record: () => {} },
	clock: { now: () => Date.now() },
};

export default {
	async fetch(request: Request): Promise<Response> {
		const url = new URL(request.url);
		if (url.pathname === "/__seen") return Response.json(seen);
		if (url.pathname === "/__events") return Response.json(events);
		if (url.pathname === "/__heatmaps") return Response.json(points);
		seen.push({
			method: request.method,
			path: url.pathname,
			contentType: request.headers.get("content-type"),
			origin: request.headers.get("origin"),
		});
		return handleRequest(request, { deps: deps as never });
	},
};
