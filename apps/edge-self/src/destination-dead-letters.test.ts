/**
 * What the destinations queue gave up on (destination-dead-letters.ts):
 * kept whole whatever its kind, queued again by time and within a run's
 * budget, run once by the consumer, deleted a set time after it first died,
 * and an erased person's taken out.
 */

import {
	consume,
	type ConsumerDeps,
	type DestinationMessage,
	INSIGHT_ALERT_FIRING,
	internalEvents,
	type InvocationKey,
	type InvocationMessage,
	MAX_MESSAGE_BYTES,
	type QueuedMessage,
	saveHogFunction,
	secretBox,
	type StoredHogFunction,
} from "@plovent/destinations";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import {
	consumeDestinationDeadLetters,
	type DestinationBurial,
	type DestinationDeadLetter,
	type DestinationDeadMeta,
	type DestinationDeadStore,
	destinationDeadLettersOf,
	DESTINATIONS_DEAD_LETTER_SUFFIX,
	DESTINATIONS_DEAD_PREFIX,
	DESTINATIONS_RETRIES,
	keepDestinationMessages,
	replayDestinationDeadLetters,
	scrubDestinationDeadLetters,
} from "./destination-dead-letters.ts";
import { REPLAY_SUBREQUESTS, replayDueAt } from "./dead-letters.ts";
import { healthOf } from "./health.ts";

const NOW = Date.parse("2026-11-12T12:00:00.000Z");
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const KEY = btoa(String.fromCharCode(...Array.from({ length: 32 }, (_, i) => i)));

function fakeStore(refuses: { put?: boolean; delete?: boolean } = {}) {
	const kept = new Map<string, { body: string; meta: DestinationDeadMeta }>();
	const calls = { list: 0, get: 0, put: 0, delete: 0 };
	const store: DestinationDeadStore & { kept: typeof kept; calls: typeof calls } = {
		kept,
		calls,
		put: async (key, body, meta) => {
			calls.put++;
			if (refuses.put) throw new Error("bucket down");
			kept.set(key, { body, meta: { ...meta } });
		},
		get: async (key) => {
			calls.get++;
			return kept.get(key)?.body ?? null;
		},
		delete: async (key) => {
			calls.delete++;
			if (refuses.delete) throw new Error("bucket down");
			kept.delete(key);
		},
		list: async (_cursor, project) => {
			calls.list++;
			const prefix =
				project === undefined ? DESTINATIONS_DEAD_PREFIX : `${DESTINATIONS_DEAD_PREFIX}${project}/`;
			return {
				keys: [...kept]
					.filter(([key]) => key.startsWith(prefix))
					.map(([key, { meta }]) => ({ key, meta })),
				cursor: null,
			};
		},
	};
	return store;
}

function fakeSpills(initial: Record<string, string> = {}) {
	const kept = new Map(Object.entries(initial));
	return {
		kept,
		put: async (key: string, body: string) => void kept.set(key, body),
		get: async (key: string) => kept.get(key) ?? null,
		delete: async (key: string) => void kept.delete(key),
	};
}

/** A dead-letter queue's batch of these bodies, and what became of each message. */
function dead(bodies: unknown[], attempts = 1) {
	const said: string[][] = bodies.map(() => []);
	const messages = bodies.map((body, index) => ({
		id: `m${index}`,
		attempts,
		body: structuredClone(body),
		ack: () => void said[index]?.push("ack"),
		retry: (options?: { delaySeconds?: number }) =>
			void said[index]?.push(`retry ${options?.delaySeconds ?? 0}`),
	}));
	return { batch: { messages }, said };
}

function invocation(
	id: string,
	distinctId = "visitor",
	overrides: Record<string, unknown> = {},
): InvocationMessage {
	return {
		kind: "invocation",
		project: "shop",
		id,
		function_id: "fn-1",
		globals: {
			project: { id: "shop", name: "Shop", url: "https://plovent.example/project/shop" },
			event: {
				uuid: `event-${id}`,
				event: "$pageview",
				distinct_id: distinctId,
				properties: { $current_url: "https://shop.example/" },
				timestamp: new Date(NOW - HOUR).toISOString(),
				elements_chain: "",
				url: "",
			},
		},
		...overrides,
	} as unknown as InvocationMessage;
}

