/**
 * Erasing a person from the objects that hold them, on real Durable Objects.
 *
 * The person is made the way a real one is — events through the ingest
 * pipeline, an anonymous visit and then an identify that merges it — because
 * what erasure has to get right is exactly the spread a merge leaves: the
 * survivor's object, the anonymous id's object with its home, and the ids the
 * tables know the events by.
 */

import { runDurableObjectAlarm } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { type IngestDeps, ingest, personIdFor } from "@plovent/ingest";
import {
	CachedEngine,
	epochCache,
	MemoryQueryCache,
	type QueryEngine,
	type QueryPlan,
} from "@plovent/query";
import { personKeyFor } from "@plovent/schema";
import type { WireEvent } from "@plovent/wire-posthog";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { personCell } from "./pool.ts";
import {
	erasePerson,
	erasureStatus,
	handleErasure,
	REHIDE_AFTER_MS,
	REHIDE_SLACK_MS,
	rehideTick,
	requestErasure,
} from "./erase.ts";
import { ErasedGate, erasedKey } from "./erased.ts";
import { erasureEpoch } from "./epoch.ts";
import { type ErasedPage, IN_FLIGHT_MS } from "./queue.ts";
import { __clearLocalCache, DOPersonResolver } from "./resolver.ts";
import { memoryCache } from "../test/cache.ts";

const TOKEN = "phc_erasure";
const SECRET = "erasure_secret_token";
let project = "";
let n = 0;

beforeEach(() => {
	project = `erase${n++}x${Math.floor(Math.random() * 1e9)}`;
	__clearLocalCache();
});

function event(
	name: string,
	distinctId: string,
	properties: Record<string, unknown> = {},
): WireEvent {
	return {
		event: name,
		distinct_id: distinctId,
		properties,
		uuid: crypto.randomUUID(),
		timestamp: "2026-09-22T12:00:00.000Z",
	};
}

async function capture(...events: WireEvent[]): Promise<void> {
	const deps: IngestDeps = {
		tenants: {
			byToken: async (token) =>
				token === TOKEN ? { project_id: project, enabled: true, quota: null } : null,
		},
		people: new DOPersonResolver({ namespace: env.PERSON, waitUntil: () => {} }),
		sink: { emit: async () => {} },
		meter: { record: () => {} },
		clock: { now: () => Date.parse("2026-09-22T12:00:01.000Z") },
	};
	await ingest({ token: TOKEN, events, sent_at: null, bytes: 256 }, deps);
}

/** An anonymous visit, then an identify that merges it into the user. */
async function identified(): Promise<{ anon: string; user: string }> {
	await capture(event("$pageview", "anon-1", { $set: { plan: "free" } }));
	await capture(
		event("$identify", "user-1", { $anon_distinct_id: "anon-1", $set: { email: "a@example.com" } }),
	);
	return { anon: "anon-1", user: "user-1" };
}

const described = async (distinctId: string) =>
	personCell(env.PERSON, project, await personIdFor(project, distinctId)).describe();

describe("erasePerson", () => {
	it("erases the person and every object that points at them, from any of their ids", async () => {
		const { anon, user } = await identified();
		// Before: the person born on the anonymous id survived the identify and
		// holds both ids; the user's own object holds only a home pointing there.
		const survivor = await described(anon);
		expect(survivor.person?.distinct_ids.sort()).toEqual([anon, user]);
		expect((await described(user)).home?.person_id).toBe(await personIdFor(project, anon));

		const erasure = await erasePerson(env.PERSON, project, anon);

		expect(erasure.distinct_ids).toEqual([anon, user]);
		expect(erasure.objects_erased).toBeGreaterThanOrEqual(2);
		for (const id of [anon, user]) {
			const after = await described(id);
			expect(after.home).toBeNull();
			expect(after.person).toBeNull();
			expect(after.pending_overrides).toEqual([]);
		}
	});

	it("names every id the tables may know the person's events by", async () => {
		const { anon, user } = await identified();
		const erasure = await erasePerson(env.PERSON, project, user);
		// The survivor, and the id each distinct id had alone — which an event
		// sent before the merge carries.
		const expected = [await personIdFor(project, anon), await personIdFor(project, user)].sort();
		expect(erasure.person_ids).toEqual(expected);
		expect(erasure.person_keys).toEqual(expected.map(personKeyFor));
		expect(expected).toContain(erasure.person_id);
	});

	it("leaves objects that work as new, so a later event is a new person", async () => {
		const { user } = await identified();
		await erasePerson(env.PERSON, project, user);

		await capture(event("$pageview", user, { $set: { plan: "pro" } }));
		const after = await described(user);
		expect(after.person?.distinct_ids).toEqual([user]);
		// Nothing of the erased person came back with it.
		expect(after.person?.properties_json).not.toContain("a@example.com");
	});

	it("still names the id of a visitor never given a person, whose events carry it", async () => {
		const erasure = await erasePerson(env.PERSON, project, "never-seen");
		expect(erasure).toMatchObject({ person_id: null, objects_erased: 0 });
		expect(erasure.person_ids).toEqual([await personIdFor(project, "never-seen")]);
	});

	it("forgets the cached person in this isolate", async () => {
		const { user } = await identified();
		const resolver = new DOPersonResolver({ namespace: env.PERSON, waitUntil: () => {} });
		expect(await resolver.lookup(project, user)).not.toBeNull();

		await erasePerson(env.PERSON, project, user);
		const fresh = new DOPersonResolver({ namespace: env.PERSON, waitUntil: () => {} });
		expect(await fresh.lookup(project, user)).toBeNull();
	});
});

