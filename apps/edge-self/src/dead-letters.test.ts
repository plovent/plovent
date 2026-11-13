import type { CapturedBatch, EdgeOptions } from "@plovent/edge";
import type { IngestDeps } from "@plovent/ingest";
import type { IngestionWarning } from "@plovent/schema";
import { describe, expect, it } from "vitest";
import {
	type Burial,
	consumeDeadLetters,
	deadLetterDays,
	DEAD_PREFIX,
	type DeadLetter,
	deadLettersOf,
	type DeadStore,
	INGEST_RETRIES,
	keeperOf,
	REPLAYS,
	replayDeadLetters,
	scrubDeadLetters,
} from "./dead-letters.ts";
import { healthOf } from "./health.ts";
import {
	backoffOf,
	type CaptureMessage,
	consumeIngest,
	SPILL_PREFIX,
	type Spills,
	stored,
} from "./ingest-queue.ts";

const TOKEN = "phc_dead";
const NOW = Date.parse("2026-11-01T12:00:00.000Z");

function batchOf(events: number): CapturedBatch {
	return {
		payload: {
			token: TOKEN,
			sent_at: null,
			bytes: 0,
			events: Array.from({ length: events }, (_, i) => ({
				event: "$pageview",
				uuid: `0199a1b2-0000-7000-8000-${String(i).padStart(12, "0")}`,
				distinct_id: "visitor",
				properties: {},
			})),
		},
		origin: "https://site.test",
		client: { ip: "192.0.2.1", userAgent: "test" },
		geo: null,
		received: NOW - 3_600_000,
	};
}

/** Ingest whose sink stores nothing, or that throws (its project unreadable). */
function failing(how: "unsent" | "throws"): EdgeOptions {
	const deps: IngestDeps = {
		tenants: {
			byToken: async (token) => {
				if (how === "throws") throw new TypeError("a bug");
				return token === TOKEN ? { project_id: "p", enabled: true, quota: null } : null;
			},
		},
		people: {
			touches: 0,
			process: async (_project, _id, steps) => ({
				results: steps.map(() => ({ person_id: "person", properties: {}, created_at: 0 })),
				cached: false,
			}),
			lookup: async () => null,
		},
		sink: {
			emit: async () => {
				throw Object.assign(new Error("stream down"), { delivered: 0 });
			},
		},
		meter: { record: () => {} },
		clock: { now: () => NOW },
	};
	return { deps };
}

/** A consumer batch of `bodies`, each delivered `attempts` times, recording each one's fate. */
function delivered(bodies: CaptureMessage[], attempts: number, queue = "acme-ingest") {
	const fates: string[] = [];
	const messages = bodies.map((body, i) => ({
		id: `m${i}`,
		timestamp: new Date(NOW),
		body: JSON.parse(JSON.stringify(body)) as CaptureMessage,
		attempts,
		ack: () => void fates.push("ack"),
		retry: (options?: { delaySeconds?: number }) =>
			void fates.push(`retry ${options?.delaySeconds ?? 0}`),
	}));
	const batch = { queue, messages, ackAll: () => {}, retryAll: () => {} };
	return { batch: batch as unknown as MessageBatch<CaptureMessage>, fates };
}

const message = (batch: CapturedBatch): CaptureMessage => ({ kind: "capture", ...stored(batch) });