const outcome = { kind: "outcome", project: "shop", logs: [], metrics: [] };
const notice = {
	kind: "issue_notice",
	project: "shop",
	event: {
		event: "$error_tracking_issue_created",
		uuid: "notice-1",
		distinct_id: "issue",
		timestamp: new Date(NOW - HOUR).toISOString(),
		properties: {},
	},
};
const read = { kind: "cloudflare_read", project: "other", alert: "a", started_at: NOW };

const lettersOf = (store: ReturnType<typeof fakeStore>) =>
	[...store.kept.values()].map(({ body }) => JSON.parse(body) as DestinationDeadLetter);

function fakeQueue(refuses = false) {
	const sent: Record<string, unknown>[][] = [];
	return {
		sent,
		send: async (messages: unknown[]) => {
			if (refuses) throw new Error("queue down");
			sent.push(messages as Record<string, unknown>[]);
		},
	};
}

describe("the destinations queue's dead-letter queue, as a deployment is configured", () => {
	it("is named by the deployment's config: where the consumer's tries end, and a consumer of its own", () => {
		// The example, which `pnpm configure` writes each deployment's own (untracked) config from.
		for (const file of ["wrangler.example.jsonc"]) {
			const config = readFileSync(
				fileURLToPath(new URL(`../${file}`, import.meta.url).href),
				"utf8",
			);
			const consumer = /\{\s*"queue": "([^"]+)-destinations",([\s\S]*?)\n\s*\}/.exec(config);
			const name = consumer?.[1];
			expect(consumer?.[2], file).toContain(`"max_retries": ${DESTINATIONS_RETRIES},`);
			expect(consumer?.[2], file).toContain(
				`"dead_letter_queue": "${name}${DESTINATIONS_DEAD_LETTER_SUFFIX}",`,
			);
			// Its own consumer, which keeps what it is handed: no dead-letter queue behind it.
			const own = config
				.split(`"queue": "${name}${DESTINATIONS_DEAD_LETTER_SUFFIX}",`)[1]
				?.split(/\n\s*\}/);
			expect(own?.[0], file).toContain('"max_retries": 100,');
			expect(own?.[0], file).not.toContain("dead_letter_queue");
			// With none behind it, a batch the Worker never answered for is tried an hour on, not at once.
			expect(own?.[0], file).toContain('"retry_delay": 3600,');
			const ingest = config.split(`"queue": "${name}-ingest-dlq",`)[1]?.split(/\n\s*\}/);
			expect(ingest?.[0], file).toContain('"retry_delay": 3600,');
			// Made as the ingest queue's is, kept the 14 days a queue may keep a message.
			expect(config, file).toContain(
				`wrangler queues create ${name}${DESTINATIONS_DEAD_LETTER_SUFFIX} --message-retention-period-secs 1209600`,
			);
		}
	});
});

