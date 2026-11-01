import type { CapturedBatch, EdgeOptions } from "@plovent/edge";
import { type Stored, stored } from "./lab-buffer.ts";
import type { IngestDeps } from "@plovent/ingest";
import { describe, expect, it, vi } from "vitest";
import {
	backgroundArm,
	type LabQueueEnv,
	backoffOf,
	consumeLabQueue,
	isLabQueue,
	labQueuesOf,
	messagesOf,
	queueArm,
} from "./lab-queue.ts";

const TOKEN = "phc_lab";

/** Deps whose sink stores the first `delivered` events of each send, or all, and records them. */
function options(sink: { delivered?: number; throws?: boolean } = {}): {
	options: EdgeOptions;
	stored: string[];
} {
	const stored: string[] = [];
	const deps: IngestDeps = {
		tenants: {
			byToken: async (token) => {
				if (sink.throws) throw new Error("tenants down");
				return token === TOKEN ? { project_id: "p", enabled: true, quota: null } : null;
			},
		},
		people: {
			touches: 0,
			process: async (_project, distinctId, steps) => ({
				results: steps.map(() => ({ person_id: `p_${distinctId}`, properties: {}, created_at: 0 })),
				cached: false,
			}),
			lookup: async () => null,
		},
		sink: {
			emit: async (events) => {
				const delivered = sink.delivered ?? events.length;
				stored.push(...events.slice(0, delivered).map((event) => event.event_id));
				if (delivered < events.length) {
					throw Object.assign(new Error("stream down"), { delivered });
				}
				return { too_big: new Set<string>() };
			},
		},
		meter: { record: () => {} },
		clock: { now: () => Date.now() },
	};
	return { options: { deps }, stored };
}

const uuid = (i: number) => `0199a1b2-0000-7000-8000-${String(i).padStart(12, "0")}`;

function captured(events: number, extra = 0): CapturedBatch {
	return {
		payload: {
			token: TOKEN,
			sent_at: null,
			bytes: 0,
			events: Array.from({ length: events }, (_, i) => ({
				event: "$pageview",
				uuid: uuid(i),
				distinct_id: "visitor",
				properties: { pad: "x".repeat(extra) },
			})),
		},
		origin: "https://site.test",
		client: { ip: "192.0.2.1", userAgent: "test" },
		geo: null,
		received: Date.now(),
	};
}

/** A queue that records what it is sent. */
function fakeQueue() {
	const sent: CapturedBatch[] = [];
	const queue = {
		send: async (body: CapturedBatch) => void sent.push(body),
		sendBatch: async () => {},
	} as unknown as Queue<Stored>;
	return { queue, sent };
}

/** A consumer batch of `bodies`, recording each message's fate. */
function fakeBatch(bodies: CapturedBatch[], queue = "plovent-lab-ingest") {
	const fates: string[] = [];
	const messages = bodies.map((body, i) => ({
		id: String(i),
		timestamp: new Date(),
		// As Queues deliver it: JSON, which drops a Set unless the batch is stored first.
		body: JSON.parse(JSON.stringify(stored(body))) as Stored,
		attempts: 1,
		ack: () => void fates.push("ack"),
		retry: (options?: { delaySeconds?: number }) =>
			void fates.push(`retry ${options?.delaySeconds ?? 0}`),
	}));
	const batch = {
		queue,
		messages,
		ackAll: () => {},
		retryAll: () => {},
	} as unknown as MessageBatch<Stored>;
	return { batch, fates };
}

