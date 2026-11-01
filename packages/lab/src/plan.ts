/**
 * How many load objects a run needs, and when each of its stages runs.
 *
 * An object holds at most `MAX_OPEN` connections (6: Workers' limit an
 * invocation) and, in its visits' plans, at most `MAX_HELD_EVENTS` events
 * (its memory). A stage needs the more of:
 * - **connections:** its requests a second (its events a second times the
 *   requests each event made costs: a late-retry batch goes four times)
 *   times how long each is held open (the scenario's measured mean answer
 *   across arms), over 6 connections an object kept to `UTILIZATION` of
 *   them, so a slow tail doesn't queue behind them;
 * - **memory:** the events it holds at once (its events a second times how
 *   long a visit keeps them, at most the stage's length), over half of
 *   `MAX_HELD_EVENTS` an object.
 *
 * What each scenario's requests and visits are like is measured from a
 * sample of its plans (`shapeOf`); its answer times from the last full run
 * (`MEASURED_LATENCY_MS`), or a run's summary given (`latencyByScenario`).
 * A scenario's needs depend on it alone, so a run of some scenarios is sized
 * as the suite sized them.
 *
 * The run has the most any stage needs, up to `maxObjects`, spread evenly
 * over its regions. Stages run on the run's clock, one after another, each
 * over the objects it needs, those taken in turn round the run's (`offset`),
 * so a stage's long tail (a late resend 15 minutes on) and the next stage
 * fall on different objects where there are enough.
 */

import { MAX_HELD_EVENTS, MAX_OPEN } from "./driver.ts";
import { BROWSER_MIX, scenarioOf, type Send, visitorOf, visitorsFor } from "./scenarios.ts";
import type { Stage } from "./summary.ts";

export interface StagePlan {
	scenario: string;
	stage: string;
	/** What it asks, and what it gets. */
	eventsPerSecond: number;
	reachesPerSecond: number;
	eventsPerRequest: number;
	/** Requests a second it makes, every resend counted. */
	requestsPerSecond?: number;
	/** The answer time it was sized for: the scenario's mean across arms. */
	latencyMs?: number;
	/** Events an object holds at once in it, planned. */
	heldEventsPerObject?: number;
	/** What set its object count. */
	limitedBy?: "connections" | "memory";
	/** Load objects it needs, and those it runs over. */
	needs: number;
	objects: number;
	/** Where its objects start, round the run's: stage after stage, so tails and new work fall apart. */
	offset?: number;
	/** When it starts after the run's clock starts, and how long its events take. */
	startOffsetMs: number;
	durationMs: number;
}

export interface LoadPlan {
	/** Load objects in all, and in each region. */
	objects: number;
	perRegion: number;
	regions: string[];
	/** What the count rests on: the default answer time, where a scenario has none measured. */
	assumedLatencyMs: number;
	connections: number;
	requestsPerObjectPerSecond: number;
	headroom: number;
	/** The share of an object's connections a stage is planned to keep busy. */
	utilization?: number;
	/** Each scenario's stages, in the order they run. */
	needs: StagePlan[];
	/** How long the stages take, end to end, before the last visits' tails (a late resend's 15 minutes). */
	durationMs: number;
	/** Set where the count was held to `maxObjects`: the stages that needed more run slower. */
	limitedTo?: number;
}

export const DEFAULT_LATENCY_MS = 1_500;
/** Kept for summaries planned before `UTILIZATION`. */
export const HEADROOM = 1.25;
/** The share of an object's 6 connections a stage is planned to keep busy: room for a slow tail. */
export const UTILIZATION = 0.5;
/** The share of `MAX_HELD_EVENTS` a stage is planned to hold. */
const HELD_SHARE = 0.5;
/**
 * The most load objects a run starts. Durable Objects have no limit on
 * their number; this keeps the start (6 at a time) to a few minutes and
 * the bill bounded. Raise it with `maxObjects`.
 */
export const MAX_OBJECTS = 4_000;

/**
 * Each scenario's mean answer time across arms, ms, measured in the suite
 * run lab-20261029222401 (every arm, 250,000 events a cell, four regions).
 * A load object carries every arm alike, so the mean across them is what its
 * connections are held for.
 */