describe("a message the destinations queue gave up on", () => {
	it("is kept whole, whatever its kind, with its project's others, and acknowledged", async () => {
		const store = fakeStore();
		const { batch, said } = dead([invocation("i1"), outcome, notice, read, invocation("i2")]);
		let n = 0;
		await consumeDestinationDeadLetters(batch, { store }, NOW, () => `batch-${++n}`);
		expect(said).toEqual([["ack"], ["ack"], ["ack"], ["ack"], ["ack"]]);
		expect([...store.kept.keys()].toSorted()).toEqual([
			`${DESTINATIONS_DEAD_PREFIX}other/2026-11-12/batch-2.json`,
			`${DESTINATIONS_DEAD_PREFIX}shop/2026-11-12/batch-1.json`,
		]);
		const shop = lettersOf(store).find((letter) => letter.project === "shop");
		expect(shop).toMatchObject({ dead_at: NOW, first_dead_at: NOW, replays: 0 });
		// Nothing of them lost: each as the queue held it, with its id there and its tries.
		expect(shop?.messages).toEqual([
			{ id: "m0", attempts: 1, body: invocation("i1") },
			{ id: "m1", attempts: 1, body: outcome },
			{ id: "m2", attempts: 1, body: notice },
			{ id: "m4", attempts: 1, body: invocation("i2") },
		]);
		expect(store.kept.get(`${DESTINATIONS_DEAD_PREFIX}shop/2026-11-12/batch-1.json`)?.meta).toEqual(
			{
				dead_at: String(NOW),
				first_dead_at: String(NOW),
				replays: "0",
				project: "shop",
				messages: "4",
				kinds: '{"invocation":2,"outcome":1,"issue_notice":1}',
			},
		);
	});

	it("is kept with the event a big invocation left in the bucket, which is then deleted", async () => {
		const store = fakeStore();
		const whole = invocation("big");
		const { globals, ...pointer } = whole;
		const key = "destinations/spill/shop/big.json";
		const spills = fakeSpills({ [key]: JSON.stringify(globals) });
		const { batch, said } = dead([
			{ ...pointer, spilled: key },
			{ ...pointer, id: "gone", spilled: "destinations/spill/shop/gone.json" },
		]);
		const quiet = vi.spyOn(console, "warn").mockImplementation(() => {});
		await consumeDestinationDeadLetters(batch, { store, spills }, NOW);
		quiet.mockRestore();
		// The second was run and reported by a delivery whose acknowledgement was lost: nothing to keep.
		expect(said).toEqual([["ack"], ["ack"]]);
		expect(lettersOf(store).map((letter) => letter.messages)).toEqual([
			[{ id: "m0", attempts: 1, body: whole }],
		]);
		expect(spills.kept.size).toBe(0);
	});

	it("is tried again, after a wait, where the bucket won't take it: never acknowledged unkept", async () => {
		const store = fakeStore({ put: true });
		const key = "destinations/spill/shop/big.json";
		const spills = fakeSpills({ [key]: "{}" });
		const { globals: _globals, ...pointer } = invocation("big");
		const { batch, said } = dead([invocation("i1"), { ...pointer, spilled: key }], 3);
		const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
		await consumeDestinationDeadLetters(batch, { store, spills }, NOW);
		quiet.mockRestore();
		expect(said).toEqual([["retry 480"], ["retry 480"]]);
		expect(spills.kept.has(key)).toBe(true);
	});

	it("is dropped, and said, where it is no project's: nothing could run it again", async () => {
		const store = fakeStore();
		const { batch, said } = dead([{ kind: "invocation" }, "text", null]);
		const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
		await consumeDestinationDeadLetters(batch, { store }, NOW);
		expect(quiet).toHaveBeenCalledTimes(3);
		quiet.mockRestore();
		expect(said).toEqual([["ack"], ["ack"], ["ack"]]);
		expect(store.kept.size).toBe(0);
	});

	it("is not kept where its person was erased since its event", async () => {
		const store = fakeStore();
		const asked: string[][] = [];
		const burial: DestinationBurial = {
			store,
			erased: async (_project, ids) => {
				asked.push([...ids].toSorted());
				// One erased after its event; one before it, so the event is a new person's.
				return new Map([
					["erased", NOW - 60_000],
					["returned", NOW - 2 * HOUR],
				]);
			},
		};
		const { batch, said } = dead([
			invocation("i1", "erased"),
			invocation("i2", "returned"),
			invocation("i3", "visitor"),
			// Identified from an anonymous id that was erased.
			invocation("i4", "someone", {
				globals: {
					event: {
						distinct_id: "someone",
						timestamp: new Date(NOW - HOUR).toISOString(),
						properties: { $anon_distinct_id: "erased" },
					},
				},
			}),
		]);
		await consumeDestinationDeadLetters(batch, burial, NOW);
		expect(asked).toEqual([["erased", "returned", "someone", "visitor"]]);
		expect(said).toEqual([["ack"], ["ack"], ["ack"], ["ack"]]);
		expect(lettersOf(store).flatMap((letter) => letter.messages.map(({ id }) => id))).toEqual([
			"m1",
			"m2",
		]);

		// Where who was erased can't be asked, none is kept unchecked: left on the queue, tried later.
		const unasked = fakeStore();
		const waiting = dead([invocation("i1", "erased"), outcome], 2);
		const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
		await consumeDestinationDeadLetters(
			waiting.batch,
			{
				store: unasked,
				erased: async () => {
					throw new Error("down");
				},
			},
			NOW,
		);
		quiet.mockRestore();
		expect(waiting.said).toEqual([["retry 240"], ["retry 240"]]);
		expect(unasked.kept.size).toBe(0);
	});
});

