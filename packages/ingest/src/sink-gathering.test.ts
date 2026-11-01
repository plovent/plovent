import { describe, expect, it } from "vitest";
import type { Event } from "@plovent/schema";
import type { EventSink } from "./ports.ts";
import { SinkGathering } from "./sink-gathering.ts";

const event = (id: string) => ({ event_id: id }) as Event;

/** A sink that records each send's ids, and lands the first `delivered` of each where set. */
function counted(fail?: { delivered: number; tooBig?: string[] }) {
	const sends: string[][] = [];
	const sink: EventSink = {
		emit: async (events) => {
			sends.push(events.map((one) => one.event_id));
			if (fail) {
				throw Object.assign(new Error("10037"), {
					delivered: fail.delivered,
					too_big: new Set(fail.tooBig ?? []),
				});
			}
			return { too_big: new Set(["b"]) };
		},
	};
	return { sink, sends };
}

describe("a batch's sends to the sink", () => {
	it("go as one, each caller told of its own events too big", async () => {
		const { sink, sends } = counted();
		const gathering = new SinkGathering(sink, 5);
		const [first, second] = await Promise.all([
			gathering.emit([event("a"), event("b")]),
			gathering.emit([event("c")]),
		]);
		expect(sends).toEqual([["a", "b", "c"]]);
		expect([...(first?.too_big ?? [])]).toEqual(["b"]);
		expect(second).toBeUndefined();
	});

	it("go at once when a send is full, the rest in the next", async () => {
		const { sink, sends } = counted();
		const gathering = new SinkGathering(sink, 5, 3);
		await Promise.all([
			gathering.emit([event("a"), event("b")]),
			gathering.emit([event("c"), event("d")]),
			gathering.emit([event("e")]),
		]);
		expect(sends).toEqual([["a", "b", "c", "d"], ["e"]]);
	});

	it("tell each caller how many of its own landed where a send failed part way", async () => {
		const { sink } = counted({ delivered: 3, tooBig: ["a"] });
		const gathering = new SinkGathering(sink, 5);
		const results = await Promise.allSettled([
			gathering.emit([event("a"), event("b")]),
			gathering.emit([event("c"), event("d")]),
			gathering.emit([event("e")]),
		]);
		expect(results[0]).toMatchObject({ status: "fulfilled" });
		expect([
			...((results[0] as PromiseFulfilledResult<{ too_big: Set<string> }>).value.too_big ?? []),
		]).toEqual(["a"]);
		expect(results[1]).toMatchObject({ status: "rejected", reason: { delivered: 1 } });
		expect(results[2]).toMatchObject({ status: "rejected", reason: { delivered: 0 } });
		expect((results[2] as PromiseRejectedResult).reason.cause.message).toBe("10037");
	});
});
