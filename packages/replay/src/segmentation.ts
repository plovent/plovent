/**
 * How long someone was active in a block: runs of activity, each ended by
 * five seconds without an active event, added up.
 *
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 6e7cc9fffbd5e1ec4e3aa947adea9de46aa962c2:
 * `nodejs/src/ingestion/pipelines/sessionreplay/segmentation.ts`, itself a
 * cut-down copy of the player's segmenter.
 */

import { EventType, IncrementalSource, type SnapshotEvent } from "./rrweb.ts";

const ACTIVE_SOURCES: readonly number[] = [
	IncrementalSource.MouseMove,
	IncrementalSource.MouseInteraction,
	IncrementalSource.Scroll,
	IncrementalSource.ViewportResize,
	IncrementalSource.Input,
	IncrementalSource.TouchMove,
	IncrementalSource.MediaInteraction,
	IncrementalSource.Drag,
];

const ACTIVITY_THRESHOLD_MS = 5000;

/** An event as activity sees it. */
export interface SegmentationEvent {
	timestamp: number;
	isActive: boolean;
}

interface Segment {
	startTimestamp: number;
	endTimestamp: number;
	durationMs: number;
	isActive: boolean;
}

function isActiveEvent(event: SnapshotEvent): boolean {
	const data = event.data;
	const source =
		data !== null && typeof data === "object" ? (data as { source?: unknown }).source : undefined;
	return (
		event.type === EventType.IncrementalSnapshot &&
		ACTIVE_SOURCES.includes(typeof source === "number" ? source : -1)
	);
}

export const toSegmentationEvent = (event: SnapshotEvent): SegmentationEvent => ({
	timestamp: event.timestamp,
	isActive: isActiveEvent(event),
});

function segmentsOf(events: readonly SegmentationEvent[]): Segment[] {
	const sorted = [...events].sort((a, b) => a.timestamp - b.timestamp);
	const segments: Segment[] = [];
	let current: Segment | null = null;
	let lastActive = 0;

	for (const event of sorted) {
		// A new segment: the first; an active event after inactivity; or an
		// active segment that has gone the threshold without one.
		let isNew = !current;
		if (event.isActive && !current?.isActive) isNew = true;
		if (current?.isActive && lastActive + ACTIVITY_THRESHOLD_MS < event.timestamp) isNew = true;
		// After it is used, not before.
		lastActive = event.isActive ? event.timestamp : lastActive;

		if (isNew) {
			if (current) segments.push(current);
			current = {
				startTimestamp: event.timestamp,
				endTimestamp: event.timestamp,
				durationMs: 0,
				isActive: event.isActive,
			};
		} else if (current) {
			current.endTimestamp = event.timestamp;
			current.durationMs = current.endTimestamp - current.startTimestamp;
		}
	}
	if (current) segments.push(current);
	return segments;
}

/**
 * The active milliseconds in these events. An active segment of one instant
 * counts 1 ms, telling it from no activity; fractional timestamps are floored.
 */
export function activeMilliseconds(events: readonly SegmentationEvent[]): number {
	const total = segmentsOf(events).reduce(
		(sum, segment) => (segment.isActive ? sum + Math.max(1, segment.durationMs) : sum),
		0,
	);
	return Math.floor(total);
}
