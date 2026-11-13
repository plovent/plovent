import type { Event, PersonStep } from "@plovent/schema";
import type { WirePayload } from "@plovent/wire-posthog";
import { describe, expect, it } from "vitest";
import {
	PERSON_ALLOW_CHARS,
	PERSON_CONCURRENCY,
	PersonGathering,
	PERSONS_MAX_CHARS,
	piecesOf,
} from "./person-gathering.ts";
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

/**
 * A person layer whose persons each hold what `sizes` says, answering as the
 * real one does a caller with room for only so much: `over`, and nothing
 * written, past it. It keeps what its answers hold between them, and the
 * most that ever was with every call in flight answering all it may.
 */
class Sized implements PersonResolver {
	readonly asked: { distinctId: string; allow: number | undefined }[] = [];
	touches = 0;
	held = 0;
	inFlight = 0;
	most = { held: 0, inFlight: 0 };
	private reserved = 0;
	private readonly sizes: (distinctId: string) => number;

	constructor(sizes: (distinctId: string) => number) {
		this.sizes = sizes;
	}

	private async answer<T>(distinctId: string, allow: number | undefined, whole: () => T, over: T) {
		this.asked.push({ distinctId, allow });
		const size = this.sizes(distinctId);
		this.reserved += allow ?? size;
		this.inFlight++;
		this.most.inFlight = Math.max(this.most.inFlight, this.inFlight);
		this.most.held = Math.max(this.most.held, this.held + this.reserved);
		await new Promise((done) => setTimeout(done, 1));
		this.inFlight--;
		this.reserved -= allow ?? size;
		if (allow !== undefined && size > allow) return over;
		this.held += size;
		return whole();
	}

	process(_project: string, distinctId: string, steps: PersonStep[], allow?: number) {
		const size = this.sizes(distinctId);
		const person = { person_id: `person_${distinctId}`, created_at: NOW, properties: { size } };
		return this.answer<PersonOutcome>(
			distinctId,
			allow,
			() => ({ results: steps.map(() => person), cached: false, bytes: size }),
			{ results: [], cached: false, over: size },
		);
	}

	lookup(_project: string, distinctId: string, allow?: number) {
		const size = this.sizes(distinctId);
		const person = { person_id: `person_${distinctId}`, created_at: NOW };
		return this.answer<PersonRef | null>(
			distinctId,
			allow,
			() => ({ ...person, properties: { size }, bytes: size }),
			{ ...person, properties: {}, over: size },
		);
	}
}

