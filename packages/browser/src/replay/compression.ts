/*
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 524cc47fa90e521e9c3fa65d09bba87c1b5c7e2a:
 * posthog-js packages/browser/src/extensions/replay/external/lazy-loaded-session-recorder.ts:
 * the per-event compression of full snapshots, mutations and style sheet
 * rules, marked `cv: '2024-10'` so that PostHog's player knows to inflate them,
 * with fflate synchronously or the browser's own gzip (gzip.ts) asynchronously.
 *
 * Changed for Plovent: a module of its own, which keeps whether the browser's
 * gzip has failed, as posthog-js's recorder module does, and takes a logger
 * for what it reports. fflate is a part of the recorder of its own
 * (sync-gzip.ts), loaded when the page is idle: until it has, an event that
 * would be gzipped synchronously goes uncompressed, as one that fails to
 * compress does.
 */

import type { Logger } from "../common/index.ts";
import { gzipCompress, isGzipSupported, isNativeAsyncGzipError } from "./gzip.ts";
import { EventType, type eventWithTime, IncrementalSource } from "./rrweb-types.ts";
import { latin1String, syncGzip } from "./sync-gzip.ts";
import {
	circularReferenceReplacer,
	estimateCompressedEventSize,
	estimateSize,
} from "./sessionrecording-utils.ts";

/** A compressed event: its large parts gzipped to latin1 strings. */
export type compressedEventWithTime = {
	type: EventType;
	data: unknown;
	timestamp: number;
	delay?: number;
	// marker for compression version
	cv: "2024-10";
};

export type CompressedEventResult = {
	event: eventWithTime | compressedEventWithTime;
	size: number;
};

function gzipStringToString(serializedData: string): string {
	const gzip = syncGzip();
	if (!gzip) {
		throw new Error("fflate has not loaded");
	}
	return gzip.strFromU8(gzip.gzipSync(gzip.strToU8(serializedData)), true);
}

function serializeForCompression(data: unknown): string {
	try {
		// fast path: plain native stringify, since a replacer callback is expensive on
		// large snapshots and circular event data is rare
		return JSON.stringify(data);
	} catch (error) {
		// data past the engine's maximum string length is not something the replacer can
		// shorten, and the retry would build the string up to that limit all over again
		// before failing the same way - on unload that stall is paid before the final flush
		if (error instanceof RangeError) {
			throw error;
		}
		// circular event data (e.g. a leaked instance graph) degrades gracefully to
		// '[Circular]' markers instead of throwing, the same two-step approach as jsonStringify
		return JSON.stringify(data, circularReferenceReplacer());
	}
}

function gzipToString(data: unknown): string {
	return gzipStringToString(serializeForCompression(data));
}

async function gzipToStringAsync(data: unknown): Promise<string> {
	const compressed = await gzipCompress(serializeForCompression(data), false, { rethrow: true });
	return latin1String(new Uint8Array(await compressed!.arrayBuffer()));
}

let gzippedEmptyArray: string | undefined;
let gzippedEmptyArrayPromise: Promise<string> | undefined;
let nativeAsyncGzipDisabled = false;

function gzipField(data: unknown): string {
	if (Array.isArray(data) && data.length === 0) {
		gzippedEmptyArray = gzippedEmptyArray ?? gzipToString([]);
		return gzippedEmptyArray;
	}
	return gzipToString(data);
}

async function gzipFieldAsync(data: unknown): Promise<string> {
	if (Array.isArray(data) && data.length === 0) {
		if (gzippedEmptyArray) {
			return gzippedEmptyArray;
		}
		gzippedEmptyArrayPromise =
			gzippedEmptyArrayPromise ??
			gzipToStringAsync([])
				.then((compressed) => {
					gzippedEmptyArray = compressed;
					return compressed;
				})
				.catch((error: unknown) => {
					gzippedEmptyArray = undefined;
					gzippedEmptyArrayPromise = undefined;
					throw error;
				});
		return gzippedEmptyArrayPromise;
	}
	return gzipToStringAsync(data);
}

/** Whether an event has parts worth compressing: full snapshots, mutations and style sheet rules. */
export function shouldCompressEvent(event: eventWithTime): boolean {
	return (
		event.type === EventType.FullSnapshot ||
		(event.type === EventType.IncrementalSnapshot &&
			(event.data.source === IncrementalSource.Mutation ||
				event.data.source === IncrementalSource.StyleSheetRule))
	);
}