describe("requesting an erasure", () => {
	const routeEnv = () => ({ PERSON: env.PERSON, PROJECT_ID: project, ERASURE_TOKEN: SECRET });

	it("still erases without a queue, and says the tables are the operator's to do", async () => {
		const { user } = await identified();
		const body = await requestErasure(routeEnv(), user);
		expect(body.request_id).toBeUndefined();
		expect(String(body.next)).toContain("not queued");
	});

	it("refuses, touching nothing, a person of more objects than it wipes where nothing queues", async () => {
		const { user } = await identified();
		const body = await requestErasure(routeEnv(), user, { wipe: 1 });
		expect(body).toEqual({ refused: expect.stringContaining("needs ERASURE_QUEUE bound") });
		expect((await described(user)).home).not.toBeNull();
		expect((await described("anon-1")).person).not.toBeNull();
	});

	it("erases, and says what to erase from the tables next", async () => {
		const { user } = await identified();
		const body = await requestErasure(routeEnv(), user);
		expect(body.distinct_ids).toEqual(["anon-1", "user-1"]);
		expect(String(body.next)).toContain("scripts/erase.py");
		for (const id of body.person_ids as string[]) expect(String(body.next)).toContain(id);
		expect((await described(user)).person).toBeNull();
	});

	it("forgets them in error tracking by every distinct id, the anonymous one the Worker's spans name among them", async () => {
		const { user } = await identified();
		const asked: Array<[string, string[]]> = [];
		const body = await requestErasure(routeEnv(), user, {
			issues: async (projectId, distinctIds) => {
				asked.push([projectId, distinctIds]);
				return { cloudflare_occurrences: 2, activity: 1, thresholds: 0 };
			},
		});
		expect(asked).toEqual([[project, ["anon-1", "user-1"]]]);
		expect(body.issues).toEqual({ cloudflare_occurrences: 2, activity: 1, thresholds: 0 });
	});

	it("still erases where error tracking cannot forget them, having tried twice, and says what stays", async () => {
		const { user } = await identified();
		let tries = 0;
		const body = await requestErasure(routeEnv(), user, {
			issues: async () => {
				tries++;
				throw new Error("the issues object is down for a@example.com");
			},
		});
		expect(tries).toBe(2);
		expect(body.issues).toEqual({ error: expect.stringContaining("expire within 30 days") });
		expect(JSON.stringify(body)).not.toContain("a@example.com");
		expect((await described(user)).person).toBeNull();
	});

	it("takes them out of the batches the ingest queue gave up on, by every distinct id", async () => {
		const { user } = await identified();
		const asked: Array<[string, string[]]> = [];
		const body = await requestErasure(routeEnv(), user, {
			deadLetters: async (projectId, distinctIds) => {
				asked.push([projectId, distinctIds]);
				return { batches_changed: 1, batches_deleted: 0, events_removed: 3 };
			},
		});
		expect(asked).toEqual([[project, ["anon-1", "user-1"]]]);
		expect(body.dead_letters).toEqual({
			batches_changed: 1,
			batches_deleted: 0,
			events_removed: 3,
		});
	});

	it("still erases where the dead batches can't be changed, saying to erase again", async () => {
		const { user } = await identified();
		const body = await requestErasure(routeEnv(), user, {
			deadLetters: async () => {
				throw new Error("R2 down");
			},
		});
		expect(body.dead_letters).toEqual({
			error: expect.stringContaining("erase this person again"),
		});
		expect((await described(user)).person).toBeNull();
	});

	it("forgets the emails they set for conversions' email match, by every distinct id (API.md §5.61)", async () => {
		const { user } = await identified();
		const asked: Array<[string, string[]]> = [];
		const body = await requestErasure(routeEnv(), user, {
			matches: async (projectId, distinctIds) => {
				asked.push([projectId, distinctIds]);
				return 1;
			},
		});
		expect(asked).toEqual([[project, ["anon-1", "user-1"]]]);
		expect(body.email_matches).toBe(1);
		let tries = 0;
		const failing = await identified();
		const still = await requestErasure(routeEnv(), failing.user, {
			matches: async () => {
				tries++;
				throw new Error("the conversions objects are down");
			},
		});
		expect(tries).toBe(2);
		expect(still.email_matches).toEqual({ error: expect.stringContaining("email matches") });
		expect((await described(failing.user)).person).toBeNull();
	});

	it("deletes what they wrote in the site's forms, by every distinct id (API.md §5.65)", async () => {
		const { user } = await identified();
		const asked: Array<[string, string[]]> = [];
		const body = await requestErasure(routeEnv(), user, {
			forms: async (projectId, distinctIds) => {
				asked.push([projectId, distinctIds]);
				return 2;
			},
		});
		expect(asked).toEqual([[project, ["anon-1", "user-1"]]]);
		expect(body.form_submissions).toBe(2);
		let tries = 0;
		const failing = await identified();
		const still = await requestErasure(routeEnv(), failing.user, {
			forms: async () => {
				tries++;
				throw new Error("the forms object is down");
			},
		});
		expect(tries).toBe(2);
		expect(still.form_submissions).toEqual({ error: expect.stringContaining("form submissions") });
		expect((await described(failing.user)).person).toBeNull();
	});
});

