import { type CapturedBatch, type EdgeOptions, handleRequest } from "@plovent/edge";
import {
	Allowance,
	CACHE_CALLS,
	CALLS_KEPT,
	MemoryPersonObjects,
	PERSON_CACHE_CALLS,
	PersonLayer,
	SUBREQUESTS,
} from "@plovent/person";
import type { Event, PersonOverride, PersonStep } from "@plovent/schema";
import {
	HEATMAP_ROW_FIXED_BYTES,
	HEATMAP_ROWS_MAX_BYTES,
	type IngestDeps,
	keepsVisitor,
	PERSON_CONCURRENCY,
	type PersonResolver,
	STAMPED_MAX_BYTES,
	type UsageRecord,
} from "@plovent/ingest";
import { HEATMAP_SEND_BYTES, HEATMAP_SEND_ROWS } from "@plovent/adapters";
import { objectDeduplicator } from "@plovent/dedupe";
import { describe, expect, it, vi } from "vitest";
import {
	backoffOf,
	type CaptureMessage,
	consumeIngest,
	enqueue,
	handoffOf,
	ingestQueuesOf,
	isCaptureBatch,
	type IngestQueueEnv,
	likelyCalls,
	MERGING_CALLS,
	MESSAGE_BYTES,
	PERSON_CALLS,
	messagesOf,
	SLICE_BYTES,
	SPILL_BYTES,
	SPILL_PREFIX,
	type Spills,
	type DeadKeeper,
	type Replayed,
	type Stored,
	slicesOf,
	stored,
	FAST_LANE_NAMES,
	NEVER_AHEAD,
	URGENT_EVENTS,
	urgentEventsOf,
	urgentOf,
} from "./ingest-queue.ts";

const TOKEN = "phc_ingest";
const RECEIVED = Date.parse("2026-11-01T10:00:00.000Z");

/** A person layer recording each call, every person new. */
function layer(): PersonResolver & { calls: { distinctId: string; steps: PersonStep[] }[] } {
	const calls: { distinctId: string; steps: PersonStep[] }[] = [];
	return {
		calls,
		touches: 0,
		process: async (_project, distinctId, steps) => {
			calls.push({ distinctId, steps });
			return {
				results: steps.map(() => ({ person_id: `p_${distinctId}`, properties: {}, created_at: 0 })),
				cached: false,
			};
		},
		lookup: async () => null,
	};
}

/** Deps whose sink stores the first `delivered` events of each send, or all, and records them. */
function options(
	sink: { delivered?: number; throws?: boolean; tenant?: "gone" } = {},
	people = layer(),
): { options: EdgeOptions; stored: Event[]; sends: number; people: typeof people } {
	const kept: Event[] = [];
	const counted = { sends: 0 };
	const deps: IngestDeps = {
		tenants: {
			byToken: async (token) => {
				if (sink.throws) throw new Error("tenants down");
				if (sink.tenant === "gone") return null;
				return token === TOKEN ? { project_id: "p", enabled: true, quota: null } : null;
			},
		},
		people,
		sink: {
			emit: async (events) => {
				counted.sends++;
				const delivered = sink.delivered ?? events.length;
				kept.push(...events.slice(0, delivered));
				if (delivered < events.length) {
					throw Object.assign(new Error("stream down"), { delivered });
				}
				return { too_big: new Set<string>() };
			},
		},
		meter: { record: () => {} },
		// The consumer's own clock, an hour on: what ingest must not use.
		clock: { now: () => RECEIVED + 3_600_000 },
	};
	return {
		options: { deps },
		stored: kept,
		get sends() {
			return counted.sends;
		},
		people,
	};
}

const uuid = (i: number) => `0199a1b2-0000-7000-8000-${String(i).padStart(12, "0")}`;

function captured(events: number, extra = 0, distinctId = "visitor", from = 0): CapturedBatch {
	return {
		payload: {
			token: TOKEN,
			sent_at: null,
			bytes: 0,
			events: Array.from({ length: events }, (_, i) => ({
				event: "$pageview",
				uuid: uuid(from + i),
				distinct_id: distinctId,
				properties: { pad: "x".repeat(extra) },
			})),
		},
		origin: "https://site.test",
		client: { ip: "192.0.2.1", userAgent: "test" },
		geo: null,
		received: RECEIVED,
	};
}

/** A queue that records what it is sent, as JSON, as Queues keep it. */
function fakeQueue() {
	const sent: CaptureMessage[] = [];
	const queue = {
		send: async (body: CaptureMessage) => {
			if (JSON.stringify(body).length > 128_000) throw new Error("message too large");
			sent.push(JSON.parse(JSON.stringify(body)) as CaptureMessage);
		},
		sendBatch: async () => {},
	} as unknown as Queue<CaptureMessage>;
	return { queue, sent };
}

function fakeSpills(): Spills & { kept: Map<string, string> } {
	const kept = new Map<string, string>();
	return {
		kept,
		put: async (key, body) => void kept.set(key, body),
		get: async (key) => kept.get(key) ?? null,
		delete: async (key) => void kept.delete(key),
	};
}

/** A consumer batch of `bodies`, recording each message's fate. */
function fakeBatch(bodies: (CapturedBatch | CaptureMessage)[], attempts = 1) {
	const fates: string[] = [];
	const messages = bodies.map((body, i) => ({
		id: String(i),
		timestamp: new Date(),
		// As Queues deliver it: JSON, which drops a Set unless the batch is stored first.
		body: JSON.parse(
			JSON.stringify("kind" in body ? body : { kind: "capture", ...stored(body) }),
		) as CaptureMessage,
		attempts,
		ack: () => void fates.push("ack"),
		retry: (options?: { delaySeconds?: number }) =>
			void fates.push(`retry ${options?.delaySeconds ?? 0}`),
	}));
	const batch = {
		queue: "plovent-test-ingest",
		messages,
		ackAll: () => {},
		retryAll: () => {},
	} as unknown as MessageBatch<CaptureMessage>;
	return { batch, fates };
}

describe("capture behind a queue: sending", () => {
	it("sends a batch over a message's limit as several, by its events, each keeping the rest", async () => {
		const batch = captured(40, 5_000);
		const parts = messagesOf(batch, 60_000);
		expect(parts.length).toBeGreaterThan(1);
		for (const part of parts) {
			expect(JSON.stringify(stored(part)).length).toBeLessThanOrEqual(60_000);
			expect(part.origin).toBe(batch.origin);
			expect(part.payload.token).toBe(TOKEN);
		}
		expect(parts.flatMap((part) => part.payload.events.map((event) => event.uuid))).toEqual(
			batch.payload.events.map((event) => event.uuid),
		);
		const { queue, sent } = fakeQueue();
		await enqueue([queue], captured(200, 1_000));
		expect(sent.length).toBeGreaterThan(1);
		expect(sent.every((message) => message.kind === "capture")).toBe(true);
	});

	it("sends a batch within the limit as one message", () => {
		expect(messagesOf(captured(3))).toHaveLength(1);
	});

	it("spreads batches over the queue's shards, a batch's messages all in one", async () => {
		const shards = [fakeQueue(), fakeQueue(), fakeQueue()];
		let roll = 0;
		const random = () => [0.1, 0.5, 0.9, 0.5][roll++ % 4] as number;
		const queues = shards.map((shard) => shard.queue);
		for (let i = 0; i < 4; i++) await enqueue(queues, captured(3), undefined, random);
		await enqueue(queues, captured(200, 1_000), undefined, random);
		expect(shards.map((shard) => shard.sent.length)).toEqual([
			1 + messagesOf(captured(200, 1_000)).length,
			2,
			1,
		]);
		expect(
			ingestQueuesOf({
				INGEST_QUEUE: shards[0]?.queue,
				INGEST_QUEUE_1: shards[1]?.queue,
				INGEST_QUEUE_3: shards[2]?.queue,
			} as IngestQueueEnv),
		).toEqual([shards[0]?.queue, shards[1]?.queue]);
	});

	it("keeps an event too big for a message in the bucket, its message naming it", async () => {
		const { queue, sent } = fakeQueue();
		const spills = fakeSpills();
		const big = captured(1, 200_000);
		const batch = {
			...big,
			payload: {
				...big.payload,
				events: [...captured(2, 0, "visitor", 1).payload.events, ...big.payload.events],
			},
		};
		await enqueue([queue], batch, spills);
		const spilled = sent.filter((message) => "spilled" in message);
		expect(spilled).toHaveLength(1);
		const key = (spilled[0] as { spilled: string }).spilled;
		expect(key.startsWith(SPILL_PREFIX)).toBe(true);
		expect(spills.kept.has(key)).toBe(true);
		// Its message says how much was put there, for the consumer to bound what it reads at once.
		const said = (spilled[0] as { bytes?: number }).bytes ?? 0;
		expect(said).toBeGreaterThan(200_000);
		expect(Math.abs(said - (spills.kept.get(key)?.length ?? 0))).toBeLessThan(100);

		// Consumed: read back, ingested whole, then deleted.
		const ingest = options();
		const { batch: delivered, fates } = fakeBatch(sent);
		await consumeIngest(delivered, ingest.options, spills);
		expect(fates).toEqual(["ack", "ack"]);
		expect(ingest.stored.map((event) => event.event_id).sort()).toEqual([
			uuid(0),
			uuid(1),
			uuid(2),
		]);
		expect(spills.kept.size).toBe(0);
	});

	it("is refused, for the SDK to send again, where the queue refuses a message", async () => {
		const queue = {
			send: async () => {
				throw new Error("Queue send failed: 503");
			},
		} as unknown as Queue<CaptureMessage>;
		await expect(enqueue([queue], captured(2))).rejects.toThrow("503");
	});

	it("leaves no spill behind where the queue refuses the message that names it", async () => {
		const queue = {
			send: async () => {
				throw new Error("Queue send failed: 503");
			},
		} as unknown as Queue<CaptureMessage>;
		const spills = fakeSpills();
		// Nothing names it, so nothing would read or delete it: an orphan holding a visitor's events.
		await expect(enqueue([queue], captured(1, 200_000), spills)).rejects.toThrow("503");
		expect(spills.kept.size).toBe(0);
	});
});

