/*
 * plovent served locally for the real-browser replay check
 * (../plovent-replay.js): the edge's router as a deployment runs it, its
 * recordings kept in memory, under `wrangler dev`, which runs it in workerd.
 * A project that records with console lines, network timing and canvases on,
 * as remote config tells the browser library; and three routes of its own for
 * the check to read back what reached it: `/__seen`, each request's method
 * and path, `/__recordings`, each stored line, and `/__events`, the events
 * the sink was handed. Part of plovent (Apache-2.0).
 */

import { MemoryRecordingSink, MemoryRecordingStore } from "../../../../packages/adapters/src/recordings.ts";
import { handleRequest } from "../../../../packages/edge/src/index.ts";
import { decompressBlock } from "../../../../packages/replay/src/index.ts";

const TOKEN = "phc_plovent_real_browsers";

const store = new MemoryRecordingStore();
const rows = new MemoryRecordingSink();
const seen: Array<{ method: string; path: string; contentType: string | null; origin: string | null }> = [];
const events: Array<{ event: string; properties: Record<string, unknown> }> = [];

const deps = {
	tenants: {
		byToken: async (token: string) =>
			token === TOKEN
				? {
						project_id: "p1",
						enabled: true,
						quota: null,
						session_recording: { retention: "30d", console_logs: true },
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
		// a canonical event's properties are JSON text
		emit: async (emitted: Array<{ event: string; properties: string }>) => {
			events.push(...emitted.map(({ event, properties }) => ({ event, properties: JSON.parse(properties) })));
			return undefined;
		},
	},
	meter: { record: () => {} },
	clock: { now: () => Date.now() },
};

// The project's settings as the flags object's copy has them (API.md §5.16).
const flags = {
	definitions: async (now: number) => ({
		flags: [],
		cohorts: [],
		tallies: [],
		tallyZone: "UTC",
		surveys: [],
		surveysOptIn: false,
		groupTypes: {},
		revision: 1,
		read_at: now,
		capturePerformance: true,
		sessionReplay: { session_replay_config: { record_canvas: true } },
	}),
	person: async () => null,
	timezone: "UTC",
	geoip: {},
};

export default {
	async fetch(request: Request): Promise<Response> {
		const url = new URL(request.url);
		if (url.pathname === "/__seen") return Response.json(seen);
		if (url.pathname === "/__events") return Response.json(events);
		if (url.pathname === "/__recordings") {
			const lines: unknown[] = [];
			for (const { key } of await store.list("recordings/")) {
				const bytes = await store.get(key);
				if (!bytes) continue;
				for (const line of (await decompressBlock(bytes)).split("\n").filter(Boolean)) {
					lines.push(JSON.parse(line));
				}
			}
			return Response.json({ lines, rows: rows.rows });
		}
		seen.push({
			method: request.method,
			path: url.pathname,
			contentType: request.headers.get("content-type"),
			origin: request.headers.get("origin"),
		});
		return handleRequest(request, {
			deps: deps as never,
			recordings: { store, rows },
			flags: () => flags as never,
		});
	},
};
