/**
 * JavaScript frames resolved through their source maps, as cymbal's catalog
 * finds a symbol set (`symbol_store/{saving,chunk_id,caching}.rs` at PostHog
 * `6e7cc9f`): by chunk id first, an upload, then by the script's URL; a
 * stored failure stands a day, and a fresh one is cached five minutes in
 * the isolate. A URL's set is fetched, and saved, bytes in R2 and a row in
 * the issues object, so it is fetched once. Parsed sets are kept in the
 * isolate while they fit, ten minutes each, and each project's are its own.
 *
 * A batch's sets are loaded within its budget, where it has one (the urgent
 * errors path's G3): a set still loading when it runs out is let finish
 * after, kept for the next batch, and its frames are left minified, saying
 * so, rather than hold the batch, every product's events in it, for up to
 * the fetch's 30 s.
 *
 * And frames resolved once are kept (`symbol/local.rs`): in the issues
 * object, half an hour if resolved and five minutes if not, as uploading a
 * map may resolve them; and in the isolate.
 */

import type { FetchContext } from "./fetcher.ts";
import { fetchSourceMap } from "./fetcher.ts";
import type {
	FrameCache,
	HermesFound,
	JsResolveError,
	ResolvedFrame,
	SourceLocation,
	SourceMapResolver,
	SymbolRef,
} from "./frames.ts";
import { sha512Hex } from "./hash.ts";
import type { HermesMap } from "./hermesmap.ts";
import type { ReleaseFound } from "./release.ts";
import type { SourceMapCache } from "./smcache.ts";

/** What reads a source map, loaded the first time a set is read (indexing.ts). */
const indexer = () => import("./indexing.ts");
import { SourceMapError } from "./sourcemap.ts";
import type { ReleaseLookup, SymbolStore } from "./store.ts";
import {
	MAX_SYMBOL_SET_BYTES,
	readHermesMap,
	readSourceAndMap,
	SymbolDataError,
	writeSourceAndMap,
} from "./symboldata.ts";
import {
	FAILURE_RETRY_MS,
	type StoredFrame,
	type StoredRelease,
	type StoredSymbolSet,
} from "./symbolstore.ts";
import { MAX_VALUE_BYTES, truncateWithEllipsis, uuidV7 } from "./exceptions.ts";

/** Where symbol sets' bytes are: R2, as the resolver uses it. */
export interface SymbolBucket {
	/** An object's size, and its bytes when read; null for none. */
	get(key: string): Promise<{ size: number; read(): Promise<Uint8Array> } | null>;
	put(key: string, data: Uint8Array): Promise<void>;
	delete(key: string): Promise<void>;
}

/** An R2 bucket as a `SymbolBucket`. */
export function r2Symbols(bucket: R2Bucket): SymbolBucket {
	return {
		get: async (key) => {
			const object = await bucket.get(key);
			if (!object) return null;
			return { size: object.size, read: async () => new Uint8Array(await object.arrayBuffer()) };
		},
		put: async (key, data) => {
			await bucket.put(key, data);
		},
		delete: async (key) => {
			await bucket.delete(key);
		},
	};
}

/** cymbal's `symbol_set_negative_cache_ttl_seconds`. */
export const NEGATIVE_TTL_MS = 300_000;

/**
 * How long an isolate keeps a release as the project's object found it, or
 * found none: a release made or uploaded shows on exceptions within it.
 */
export const RELEASE_TTL_MS = 60_000;
/** cymbal's `frame_resolved_ttl_seconds` and `frame_unresolved_ttl_seconds`. */
export const RESOLVED_FRAME_TTL_MS = 1_800_000;
export const UNRESOLVED_FRAME_TTL_MS = 300_000;

/**
 * How long an isolate keeps a parsed set before it is read again: a set
 * deleted, or uploaded again under its chunk id, resolves nothing more past it.
 */
export const SYMBOL_SET_TTL_MS = 600_000;

/** A set as it is kept parsed: a JavaScript source map's index, or a composed Hermes map. */
type ParsedSet = SourceMapCache | HermesMap;