describe("capture behind a queue: exceptions ahead of the rest (the urgent errors path's G4)", () => {
	const mixed = (): CapturedBatch => {
		const batch = captured(3);
		const events = batch.payload.events.map((event, i) =>
			i === 1 ? { ...event, event: "$exception" } : event,
		);
		return { ...batch, payload: { ...batch.payload, events } };
	};
	const names = (message: CaptureMessage | undefined) =>
		(message as Stored).payload.events.map((event) => `${event.event} ${event.uuid}`);

	it("sends a batch's exceptions to the urgent queue, the rest to the ingest queue, each keeping the batch", async () => {
		const ingest = fakeQueue();
		const urgent = fakeQueue();
		await handoffOf({ INGEST_QUEUE: ingest.queue, INGEST_URGENT: urgent.queue })(mixed());
		expect(names(urgent.sent[0])).toEqual([`$exception ${uuid(1)}`]);
		expect(names(ingest.sent[0])).toEqual([`$pageview ${uuid(0)}`, `$pageview ${uuid(2)}`]);
		const { events: _u, ...urgentRest } = (urgent.sent[0] as Stored).payload;
		const { events: _i, ...ingestRest } = (ingest.sent[0] as Stored).payload;
		expect(urgentRest).toEqual(ingestRest);
		expect((urgent.sent[0] as Stored).received).toBe(RECEIVED);

		// A batch of exceptions alone, or of none, is one message on one queue.
		expect(urgentOf(captured(2))).toEqual({ urgent: null, rest: captured(2) });
		const only = urgentOf({
			...captured(1),
			payload: {
				...captured(1).payload,
				events: [{ ...captured(1).payload.events[0], event: "$exception" }],
			},
		} as CapturedBatch);
		expect(only.rest).toBeNull();
	});

	it("sends everything to the ingest queue without the urgent queue, or where it refuses", async () => {
		const unbound = fakeQueue();
		await handoffOf({ INGEST_QUEUE: unbound.queue })(mixed());
		expect(unbound.sent.map(names)).toEqual([
			[`$pageview ${uuid(0)}`, `$exception ${uuid(1)}`, `$pageview ${uuid(2)}`],
		]);

		const ingest = fakeQueue();
		const refusing = {
			send: async () => {
				throw new Error("Queue send failed: 503");
			},
		} as unknown as Queue<CaptureMessage>;
		await handoffOf({ INGEST_QUEUE: ingest.queue, INGEST_URGENT: refusing })(mixed());
		expect(ingest.sent.flatMap(names).sort()).toEqual([
			`$exception ${uuid(1)}`,
			`$pageview ${uuid(0)}`,
			`$pageview ${uuid(2)}`,
		]);
	});

	it("still sends the exceptions of a visitor its budget leaves out, and none of the rest", async () => {
		const ids = Array.from({ length: 64 }, (_, i) => `v${i}`);
		const out = ids.find((id) => !keepsVisitor("p", id, 4)) as string;
		const ingest = fakeQueue();
		const urgent = fakeQueue();
		const metered: UsageRecord[] = [];
		const { options: base } = options();
		const response = await handleRequest(
			new Request("https://edge.test/posthog/batch/", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					api_key: TOKEN,
					batch: [
						{ event: "$pageview", distinct_id: out, uuid: uuid(1), properties: {} },
						{ event: "$exception", distinct_id: out, uuid: uuid(2), properties: {} },
					],
				}),
			}),
			{
				...base,
				deps: {
					...base.deps,
					tenants: {
						byToken: async (token: string) =>
							token === TOKEN ? { project_id: "p", enabled: true, quota: null, sample: 4 } : null,
					},
					meter: { record: (_p, usage) => metered.push(usage) },
				},
				handoff: handoffOf({ INGEST_QUEUE: ingest.queue, INGEST_URGENT: urgent.queue }),
			},
		);
		expect(response.status).toBe(200);
		expect(ingest.sent).toEqual([]);
		expect(urgent.sent.map(names)).toEqual([[`$exception ${uuid(2)}`]]);
		expect(metered.reduce((n, usage) => n + (usage.sampled_out ?? 0), 0)).toBe(1);
	});

	it.each([
		["before", ["urgent", "ingest"], "anon", true],
		["after", ["ingest", "urgent"], "anon", true],
		// Sent just after the login, under the new id, which has no person yet.
		["before", ["urgent", "ingest"], "user", false],
		["after", ["ingest", "urgent"], "user", false],
		["before", ["urgent", "ingest"], "anon", false],
		["after", ["ingest", "urgent"], "anon", false],
	] as const)(
		"puts an exception ingested %s the $identify sent with it (queues %j) under %s on the identified person, the login known before: %s",
		async (_when, order, thrownBy, known) => {
			const overrides: PersonOverride[] = [];
			const people = new PersonLayer({
				objects: new MemoryPersonObjects({ overrides: (made) => overrides.push(...made) }).get,
			});
			const ingest = options({}, people as unknown as ReturnType<typeof layer>);
			const consume = async (events: CapturedBatch["payload"]["events"]) => {
				const base = captured(0);
				const { batch } = fakeBatch([{ ...base, payload: { ...base.payload, events } }]);
				await consumeIngest(batch, ingest.options);
			};
			// Where the login is known, both ids have a person already, so the $identify merges them;
			// where not, the $identify gives the anonymous person the login, unless the exception
			// made the login a person first.
			await consume([
				...(known
					? [{ event: "$pageview", uuid: uuid(1), distinct_id: "user", properties: {} }]
					: []),
				{ event: "$pageview", uuid: uuid(2), distinct_id: "anon", properties: {} },
			]);
			const parts = urgentOf({
				...captured(0),
				payload: {
					...captured(0).payload,
					events: [
						{
							event: "$identify",
							uuid: uuid(3),
							distinct_id: "user",
							properties: { $anon_distinct_id: "anon" },
						},
						{ event: "$exception", uuid: uuid(4), distinct_id: thrownBy, properties: {} },
					],
				},
			});
			for (const queue of order) {
				const part = queue === "urgent" ? parts.urgent : parts.rest;
				await consume((part as CapturedBatch).payload.events);
			}
			const personOf = (id: string) => {
				const event = ingest.stored.find((one) => one.event_id === id) as Event;
				return (
					overrides.find((one) => one.from_person_id === event.person_id)?.person_id ??
					event.person_id
				);
			};
			expect(personOf(uuid(4))).toBe(personOf(uuid(3)));
			expect(personOf(uuid(4))).toBe(personOf(uuid(2)));
			if (known) expect(personOf(uuid(4))).toBe(personOf(uuid(1)));
		},
	);
});