export const MEASURED_LATENCY_MS: Record<string, number> = {
	"browser-bounce": 641,
	"browser-spa": 465,
	"browser-spike": 689,
	"browser-errors": 915,
	"browser-flaky": 333,
	"browser-cookieless": 78,
	"server-sdk": 426,
	"app-background": 497,
	"app-offline": 676,
	"app-restart": 473,
	"app-skew": 477,
	"late-retry": 423,
};

/** The soak's mix: each scenario's answer time, weighted by its share of the mix's events. */
MEASURED_LATENCY_MS["browser-mix"] = Math.round(
	(() => {
		let weight = 0;
		let sum = 0;
		for (const one of BROWSER_MIX) {
			const events = one.share * scenarioOf(one.id).meanEvents;
			weight += events;
			sum += events * (MEASURED_LATENCY_MS[one.id] ?? DEFAULT_LATENCY_MS);
		}
		return sum / weight;
	})(),
);

/** What a scenario's requests and visits are like, from a sample of its plans. */
export interface Shape {
	eventsPerRequest: number;
	/** Requests per event made: resends and teardowns included. */
	requestsPerEvent: number;
	/** How long, on average, an event is held in its visit's plan: until the visit's last answer. */
	heldSeconds: number;
}

/** A scenario's shape, its plans' times resolved with answers of `latencyMs`. */
export function shapeOf(scenario: string, latencyMs: number, sample = 300): Shape {
	let events = 0;
	let requests = 0;
	let made = 0;
	let held = 0;
	const start = Date.parse("2026-10-29T12:00:00Z");
	for (let n = 0; n < sample; n++) {
		const plan = scenarioOf(scenario).plan(visitorOf("plan", 1, "a", scenario, n), start);
		const at: number[] = [];
		const timeOf = (index: number): number => {
			if (at[index] !== undefined) return at[index] as number;
			const send = plan.sends[index] as Send;
			const time =
				send.after !== undefined
					? timeOf(send.after) + send.at
					: send.afterAnswer !== undefined
						? timeOf(send.afterAnswer) + latencyMs + send.at
						: send.at;
			at[index] = time;
			return time;
		};
		let end = 0;
		for (const [index, send] of plan.sends.entries()) {
			events += send.events.length;
			requests++;
			end = Math.max(end, timeOf(index) + latencyMs);
		}
		made += plan.made;
		held += plan.made * end;
	}
	return {
		eventsPerRequest: requests === 0 ? 1 : events / requests,
		requestsPerEvent: made === 0 ? 0 : requests / made,
		heldSeconds: made === 0 ? 0 : held / made / 1000,
	};
}

/** Events a scenario's requests carry on average. */
export function eventsPerRequest(scenario: string, sample = 300): number {
	return shapeOf(scenario, DEFAULT_LATENCY_MS, sample).eventsPerRequest;
}

/** A scenario's answer time to size for: given, measured, else the default. */
export function latencyOf(
	scenario: string,
	given: Record<string, number> | undefined,
	fallback: number,
): number {
	return given?.[scenario] ?? MEASURED_LATENCY_MS[scenario] ?? fallback;
}

