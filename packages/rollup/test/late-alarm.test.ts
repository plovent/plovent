/**
 * The late index walking itself: the rollup object's alarm, set to the next
 * five-minute mark, walking the index when it rings and set again; and not
 * set at all where there is no R2 SQL to read.
 */

import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { nextLateWalk } from "../src/do.ts";
import { LATE_EVERY_MS } from "../src/late.ts";
import { WALK_START } from "./worker.ts";

const HOUR = 3_600_000;

describe("the late index's alarm", () => {
	it("is set to the next five-minute mark, once, and walks the index when it rings, then is set again", async () => {
		const stub = env.WALKING_ROLLUP.get(env.WALKING_ROLLUP.idFromName("walk"));
		const before = Date.now();
		await stub.armLate();
		const alarm = await runInDurableObject(stub, (_, state) => state.storage.getAlarm());
		expect(alarm).not.toBeNull();
		expect((alarm as number) % LATE_EVERY_MS).toBe(0);
		expect(alarm as number).toBeGreaterThan(before);
		expect(alarm as number).toBeLessThanOrEqual(before + LATE_EVERY_MS);
		// Set already: left as it is.
		await stub.armLate();
		expect(await runInDurableObject(stub, (_, state) => state.storage.getAlarm())).toBe(alarm);

		expect(await runDurableObjectAlarm(stub)).toBe(true);
		const walked = await stub.lateState();
		expect(walked?.since).toBe(WALK_START);
		// Settled to the hour before last, and read on to now.
		expect(walked?.indexed_to).toBeGreaterThanOrEqual(
			Math.floor((before - 15 * 60_000) / HOUR) * HOUR,
		);
		expect(walked?.read_to).toBeGreaterThanOrEqual(before);
		const next = await runInDurableObject(stub, (_, state) => state.storage.getAlarm());
		expect(next).toBe(nextLateWalk(walked?.checked_at as number));
	});

	it("is not set without R2 SQL to read, whoever asks", async () => {
		const stub = env.ROLLUP_CURSOR.get(env.ROLLUP_CURSOR.idFromName("not-walking"));
		await stub.armLate();
		await stub.lateRanges([
			{ from: WALK_START, to: WALK_START + HOUR, after: WALK_START + 2 * HOUR },
		]);
		expect(await runInDurableObject(stub, (_, state) => state.storage.getAlarm())).toBeNull();
	});

	it("is set again by a question asking the index, should it have stopped", async () => {
		const stub = env.WALKING_ROLLUP.get(env.WALKING_ROLLUP.idFromName("asked"));
		expect(await runInDurableObject(stub, (_, state) => state.storage.getAlarm())).toBeNull();
		await stub.lateRanges([
			{ from: WALK_START, to: WALK_START + HOUR, after: WALK_START + 2 * HOUR },
		]);
		expect(await runInDurableObject(stub, (_, state) => state.storage.getAlarm())).not.toBeNull();
	});
});