describe("the batch's report-back paths", () => {
	const claim = (token = SECRET, method = "POST") =>
		new Request("https://example.com/_plovent/erase/claim", {
			method,
			headers: { authorization: `Bearer ${token}` },
		});
	const withQueue = () => ({
		PERSON: env.PERSON,
		PROJECT_ID: project,
		ERASURE_TOKEN: SECRET,
		ERASURE_QUEUE: env.ERASURE_QUEUE,
	});

	it("do not exist without their own token, or without a queue", async () => {
		expect(
			(await handleErasure(claim(), { ...withQueue(), ERASURE_TOKEN: undefined }))?.status,
		).toBe(404);
		const bare = { PERSON: env.PERSON, PROJECT_ID: project, ERASURE_TOKEN: SECRET };
		expect((await handleErasure(claim(), bare))?.status).toBe(404);
	});

	it("refuse any other token, including one of the right length", async () => {
		const near = `${SECRET.slice(0, -1)}${SECRET.at(-1) === "x" ? "y" : "x"}`;
		for (const token of ["wrong", near, "phc_public"]) {
			expect((await handleErasure(claim(token), withQueue()))?.status).toBe(401);
		}
	});

	it("take POST only", async () => {
		expect((await handleErasure(claim(SECRET, "GET"), withQueue()))?.status).toBe(405);
	});

	it("leave every other path alone, the ones that moved to the API included", async () => {
		for (const path of [
			"/batch/",
			"/_plovent/erase",
			"/_plovent/erase/run",
			"/_plovent/erase/ids/",
		]) {
			const other = new Request(`https://example.com${path}`, { method: "POST", body: "{}" });
			expect(await handleErasure(other, withQueue()), path).toBeNull();
		}
	});
});

