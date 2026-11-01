/**
 * Counting stored events for realtime cohorts: each person's counts, from
 * the tallies in the project's copy of the definitions, folded off the
 * response path, a failed fold tried once more.
 */

import type { Event } from "@plovent/schema";
import { describe, expect, it, vi } from "vitest";
import type { StoredTally, TallyDelta } from "./behaviour.ts";
import { tallyCounter } from "./counter.ts";
import type { Definitions } from "./definitions.ts";

const DAY = 86_400_000;
const since = Date.parse("2026-09-30T00:00:00Z");

const tallies: StoredTally[] = [
	{
		key: "trail",
		spec: { kind: "trail", event: "purchase", filters: null, first: true, days: "UTC" },
		since,
		ready: true,
	},
	{
		key: "span",
		spec: {
			kind: "span",
			event: "purchase",
			filters: { type: "event", key: "plan", operator: "exact", value: ["pro"] },
			from: since - DAY,
			to: since + DAY,
		},
		since,
		ready: false,
	},
];

const event = (fields: Partial<Event>): Event =>
	({
		event: "purchase",
		timestamp: since + 1000,
		ingested_at: since + 2000,
		person_id: "p-1",
		person_created_at: 0,
		properties: "{}",
		url: null,
		...fields,
	}) as Event;

function counter(
	list: StoredTally[],
	observe: (person: string, deltas: readonly TallyDelta[]) => Promise<unknown>,
) {
	const waiting: Promise<unknown>[] = [];
	const definitions = vi.fn(async () => ({ tallies: list }) as unknown as Definitions);
	return {
		counter: tallyCounter(
			definitions,
			(_project, person, deltas) => observe(person, deltas),
			(promise) => waiting.push(promise),
			() => since,
		),
		definitions,
		settled: () => Promise.all(waiting),
	};
}

describe("counting stored events", () => {
	it("folds each person's counts once, for the tallies that count their events", async () => {
		const folded: [string, readonly TallyDelta[]][] = [];
		const { counter: c, settled } = counter(tallies, async (person, deltas) => {
			folded.push([person, deltas]);
		});
		c.count("p", [
			event({}),
			event({
				timestamp: since + 5000,
				ingested_at: since + 6000,
				properties: JSON.stringify({ plan: "pro" }),
			}),
			// Before the incarnation: the seed's.
			event({ ingested_at: since - 1 }),
			// Of a visitor with no person: no cohort holds them.
			event({ person_id: "p-2", person_created_at: null }),
			event({ person_id: "p-3", event: "signup" }),
			// Dated after it arrived: it waits for its time.
			event({ person_id: "p-4", timestamp: since + 9000, ingested_at: since + 3000 }),
		]);
		await settled();
		expect(folded).toEqual([
			[
				"p-1",
				[
					{
						key: "trail",
						since,
						counts: {
							first: since + 1000,
							last: since + 5000,
							days: { [Math.floor(since / DAY)]: 2 },
						},
					},
					{ key: "span", since, counts: { n: 1 } },
				],
			],
			[
				"p-4",
				[
					{
						key: "trail",
						since,
						counts: { ahead: [{ at: since + 9000, day: Math.floor(since / DAY) }] },
					},
				],
			],
		]);
	});

	it("tries a fold that failed once more, and gives up on it quietly after", async () => {
		let calls = 0;
		const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
		const { counter: c, settled } = counter(tallies, async () => {
			calls++;
			throw new Error("object down");
		});
		c.count("p", [event({})]);
		await settled();
		expect(calls).toBe(2);
		expect(errors).toHaveBeenCalledTimes(1);
		errors.mockRestore();
	});

	it("does nothing more for a project with no tallies", async () => {
		const observe = vi.fn(async () => undefined);
		const { counter: c, settled, definitions } = counter([], observe);
		c.count("p", [event({})]);
		await settled();
		expect(definitions).toHaveBeenCalledWith("p", since);
		expect(observe).not.toHaveBeenCalled();
	});
});