const isHermes = (set: ParsedSet): set is HermesMap => "functionMaps" in set;

/** What an isolate keeps, whichever project's: one budget of bytes and of entries for all. */
interface Kept {
	sets: Map<string, { cache: ParsedSet; until: number }>;
	setBytes: number;
	failures: Map<string, { error: JsResolveError; until: number }>;
	frames: Map<string, { frames: ResolvedFrame[]; until: number }>;
	releases: Map<string, { release: StoredRelease | null; until: number }>;
}

/**
 * What outlives a batch in the isolate: parsed sets, failures, and frames.
 * Each is its project's own (`of`): a chunk id, a script's URL and a raw
 * frame's hash are whatever an event says, so one kept for every project
 * would answer another project's event with this one's source.
 */
export class SymbolCaches {
	private kept: Kept = {
		sets: new Map(),
		setBytes: 0,
		failures: new Map(),
		frames: new Map(),
		releases: new Map(),
	};
	/** Before every key: whose entries these are. */
	private scope = "";
	private readonly maxSetBytes: number;
	private readonly maxFrames: number;

	constructor({ maxSetBytes = 48_000_000, maxFrames = 10_000 } = {}) {
		this.maxSetBytes = maxSetBytes;
		this.maxFrames = maxFrames;
	}

	/**
	 * These caches as one project's: what is kept through it is read through it
	 * alone, and the isolate's one budget is shared by every project's.
	 */
	of(project: string): SymbolCaches {
		const own = new SymbolCaches({ maxSetBytes: this.maxSetBytes, maxFrames: this.maxFrames });
		own.kept = this.kept;
		own.scope = `${this.scope}${project}\u0000`;
		return own;
	}

	set(key: string, now: number): SourceMapCache | undefined {
		const found = this.parsed(key, now);
		return found && !isHermes(found) ? found : undefined;
	}

	/** A composed Hermes map kept under `key`, as `set` keeps a source map's index. */
	hermesSet(key: string, now: number): HermesMap | undefined {
		const found = this.parsed(key, now);
		return found && isHermes(found) ? found : undefined;
	}

	private parsed(key: string, now: number): ParsedSet | undefined {
		const at = this.scope + key;
		const found = this.kept.sets.get(at);
		if (!found) return undefined;
		this.kept.sets.delete(at);
		if (found.until <= now) {
			this.kept.setBytes -= found.cache.bytes;
			return undefined;
		}
		// Least recently used last out: a hit moves it to the end.
		this.kept.sets.set(at, found);
		return found.cache;
	}

	keepSet(key: string, cache: ParsedSet, now: number) {
		if (cache.bytes > this.maxSetBytes) return;
		const at = this.scope + key;
		// Counted once: each of a batch's frames keeps the set it waited for.
		const before = this.kept.sets.get(at);
		if (before) {
			this.kept.sets.delete(at);
			this.kept.setBytes -= before.cache.bytes;
		}
		this.kept.sets.set(at, { cache, until: now + SYMBOL_SET_TTL_MS });
		this.kept.setBytes += cache.bytes;
		for (const [oldest, kept] of this.kept.sets) {
			if (this.kept.setBytes <= this.maxSetBytes) break;
			this.kept.sets.delete(oldest);
			this.kept.setBytes -= kept.cache.bytes;
		}
	}

	failure(ref: string, now: number): JsResolveError | undefined {
		const at = this.scope + ref;
		const found = this.kept.failures.get(at);
		if (found && found.until > now) return found.error;
		if (found) this.kept.failures.delete(at);
		return undefined;
	}

	keepFailure(ref: string, error: JsResolveError, now: number) {
		if (this.kept.failures.size >= this.maxFrames) this.kept.failures.clear();
		this.kept.failures.set(this.scope + ref, { error, until: now + NEGATIVE_TTL_MS });
	}

	forgetFailure(ref: string) {
		this.kept.failures.delete(this.scope + ref);
	}

