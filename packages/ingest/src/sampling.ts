/**
 * Per-visitor sampling past a project's budget (API.md §3.10): one visitor
 * in `n` kept whole, each of their events weighted `n` (`sample_interval`),
 * the rest dropped before anything is made of them.
 *
 * A visitor is their distinct id, decided by a hash of it and the project,
 * so the same visitor is decided alike in every isolate, by every request,
 * events and recordings both, with nothing kept. `n` is a power of two and
 * a visitor is kept where the hash is a multiple of it: those kept at one
 * in 4 were kept at one in 2, so as `n` rises through a day no one kept
 * later was left out before. A visitor who identifies is decided again by
 * their new id; their events before and after can fall either side.
 *
 * An exception is never sampled: error tracking sees each as it happened,
 * weighted 1, whoever sent it.
 *
 * Capture decides first, so a visitor left out costs no queue (`keepsEvent`),
 * and ingest again, for a batch queued before the rate rose.
 */

import { extractDistinctId, type WireEvent } from "@plovent/wire-posthog";

/** The most visitors one stands for: one in 64 kept. */
export const MAX_SAMPLE = 64;

/** The rates a project steps through: 1, 2, 4 … `MAX_SAMPLE`. */
export function sampleOf(n: number | undefined): number {
	if (n === undefined || !Number.isFinite(n) || n <= 1) return 1;
	return Math.min(MAX_SAMPLE, 2 ** Math.ceil(Math.log2(n)));
}

/** FNV-1a's 32 bits: quick, synchronous, and the same in every isolate. */
function fnv1a(text: string): number {
	let hash = 0x811c9dc5;
	for (let i = 0; i < text.length; i++) {
		hash ^= text.charCodeAt(i);
		hash = Math.imul(hash, 0x01000193);
	}
	return hash >>> 0;
}

/** Whether a project keeping one visitor in `n` keeps this distinct id's. */
export function keepsVisitor(project: string, distinctId: string, n: number | undefined): boolean {
	const rate = sampleOf(n);
	return rate === 1 || fnv1a(`${project}\u0000${distinctId}`) % rate === 0;
}

/** Events no budget samples: an exception, which error tracking reads one by one. */
export const UNSAMPLED_EVENTS: ReadonlySet<string> = new Set(["$exception"]);

/**
 * Whether a project keeping one visitor in `n` keeps this event: an exception
 * always, else as its visitor is, by the distinct id ingest stores it under
 * (`extractDistinctId`) — an `$identify` by the id it identifies as, never
 * the anonymous one it names. Capture and ingest both ask it.
 */
export function keepsEvent(project: string, wire: WireEvent, n: number | undefined): boolean {
	return (
		sampleOf(n) === 1 ||
		(typeof wire.event === "string" && UNSAMPLED_EVENTS.has(wire.event)) ||
		keepsVisitor(project, extractDistinctId(wire), n)
	);
}