describe("dead messages, queued again by the hourly cron", () => {
	async function buried(bodies: unknown[], at = NOW) {
		const store = fakeStore();
		let n = 0;
		await consumeDestinationDeadLetters(dead(bodies).batch, { store }, at, () => `batch-${++n}`);
		return store;
	}

	it("waits an hour, then goes back marked with how often and when it first died, and is deleted", async () => {
		const store = await buried([invocation("i1"), notice]);
		const queue = fakeQueue();
		// Not yet due.
		expect(await replayDestinationDeadLetters({ store }, queue.send, 28, NOW + HOUR - 1)).toEqual({
			replayed: 0,
			messages: 0,
			failed: 0,
			deleted: 0,
			left: 0,
		});
		expect(queue.sent).toEqual([]);

		expect(await replayDestinationDeadLetters({ store }, queue.send, 28, NOW + HOUR)).toEqual({
			replayed: 1,
			messages: 2,
			failed: 0,
			deleted: 0,
			left: 0,
		});
		const replayed = { count: 1, first_dead_at: NOW };
		expect(queue.sent).toEqual([
			[
				{ ...invocation("i1"), replayed },
				{ ...notice, replayed },
			],
		]);
		expect(store.kept.size).toBe(0);
	});

	it("waits longer each time it dies again, by time alone: an hour, doubling to a day", () => {
		expect(
			[0, 1, 2, 3, 4, 5, 6, 40].map((replays) => (replayDueAt(NOW, replays) - NOW) / HOUR),
		).toEqual([1, 2, 4, 8, 16, 24, 24, 24]);
	});

	it("counts its days from its first death, however often it dies again", async () => {
		// It first died 27 days ago, was queued again five times, and died again an hour and a half ago.
		const first = NOW - 27 * DAY;
		const store = fakeStore();
		const again = { ...invocation("i1"), replayed: { count: 5, first_dead_at: first } };
		await consumeDestinationDeadLetters(
			dead([again, invocation("i2")]).batch,
			{ store },
			NOW - 90 * 60_000,
		);
		expect(lettersOf(store).map((letter) => [letter.replays, letter.first_dead_at])).toEqual([
			[5, first],
			[0, NOW - 90 * 60_000],
		]);
		// Its sixth wait is a day: the one that never died before goes, an hour on.
		const queue = fakeQueue();
		expect(await replayDestinationDeadLetters({ store }, queue.send, 28, NOW)).toMatchObject({
			replayed: 1,
			deleted: 0,
		});
		expect(queue.sent.flat().map((message) => message.id)).toEqual(["i2"]);
		expect(await destinationDeadLettersOf(store, 28, NOW)).toMatchObject({
			batches: 1,
			messages: 1,
			oldest_at: first,
			next_at: NOW - 90 * 60_000 + DAY,
		});

		// A day on it has had its 28 days, though it died again a day ago: deleted, not sent.
		expect(await replayDestinationDeadLetters({ store }, queue.send, 28, first + 28 * DAY)).toEqual(
			{ replayed: 0, messages: 0, failed: 0, deleted: 1, left: 0 },
		);
		expect(queue.sent.flat()).toHaveLength(1);
		expect(store.kept.size).toBe(0);
		expect(await destinationDeadLettersOf(store, 28, first + 28 * DAY)).toMatchObject({
			batches: 0,
		});
	});

	it("is not kept a second time where its days ran out while it was on the queue again", async () => {
		const store = fakeStore();
		const first = NOW - 28 * DAY;
		const { batch, said } = dead([
			{ ...invocation("old"), replayed: { count: 9, first_dead_at: first } },
			{ ...invocation("younger"), replayed: { count: 9, first_dead_at: first + 1 } },
			invocation("new"),
		]);
		const quiet = vi.spyOn(console, "warn").mockImplementation(() => {});
		await consumeDestinationDeadLetters(batch, { store, days: 28 }, NOW);
		expect(quiet).toHaveBeenCalledWith(
			"destination dead letter: dead again past its days, not kept",
			"shop",
			1,
		);
		quiet.mockRestore();
		expect(said).toEqual([["ack"], ["ack"], ["ack"]]);
		expect(
			lettersOf(store)
				.flatMap((letter) => letter.messages.map(({ body }) => body.id as string))
				.toSorted(),
		).toEqual(["new", "younger"]);
	});

	it("comes back counted when it dies again: its next wait is two hours from then", async () => {
		const store = await buried([invocation("i1")]);
		const queue = fakeQueue();
		await replayDestinationDeadLetters({ store }, queue.send, 28, NOW + HOUR);
		// The queue gave it up again, a quarter of an hour on.
		const died = NOW + HOUR + 15 * 60_000;
		await consumeDestinationDeadLetters(dead(queue.sent.flat()).batch, { store }, died);
		expect(lettersOf(store)).toMatchObject([{ replays: 1, first_dead_at: NOW, dead_at: died }]);
		queue.sent.length = 0;
		await replayDestinationDeadLetters({ store }, queue.send, 28, died + 2 * HOUR - 1);
		expect(queue.sent).toEqual([]);
		await replayDestinationDeadLetters({ store }, queue.send, 28, died + 2 * HOUR);
		expect(queue.sent.flat()).toMatchObject([
			{ id: "i1", replayed: { count: 2, first_dead_at: NOW } },
		]);
	});

	it("spends a run's budget on the batch due longest, and leaves the rest to the next run", async () => {
		const store = fakeStore();
		// Five batches, each a project's, the later a project sorts the longer it has been due.
		for (const [index, project] of ["a", "b", "c", "d", "e"].entries()) {
			await consumeDestinationDeadLetters(
				dead([invocation(`i-${project}`, "visitor", { project })]).batch,
				{ store },
				NOW - index * HOUR,
			);
		}
		expect(REPLAY_SUBREQUESTS).toBe(1_000);
		const queue = fakeQueue();
		store.calls.list = store.calls.get = store.calls.delete = 0;
		// One list, then a read, a send and a delete a batch: seven is two batches.
		const run = await replayDestinationDeadLetters({ store }, queue.send, 28, NOW + HOUR, 7);
		expect(run).toEqual({ replayed: 2, messages: 2, failed: 0, deleted: 0, left: 3 });
		expect(queue.sent.flat().map((message) => message.project)).toEqual(["e", "d"]);
		expect(store.calls.list + store.calls.get + store.calls.delete + queue.sent.length).toBe(7);

		// The next run has the rest.
		expect(await replayDestinationDeadLetters({ store }, queue.send, 28, NOW + HOUR)).toMatchObject(
			{ replayed: 3, left: 0 },
		);
		expect(queue.sent.flat().map((message) => message.project)).toEqual(["e", "d", "c", "b", "a"]);
	});

	it("is kept where the queue won't take it, to be tried by the next run", async () => {
		const store = await buried([invocation("i1")]);
		const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
		expect(
			await replayDestinationDeadLetters({ store }, fakeQueue(true).send, 28, NOW + HOUR),
		).toEqual({ replayed: 0, messages: 0, failed: 1, deleted: 0, left: 0 });
		quiet.mockRestore();
		expect(store.kept.size).toBe(1);
	});

	it("puts an invocation too big for a message back where the consumer reads its event", async () => {
		const big = invocation("big", "visitor", {
			globals: {
				project: { id: "shop" },
				event: {
					uuid: "event-big",
					distinct_id: "visitor",
					timestamp: new Date(NOW - HOUR).toISOString(),
					properties: { text: "é".repeat(MAX_MESSAGE_BYTES / 2) },
				},
			},
		});
		const store = await buried([big, invocation("small")]);
		const spills = fakeSpills();
		const queue = fakeQueue();
		await replayDestinationDeadLetters({ store, spills }, queue.send, 28, NOW + HOUR);
		const replayed = { count: 1, first_dead_at: NOW };
		const { globals, ...rest } = big;
		expect(queue.sent.flat()).toEqual([
			{ ...rest, replayed, spilled: "destinations/spill/shop/big.json" },
			{ ...invocation("small"), replayed },
		]);
		expect(JSON.parse(spills.kept.get("destinations/spill/shop/big.json") ?? "null")).toEqual(
			globals,
		);
	});
});