describe("capture behind a queue: what live alerts watch ahead of the rest (API.md §5.29)", () => {
	const batchOf = (...names: string[]): CapturedBatch => {
		const batch = captured(names.length);
		const events = batch.payload.events.map((event, i) => ({ ...event, event: names[i] }));
		return { ...batch, payload: { ...batch.payload, events } };
	};
	const names = (message: CaptureMessage | undefined) =>
		(message as Stored).payload.events.map((event) => event.event);
	const tenant = { project_id: "p", enabled: true, quota: null };

	it("sends a batch's exceptions and the events its project's live alerts watch to the urgent queue", async () => {
		const ingest = fakeQueue();
		const urgent = fakeQueue();
		const watched = urgentEventsOf([{ event: "signup" }, { event: "purchase" }]);
		await handoffOf({ INGEST_QUEUE: ingest.queue, INGEST_URGENT: urgent.queue }, () => watched)(
			batchOf("$pageview", "signup", "$exception", "purchase", "$identify"),
			tenant,
		);
		expect(urgent.sent.map(names)).toEqual([["signup", "$exception", "purchase"]]);
		expect(ingest.sent.map(names)).toEqual([["$pageview", "$identify"]]);
		// By name, whatever an alert's filters: its matching is ingest's, after the sink.
		expect([...watched]).toEqual(["$exception", "signup", "purchase"]);
	});

	it("sends only exceptions ahead for a project with no live alerts, or none it can say at once", async () => {
		expect(urgentEventsOf(undefined)).toBe(URGENT_EVENTS);
		expect(urgentEventsOf([])).toBe(URGENT_EVENTS);
		const ingest = fakeQueue();
		const urgent = fakeQueue();
		const asked: string[] = [];
		const handoff = handoffOf({ INGEST_QUEUE: ingest.queue, INGEST_URGENT: urgent.queue }, (t) => {
			asked.push(t.project_id);
			return urgentEventsOf(undefined);
		});
		await handoff(batchOf("signup", "$exception"), tenant);
		// Handed no project, as a lab arm's handoff is: exceptions alone, nothing asked.
		await handoff(batchOf("signup", "$exception"));
		expect(asked).toEqual(["p"]);
		expect(urgent.sent.map(names)).toEqual([["$exception"], ["$exception"]]);
		expect(ingest.sent.map(names)).toEqual([["signup"], ["signup"]]);
	});

	it("never puts page views, other per-page events or person operations ahead", async () => {
		const watched = urgentEventsOf([
			{ event: "$pageview" },
			{ event: "$autocapture" },
			{ event: "$identify" },
			{ event: "$rageclick" },
			{ event: "signup" },
		]);
		expect([...watched]).toEqual(["$exception", "$rageclick", "signup"]);
		for (const name of NEVER_AHEAD)
			expect(urgentEventsOf([{ event: name }])).toEqual(URGENT_EVENTS);
		// They leave the 20 names for the rest.
		const crowded = urgentEventsOf([
			...[...NEVER_AHEAD].map((event) => ({ event })),
			...Array.from({ length: 20 }, (_, i) => ({ event: `event_${i}` })),
		]);
		expect(crowded.size).toBe(1 + FAST_LANE_NAMES);
		expect(crowded.has("event_19")).toBe(true);
		const ingest = fakeQueue();
		const urgent = fakeQueue();
		await handoffOf({ INGEST_QUEUE: ingest.queue, INGEST_URGENT: urgent.queue }, () => watched)(
			batchOf("$pageview", "signup", "$pageview", "$exception"),
			tenant,
		);
		expect(urgent.sent.map(names)).toEqual([["signup", "$exception"]]);
		expect(ingest.sent.map(names)).toEqual([["$pageview", "$pageview"]]);
	});

	it("puts 20 names at most ahead, the oldest alerts' first, each name once", () => {
		const alerts = Array.from({ length: 25 }, (_, i) => ({ event: `event_${i % 23}` }));
		const urgent = urgentEventsOf(alerts);
		expect(urgent.size).toBe(1 + FAST_LANE_NAMES);
		expect(FAST_LANE_NAMES).toBe(20);
		expect(urgent.has("$exception")).toBe(true);
		expect(urgent.has("event_19")).toBe(true);
		expect(urgent.has("event_20")).toBe(false);
		// A name watched twice is one name: two alerts on `event_0` leave room for the rest.
		const twice = urgentEventsOf([{ event: "event_0" }, ...alerts]);
		expect(twice.has("event_19")).toBe(true);
		// The same copy's set is made once.
		expect(urgentEventsOf(alerts)).toBe(urgent);
	});

	it("is handed the project capture admitted the batch for", async () => {
		const ingest = fakeQueue();
		const urgent = fakeQueue();
		const { options: base } = options();
		const asked: string[] = [];
		const response = await handleRequest(
			new Request("https://edge.test/posthog/batch/", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					api_key: TOKEN,
					batch: [
						{ event: "$pageview", distinct_id: "v", uuid: uuid(1), properties: {} },
						{ event: "signup", distinct_id: "v", uuid: uuid(2), properties: {} },
					],
				}),
			}),
			{
				...base,
				handoff: handoffOf({ INGEST_QUEUE: ingest.queue, INGEST_URGENT: urgent.queue }, (t) => {
					asked.push(t.project_id);
					return urgentEventsOf([{ event: "signup" }]);
				}),
			},
		);
		expect(response.status).toBe(200);
		expect(asked).toEqual(["p"]);
		expect(urgent.sent.map(names)).toEqual([["signup"]]);
		expect(ingest.sent.map(names)).toEqual([["$pageview"]]);
	});
});

describe("capture behind a queue: the edge", () => {
	const tenants = {
		byToken: async (token: string) =>
			token === TOKEN ? { project_id: "p", enabled: true, quota: null } : null,
	};
	const capture = (body: unknown) =>
		new Request("https://edge.test/posthog/batch/", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(body),
		});
	const events = [{ event: "$pageview", distinct_id: "v", uuid: uuid(1), properties: {} }];

	it("answers once the queue has the batch, ingesting nothing itself", async () => {
		const { queue, sent } = fakeQueue();
		const { options: base, stored: kept } = options();
		const response = await handleRequest(capture({ api_key: TOKEN, batch: events }), {
			...base,
			deps: { ...base.deps, tenants },
			handoff: handoffOf({ INGEST_QUEUE: queue }),
		});
		expect(response.status).toBe(200);
		expect(sent).toHaveLength(1);
		expect(kept).toEqual([]);
	});

	it("answers 503 where the queue refuses it, and 401 for a project it does not know", async () => {
		const failing = {
			send: async () => {
				throw new Error("down");
			},
		} as unknown as Queue<CaptureMessage>;
		const { options: base } = options();
		const refused = await handleRequest(capture({ api_key: TOKEN, batch: events }), {
			...base,
			deps: { ...base.deps, tenants },
			handoff: handoffOf({ INGEST_QUEUE: failing }),
		});
		expect(refused.status).toBe(503);
		const { queue, sent } = fakeQueue();
		const unknown = await handleRequest(capture({ api_key: "phc_nobody", batch: events }), {
			...base,
			deps: { ...base.deps, tenants },
			handoff: handoffOf({ INGEST_QUEUE: queue }),
		});
		expect(unknown.status).toBe(401);
		expect(sent).toEqual([]);
	});

	it("queues none of a visitor its project leaves out past its budget, counting them taken", async () => {
		const ids = Array.from({ length: 64 }, (_, i) => `v${i}`);
		const kept = ids.find((id) => keepsVisitor("p", id, 4)) as string;
		const out = ids.find((id) => !keepsVisitor("p", id, 4)) as string;
		const sampling = {
			byToken: async (token: string) =>
				token === TOKEN ? { project_id: "p", enabled: true, quota: null, sample: 4 } : null,
		};
		const metered: UsageRecord[] = [];
		const { queue, sent } = fakeQueue();
		const { options: base } = options();
		const edge: EdgeOptions = {
			...base,
			deps: {
				...base.deps,
				tenants: sampling,
				meter: { record: (_p, usage) => metered.push(usage) },
			},
			handoff: handoffOf({ INGEST_QUEUE: queue }),
		};
		const left = await handleRequest(
			capture({ api_key: TOKEN, batch: [{ ...events[0], distinct_id: out }] }),
			edge,
		);
		expect(left.status).toBe(200);
		expect(sent).toEqual([]);
		const both = [
			{ event: "$pageview", distinct_id: kept, uuid: uuid(2), properties: {} },
			{ event: "$pageview", distinct_id: out, uuid: uuid(3), properties: {} },
		];
		expect((await handleRequest(capture({ api_key: TOKEN, batch: both }), edge)).status).toBe(200);
		expect(sent).toHaveLength(1);
		expect((sent[0] as Stored).payload.events.map((e) => e.uuid)).toEqual([uuid(2)]);
		expect(metered.reduce((n, usage) => n + (usage.sampled_out ?? 0), 0)).toBe(2);
	});
});

