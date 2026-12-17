/**
 * Ingest's deduplicator (`Deduplicator` in @plovent/ingest), on DedupeDO:
 * an event an earlier request already took is dropped before anything is
 * made of it, as PostHog's kafka-deduplicator drops it before its ingestion
 * (`rust/kafka-deduplicator` at PostHog commit 75a9609).
 *
 * - **An event's id** is its own uuid, which every copy of it carries. One
 *   sent without, by an old SDK or a hand-made request, is known by what
 *   PostHog's deduplicator keys every event by: its name, distinct id and
 *   timestamp as sent, in the project. One with no timestamp either is never
 *   a copy.
 * - **Its object** is its visitor's, by project and distinct id, hashed, so
 *   the object's name doesn't spell out who the visitor is: every copy of an
 *   event carries its first's distinct id, so reaches its first's object.
 *   A server SDK sends a whole service's events under one distinct id, so
 *   one object; measured on Cloudflare (2026-10-29), one object took 650–750
 *   requests a second, about 14,000 events, slowing but never refusing.
 *   Spread over 16 by id, every request asked up to 16 objects, waited on
 *   the slowest, and cost as many requests, so it is not.
 * - **How long** it is remembered: `MEMORY_MS` (`object.ts`), or, from an SDK
 *   that saves its queue and sends it again after an app restarts,
 *   `SAVED_QUEUE_MS`, written down.
 *
 * It fails open: an object that does not answer within `ANSWER_MS`, or
 * fails, lets go of what the others claimed and throws, and ingest takes
 * every event as new.
 */

import type { DedupeClaim, Deduplicator, Tenant } from "@plovent/ingest";
import { extractDistinctId, type WireEvent } from "@plovent/wire-posthog";
import { type Claim, type DedupeDO, type Late, MEMORY_MS } from "./object.ts";

export { DedupeDO, HOLD_MS, MEMORY_MS } from "./object.ts";
export type { Claim, Late, Verdict } from "./object.ts";
export {
	CONVERSION_KEEP_MS,
	CONVERSION_SHARDS,
	ConversionsDO,
	type ConversionVerdict,
	MATCH_KEEP_MS,
} from "./conversions.ts";
export {
	type ConversionClaim,
	type ConversionObjects,
	conversionObjectName,
	emailIndexer,
	emailMatchKeyer,
	emailSetBy,
	emailSha256,
	looksLikeEmail,
	type MatchingOn,
	normalizedEmail,
	objectConversions,
} from "./conversionclient.ts";

/** How long an SDK that saves its queue is remembered: its queue is sent again when its app next opens. */
export const SAVED_QUEUE_MS = 3 * 24 * 3_600_000;

/**
 * The longest a claim may take: an object holds a copy for at most
 * `HOLD_MS` while the first is stored, and the hop to it is the rest.
 */
export const ANSWER_MS = 15_000;

/** The SDKs that save their queue across app restarts: PostHog's mobile ones, and Plovent's. */
const SAVED_QUEUES = new Set([
	"posthog-ios",
	"posthog-android",
	"posthog-react-native",
	"posthog-flutter",
	"posthog-unity",
	"plovent-react-native",
]);

/** How long an event from an SDK is remembered: a saved queue's for as long as it may be sent again. */
export const keptFor = (lib: string): number =>
	SAVED_QUEUES.has(lib) ? SAVED_QUEUE_MS : MEMORY_MS;

/**
 * How an object is chosen: one per visitor, or a pool of `objects` per
 * project, each visitor hashed to one. Either way a visitor's batch is
 * claimed in one object, at once: spread over objects by event id, a batch
 * and its copy reaching two objects in opposite orders each waited on the
 * other until `HOLD_MS`, and were both stored (1,113 copies in 24,161 events,
 * measured 2026-10-29).
 */
export type DedupeObjects = { by: "visitor" } | { by: "pool"; objects: number };