describe("a dead message queued again, run by the destinations consumer", () => {
	async function alerting() {
		let ids = 0;
		const saved = saveHogFunction(
			{
				type: "internal_destination",
				enabled: true,
				name: "Alerts: webhook",
				hog: "fetch(inputs.url, {'method': 'POST', 'body': {'alert': event.properties.alert_name}})",
				inputs_schema: [{ key: "url", type: "string", label: "URL", required: true }],
				inputs: { url: { value: "https://hooks.example.com/alerts" } },
				filters: { events: [{ id: INSIGHT_ALERT_FIRING, type: "events" }] },
			},
			{
				current: null,
				filters: { actions: new Map() },
				template: () => undefined,
				newId: () => `fn-${++ids}`,
				by: "test",
				now: NOW,
			},
		);
		const fn: StoredHogFunction = { ...saved.fn, encrypted_inputs: null };
		// The queue, as an array; a destinations object that remembers what was sent, its reports refused at will.
		const queue: DestinationMessage[] = [];
		const events = internalEvents({
			functions: async () => [fn],
			send: async (messages) => void queue.push(...messages),
			project: () => ({ name: "Shop", siteUrl: "https://plovent.example" }),
			now: () => NOW,
		});
		const marks = new Set<string>();
		const down = { report: false };
		const fetched: string[] = [];
		const running = { functions: [fn] };
		const mark = ({ functionId, invocationId }: InvocationKey) => `${functionId} ${invocationId}`;
		const deps: ConsumerDeps = {
			functions: async () => running.functions,
			box: await secretBox(KEY),
			destinations: () => ({
				admit: async () => ({ states: {}, counts: [] }),
				reserve: async () => ({ refusals: [] }),
				sent: async (keys: InvocationKey[]) => keys.map((key) => marks.has(mark(key))),
				markSent: async (keys: InvocationKey[]) => {
					for (const key of keys) marks.add(mark(key));
				},
				report: async () => {
					if (down.report) throw new Error("down");
					return [];
				},
				statuses: async () => ({}),
				setStatus: async () => ({ state: 1, tokens: 0 }),
				logs: async () => [],
				metrics: async () => [],
			}),
			fetch: async (url: string) => {
				fetched.push(url);
				return new Response("{}", { status: 200 });
			},
			now: () => NOW,
		};
		/** The queue's messages delivered: what became of each. */
		const deliver = async (attempts: number) => {
			const bodies = queue.splice(0);
			const outcomes: string[] = bodies.map(() => "");
			const batch: QueuedMessage[] = bodies.map((body, index) => ({
				body,
				attempts,
				ack: () => void (outcomes[index] = "ack"),
				retry: () => void (outcomes[index] = "retry"),
			}));
			const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
			await consume(batch, deps);
			quiet.mockRestore();
			return { bodies, outcomes };
		};
		return { fn, events, queue, down, fetched, running, deliver };
	}

	const firing = {
		event: INSIGHT_ALERT_FIRING,
		uuid: "0199a3c1-2222-7000-8000-000000000001",
		properties: { alert_name: "Signups" },
	};

	it("is not sent twice: what its batch sent before it died is remembered, and its replay only reported", async () => {
		const { events, queue, down, fetched, deliver } = await alerting();
		await events.emit("shop", firing);
		// Sent, and then the report fails, on every delivery the queue makes.
		down.report = true;
		const first = await deliver(1);
		expect(fetched).toHaveLength(1);
		expect(first.outcomes).toEqual(["retry"]);
		queue.push(...first.bodies);
		expect((await deliver(6)).outcomes).toEqual(["retry"]);
		expect(fetched).toHaveLength(1);

		// The queue gives it up; it is kept, and an hour on queued again.
		const store = fakeStore();
		await consumeDestinationDeadLetters(dead(first.bodies).batch, { store }, NOW);
		expect(await destinationDeadLettersOf(store, 28, NOW)).toMatchObject({
			batches: 1,
			messages: 1,
		});
		const send = async (messages: unknown[]) =>
			void queue.push(...(messages as DestinationMessage[]));
		await replayDestinationDeadLetters({ store }, send, 28, NOW + HOUR);
		down.report = false;
		expect((await deliver(1)).outcomes).toEqual(["ack"]);
		expect(fetched).toHaveLength(1);
		expect(store.kept.size).toBe(0);
	});

	it("is sent once where it never was: one that died unrun runs on its replay, and a second copy of it does not", async () => {
		const { events, queue, fetched, running, deliver } = await alerting();
		await events.emit("shop", firing);
		// Nothing ran it: its function's definitions could not be read, say. Dead, kept, queued again.
		const bodies = queue.splice(0);
		const store = fakeStore({ delete: true });
		await consumeDestinationDeadLetters(dead(bodies).batch, { store }, NOW);
		const send = async (messages: unknown[]) =>
			void queue.push(...(messages as DestinationMessage[]));
		const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
		// The batch could not be deleted once queued, so the next run queues it again.
		await replayDestinationDeadLetters({ store }, send, 28, NOW + HOUR);
		await replayDestinationDeadLetters({ store }, send, 28, NOW + 2 * HOUR);
		quiet.mockRestore();
		expect(queue).toHaveLength(2);
		expect((await deliver(1)).outcomes).toEqual(["ack", "ack"]);
		expect(fetched).toEqual(["https://hooks.example.com/alerts"]);

		// A third copy, delivered alone later: sent before, so not sent again.
		await replayDestinationDeadLetters({ store }, send, 28, NOW + 3 * HOUR).catch(() => {});
		expect((await deliver(1)).outcomes).toEqual(["ack"]);
		expect(fetched).toHaveLength(1);

		// And where its function is since deleted or turned off, it is dropped, and said.
		running.functions = [];
		await replayDestinationDeadLetters({ store }, send, 28, NOW + 4 * HOUR).catch(() => {});
		const said = vi.spyOn(console, "warn").mockImplementation(() => {});
		expect((await deliver(1)).outcomes).toEqual(["ack"]);
		expect(said).toHaveBeenCalledWith(
			"a destination's dead message is dropped: its function is deleted or off",
			"shop",
			"fn-1",
			expect.any(String),
		);
		said.mockRestore();
		expect(fetched).toHaveLength(1);
	});

	it("notifies once of a shard's notice kept dead: handed on again, it makes the invocations it made before", async () => {
		const { fn, events, queue, fetched, deliver } = await alerting();
		// Handed on once, its invocation queued and run; then its message dies all the same
		// (the queue never heard its acknowledgement), is kept, and queued again.
		await events.emit("shop", firing, { once: true });
		expect((await deliver(1)).outcomes).toEqual(["ack"]);
		expect(fetched).toHaveLength(1);
		await events.emit("shop", firing, { once: true });
		expect(queue).toMatchObject([{ id: `${firing.uuid}:${fn.id}`, once: true }]);
		expect((await deliver(1)).outcomes).toEqual(["ack"]);
		expect(fetched).toHaveLength(1);
	});
});