describe("capture behind a queue: consuming", () => {
	it("acknowledges what ingest took whole, retries, backing off, what the sink left unsent", async () => {
		const whole = options();
		const taken = fakeBatch([captured(3)]);
		await consumeIngest(taken.batch, whole.options);
		expect(taken.fates).toEqual(["ack"]);
		expect(whole.stored).toHaveLength(3);

		const partial = options({ delivered: 1 });
		const unsent = fakeBatch([captured(3)], 4);
		await consumeIngest(unsent.batch, partial.options);
		expect(unsent.fates).toEqual([`retry ${backoffOf(4)}`]);
	});

	it("ingests on the request's clock, not the consumer's", async () => {
		const ingest = options();
		const batch = captured(1);
		const sentAt = new Date(RECEIVED + 60_000).toISOString();
		const skewed = {
			...batch,
			payload: {
				...batch.payload,
				sent_at: sentAt,
				events: batch.payload.events.map((event) => ({ ...event, timestamp: sentAt })),
			},
		};
		await consumeIngest(fakeBatch([skewed]).batch, ingest.options);
		// The device's clock a minute fast against the edge's: corrected to when the edge took it.
		expect(ingest.stored[0]?.timestamp).toBe(RECEIVED);
		expect(ingest.stored[0]?.ingested_at).toBe(RECEIVED);
	});

	it("counts what the batch stored into the product metrics, one point a group, and none of a send that failed", async () => {
		const points: AnalyticsEngineDataPoint[] = [];
		const metrics = {
			writeDataPoint: (point: AnalyticsEngineDataPoint) => void points.push(point),
		};
		const mixed = captured(3);
		mixed.payload.events.push(
			{
				event: "$feature_flag_called",
				uuid: uuid(10),
				distinct_id: "visitor",
				properties: { $feature_flag: "new-checkout", $feature_flag_response: "test", $lib: "web" },
			},
			{
				event: "signed_up",
				uuid: uuid(11),
				distinct_id: "someone@example.com",
				properties: {
					$host: "shop.test",
					$current_url: "https://shop.test/welcome?email=someone@example.com",
				},
			},
		);
		await consumeIngest(fakeBatch([mixed]).batch, options().options, undefined, undefined, metrics);
		const written = points.map((point) => ({ blobs: point.blobs, doubles: point.doubles }));
		expect(written).toEqual([
			{ blobs: ["p", "$pageview", "", "", "", "", ""], doubles: [3] },
			{
				blobs: ["p", "$feature_flag_called", "", "web", "", "new-checkout", "test"],
				doubles: [1],
			},
			{ blobs: ["p", "signed_up", "shop.test", "", "", "", ""], doubles: [1] },
		]);
		expect(points.every((point) => point.indexes?.[0] === "p")).toBe(true);
		// Neither the visitor's id nor the page's query is anywhere in what was written.
		expect(JSON.stringify(points)).not.toMatch(/someone|welcome|visitor/);

		points.length = 0;
		await consumeIngest(
			fakeBatch([captured(3)], 2).batch,
			options({ delivered: 0 }).options,
			undefined,
			undefined,
			metrics,
		);
		expect(points).toEqual([]);
	});

	it("never fails a batch where the product metrics refuse a write", async () => {
		const refusing = {
			writeDataPoint: () => {
				throw new Error("too many data points");
			},
		};
		const ingest = options();
		const taken = fakeBatch([captured(2)]);
		await consumeIngest(taken.batch, ingest.options, undefined, undefined, refusing);
		expect(taken.fates).toEqual(["ack"]);
		expect(ingest.stored).toHaveLength(2);
	});

	it("sends a batch's messages to the stream together", async () => {
		const ingest = options();
		const { batch } = fakeBatch([
			captured(2, 0, "a", 0),
			captured(2, 0, "b", 2),
			captured(2, 0, "c", 4),
		]);
		await consumeIngest(batch, ingest.options);
		expect(ingest.sends).toBe(1);
		expect(ingest.stored).toHaveLength(6);
	});

	it("cuts a batch into slices by what its messages hold, in order, and never one with nothing spilled", () => {
		const inline = () => ({ body: { kind: "capture", ...stored(captured(1)) } as CaptureMessage });
		const spilled = (bytes?: number) => ({
			body: {
				kind: "capture",
				spilled: "k",
				...(bytes === undefined ? {} : { bytes }),
			} as CaptureMessage,
		});
		// A hundred messages of the most one takes are within it: one slice, as before.
		expect(100 * MESSAGE_BYTES).toBeLessThanOrEqual(SLICE_BYTES);
		expect(slicesOf(Array.from({ length: 100 }, inline))).toHaveLength(1);
		// Small spills ride with them; large ones fill a slice between a few.
		const MB = 1024 * 1024;
		const mixed = [
			inline(),
			spilled(1 * MB),
			spilled(6 * MB),
			spilled(6 * MB),
			spilled(6 * MB),
			inline(),
		];
		expect(slicesOf(mixed).map((slice) => slice.map((message) => mixed.indexOf(message)))).toEqual([
			[0, 1, 2, 3],
			[4, 5],
		]);
		// One past the bound is ingested alone; one sent before sizes were said, as the most a spill is.
		expect(SPILL_BYTES).toBeLessThanOrEqual(SLICE_BYTES);
		expect(
			slicesOf([inline(), spilled(40 * MB), inline(), spilled(), spilled(), inline()]).map(
				(slice) => slice.length,
			),
		).toEqual([1, 1, 2, 2]);
		expect(slicesOf([])).toEqual([]);
	});

	it("reads no more spilled batches at once than a slice holds, each slice sent and let go before the next", async () => {
		const ingest = options();
		const spills = fakeSpills();
		// Six spilled batches of 6 MiB each, as their messages say: two to a slice of 16.
		const bodies: CaptureMessage[] = [];
		for (let i = 0; i < 6; i++) {
			spills.kept.set(`k${i}`, JSON.stringify(stored(captured(1, 0, `v${i}`, i))));
			bodies.push({ kind: "capture", spilled: `k${i}`, bytes: 6 * 1024 * 1024 });
		}
		let reading = 0;
		let most = 0;
		const sendsAtRead: number[] = [];
		const counting: Spills = {
			...spills,
			get: async (key) => {
				most = Math.max(most, ++reading);
				sendsAtRead.push(ingest.sends);
				return spills.get(key);
			},
			delete: async (key) => {
				reading--;
				return spills.delete(key);
			},
		};
		const { batch, fates } = fakeBatch(bodies);
		await consumeIngest(batch, ingest.options, counting);
		expect(fates).toEqual(Array.from({ length: 6 }, () => "ack"));
		expect(most).toBe(2);
		// A send a slice, and each slice read only once the one before was sent.
		expect(ingest.sends).toBe(3);
		expect(sendsAtRead).toEqual([0, 0, 1, 1, 2, 2]);
		expect(ingest.stored).toHaveLength(6);
		expect(spills.kept.size).toBe(0);
	});

	it("writes one distinct id once for all its messages, its steps in their order", async () => {
		const ingest = options();
		const setting = (set: Record<string, unknown>, i: number, distinctId = "server") =>
			({
				...captured(1, 0, distinctId, i),
				payload: {
					token: TOKEN,
					sent_at: null,
					bytes: 0,
					events: [
						{ event: "job_ran", uuid: uuid(i), distinct_id: distinctId, properties: { $set: set } },
					],
				},
			}) satisfies CapturedBatch;
		const { batch, fates } = fakeBatch([
			setting({ run: 1 }, 1),
			setting({ run: 2 }, 2),
			setting({ seen: true }, 3, "visitor"),
			setting({ run: 3 }, 4),
		]);
		await consumeIngest(batch, ingest.options);
		expect(fates).toEqual(["ack", "ack", "ack", "ack"]);
		expect(ingest.people.calls.map((call) => call.distinctId).sort()).toEqual([
			"server",
			"visitor",
		]);
		const server = ingest.people.calls.find((call) => call.distinctId === "server");
		expect(server?.steps.map((step) => step.ops.set)).toEqual([{ run: 1 }, { run: 2 }, { run: 3 }]);
	});

	it("keeps a batch's personless distinct ids through Queues' JSON", async () => {
		const whole = options();
		const batch = captured(2);
		const personless = {
			...batch,
			payload: { ...batch.payload, force_personless: new Set(["visitor"]) },
		};
		const { batch: delivered, fates } = fakeBatch([personless]);
		await consumeIngest(delivered, whole.options);
		expect(fates).toEqual(["ack"]);
		expect(whole.stored).toHaveLength(2);
		expect(whole.people.calls).toEqual([]);
	});

	it("stores a queued event under its name with no NUL in it, a dead batch sent again as any", async () => {
		const ingest = options();
		const named = (name: string, from: number): CapturedBatch => {
			const batch = captured(1, 0, "visitor", from);
			return {
				...batch,
				payload: { ...batch.payload, events: [{ ...batch.payload.events[0], event: name }] },
			};
		};
		const taken = fakeBatch([
			named("visit\0ed", 0),
			{
				kind: "capture",
				...stored(named("\0visited", 1)),
				replayed: { count: 1, first_dead_at: RECEIVED },
			},
		]);
		await consumeIngest(taken.batch, ingest.options);
		expect(taken.fates).toEqual(["ack", "ack"]);
		expect(ingest.stored.map((event) => event.event).sort()).toEqual([
			"visit\uFFFDed",
			"\uFFFDvisited",
		]);
	});

	it("retries a message whose ingest threw, and drops one whose project is gone", async () => {
		const error = vi.spyOn(console, "error").mockImplementation(() => {});
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const threw = fakeBatch([captured(2)]);
		await consumeIngest(threw.batch, options({ throws: true }).options);
		expect(threw.fates).toEqual([`retry ${backoffOf(1)}`]);
		const gone = fakeBatch([captured(2)]);
		await consumeIngest(gone.batch, options({ tenant: "gone" }).options);
		expect(gone.fates).toEqual(["ack"]);
		// A spilled one's events go with it: acknowledged, nothing names them again.
		const spills = fakeSpills();
		const key = `${SPILL_PREFIX}gone.json`;
		await spills.put(key, JSON.stringify(stored(captured(1))));
		const spilled = fakeBatch([{ kind: "capture", spilled: key }]);
		await consumeIngest(spilled.batch, options({ tenant: "gone" }).options, spills);
		expect(spilled.fates).toEqual(["ack"]);
		expect(spills.kept.size).toBe(0);
		error.mockRestore();
		warn.mockRestore();
	});

	it("knows its batches by their messages' kind", () => {
		expect(isCaptureBatch(fakeBatch([captured(1)]).batch)).toBe(true);
		const destinations = {
			queue: "destinations",
			messages: [{ body: { kind: "invocation" } }],
		} as unknown as MessageBatch;
		expect(isCaptureBatch(destinations)).toBe(false);
	});

	it("backs off doubling, to five minutes at most, about 70 minutes over 20 retries", () => {
		expect([1, 2, 3, 8, 9, 20].map(backoffOf)).toEqual([2, 4, 8, 256, 300, 300]);
		const total = Array.from({ length: 20 }, (_, i) => backoffOf(i + 1)).reduce((a, b) => a + b);
		expect(Math.round(total / 60)).toBe(69);
	});
});