export interface DedupeOptions {
	/** Unset, by visitor. */
	objects?: DedupeObjects;
	/**
	 * What a copy held past `HOLD_MS`, its first still being stored, becomes:
	 * new (unset), stored again at worst; or held, for a queue's consumer,
	 * which tries its message again later rather than store it twice.
	 */
	late?: Late;
	/** For tests. */
	answerMs?: number;
}

/**
 * The calls a second one object takes, measured on Cloudflare (2026-10-29):
 * 650–750, slowing past it but never refusing.
 */
export const OBJECT_CALLS_PER_SECOND = 700;

/**
 * How many objects a pool needs for `requestsPerSecond` capture requests at
 * peak: each request is two calls to its visitor's object (claim, then
 * settle), and each object is kept half busy, so a burst or an unlucky hash
 * has room. At least 8; a power of two at most 4,096. Wikipedia-scale
 * capture (55,000 requests a second) comes to 512; 64 is 11,200 a second.
 *
 * Changing a deployment's pool moves most visitors to another object, which
 * knows none of their events: a copy within `MEMORY_MS` of the change is
 * stored, as the daily copy count would show. So a pool is sized for the
 * peak ahead, not the traffic of the day.
 */
export function dedupePoolFor(requestsPerSecond: number): number {
	const needed = Math.ceil((2 * Math.max(0, requestsPerSecond)) / (OBJECT_CALLS_PER_SECOND / 2));
	let objects = 8;
	while (objects < needed && objects < 4_096) objects *= 2;
	return objects;
}

/**
 * A deployment's pool where `DEDUPE_OBJECTS` is unset: 64 objects a project,
 * about 11,000 capture requests a second (`dedupePoolFor`). The pool, not an
 * object a visitor, is what the ingest queue's consumer was measured with:
 * a claim's p50 25 ms against 496 ms for a
 * visitor's own object, created cold.
 */
export const DEFAULT_POOL = 64;

/** `DEDUPE_OBJECTS`: `pool:<n>`, `DEFAULT_POOL` unset, or `visitor`. Anything else is refused. */
export function dedupeObjectsOf(value: string | undefined): DedupeObjects {
	const given = value?.trim() ?? "";
	if (given === "") return { by: "pool", objects: DEFAULT_POOL };
	if (given === "visitor") return { by: "visitor" };
	const match = /^pool:(\d{1,5})$/.exec(given);
	const objects = match ? Number(match[1]) : 0;
	if (objects < 1) {
		throw new Error(`DEDUPE_OBJECTS ${JSON.stringify(value)}: \`visitor\`, or \`pool:<n>\``);
	}
	return { by: "pool", objects };
}

/** A lowercase uuid, or null. */
function uuidOf(value: unknown): string | null {
	if (typeof value !== "string") return null;
	const lower = value.trim().toLowerCase();
	return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(lower)
		? lower
		: null;
}

/** 64-bit FNV-1a, as hex: a name for what is not to be read back. */
function fnv(text: string): string {
	let hash = 0xcbf29ce484222325n;
	for (const byte of new TextEncoder().encode(text)) {
		hash ^= BigInt(byte);
		hash = (hash * 0x100000001b3n) & 0xffffffffffffffffn;
	}
	return hash.toString(16).padStart(16, "0");
}

/** An event's id, the same in every copy of it; null where it has none to go by. */
export function dedupeKey(wire: WireEvent, distinctId: string): string | null {
	const uuid = uuidOf(wire.uuid);
	if (uuid) return uuid;
	if (wire.timestamp === undefined || wire.timestamp === null || wire.timestamp === "") return null;
	return `c:${fnv(`${wire.event ?? ""}\0${distinctId}\0${String(wire.timestamp)}`)}`;
}

function libOf(wire: WireEvent): string {
	const lib = wire.properties?.$lib;
	return typeof lib === "string" ? lib : "";
}

/** The object a visitor's events are kept in. */
export function dedupeObjectName(
	objects: DedupeObjects,
	project: string,
	distinctId: string,
): string {
	const visitor = fnv(`${project}\0${distinctId}`);
	if (objects.by === "pool") {
		return `p:${project}:${Number.parseInt(visitor.slice(-8), 16) % objects.objects}`;
	}
	return `v:${project}:${visitor}`;
}

