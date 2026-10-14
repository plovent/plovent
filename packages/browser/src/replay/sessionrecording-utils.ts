/*
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 524cc47fa90e521e9c3fa65d09bba87c1b5c7e2a:
 * posthog-js packages/browser/src/extensions/replay/external/sessionrecording-utils.ts.
 *
 * Changed for plovent: `ensureMaxMessageSize`, which posthog-js's recorder
 * does not call ("Re-add ensureMaxMessageSize once we are confident in it"),
 * is not ported; `SnapshotBuffer` is declared here rather than in the recorder.
 */

import type { eventWithTime, pluginEvent } from "./rrweb-types.ts";

const isObject = (value: unknown): value is Record<string, any> =>
	value !== null && typeof value === "object" && !Array.isArray(value);

/** A session's snapshots, waiting to be sent: their sizes, and where they go. */
export interface SnapshotBuffer {
	size: number;
	data: any[];
	sizes: number[];
	sessionId: string;
	windowId: string;
}

// taken from https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Errors/Cyclic_object_value#circular_references
export function circularReferenceReplacer() {
	const ancestors: any[] = [];
	return function (this: any, _key: string, value: any) {
		// arrays must be tracked as ancestors too - isObject excludes them, and an
		// untracked array in the path empties the ancestor stack, so a cycle passing
		// through an array would be missed and JSON.stringify would throw
		if (isObject(value) || Array.isArray(value)) {
			// `this` is the object that value is contained in,
			// i.e., its direct parent.
			while (ancestors.length > 0 && ancestors[ancestors.length - 1] !== this) {
				ancestors.pop();
			}
			if (ancestors.includes(value)) {
				return "[Circular]";
			}
			ancestors.push(value);
			return value;
		}
		return value;
	};
}

function estimateStringBytes(data: string): number {
	return new Blob([data]).size;
}

// an event whose JSON is longer than the engine's maximum string length makes JSON.stringify
// throw `RangeError: Invalid string length`. Such an event can never reach the server either -
// the request encoder stringifies the whole batch - so estimateSize reports the failure with
// this size instead of throwing, and the caller drops that one event.
export const UNSTRINGIFIABLE_EVENT_SIZE = -1;

export function estimateSize(sizeable: unknown): number {
	try {
		const stringifiedData = JSON.stringify(sizeable, circularReferenceReplacer());
		return stringifiedData ? estimateStringBytes(stringifiedData) : 0;
	} catch {
		return UNSTRINGIFIABLE_EVENT_SIZE;
	}
}

// Lightweight size estimate for compressed events without allocating a JSON string.
// Intentionally loose: does not account for JSON escaping of strings or keys.
// Used only for buffer threshold checks (~1MB) and split-buffer decisions (~7MB)
// where a few bytes of drift don't matter.
export function estimateCompressedEventSize(value: unknown): number {
	if (value === null) {
		return 4;
	}
	if (value === undefined) {
		return 0;
	}
	switch (typeof value) {
		case "string":
			return value.length + 2;
		case "number":
			return String(value).length;
		case "boolean":
			return value ? 4 : 5;
		case "object": {
			if (Array.isArray(value)) {
				let size = 2;
				for (let i = 0; i < value.length; i++) {
					if (i > 0) size += 1;
					const element: unknown = value[i];
					size +=
						element === undefined || element === null ? 4 : estimateCompressedEventSize(element);
				}
				return size;
			}
			const object = value as Record<string, unknown>;
			let size = 2;
			let first = true;
			for (const key in object) {
				if (!Object.hasOwn(object, key)) continue;
				const entry = object[key];
				if (entry === undefined) continue;
				if (!first) size += 1;
				first = false;
				size += key.length + 3 + estimateCompressedEventSize(entry);
			}
			return size;
		}
		default:
			return 0;
	}
}

export const FULL_SNAPSHOT_EVENT_TYPE = 2;
export const META_EVENT_TYPE = 4;
export const INCREMENTAL_SNAPSHOT_EVENT_TYPE = 3;
export const PLUGIN_EVENT_TYPE = 6;
export const MUTATION_SOURCE_TYPE = 0;

export const CONSOLE_LOG_PLUGIN_NAME = "rrweb/console@1"; // The name of the rr-web plugin that emits console logs

// Console logs can be really large. This function truncates large logs
// It's a simple function that just truncates long strings.
// TODO: Ideally this function would have better handling of objects + lists,
// so they could still be rendered in a pretty way after truncation.
export function truncateLargeConsoleLogs(_event: eventWithTime): eventWithTime {
	const event = _event as unknown as pluginEvent<{ payload: string[] }>;

	const MAX_STRING_SIZE = 2000; // Maximum number of characters allowed in a string
	const MAX_STRINGS_PER_LOG = 10; // A log can consist of multiple strings (e.g. console.log('string1', 'string2'))

	if (
		event &&
		isObject(event) &&
		event.type === PLUGIN_EVENT_TYPE &&
		isObject(event.data) &&
		event.data.plugin === CONSOLE_LOG_PLUGIN_NAME
	) {
		// Note: event.data.payload.payload comes from rr-web, and is an array of strings
		if (event.data.payload.payload.length > MAX_STRINGS_PER_LOG) {
			event.data.payload.payload = event.data.payload.payload.slice(0, MAX_STRINGS_PER_LOG);
			event.data.payload.payload.push("...[truncated]");
		}
		const updatedPayload: string[] = [];
		for (let i = 0; i < event.data.payload.payload.length; i++) {
			const value = event.data.payload.payload[i];
			if (
				value && // Value can be null
				value.length > MAX_STRING_SIZE
			) {
				updatedPayload.push(`${value.slice(0, MAX_STRING_SIZE)}...[truncated]`);
			} else {
				updatedPayload.push(value as string);
			}
		}
		event.data.payload.payload = updatedPayload;
		// Return original type
		return _event;
	}
	return _event;
}

export const SEVEN_MEGABYTES = 1024 * 1024 * 7 * 0.9; // ~7mb (with some wiggle room)

// recursively splits large buffers into smaller ones
// uses a pretty high size limit to avoid splitting too much
export function splitBuffer(
	buffer: SnapshotBuffer,
	sizeLimit: number = SEVEN_MEGABYTES,
): SnapshotBuffer[] {
	if (buffer.size >= sizeLimit && buffer.data.length > 1) {
		const half = Math.floor(buffer.data.length / 2);
		const firstHalfSizes = buffer.sizes.slice(0, half);
		const secondHalfSizes = buffer.sizes.slice(half);
		return [
			splitBuffer({
				size: firstHalfSizes.reduce((a, b) => a + b, 0),
				data: buffer.data.slice(0, half),
				sizes: firstHalfSizes,
				sessionId: buffer.sessionId,
				windowId: buffer.windowId,
			}),
			splitBuffer({
				size: secondHalfSizes.reduce((a, b) => a + b, 0),
				data: buffer.data.slice(half),
				sizes: secondHalfSizes,
				sessionId: buffer.sessionId,
				windowId: buffer.windowId,
			}),
		].flatMap((x) => x);
	}
	return [buffer];
}
