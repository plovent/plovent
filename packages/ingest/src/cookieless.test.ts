/**
 * The ingest core's side of cookieless mode (API.md §5.46): when it calls
 * the processor, what it does with each answer, and what it does without
 * one. The processor itself is `@plovent/cookieless`'s, tested there.
 */

import type { Event } from "@plovent/schema";
import type { WireEvent, WirePayload } from "@plovent/wire-posthog";
import { describe, expect, it } from "vitest";
import { ingest } from "./pipeline.ts";
import type { CookielessOutcome, CookielessProcessor, IngestDeps, Tenant } from "./ports.ts";

const NOW = Date.parse("2026-10-14T12:00:00.000Z");
const TOKEN = "phc_cookieless";

function deps(cookieless?: CookielessProcessor) {
	const emitted: Event[] = [];
	const tenant: Tenant = { project_id: "proj_cookieless", enabled: true, quota: null };
	const d: IngestDeps = {
		tenants: { byToken: async (t) => (t === TOKEN ? tenant : null) },
		people: {
			touches: 0,
			process: async (_p, distinctId, steps) => ({
				results: steps.map(() => ({
					person_id: `person_${distinctId}`,
					properties: {},
					created_at: NOW,
				})),
				cached: false,
			}),
			lookup: async () => null,
		},
		sink: { emit: async (events) => void emitted.push(...events) },
		meter: { record: () => undefined },
		clock: { now: () => NOW },
		...(cookieless ? { cookieless } : {}),
	};
	return { deps: d, emitted };
}

const cookieless = (uuid: string, event = "$pageview"): WireEvent => ({
	event,
	uuid,
	distinct_id: "$posthog_cookieless",
	properties: { $cookieless_mode: true, $raw_user_agent: "UA", $process_person_profile: false },
});
const plain = (uuid: string): WireEvent => ({
	event: "$pageview",
	uuid,
	distinct_id: "visitor",
	properties: { $process_person_profile: false },
});
const payload = (events: WireEvent[]): WirePayload => ({
	token: TOKEN,
	events,
	sent_at: "2026-10-14T12:00:00.000Z",
	bytes: 100,
});

describe("cookieless events at ingest", () => {
	it("never asks the processor about a batch with none", async () => {
		let asked = 0;
		const { deps: d, emitted } = deps({
			process: async (_t, events) => {
				asked++;
				return events.map((event) => ({ kind: "kept", event }));
			},
		});
		await ingest(payload([plain("a"), plain("b")]), d);
		expect(asked).toBe(0);
		expect(emitted).toHaveLength(2);
	});

	it("stores what the processor kept, as it kept it, and counts what it dropped or left unsent", async () => {
		let seen: { sentAt: unknown; now: number; events: number } | null = null;
		const answers: CookielessOutcome[] = [
			{
				kind: "kept",
				event: {
					...cookieless("kept"),
					distinct_id: "cookieless_abc",
					properties: { $cookieless_mode: true, $process_person_profile: false },
				},
			},
			{ kind: "dropped", reason: "cookieless_team_disabled" },
			{ kind: "unsent", reason: "cookieless_fail_close" },
		];
		const { deps: d, emitted } = deps({
			process: async (_tenant, events, sentAt, now) => {
				seen = { sentAt, now, events: events.length };
				return events.map((event, index) =>
					index < 3 ? (answers[index] as CookielessOutcome) : { kind: "kept", event },
				);
			},
		});
		const result = await ingest(
			payload([cookieless("kept"), cookieless("dropped"), cookieless("unsent"), plain("plain")]),
			d,
		);
		expect(seen).toEqual({ sentAt: "2026-10-14T12:00:00.000Z", now: NOW, events: 4 });
		expect(emitted.map((event) => event.distinct_id).sort()).toEqual(["cookieless_abc", "visitor"]);
		expect(JSON.stringify(emitted)).not.toContain("$raw_user_agent");
		expect(result.dropped).toBe(1);
		expect(result.unsent).toBe(1);
		expect(result.outcomes.get("dropped")).toBe("dropped_in_ingestion");
		expect(result.outcomes.get("unsent")).toBe("unsent");
		expect(result.outcomes.get("kept")).toBe("stored");
	});

	it("drops them without a processor, as PostHog does with cookieless off everywhere", async () => {
		const { deps: d, emitted } = deps();
		const result = await ingest(payload([cookieless("c"), plain("p")]), d);
		expect(emitted.map((event) => event.distinct_id)).toEqual(["visitor"]);
		expect(result.dropped).toBe(1);
		expect(result.outcomes.get("c")).toBe("dropped_in_ingestion");
	});

	it("refuses a processor that answers for a different number of events", async () => {
		const { deps: d } = deps({ process: async () => [] });
		await expect(ingest(payload([cookieless("c")]), d)).rejects.toThrow(/different number/);
	});
});
