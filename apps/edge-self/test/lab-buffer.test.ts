/**
 * The ingest lab's buffer (arms f and g) in workerd: what it takes is
 * stored before it answers, without copies, and ingested in order, again
 * where the sink left some unsent; and its WebSocket answers as its
 * protocol says.
 */

import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { CapturedBatch, EdgeOptions } from "@plovent/edge";
import type { IngestDeps } from "@plovent/ingest";
import type { WireEvent } from "@plovent/wire-posthog";
import { describe, expect, it } from "vitest";
import { bufferArm, bufferObjectName, labSocket, savedArm } from "../src/lab-buffer.ts";
import type { TestLabBufferDO } from "./worker.ts";

let n = 0;
const fresh = () => env.LAB_BUFFER.getByName(`lab-buffer-test-${n++}`);
const event = (uuid: string, distinct = "visitor"): WireEvent => ({
	event: "$pageview",
	uuid,
	distinct_id: distinct,
	timestamp: "2026-10-29T10:00:00.000Z",
});
const batch = (events: WireEvent[]): CapturedBatch => ({
	payload: { token: "phc_lab", events, sent_at: null, bytes: 100 },
	origin: null,
	client: { ip: "192.0.2.1", userAgent: "test" },
	geo: null,
	received: Date.now(),
});
const uuidsOf = (batches: CapturedBatch[]) =>
	batches.map((one) => one.payload.events.map((e) => e.uuid));

/** The rows the object holds, each its events' uuids. */
function rowsIn(object: DurableObjectStub<TestLabBufferDO>) {
	return runInDurableObject(object, (_, state) =>
		state.storage.sql
			.exec<{ batch: string }>("SELECT batch FROM batches ORDER BY id")
			.toArray()
			.map((row) => (JSON.parse(row.batch) as CapturedBatch).payload.events.map((one) => one.uuid)),
	);
}