describe("dead messages of the destinations queue: erasure, and health", () => {
	it("an erased person's are taken out of every batch kept for their project", async () => {
		const store = fakeStore();
		let n = 0;
		const uuid = () => `batch-${++n}`;
		await consumeDestinationDeadLetters(
			dead([invocation("i1", "erased"), invocation("i2", "visitor"), outcome]).batch,
			{ store },
			NOW,
			uuid,
		);
		await consumeDestinationDeadLetters(
			dead([invocation("i3", "erased")]).batch,
			{ store },
			NOW + 1,
			uuid,
		);
		// Another project's person of the same id is not theirs.
		await consumeDestinationDeadLetters(
			dead([invocation("i4", "erased", { project: "other" })]).batch,
			{ store },
			NOW,
			uuid,
		);
		expect(await scrubDestinationDeadLetters(store, "shop", ["erased", "another"])).toEqual({
			destination_batches_changed: 1,
			destination_batches_deleted: 1,
			destination_messages_removed: 2,
		});
		expect(
			lettersOf(store).map((letter) => [letter.project, letter.messages.map(({ id }) => id)]),
		).toEqual([
			["shop", ["m1", "m2"]],
			["other", ["m0"]],
		]);
		expect(
			store.kept.get(`${DESTINATIONS_DEAD_PREFIX}shop/2026-11-12/batch-1.json`)?.meta,
		).toMatchObject({
			messages: "2",
			kinds: '{"invocation":1,"outcome":1}',
			first_dead_at: String(NOW),
		});
		// Nothing of theirs left: nothing more to do.
		expect(await scrubDestinationDeadLetters(store, "shop", ["erased"])).toEqual({
			destination_batches_changed: 0,
			destination_batches_deleted: 0,
			destination_messages_removed: 0,
		});
	});

	it("an erased person's is not queued again, whatever the erasure's pass over the kept reached", async () => {
		const store = fakeStore();
		await consumeDestinationDeadLetters(
			dead([invocation("i1", "erased"), invocation("i2", "visitor")]).batch,
			{ store },
			NOW,
		);
		await consumeDestinationDeadLetters(
			dead([invocation("i3", "erased", { project: "other" })]).batch,
			{ store },
			NOW,
		);
		const queue = fakeQueue();
		const asked: string[] = [];
		const burial: DestinationBurial = {
			store,
			erased: async (project, ids) => {
				asked.push(`${project}: ${[...ids].toSorted().join(" ")}`);
				// Erased in one project, half an hour after it died; and unreadable in the other.
				if (project === "other") throw new Error("down");
				return new Map([["erased", NOW + HOUR / 2]]);
			},
		};
		const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
		expect(await replayDestinationDeadLetters(burial, queue.send, 28, NOW + HOUR)).toEqual({
			replayed: 1,
			messages: 1,
			failed: 1,
			deleted: 0,
			left: 0,
		});
		quiet.mockRestore();
		expect(asked.toSorted()).toEqual(["other: erased", "shop: erased visitor"]);
		expect(queue.sent.flat().map((message) => message.id)).toEqual(["i2"]);
		// The one that could not be asked of waits in the bucket for the next run.
		expect(lettersOf(store).map((letter) => letter.project)).toEqual(["other"]);
	});

	it("are one problem while any are kept, saying how many, of what, and what becomes of them", async () => {
		const store = fakeStore();
		await consumeDestinationDeadLetters(
			dead([invocation("i1"), invocation("i2"), notice, read]).batch,
			{ store },
			NOW - 2 * HOUR,
		);
		const window = { from: NOW - HOUR, to: NOW };
		const health = await healthOf(
			{ destinationDeadLetters: () => destinationDeadLettersOf(store, 28, NOW) },
			NOW,
			window,
		);
		expect(health.status).toBe("unhealthy");
		expect(health.problems).toEqual([
			{
				code: "dead_letters",
				subject: "destinations",
				detail:
					"4 messages the destinations queue gave up on (2 invocation, 1 issue_notice, 1 cloudflare_read), in 2 batches, the oldest first dead at 2026-11-12T10:00:00.000Z, kept under destinations/dead/: queued again by the hourly cron, the next at its next run, each run once, and deleted 28 days after it first died",
			},
		]);
		const none = await healthOf(
			{ destinationDeadLetters: () => destinationDeadLettersOf(fakeStore(), 28, NOW) },
			NOW,
			window,
		);
		expect(none.status).toBe("ok");
		expect(none.problems).toEqual([]);
	});
});