describe("arm d: Queues in front", () => {
	it("sends a batch over a message's limit as several, by its events, each keeping the rest", async () => {
		const batch = captured(40, 5_000);
		const parts = messagesOf(batch, 60_000);
		expect(parts.length).toBeGreaterThan(1);
		for (const part of parts) {
			expect(JSON.stringify(part).length).toBeLessThanOrEqual(60_000);
			expect(part.origin).toBe(batch.origin);
			expect(part.payload.token).toBe(TOKEN);
		}
		expect(parts.flatMap((part) => part.payload.events.map((event) => event.uuid))).toEqual(
			batch.payload.events.map((event) => event.uuid),
		);
		const { queue, sent } = fakeQueue();
		const arm = queueArm([queue]);
		if (!("handoff" in arm)) throw new Error("not a handoff arm");
		await arm.handoff(captured(200, 1_000));
		expect(sent.length).toBeGreaterThan(1);
	});

	it("spreads batches over the queue's shards, a batch's messages all in one", async () => {
		const shards = [fakeQueue(), fakeQueue(), fakeQueue()];
		let roll = 0;
		const arm = queueArm(
			shards.map((shard) => shard.queue),
			() => [0.1, 0.5, 0.9, 0.5][roll++ % 4] as number,
		);
		if (!("handoff" in arm)) throw new Error("not a handoff arm");
		for (let i = 0; i < 4; i++) await arm.handoff(captured(3));
		await arm.handoff(captured(200, 1_000));
		expect(shards.map((shard) => shard.sent.length)).toEqual([
			1 + messagesOf(captured(200, 1_000)).length,
			2,
			1,
		]);
		expect(
			labQueuesOf({
				LAB_QUEUE: shards[0]?.queue,
				LAB_QUEUE_1: shards[1]?.queue,
				LAB_QUEUE_3: shards[2]?.queue,
			} as LabQueueEnv),
		).toEqual([shards[0]?.queue, shards[1]?.queue]);
	});

	it("sends a batch within the limit as one message", () => {
		expect(messagesOf(captured(3))).toHaveLength(1);
	});

	it("acknowledges what ingest took whole, retries, backing off, what the sink left unsent", async () => {
		const whole = options();
		const taken = fakeBatch([captured(3)]);
		await consumeLabQueue(taken.batch, whole.options);
		expect(taken.fates).toEqual(["ack"]);
		expect(whole.stored).toHaveLength(3);

		const partial = options({ delivered: 1 });
		const unsent = fakeBatch([captured(3)]);
		await consumeLabQueue(unsent.batch, partial.options);
		expect(unsent.fates).toEqual([`retry ${backoffOf(1)}`]);
	});

	it("keeps a batch's personless distinct ids through Queues' JSON", async () => {
		const whole = options();
		const batch = captured(2);
		const personless = {
			...batch,
			payload: { ...batch.payload, force_personless: new Set(["visitor-0"]) },
		};
		const { batch: delivered, fates } = fakeBatch([personless]);
		await consumeLabQueue(delivered, whole.options);
		expect(fates).toEqual(["ack"]);
		expect(whole.stored).toHaveLength(2);
	});

	it("retries a message whose ingest threw", async () => {
		const { batch, fates } = fakeBatch([captured(2)]);
		await consumeLabQueue(batch, options({ throws: true }).options);
		expect(fates).toEqual([`retry ${backoffOf(1)}`]);
	});

	it("knows its batches by the queue's name where set, else by their shape", () => {
		const { batch } = fakeBatch([captured(1)], "plovent-lab-ingest");
		expect(isLabQueue(batch, { LAB_QUEUE_NAME: "plovent-lab-ingest" })).toBe(true);
		expect(isLabQueue(batch, { LAB_QUEUE_NAME: "other" })).toBe(false);
		const shard = fakeBatch([captured(1)], "plovent-lab-ingest-12").batch;
		expect(isLabQueue(shard, { LAB_QUEUE_NAME: "plovent-lab-ingest" })).toBe(true);
		const dlq = fakeBatch([captured(1)], "plovent-lab-ingest-dlq").batch;
		expect(isLabQueue(dlq, { LAB_QUEUE_NAME: "plovent-lab-ingest" })).toBe(false);
		expect(isLabQueue(batch, {})).toBe(true);
		const destinations = {
			queue: "destinations",
			messages: [{ body: { kind: "invocation" } }],
		} as unknown as MessageBatch;
		expect(isLabQueue(destinations, {})).toBe(false);
	});

	it("backs off doubling, to a minute at most", () => {
		expect([1, 2, 3, 10].map(backoffOf)).toEqual([2, 4, 8, 60]);
	});
});

describe("arm h: answered at once, ingested after", () => {
	async function run(sink: { delivered?: number; throws?: boolean }) {
		const { queue, sent } = fakeQueue();
		const pending: Promise<unknown>[] = [];
		const ingest = options(sink);
		const arm = backgroundArm(
			queue,
			(promise) => void pending.push(promise),
			() => ingest.options,
		);
		if (!("handoff" in arm)) throw new Error("not a handoff arm");
		const log = vi.spyOn(console, "log").mockImplementation(() => {});
		const error = vi.spyOn(console, "error").mockImplementation(() => {});
		await arm.handoff(captured(3));
		// Answered before anything was stored.
		const storedAtAnswer = ingest.stored.length;
		await Promise.all(pending);
		const spills = log.mock.calls.map((call) => String(call[0]));
		log.mockRestore();
		error.mockRestore();
		return { sent, stored: ingest.stored, storedAtAnswer, spills };
	}

	it("answers before the sink, then stores the batch", async () => {
		const { sent, stored, storedAtAnswer, spills } = await run({});
		expect(storedAtAnswer).toBe(0);
		expect(stored).toHaveLength(3);
		expect(sent).toEqual([]);
		expect(spills).toEqual([]);
	});

	it("spills what the sink left unsent to the queue, and only that", async () => {
		const { sent, spills } = await run({ delivered: 1 });
		expect(sent).toHaveLength(1);
		expect(sent[0]?.payload.events.map((event) => event.uuid)).toEqual([uuid(1), uuid(2)]);
		expect(spills).toEqual(["lab-spill arm=h reason=unsent events=2"]);
	});

	it("spills the whole batch where ingest threw", async () => {
		const { sent, spills } = await run({ throws: true });
		expect(sent[0]?.payload.events).toHaveLength(3);
		expect(spills).toEqual(["lab-spill arm=h reason=threw events=3"]);
	});
});
