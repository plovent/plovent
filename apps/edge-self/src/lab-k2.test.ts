import type { CapturedBatch, EdgeOptions } from "@plovent/edge";
import type { IngestDeps, PersonOutcome, PersonRef } from "@plovent/ingest";
import { describe, expect, it } from "vitest";
import {
	handleLabK2,
	ingestRecords,
	K2_RECORD_BYTES,
	K2_SEND_BYTES,
	k2Arm,
	type K2Record,
	type K2SendResult,
	type K2Subscription,
	LabK2Consumer,
	recordsOf,
	sendsOf,
} from "./lab-k2.ts";

const TOKEN = "phc_lab";

const batchOf = (events: number, size = 10, distinct = "visitor"): CapturedBatch => ({
	payload: {
		token: TOKEN,
		events: Array.from({ length: events }, (_, i) => ({
			event: "$pageview",
			uuid: `0199a1b2-0000-7000-8000-${String(i).padStart(12, "0")}`,
			distinct_id: distinct,
			properties: { filler: "x".repeat(size) },
		})),
		sent_at: null,
		bytes: 0,
	},
	origin: "https://site.test",
	client: { ip: "192.0.2.1", userAgent: "test" },
	geo: null,
	received: 0,
});

const encode = (batch: CapturedBatch) => new TextEncoder().encode(JSON.stringify(batch));

/** Ingest's options over in-memory parts; `delivered` makes the sink take only that many events. */
function options(emitted: string[], delivered?: number): EdgeOptions {
	const deps: IngestDeps = {
		tenants: {
			byToken: async (token) =>
				token === TOKEN ? { project_id: "p", enabled: true, quota: null } : null,
		},
		people: {
			touches: 0,
			process: async (_project, distinctId, steps): Promise<PersonOutcome> => ({
				results: steps.map(() => ({
					person_id: `person_${distinctId}`,
					properties: {},
					created_at: 0,
				})),
				cached: false,
			}),
			lookup: async (): Promise<PersonRef | null> => null,
		},
		sink: {
			emit: async (events) => {
				const taken = delivered === undefined ? events : events.slice(0, delivered);
				emitted.push(...taken.map((event) => event.event_id));
				if (delivered !== undefined && delivered < events.length) {
					throw Object.assign(new Error("stream down"), { delivered });
				}
				return { too_big: new Set<string>() };
			},
		},
		meter: { record: () => {} },
		clock: { now: () => Date.now() },
	};
	return { deps };
}

describe("arm e's records", () => {
	it("keeps a batch that fits one record whole", () => {
		const records = recordsOf(batchOf(5));
		expect(records).toHaveLength(1);
		expect(JSON.parse(new TextDecoder().decode(records[0]?.content)).payload.events).toHaveLength(
			5,
		);
	});

	it("splits a batch too big for a record into halves until each fits, losing no event", () => {
		const records = recordsOf(batchOf(40, 60_000));
		expect(records.length).toBeGreaterThan(1);
		for (const record of records)
			expect(record.content.byteLength).toBeLessThanOrEqual(K2_RECORD_BYTES);
		const events = records.flatMap(
			(record) => JSON.parse(new TextDecoder().decode(record.content)).payload.events,
		);
		expect(events).toHaveLength(40);
	});

	it("refuses an event too big for a record alone", () => {
		expect(() => recordsOf(batchOf(1, K2_RECORD_BYTES + 10))).toThrow("more than K2 holds");
	});

	it("sends records in groups within K2's request size", () => {
		const record = (bytes: number): K2Record => ({ content: new Uint8Array(bytes) });
		const sends = sendsOf([record(2_000_000), record(2_000_000), record(2_000_000), record(10)]);
		expect(sends.map((send) => send.length)).toEqual([2, 2]);
		for (const send of sends) {
			expect(send.reduce((n, one) => n + one.content.byteLength, 0)).toBeLessThanOrEqual(
				K2_SEND_BYTES,
			);
		}
	});
});

describe("arm e's handoff", () => {
	const producing = (answer: K2SendResult) => {
		const sent: K2Record[][] = [];
		return { sent, arm: k2Arm({ send: async (records) => (sent.push(records), answer) }) };
	};
	const handoff = (arm: ReturnType<typeof k2Arm>) => {
		if (!("handoff" in arm)) throw new Error("not a handoff arm");
		return arm.handoff(batchOf(3));
	};

	it("answers once K2 has the batch", async () => {
		const { sent, arm } = producing({ success: true });
		await handoff(arm);
		expect(sent).toHaveLength(1);
	});

	it("throws a refusal K2 calls retryable, which the edge answers 503", async () => {
		const { arm } = producing({
			success: false,
			error: { code: 10500, message: "busy", retryable: true },
		});
		await expect(handoff(arm)).rejects.toThrow("K2 refused, for now (10500)");
	});

	it("throws any other refusal as a 500", async () => {
		const { arm } = producing({
			success: false,
			error: { code: 10207, message: "too big", retryable: false },
		});
		await expect(handoff(arm)).rejects.toMatchObject({ status: 500 });
	});
});