describe("the queue of erasures owed to the tables", () => {
	let clock = Date.parse("2026-09-23T00:00:00.000Z");
	const HOUR = 3_600_000;
	const call = async (path: "/claim" | "/ids" | "/done" | "/release", init: RequestInit = {}) => {
		const response = await handleErasure(
			new Request(`https://example.com/_plovent/erase${path}`, {
				...init,
				headers: { authorization: `Bearer ${SECRET}`, "content-type": "application/json" },
			}),
			queueEnv(),
			{ now: () => clock },
		);
		return { status: response?.status, body: (await response?.json()) as Record<string, unknown> };
	};
	// A queue per test: the object is named per project here, as nothing else
	// would keep tests from seeing each other's requests.
	let queueName = "";
	const queueEnv = () => ({
		PERSON: env.PERSON,
		PROJECT_ID: project,
		ERASURE_TOKEN: SECRET,
		ERASURE_QUEUE: {
			idFromName: () => env.ERASURE_QUEUE.idFromName(queueName),
			get: (id: DurableObjectId) => env.ERASURE_QUEUE.get(id),
		} as unknown as DurableObjectNamespace<import("./queue.ts").ErasureDO>,
	});
	beforeEach(() => {
		queueName = `queue-${project}`;
		clock = Date.parse("2026-09-23T00:00:00.000Z");
	});

	const erase = (distinctId: string) =>
		requestErasure(queueEnv(), distinctId, { now: () => clock });
	const status = () => erasureStatus(queueEnv(), clock);
	/** Until the events in flight at an erasure have landed. */
	const landed = () => {
		clock += IN_FLIGHT_MS;
	};

	it("asks for its second hiding once what was in flight has landed, and erases whether or not it can", async () => {
		const { user } = await identified();
		const asked: number[] = [];
		const body = await requestErasure(queueEnv(), user, {
			now: () => clock,
			scheduleRehide: async (afterMs) => {
				asked.push(afterMs);
			},
		});
		expect(body.request_id).toEqual(expect.any(String));
		// Due by the time it runs: past the in-flight window, as `dueForRehide` asks.
		expect(asked).toEqual([REHIDE_AFTER_MS + REHIDE_SLACK_MS]);
		expect(asked[0]).toBeGreaterThan(IN_FLIGHT_MS);

		const again = await identified();
		const refused = await requestErasure(queueEnv(), again.user, {
			now: () => clock,
			scheduleRehide: async () => {
				throw new Error("the queue refused the message");
			},
		});
		// The hourly pass hides it all the same: the erasure itself is whole.
		expect(refused.request_id).toEqual(expect.any(String));
		expect((await described(again.user)).person).toBeNull();
	});

	it("asks for no second hiding where nothing was queued to hide again", async () => {
		const { user } = await identified();
		const asked: number[] = [];
		const unqueued = { PERSON: env.PERSON, PROJECT_ID: project, ERASURE_TOKEN: SECRET };
		await requestErasure(unqueued, user, {
			scheduleRehide: async (afterMs) => {
				asked.push(afterMs);
			},
		});
		expect(asked).toEqual([]);
	});

	it("queues each erasure for the tables, and says so", async () => {
		const { user } = await identified();
		const body = await erase(user);
		expect(body.request_id).toEqual(expect.any(String));
		expect(String(body.next)).toContain("queued");
		expect(await status()).toMatchObject({ pending: 1, claimed: 0, oldest_pending_at: clock });
	});

	/** Every page of a batch's person ids, as the daily job asks for them. */
	const idsOf = async (batch: unknown) => {
		const ids: string[] = [];
		let after: unknown = null;
		do {
			const page = await call("/ids", { method: "POST", body: JSON.stringify({ batch, after }) });
			ids.push(...(page.body.person_ids as string[]));
			after = page.body.next;
		} while (after);
		return ids;
	};

	it("hands a batch every outstanding request, with the ids the tables know them by", async () => {
		const { user } = await identified();
		const erased = await erase(user);
		const visitor = await erase("personless-visitor");

		landed();
		const { body } = await call("/claim", { method: "POST" });
		const requests = body.requests as Array<{ id: string; person_ids: number }>;
		const held = Object.fromEntries(requests.map((r) => [r.id, r.person_ids]));
		expect(held).toEqual({ [String(erased.request_id)]: 2, [String(visitor.request_id)]: 1 });
		// Their ids come a page at a time, under the name the claim gave the batch.
		const ids = [...(erased.person_ids as string[]), ...(visitor.person_ids as string[])];
		expect((await idsOf(body.batch)).sort()).toEqual(ids.sort());
	});

	it("pages a batch's ids only for its own name, and refuses a page asked for otherwise", async () => {
		await erase("someone");
		landed();
		const { body } = await call("/claim", { method: "POST" });
		expect(await idsOf(crypto.randomUUID())).toEqual([]);
		for (const asked of [{}, { batch: 7 }, { batch: body.batch, after: { request: "r" } }]) {
			const refused = await call("/ids", { method: "POST", body: JSON.stringify(asked) });
			expect(refused.status, JSON.stringify(asked)).toBe(400);
		}
		expect(await idsOf(body.batch)).toHaveLength(1);
	});

	it("waits for the events in flight at an erasure to land before handing it out", async () => {
		await erase("someone");
		// Sent before the erasure, still in Pipelines: a batch now would be done
		// before they landed, and nothing would hide or erase them.
		clock += IN_FLIGHT_MS - 1;
		expect(((await call("/claim", { method: "POST" })).body.requests as unknown[]).length).toBe(0);
		clock += 1;
		expect(((await call("/claim", { method: "POST" })).body.requests as unknown[]).length).toBe(1);
	});

	it("does not hand the same request to a second batch while the first holds it", async () => {
		await erase("someone");
		landed();
		expect(((await call("/claim", { method: "POST" })).body.requests as unknown[]).length).toBe(1);
		expect(((await call("/claim", { method: "POST" })).body.requests as unknown[]).length).toBe(0);
		// A batch that died is not waited on for ever.
		clock += 7 * HOUR;
		expect(((await call("/claim", { method: "POST" })).body.requests as unknown[]).length).toBe(1);
	});

	it("keeps what a batch did and forgets whom it did it to", async () => {
		await erase("someone");
		landed();
		const claimed = (await call("/claim", { method: "POST" })).body.requests as Array<{
			id: string;
		}>;
		const ids = claimed.map((r) => r.id);
		const report = { events: 27, overrides: 1, persons: 1, rewritten_bytes: 54_250_731 };

		const done = await call("/done", { method: "POST", body: JSON.stringify({ ids, report }) });
		expect(done.body).toEqual({ completed: 1 });
		// Twice is harmless.
		expect(
			(await call("/done", { method: "POST", body: JSON.stringify({ ids, report }) })).body,
		).toEqual({ completed: 0 });

		const summary = await status();
		expect(summary?.pending).toBe(0);
		expect(summary?.recent).toEqual([expect.objectContaining({ id: ids[0], report })]);
		// Nothing left to claim, and nothing in the summary names anyone.
		expect(((await call("/claim", { method: "POST" })).body.requests as unknown[]).length).toBe(0);
		expect(JSON.stringify(summary)).not.toMatch(/person_ids/);
	});

	it("refuses a report that names someone", async () => {
		await erase("someone");
		landed();
		const { body } = await call("/claim", { method: "POST" });
		const claimed = body.requests as Array<{ id: string }>;
		const leaky = { erased: await idsOf(body.batch) };
		const { status: code } = await call("/done", {
			method: "POST",
			body: JSON.stringify({ ids: claimed.map((r) => r.id), report: leaky }),
		});
		expect(code).toBe(400);
	});

	it("records first, wipes the person's own object at once, and the rest from the queue's alarm", async () => {
		const { anon, user } = await identified();
		const body = await requestErasure(queueEnv(), user, { now: () => clock, wipe: 1 });
		const own = await personIdFor(project, anon);
		expect(body).toMatchObject({ person_id: own, objects_erased: 1, objects_left: 1 });
		// Their own object, with their properties, at once; the user's home waits for the alarm.
		expect((await described(anon)).person).toBeNull();
		expect((await described(user)).home?.person_id).toBe(own);
		const id = body.request_id as string;
		expect((await status())?.wiping).toEqual([{ id, requested_at: clock, objects: 2, wiped: 1 }]);
		// No batch takes it while it is being wiped.
		landed();
		expect(((await call("/claim", { method: "POST" })).body.requests as unknown[]).length).toBe(0);

		expect(await runDurableObjectAlarm(env.ERASURE_QUEUE.getByName(queueName))).toBe(true);
		expect((await described(user)).home).toBeNull();
		expect((await status())?.wiping).toEqual([]);
		const { body: claimed } = await call("/claim", { method: "POST" });
		// And what it reaches: what arrived by the in-flight window after it was asked for.
		expect(claimed.requests).toEqual([
			{ id, requested_at: clock - IN_FLIGHT_MS, arrived_by: clock, person_ids: 2 },
		]);
	});

	it("says nothing is owed where no queue is bound", async () => {
		expect(await erasureStatus({}, clock)).toBeNull();
	});

	const claimed = async (body?: unknown) =>
		(
			await call("/claim", {
				method: "POST",
				...(body === undefined ? {} : { body: JSON.stringify(body) }),
			})
		).body.requests as unknown[];

	it("keeps each request as its project's: a status and a claim for some see only theirs", async () => {
		const other = `${project}-other`;
		await erase("someone");
		await requestErasure({ ...queueEnv(), PROJECT_ID: other }, "someone-else", {
			now: () => clock,
		});
		expect(await status()).toMatchObject({ pending: 2 });
		expect(await erasureStatus(queueEnv(), clock, [project])).toMatchObject({ pending: 1 });
		expect(await erasureStatus(queueEnv(), clock, [other, "nobody"])).toMatchObject({
			pending: 1,
		});
		expect(await erasureStatus(queueEnv(), clock, [])).toMatchObject({
			pending: 0,
			oldest_pending_at: null,
		});
		landed();
		// A run for one project takes its request alone; the other's waits for its own, or everyone's.
		expect(await claimed({ projects: [project] })).toHaveLength(1);
		expect(await claimed({ projects: [project] })).toHaveLength(0);
		expect(await claimed({})).toHaveLength(1);
		const refused = await call("/claim", {
			method: "POST",
			body: JSON.stringify({ projects: "all" }),
		});
		expect(refused.status).toBe(400);
	});

	it("shows and hands a request from before projects were kept only to every project's", async () => {
		const queue = env.ERASURE_QUEUE.getByName(queueName);
		const person = await personIdFor(project, "someone");
		const id = await queue.enqueue([person], clock);
		await queue.wiped(id, [person]);
		expect(await erasureStatus(queueEnv(), clock, [project])).toMatchObject({ pending: 0 });
		expect(await status()).toMatchObject({ pending: 1 });
		landed();
		expect(await claimed({ projects: [project] })).toHaveLength(0);
		expect(await claimed()).toEqual([
			{ id, requested_at: clock - IN_FLIGHT_MS, arrived_by: clock, person_ids: 1 },
		]);
	});

	it("gives a failed batch's claim back, for the next run to take at once", async () => {
		await erase("someone");
		landed();
		const { body } = await call("/claim", { method: "POST" });
		expect(body.requests as unknown[]).toHaveLength(1);
		// Held: a second run would wait out the lease, six hours.
		expect(await claimed()).toHaveLength(0);
		const back = (batch: unknown) =>
			call("/release", { method: "POST", body: JSON.stringify({ batch }) });
		expect((await back(body.batch)).body).toEqual({ released: 1 });
		expect(await status()).toMatchObject({ pending: 1, claimed: 0 });
		expect(await claimed()).toHaveLength(1);
		// The old batch's name gives back nothing now the new batch holds it; no name is refused.
		expect((await back(body.batch)).body).toEqual({ released: 0 });
		expect((await call("/release", { method: "POST", body: "{}" })).status).toBe(400);
	});
});