describe("the lab's buffer", () => {
	it("stores what it takes before answering, with an alarm to flush it", async () => {
		const object = fresh();
		await object.accept(batch([event("u1"), event("u2")]));
		expect(await rowsIn(object)).toEqual([["u1", "u2"]]);
		await runInDurableObject(object, async (_, state) => {
			expect(await state.storage.getAlarm()).not.toBeNull();
		});
	});

	it("drops an event it took already, and one twice in a batch", async () => {
		const object = fresh();
		await object.accept(batch([event("u1"), event("u2")]));
		await object.accept(batch([event("U1"), event("u3"), event("u3")]));
		await object.accept(batch([event("u2")]));
		expect(await rowsIn(object)).toEqual([["u1", "u2"], ["u3"]]);
	});

	it("ingests its batches in the order taken, and lets them go", async () => {
		const object = fresh();
		for (const uuid of ["u1", "u2", "u3"]) await object.accept(batch([event(uuid)]));
		await runDurableObjectAlarm(object);
		await runInDurableObject(object, (instance) => {
			expect(uuidsOf(instance.ingested)).toEqual([["u1"], ["u2"], ["u3"]]);
		});
		expect(await rowsIn(object)).toEqual([]);
	});

	it("keeps what the sink left unsent, and what follows it, until it is sent", async () => {
		const object = fresh();
		await object.accept(batch([event("u1"), event("u2")]));
		await object.accept(batch([event("u3")]));
		await runInDurableObject(object, (instance) => {
			instance.unsent.add("u2");
		});
		await runDurableObjectAlarm(object);
		// u3 waits behind u2, so a visitor's events stay in order.
		expect(await rowsIn(object)).toEqual([["u2"], ["u3"]]);
		await runInDurableObject(object, async (instance, state) => {
			expect(await state.storage.getAlarm()).not.toBeNull();
			instance.unsent.clear();
		});
		await runDurableObjectAlarm(object);
		await runInDurableObject(object, (instance) => {
			expect(uuidsOf(instance.ingested)).toEqual([["u1", "u2"], ["u2"], ["u3"]]);
		});
		expect(await rowsIn(object)).toEqual([]);
	});

	it("keeps a batch whose ingest failed outright, to try again", async () => {
		const object = fresh();
		await object.accept(batch([event("u1")]));
		await runInDurableObject(object, (instance) => {
			instance.failing = true;
		});
		await runDurableObjectAlarm(object);
		expect(await rowsIn(object)).toEqual([["u1"]]);
	});

	it("hands a batch to each visitor's object, with only that visitor's events", async () => {
		const arm = bufferArm(env.LAB_BUFFER);
		if (!("handoff" in arm)) throw new Error("arm f hands batches off");
		await arm.handoff(batch([event("a1", "alice"), event("b1", "bob"), event("a2", "alice")]));
		const alice = env.LAB_BUFFER.getByName(bufferObjectName("phc_lab", "alice"));
		const bob = env.LAB_BUFFER.getByName(bufferObjectName("phc_lab", "bob"));
		const [aliceRows, bobRows] = [await rowsIn(alice), await rowsIn(bob)];
		if (bufferObjectName("phc_lab", "alice") === bufferObjectName("phc_lab", "bob")) {
			expect(aliceRows.flat()).toEqual(expect.arrayContaining(["a1", "a2", "b1"]));
		} else {
			expect(aliceRows.flat()).toEqual(["a1", "a2"]);
			expect(bobRows.flat()).toEqual(["b1"]);
		}
	});

	it("takes batches over a WebSocket, answering each by its id", async () => {
		const request = new Request("https://lab.test/lab/ws?token=phc_lab&distinct_id=walt", {
			headers: { upgrade: "websocket" },
		});
		const response = await labSocket(request, env.LAB_BUFFER);
		const socket = response?.webSocket;
		if (!socket) throw new Error("no WebSocket");
		socket.accept();
		const replies: unknown[] = [];
		const got = (count: number) =>
			new Promise<void>((done) => {
				socket.addEventListener("message", (message) => {
					replies.push(JSON.parse(message.data as string));
					if (replies.length === count) done();
				});
			});
		const both = got(2);
		socket.send(
			JSON.stringify({
				id: "m1",
				batch: {
					api_key: "phc_lab",
					batch: [event("w1", "walt")],
					sent_at: new Date().toISOString(),
				},
			}),
		);
		socket.send(JSON.stringify({ id: "m2", batch: { nope: true } }));
		await both;
		expect(replies).toEqual([
			{ id: "m1", ok: true },
			{ id: "m2", ok: false, retry: false },
		]);
		const object = env.LAB_BUFFER.getByName(bufferObjectName("phc_lab", "walt"));
		expect((await rowsIn(object)).flat()).toContain("w1");
		socket.close();
	});

	it("leaves any other request to the Worker", () => {
		expect(labSocket(new Request("https://lab.test/batch"), env.LAB_BUFFER)).toBeNull();
	});
});

