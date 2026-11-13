import type { Event, PersonStep } from "@plovent/schema";
import type { WirePayload } from "@plovent/wire-posthog";
import { describe, expect, it } from "vitest";
import { PersonGathering, piecesOf } from "./person-gathering.ts";
import { applyPersonSteps } from "./person-ops.ts";
import { ingest } from "./pipeline.ts";
import type { IngestDeps, PersonOutcome, PersonRef, PersonResolver } from "./ports.ts";

const NOW = Date.parse("2026-11-01T12:00:00.000Z");
const TOKEN = "phc_test";

/** A person layer that keeps each id's properties, and records each call. */
class Layer implements PersonResolver {
	readonly calls: { distinctId: string; steps: PersonStep[] }[] = [];
	readonly lookups: string[] = [];
	touches = 0;
	failing = new Set<string>();
	private readonly kept = new Map<string, Record<string, unknown>>();

	async process(_project: string, distinctId: string, steps: PersonStep[]): Promise<PersonOutcome> {
		this.calls.push({ distinctId, steps });
		this.touches++;
		await new Promise((done) => setTimeout(done, 1));
		if (this.failing.has(distinctId)) throw new Error(`${distinctId}'s cell is down`);
		const applied = applyPersonSteps(
			steps.map((step) => step.ops),
			this.kept.get(distinctId) ?? {},
		);
		this.kept.set(distinctId, applied.properties);
		const person = { person_id: `person_${distinctId}`, created_at: NOW };
		return {
			results: applied.snapshots.map((properties) => ({ ...person, properties })),
			cached: false,
		};
	}

	async lookup(_project: string, distinctId: string): Promise<PersonRef | null> {
		this.lookups.push(distinctId);
		this.touches++;
		await new Promise((done) => setTimeout(done, 1));
		return null;
	}
}

const step = (set: Record<string, unknown>): PersonStep => ({
	timestamp: NOW,
	ops: { set, set_once: {}, unset: [], denied: false, force: true },
	merge: null,
});

/** A personful event setting `set` on `distinctId`'s person. */
const setting = (distinctId: string, set: Record<string, unknown>, uuid: string) => ({
	event: "signed_up",
	uuid,
	properties: { distinct_id: distinctId, $set: set },
});

function depsOf(people: PersonResolver, emitted: Event[]): IngestDeps {
	return {
		tenants: {
			byToken: async (token) =>
				token === TOKEN ? { project_id: "p", enabled: true, quota: null } : null,
		},
		people,
		sink: { emit: async (events) => void emitted.push(...events) },
		meter: { record: () => undefined },
		clock: { now: () => NOW },
	};
}

const payloadOf = (events: WirePayload["events"]): WirePayload => ({
	token: TOKEN,
	events,
	sent_at: null,
	bytes: 256,
});

describe("a consumer batch's persons", () => {
	it("are written once a distinct id across its messages, its steps in the messages' order", async () => {
		const layer = new Layer();
		const messages = [
			payloadOf([setting("hot", { plan: "free" }, "00000000-0000-4000-8000-000000000001")]),
			payloadOf([
				setting("hot", { plan: "pro" }, "00000000-0000-4000-8000-000000000002"),
				setting("other", { seen: true }, "00000000-0000-4000-8000-000000000003"),
			]),
			payloadOf([setting("hot", { seats: 3 }, "00000000-0000-4000-8000-000000000004")]),
		];
		const gathering = new PersonGathering(layer, messages.length, 1_000);
		const emitted: Event[][] = messages.map(() => []);
		await Promise.all(
			messages.map(async (payload, index) => {
				try {
					await ingest(payload, depsOf(gathering.of(index), emitted[index] as Event[]));
				} finally {
					gathering.done(index);
				}
			}),
		);
		expect(layer.calls.map((call) => call.distinctId).sort()).toEqual(["hot", "other"]);
		expect(gathering.calls).toBe(2);
		const hot = layer.calls.find((call) => call.distinctId === "hot");
		expect(hot?.steps.map((one) => one.ops.set)).toEqual([
			{ plan: "free" },
			{ plan: "pro" },
			{ seats: 3 },
		]);
		// Each message's events stamped with their own steps' snapshots.
		const props = (event: Event | undefined) => JSON.parse(event?.person_properties ?? "{}");
		expect(props(emitted[0]?.[0])).toEqual({ plan: "free" });
		expect(props(emitted[1]?.find((event) => event.distinct_id === "hot"))).toEqual({
			plan: "pro",
		});
		expect(props(emitted[2]?.[0])).toEqual({ plan: "pro", seats: 3 });
	});

	it("keep the messages' order whatever order they ask in", async () => {
		const layer = new Layer();
		const gathering = new PersonGathering(layer, 3, 1_000);
		const asked = [2, 0, 1].map((message) =>
			Promise.resolve(
				gathering
					.of(message)
					.processAll?.("p", [{ distinctId: "hot", steps: [step({ n: message })] }]),
			),
		);
		const outcomes = await Promise.all(asked);
		expect(layer.calls).toHaveLength(1);
		expect(layer.calls[0]?.steps.map((one) => one.ops.set)).toEqual([{ n: 0 }, { n: 1 }, { n: 2 }]);
		// The message asked first is message 2: its snapshot has all three.
		expect(outcomes[0]?.[0]?.results[0]?.properties).toEqual({ n: 2 });
		expect(outcomes[1]?.[0]?.results[0]?.properties).toEqual({ n: 0 });
	});

	it("go without waiting for a message that finished without asking", async () => {
		const layer = new Layer();
		const gathering = new PersonGathering(layer, 2, 60_000);
		const asking = gathering
			.of(0)
			.processAll?.("p", [{ distinctId: "a", steps: [step({ x: 1 })] }]);
		gathering.done(1);
		await expect(asking).resolves.toHaveLength(1);
	});

	it("go after the wait where a message is slow to ask, the slow one in a round of its own", async () => {
		const layer = new Layer();
		const gathering = new PersonGathering(layer, 2, 5);
		const first = await gathering
			.of(0)
			.processAll?.("p", [{ distinctId: "hot", steps: [step({ x: 1 })] }]);
		expect(first?.[0]?.results).toHaveLength(1);
		const second = await gathering
			.of(1)
			.processAll?.("p", [{ distinctId: "hot", steps: [step({ y: 2 })] }]);
		expect(second?.[0]?.results[0]?.properties).toEqual({ x: 1, y: 2 });
		expect(layer.calls).toHaveLength(2);
	});

	it("fail only the messages whose distinct id's write failed", async () => {
		const layer = new Layer();
		layer.failing.add("down");
		const gathering = new PersonGathering(layer, 2, 1_000);
		const results = await Promise.allSettled([
			gathering.of(0).processAll?.("p", [
				{ distinctId: "up", steps: [step({ a: 1 })] },
				{ distinctId: "down", steps: [step({ b: 1 })] },
			]),
			gathering.of(1).processAll?.("p", [{ distinctId: "up", steps: [step({ c: 1 })] }]),
		]);
		expect(results[0]).toMatchObject({
			status: "rejected",
			reason: { message: "down's cell is down" },
		});
		expect(results[1]).toMatchObject({ status: "fulfilled" });
	});

	it("read a distinct id once while its lookup is in flight", async () => {
		const layer = new Layer();
		const gathering = new PersonGathering(layer, 3, 1_000);
		await Promise.all([0, 1, 2].map((message) => gathering.of(message).lookup("p", "anon")));
		expect(layer.lookups).toEqual(["anon"]);
	});

	it("keep apart one distinct id in two projects", async () => {
		const layer = new Layer();
		const gathering = new PersonGathering(layer, 2, 1_000);
		await Promise.all([
			gathering.of(0).processAll?.("p1", [{ distinctId: "same", steps: [step({ a: 1 })] }]),
			gathering.of(1).processAll?.("p2", [{ distinctId: "same", steps: [step({ a: 2 })] }]),
		]);
		expect(layer.calls).toHaveLength(2);
	});
});

