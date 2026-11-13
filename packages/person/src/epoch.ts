/**
 * A project's erasure epoch, as a location reads it for the answers it keeps.
 *
 * An answer kept in a location's cache — a settled count for its hour, a
 * list of people for its five minutes, an endpoint's for its freshness — is
 * keyed by its question, and the question is the same before and after a
 * person in its answer is erased. So each key carries the project's erasure
 * epoch too (`epochCache` in `@plovent/query`, and an endpoint's answer key
 * in `@plovent/api`). The erasure queue's object keeps it (`ErasureDO`): it
 * moves when an erasure is recorded, when each of its hidings has been
 * committed and when the batch is done with it, and an answer kept under an
 * epoch from before is not read again.
 *
 * ## What a question pays
 *
 * Asking the object on every question would put a round trip in front of
 * every answer, the cached ones too: a cached trend came back in 40 ms from
 * the cache and in 255 ms behind an object, measured for the rollup's
 * coverage (`rememberedCoverage` in `@plovent/rollup`). So a location keeps
 * a copy of the epoch in its cache for `EPOCH_FRESH_MS`, which every isolate
 * in it reads. A question that reads or keeps an answer pays one read of the
 * location's cache; and once in that while, a location and a project, the
 * question that finds no copy pays a call to the object as well. Never the
 * isolate's memory: a move made here is read here by the next question,
 * whichever isolate takes it.
 *
 * Where the location's cache keeps nothing, as on a `workers.dev` address,
 * no answer is kept either: there is no epoch (`null`), and the object is
 * not asked, which would otherwise be a call to it on every question. That
 * is found by a mark written and read back (`keeps`), once an isolate.
 *
 * ## How soon
 *
 * The location that took the erasure replaces its copy once the hiding is
 * committed (`epochMoved`), so nothing it kept before is read from then on.
 * Any other location reads the move once its own copy is `EPOCH_FRESH_MS`
 * old, as it learns of a revoked token within its cache's minute.
 *
 * ## Without a queue
 *
 * A deployment that binds no erasure queue has no object to keep an epoch
 * in, and its erasures hide all the same. There the epoch is the location's
 * own: a random mark kept in its cache, replaced by an erasure taken there.
 * It reaches no other location, whose kept answers lapse in their own time;
 * and a mark the cache has dropped is made anew, which costs the location
 * what it kept and never brings an answer back.
 *
 * Where the epoch cannot be read — the object away, or nowhere to keep a
 * mark — it is `null`, and the question is asked of the engine and its
 * answer not kept: lag, never an erased person back.
 */

/** How old a location's copy of the epoch may be: how soon any other location reads an erasure. */
export const EPOCH_FRESH_MS = 60_000;

/**
 * How long a location keeps the mark it made itself, where no queue keeps
 * an epoch. An answer kept longer lapses with it.
 */
export const LOCAL_EPOCH_SECONDS = 86_400;

/** Where the epoch is kept: the erasure queue's object. */
export interface EpochSource {
	epochOf(project: string): Promise<number>;
}

export interface EpochOptions {
	/** The location's cache, which every isolate in it reads. */
	cache?: Cache;
	/** The erasure queue's object, where the deployment binds one: made for each read, as a stub is a request's. */
	source?: () => EpochSource;
	/** `EPOCH_FRESH_MS` unless set. */
	freshMs?: number;
}

const ORIGIN = "https://erasure-epoch.plovent.invalid";

const copyKey = (project: string): Request =>
	new Request(`${ORIGIN}/${encodeURIComponent(project)}`);

/** An epoch as a key holds it: the object's number, or a location's own mark. */
const EPOCH = /^[A-Za-z0-9-]{1,64}$/;

const seconds = (ms: number): number => Math.max(1, Math.round(ms / 1000));

/** A location's own mark: random, so one made anew is never one an answer was kept under. */
const localMark = (): string => `m-${crypto.randomUUID()}`;

/** The location's copy, or null where it holds none it can read. */
async function held(cache: Cache | undefined, project: string): Promise<string | null> {
	if (!cache) return null;
	try {
		const hit = await cache.match(copyKey(project));
		if (!hit) return null;
		const text = (await hit.text()).trim();
		return EPOCH.test(text) ? text : null;
	} catch {
		return null;
	}
}