	frame(hash: string, now: number): ResolvedFrame[] | undefined {
		const at = this.scope + hash;
		const found = this.kept.frames.get(at);
		if (found && found.until > now) return found.frames;
		if (found) this.kept.frames.delete(at);
		return undefined;
	}

	/** A release as last found by `key` (`id:`, `hash:` or `ref:`), null for none; undefined unknown. */
	release(key: string, now: number): StoredRelease | null | undefined {
		const at = this.scope + key;
		const found = this.kept.releases.get(at);
		if (found && found.until > now) return found.release;
		if (found) this.kept.releases.delete(at);
		return undefined;
	}

	keepRelease(key: string, release: StoredRelease | null, now: number) {
		if (this.kept.releases.size >= this.maxFrames) this.kept.releases.clear();
		this.kept.releases.set(this.scope + key, { release, until: now + RELEASE_TTL_MS });
	}

	keepFrame(hash: string, frames: ResolvedFrame[], until: number) {
		if (this.kept.frames.size >= this.maxFrames) {
			const oldest = this.kept.frames.keys().next().value;
			if (oldest !== undefined) this.kept.frames.delete(oldest);
		}
		this.kept.frames.set(this.scope + hash, { frames, until });
	}
}

export interface ResolverOptions {
	store: SymbolStore;
	/** Without it, an upload cannot be read, nor a fetched set saved. */
	bucket?: SymbolBucket;
	/** How scripts and maps are fetched; none fetched without it. */
	fetch?: FetchContext;
	caches?: SymbolCaches;
	/**
	 * The page the batch came from (`BatchContext.origin`), which `fetch`'s
	 * guard holds its fetches to: what it held back is kept for that page
	 * alone, so one page's refusal is never another's.
	 */
	origin?: string | null;
	now?: () => number;
	/**
	 * How long the batch waits for its sets, from the resolver's making, and
	 * where a set still loading then goes on: the invocation's `waitUntil`.
	 * Without it, every set is waited for.
	 */
	budget?: { ms: number; later: (work: Promise<unknown>) => void };
	/**
	 * Only the sets already saved, as a stored stack is translated where it
	 * is read (`pendingTranslator`): nothing fetched, and a URL with no set
	 * saved yet still loading (`pending`), not one without a map.
	 */
	savedOnly?: boolean;
}

/** A batch's symbolication budget: what its sets may take before its frames go minified. */
export const SYMBOLICATION_BUDGET_MS = 2_000;

const LATE = Symbol("late");

const missingChunk = (ref: string): JsResolveError => ({
	kind: "other",
	message: `No sourcemap uploaded for chunk id: ${ref}`,
});

const invalidSourceAndMap: JsResolveError = { kind: "other", message: "Invalid Source and Map" };

/** Why a composed Hermes map did not load, in cymbal's words. */
type HermesFailure = Extract<HermesFound, { kind: "failed" }>;

/**
 * A failure as it is kept, its URL and its words at most `MAX_VALUE_BYTES`,
 * as the frame that shows it keeps them (`keptFrames`): they name the URL an
 * event sent, any length. cymbal keeps a failure whole, as its JSON in
 * Postgres (`save_failure`, symbol_store/saving.rs at 019dfc5109); here it is
 * a row of the project's object, which holds 2 MB, and cut before it is
 * written, as JSON cannot be cut after.
 */
export function keptFailure(error: JsResolveError): JsResolveError {
	if (error.kind === "no_sourcemap")
		return { ...error, url: truncateWithEllipsis(error.url, MAX_VALUE_BYTES) };
	if (error.kind === "other")
		return { ...error, message: truncateWithEllipsis(error.message, MAX_VALUE_BYTES) };
	return error;
}

/** A failure stored as JSON, read back; one that does not read is none. */
function storedFailure(reason: string | null): JsResolveError | undefined {
	if (reason === null) return undefined;
	try {
		const parsed = JSON.parse(reason) as JsResolveError;
		return typeof parsed === "object" && parsed !== null && "kind" in parsed ? parsed : undefined;
	} catch {
		return undefined;
	}
}

