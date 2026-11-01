/**
 * When a load object writes what it recorded, and what a run's restarts say
 * of their cause: kept apart from worker.ts so tests run them in Node.
 */

import { MAX_HELD_EVENTS } from "./driver.ts";
import type { Summary } from "./summary.ts";

/**
 * What the run's restarts say of their cause: many objects at once is
 * Cloudflare (a deploy of the generator, objects moved), not the objects;
 * restarts holding close to `MAX_HELD_EVENTS` point at memory.
 */
export function restartWarnings(workers: Summary["workers"]): string[] {
	const restarts = Object.values(workers).flatMap((one) => one.restarts ?? []);
	const lost = Object.values(workers).reduce((n, one) => n + one.lostState, 0);
	if (lost === 0) return [];
	const warnings = [
		`${lost} load object restart(s): their visits under way were cut off (orphanedEvents); what they had recorded since their last partial, at most a minute, was counted again from their plans.`,
	];
	const objects = Object.keys(workers).length;
	const byMinute = new Map<number, number>();
	for (const restart of restarts) {
		const minute = Math.floor(restart.at / 60_000);
		byMinute.set(minute, (byMinute.get(minute) ?? 0) + 1);
	}
	for (const [minute, count] of byMinute) {
		if (count >= Math.max(5, objects * 0.05)) {
			warnings.push(
				`${count} of ${objects} load objects restarted within the minute from ${new Date(minute * 60_000).toISOString()}: together like that, a deploy of the generator or Cloudflare moving objects, not their own memory.`,
			);
		}
	}
	const heavy = restarts.filter((restart) => restart.heldEvents >= MAX_HELD_EVENTS * 0.8).length;
	if (heavy > 0) {
		warnings.push(
			`${heavy} restart(s) came holding over 80% of MAX_HELD_EVENTS: memory is the likely cause; lower it, or spread the load over more objects.`,
		);
	}
	return warnings;
}

/** A running load object writes its partial at least this often, so a restart loses at most this much. */
export const PARTIAL_EVERY_MS = 60_000;

/** Restarts a load object keeps the record of, the latest. */
export const MAX_RESTARTS_KEPT = 20;

/** Whether a running load object's partial is due: `PARTIAL_EVERY_MS` since the last. */
export function partialDue(lastAt: number, now: number): boolean {
	return now - lastAt >= PARTIAL_EVERY_MS;
}