describe("what a consumer batch holds of its persons", () => {
	const one = (distinctId: string) => [{ distinctId, steps: [step({ seen: true })] }];

	it("asks each with room for a small person, and one past that again with what it says it needs", async () => {
		expect([PERSONS_MAX_CHARS, PERSON_ALLOW_CHARS]).toEqual([8_000_000, 64_000]);
		const layer = new Sized((id) => (id === "big" ? 500_000 : 2_000));
		const gathering = new PersonGathering(layer, 1, 1_000);
		const outcomes = await gathering.of(0).processAll?.("p", [...one("small"), ...one("big")]);
		expect(outcomes?.map((outcome) => outcome.results[0]?.properties)).toEqual([
			{ size: 2_000 },
			{ size: 500_000 },
		]);
		expect(layer.asked).toEqual([
			{ distinctId: "small", allow: 64_000 },
			{ distinctId: "big", allow: 64_000 },
			{ distinctId: "big", allow: 500_000 },
		]);
		expect(gathering.calls).toBe(3);
	});

	it("holds 8 MB of them at most, an eighth kept for the small: fourteen persons of half a megabyte are stored, and the rest handed back to come again", async () => {
		// Forty visitors, an event each, each a person holding all they may: 20 MB between them.
		const layer = new Sized((id) => (id.startsWith("v") ? 500_000 : 2_000));
		const uuid = (n: number) => `0199a1b2-0000-7000-8000-${String(n).padStart(12, "0")}`;
		const events = Array.from({ length: 40 }, (_, n) => setting(`v${n}`, { n }, uuid(n)));
		const gathering = new PersonGathering(layer, 1, 1_000);
		const emitted: Event[] = [];
		const result = await ingest(payloadOf(events), depsOf(gathering.of(0), emitted));
		// At the boundary: fourteen are the 7 MB the big ones may have, the fifteenth is past it.
		expect(result).toMatchObject({ accepted: 14, too_many: 26, unsent: 0 });
		expect(emitted).toHaveLength(14);
		expect(result.again).toHaveLength(26);
		expect(new Set(result.again.map((event) => result.outcomes.get(event.uuid as string)))).toEqual(
			new Set(["too_many"]),
		);
		expect(layer.held).toBe(7_000_000);
		// The batch's other visitors, of a few kilobytes, have room still: all ten are stored.
		const small = Array.from({ length: 10 }, (_, n) => setting(`s${n}`, { n }, uuid(100 + n)));
		expect(await ingest(payloadOf(small), depsOf(gathering.of(0), emitted))).toMatchObject({
			accepted: 10,
			too_many: 0,
		});
		gathering.done(0);
		// Never more held than the budget, counting every call in flight as answering all it may.
		expect(layer.most.held).toBeLessThanOrEqual(PERSONS_MAX_CHARS);

		// What was handed back, in a batch of its own with room: fourteen more, and so on to the end.
		const next = new PersonGathering(layer, 1, 1_000);
		const again = await ingest(payloadOf(result.again), depsOf(next.of(0), emitted));
		expect(again).toMatchObject({ accepted: 14, too_many: 12 });
		const last = new PersonGathering(layer, 1, 1_000);
		expect(await ingest(payloadOf(again.again), depsOf(last.of(0), emitted))).toMatchObject({
			accepted: 12,
			too_many: 0,
		});
		expect(new Set(emitted.map((event) => event.distinct_id)).size).toBe(50);
	});

	it("leaves a site's batch as it was: a hundred visitors of 3 KB, all at once, in one call each", async () => {
		const layer = new Sized(() => 3_000);
		const gathering = new PersonGathering(layer, 1, 1_000);
		const work = Array.from({ length: 100 }, (_, n) => ({
			distinctId: `v${n}`,
			steps: [step({ seen: true })],
		}));
		const outcomes = await gathering.of(0).processAll?.("p", work);
		expect(outcomes?.every((outcome) => outcome.results.length === 1)).toBe(true);
		expect(gathering.calls).toBe(100);
		expect(layer.most.inFlight).toBe(PERSON_CONCURRENCY);
		expect(layer.held).toBe(300_000);
	});

	it("asks a person the batch has no room for no more than three times, and those after it wait their turn", async () => {
		// One that needs more each time it is asked: over, and nothing more asked of it.
		let size = 100_000;
		const growing = new Sized(() => (size *= 3));
		const gathering = new PersonGathering(growing, 1, 1_000);
		const outcomes = await gathering.of(0).processAll?.("p", one("grows"));
		expect(outcomes?.[0]).toMatchObject({ results: [], over: expect.any(Number) });
		expect(growing.asked).toHaveLength(3);
	});

	it("looks a person up within its room: whole where there is room for them, and without their properties where there is not", async () => {
		const layer = new Sized((id) => (id.startsWith("big") ? 500_000 : 2_000));
		const gathering = new PersonGathering(layer, 1, 1_000, 100, 100, 60_000, 600_000);
		const people = gathering.of(0);
		expect(await people.lookup("p", "small")).toMatchObject({ properties: { size: 2_000 } });
		// The first big one is asked again with room for them; the second has none left.
		expect(await people.lookup("p", "big-1")).toMatchObject({ properties: { size: 500_000 } });
		expect(await people.lookup("p", "big-2")).toMatchObject({ properties: {}, over: 500_000 });
		expect(layer.asked.map((ask) => ask.allow)).toEqual([64_000, 64_000, 500_000, 64_000]);
		// With nothing left for even a small one, each is asked with room for none of them.
		const full = new PersonGathering(layer, 1, 1_000, 100, 100, 60_000, 1_000);
		expect(await full.of(0).lookup("p", "small")).toMatchObject({ properties: {}, over: 2_000 });
		expect(layer.asked.at(-1)).toEqual({ distinctId: "small", allow: 0 });
		expect(layer.most.held).toBeLessThanOrEqual(600_000);
	});

	it("stores a person's events that only belong to them, and hands back the one stamped with them, where there is no room", async () => {
		const layer = new Sized(() => 500_000);
		const gathering = new PersonGathering(layer, 1, 1_000, 100, 100, 60_000, 100_000);
		const emitted: Event[] = [];
		const personless = {
			event: "viewed",
			uuid: "0199a1b2-0000-7000-8000-000000000001",
			properties: { distinct_id: "big", $process_person_profile: false },
		};
		const reader = {
			event: "$ai_generation",
			uuid: "0199a1b2-0000-7000-8000-000000000002",
			properties: { distinct_id: "big", $ai_model: "m" },
		};
		const result = await ingest(payloadOf([personless, reader]), depsOf(gathering.of(0), emitted));
		expect(result).toMatchObject({ accepted: 1, too_many: 1 });
		expect(result.again).toEqual([reader]);
		expect(emitted.map((event) => [event.event, event.person_id])).toEqual([
			["viewed", "person_big"],
		]);
	});
});