const merging = (other: string): PersonStep => ({
	timestamp: NOW,
	ops: { set: {}, set_once: {}, unset: [], denied: false, force: false },
	merge: { kind: "identify", other_distinct_id: other },
});

describe("one distinct id's many merges", () => {
	it("are cut at its messages' bounds, a message never split", () => {
		const asked = {} as never;
		const steps = [
			...Array.from({ length: 3 }, (_, i) => merging(`a${i}`)),
			step({ plan: "x" }),
			...Array.from({ length: 3 }, (_, i) => merging(`b${i}`)),
			...Array.from({ length: 5 }, (_, i) => merging(`c${i}`)),
		];
		const write = {
			projectId: "p",
			distinctId: "main",
			steps,
			parts: [
				{ asked, slot: 0, from: 0, to: 4 },
				{ asked, slot: 0, from: 4, to: 7 },
				{ asked, slot: 0, from: 7, to: 12 },
			],
		};
		const pieces = piecesOf(write, 4);
		// 3 then 3 would be 6: past 4, so cut; the third's 5 is a piece of its own.
		expect(pieces.map((piece) => piece.parts.map((part) => [part.from, part.to]))).toEqual([
			[[0, 4]],
			[[0, 3]],
			[[0, 5]],
		]);
		expect(pieces.flatMap((piece) => piece.steps)).toEqual(steps);
		expect(piecesOf(write, 100)).toHaveLength(1);
	});

	it("answer each message as its piece lands, and fail only the ones after a piece that fails", async () => {
		const layer = new Layer();
		let calls = 0;
		const process = layer.process.bind(layer);
		layer.process = async (project, distinctId, steps) => {
			if (++calls === 3) throw new Error("subrequests ran out");
			return process(project, distinctId, steps);
		};
		const gathering = new PersonGathering(layer, 4, 50, 100, 2);
		const told = await Promise.allSettled(
			[0, 1, 2, 3].map((message) =>
				gathering
					.of(message)
					.process("p", "main", [merging(`m${message}a`), merging(`m${message}b`)]),
			),
		);
		expect(told.map((one) => one.status)).toEqual([
			"fulfilled",
			"fulfilled",
			"rejected",
			"rejected",
		]);
		expect(layer.calls.map((call) => call.steps.length)).toEqual([2, 2]);
	});

	it("leave the pieces past their time to a later batch", async () => {
		const layer = new Layer();
		const gathering = new PersonGathering(layer, 2, 50, 100, 2, 0);
		const told = await Promise.allSettled(
			[0, 1].map((message) =>
				gathering
					.of(message)
					.process("p", "main", [merging(`m${message}a`), merging(`m${message}b`)]),
			),
		);
		// The first piece always starts: a batch makes progress however late.
		expect(told.map((one) => one.status)).toEqual(["fulfilled", "rejected"]);
		expect(layer.calls).toHaveLength(1);
	});
});