/** Whether to compress an event off the main path, with the browser's own gzip. */
export function shouldUseNativeAsyncGzip(event: eventWithTime): boolean {
	return isGzipSupported() && !nativeAsyncGzipDisabled && shouldCompressEvent(event);
}

function compressedResult(event: compressedEventWithTime): CompressedEventResult {
	return { event, size: estimateCompressedEventSize(event) };
}

function compressedFullSnapshot(event: eventWithTime, data: string): compressedEventWithTime {
	return { ...event, data, cv: "2024-10" };
}

function compressedIncremental(
	event: eventWithTime,
	fields: Record<string, string | undefined>,
): compressedEventWithTime {
	return {
		...event,
		cv: "2024-10",
		data: { ...(event.data as Record<string, unknown>), ...fields },
	};
}

/**
 * rrweb's packer takes an event and returns a string or the reverse on `unpack`.
 * but we want to be able to inspect metadata during ingestion.
 * and don't want to compress the entire event,
 * so we have a custom packer that only compresses part of some events
 *
 * returns the compressed event and its estimated JSON size,
 * avoiding a redundant JSON.stringify for size estimation
 */
export function compressEventSync(
	event: eventWithTime,
	logger?: Pick<Logger, "warn">,
): CompressedEventResult {
	if (!syncGzip()) {
		// until fflate's part has loaded: as an event that fails to compress goes
		return { event, size: estimateSize(event) };
	}
	try {
		if (event.type === EventType.FullSnapshot) {
			return compressedResult(compressedFullSnapshot(event, gzipToString(event.data)));
		}
		if (
			event.type === EventType.IncrementalSnapshot &&
			event.data.source === IncrementalSource.Mutation
		) {
			return compressedResult(
				compressedIncremental(event, {
					texts: gzipField(event.data.texts),
					attributes: gzipField(event.data.attributes),
					removes: gzipField(event.data.removes),
					adds: gzipField(event.data.adds),
				}),
			);
		}
		if (
			event.type === EventType.IncrementalSnapshot &&
			event.data.source === IncrementalSource.StyleSheetRule
		) {
			return compressedResult(
				compressedIncremental(event, {
					adds: event.data.adds ? gzipToString(event.data.adds) : undefined,
					removes: event.data.removes ? gzipToString(event.data.removes) : undefined,
				}),
			);
		}
	} catch (error) {
		logger?.warn("could not compress event - will use uncompressed event", error);
	}
	return { event, size: estimateSize(event) };
}

/** {@link compressEventSync} with the browser's own gzip; on its failure, synchronously. */
export async function compressEventAsync(
	event: eventWithTime,
	logger?: Pick<Logger, "warn">,
): Promise<CompressedEventResult> {
	try {
		if (event.type === EventType.FullSnapshot) {
			return compressedResult(compressedFullSnapshot(event, await gzipToStringAsync(event.data)));
		}
		if (
			event.type === EventType.IncrementalSnapshot &&
			event.data.source === IncrementalSource.Mutation
		) {
			const [texts, attributes, removes, adds] = await Promise.all([
				gzipFieldAsync(event.data.texts),
				gzipFieldAsync(event.data.attributes),
				gzipFieldAsync(event.data.removes),
				gzipFieldAsync(event.data.adds),
			]);
			return compressedResult(compressedIncremental(event, { texts, attributes, removes, adds }));
		}
		if (
			event.type === EventType.IncrementalSnapshot &&
			event.data.source === IncrementalSource.StyleSheetRule
		) {
			const [adds, removes] = await Promise.all([
				event.data.adds ? gzipToStringAsync(event.data.adds) : undefined,
				event.data.removes ? gzipToStringAsync(event.data.removes) : undefined,
			]);
			return compressedResult(compressedIncremental(event, { adds, removes }));
		}
	} catch (error) {
		if (isNativeAsyncGzipError(error)) {
			nativeAsyncGzipDisabled = true;
		}
		logger?.warn("could not compress event asynchronously - trying synchronous compression", error);
		return compressEventSync(event, logger);
	}
	return { event, size: estimateSize(event) };
}
