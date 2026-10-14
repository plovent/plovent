/**
 * Masking, as PostHog's HogMasker does it
 * (`nodejs/src/cdp/services/monitoring/hog-masker.service.ts` at `6e7cc9f`,
 * MIT): a function's masking hash, a Hog template, is run over each
 * invocation's globals; the MD5 of its result names a counter that lives
 * for the masking's TTL from its first count; and an invocation runs only
 * where its count crosses the threshold: the first in each window without
 * one, every threshold-th with one. A hash that comes out empty, or fails,
 * masks nothing. A store that fails masks everything: with masking set, the
 * usual case is not to send.
 *
 * Here the hash sees the event's globals without the function's inputs,
 * which are built only when the function runs.
 */

import { createHash } from "node:crypto";
import { exec, HOG_EXTERNAL } from "@plovent/hog";
import type { Masking } from "./types.ts";

const MASKER_MAX_TTL = 60 * 60 * 24;
const MASKER_MIN_TTL = 1;
const MASKER_TIMEOUT_MS = 50;

/** The masking's window in seconds, kept within one second and one day. */
export function maskTtl(masking: { ttl: number | null }): number {
	return Math.max(MASKER_MIN_TTL, Math.min(MASKER_MAX_TTL, masking.ttl ?? MASKER_MAX_TTL));
}

/** The hash an invocation counts under, or null where it is not masked. */
export function maskHash(
	masking: Pick<Masking, "bytecode">,
	globals: Record<string, unknown>,
): string | null {
	let result: unknown;
	try {
		result = exec(masking.bytecode as unknown[], {
			globals,
			timeout: MASKER_TIMEOUT_MS,
			maxAsyncSteps: 0,
			external: HOG_EXTERNAL,
		}).result;
	} catch {
		return null;
	}
	if (!result) return null;
	return createHash("md5").update(String(result)).digest("hex").slice(0, 32);
}

/** How many of a batch's `increment` counts, taking the counter to `count`, may run. */
export function allowedExecutions(
	count: number,
	increment: number,
	threshold: number | null,
): number {
	const old = count - increment;
	if (threshold) return Math.floor((count - 1) / threshold) - Math.floor((old - 1) / threshold);
	return old === 0 ? 1 : 0;
}

/** Counters by function and hash, each until its expiry (milliseconds). */
export interface MaskStore {
	/** Adds to the counter, starting it with the expiry where it is new or expired; the new count. */
	increment(functionId: string, hash: string, by: number, expiresAt: number, now: number): number;
	/** Takes back counts, where the counter still lives. */
	release(functionId: string, hash: string, by: number, now: number): void;
}

export interface MaskSubject {
	functionId: string;
	masking: Masking | null;
	globals: Record<string, unknown>;
}

type Mask = {
	functionId: string;
	hash: string;
	ttl: number;
	threshold: number | null;
	increment: number;
	allowed: number;
};

/**
 * Sorts a batch into the masked and the not masked (`filterByMasking`), in
 * the batch's order. `release` takes back this call's counts, for a caller
 * that failed to queue what it was allowed.
 */
export function filterByMasking<T>(
	items: readonly T[],
	subject: (item: T) => MaskSubject,
	store: MaskStore | null,
	now: number = Date.now(),
): { masked: T[]; notMasked: T[]; release: () => void } {
	const masks = new Map<string, Mask>();
	const itemMasks: (Mask | undefined)[] = items.map((item) => {
		const { functionId, masking, globals } = subject(item);
		if (!masking) return undefined;
		const hash = maskHash(masking, globals);
		if (hash === null) return undefined;
		const key = `${functionId}:${hash}`;
		let mask = masks.get(key);
		if (!mask) {
			mask = {
				functionId,
				hash,
				ttl: maskTtl(masking),
				threshold: masking.threshold,
				increment: 0,
				allowed: 0,
			};
			masks.set(key, mask);
		}
		mask.increment++;
		return mask;
	});

	const incremented: Mask[] = [];
	if (store) {
		for (const mask of masks.values()) {
			try {
				const count = store.increment(
					mask.functionId,
					mask.hash,
					mask.increment,
					now + mask.ttl * 1000,
					now,
				);
				incremented.push(mask);
				mask.allowed = allowedExecutions(count, mask.increment, mask.threshold);
			} catch {
				// Failing closed: none of this hash runs.
			}
		}
	}

	const masked: T[] = [];
	const notMasked: T[] = [];
	items.forEach((item, index) => {
		const mask = itemMasks[index];
		if (!mask) {
			notMasked.push(item);
		} else if (mask.allowed > 0) {
			mask.allowed--;
			notMasked.push(item);
		} else {
			masked.push(item);
		}
	});
	const release = () => {
		for (const mask of incremented)
			store?.release(mask.functionId, mask.hash, mask.increment, Date.now());
	};
	return { masked, notMasked, release };
}

/** A map-backed store, for tests. */
export class MemoryMaskStore implements MaskStore {
	readonly counters = new Map<string, { count: number; expiresAt: number }>();

	increment(functionId: string, hash: string, by: number, expiresAt: number, now: number): number {
		const key = `${functionId}/${hash}`;
		const counter = this.counters.get(key);
		const live = counter && now < counter.expiresAt ? counter : { count: 0, expiresAt };
		live.count += by;
		this.counters.set(key, live);
		return live.count;
	}

	release(functionId: string, hash: string, by: number, now: number): void {
		const counter = this.counters.get(`${functionId}/${hash}`);
		if (counter && now < counter.expiresAt) counter.count -= by;
	}
}