describe("arm e's consumer", () => {
	it("ingests a lease's records, a visitor's in order", async () => {
		const emitted: string[] = [];
		const landed = await ingestRecords(
			[encode(batchOf(2, 10, "a")), encode(batchOf(1, 10, "b"))],
			options(emitted),
		);
		expect(landed).toBe(true);
		expect(emitted).toHaveLength(3);
	});

	it("says a lease did not land where the sink took only part of it", async () => {
		expect(await ingestRecords([encode(batchOf(3))], options([], 1))).toBe(false);
	});

	it("lets go of a record ingest refuses for good, rather than sending it back forever", async () => {
		const unknown = batchOf(1);
		unknown.payload.token = "phc_unknown";
		expect(await ingestRecords([encode(unknown)], options([]))).toBe(true);
	});

	/** A consumer over a fake subscription and in-memory storage. */
	function consumer(
		subscription: K2Subscription,
		ingest: EdgeOptions,
	): { object: LabK2Consumer; alarms: number[]; stored: Map<string, unknown> } {
		const stored = new Map<string, unknown>();
		const alarms: number[] = [];
		const ctx = {
			id: { toString: () => "worker-1" },
			storage: {
				get: async (key: string) => stored.get(key),
				put: async (key: string, value: unknown) => void stored.set(key, value),
				setAlarm: async (at: number) => void alarms.push(at),
				deleteAlarm: async () => void alarms.push(-1),
			},
		};
		class Testing extends LabK2Consumer {
			protected override ingestOptions() {
				return ingest;
			}
			protected override subscription() {
				return subscription;
			}
		}
		const object = new Testing(ctx as never, {} as never);
		return { object, alarms, stored };
	}

	function fakeSubscription(batches: { batchId: string | null; records: Uint8Array[] }[]) {
		const calls: string[] = [];
		const subscription: K2Subscription = {
			consume: async () => batches.shift() ?? { batchId: null, records: [] },
			ack: async (id) => void calls.push(`ack ${id}`),
			nack: async (id) => void calls.push(`nack ${id}`),
		};
		return { subscription, calls };
	}

	it("acks a lease that landed, and asks again at once", async () => {
		const { subscription, calls } = fakeSubscription([
			{ batchId: "b1", records: [encode(batchOf(2))] },
		]);
		const { object, alarms } = consumer(subscription, options([]));
		await object.start();
		const before = Date.now();
		await object.alarm();
		expect(calls).toEqual(["ack b1"]);
		expect((alarms.at(-1) ?? 0) - before).toBeLessThan(50);
	});

	it("nacks a lease that did not land, so K2 delivers it again", async () => {
		const { subscription, calls } = fakeSubscription([
			{ batchId: "b1", records: [encode(batchOf(3))] },
		]);
		const { object } = consumer(subscription, options([], 1));
		await object.start();
		await object.alarm();
		expect(calls).toEqual(["nack b1"]);
	});

	it("backs off, doubling, while there is nothing, and stops when stopped", async () => {
		const { subscription } = fakeSubscription([]);
		const { object, stored, alarms } = consumer(subscription, options([]));
		await object.start();
		await object.alarm();
		const first = stored.get("idle");
		await object.alarm();
		expect(stored.get("idle")).toBe((first as number) * 2);
		await object.stop();
		const count = alarms.length;
		await object.alarm();
		expect(alarms.length).toBe(count);
	});
});

describe("the K2 consumers' routes", () => {
	const env = { LAB_ARMS: "1", ADMIN_TOKEN: "admin" };
	const stubs = () => {
		const calls: string[] = [];
		return {
			calls,
			consumers: (name: string) => ({
				start: async () => void calls.push(`start ${name}`),
				stop: async () => void calls.push(`stop ${name}`),
			}),
		};
	};
	const post = (path: string, token = "admin") =>
		new Request(`https://lab.test${path}`, {
			method: "POST",
			headers: { authorization: `Bearer ${token}` },
		});

	it("starts as many consumers as asked, under the admin token", async () => {
		const { calls, consumers } = stubs();
		const response = await handleLabK2(post("/lab/k2/start?consumers=3"), env, consumers);
		expect(response?.status).toBe(200);
		expect(calls).toEqual(["start k2-consumer-0", "start k2-consumer-1", "start k2-consumer-2"]);
	});

	it("refuses without the admin token, and leaves other paths and deployments alone", async () => {
		const { consumers } = stubs();
		expect((await handleLabK2(post("/lab/k2/start", "nope"), env, consumers))?.status).toBe(401);
		expect(await handleLabK2(post("/batch"), env, consumers)).toBeNull();
		expect(
			await handleLabK2(post("/lab/k2/start"), { ADMIN_TOKEN: "admin" }, consumers),
		).toBeNull();
	});
});