/** A set's key in the isolate, chunk ids and URLs kept apart, as `SymbolSetCacheKey` keeps them. */
const cacheKey = (ref: SymbolRef) =>
	ref.chunkId !== undefined && ref.url !== undefined
		? `both:${ref.chunkId}\u0000${ref.url}`
		: ref.chunkId !== undefined
			? `chunk-id:${ref.chunkId}`
			: `inner:${ref.url ?? ""}`;

/** A resolver for one batch: its sets loaded once each, and the rows it saw kept by ref. */
export function symbolResolver(options: ResolverOptions): SourceMapResolver & {
	/** The id of the set a ref names, where this batch saw one. */
	symbolSetIdOf(ref: string): string | undefined;
	uploaded(chunkId: string): Promise<boolean>;
} {
	const caches = options.caches ?? new SymbolCaches();
	const now = options.now ?? (() => Date.now());
	const loading = new Map<string, Promise<SourceMapCache | JsResolveError>>();
	const idsByRef = new Map<string, string>();
	const budget = options.budget;
	const deadline = budget ? Date.now() + budget.ms : Number.POSITIVE_INFINITY;
	const late = new Set<string>();
	/** Where a URL's fetch held back for this batch's page is kept: apart from the set's own failures. */
	const heldRef = (url: string) => `held:${options.origin ?? ""}\u0000${url}`;

	/** A set's load, as far as the budget waits: past it, let finish after and kept for the next batch. */
	async function inBudget<Loaded extends ParsedSet | { kind: string }>(
		key: string,
		work: Promise<Loaded>,
	): Promise<Loaded | typeof LATE> {
		if (!budget) return work;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const result = await Promise.race([
			work,
			new Promise<typeof LATE>((settle) => {
				timer = setTimeout(() => settle(LATE), Math.max(0, deadline - Date.now()));
			}),
		]);
		clearTimeout(timer);
		if (result === LATE && !late.has(key)) {
			late.add(key);
			budget.later(
				work.then(
					(cache) => {
						if (!("kind" in cache)) caches.keepSet(key, cache as ParsedSet, now());
					},
					(error: unknown) => console.error("a source map loaded after its batch failed", error),
				),
			);
		}
		return result;
	}

	/**
	 * A React Native set's bytes read and decoded: `HermesMapProvider::parse`,
	 * its failures in `HermesError`'s words.
	 */
	async function parseHermes(bytes: Uint8Array): Promise<HermesMap | HermesFailure> {
		let text: string;
		try {
			text = readHermesMap(bytes);
		} catch (error) {
			if (error instanceof SymbolDataError) {
				return { kind: "failed", message: `Data error: ${error.message}` };
			}
			throw error;
		}
		const { decodeHermesMap } = await indexer();
		try {
			return decodeHermesMap(text);
		} catch (error) {
			if (error instanceof SourceMapError) {
				return { kind: "failed", message: `Invalid map: ${error.message}` };
			}
			throw error;
		}
	}

	/**
	 * The composed map uploaded under a chunk id: `ChunkIdFetcher` over the
	 * Hermes provider. A Hermes frame names its chunk id alone, never a URL,
	 * so nothing is fetched.
	 */
	async function loadHermes(chunkId: string): Promise<HermesMap | HermesFailure> {
		const missing: HermesFailure = {
			kind: "failed",
			message: `No sourcemap uploaded for chunk id: ${chunkId}`,
		};
		const row = (await options.store.lookupSymbolSets([chunkId], now()))[chunkId];
		if (!row?.storage_key || !options.bucket) return missing;
		idsByRef.set(chunkId, row.id);
		const object = await options.bucket.get(row.storage_key);
		if (!object) {
			// Its bytes are gone: the row goes, and the frame says nothing was uploaded.
			await options.store.deleteSymbolSet(row.id);
			return missing;
		}
		if (object.size > MAX_SYMBOL_SET_BYTES) {
			return {
				kind: "failed",
				message: `Data error: Data too long, expected ${MAX_SYMBOL_SET_BYTES}, got ${object.size}`,
			};
		}
		return parseHermes(await object.read());
	}

	/** A set's bytes read and indexed: `Parser::parse`, any index error cymbal's one message. */
	async function parseBytes(bytes: Uint8Array): Promise<SourceMapCache | JsResolveError> {
		let parts: ReturnType<typeof readSourceAndMap>;
		try {
			parts = readSourceAndMap(bytes);
		} catch (error) {
			if (error instanceof SymbolDataError) {
				return { kind: "other", message: `JSDataError: ${error.message}` };
			}
			throw error;
		}
		const { buildSourceMapCache } = await indexer();
		try {
			return buildSourceMapCache(parts.minifiedSource, parts.sourcemap);
		} catch {
			return invalidSourceAndMap;
		}
	}

	/** A stored set's bytes, refused unread where they could not be held. */
	async function readStored(key: string): Promise<Uint8Array | JsResolveError | null> {
		const object = await (options.bucket as SymbolBucket).get(key);
		if (!object) return null;
		if (object.size > MAX_SYMBOL_SET_BYTES) {
			return {
				kind: "other",
				message: `JSDataError: Data too long, expected ${MAX_SYMBOL_SET_BYTES}, got ${object.size}`,
			};
		}
		return object.read();
	}

	/** A URL's script and map fetched, indexed and saved: the saving layer's miss. */
	async function fetchAndSave(url: string): Promise<SourceMapCache | JsResolveError> {
		const t = now();
		const fail = async (error: JsResolveError) => {
			const kept = keptFailure(error);
			await options.store.saveSymbolSetFailure(url, JSON.stringify(kept), t);
			caches.keepFailure(url, kept, t);
			return kept;
		};
		const fetched = await fetchSourceMap(new URL(url), {
			...options.fetch,
			// A chunk id the script names, uploaded: read in place of the map.
			rescue: async (id) => {
				const row = (await options.store.lookupSymbolSets([id], t))[id];
				if (!row?.storage_key || !options.bucket) return undefined;
				const stored = await readStored(row.storage_key);
				if (stored === null) await options.store.deleteSymbolSet(row.id);
				return stored instanceof Uint8Array ? stored : undefined;
			},
		});
		// Held back by the project's hosts or its hour (API.md §5.22): said on the frame, kept in
		// the isolate a few minutes for the page it was held for, and never stored as the set's
		// failure, so it is tried again.
		if (fetched.kind === "held") {
			caches.keepFailure(heldRef(url), fetched.error, t);
			return fetched.error;
		}
		if (fetched.kind !== "fetched" && fetched.kind !== "rescued") return fail(fetched);
		let bytes: Uint8Array;
		let cache: SourceMapCache | JsResolveError;
		if (fetched.kind === "rescued") {
			bytes = fetched.data;
			cache = await parseBytes(bytes);
		} else {
			const size = fetched.source.length + fetched.map.length;
			if (size > MAX_SYMBOL_SET_BYTES) {
				return fail({
					kind: "other",
					message: `JSDataError: Data too long, expected ${MAX_SYMBOL_SET_BYTES}, got ${size}`,
				});
			}
			const { buildSourceMapCache } = await indexer();
			try {
				cache = buildSourceMapCache(fetched.source, fetched.map);
			} catch (error) {
				// cymbal decodes a fetched map before keeping it, and names a bad one.
				cache =
					error instanceof SourceMapError
						? { kind: "other", message: `Invalid source map: ${error.message}` }
						: invalidSourceAndMap;
			}
			if ("kind" in cache) return fail(cache);
			bytes = writeSourceAndMap({ minifiedSource: fetched.source, sourcemap: fetched.map });
		}
		if ("kind" in cache) return fail(cache);
		if (options.bucket) {
			const key = `symbolsets/${uuidV7(t)}`;
			await options.bucket.put(key, bytes);
			const saved = await options.store.saveFetchedSymbolSet(url, key, await sha512Hex([bytes]), t);
			if (saved.saved && saved.id) idsByRef.set(url, saved.id);
			else await options.bucket.delete(key);
		}
		caches.forgetFailure(url);
		return cache;
	}

	/** `Saving::fetch` over `ChunkIdFetcher` over the provider, for one ref. */
	async function load(ref: SymbolRef): Promise<SourceMapCache | JsResolveError> {
		const t = now();
		// A script named by its URL alone, its fetch held back for this page lately: its frames
		// are kept nowhere (`heldFrame`), so nothing is asked of the project's object for each.
		const heldLately =
			ref.chunkId === undefined && ref.url !== undefined
				? caches.failure(heldRef(ref.url), t)
				: undefined;
		if (heldLately) return heldLately;
		const lookupRefs = [ref.chunkId, ref.url].filter((one): one is string => one !== undefined);
		const asked = lookupRefs.filter((one) => !caches.failure(one, t));
		// Every ref failed lately in this isolate: nothing to ask the project's object.
		const rows: Record<string, StoredSymbolSet> =
			asked.length > 0 ? await options.store.lookupSymbolSets(asked, t) : {};
		for (const one of lookupRefs) {
			const negative = caches.failure(one, t);
			if (negative) return negative;
			const row = rows[one];
			if (!row) continue;
			idsByRef.set(one, row.id);
			if (row.storage_key) {
				const stored = options.bucket ? await readStored(row.storage_key) : null;
				if (stored === null) {
					// Its bytes are gone: the row goes, and the frame says nothing was uploaded.
					if (options.bucket) await options.store.deleteSymbolSet(row.id);
					return missingChunk(one);
				}
				return stored instanceof Uint8Array ? parseBytes(stored) : stored;
			}
			if (row.last_used !== null && t - row.last_used < FAILURE_RETRY_MS) {
				const stored = storedFailure(row.failure_reason) ?? invalidSourceAndMap;
				caches.keepFailure(one, stored, t);
				return stored;
			}
			// A failure over a day old: tried again.
		}
		if (ref.url === undefined) return missingChunk(ref.chunkId ?? "");
		if (options.savedOnly) return { kind: "pending", ref: ref.url };
		if (!options.fetch) return { kind: "no_sourcemap", url: ref.url };
		// Held back for this page lately: not asked of its hosts and its hour again yet.
		const held = caches.failure(heldRef(ref.url), t);
		if (held) return held;
		return fetchAndSave(ref.url);
	}

	const uploads = new Map<string, Promise<boolean>>();
	const hermesLoading = new Map<string, Promise<HermesMap | HermesFailure>>();
	return {
		symbolSetIdOf: (ref) => idsByRef.get(ref),
		async hermes(chunkId, offset): Promise<HermesFound> {
			// Kept apart from a JavaScript set under the same chunk id, which reads its bytes otherwise.
			const key = `hermes:${chunkId}`;
			let map = caches.hermesSet(key, now());
			if (!map) {
				let pending = hermesLoading.get(key);
				if (!pending) {
					pending = loadHermes(chunkId);
					hermesLoading.set(key, pending);
				}
				const loaded = await inBudget(key, pending);
				if (loaded === LATE) return { kind: "pending", ref: chunkId };
				if ("kind" in loaded) return loaded;
				map = loaded;
				caches.keepSet(key, map, now());
			}
			if (offset === undefined) return { kind: "no_offset" };
			const { locateHermes } = await indexer();
			return locateHermes(map, chunkId, offset);
		},
		uploaded(chunkId) {
			let known = uploads.get(chunkId);
			if (!known) {
				known = options.store.lookupSymbolSets([chunkId], now()).then((rows) => {
					const row = rows[chunkId];
					if (row) idsByRef.set(chunkId, row.id);
					return row?.storage_key !== undefined && row.storage_key !== null;
				});
				uploads.set(chunkId, known);
			}
			return known;
		},
		async resolve(ref, line0, column): Promise<SourceLocation | JsResolveError> {
			const key = cacheKey(ref);
			let cache: SourceMapCache | JsResolveError | undefined = caches.set(key, now());
			if (!cache) {
				let pending = loading.get(key);
				if (!pending) {
					pending = load(ref);
					loading.set(key, pending);
				}
				const loaded = await inBudget(key, pending);
				if (loaded === LATE) return { kind: "pending", ref: ref.url ?? ref.chunkId ?? "" };
				cache = loaded;
				if (!("kind" in cache)) caches.keepSet(key, cache, now());
			}
			if ("kind" in cache) return cache;
			const { locate } = await indexer();
			return locate(cache, line0, column);
		},
	};
}