/** Keeps a copy; one that cannot be written is dropped instead, so the next question reads the epoch afresh. */
async function keep(cache: Cache, project: string, epoch: string, ttl: number): Promise<void> {
	try {
		await cache.put(
			copyKey(project),
			new Response(epoch, {
				headers: { "content-type": "text/plain", "cache-control": `max-age=${ttl}` },
			}),
		);
	} catch {
		await cache.delete(copyKey(project)).catch(() => false);
	}
}

/** How long a cache found to keep nothing is taken to keep nothing, before it is tried again. */
export const NO_CACHE_MS = 5 * 60_000;

/** What each cache was found to do, for the isolate: one that kept a mark keeps; one that did not, until tried again. */
const found = new WeakMap<Cache, { keeps: boolean; until: number }>();

/** Where the mark that tries a cache goes: no project's id starts with `~`. */
const TRIAL = `${ORIGIN}/~trial`;

/**
 * Whether a location's cache keeps what it is given, by a mark written and
 * read back. One on an address Cloudflare's cache does not serve, a
 * `workers.dev` one, keeps nothing: no answer is kept there either, so
 * there is nothing an epoch would key, and the object is not asked for one
 * on every question. Asked only where the cache holds no copy, and once an
 * isolate where it keeps.
 */
async function keeps(cache: Cache): Promise<boolean> {
	const known = found.get(cache);
	if (known && (known.keeps || known.until > Date.now())) return known.keeps;
	let kept = false;
	try {
		await cache.put(
			new Request(TRIAL),
			new Response("1", {
				headers: { "content-type": "text/plain", "cache-control": "max-age=60" },
			}),
		);
		kept = (await cache.match(new Request(TRIAL))) !== undefined;
	} catch {
		kept = false;
	}
	found.set(cache, { keeps: kept, until: Date.now() + NO_CACHE_MS });
	return kept;
}

/**
 * A project's erasure epoch as a kept answer's key holds it, read for each
 * question as the header says: the location's copy, else the object's,
 * kept; or, with no object, the location's own mark. Null where it cannot
 * be read, or where the location's cache keeps nothing, and nothing is to
 * be kept.
 */
export function erasureEpoch(
	project: string,
	options: EpochOptions = {},
): () => Promise<string | null> {
	const { cache, source } = options;
	const fresh = seconds(options.freshMs ?? EPOCH_FRESH_MS);
	return async () => {
		const copy = await held(cache, project);
		if (copy !== null) return copy;
		// A cache that keeps nothing keeps no answer: none to key, and no object to ask.
		if (cache && !(await keeps(cache))) return null;
		if (!source) {
			if (!cache) return null;
			await keep(cache, project, localMark(), LOCAL_EPOCH_SECONDS);
			// As the cache holds it now: another isolate's mark, where two made one at once.
			return held(cache, project);
		}
		let epoch: number;
		try {
			epoch = await source().epochOf(project);
		} catch (error) {
			console.error("erasure epoch unreadable", error instanceof Error ? error.name : "error");
			return null;
		}
		if (!Number.isSafeInteger(epoch) || epoch < 0) return null;
		// Never over a later one: an erasure taken here while the object was asked has
		// replaced the copy already (`epochMoved`), and this read is from before it.
		const now = await held(cache, project);
		if (now !== null && Number(now) >= epoch) return now;
		if (cache) await keep(cache, project, String(epoch), fresh);
		return String(epoch);
	};
}

/**
 * This location's copy replaced, an erasure's hiding committed here: with
 * the epoch the object's move answered; or, with null, where no queue keeps
 * one, with a new mark of the location's own.
 */
export async function epochMoved(
	cache: Cache | undefined,
	project: string,
	epoch: number | null,
	freshMs: number = EPOCH_FRESH_MS,
): Promise<void> {
	if (!cache) return;
	if (epoch === null) await keep(cache, project, localMark(), LOCAL_EPOCH_SECONDS);
	else await keep(cache, project, String(epoch), seconds(freshMs));
}

/**
 * This location's copy dropped, where a move could not be read back: the
 * next question asks the object, which moved when the erasure was recorded.
 */
export async function epochForgotten(cache: Cache | undefined, project: string): Promise<void> {
	await cache?.delete(copyKey(project)).catch(() => false);
}
