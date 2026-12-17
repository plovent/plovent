/**
 * Stacks stored while their maps were still loading, translated where they
 * are read (API.md §5.22). An exception stored past its batch's
 * symbolication budget keeps its frames minified in the events table, which
 * only appends rows, so it would stay unreadable however soon its map
 * loaded. Each such frame keeps its raw frame (`junk_drawer.raw_frame`), so
 * an event read back has them resolved again: from the frame a later
 * occurrence resolved, where the issues object keeps it, else from the set
 * saved since. The table keeps what it holds; what is served reads
 * translated, as it would have been stored, and says so
 * (`$exception_symbolication: "translated"`). Nothing is fetched here: a
 * script whose map is not saved yet stays pending.
 *
 * Only the deployment's own pending frames are translated, and kept: a stack
 * sent already resolved loses the mark and its `junk_drawer` as it is read
 * (`exceptions.ts`), and a frame is translated only where its id is the hash
 * of the raw frame it keeps, so none is kept under another frame's id.
 */

import {
	type Frame,
	frameSymbolRef,
	PENDING_FAILURE,
	type RawFrame,
	rawFrameHash,
	readRawFrame,
	resolveFrame,
} from "./frames.ts";
import { keptFrames } from "./exceptions.ts";
import { frameCache, type SymbolBucket, SymbolCaches, symbolResolver } from "./resolver.ts";
import type { SymbolStore } from "./store.ts";

type Properties = Record<string, unknown>;

const isRecord = (value: unknown): value is Properties =>
	value !== null && typeof value === "object" && !Array.isArray(value);

const pending = (frame: Properties) =>
	typeof frame.resolve_failure === "string" && frame.resolve_failure.startsWith(PENDING_FAILURE);

/**
 * A stored frame's raw frame, as its event sent it: JavaScript's on the web
 * or Node's, which keeps a `module` (`rawJs`, `rawNode`), or React Native's
 * (`rawHermes`), the only frames whose maps load late.
 */
function rawOf(frame: Properties): RawFrame | undefined {
	const junk = frame.junk_drawer;
	if (!isRecord(junk) || !isRecord(junk.raw_frame)) return undefined;
	const raw = junk.raw_frame;
	try {
		return readRawFrame({
			...raw,
			// A Hermes frame keeps its chunk id as cymbal serializes it, `chunkId`.
			platform: Object.hasOwn(raw, "chunkId")
				? "hermes"
				: Object.hasOwn(raw, "module")
					? "node:javascript"
					: "web:javascript",
		});
	} catch {
		return undefined;
	}
}

const unique = (values: readonly unknown[]) => [
	...new Set(values.filter((value): value is string => typeof value === "string")),
];

export interface PendingOptions {
	store: SymbolStore;
	/** Where the saved sets' bytes are: without it, only frames a later occurrence resolved. */
	bucket?: SymbolBucket;
	/** The isolate's parsed sets and frames, across reads. */
	caches?: SymbolCaches;
	now?: () => number;
}

/**
 * An event's properties with its pending frames resolved where they can be
 * now; the same properties where it has none, or none resolves yet.
 */
export function pendingTranslator(
	options: PendingOptions,
): (properties: Properties) => Promise<Properties> {
	const caches = options.caches ?? new SymbolCaches();
	const now = options.now ?? (() => Date.now());
	return async (properties) => {
		const list = properties.$exception_list;
		if (!Array.isArray(list)) return properties;
		const marked: Array<{ at: [number, number]; hash: string; raw: RawFrame }> = [];
		list.forEach((exception, e) => {
			const stack = isRecord(exception) ? exception.stacktrace : undefined;
			if (!isRecord(stack) || stack.type !== "resolved" || !Array.isArray(stack.frames)) return;
			stack.frames.forEach((frame, f) => {
				if (!isRecord(frame) || !pending(frame) || typeof frame.raw_id !== "string") return;
				const raw = rawOf(frame);
				const hash = frame.raw_id.split("/")[0];
				if (raw && hash) marked.push({ at: [e, f], hash, raw });
			});
		});
		// Only a frame whose id is its own raw frame's hash, as every frame resolved here is
		// named: one naming another frame's id would be kept, resolved, as that frame.
		const work = (
			await Promise.all(
				marked.map(async (one) => ((await rawFrameHash(one.raw)) === one.hash ? [one] : [])),
			)
		).flat();
		if (work.length === 0) return properties;

		const frames = frameCache(options.store, caches, now);
		try {
			await frames.prefetch(work.map((one) => one.hash));
		} catch (error) {
			console.error("frames kept for a pending stack could not be read", error);
		}
		const resolver = symbolResolver({
			store: options.store,
			...(options.bucket ? { bucket: options.bucket } : {}),
			caches,
			now,
			savedOnly: true,
		});
		const found = await Promise.all(
			work.map(async (one): Promise<Frame | undefined> => {
				const kept = frames.get(one.hash);
				if (kept && !kept.some((k) => pending(k.frame as unknown as Properties))) {
					return kept[0]?.frame;
				}
				if (!options.bucket) return undefined;
				try {
					const resolved = keptFrames(await resolveFrame(one.raw, resolver, one.hash));
					if (resolved.some((k) => pending(k.frame as unknown as Properties))) return undefined;
					frames.put(one.hash, resolved, frameSymbolRef(one.raw));
					return resolved[0]?.frame;
				} catch (error) {
					// A read is never failed by its translation: the frame is served as stored.
					console.error("a pending frame could not be translated on read", error);
					return undefined;
				}
			}),
		);
		if (found.every((frame) => frame === undefined)) return properties;
		// Kept as an ingest would keep them, so the next read, or occurrence, has them.
		await frames.flush(resolver.symbolSetIdOf).catch((error: unknown) => {
			console.error("frames translated on read were not kept", error);
		});

		const exceptions = list.map((exception) =>
			isRecord(exception) &&
			isRecord(exception.stacktrace) &&
			Array.isArray(exception.stacktrace.frames)
				? {
						...exception,
						stacktrace: { ...exception.stacktrace, frames: [...exception.stacktrace.frames] },
					}
				: exception,
		);
		for (const [i, one] of work.entries()) {
			const frame = found[i];
			if (frame === undefined) continue;
			const [e, f] = one.at;
			((exceptions[e] as Properties).stacktrace as { frames: unknown[] }).frames[f] = frame;
		}
		const inApp = exceptions.flatMap((exception) => {
			const stack = isRecord(exception) ? exception.stacktrace : undefined;
			return isRecord(stack) && stack.type === "resolved" && Array.isArray(stack.frames)
				? stack.frames.filter(
						(frame): frame is Properties => isRecord(frame) && frame.in_app === true,
					)
				: [];
		});
		const still = found.some((frame) => frame === undefined);
		return {
			...properties,
			$exception_list: exceptions,
			$exception_sources: unique(inApp.map((frame) => frame.source)),
			$exception_functions: unique(inApp.map((frame) => frame.resolved_name)),
			$exception_symbolication: still ? "pending" : "translated",
		};
	};
}