// ---------------------------------------------------------------------------
// Frames resolved once.

const ttlOf = (frames: readonly { frame: { resolved: boolean } }[]) =>
	frames.every((one) => one.frame.resolved) ? RESOLVED_FRAME_TTL_MS : UNRESOLVED_FRAME_TTL_MS;

export function frameCache(
	store: SymbolStore,
	caches: SymbolCaches,
	now: () => number = () => Date.now(),
): FrameCache {
	const found = new Map<string, ResolvedFrame[]>();
	const pending = new Map<string, { frames: ResolvedFrame[]; ref: string | undefined }>();
	let releases: ReleaseFound | undefined;
	return {
		releases: () => releases,
		async prefetch(hashes, asks) {
			const t = now();
			const misses: string[] = [];
			for (const hash of new Set(hashes)) {
				const kept = caches.frame(hash, t);
				if (kept) found.set(hash, kept);
				else misses.push(hash);
			}
			// Releases this isolate found lately are not asked again.
			const known: ReleaseFound = { byId: {}, byHash: {}, byRef: {} };
			const ask: ReleaseLookup = { ids: [], hashes: [], refs: [] };
			const kinds = [
				["id", "ids", "byId"],
				["hash", "hashes", "byHash"],
				["ref", "refs", "byRef"],
			] as const;
			for (const [prefix, list, by] of kinds) {
				for (const value of new Set(asks?.[list] ?? [])) {
					const kept = caches.release(`${prefix}:${value}`, t);
					if (kept === undefined) ask[list].push(value);
					else if (kept) known[by][value] = kept;
				}
			}
			const asked =
				asks !== undefined && asks.ids.length + asks.hashes.length + asks.refs.length > 0;
			const askReleases = ask.ids.length + ask.hashes.length + ask.refs.length > 0;
			if (asked) releases = known;
			if (misses.length === 0 && !askReleases) return;
			const fetched = await store.prefetch(misses, ask);
			for (const [prefix, list, by] of kinds) {
				for (const value of ask[list]) {
					const release = fetched.releases[by][value] ?? null;
					caches.keepRelease(`${prefix}:${value}`, release, t);
					if (release) known[by][value] = release;
				}
			}
			if (asked) releases = known;
			const stored = fetched.frames;
			for (const [hash, rows] of Object.entries(stored)) {
				const frames: ResolvedFrame[] = rows.map((row) => ({
					frame: row.contents,
					...(row.context ? { context: row.context } : {}),
				}));
				const createdAt = Math.min(...rows.map((row) => row.created_at));
				const until = createdAt + ttlOf(frames);
				if (until <= t) continue;
				found.set(hash, frames);
				caches.keepFrame(hash, frames, until);
			}
		},
		get: (hash) => found.get(hash) ?? pending.get(hash)?.frames,
		put(hash, frames, ref) {
			pending.set(hash, { frames, ref });
			caches.keepFrame(hash, frames, now() + ttlOf(frames));
		},
		async flush(symbolSetIdOf) {
			if (pending.size === 0) return;
			const t = now();
			const rows: StoredFrame[] = [];
			for (const [hash, { frames, ref }] of pending) {
				const symbolSetId = (ref === undefined ? undefined : symbolSetIdOf?.(ref)) ?? null;
				for (const [part, one] of frames.entries()) {
					rows.push({
						id: uuidV7(t),
						raw_id: hash,
						part,
						contents: one.frame,
						resolved: one.frame.resolved,
						context: one.context ?? null,
						symbol_set_id: symbolSetId,
						created_at: t,
					});
				}
			}
			pending.clear();
			await store.saveFrames(rows);
		},
	};
}