describe("an erasure behind the ingest queue", () => {
	const DAY = 86_400_000;
	let queueName = "";
	let now = 0;
	const queueEnv = () => ({
		PERSON: env.PERSON,
		PROJECT_ID: project,
		ERASURE_QUEUE: {
			idFromName: () => env.ERASURE_QUEUE.idFromName(queueName),
			get: (id: DurableObjectId) => env.ERASURE_QUEUE.get(id),
		} as unknown as DurableObjectNamespace<import("./queue.ts").ErasureDO>,
	});
	const queue = () => env.ERASURE_QUEUE.get(env.ERASURE_QUEUE.idFromName(queueName));
	beforeEach(() => {
		queueName = `queue-${project}`;
		// The real clock: the queue's alarm deletes marks that have lapsed by it.
		now = Date.now();
	});

	/** Ingest of these events, captured at `capturedAt`, through the gate. */
	async function ingestAt(capturedAt: number, gate: ErasedGate, ...events: WireEvent[]) {
		const emitted: string[] = [];
		const deps: IngestDeps = {
			tenants: {
				byToken: async (token) =>
					token === TOKEN ? { project_id: project, enabled: true, quota: null } : null,
			},
			people: new DOPersonResolver({ namespace: env.PERSON, waitUntil: () => {} }),
			sink: { emit: async (stored) => void emitted.push(...stored.map((e) => e.event)) },
			meter: { record: () => {} },
			clock: { now: () => capturedAt },
			erased: gate,
		};
		await ingest({ token: TOKEN, events, sent_at: null, bytes: 256 }, deps);
		return emitted;
	}

	it("marks every id erased before it wipes, so a batch from before is dropped and one after is a new person", async () => {
		const { anon, user } = await identified();
		await requestErasure(queueEnv(), user, { now: () => now, erasedFor: 7 * DAY });
		const gate = new ErasedGate(queue, () => now);
		// Captured before the erasure, ingested after: nothing of theirs made again.
		__clearLocalCache();
		expect(
			await ingestAt(now - 1, gate, event("$pageview", anon, { $set: { plan: "pro" } })),
		).toEqual([]);
		expect((await described(user)).person).toBeNull();
		expect((await described(anon)).person).toBeNull();
		// Captured after: a new person, as PostHog treats a deleted person's ids.
		expect(await ingestAt(now + 1, gate, event("$pageview", anon))).toEqual(["$pageview"]);
		expect((await described(anon)).person).not.toBeNull();
		// Kept as hashes, never the ids, and only as long as asked.
		const page = (await queue().erasedAfter(0, now)) as ErasedPage;
		expect(page.marks.map((mark) => mark.until)).toEqual([now + 7 * DAY, now + 7 * DAY]);
		expect(page.marks.map((mark) => mark.key).sort()).toEqual(
			(await Promise.all([anon, user].map((id) => erasedKey(project, id)))).sort(),
		);
		// No batch takes it before its second wipe.
		expect((await queue().claim(now + IN_FLIGHT_MS)).requests).toEqual([]);
	});

	it("leaves the same visitor's new person whole once they are back: nothing after reaches what they sent since", async () => {
		const HOUR = 3_600_000;
		const { anon, user } = await identified();
		const reaches: Array<number | undefined> = [];
		const hide: NonNullable<Parameters<typeof requestErasure>[2]>["hide"] = async (
			_ids,
			_allowance,
			_visitor,
			arrivedBy,
		) => {
			reaches.push(arrivedBy);
			return {};
		};
		await requestErasure(queueEnv(), user, { now: () => now, hide });
		// Back an hour on, under the same ids: a new person, with the person id the old one had.
		__clearLocalCache();
		const gate = new ErasedGate(queue, () => now + HOUR);
		expect(
			await ingestAt(now + HOUR, gate, event("$pageview", anon, { $set: { plan: "new" } })),
		).toEqual(["$pageview"]);
		const back = await described(anon);
		expect(back.person).not.toBeNull();
		// The second hiding, the batch's claim and its report, each told what the erasure
		// reaches: what arrived by ten minutes after it was asked for, and nothing they sent since.
		expect(await rehideTick(queueEnv(), hide, now + 2 * HOUR)).toBe(1);
		expect(reaches).toEqual([undefined, now + IN_FLIGHT_MS]);
		const claim = await queue().claim(now + 3 * HOUR);
		expect(claim.requests.map((request) => request.arrived_by)).toEqual([now + IN_FLIGHT_MS]);
		expect(
			await queue().complete(
				claim.requests.map((request) => request.id),
				"{}",
				now + 3 * HOUR,
			),
		).toBe(1);
		// And nothing wipes their cell again: not the queue's alarm, nor the request's being done.
		await runDurableObjectAlarm(queue());
		expect(await described(anon)).toEqual(back);
	});

	it("marks nothing, and wipes once, where capture isn't behind a queue", async () => {
		const { user } = await identified();
		await requestErasure(queueEnv(), user, { now: () => now });
		expect(((await queue().erasedAfter(0, now)) as ErasedPage).marks).toEqual([]);
		expect((await queue().claim(now + IN_FLIGHT_MS)).requests).toHaveLength(1);
	});
});

