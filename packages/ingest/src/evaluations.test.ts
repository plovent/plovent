/**
 * The pipeline's side of AI evaluations (API.md §5.43): each batch's
 * stored events handed to the evaluation dispatcher, once the batch is
 * settled, as they are handed to destinations, so a batch the SDK sends
 * again is sampled once. Which generations match is the dispatcher's
 * (`@plovent/evaluations`' `dispatch.test.ts`).
 */

import type { Event } from "@plovent/schema";
import type { WirePayload } from "@plovent/wire-posthog";
import { describe, expect, it } from "vitest";
import { ingest } from "./pipeline.ts";
import type { IngestDeps, PersonOutcome } from "./ports.ts";

const NOW = Date.parse("2026-10-04T12:00:00.000Z");
const TOKEN = "phc_test";

function deps(sink: IngestDeps["sink"]) {
	const dispatched: { project: string; events: readonly Event[] }[] = [];
	const d: IngestDeps = {
		tenants: { byToken: async () => ({ project_id: "proj_1", enabled: true, quota: null }) },
		people: {
			touches: 0,
			process: async (_project, distinctId, steps): Promise<PersonOutcome> => ({
				results: steps.map(() => ({
					person_id: `person_${distinctId}`,
					properties: {},
					created_at: NOW,
				})),
				cached: true,
			}),
			lookup: async () => null,
		},
		sink,
		meter: { record: () => undefined },
		clock: { now: () => NOW },
		evaluations: { dispatch: (project, events) => void dispatched.push({ project, events }) },
	};
	return { deps: d, dispatched };
}

function payload(events: WirePayload["events"]): WirePayload {
	return { token: TOKEN, events, sent_at: null, bytes: 512 };
}

const generation = (distinctId: string) => ({
	event: "$ai_generation",
	properties: { distinct_id: distinctId, $ai_trace_id: "trace-1", $ai_model: "gpt-5-mini" },
});

describe("plovent: evaluations at ingest", () => {
	it("hands the dispatcher every stored event of a settled batch", async () => {
		const stored: Event[] = [];
		const { deps: d, dispatched } = deps({ emit: async (events) => void stored.push(...events) });
		await ingest(
			payload([generation("a"), { event: "$pageview", properties: { distinct_id: "a" } }]),
			d,
		);
		expect(dispatched).toHaveLength(1);
		expect(dispatched[0]?.project).toBe("proj_1");
		expect(dispatched[0]?.events.map((event) => event.event)).toEqual([
			"$ai_generation",
			"$pageview",
		]);
	});

	it("holds back a batch the sink did not wholly take: it is sampled when it lands", async () => {
		const { deps: d, dispatched } = deps({
			emit: async () => {
				throw Object.assign(new Error("stream refused"), { delivered: 1 });
			},
		});
		await ingest(payload([generation("a"), generation("b")]), d).catch(() => undefined);
		expect(dispatched).toEqual([]);
	});
});
