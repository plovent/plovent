/**
 * How fast a run goes. A run takes its scenarios one after another, every
 * arm of a scenario interleaved, visitor by visitor; each scenario runs its
 * stages in order, a stage taking its share of the scenario's visits at its
 * rate (times the scenario's own multiplier, for the launch spike). A load
 * object paces its share of that rate with a token bucket holding a second's
 * worth, so it neither bursts past the rate nor falls behind it for long.
 */

import type { Stage } from "./summary.ts";

/** About 2,000 events a second, a high-traffic site's peak, for 80% of each scenario; then a 20,000 spike. */
export const DEFAULT_STAGES: Stage[] = [
	{ name: "peak", eventsPerSecond: 2_000, share: 0.8 },
	{ name: "spike", eventsPerSecond: 20_000, share: 0.2 },
];

/** One visit of a run: an arm's `n`th visitor in a scenario. */
export interface Slot {
	scenario: string;
	arm: string;
	n: number;
	/** Its index among its scenario's visits, every arm interleaved. */
	k: number;
	stage: number;
	/** Load objects its stage is spread over, this one among them. */
	objects: number;
	/** Not begun before this (epoch ms): its stage's start on the run's clock. */
	notBefore: number;
	/** Its stage's pace, on this object, events a second, where planned. */
	rate?: number;
}

/** When a scenario's stage starts on the run's clock, and over how many load objects it is spread. */
export interface StageSlot {
	/** Epoch ms; 0 for no wait. */
	startsAt: number;
	objects: number;
	/** Where its objects start round the run's: `objects` of them from here, wrapping. */
	offset?: number;
	/**
	 * Events a second it can reach over its objects, all told: what it is
	 * paced at. A stage held to fewer objects than it needs goes slower
	 * rather than starting visits its objects can't send, whose backlog
	 * would spill into the stage after.
	 */
	eventsPerSecond?: number;
}

/**
 * The visits a load object runs, in order: each scenario's, its stages in
 * turn, a visitor's every arm on one object, so every object, and every
 * region, carries every arm. A stage spread over fewer objects than the run
 * has (`schedule`) leaves the rest out of it.
 */
export function* slotsOf(
	scenarios: readonly { id: string; visitors: number }[],
	arms: readonly string[],
	stages: readonly Stage[],
	worker: number,
	workers: number,
	schedule?: (scenario: number, stage: number) => StageSlot,
): Generator<Slot> {
	for (const [s, scenario] of scenarios.entries()) {
		const total = scenario.visitors * arms.length;
		const ends = stageEnds(stages, total);
		for (let t = 0; t < stages.length; t++) {
			const planned = schedule?.(s, t);
			const objects = Math.max(1, Math.min(workers, planned?.objects ?? workers));
			// This object's place among the stage's, counted from its offset round the run's.
			const local = (((worker - (planned?.offset ?? 0)) % workers) + workers) % workers;
			if (local >= objects) continue;
			const begin = t === 0 ? 0 : (ends[t - 1] as number);
			const end = ends[t] as number;
			// A visitor's arms go together: visitor n to object n mod objects.
			const firstVisitor = Math.ceil(begin / arms.length);
			let n = firstVisitor + ((((local - firstVisitor) % objects) + objects) % objects);
			for (; n * arms.length < end; n += objects) {
				for (let a = 0; a < arms.length; a++) {
					const k = n * arms.length + a;
					if (k < begin || k >= end) continue;
					yield {
						scenario: scenario.id,
						arm: arms[a] as string,
						n,
						k,
						stage: t,
						objects,
						notBefore: planned?.startsAt ?? 0,
						...(planned?.eventsPerSecond !== undefined
							? { rate: planned.eventsPerSecond / objects }
							: {}),
					};
				}
			}
		}
	}
}

/** Where each stage's visits end, by index, from the stages' shares. */
export function stageEnds(stages: readonly Stage[], total: number): number[] {
	const sum = stages.reduce((n, stage) => n + stage.share, 0) || 1;
	let at = 0;
	return stages.map((stage, i) => {
		at += (stage.share / sum) * total;
		return i === stages.length - 1 ? total : Math.round(at);
	});
}

/** A token bucket: `rate` events a second, holding at most a second's worth. */
export class Pacer {
	private rate: number;
	private tokens: number;
	private last: number;

	constructor(rate: number, now: number) {
		this.rate = rate;
		this.tokens = rate;
		this.last = now;
	}

	/** Changes the rate, keeping what has built up. */
	setRate(rate: number): void {
		this.rate = rate;
	}

	/** Starts over from now with a second's worth: a new stage. */
	restart(now: number): void {
		this.tokens = this.rate;
		this.last = now;
	}

	/** Whether `events` may go now; if so, they are taken. */
	take(events: number, now: number): boolean {
		this.tokens = Math.min(this.rate, this.tokens + ((now - this.last) / 1000) * this.rate);
		this.last = now;
		// A visit bigger than a second's worth goes once the bucket is full.
		if (this.tokens >= Math.min(events, this.rate)) {
			this.tokens -= events;
			return true;
		}
		return false;
	}

	/** How long until `events` could go. */
	waitFor(events: number): number {
		const short = Math.min(events, this.rate) - this.tokens;
		return short <= 0 ? 0 : (short / this.rate) * 1000;
	}
}

/** A load object's share of a stage's rate: the run's, times the scenario's multiplier, over the stage's objects. */
export function workerRate(stage: Stage, multiplier: number, objects: number): number {
	return (stage.eventsPerSecond * multiplier) / Math.max(1, objects);
}