interface Asked {
	name: string;
	/** Each claim's index in the batch. */
	indexes: number[];
	claims: Claim[];
}

function withinTime<T>(promise: Promise<T>, ms: number): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	return Promise.race([
		promise,
		new Promise<never>((_, refuse) => {
			timer = setTimeout(() => refuse(new Error(`no answer within ${ms} ms`)), ms);
		}),
	]).finally(() => clearTimeout(timer));
}

export function objectDeduplicator(
	namespace: DurableObjectNamespace<DedupeDO>,
	options: DedupeOptions = {},
): Deduplicator {
	const objects = options.objects ?? { by: "visitor" };
	const answerMs = options.answerMs ?? ANSWER_MS;
	const late = options.late ?? "new";
	return {
		// A claim and its settling, each object asked: what `claim` below asks, counted first.
		cost(tenant: Tenant, events: readonly WireEvent[]): number {
			const names = new Set<string>();
			for (const wire of events) {
				const distinctId = extractDistinctId(wire);
				if (distinctId === "" || dedupeKey(wire, distinctId) === null) continue;
				names.add(dedupeObjectName(objects, tenant.project_id, distinctId));
			}
			return 2 * names.size;
		},
		async claim(tenant: Tenant, events: readonly WireEvent[]): Promise<DedupeClaim> {
			const asked = new Map<string, Asked>();
			for (const [index, wire] of events.entries()) {
				const distinctId = extractDistinctId(wire);
				if (distinctId === "") continue;
				const key = dedupeKey(wire, distinctId);
				if (key === null) continue;
				const lib = libOf(wire);
				const name = dedupeObjectName(objects, tenant.project_id, distinctId);
				const keepMs = keptFor(lib);
				const one = asked.get(name) ?? { name, indexes: [], claims: [] };
				one.indexes.push(index);
				one.claims.push({ key, keepMs });
				asked.set(name, one);
			}
			const all = [...asked.values()];
			const answers = await Promise.allSettled(
				all.map((one) =>
					withinTime(
						namespace.getByName(one.name).claim(one.claims, undefined, undefined, late),
						answerMs,
					),
				),
			);
			const copies = new Set<number>();
			const held = new Set<number>();
			/** Per object, the keys this request claimed as new. */
			const claimed: { name: string; keys: string[]; indexes: number[] }[] = [];
			const failures: unknown[] = [];
			for (const [i, answer] of answers.entries()) {
				const one = all[i] as Asked;
				if (answer.status === "rejected") {
					failures.push(answer.reason);
					continue;
				}
				const mine = { name: one.name, keys: [] as string[], indexes: [] as number[] };
				for (const [k, verdict] of answer.value.entries()) {
					const index = one.indexes[k] as number;
					if (verdict === "copy") copies.add(index);
					else if (verdict === "held") held.add(index);
					else {
						mine.keys.push((one.claims[k] as Claim).key);
						mine.indexes.push(index);
					}
				}
				claimed.push(mine);
			}
			const settle = async (released: (index: number) => boolean): Promise<void> => {
				await Promise.allSettled(
					claimed
						.filter((one) => one.keys.length > 0)
						.map((one) => {
							const taken: string[] = [];
							const letGo: string[] = [];
							for (const [k, key] of one.keys.entries()) {
								(released(one.indexes[k] as number) ? letGo : taken).push(key);
							}
							return namespace.getByName(one.name).settle(taken, letGo);
						}),
				).then((settled) => {
					for (const one of settled) {
						if (one.status === "rejected") console.error("dedupe claims not settled", one.reason);
					}
				});
			};
			if (failures.length > 0) {
				// What the others claimed is let go, so a copy of it is not held for nothing.
				await settle(() => true);
				throw new AggregateError(failures, "deduplicator did not answer");
			}
			return { copies, held, settle: (released) => settle((index) => released.has(index)) };
		},
	};
}