export function planLoad(options: {
	scenarios: readonly string[];
	stages: readonly Stage[];
	regions: readonly string[];
	/** Arms and events a cell: what sets how long each stage takes. */
	arms?: number;
	eventsPerCell?: number;
	/** The answer time for a scenario with none measured or given. */
	assumedLatencyMs?: number;
	/** Each scenario's mean answer time across arms, from a run's summary (`latencyFromSummary`). */
	latencyByScenario?: Record<string, number>;
	maxObjects?: number;
}): LoadPlan {
	const fallback = options.assumedLatencyMs ?? DEFAULT_LATENCY_MS;
	const arms = options.arms ?? 1;
	const eventsPerCell = options.eventsPerCell ?? 0;
	const shares = options.stages.reduce((n, stage) => n + stage.share, 0) || 1;
	const wanted = options.scenarios.flatMap((scenario) => {
		const latency = latencyOf(scenario, options.latencyByScenario, fallback);
		const shape = shapeOf(scenario, latency);
		const multiplier = scenarioOf(scenario).rateMultiplier ?? 1;
		const visitors = visitorsFor(scenarioOf(scenario), eventsPerCell);
		return options.stages.map((stage) => {
			const eventsPerSecond = stage.eventsPerSecond * multiplier;
			const events = visitors * arms * (stage.share / shares) * scenarioOf(scenario).meanEvents;
			const requestsPerSecond = eventsPerSecond * shape.requestsPerEvent;
			const forConnections = Math.ceil(
				(requestsPerSecond * (latency / 1000)) / (MAX_OPEN * UTILIZATION),
			);
			// Held at once: a visit's events for as long as it lasts, or the stage, if that's shorter.
			const seconds = Math.min(shape.heldSeconds, events / Math.max(1, eventsPerSecond));
			const held = eventsPerSecond * seconds;
			const forMemory = Math.ceil(held / (MAX_HELD_EVENTS * HELD_SHARE));
			return {
				scenario,
				stage,
				shape,
				latency,
				events,
				eventsPerSecond,
				requestsPerSecond,
				held,
				needs: Math.max(1, forConnections, forMemory),
				limitedBy: forMemory > forConnections ? ("memory" as const) : ("connections" as const),
			};
		});
	});
	const most = Math.max(1, ...wanted.map((one) => one.needs));
	const max = options.maxObjects ?? MAX_OBJECTS;
	const regions = options.regions.length > 0 ? [...options.regions] : ["wnam"];
	const perRegion = Math.ceil(Math.min(most, max) / regions.length);
	const objects = perRegion * regions.length;
	let clock = 0;
	let offset = 0;
	const needs = wanted.map((one): StagePlan => {
		const used = Math.min(one.needs, objects);
		const reaches = Math.min(one.eventsPerSecond, one.eventsPerSecond * (used / one.needs));
		const durationMs = Math.ceil((one.events / Math.max(1, reaches)) * 1000);
		const plan: StagePlan = {
			scenario: one.scenario,
			stage: one.stage.name,
			eventsPerSecond: one.eventsPerSecond,
			reachesPerSecond: Math.round(reaches),
			eventsPerRequest: Math.round(one.shape.eventsPerRequest * 10) / 10,
			requestsPerSecond: Math.round(one.requestsPerSecond * (reaches / one.eventsPerSecond)),
			latencyMs: one.latency,
			heldEventsPerObject: Math.round(one.held / used),
			limitedBy: one.limitedBy,
			needs: one.needs,
			objects: used,
			offset,
			startOffsetMs: clock,
			durationMs,
		};
		clock += durationMs;
		offset = (offset + used) % objects;
		return plan;
	});
	return {
		objects,
		perRegion,
		regions,
		assumedLatencyMs: fallback,
		connections: MAX_OPEN,
		requestsPerObjectPerSecond:
			Math.round(((MAX_OPEN * UTILIZATION) / (fallback / 1000)) * 100) / 100,
		headroom: HEADROOM,
		utilization: UTILIZATION,
		needs,
		durationMs: clock,
		...(most > max ? { limitedTo: max } : {}),
	};
}

/**
 * Each scenario's mean answer time across arms in a run's summary: what
 * `latencyByScenario` sizes a run by. Arms weigh alike, as a load object
 * carries them alike.
 */
export function latencyFromSummary(summary: {
	cells: { scenario: string; latency: Record<string, { sum: number; n: number }> }[];
}): Record<string, number> {
	const byArm = new Map<string, number[]>();
	for (const cell of summary.cells) {
		let sum = 0;
		let n = 0;
		for (const histogram of Object.values(cell.latency)) {
			sum += histogram.sum;
			n += histogram.n;
		}
		if (n === 0) continue;
		const means = byArm.get(cell.scenario) ?? [];
		means.push(sum / n);
		byArm.set(cell.scenario, means);
	}
	return Object.fromEntries(
		[...byArm].map(([scenario, means]) => [
			scenario,
			Math.round(means.reduce((a, b) => a + b, 0) / means.length),
		]),
	);
}