describe("the answers a location kept before an erasure", () => {
	// Each is keyed by the project's erasure epoch (`epoch.ts`), so what has
	// to hold is that the epoch moves, and when: an answer kept under one from
	// before is never read again.
	let queueName = "";
	let now = 0;
	const namespace = (stub: () => unknown) =>
		({
			idFromName: () => env.ERASURE_QUEUE.idFromName(queueName),
			get: stub,
		}) as unknown as DurableObjectNamespace<import("./queue.ts").ErasureDO>;
	const queue = () => env.ERASURE_QUEUE.get(env.ERASURE_QUEUE.idFromName(queueName));
	const queueEnv = () => ({
		PERSON: env.PERSON,
		PROJECT_ID: project,
		ERASURE_QUEUE: namespace(queue),
	});
	beforeEach(() => {
		queueName = `queue-${project}`;
		now = Date.now();
	});

	it("are asked of the engine again: a count kept a moment before does not outlive the person in it", async () => {
		const { user } = await identified();
		const cache = memoryCache();
		// A location's kept answers, keyed as the API keys them: by the question, and the epoch.
		const answers = new MemoryQueryCache();
		const epoch = erasureEpoch(project, { cache, source: queue });
		// The tables, as far as this goes: two people until the hiding is committed, then one.
		let hidden = false;
		let asked = 0;
		const engine: QueryEngine = {
			run: async () => {
				asked++;
				return { rows: [{ people: hidden ? 1 : 2 }] };
			},
		};
		// A window long settled: an answer the cache keeps for its hour.
		const plan: QueryPlan = {
			sql: "SELECT count(DISTINCT person_key) AS people FROM events WHERE timestamp < TIMESTAMP '2026-01-01 00:00:00.000'",
			reads: [],
			tables: [],
			source: "raw",
		};
		const ask = () => new CachedEngine(engine, epochCache(answers, epoch)).run(plan);

		expect(await ask()).toMatchObject({ cached: false, rows: [{ people: 2 }] });
		expect(await ask()).toMatchObject({ cached: true, rows: [{ people: 2 }] });
		expect(asked).toBe(1);

		await requestErasure(queueEnv(), user, {
			now: () => now,
			cache,
			hide: async () => {
				hidden = true;
				return {};
			},
		});

		// The same question, the same SQL, the same location, a moment on: not the answer kept.
		expect(await ask()).toMatchObject({ cached: false, rows: [{ people: 1 }] });
		expect(asked).toBe(2);
		expect(await ask()).toMatchObject({ cached: true, rows: [{ people: 1 }] });
	});

	it("are out of reach once its hiding is committed: here at once, anywhere once the epoch is read", async () => {
		const { user } = await identified();
		const cache = memoryCache();
		const read = erasureEpoch(project, { cache, source: queue });
		// What this location keys its answers by, read a moment before the erasure.
		expect(await read()).toBe("0");
		// And what a question asked while the tables are still being hidden is keyed by.
		let during = -1;
		const hide = async () => {
			during = await queue().epochOf(project);
			return {};
		};

		await requestErasure(queueEnv(), user, { now: () => now, hide, cache });

		// Moved as the request was recorded, before anything was touched; and again past the
		// hiding, so what was computed while the tables still showed them is left behind too.
		const after = await queue().epochOf(project);
		expect(during).toBe(now);
		expect(after).toBeGreaterThan(during);
		// Here, the copy read a moment ago is replaced: the next question reads the move.
		expect(await read()).toBe(String(after));
		// A location that has no copy yet reads it from the object.
		expect(await erasureEpoch(project, { cache: memoryCache(), source: queue })()).toBe(
			String(after),
		);
	});

	it("are left behind again by the second hiding, and by the batch", async () => {
		const { user } = await identified();
		const cache = memoryCache();
		const hide = async () => ({});
		await requestErasure(queueEnv(), user, { now: () => now, hide });
		const hidden = await queue().epochOf(project);

		// What landed since is hidden an hour's cron later: an answer kept between the two may hold it.
		expect(await rehideTick(queueEnv(), hide, now + IN_FLIGHT_MS, { cache })).toBe(1);
		const again = await queue().epochOf(project);
		expect(again).toBe(now + IN_FLIGHT_MS);
		expect(again).toBeGreaterThan(hidden);
		expect(await erasureEpoch(project, { cache, source: queue })()).toBe(String(again));

		// And the batch takes out of the files what no hiding reached.
		const done = now + 2 * IN_FLIGHT_MS;
		const claim = await queue().claim(done);
		expect(
			await queue().complete(
				claim.requests.map((request) => request.id),
				"{}",
				done,
			),
		).toBe(1);
		expect(await queue().epochOf(project)).toBe(done);
	});

	it("are out of reach in the location that took it where no queue keeps an epoch", async () => {
		const { user } = await identified();
		const cache = memoryCache();
		const read = erasureEpoch(project, { cache });
		const before = await read();
		expect(before).toMatch(/^m-/);
		await requestErasure({ PERSON: env.PERSON, PROJECT_ID: project }, user, { cache });
		const after = await read();
		expect(after).toMatch(/^m-/);
		expect(after).not.toBe(before);
	});

	it("still erases where the epoch cannot be moved, and drops the copy here for the object to answer", async () => {
		const { user } = await identified();
		const cache = memoryCache();
		const read = erasureEpoch(project, { cache, source: queue });
		expect(await read()).toBe("0");
		// The object takes the request and then cannot be asked to move its epoch.
		const overloaded = () =>
			new Proxy(queue(), {
				get(stub, name) {
					if (name === "moveEpoch")
						return async () => {
							throw new Error("the object is overloaded");
						};
					const value = Reflect.get(stub, name) as unknown;
					if (typeof value !== "function" || typeof name !== "string" || name === "then")
						return value;
					// Called by name: a stub's methods are RPC, and know no `apply`.
					return (...args: unknown[]) =>
						(stub as unknown as Record<string, (...a: unknown[]) => unknown>)[name]?.(...args);
				},
			});
		const error = vi.spyOn(console, "error").mockImplementation(() => {});
		const body = await requestErasure(
			{ PERSON: env.PERSON, PROJECT_ID: project, ERASURE_QUEUE: namespace(overloaded) },
			user,
			{ now: () => now, cache },
		);
		expect(error).toHaveBeenCalledWith("erasure epoch not moved", "Error");
		error.mockRestore();
		expect(body.request_id).toEqual(expect.any(String));
		expect((await described(user)).person).toBeNull();
		// The move its recording made is what the next question here reads.
		expect(await read()).toBe(String(now));
	});
});