describe("capture behind a queue: what the limits leave for later", () => {
	/** A person layer whose every person holds `properties`, or is more than a caller with room says it has. */
	function holding(properties: Record<string, unknown>, over?: number): ReturnType<typeof layer> {
		const calls: { distinctId: string; steps: PersonStep[] }[] = [];
		return {
			calls,
			touches: 0,
			process: async (_project, distinctId, steps, allow) => {
				calls.push({ distinctId, steps });
				return over !== undefined && allow !== undefined
					? { results: [], cached: false, over }
					: {
							results: steps.map(() => ({
								person_id: `p_${distinctId}`,
								properties,
								created_at: 0,
							})),
							cached: false,
						};
			},
			lookup: async () => null,
		};
	}
	const from = (batch: CapturedBatch, ip: string, received = RECEIVED): CapturedBatch => ({
		...batch,
		client: { ...batch.client, ip },
		received,
	});
	// `{"blob":"…"}`, a megabyte as stamped: eight events of this person are the 8 MB a request may carry.
	const megabyte = { blob: "x".repeat(1_000_000 - 11) };

	it("queues again, as a batch of their own, the events a message's ingest handed back, and acknowledges it", async () => {
		const ingest = options({}, holding(megabyte));
		const again: { batch: CapturedBatch; replayed: Replayed | undefined }[] = [];
		const hooks = {
			again: async (batch: CapturedBatch, replayed?: Replayed) =>
				void again.push({ batch, replayed }),
		};
		const replayed: Replayed = { count: 2, first_dead_at: RECEIVED };
		const taken = fakeBatch([
			{ kind: "capture", ...stored(from(captured(10), "198.51.100.1")), replayed },
		]);
		await consumeIngest(taken.batch, ingest.options, undefined, undefined, undefined, hooks);
		// Eight stored, the 8 MB exactly; the ninth and tenth queued again, the message done.
		expect(ingest.stored.map((event) => event.event_id)).toEqual(
			[0, 1, 2, 3, 4, 5, 6, 7].map(uuid),
		);
		expect(taken.fates).toEqual(["ack"]);
		expect(again).toHaveLength(1);
		expect(again[0]?.batch.payload.events.map((event) => event.uuid)).toEqual([uuid(8), uuid(9)]);
		// As the request they came in: its address, its clock, its dead batch's count; its bytes counted once.
		expect(again[0]?.batch).toMatchObject({
			client: { ip: "198.51.100.1" },
			received: RECEIVED,
			payload: { token: TOKEN, bytes: 0 },
		});
		expect(again[0]?.replayed).toEqual(replayed);
		// Delivered again, they are stored: a request of their own.
		const next = fakeBatch([again[0]?.batch as CapturedBatch]);
		await consumeIngest(next.batch, ingest.options, undefined, undefined, undefined, hooks);
		expect(ingest.stored).toHaveLength(10);
		expect(next.fates).toEqual(["ack"]);
		expect(again).toHaveLength(1);
	});

	it("tries a message again whole where there is nowhere to queue what was handed back, or it stored nothing", async () => {
		// No hook: the message comes again, and what it stored is a copy then.
		const unhooked = options({}, holding(megabyte));
		const whole = fakeBatch([from(captured(10), "198.51.100.2")]);
		await consumeIngest(whole.batch, unhooked.options);
		expect(unhooked.stored).toHaveLength(8);
		expect(whole.fates).toEqual([`retry ${backoffOf(1)}`]);

		// No room for its person at all: nothing stored, so nothing queued again to go round.
		const none = options({}, holding({}, 9_000_000));
		const again = vi.fn(async () => {});
		const stuck = fakeBatch([from(captured(3), "198.51.100.3")], 2);
		await consumeIngest(stuck.batch, none.options, undefined, undefined, undefined, { again });
		expect(none.stored).toEqual([]);
		expect(stuck.fates).toEqual([`retry ${backoffOf(2)}`]);
		expect(again).not.toHaveBeenCalled();

		// On its last try it is kept dead, with why.
		const kept: { name: string; message: string }[] = [];
		const dead: DeadKeeper = {
			retries: 20,
			keep: async (_message, _batch, failure) => {
				const error = failure.error as Error;
				kept.push({ name: error.name, message: error.message });
			},
		};
		const last = fakeBatch([from(captured(3), "198.51.100.3")], 21);
		await consumeIngest(last.batch, none.options, undefined, dead, undefined, { again });
		expect(last.fates).toEqual(["ack"]);
		expect(kept).toEqual([
			{ name: "TooMany", message: "3 events carry more than there was room for" },
		]);
	});

	it("counts what a message's events carried of their persons against its address, and holds the address's messages back once it is past its limit", async () => {
		const charged: unknown[][] = [];
		let within = true;
		const limited = (people: ReturnType<typeof layer>) => {
			const ingest = options({}, people);
			ingest.options.limits = {
				admit: async () => null,
				charge: async (tenant, ...rest) => {
					charged.push([tenant.project_id, ...rest]);
					return within;
				},
			};
			return ingest;
		};
		let now = RECEIVED;
		const hooks = { now: () => now };
		const run = async (ingest: ReturnType<typeof options>, batch: CapturedBatch, attempts = 1) => {
			const taken = fakeBatch([batch], attempts);
			await consumeIngest(taken.batch, ingest.options, undefined, undefined, undefined, hooks);
			return taken.fates;
		};
		const big = limited(holding(megabyte));
		// Four events of a megabyte each: charged as stamped, with what the message was admitted for.
		expect(await run(big, from(captured(4), "198.51.100.10"))).toEqual(["ack"]);
		expect(charged).toEqual([["p", "198.51.100.10", 4_000_000, 4, 0]]);
		// A site's message, its events within what it was admitted for: the limit is not asked.
		const small = limited(holding({ plan: "pro", notes: "x".repeat(3_000) }));
		expect(await run(small, from(captured(30), "198.51.100.10"))).toEqual(["ack"]);
		expect(charged).toHaveLength(1);

		// Past its limit: this message is stored, and the address's next held back a minute, unread.
		within = false;
		expect(await run(big, from(captured(1, 0, "visitor", 10), "198.51.100.10"))).toEqual(["ack"]);
		const stored = big.stored.length;
		expect(await run(big, from(captured(1, 0, "visitor", 11), "198.51.100.10"))).toEqual([
			"retry 60",
		]);
		expect(big.stored).toHaveLength(stored);
		expect(charged).toHaveLength(2);
		// Another address is not held, nor this one a minute on.
		within = true;
		expect(await run(big, from(captured(1, 0, "visitor", 12), "198.51.100.11"))).toEqual(["ack"]);
		now += 60_000;
		expect(await run(big, from(captured(1, 0, "visitor", 13), "198.51.100.10"))).toEqual(["ack"]);
		expect(big.stored).toHaveLength(stored + 2);
	});

	it("counts the rows a message's heatmap points make against its address too", async () => {
		const charged: unknown[][] = [];
		const ingest = options();
		const rows: unknown[] = [];
		ingest.options.deps.tenants = {
			byToken: async () => ({ project_id: "p", enabled: true, quota: null, heatmaps_opt_in: true }),
		};
		ingest.options.deps.heatmaps = { emit: async (given) => void rows.push(...given) };
		ingest.options.limits = {
			admit: async () => null,
			charge: async (tenant, ...rest) => {
				charged.push([tenant.project_id, ...rest]);
				return true;
			},
		};
		// Five hundred points under a kilobyte of a URL: half a megabyte of rows from one small event.
		const url = `https://shop.example/${"p".repeat(1_000 - 21)}`;
		const points = Array.from({ length: 500 }, (_, i) => ({
			x: i,
			y: i,
			target_fixed: false,
			type: "click",
		}));
		const batch = from(captured(1), "198.51.100.30");
		const heat: CapturedBatch = {
			...batch,
			payload: {
				...batch.payload,
				events: [
					{
						event: "$$heatmap",
						uuid: uuid(0),
						distinct_id: "visitor",
						properties: {
							$viewport_width: 1280,
							$viewport_height: 720,
							$heatmap_data: { [url]: points },
						},
					},
				],
			},
		};
		const taken = fakeBatch([heat]);
		await consumeIngest(taken.batch, ingest.options);
		expect(taken.fates).toEqual(["ack"]);
		expect(rows).toHaveLength(500);
		// Each row its URL, its visitor's id, no session, its type and 250: charged as stamped persons are.
		expect(charged).toEqual([["p", "198.51.100.30", 500 * (1_000 + 7 + 0 + 5 + 250), 1, 0]]);
	});

	it("marks an hour of arrivals stored late, once, before its messages are acknowledged, and none stored in time", async () => {
		const HOUR = 3_600_000;
		const late = vi.fn(async (_hour: number) => {});
		const ingest = options();
		const at = (minutes: number) => ({ late, now: () => RECEIVED + minutes * 60_000 });
		// Within a quarter of an hour of arriving: its hour's first check counts it.
		const timely = fakeBatch([from(captured(1), "198.51.100.20")]);
		await consumeIngest(timely.batch, ingest.options, undefined, undefined, undefined, at(15));
		expect(late).not.toHaveBeenCalled();
		expect(timely.fates).toEqual(["ack"]);
		// A backlog two days on: two messages of one hour and one of the next, each hour once.
		const backlog = fakeBatch([
			from(captured(1, 0, "a", 1), "198.51.100.20"),
			from(captured(1, 0, "b", 2), "198.51.100.20", RECEIVED + 10 * 60_000),
			from(captured(1, 0, "c", 3), "198.51.100.20", RECEIVED + HOUR),
		]);
		await consumeIngest(
			backlog.batch,
			ingest.options,
			undefined,
			undefined,
			undefined,
			at(2 * 24 * 60),
		);
		expect(late.mock.calls.map(([hour]) => hour).sort((a, b) => a - b)).toEqual([
			RECEIVED,
			RECEIVED + HOUR,
		]);
		expect(backlog.fates).toEqual(["ack", "ack", "ack"]);
		// A minute past the quarter hour is late already; one stored again, a copy, is marked all the same.
		late.mockClear();
		const copy = fakeBatch([from(captured(1, 0, "a", 1), "198.51.100.20")]);
		await consumeIngest(copy.batch, ingest.options, undefined, undefined, undefined, at(16));
		expect(late).toHaveBeenCalledTimes(1);

		// Where the mark is not made, its messages come again rather than go uncounted.
		const error = vi.spyOn(console, "error").mockImplementation(() => {});
		const failing = { late: async () => Promise.reject(new Error("rollup down")), now: at(60).now };
		const unmarked = fakeBatch([from(captured(1, 0, "d", 4), "198.51.100.20")]);
		await consumeIngest(unmarked.batch, ingest.options, undefined, undefined, undefined, failing);
		expect(unmarked.fates).toEqual([`retry ${backoffOf(1)}`]);
		error.mockRestore();
	});
});