describe("what the consumer itself gives up on (§5.63)", () => {
	const rejected = (id: string, replayed?: { count: number; first_dead_at: number }) => ({
		kind: "invocation",
		project: "p",
		id,
		function_id: "fn-meta",
		globals: {
			event: {
				uuid: id,
				distinct_id: "ada",
				timestamp: new Date(NOW).toISOString(),
				properties: {},
			},
		},
		...(replayed ? { replayed } : {}),
	});

	it("keeps an ad platform's rejected conversions as dead letters, replayed ones with their history", async () => {
		const store = fakeStore();
		let letter = 0;
		await keepDestinationMessages(
			{ store },
			"p",
			[rejected("a"), rejected("b", { count: 2, first_dead_at: NOW - DAY })],
			NOW,
			() => `letter-${++letter}`,
		);
		const letters = [...store.kept.values()].map(
			({ body }) => JSON.parse(body) as DestinationDeadLetter,
		);
		expect(
			letters.map((one) => [one.replays, one.first_dead_at, one.messages.map((m) => m.id)]),
		).toEqual(
			expect.arrayContaining([
				[0, NOW, ["a"]],
				[2, NOW - DAY, ["b"]],
			]),
		);
		expect(letters[0]?.messages[0]?.body.globals).toBeDefined();
	});

	it("throws where the bucket will not keep them, so the consumer's batch goes again", async () => {
		await expect(
			keepDestinationMessages({ store: fakeStore({ put: true }) }, "p", [rejected("a")], NOW),
		).rejects.toThrow("1 destination messages not kept yet");
	});
});