describe("arm i: saved, replied to, then finished", () => {
	/** Ingest's options over a sink that records, and fails as told. */
	interface Sink {
		sent: string[];
		/** How many of a send's events it takes. */
		deliver?: number;
		/** Held until the test lets it go. */
		gate?: Promise<void>;
	}

	function options(sink: Sink): EdgeOptions {
		const deps: IngestDeps = {
			tenants: {
				byToken: async (token) =>
					token === "phc_lab" ? { project_id: "lab", enabled: true, quota: null } : null,
			},
			people: {
				touches: 0,
				process: async (_project, distinctId, steps) => ({
					results: steps.map(() => ({
						person_id: `p_${distinctId}`,
						properties: {},
						created_at: 0,
					})),
					cached: false,
				}),
				lookup: async () => null,
			},
			sink: {
				emit: async (events) => {
					await sink.gate;
					const taking = sink.deliver ?? events.length;
					sink.sent.push(...events.slice(0, taking).map((one) => one.event_id));
					if (taking < events.length) {
						throw Object.assign(new Error("stream down"), { delivered: taking });
					}
					return { too_big: new Set<string>() };
				},
			},
			meter: { record: () => {} },
			clock: { now: () => Date.now() },
		};
		return { deps };
	}

	function arm(sink: Sink) {
		const pending: Promise<unknown>[] = [];
		const made = savedArm(
			env.LAB_BUFFER,
			(promise) => void pending.push(promise),
			() => options(sink),
		);
		if (!("handoff" in made)) throw new Error("arm i hands batches off");
		return { handoff: made.handoff, finish: () => Promise.all(pending) };
	}

	const objectFor = (distinct: string) =>
		env.LAB_BUFFER.getByName(bufferObjectName("phc_lab", distinct, "i"));
	const uuid = (k: number, v: number) =>
		`0193a1b2-c3d4-7e5f-8a9b-${String(v).padStart(4, "0")}${String(k).padStart(8, "0")}`;

	it("replies once the batch is stored, then lets its rows go once ingested", async () => {
		let open = () => {};
		const sink: Sink = { sent: [], gate: new Promise<void>((done) => (open = done)) };
		const { handoff, finish } = arm(sink);
		const distinct = `iris-${n++}`;
		await handoff(batch([event(uuid(1, n), distinct), event(uuid(2, n), distinct)]));
		// Replied to: stored, and the sink not yet sent anything.
		expect((await rowsIn(objectFor(distinct))).flat()).toEqual([uuid(1, n), uuid(2, n)]);
		expect(sink.sent).toEqual([]);
		open();
		await finish();
		expect(sink.sent).toEqual([uuid(1, n), uuid(2, n)]);
		expect(await rowsIn(objectFor(distinct))).toEqual([]);
	});

	it("keeps only what the sink left unsent, for the object to retry", async () => {
		const sink = { sent: [] as string[], deliver: 1 };
		const { handoff, finish } = arm(sink);
		const distinct = `ivy-${n++}`;
		await handoff(batch([event(uuid(1, n), distinct), event(uuid(2, n), distinct)]));
		await finish();
		expect(await rowsIn(objectFor(distinct))).toEqual([[uuid(2, n)]]);
		await runInDurableObject(objectFor(distinct), (_, state) => {
			expect(
				state.storage.sql.exec<{ owner: string }>("SELECT owner FROM batches").one().owner,
			).toBe("object");
		});
	});

	it("drops a copy, which is never ingested twice", async () => {
		const sink = { sent: [] as string[] };
		const { handoff, finish } = arm(sink);
		const distinct = `ike-${n++}`;
		const same = [event(uuid(1, n), distinct)];
		await handoff(batch(same));
		await handoff(batch(same));
		await finish();
		expect(sink.sent).toEqual([uuid(1, n)]);
	});

	it("recovers rows whose Worker never finished, once they are old enough, in order", async () => {
		const object = fresh();
		await runInDurableObject(object, (instance) => instance.setRecoverAfter(60_000));
		// A Worker stored these, replied, and died: no `done`.
		await object.accept(batch([event("w1")]), "worker");
		await object.accept(batch([event("w2")]), "worker");
		await runDurableObjectAlarm(object);
		// Too young: the Worker may still be at it.
		expect(await rowsIn(object)).toEqual([["w1"], ["w2"]]);
		await runInDurableObject(object, (instance) => instance.setRecoverAfter(0));
		await runDurableObjectAlarm(object);
		await runInDurableObject(object, (instance) => {
			expect(uuidsOf(instance.ingested)).toEqual([["w1"], ["w2"]]);
		});
		expect(await rowsIn(object)).toEqual([]);
	});

	it("keeps a later row behind a Worker's row still within its time", async () => {
		const object = fresh();
		await runInDurableObject(object, (instance) => instance.setRecoverAfter(60_000));
		await object.accept(batch([event("w1")]), "worker");
		await object.accept(batch([event("o2")]));
		await runDurableObjectAlarm(object);
		await runInDurableObject(object, (instance) => {
			expect(instance.ingested).toEqual([]);
		});
		expect(await rowsIn(object)).toEqual([["w1"], ["o2"]]);
	});
});