describe("capture behind a queue: an invocation's subrequests", () => {
	/** Real persons in memory, their layer spending from the invocation's calls; and every event stored, by id. */
	function world() {
		const objects = new MemoryPersonObjects({});
		const stored = new Map<string, number>();
		const invocation = (left = SUBREQUESTS, keep = CALLS_KEPT) => {
			const calls = { allowance: new Allowance(left), keep };
			const people = new PersonLayer({ objects: objects.get, calls });
			const ingest = options({}, people as unknown as ReturnType<typeof layer>);
			ingest.options.deps.calls = calls;
			const emit = ingest.options.deps.sink.emit.bind(ingest.options.deps.sink);
			ingest.options.deps.sink = {
				emit: async (events) => {
					for (const event of events)
						stored.set(event.event_id, (stored.get(event.event_id) ?? 0) + 1);
					return emit(events);
				},
			};
			return { calls, people, options: ingest.options };
		};
		return { stored, invocation };
	}
	/** A message of `visitors` new visitors, an event each. */
	const crowd = (visitors: number, from: number): CapturedBatch => {
		const batch = captured(0);
		return {
			...batch,
			payload: {
				...batch.payload,
				events: Array.from({ length: visitors }, (_, i) => ({
					event: "signed_up",
					uuid: uuid(from + i),
					distinct_id: `visitor-${from + i}`,
					properties: { $set: { n: from + i } },
				})),
			},
		};
	};

	/** A consumer batch whose messages' fates are kept each by its own message. */
	const delivered = (bodies: (CapturedBatch | CaptureMessage)[], attempts = 1) => {
		const { batch } = fakeBatch(bodies, attempts);
		const fates: string[] = bodies.map(() => "");
		for (const [i, message] of batch.messages.entries()) {
			Object.assign(message, {
				ack: () => void (fates[i] = "ack"),
				retry: (options?: { delaySeconds?: number }) =>
					void (fates[i] = `retry ${options?.delaySeconds ?? 0}`),
			});
		}
		return { batch, fates };
	};
	/** `waiting` consumed an invocation at a time, each with its own calls, until none is left. */
	async function drained(
		waiting: (CapturedBatch | CaptureMessage)[],
		invocation: () => ReturnType<ReturnType<typeof world>["invocation"]>,
		each: (round: {
			calls: { allowance: Allowance; keep: number };
			people: PersonLayer;
			fates: string[];
		}) => void,
		most = 12,
	) {
		let left = waiting;
		let rounds = 0;
		while (left.length > 0 && rounds < most) {
			rounds++;
			const { calls, people, options: with_ } = invocation();
			const again: CapturedBatch[] = [];
			const taken = delivered(left);
			await consumeIngest(taken.batch, with_, undefined, undefined, undefined, {
				again: async (batch) => void again.push(batch),
			});
			each({ calls, people, fates: taken.fates });
			// A message not acknowledged comes again as it was; one that was, never.
			left = [...again, ...left.filter((_, i) => taken.fates[i]?.startsWith("retry"))];
		}
		return { rounds, left };
	}

	it("says what a message is likely to ask: its claims, two calls a visitor, four more a merge, one a group, one more a visitor where cohorts are counted, two where it is spilled", async () => {
		const ingest = options();
		const batch = captured(0);
		const events = [
			{ event: "viewed", uuid: uuid(1), distinct_id: "a", properties: {} },
			{ event: "viewed", uuid: uuid(2), distinct_id: "a", properties: {} },
			{ event: "viewed", uuid: uuid(3), distinct_id: "b", properties: {} },
			{
				event: "$groupidentify",
				uuid: uuid(4),
				distinct_id: "b",
				properties: { $group_type: "company", $group_key: "acme", $group_set: {} },
			},
			// Sent cookieless: hashed from the request's one address and user agent, one visitor.
			...[5, 6, 7].map((n) => ({
				event: "$pageview",
				uuid: uuid(n),
				distinct_id: "$posthog_cookieless",
				properties: { $cookieless_mode: true },
			})),
		];
		const message = { ...batch, payload: { ...batch.payload, events } };
		// Two visitors and the cookieless one: six calls for their persons, one for the group.
		expect(await likelyCalls(message, ingest.options.deps)).toBe(2 * 3 + 1);
		expect([PERSON_CALLS, MERGING_CALLS]).toEqual([2, 4]);
		// With a deduplicator: what it says for the events it can name, and one claim for the cookieless.
		const claimed: number[] = [];
		ingest.options.deps.dedupe = {
			cost: (_tenant, asked) => {
				claimed.push(asked.length);
				return 6;
			},
			claim: async () => ({ copies: new Set<number>(), settle: async () => {} }),
		};
		expect(await likelyCalls(message, ingest.options.deps)).toBe(6 + 2 + 2 * 3 + 1);
		expect(claimed).toEqual([4]);
		// Where realtime cohorts are counted, a call more a visitor; spilled, its reading and deleting.
		ingest.options.deps.tallies = { count: () => {} };
		expect(await likelyCalls(message, ingest.options.deps)).toBe(8 + 6 + 1 + 3);
		expect(await likelyCalls(message, ingest.options.deps, true)).toBe(8 + 6 + 1 + 3 + 2);
		// An event that merges, an identify naming another id or an alias: four more each.
		const merging = {
			...batch,
			payload: {
				...batch.payload,
				events: [
					{
						event: "$identify",
						uuid: uuid(8),
						distinct_id: "u",
						properties: { $anon_distinct_id: "x" },
					},
					{ event: "$create_alias", uuid: uuid(9), distinct_id: "u", properties: { alias: "y" } },
					{ event: "$identify", uuid: uuid(10), distinct_id: "u", properties: {} },
				],
			},
		};
		expect(await likelyCalls(merging, options().options.deps)).toBe(2 + 2 * 4);
		expect(
			await likelyCalls(
				{ ...batch, payload: { ...batch.payload, events: [] } },
				ingest.options.deps,
			),
		).toBe(0);
	});

	it("begins every one of a hundred cookieless messages, twenty events each or fifty: a browser's before consent", async () => {
		for (const events of [20, 50]) {
			const { invocation } = world();
			const one = invocation();
			// As the deployment binds them: a deduplicator's pool, and the cohorts' counter.
			one.options.deps.dedupe = objectDeduplicator(
				{
					getByName: () => ({
						claim: async (claims: unknown[]) => claims.map(() => "new"),
						settle: async () => {},
					}),
				} as never,
				{ objects: { by: "pool", objects: 64 }, late: "held" },
			);
			one.options.deps.tallies = { count: () => {} };
			const batch = captured(0);
			const messages = Array.from({ length: 100 }, (_, m) => ({
				...batch,
				payload: {
					...batch.payload,
					events: Array.from({ length: events }, (_, i) => ({
						event: i === 0 ? "$pageview" : "$autocapture",
						uuid: uuid(m * 100 + i),
						distinct_id: "$posthog_cookieless",
						properties: { $cookieless_mode: true, $process_person_profile: false },
					})),
				},
			}));
			// One visitor and one claim each, whatever it carries: five calls likely.
			expect(await likelyCalls(messages[0] as CapturedBatch, one.options.deps)).toBe(2 + 2 + 1);
			// All hundred begun, none left whole: 500 of the 7,000. (No cookieless
			// mode is bound here to hash and keep them; being begun is what is held.)
			const taken = delivered(messages);
			await consumeIngest(taken.batch, one.options);
			expect(taken.fates.every((fate) => fate === "ack")).toBe(true);
		}
	}, 60_000);

	it("decides which are begun once every one is read, the most tried first and then as delivered: a spilled one is not behind those read sooner, nor one left before behind newer ones", async () => {
		const w = world();
		const { invocation } = w;
		const spills = fakeSpills();
		// A bucket's read answers a turn later than a message's own body does.
		const read = spills.get.bind(spills);
		spills.get = async (key) => {
			await new Promise((done) => setTimeout(done, 0));
			return read(key);
		};
		const spilled = async (batch: CapturedBatch): Promise<CaptureMessage> => {
			const key = `${SPILL_PREFIX}${crypto.randomUUID()}.json`;
			await spills.put(key, JSON.stringify(stored(batch)));
			return { kind: "capture", spilled: key, bytes: 1_000_000 };
		};
		// First as delivered: a spilled batch of 500 visitors; then four of 1,000, likely 2,000 each.
		const first = await spilled(crowd(500, 50_000));
		const others = [0, 1, 2, 3].map((m) => crowd(1_000, m * 1_000));
		const taken = delivered([first, ...others]);
		await consumeIngest(taken.batch, invocation().options, spills);
		// The spilled one begun first (1,002), then three that fit (7,002 is a call too many).
		expect(taken.fates).toEqual([
			"ack",
			"ack",
			"ack",
			`retry ${backoffOf(1)}`,
			`retry ${backoffOf(1)}`,
		]);
		expect(w.stored.has(uuid(50_000))).toBe(true);

		// Left once, the two come again among fresh ones, and go first: on their second try.
		const fresh = [4, 5, 6].map((m) => crowd(1_000, m * 1_000));
		const { batch } = fakeBatch([...fresh, others[2] as CapturedBatch, others[3] as CapturedBatch]);
		const fates: string[] = ["", "", "", "", ""];
		for (const [i, message] of batch.messages.entries()) {
			Object.assign(message, {
				attempts: i >= 3 ? 2 : 1,
				ack: () => void (fates[i] = "ack"),
				retry: (given?: { delaySeconds?: number }) =>
					void (fates[i] = `retry ${given?.delaySeconds ?? 0}`),
			});
		}
		await consumeIngest(batch, invocation().options, spills);
		expect(fates).toEqual(["ack", `retry ${backoffOf(1)}`, `retry ${backoffOf(1)}`, "ack", "ack"]);
		expect(w.stored.has(uuid(2_000))).toBe(true);
		expect(w.stored.has(uuid(3_000))).toBe(true);
	}, 60_000);

	it("counts a merge in what a message is likely to ask: forty messages of a hundred identifies, each merging a person, none begun without calls for it", async () => {
		const { stored, invocation } = world();
		// Each anonymous id a person already; each identify merges it into a new user's.
		const seed = invocation(1_000_000, 0);
		const anonymous = Array.from({ length: 40 }, (_, m) => {
			const batch = captured(0);
			return {
				...batch,
				payload: {
					...batch.payload,
					events: Array.from({ length: 100 }, (_, i) => ({
						event: "seen",
						uuid: uuid(900_000 + m * 100 + i),
						distinct_id: `anon-${m}-${i}`,
						properties: { $set: { a: 1 } },
					})),
				},
			};
		});
		for (const batch of anonymous) {
			await consumeIngest(delivered([batch]).batch, seed.options);
		}
		expect(stored.size).toBe(4_000);
		const identifies = Array.from({ length: 40 }, (_, m) => {
			const batch = captured(0);
			return {
				...batch,
				payload: {
					...batch.payload,
					events: Array.from({ length: 100 }, (_, i) => ({
						event: "$identify",
						uuid: uuid(m * 100 + i),
						distinct_id: `user-${m}-${i}`,
						properties: { $anon_distinct_id: `anon-${m}-${i}`, $set: { plan: "pro" } },
					})),
				},
			};
		});
		// Two calls a visitor and four a merge: 600 a message, eleven to an invocation.
		expect(await likelyCalls(identifies[0] as CapturedBatch, invocation().options.deps)).toBe(600);
		const begun: number[] = [];
		const { left } = await drained(identifies, invocation, ({ calls, people, fates }) => {
			const acked = fates.filter((fate) => fate === "ack").length;
			begun.push(acked);
			// Every message begun stored whole, within what the invocation keeps: none handed back.
			expect(
				fates.filter((fate) => fate !== "ack").every((fate) => fate === `retry ${backoffOf(1)}`),
			).toBe(true);
			expect(calls.allowance.left).toBeGreaterThanOrEqual(CALLS_KEPT);
			// Some four or five calls an identify, as measured.
			expect(people.touches / (acked * 100)).toBeGreaterThan(3);
			expect(people.touches / (acked * 100)).toBeLessThan(6);
		});
		expect(begun).toEqual([11, 11, 11, 7]);
		expect(left).toEqual([]);
		expect(stored.size).toBe(8_000);
		expect([...stored.values()].every((times) => times === 1)).toBe(true);
	}, 120_000);

	it("begins the messages whose likely calls fit in what the invocation has for them, and leaves the rest whole, backing off: every event stored once, a batch at a time", async () => {
		const { stored, invocation } = world();
		// Ten messages of 1,000 new visitors each: likely 2,000 calls each, 7,000 to ask with.
		const waiting = Array.from({ length: 10 }, (_, m) => crowd(1_000, m * 1_000));
		const begun: number[] = [];
		const { rounds, left } = await drained(waiting, invocation, ({ calls, people, fates }) => {
			// Three fit, and are stored whole with a call a visitor; the others are not begun.
			begun.push(fates.filter((fate) => fate === "ack").length);
			expect(people.touches).toBe(1_000 * (begun.at(-1) as number));
			expect(calls.allowance.left).toBe(SUBREQUESTS - people.touches);
			expect(
				fates.filter((fate) => fate !== "ack").every((fate) => fate === `retry ${backoffOf(1)}`),
			).toBe(true);
		});
		expect(begun).toEqual([3, 3, 3, 1]);
		expect(rounds).toBe(4);
		expect(left).toEqual([]);
		expect(stored.size).toBe(10_000);
		expect([...stored.values()].every((times) => times === 1)).toBe(true);
	}, 60_000);

	it("spends no claim on a message it does not begin: a hundred messages of a hundred visitors, a deduplicator's pool beside the persons", async () => {
		const { stored, invocation } = world();
		// The deduplicator as the deployment binds it, its objects answering every event new.
		const asked = { claim: 0, settle: 0 };
		const namespace = {
			getByName: () => ({
				claim: async (claims: unknown[]) => {
					asked.claim++;
					return claims.map(() => "new");
				},
				settle: async () => {
					asked.settle++;
				},
			}),
		};
		const dedupe = objectDeduplicator(namespace as never, {
			objects: { by: "pool", objects: 64 },
			late: "held",
		});
		const bound = () => {
			const one = invocation();
			one.options.deps.dedupe = dedupe;
			return one;
		};
		const waiting = Array.from({ length: 100 }, (_, m) => crowd(100, m * 100));
		const storedBy: number[] = [];
		let before = 0;
		const { rounds, left } = await drained(waiting, bound, ({ calls, people, fates }) => {
			const acked = fates.filter((fate) => fate === "ack").length;
			storedBy.push(stored.size - before);
			before = stored.size;
			// Every message begun is stored whole: no event handed back, no message tried again for it.
			expect(stored.size % 100).toBe(0);
			expect(storedBy.at(-1)).toBe(acked * 100);
			expect(people.touches).toBe(acked * 100);
			// Its claims and their settling, and none for a message left whole.
			expect(asked.claim + asked.settle).toBeLessThanOrEqual(acked * 2 * 64);
			expect(asked.claim).toBe(asked.settle);
			expect(calls.allowance.left).toBeGreaterThanOrEqual(CALLS_KEPT);
			asked.claim = 0;
			asked.settle = 0;
		});
		// Some 300 calls likely a message, a hundred of them its claims: 23 to an invocation.
		expect(storedBy[0]).toBeGreaterThanOrEqual(2_200);
		expect(storedBy[0]).toBeLessThanOrEqual(2_400);
		expect(rounds).toBeLessThanOrEqual(5);
		expect(left).toEqual([]);
		expect(stored.size).toBe(10_000);
		expect([...stored.values()].every((times) => times === 1)).toBe(true);
	}, 60_000);

	it("always begins an invocation's first message, and under the estimate stops asking with what it keeps left: the rest of its events queued again", async () => {
		const { stored, invocation } = world();
		// One message of 1,000 visitors, likely 2,000 calls, and 600 to ask with.
		const first = invocation(CALLS_KEPT + 600);
		const again: CapturedBatch[] = [];
		const taken = delivered([crowd(1_000, 0), crowd(10, 1_000)]);
		await consumeIngest(taken.batch, first.options, undefined, undefined, undefined, {
			again: async (batch) => void again.push(batch),
		});
		// Begun though it does not fit, and stored as far as its calls went, a hundred writes
		// at once each making the call it began with; the second left whole.
		expect(taken.fates).toEqual(["ack", `retry ${backoffOf(1)}`]);
		expect(first.calls.allowance.left).toBeGreaterThanOrEqual(CALLS_KEPT - PERSON_CONCURRENCY);
		expect(stored.size).toBeGreaterThanOrEqual(598);
		expect(stored.size).toBeLessThanOrEqual(600 + PERSON_CONCURRENCY);
		expect(again).toHaveLength(1);
		expect(again[0]?.payload.events).toHaveLength(1_000 - stored.size);
		// What was queued again is stored by an invocation with calls for it: each event once.
		const next = delivered([again[0] as CapturedBatch, crowd(10, 1_000)]);
		await consumeIngest(next.batch, invocation().options);
		expect(next.fates).toEqual(["ack", "ack"]);
		expect(stored.size).toBe(1_010);
		expect([...stored.values()].every((times) => times === 1)).toBe(true);
	});

	it("queues again what was handed back of a message whose `$$heatmap`'s points were sent, though no event of it was stored: the points sent once, with no deduplicator to drop them", async () => {
		const { stored, invocation } = world();
		const rows = new Map<string, number>();
		const heat = (left?: number) => {
			const one = invocation(left);
			one.options.deps.tenants = {
				byToken: async () => ({
					project_id: "p",
					enabled: true,
					quota: null,
					heatmaps_opt_in: true,
				}),
			};
			one.options.deps.heatmaps = {
				emit: async (given) => {
					for (const row of given) {
						const key = `${row.type} ${row.current_url}`;
						rows.set(key, (rows.get(key) ?? 0) + 1);
					}
				},
			};
			return one;
		};
		const view = { $session_id: "s", $viewport_width: 1440, $viewport_height: 900 };
		const batch = captured(0);
		const message: CapturedBatch = {
			...batch,
			payload: {
				...batch.payload,
				events: [
					{
						event: "$pageview",
						uuid: uuid(1),
						distinct_id: "v",
						properties: {
							...view,
							$current_url: "https://site.test/p",
							$prev_pageview_pathname: "/prev",
							$prev_pageview_max_scroll: 100,
							$heatmap_data: {
								"https://site.test/hm": [{ x: 1, y: 2, target_fixed: false, type: "click" }],
							},
						},
					},
					{
						event: "$$heatmap",
						uuid: uuid(2),
						distinct_id: "v",
						properties: {
							...view,
							$heatmap_data: {
								"https://site.test/own": [{ x: 1, y: 2, target_fixed: false, type: "click" }],
							},
						},
					},
				],
			},
		};
		// A call too few to ask the visitor's person: the page view is handed back.
		const again: CapturedBatch[] = [];
		const hooks = { again: async (given: CapturedBatch) => void again.push(given) };
		const first = delivered([message]);
		await consumeIngest(
			first.batch,
			heat(CALLS_KEPT + 1).options,
			undefined,
			undefined,
			undefined,
			hooks,
		);
		// Acknowledged, not tried again whole: its `$$heatmap`'s point is sent, and would be again.
		expect(first.fates).toEqual(["ack"]);
		expect(Object.fromEntries(rows)).toEqual({ "click https://site.test/own": 1 });
		expect(again).toHaveLength(1);
		expect(again[0]?.payload.events.map((event) => event.event)).toEqual(["$pageview"]);
		expect(stored.size).toBe(0);
		// The page view comes again by itself, with its points, and is stored: each point once.
		const second = delivered([again[0] as CapturedBatch]);
		await consumeIngest(second.batch, heat().options, undefined, undefined, undefined, hooks);
		expect(second.fates).toEqual(["ack"]);
		expect([...stored.values()]).toEqual([1]);
		expect(Object.fromEntries(rows)).toEqual({
			"click https://site.test/own": 1,
			"click https://site.test/hm": 1,
			"scrolldepth https://site.test/prev": 1,
		});
		expect(again).toHaveLength(1);
	});

	it("tries a message left whole again as any is, backing off, and keeps it dead with why on its last try", async () => {
		const { stored, invocation } = world();
		// Four messages likely 2,000 calls each: the fourth does not fit, on its third try.
		const taken = delivered(
			[0, 1, 2, 3].map((m) => crowd(1_000, m * 1_000)),
			3,
		);
		await consumeIngest(taken.batch, invocation().options);
		expect(taken.fates).toEqual(["ack", "ack", "ack", `retry ${backoffOf(3)}`]);
		expect(backoffOf(3)).toBe(8);
		expect(stored.size).toBe(3_000);

		const kept: string[] = [];
		const dead: DeadKeeper = {
			retries: 20,
			keep: async (_message, _batch, failure) => void kept.push((failure.error as Error).name),
		};
		const last = delivered(
			[4, 5, 6, 7].map((m) => crowd(1_000, m * 1_000)),
			21,
		);
		await consumeIngest(last.batch, invocation().options, undefined, dead);
		expect(last.fates).toEqual(["ack", "ack", "ack", "ack"]);
		expect(kept).toEqual(["NoCalls"]);
		expect(stored.size).toBe(6_000);
	}, 60_000);

	it("keeps enough of an invocation for what its batch's caps let the rest ask, at every cap at once", async () => {
		// The consumer's batch, as the deployment's configuration sets it.
		const { readFileSync } = await import("node:fs");
		const { fileURLToPath } = await import("node:url");
		const config = readFileSync(
			fileURLToPath(new URL("../wrangler.example.jsonc", import.meta.url).href),
			"utf8",
		);
		const batch = /"queue": "\{\{name\}\}-ingest",\s*"max_batch_size": (\d+)/.exec(config);
		const messages = Number(batch?.[1]);
		expect(messages).toBe(100);
		expect(SUBREQUESTS).toBe(10_000);
		expect(CACHE_CALLS).toBe(1_000);
		const SEND = HEATMAP_SEND_BYTES;
		expect(SEND).toBe(4_000_000);
		// Every message a batch spilled to the bucket, at the most one is: read, and deleted.
		const spills = 2 * messages;
		// The stream's sends: every message's rows at the most it may hold, the batch as it
		// came and what its events carry of their persons, 4 MB a send, a send more a slice.
		const rows = messages * (SPILL_BYTES + STAMPED_MAX_BYTES);
		const slices = Math.ceil((messages * SPILL_BYTES) / SLICE_BYTES);
		const stream = Math.ceil(rows / SEND) + slices;
		// The rollup's, one a message; heatmaps', a request's 8 MB of rows 5,000 a send
		// at their smallest, 250 bytes each, and one more.
		const rollup = messages;
		const points = HEATMAP_ROWS_MAX_BYTES / HEATMAP_ROW_FIXED_BYTES;
		const heatmaps = messages * (Math.ceil(points / HEATMAP_SEND_ROWS) + 1);
		// What was handed back queued again, itself spilled; and a message kept dead, with its warning.
		const again = 2 * messages;
		const dead = 2 * messages;
		// An hour marked late a slice, and the day's usage, the definitions, the erased ids' marks.
		const marks = 2 * slices + 10;
		const rest = spills + stream + rollup + heatmaps + again + dead + marks;
		expect({ spills, stream, rollup, heatmaps, again, dead, marks, rest }).toEqual({
			spills: 200,
			stream: 656,
			rollup: 100,
			heatmaps: 800,
			again: 200,
			dead: 200,
			marks: 186,
			rest: 2_342,
		});
		// Kept from the persons, the claims and the groups: that, with some over for what no
		// cap holds, a project's destinations, evaluations and realtime cohorts, which also
		// have whatever of the 7,000 the persons did not ask with.
		expect(CALLS_KEPT).toBe(3_000);
		expect(rest).toBeLessThanOrEqual(CALLS_KEPT - 500);
		expect(PERSON_CACHE_CALLS).toBeLessThan(CACHE_CALLS);
	});
});
