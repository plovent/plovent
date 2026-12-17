/*
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 7010e51660030249f57b81af64b48e408be9fff5,
 * common/replay-shared/src/snapshot-processing/: decompress.ts
 * (`decompressEvent`), chunk-large-mutations.ts (`chunkMutationSnapshot`), and
 * the checks of process-all-snapshots.ts (`processSnapshot`) that drop an
 * event rrweb's Replayer would throw on. What PostHog's player does to a
 * recording's events before its Replayer sees them.
 *
 * Changed for Plovent: gzip only, which is what browsers send, posthog-js and
 * @plovent/browser alike (`cv: "2024-10"`); PostHog's player also inflates
 * zstd, which only its own anonymizer writes. Nothing is reported where an
 * event fails to inflate: it is passed on as it came, as PostHog's is, and the
 * checks then leave it out.
 */

import { gunzipSync, strFromU8, strToU8 } from "fflate";
import { transformEventToWeb } from "./mobile/index.ts";

/** A recorded rrweb event, as far as reading one needs. */
export interface RecordedEvent {
	type: number;
	timestamp: number;
	data?: unknown;
	delay?: number;
	cv?: string;
}

/** rrweb's event types and incremental sources, as numbers: the recording's own. */
export const FULL_SNAPSHOT = 2;
export const INCREMENTAL_SNAPSHOT = 3;
export const META = 4;
const MUTATION = 0;
const STYLE_SHEET_RULE = 8;

/** Mutations adding more nodes than this are split, so that no one cast holds the page up. */
export const MUTATION_CHUNK_SIZE = 5000;

const isObject = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/** A compressed field: latin1 text of gzip, a character a byte. */
function unzip(compressed: unknown): unknown {
	if (!compressed) return undefined;
	return JSON.parse(strFromU8(gunzipSync(strToU8(compressed as string, true))));
}

/**
 * An event with its compressed parts inflated: a full snapshot's data, and a
 * mutation's or a style sheet rule's lists. Any other event, or one that
 * fails to inflate, as it came.
 */
export function decompressEvent(event: unknown): unknown {
	if (!isObject(event) || !("cv" in event)) return event;
	if (event.cv !== "2024-10") return event;
	try {
		if (event.type === FULL_SNAPSHOT && typeof event.data === "string") {
			return { ...event, data: unzip(event.data) };
		}
		if (event.type === INCREMENTAL_SNAPSHOT && isObject(event.data) && "source" in event.data) {
			const data = event.data;
			if (data.source === STYLE_SHEET_RULE) {
				return {
					...event,
					data: {
						...data,
						source: STYLE_SHEET_RULE,
						adds: unzip(data.adds),
						removes: unzip(data.removes),
					},
				};
			}
			if (data.source === MUTATION && "texts" in data) {
				return {
					...event,
					data: {
						...data,
						source: MUTATION,
						adds: unzip(data.adds),
						removes: unzip(data.removes),
						texts: unzip(data.texts),
						attributes: unzip(data.attributes),
					},
				};
			}
		}
	} catch {
		// Not gzip, or not JSON once inflated: passed on, and left out by `playable`.
	}
	return event;
}

/**
 * Whether the Replayer can take an event: a type and a time, and nothing
 * left compressed. A full snapshot whose data did not inflate has no node to
 * build, and a mutation or a style sheet rule still holding text where rrweb
 * expects lists would throw inside the Replayer at play time; PostHog's
 * player drops both rather than crash playback.
 */
export function playable(event: unknown): event is RecordedEvent {
	if (!isObject(event) || typeof event.type !== "number" || typeof event.timestamp !== "number") {
		return false;
	}
	if (event.type === FULL_SNAPSHOT) return isObject(event.data) && isObject(event.data.node);
	if (event.type === INCREMENTAL_SNAPSHOT && isObject(event.data)) {
		const data = event.data;
		const compressed =
			data.source === MUTATION
				? ["adds", "removes", "texts", "attributes"]
				: data.source === STYLE_SHEET_RULE
					? ["adds", "removes"]
					: [];
		return !compressed.some((field) => typeof data[field] === "string");
	}
	return true;
}

/**
 * A mutation adding more than `MUTATION_CHUNK_SIZE` nodes, as several at the
 * same time: removals with the first, texts and attributes with the last, as
 * rrweb applies them. Any other event alone.
 */
export function chunkMutation(event: RecordedEvent): RecordedEvent[] {
	const data = event.data;
	if (
		event.type !== INCREMENTAL_SNAPSHOT ||
		!isObject(data) ||
		data.source !== MUTATION ||
		!Array.isArray(data.adds) ||
		data.adds.length <= MUTATION_CHUNK_SIZE
	) {
		return [event];
	}
	const adds = data.adds;
	const count = Math.ceil(adds.length / MUTATION_CHUNK_SIZE);
	const chunks: RecordedEvent[] = [];
	for (let i = 0; i < count; i++) {
		const first = i === 0;
		const last = i === count - 1;
		const chunk: RecordedEvent = {
			...event,
			data: {
				...data,
				adds: adds.slice(i * MUTATION_CHUNK_SIZE, (i + 1) * MUTATION_CHUNK_SIZE),
				removes: first ? data.removes : [],
				texts: last ? data.texts : [],
				attributes: last ? data.attributes : [],
			},
		};
		if ("delay" in event) chunk.delay = event.delay || 0;
		chunks.push(chunk);
	}
	return chunks;
}

/**
 * One recorded event as the Replayer takes it: inflated, a mobile app's
 * turned into rrweb's (`mobile/`, as PostHog's `coerceToEventWithTime`),
 * checked, and split where it is large.
 */
export function readEvent(raw: unknown): RecordedEvent[] {
	const event: unknown = transformEventToWeb(decompressEvent(raw));
	return playable(event) ? chunkMutation(event) : [];
}
