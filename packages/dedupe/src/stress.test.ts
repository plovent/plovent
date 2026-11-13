/**
 * The deduplicator under load, against real objects in workerd: many
 * visitors' batches, each sent again while in flight, after it is stored and
 * after its sink failed, all at once. Whatever the interleaving, every event
 * is stored once: never twice, never lost. Speed here says nothing of
 * Cloudflare's (objects are local and answer at once); scripts/stress-dedupe.ts
 * measures that against a deployment.
 */

import { env } from "cloudflare:workers";
import type { Tenant } from "@plovent/ingest";
import type { WireEvent } from "@plovent/wire-posthog";
import { describe, expect, it } from "vitest";
import { objectDeduplicator } from "./index.ts";

/** A deterministic random: the same run every time. */
function random(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state * 1_664_525 + 1_013_904_223) >>> 0;
		return state / 2 ** 32;
	};
}

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

describe("the deduplicator under load", () => {
	it("stores every event exactly once through copies, retries and failures", async () => {
		const dedupe = objectDeduplicator(env.DEDUPE);
		const tenant = { project_id: "stress" } as Tenant;
		const next = random(2026_10_29);
		const stored = new Map<string, number>();
		const sent = new Set<string>();
		const VISITORS = 40;
		const BATCHES = 6;
		const lib = (v: number) =>
			v % 10 === 0 ? "posthog-node" : v % 7 === 0 ? "posthog-ios" : "web";

		/** One send of a batch: claimed, stored after a while, or partly not, then settled. */
		const send = async (events: WireEvent[]): Promise<Set<number>> => {
			const claim = await dedupe.claim(tenant, events);
			await sleep(Math.floor(next() * 15));
			const failed = new Set<number>();
			for (const [index, wire] of events.entries()) {
				if (claim.copies.has(index)) continue;
				// One in ten not taken by the sink: let go, to be sent again.
				if (next() < 0.1) failed.add(index);
				else stored.set(wire.uuid as string, (stored.get(wire.uuid as string) ?? 0) + 1);
			}
			await claim.settle(failed);
			return failed;
		};

		/** A client: sends its batch, sending it again while in flight, after, and until all of it is taken. */
		const client = async (v: number, b: number): Promise<void> => {
			const events: WireEvent[] = Array.from({ length: 1 + Math.floor(next() * 12) }, (_, i) => ({
				event: "$pageview",
				uuid: `0193a1b2-c3d4-7e5f-${String(v).padStart(4, "0")}-${String(b * 100 + i).padStart(12, "0")}`,
				// A server SDK's events, every visitor's under one distinct id.
				distinct_id: lib(v) === "posthog-node" ? "backend" : `visitor-${v}`,
				timestamp: "2026-10-29T10:00:00.000Z",
				properties: { $lib: lib(v) },
			}));
			for (const one of events) sent.add(one.uuid as string);
			const sends: Promise<Set<number>>[] = [send(events)];
			// A page closing: the same batch again while the first is in flight.
			if (next() < 0.4) sends.push(sleep(Math.floor(next() * 10)).then(() => send(events)));
			// A retry after an answer that came too late.
			if (next() < 0.3) sends.push(sleep(20 + Math.floor(next() * 20)).then(() => send(events)));
			const failed = await Promise.all(sends);
			// What no send got stored is sent again until it is: the SDK's own retry.
			let left = events.filter((_, index) => failed.every((one) => one.has(index)));
			while (left.length > 0) {
				const again = await send(left);
				left = left.filter((_, index) => again.has(index));
			}
		};

		const all: Promise<void>[] = [];
		for (let v = 0; v < VISITORS; v++) {
			for (let b = 0; b < BATCHES; b++) all.push(client(v, b));
		}
		await Promise.all(all);

		const twice = [...stored].filter(([, count]) => count > 1);
		expect(twice).toEqual([]);
		// And none lost: every event sent was stored.
		expect([...sent].filter((uuid) => !stored.has(uuid))).toEqual([]);
		expect(sent.size).toBeGreaterThan(VISITORS * BATCHES);
	}, 60_000);
});