function fakeStore(): DeadStore & { kept: Map<string, { body: string; meta: object }> } {
	const kept = new Map<string, { body: string; meta: object }>();
	return {
		kept,
		put: async (key, body, meta) => void kept.set(key, { body, meta }),
		get: async (key) => kept.get(key)?.body ?? null,
		delete: async (key) => void kept.delete(key),
		list: async () => ({
			keys: [...kept].map(([key, { meta }]) => ({ key, meta: meta as never })),
			cursor: null,
		}),
	};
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

function burialOf(store: DeadStore): Burial & { warnings: [string, IngestionWarning[]][] } {
	const warnings: [string, IngestionWarning[]][] = [];
	return {
		store,
		warnings,
		projectOf: async (token) => (token === TOKEN ? "p" : null),
		warn: async (project, list) => void warnings.push([project, list]),
	};
}

const letters = (store: ReturnType<typeof fakeStore>) =>
	[...store.kept.values()].map(({ body }) => JSON.parse(body) as DeadLetter);

function fakeQueue() {
	const sent: CaptureMessage[] = [];
	const queue = {
		send: async (body: CaptureMessage) => void sent.push(JSON.parse(JSON.stringify(body))),
	} as unknown as Queue<CaptureMessage>;
	return { queue, sent };
}

describe("dead batches: kept by the consumer", () => {
	it("retries before the last try, and on it keeps the batch with why, warning its project", async () => {
		const store = fakeStore();
		const burial = burialOf(store);
		const early = delivered([message(batchOf(3))], INGEST_RETRIES);
		await consumeIngest(early.batch, failing("unsent"), undefined, keeperOf(burial));
		expect(early.fates).toEqual([`retry ${backoffOf(INGEST_RETRIES)}`]);
		expect(store.kept.size).toBe(0);

		const last = delivered([message(batchOf(3))], INGEST_RETRIES + 1);
		await consumeIngest(last.batch, failing("unsent"), undefined, keeperOf(burial));
		expect(last.fates).toEqual(["ack"]);
		const [letter] = letters(store);
		expect(letter).toMatchObject({
			id: "m0",
			attempts: INGEST_RETRIES + 1,
			step: "ingest",
			reason: "Unsent",
			project: "p",
			events: 3,
			replayed: null,
		});
		expect(letter?.batch?.payload.events).toHaveLength(3);
		expect([...store.kept.keys()][0]?.startsWith(DEAD_PREFIX)).toBe(true);
		expect(burial.warnings).toHaveLength(1);
		expect(burial.warnings[0]?.[0]).toBe("p");
		expect(burial.warnings[0]?.[1][0]?.type).toBe("batch_dead_lettered");
		expect(JSON.parse(burial.warnings[0]?.[1][0]?.details ?? "{}")).toMatchObject({
			events: 3,
			reason: "Unsent",
			severity: "warning",
		});
	});

	it("keeps the error's name and message where ingest threw", async () => {
		const store = fakeStore();
		const last = delivered([message(batchOf(1))], INGEST_RETRIES + 1);
		await consumeIngest(last.batch, failing("throws"), undefined, keeperOf(burialOf(store)));
		expect(last.fates).toEqual(["ack"]);
		expect(letters(store)[0]).toMatchObject({ reason: "TypeError", detail: "a bug" });
	});

	it("keeps a spilled batch whole, then deletes its spill", async () => {
		const store = fakeStore();
		const spills = fakeSpills();
		const key = `${SPILL_PREFIX}one.json`;
		spills.kept.set(key, JSON.stringify(stored(batchOf(2))));
		const last = delivered([{ kind: "capture", spilled: key }], INGEST_RETRIES + 1);
		await consumeIngest(last.batch, failing("unsent"), spills, keeperOf(burialOf(store)));
		expect(last.fates).toEqual(["ack"]);
		expect(letters(store)[0]?.batch?.payload.events).toHaveLength(2);
		expect(spills.kept.size).toBe(0);
	});

	it("keeps a spill that can never be read at once, as it is, not to be sent again", async () => {
		const store = fakeStore();
		const spills = fakeSpills();
		const key = `${SPILL_PREFIX}broken.json`;
		spills.kept.set(key, "{not json");
		const first = delivered([{ kind: "capture", spilled: key }], 1);
		await consumeIngest(first.batch, failing("unsent"), spills, keeperOf(burialOf(store)));
		expect(first.fates).toEqual(["ack"]);
		expect(letters(store)[0]).toMatchObject({
			step: "spill",
			reason: "SyntaxError",
			batch: null,
			raw: "{not json",
			project: null,
		});
		expect((await deadLettersOf(store, null, 28)).to_replay).toBe(0);
		// Kept as it is in the record: the spill, which nothing names again, is deleted.
		expect(spills.kept.size).toBe(0);
	});

	it("keeps a batch that dies after an erasure without the erased person's events from before it", async () => {
		const mixed = batchOf(3);
		const [first, second, third] = mixed.payload.events;
		mixed.payload.events = [
			{ ...first, distinct_id: "erased" },
			// Identified from the erased person's anonymous id: theirs too.
			{ ...second, distinct_id: "someone", properties: { $anon_distinct_id: "erased" } },
			{ ...third, distinct_id: "bob" },
		] as typeof mixed.payload.events;
		const asked: [string, readonly string[]][] = [];
		const store = fakeStore();
		const burial: Burial = {
			...burialOf(store),
			// Erased after the batch was received, as the erasure queue's marks say.
			erased: async (project, ids) => {
				asked.push([project, ids]);
				return new Map([["erased", mixed.received + 60_000]]);
			},
		};
		const last = delivered([message(mixed)], INGEST_RETRIES + 1);
		await consumeIngest(last.batch, failing("unsent"), undefined, keeperOf(burial));
		expect(last.fates).toEqual(["ack"]);
		expect(asked).toEqual([["p", ["erased", "someone", "bob"]]]);
		const [letter] = letters(store);
		expect(letter?.events).toBe(1);
		expect(letter?.batch?.payload.events.map((event) => event.distinct_id)).toEqual(["bob"]);
		expect([...store.kept.values()][0]?.meta).toMatchObject({ events: "1", replayable: "1" });
		expect(JSON.stringify([...store.kept.values()])).not.toContain("erased");

		// Every event of it theirs: nothing is kept at all, and its spill goes with the message.
		const theirs = batchOf(2);
		theirs.payload.events = theirs.payload.events.map((event) => ({
			...event,
			distinct_id: "erased",
		}));
		const empty = fakeStore();
		const spills = fakeSpills();
		const key = `${SPILL_PREFIX}theirs.json`;
		spills.kept.set(key, JSON.stringify(stored(theirs)));
		const whole = { ...burialOf(empty), erased: burial.erased as NonNullable<Burial["erased"]> };
		const gone = delivered([{ kind: "capture", spilled: key }], INGEST_RETRIES + 1);
		await consumeIngest(gone.batch, failing("unsent"), spills, keeperOf(whole));
		expect(gone.fates).toEqual(["ack"]);
		expect(empty.kept.size).toBe(0);
		expect(whole.warnings).toEqual([]);
		expect(spills.kept.size).toBe(0);
	});

	it("keeps a batch whole where its person was erased before it was sent, or the marks can't be read", async () => {
		const store = fakeStore();
		// Captured after the erasure: a new person's, as ingest takes it.
		const after: Burial = {
			...burialOf(store),
			erased: async () => new Map([["visitor", NOW - 2 * 3_600_000]]),
		};
		const last = delivered([message(batchOf(2))], INGEST_RETRIES + 1);
		await consumeIngest(last.batch, failing("unsent"), undefined, keeperOf(after));
		expect(letters(store)[0]?.events).toBe(2);

		const unread: Burial = {
			...burialOf(fakeStore()),
			erased: async () => {
				throw new Error("the queue's object is down");
			},
		};
		const kept = delivered([message(batchOf(2))], INGEST_RETRIES + 1);
		await consumeIngest(kept.batch, failing("unsent"), undefined, keeperOf(unread));
		expect(kept.fates).toEqual(["ack"]);
		expect(letters(unread.store as ReturnType<typeof fakeStore>)[0]?.events).toBe(2);
	});

	it("moves a batch on to the dead-letter queue where the bucket won't keep it", async () => {
		const store = fakeStore();
		store.put = async () => {
			throw new Error("R2 down");
		};
		const last = delivered([message(batchOf(1))], INGEST_RETRIES + 1);
		await consumeIngest(last.batch, failing("unsent"), undefined, keeperOf(burialOf(store)));
		expect(last.fates).toEqual([`retry ${backoffOf(INGEST_RETRIES + 1)}`]);
	});
});

describe("dead batches: the dead-letter queue's consumer", () => {
	it("keeps what Queues gave up on, saying it never heard why, and deletes its spill", async () => {
		const store = fakeStore();
		const spills = fakeSpills();
		const key = `${SPILL_PREFIX}two.json`;
		spills.kept.set(key, JSON.stringify(stored(batchOf(4))));
		const dead = delivered(
			[message(batchOf(1)), { kind: "capture", spilled: key }],
			1,
			"acme-ingest-dlq",
		);
		await consumeDeadLetters(dead.batch, burialOf(store), spills, NOW);
		expect(dead.fates).toEqual(["ack", "ack"]);
		expect(letters(store).map((letter) => [letter.step, letter.reason, letter.events])).toEqual([
			["queue", "RetriesExhausted", 1],
			["queue", "RetriesExhausted", 4],
		]);
		expect(spills.kept.size).toBe(0);
	});

	it("deletes the spill of one it can never read, once it is kept as it is", async () => {
		const store = fakeStore();
		const spills = fakeSpills();
		const key = `${SPILL_PREFIX}broken.json`;
		spills.kept.set(key, "{not json");
		const dead = delivered([{ kind: "capture", spilled: key }], 1, "acme-ingest-dlq");
		await consumeDeadLetters(dead.batch, burialOf(store), spills, NOW);
		expect(dead.fates).toEqual(["ack"]);
		expect(letters(store)[0]).toMatchObject({ step: "spill", batch: null, raw: "{not json" });
		expect(spills.kept.size).toBe(0);
	});

	it("retries, backing off, where the bucket won't keep one", async () => {
		const store = fakeStore();
		store.put = async () => {
			throw new Error("R2 down");
		};
		const dead = delivered([message(batchOf(1))], 3, "acme-ingest-dlq");
		await consumeDeadLetters(dead.batch, burialOf(store), undefined, NOW);
		expect(dead.fates).toEqual(["retry 480"]);
	});
});

describe("dead batches: sent again", () => {
	async function buried(store: DeadStore, replayed?: { count: number; version?: string }) {
		const last = delivered([{ ...message(batchOf(2)), ...(replayed ? { replayed } : {}) }], 21);
		await consumeIngest(last.batch, failing("unsent"), undefined, keeperOf(burialOf(store)));
	}

	it("sends each back onto the queue, counted on this version, and deletes it", async () => {
		const store = fakeStore();
		await buried(store);
		const { queue, sent } = fakeQueue();
		expect(await replayDeadLetters(store, [queue], undefined, "v1", 28)).toMatchObject({
			replayed: 1,
			failed: 0,
		});
		expect(store.kept.size).toBe(0);
		expect(sent).toHaveLength(1);
		expect(sent[0]?.replayed).toEqual({ count: 1, version: "v1" });
		expect(sent[0]).toMatchObject({ payload: { events: [{}, {}] } });
	});

	it(`stops after ${REPLAYS} on one version, and starts again on the next`, async () => {
		const store = fakeStore();
		await buried(store, { count: REPLAYS, version: "v1" });
		const { queue, sent } = fakeQueue();
		expect(await replayDeadLetters(store, [queue], undefined, "v1", 28)).toMatchObject({
			replayed: 0,
			failed: 0,
		});
		expect(await deadLettersOf(store, "v1", 28)).toMatchObject({
			batches: 1,
			events: 2,
			to_replay: 0,
		});
		expect(await deadLettersOf(store, "v2", 28)).toMatchObject({ to_replay: 1 });
		await replayDeadLetters(store, [queue], undefined, "v2", 28);
		expect(sent[0]?.replayed).toEqual({ count: 1, version: "v2" });
	});

	it("keeps one the queue won't take, to try again next hour", async () => {
		const store = fakeStore();
		await buried(store);
		const refusing = {
			send: async () => {
				throw new Error("503");
			},
		} as unknown as Queue<CaptureMessage>;
		expect(await replayDeadLetters(store, [refusing], undefined, "v1", 28)).toMatchObject({
			replayed: 0,
			failed: 1,
		});
		expect(store.kept.size).toBe(1);
	});
});

describe("dead batches: the deployment's health", () => {
	it("is a problem while any are kept, saying how many, why and what becomes of them", async () => {
		const store = fakeStore();
		const last = delivered([message(batchOf(3)), message(batchOf(2))], 21);
		await consumeIngest(last.batch, failing("unsent"), undefined, keeperOf(burialOf(store)));
		const health = await healthOf({ deadLetters: () => deadLettersOf(store, "v1", 28) }, NOW, {
			from: NOW - 3_600_000,
			to: NOW,
		});
		expect(health.status).toBe("unhealthy");
		expect(health.dead_letters).toMatchObject({ batches: 2, events: 5, to_replay: 2 });
		expect(health.problems).toEqual([
			expect.objectContaining({
				code: "dead_letters",
				subject: "ingest",
				detail: expect.stringContaining("2 batches (5 events)"),
			}),
		]);
		expect(health.problems[0]?.detail).toContain("2 Unsent");
		expect(health.problems[0]?.detail).toContain("2 to be sent again by the hourly cron");

		const none = await healthOf({ deadLetters: () => deadLettersOf(fakeStore(), "v1", 28) }, NOW, {
			from: NOW - 3_600_000,
			to: NOW,
		});
		expect(none.problems).toEqual([]);
	});
});

describe("dead batches: kept 28 days, and erasure", () => {
	it("are deleted by the hourly cron once they have had their days, not sent again", async () => {
		const store = fakeStore();
		const last = delivered([message(batchOf(1)), message(batchOf(2))], INGEST_RETRIES + 1);
		await consumeIngest(last.batch, failing("unsent"), undefined, keeperOf(burialOf(store)));
		const [old] = [...store.kept.values()] as { meta: { dead_at: string } }[];
		if (old) old.meta.dead_at = String(Date.now() - 7 * 86_400_000);
		// Kept 28 days, both are still kept; at 7, the older one has had its days.
		expect(await deadLettersOf(store, "v1", 28)).toMatchObject({ days: 28, batches: 2 });
		expect(await deadLettersOf(store, "v1", 7)).toMatchObject({ days: 7, batches: 1, events: 2 });
		const { queue, sent } = fakeQueue();
		expect(await replayDeadLetters(store, [queue], undefined, "v1", 7)).toEqual({
			replayed: 1,
			failed: 0,
			deleted: 1,
		});
		expect(sent).toHaveLength(1);
		expect(store.kept.size).toBe(0);
	});

	it("keep DEAD_LETTER_DAYS: 28 unset, a whole number from 1 to 90, anything else refused", () => {
		expect(deadLetterDays(undefined)).toBe(28);
		expect(deadLetterDays("")).toBe(28);
		expect(deadLetterDays("7")).toBe(7);
		expect(deadLetterDays(90)).toBe(90);
		for (const wrong of [0, 91, "2.5", "a month", -1])
			expect(() => deadLetterDays(wrong)).toThrow(RangeError);
	});

	it("take an erased person's events out, by any id of theirs, deleting a batch left empty", async () => {
		const store = fakeStore();
		const mixed = batchOf(3);
		mixed.payload.events[1] = { ...mixed.payload.events[1], distinct_id: "other" } as never;
		mixed.payload.events[2] = {
			...mixed.payload.events[2],
			distinct_id: "known",
			properties: { $anon_distinct_id: "visitor" },
		} as never;
		const last = delivered([message(mixed), message(batchOf(2))], INGEST_RETRIES + 1);
		await consumeIngest(last.batch, failing("unsent"), undefined, keeperOf(burialOf(store)));
		expect(store.kept.size).toBe(2);

		expect(await scrubDeadLetters(store, "p", ["visitor", "known"])).toEqual({
			batches_changed: 1,
			batches_deleted: 1,
			events_removed: 4,
		});
		const [left] = letters(store);
		expect(left?.events).toBe(1);
		expect(left?.batch?.payload.events.map((event) => event.distinct_id)).toEqual(["other"]);
		expect([...store.kept.values()][0]?.meta).toMatchObject({ events: "1" });
		// Another project's are not its to change.
		expect(await scrubDeadLetters(store, "q", ["other"])).toMatchObject({ events_removed: 0 });
	});

	it("delete one that can't be read where its text names the person", async () => {
		const store = fakeStore();
		const spills = fakeSpills();
		spills.kept.set(`${SPILL_PREFIX}x.json`, '{"distinct_id":"visitor",');
		const first = delivered([{ kind: "capture", spilled: `${SPILL_PREFIX}x.json` }], 1);
		await consumeIngest(first.batch, failing("unsent"), spills, keeperOf(burialOf(store)));
		expect(await scrubDeadLetters(store, "p", ["visitor"])).toMatchObject({ batches_deleted: 1 });
		expect(store.kept.size).toBe(0);
	});
});
