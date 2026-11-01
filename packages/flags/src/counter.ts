/**
 * Counting stored events for the realtime cohorts flags name (FLAGS.md §5):
 * each batch's events matched against the project's tallies, from the same
 * copy of the definitions `/flags` reads (`definitions.ts`), and each
 * person's counts folded into their object, off the response path.
 *
 * A tally counts only events ingested from its incarnation on, and every
 * copy of the definitions has it by then, so every such event is counted
 * here, and none before it, which its seed counts. While a tally is made
 * again, an event counts in both its incarnations. A fold that fails is
 * tried once more; one lost after that is missing from the person's count
 * until the tally is next made again, within a day (FLAGS.md §4).
 */

import type { Event } from "@plovent/schema";
import { type TallyDelta, tallyDeltas } from "./behaviour.ts";
import type { Definitions } from "./definitions.ts";

export interface TallyCounter {
	count(projectId: string, events: readonly Event[]): void;
}

/** Calls to people's objects in flight at once, for one batch. */
const FOLDING = 16;

/**
 * A counter for one request: `definitions` reads a project's copy,
 * `observe` folds one of the project's persons' counts into their cell, and
 * `waitUntil` keeps the work alive after the response.
 */
export function tallyCounter(
	definitions: (projectId: string, now: number) => Promise<Definitions>,
	observe: (projectId: string, personId: string, deltas: readonly TallyDelta[]) => Promise<unknown>,
	waitUntil: (promise: Promise<unknown>) => void,
	now: () => number = Date.now,
): TallyCounter {
	return {
		count(projectId, events) {
			waitUntil(
				(async () => {
					const { tallies } = await definitions(projectId, now());
					if (!tallies || tallies.length === 0) return;
					const people = [...tallyDeltas(events, tallies)];
					let next = 0;
					const workers = Array.from({ length: Math.min(FOLDING, people.length) }, async () => {
						for (let entry = people[next++]; entry; entry = people[next++]) {
							const [person, deltas] = entry;
							await observe(projectId, person, deltas).catch(() =>
								observe(projectId, person, deltas),
							);
						}
					});
					await Promise.all(workers);
				})().catch((error: unknown) => {
					console.error("events not counted for realtime cohorts", error);
				}),
			);
		},
	};
}
