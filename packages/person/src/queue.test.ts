/**
 * The erasure queue's lists and its schema, on the real object in workerd,
 * its SQL held to Cloudflare's limits (`SQL_LIMITS_STRICT`): a statement
 * binding a value past the hundredth is refused here as Cloudflare refuses
 * it, so each list is written in parts at the edge of what one takes.
 */

import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
	ERASURE_PAGE,
	type ErasureCursor,
	type ErasureDO,
	type ErasurePage,
	type ErasureSummary,
	type ErasedPage,
	IN_FLIGHT_MS,
	MIGRATIONS,
	migrate,
	type QueueMigration,
	tombstoneDays,
	tombstoneHashes,
	type TombstonePage,
	visitorKeyFor,
	WIPE_GRACE_MS,
	WIPE_PAGE,
} from "./queue.ts";
import { SUBREQUESTS } from "./subrequests.ts";
import type { CountedErasureDO } from "../test/worker.ts";

const NOW = Date.parse("2026-10-07T12:00:00Z");
const HOUR = 3_600_000;
const LATER = NOW + IN_FLIGHT_MS;

let queue: DurableObjectStub<ErasureDO>;

beforeEach(() => {
	queue = env.ERASURE_QUEUE.getByName(`queue-${crypto.randomUUID()}`);
});

/**
 * The queue's counts, as `GET /v0/erasures` reads them. A report is
 * `unknown`, which RPC's types cannot carry, so the stub's own type for
 * the call is `never`.
 */
const summary = (now: number) => queue.summary(now) as Promise<ErasureSummary>;

/** Person ids as the route sends them: UUIDs, here in the order they sort in. */
const people = (n: number, from = 0) =>
	Array.from(
		{ length: n },
		(_, i) => `00000000-0000-4000-8000-${(from + i).toString(16).padStart(12, "0")}`,
	);
const hours = (n: number, from = 0) =>
	Array.from({ length: n }, (_, i) => Date.parse("2013-01-01T00:00:00Z") + (from + i) * HOUR);

/** Every page of a list, and how many it took. */
async function all<T extends string | number>(
	read: (after: ErasureCursor | null) => Promise<ErasurePage<T>>,
): Promise<{ values: T[]; pages: number }> {
	const values: T[] = [];
	let pages = 0;
	let after: ErasureCursor | null = null;
	do {
		const page: ErasurePage<T> = await read(after);
		pages++;
		values.push(...page.values);
		after = page.next;
	} while (after);
	return { values, pages };
}

describe("a request's lists", () => {
	it("are held to Cloudflare's limits here", () => {
		expect(env.SQL_LIMITS_STRICT).toBe("true");
	});

	// 99 values and the request fill a statement; 100 take two. One value too
	// many in a part is a statement Cloudflare refuses, and these fail.
	for (const n of [1, 99, 100, 198, 199, 2 * ERASURE_PAGE + 1]) {
		it(`keeps ${n} of each whole, written in parts and read in pages`, async () => {
			const id = await queue.enqueue(people(n), NOW, hours(n));
			const ids = await all((after) => queue.idsOf([id], after));
			expect(ids.values).toEqual(people(n));
			expect(ids.pages).toBe(Math.floor(n / ERASURE_PAGE) + 1);
			const kept = await all((after) => queue.hoursOf([id], after));
			expect(kept.values).toEqual(hours(n));
		});
	}

	it("pages to any size asked for, and to no more than a page", async () => {
		const id = await queue.enqueue(people(23), NOW, hours(21));
		for (const limit of [1, 7, 22, 23, 24]) {
			const ids = await all((after) => queue.idsOf([id], after, limit));
			expect(ids.values, `limit ${limit}`).toEqual(people(23));
			// A full page says where it ended; the page after it may be empty.
			expect(ids.pages, `limit ${limit}`).toBe(Math.floor(23 / limit) + 1);
			const kept = await all((after) => queue.hoursOf([id], after, limit));
			expect(kept.values, `limit ${limit}`).toEqual(hours(21));
		}
		const big = await queue.enqueue(people(ERASURE_PAGE + 5), NOW);
		const first = await queue.idsOf([big], null, ERASURE_PAGE * 10);
		expect(first.values).toHaveLength(ERASURE_PAGE);
		expect(first.next).toEqual({ request: big, value: people(1, ERASURE_PAGE - 1)[0] });
	});

	it("adds to an outstanding request each value once, and nothing to one that is done", async () => {
		const id = await queue.enqueue(people(150), NOW, hours(150));
		await queue.addPersonIds(id, people(150, 100));
		await queue.addHours(id, hours(150, 100));
		expect((await all((after) => queue.idsOf([id], after))).values).toEqual(people(250));
		expect((await all((after) => queue.hoursOf([id], after))).values).toEqual(hours(250));

		// Done only once every object is wiped.
		expect(await queue.complete([id], JSON.stringify({ people: 250 }), LATER)).toBe(0);
		expect(await queue.wiped(id, people(250))).toBe(0);
		expect(await queue.complete([id], JSON.stringify({ people: 250 }), LATER)).toBe(1);
		// Done, it forgets whom it was for, and is given nothing more to keep.
		await queue.addPersonIds(id, people(3, 900));
		await queue.addHours(id, hours(3, 900));
		await queue.addHours(crypto.randomUUID(), hours(3));
		expect(await queue.idsOf([id])).toEqual({ values: [], next: null });
		expect(await queue.hoursOf([id])).toEqual({ values: [], next: null });
		await runInDurableObject(queue, (_object, state) => {
			const left = state.storage.sql
				.exec(
					"SELECT (SELECT count(*) FROM erasure_ids) AS ids, (SELECT count(*) FROM erasure_hours) AS hours",
				)
				.one();
			expect(left).toEqual({ ids: 0, hours: 0 });
		});
	});

	it("keeps a request's distinct ids, whatever they are, until it is done, and whose project it is", async () => {
		const ids = Array.from({ length: 250 }, (_, i) => `visitor ${String(i).padStart(3, "0")}`);
		const odd = ["o'brien@example.com", "zoë ✓", ""];
		const id = await queue.enqueue(people(1), NOW, [], "shop");
		await queue.addDistinctIds(id, ids.slice(0, 150));
		// A page sent twice, as a retried call sends it, is kept once.
		await queue.addDistinctIds(id, [...ids.slice(100), ...odd]);
		const kept = await all((after) => queue.distinctIdsOf([id], after, 100));
		expect(kept.values).toEqual([...ids, ...odd].sort());
		expect(await queue.projectOf(id)).toBe("shop");
		expect(await queue.projectOf(await queue.enqueue(people(1, 1), NOW))).toBeNull();
		expect(await queue.projectOf(crypto.randomUUID())).toBeNull();

		await queue.wiped(id, people(1));
		expect(await queue.complete([id], "{}", LATER)).toBe(1);
		// Done, they are forgotten with whom it was for, and none are taken after.
		await queue.addDistinctIds(id, ["late"]);
		expect(await queue.distinctIdsOf([id])).toEqual({ values: [], next: null });
		await runInDurableObject(queue, (_object, state) => {
			expect(
				state.storage.sql.exec("SELECT count(*) AS n FROM erasure_distinct_ids").one(),
			).toEqual({ n: 0 });
		});
	});

	it("hands a batch no more requests than it can report done, the oldest, the rest to the next", async () => {
		const made: string[] = [];
		for (let n = 0; n < 5; n++) {
			const id = await queue.enqueue(people(1, n), NOW + n, hours(1, n));
			await queue.wiped(id, people(1, n));
			made.push(id);
		}
		// A purge of more than a run takes: each claim the oldest left, until none are.
		const first = await queue.claim(LATER + 5, null, 2);
		expect(first.requests.map((r) => r.id)).toEqual(made.slice(0, 2));
		expect((await all((after) => queue.batchIds(first.batch, after))).values).toHaveLength(2);
		const second = await queue.claim(LATER + 5, null, 2);
		expect(second.requests.map((r) => r.id)).toEqual(made.slice(2, 4));
		// The first run's reported, the third takes what is left, and nothing twice.
		expect(await queue.complete(made.slice(0, 2), "{}", LATER + 6)).toBe(2);
		const third = await queue.claim(LATER + 7, null, 2);
		expect(third.requests.map((r) => r.id)).toEqual(made.slice(4));
		expect((await queue.claim(LATER + 8)).requests).toEqual([]);
		expect(await summary(LATER + 8)).toMatchObject({ pending: 3, claimed: 3 });
	});

	it("pages a batch's ids across its requests in order, and only its own", async () => {
		const a = await queue.enqueue(people(3), NOW);
		const b = await queue.enqueue([], NOW);
		const c = await queue.enqueue(people(5, 3), NOW);
		await queue.wiped(a, people(3));
		await queue.wiped(c, people(5, 3));
		const claim = await queue.claim(LATER);
		// After the claim: the next batch's.
		await queue.enqueue(people(2, 50), LATER);
		expect(Object.fromEntries(claim.requests.map((r) => [r.id, r.person_ids]))).toEqual({
			[a]: 3,
			[b]: 0,
			[c]: 5,
		});
		const order = [a, c].sort();
		const expected = order.flatMap((request) => (request === a ? people(3) : people(5, 3)));
		for (const limit of [1, 2, 4, 8, 9]) {
			const ids = await all((after) => queue.batchIds(claim.batch, after, limit));
			expect(ids.values, `limit ${limit}`).toEqual(expected);
		}
		// Each id with whose request it is, for the batch to erase by what that request reaches.
		const labelled = await queue.batchIds(claim.batch, null, 4);
		expect(labelled.requests).toEqual(
			order
				.flatMap((request) => Array.from({ length: request === a ? 3 : 5 }, () => request))
				.slice(0, 4),
		);
		expect(await queue.arrivedByOf([a, c, crypto.randomUUID()])).toEqual({
			[a]: NOW + IN_FLIGHT_MS,
			[c]: NOW + IN_FLIGHT_MS,
		});
		expect(await queue.batchIds(crypto.randomUUID())).toEqual({
			values: [],
			requests: [],
			next: null,
		});
		// A page ended at a request since done goes on from the next.
		const first = await queue.batchIds(claim.batch, null, 1);
		await queue.complete([first.next?.request as string], "{}", LATER);
		const rest = await all((after) => queue.batchIds(claim.batch, after ?? first.next));
		expect(rest.values).toEqual(order[1] === a ? people(3) : people(5, 3));
	});
});

/** The queue's table as the first deployments made it: a request's person ids JSON in its row. */
const FIRST_SHAPE = `
	CREATE TABLE requests (
		id           TEXT PRIMARY KEY,
		requested_at INTEGER NOT NULL,
		-- JSON. Cleared when the tables are done.
		person_ids   TEXT,
		claimed_at   INTEGER,
		completed_at INTEGER,
		report       TEXT
	)`;

/** Columns added to it after, by deployments since: the second hiding's, and the hours as JSON. */
const ADDED_AFTER = [
	"ALTER TABLE requests ADD COLUMN rehidden_at INTEGER",
	"ALTER TABLE requests ADD COLUMN hours TEXT",
];

describe("the queue's schema", () => {
	const columns = (sql: SqlStorage) =>
		sql
			.exec<{ name: string }>("PRAGMA table_info(requests)")
			.toArray()
			.map((c) => c.name);

	it("moves an old-shaped request's lists into rows of their own, intact", async () => {
		// The most the old row held: 40,000 ids and 20,000 hours, 1.84 MB of it.
		const outstanding = { id: crypto.randomUUID(), ids: people(40_000), hours: hours(20_000) };
		const held = { id: crypto.randomUUID(), ids: people(3, 40_000), hours: hours(2, 20_000) };
		const done = crypto.randomUUID();
		await runInDurableObject(queue, (_object, state) => {
			const sql = state.storage.sql;
			sql.exec(FIRST_SHAPE);
			for (const statement of ADDED_AFTER) sql.exec(statement);
			const insert =
				"INSERT INTO requests (id, requested_at, person_ids, claimed_at, completed_at, report, rehidden_at, hours) VALUES (?, ?, ?, ?, ?, ?, ?, ?)";
			sql.exec(
				insert,
				outstanding.id,
				NOW,
				JSON.stringify(outstanding.ids),
				null,
				null,
				null,
				null,
				JSON.stringify(outstanding.hours),
			);
			// Claimed by a batch still within its lease, and hidden again.
			sql.exec(
				insert,
				held.id,
				NOW - HOUR,
				JSON.stringify(held.ids),
				NOW,
				null,
				null,
				NOW - 30 * 60_000,
				JSON.stringify(held.hours),
			);
			// Done: the old queue cleared its ids and kept its hours.
			sql.exec(
				insert,
				done,
				NOW - 2 * HOUR,
				null,
				NOW - HOUR,
				NOW - 10 * 60_000,
				JSON.stringify({ events: 4 }),
				NOW - 90 * 60_000,
				JSON.stringify(hours(5)),
			);
		});

		expect(await summary(NOW)).toEqual({
			pending: 2,
			claimed: 1,
			oldest_pending_at: NOW - HOUR,
			recent: [
				{
					id: done,
					requested_at: NOW - 2 * HOUR,
					completed_at: NOW - 10 * 60_000,
					report: { events: 4 },
				},
			],
			// The old queue was given a person only once their objects were wiped.
			wiping: [],
		});
		for (const request of [outstanding, held]) {
			expect((await all((after) => queue.idsOf([request.id], after))).values).toEqual(request.ids);
			expect((await all((after) => queue.hoursOf([request.id], after))).values).toEqual(
				request.hours,
			);
		}
		expect(await queue.hoursOf([done])).toEqual({ values: [], next: null });
		await runInDurableObject(queue, (_object, state) => {
			const sql = state.storage.sql;
			expect(columns(sql)).toEqual([
				"id",
				"requested_at",
				"claimed_at",
				"completed_at",
				"report",
				"rehidden_at",
				"batch",
				"project",
				"rewipe_at",
			]);
			expect(sql.exec("SELECT version, name FROM migrations ORDER BY version").toArray()).toEqual([
				{ version: 1, name: "requests" },
				{ version: 2, name: "lists" },
				{ version: 3, name: "projects" },
				{ version: 4, name: "erased" },
				{ version: 5, name: "distinct ids" },
				{ version: 6, name: "tombstones" },
				{ version: 7, name: "epochs" },
			]);
			// Made before projects were kept: none, so whose they are is not guessed.
			expect(sql.exec("SELECT count(*) AS n FROM requests WHERE project IS NULL").one()).toEqual({
				n: 3,
			});
		});
		// Each request where it was: the held one still the batch's, until its
		// six hours' lease runs out.
		expect((await queue.claim(LATER)).requests.map((r) => r.id)).toEqual([outstanding.id]);
		expect((await queue.claim(NOW + 6 * HOUR + 5 * 60_000)).requests).toEqual([
			{
				id: held.id,
				requested_at: NOW - HOUR,
				arrived_by: NOW - HOUR + IN_FLIGHT_MS,
				person_ids: 3,
			},
		]);
	});

	it("brings the first deployments' shape, without the columns added since, to the same", async () => {
		const first = { id: crypto.randomUUID(), ids: people(250) };
		await runInDurableObject(queue, (_object, state) => {
			state.storage.sql.exec(FIRST_SHAPE);
			state.storage.sql.exec(
				"INSERT INTO requests (id, requested_at, person_ids) VALUES (?, ?, ?)",
				first.id,
				NOW,
				JSON.stringify(first.ids),
			);
		});
		// Due its second hiding, as nothing says it had one.
		expect(await queue.dueForRehide(LATER, IN_FLIGHT_MS)).toEqual([first.id]);
		expect((await all((after) => queue.idsOf([first.id], after))).values).toEqual(first.ids);
		await queue.addHours(first.id, hours(3));
		expect((await queue.hoursOf([first.id])).values).toEqual(hours(3));
		await runInDurableObject(queue, (_object, state) => {
			expect(columns(state.storage.sql)).toEqual([
				"id",
				"requested_at",
				"claimed_at",
				"completed_at",
				"report",
				"rehidden_at",
				"batch",
				"project",
				"rewipe_at",
			]);
		});
	});

	it("applies each migration once, in order, and refuses a list with a gap", async () => {
		await summary(NOW);
		await runInDurableObject(queue, (_object, state) => {
			const sql = state.storage.sql;
			const transact = (apply: () => void) => state.storage.transactionSync(apply);
			expect(migrate(sql, transact, NOW)).toBe(MIGRATIONS.length);
			expect(sql.exec("SELECT count(*) AS n FROM migrations").one()).toEqual({
				n: MIGRATIONS.length,
			});
			const [first, second] = MIGRATIONS as [QueueMigration, QueueMigration];
			expect(() => migrate(sql, transact, NOW, [first, { ...second, version: 3 }])).toThrow(
				"is version 3, not 2",
			);
		});
	});
});

describe("the wipes", () => {
	let counted: DurableObjectStub<CountedErasureDO>;
	/** The counted queue's own instance: what its alarms did. */
	const inside = <R>(look: (object: CountedErasureDO) => R) =>
		runInDurableObject(counted, (object) => look(object as unknown as CountedErasureDO));
	beforeEach(() => {
		counted = env.COUNTED_ERASURE_QUEUE.getByName(`counted-${crypto.randomUUID()}`);
	});

	/**
	 * Runs the queue's first alarm, set a minute on, now; each sets the next
	 * for at once, which runs on its own. Until none is left due, at once.
	 */
	async function drain(stub: DurableObjectStub<ErasureDO>): Promise<void> {
		await runDurableObjectAlarm(stub);
		await vi.waitFor(
			async () => {
				const at = await runInDurableObject(stub, (_object, state) => state.storage.getAlarm());
				expect(at === null || at > Date.now() + 30_000).toBe(true);
			},
			{ timeout: 60_000, interval: 20 },
		);
	}
	const seen = () =>
		inside((object) => ({ alarms: [...object.alarms], wipes: new Map(object.wipes) }));
	const wiping = async (stub: DurableObjectStub<ErasureDO>, now = NOW) =>
		(await (stub.summary(now) as Promise<ErasureSummary>)).wiping;

	it("records a request with every object still to wipe, and wakes its alarm", async () => {
		const before = Date.now();
		const id = await queue.enqueue(people(3), NOW, hours(2));
		expect(await wiping(queue)).toEqual([{ id, requested_at: NOW, objects: 3, wiped: 0 }]);
		const at = await runInDurableObject(queue, (_object, state) => state.storage.getAlarm());
		expect(at).toBeGreaterThanOrEqual(before + WIPE_GRACE_MS);
		expect(at).toBeLessThanOrEqual(Date.now() + WIPE_GRACE_MS);
	});

	it("wipes the rest a page an alarm, each within its subrequests, and says how far it has got", async () => {
		const id = await counted.enqueue(people(2_501), NOW, [], "project");
		// The route wiped the first thousand, its own first.
		expect(await counted.wiped(id, people(WIPE_PAGE))).toBe(1_501);
		expect(await wiping(counted)).toEqual([
			{ id, requested_at: NOW, objects: 2_501, wiped: WIPE_PAGE },
		]);
		// Done only once all are: no batch takes it before.
		expect((await counted.claim(LATER)).requests).toEqual([]);

		await drain(counted);
		const { alarms: calls, wipes } = await seen();
		expect(calls).toEqual([WIPE_PAGE, 501]);
		expect(Math.max(...calls)).toBeLessThanOrEqual(SUBREQUESTS / 10);
		// Each object the route left, once; none it wiped.
		expect([...wipes.keys()].sort()).toEqual(people(1_501, WIPE_PAGE));
		expect([...wipes.values()].every((n) => n === 1)).toBe(true);
		expect(await wiping(counted)).toEqual([]);
		expect((await counted.claim(LATER)).requests).toEqual([
			{ id, requested_at: NOW, arrived_by: NOW + IN_FLIGHT_MS, person_ids: 2_501 },
		]);
	});

	it("tries a page's failed wipes again, and a page done twice wipes nothing new", async () => {
		const id = await counted.enqueue(people(5), NOW, [], "project");
		const [down] = people(1, 2);
		await inside((object) => object.failing.add(down as string));
		await drain(counted);
		// The one that failed is still to wipe: tried again at once, as the page did
		// something, then a minute on, as the next did nothing.
		expect(await wiping(counted)).toEqual([{ id, requested_at: NOW, objects: 5, wiped: 4 }]);
		expect((await seen()).alarms).toEqual([5, 1]);
		await inside((object) => object.failing.clear());
		await drain(counted);
		expect(await wiping(counted)).toEqual([]);

		// The same page again, as an alarm retried after its calls and before it marked
		// them: the objects are wiped a second time, which changes nothing.
		await runInDurableObject(counted, async (_object, state) => {
			state.storage.sql.exec("UPDATE erasure_ids SET wiped = 0 WHERE request = ?", id);
			await state.storage.setAlarm(Date.now() + WIPE_GRACE_MS);
		});
		await drain(counted);
		const { wipes } = await seen();
		expect(Object.fromEntries(wipes)).toEqual(Object.fromEntries(people(5).map((p) => [p, 2])));
		expect(await wiping(counted)).toEqual([]);
		expect(await counted.complete([id], "{}", LATER)).toBe(1);
	});

	it("wipes every object again when asked, and no batch takes it before", async () => {
		const id = await counted.enqueue(people(3), NOW, [], "project", Date.now() + HOUR);
		await drain(counted);
		expect(await wiping(counted)).toEqual([]);
		// Waiting its second wipe, the alarm set for it.
		expect((await counted.claim(LATER)).requests).toEqual([]);
		await runInDurableObject(counted, async (_object, state) => {
			expect(await state.storage.getAlarm()).toBeGreaterThan(Date.now() + HOUR - 60_000);
			state.storage.sql.exec("UPDATE requests SET rewipe_at = ? WHERE id = ?", Date.now() - 1, id);
			await state.storage.setAlarm(Date.now());
		});
		await drain(counted);
		const { wipes } = await seen();
		expect(Object.fromEntries(wipes)).toEqual(Object.fromEntries(people(3).map((p) => [p, 2])));
		expect((await counted.claim(LATER)).requests).toEqual([
			{ id, requested_at: NOW, arrived_by: NOW + IN_FLIGHT_MS, person_ids: 3 },
		]);
	});

	it("hands out at most a pass's share of requests to hide again, the oldest first", async () => {
		const ids = [];
		for (let i = 0; i < 3; i++) ids.push(await queue.enqueue(people(1, i), NOW + i));
		expect(await queue.dueForRehide(LATER + 2, IN_FLIGHT_MS, 2)).toEqual(ids.slice(0, 2));
		expect(await queue.dueForRehide(LATER + 2, IN_FLIGHT_MS, 2)).toEqual(ids.slice(2));
		expect(await queue.dueForRehide(LATER + 2, IN_FLIGHT_MS, 2)).toEqual([]);
	});
});

describe("tombstones", () => {
	const DAY = 24 * HOUR;
	const page = (after: TombstonePage["next"], now: number, limit?: number) =>
		queue.tombstones(after, now, limit) as Promise<TombstonePage>;
	/** A request of these people, wiped and ready for its batch to report. */
	const wiped = async (ids: string[]) => {
		const id = await queue.enqueue(ids, NOW, hours(1), "shop");
		await queue.wiped(id, ids);
		return id;
	};

	it("are a salted SHA-256 of each id and the two keys made from it, as the job makes them of a row", () => {
		// The same vector as scripts/test_erase.py's: a hash made differently there matches nothing.
		const id = "246f7a43-5507-564f-b687-793ee3c2dd79";
		expect(visitorKeyFor(id)).toBe("246f7a43550764f687793ee3c2dd79");
		expect(tombstoneHashes("5a".repeat(32), id.toUpperCase())).toEqual([
			"2847fcb0ec80273cbc07aa1e87b79df62f0c4626ce4954b6453ebb992410a6f1",
			"430a061f44978514395ca325d26dab29f3debfbe6b6114fe99bb1381ed15a89f",
			"f64a9253bd57843cecf2a05e53710bd6a1919fd8a4aa94edcc2313fd7b201cec",
		]);
		// As long as a restore could bring the rows back: the snapshots' week, the backup's days
		// and R2's day where there is one, and a day to spare.
		expect([tombstoneDays(null), tombstoneDays(21), tombstoneDays(8)]).toEqual([8, 30, 17]);
	});

	it("are written when an erasure is done, hashes alone, and none for one that is not", async () => {
		const at = Date.now();
		const done = await wiped(people(2));
		// Still being wiped, and one its batch gave back: neither is done.
		const wiping = await queue.enqueue(people(1, 5), NOW);
		const failed = await wiped(people(1, 9));
		const claim = await queue.claim(at + IN_FLIGHT_MS);
		expect(await queue.complete([done, wiping], "{}", at)).toBe(1);
		expect(await queue.release(claim.batch)).toBe(1);

		const kept = await page(null, at);
		expect(kept.salt).toMatch(/^[0-9a-f]{64}$/);
		const expected = people(2).flatMap((id) => tombstoneHashes(kept.salt as string, id));
		expect(kept.tombstones.map((one) => one.hash).sort()).toEqual([...expected].sort());
		// With what the erasure reached, not when it was done: what arrived by the in-flight
		// window after it was asked for, the one time the batch and `--reapply` both delete by.
		expect(new Set(kept.tombstones.map((one) => one.at))).toEqual(new Set([NOW + IN_FLIGHT_MS]));
		expect(kept.next).toBeNull();
		// Nothing of anyone: no id, key or distinct id, in what is kept or handed over.
		const text = JSON.stringify(kept);
		for (const id of [...people(2), ...people(1, 5), ...people(1, 9)]) {
			expect(text).not.toContain(id);
			expect(text).not.toContain(visitorKeyFor(id));
		}
		await runInDurableObject(queue, (_object, state) => {
			const rows = state.storage.sql
				.exec<{ n: number; until: number }>(
					"SELECT count(*) AS n, min(until) AS until FROM tombstones",
				)
				.one();
			// Three a person id, kept the snapshots' week and a day unless told longer.
			expect(rows).toEqual({ n: 6, until: at + 8 * DAY });
			expect(
				state.storage.sql
					.exec("SELECT count(*) AS n FROM erasure_ids WHERE request = ?", done)
					.one(),
			).toEqual({ n: 0 });
		});
		// The one given back is done by the next batch, and only then leaves its own, the same salt's.
		expect(await queue.complete([failed, done], "{}", at + 1, 30 * DAY)).toBe(1);
		const both = await page(null, at);
		expect(both.salt).toBe(kept.salt);
		expect(both.tombstones).toHaveLength(9);
		expect(both.tombstones.every((one) => one.at === NOW + IN_FLIGHT_MS)).toBe(true);
	});

	it("are handed over a page at a time, in the order they lapse, and not once they have", async () => {
		const at = Date.now();
		const first = await wiped(people(40));
		const second = await wiped(people(30, 100));
		await queue.complete([first], "{}", at, 8 * DAY);
		await queue.complete([second], "{}", at + HOUR, 30 * DAY);
		const all: TombstonePage["tombstones"] = [];
		let pages = 0;
		let salt = "";
		for (let after: TombstonePage["next"] = null; ;) {
			const one = await page(after, at, 50);
			salt = one.salt ?? salt;
			pages++;
			all.push(...one.tombstones);
			if (one.next === null) break;
			after = one.next;
		}
		expect(pages).toBe(5);
		expect(all).toHaveLength(210);
		expect(new Set(all.map((one) => one.hash)).size).toBe(210);
		// The first erasure's, which lapse first, come first.
		const firsts = new Set(people(40).flatMap((id) => tombstoneHashes(salt, id)));
		expect(all.slice(0, 120).every((one) => firsts.has(one.hash))).toBe(true);
		// Past its days a tombstone is handed to nobody, pruned yet or not: it matches nothing.
		const later = await page(null, at + 8 * DAY);
		expect(later.tombstones).toHaveLength(90);
		expect(later.tombstones.some((one) => firsts.has(one.hash))).toBe(false);
		expect((await page(null, at + HOUR + 30 * DAY)).tombstones).toEqual([]);
	});

	it("are deleted by the alarm once they have had their days, which comes back for the next", async () => {
		const at = Date.now();
		const soon = await wiped(people(2));
		const later = await wiped(people(1, 50));
		await queue.complete([soon], "{}", at, 1_000);
		await queue.complete([later], "{}", at, DAY);
		expect(await runInDurableObject(queue, (_object, state) => state.storage.getAlarm())).toBe(
			at + 1_000,
		);
		await vi.waitFor(() => expect(Date.now()).toBeGreaterThan(at + 1_000), { timeout: 5_000 });
		await runDurableObjectAlarm(queue);
		await runInDurableObject(queue, async (_object, state) => {
			expect(
				state.storage.sql.exec("SELECT count(*) AS n, min(until) AS until FROM tombstones").one(),
			).toEqual({ n: 3, until: at + DAY });
			expect(await state.storage.getAlarm()).toBe(at + DAY);
		});
	});
});

describe("erased ids' marks", () => {
	const key = (n: number) => n.toString(16).padStart(64, "0");
	const keys = (n: number, from = 0) => Array.from({ length: n }, (_, i) => key(from + i));
	const after = (seq: number, now: number, limit?: number) =>
		queue.erasedAfter(seq, now, limit) as Promise<ErasedPage>;

	it("keeps each, written in parts, and reads those past a point a page at a time", async () => {
		// Ahead of the clock: the alarm deletes what has lapsed.
		const at = Date.now() + HOUR;
		// 98 keys and the two times fill a statement; 99 take two.
		await queue.markErased(keys(99), at, at + HOUR);
		await queue.markErased(keys(2, 99), at + 1, at + 2 * HOUR);
		const first = await after(0, at, 60);
		expect(first.marks.map((mark) => mark.key)).toEqual(keys(60));
		expect(first.marks[0]).toMatchObject({ erased_at: at, until: at + HOUR });
		const rest = await after(first.next ?? 0, at, 60);
		expect(rest.marks.map((mark) => mark.key)).toEqual(keys(41, 60));
		expect(rest.next).toBeNull();
		// Lapsed ones are not read, and nothing past the last.
		const later = await after(0, at + HOUR);
		expect(later.marks.map((mark) => mark.key)).toEqual(keys(2, 99));
		expect((await after(rest.marks.at(-1)?.seq ?? 0, at)).marks).toEqual([]);
	});

	it("are deleted by the alarm once lapsed, which comes back for the next", async () => {
		const soon = Date.now() + 1_000;
		await queue.markErased(keys(1), NOW, soon);
		await queue.markErased(keys(1, 1), NOW, soon + HOUR);
		expect(await runInDurableObject(queue, (_object, state) => state.storage.getAlarm())).toBe(
			soon,
		);
		await vi.waitFor(() => expect(Date.now()).toBeGreaterThan(soon), { timeout: 5_000 });
		await runDurableObjectAlarm(queue);
		await runInDurableObject(queue, async (_object, state) => {
			expect(
				state.storage.sql
					.exec<{ key: string }>("SELECT key FROM erased")
					.toArray()
					.map((row) => row.key),
			).toEqual([key(1)]);
			expect(await state.storage.getAlarm()).toBe(soon + HOUR);
		});
	});
});

describe("a project's erasure epoch", () => {
	// What the answers a location keeps are keyed by (`epoch.ts`): it has to
	// move whenever the tables lose a person, and never come back to a value
	// an answer was kept under.
	it("is 0 until something of the project is erased, and each project's its own", async () => {
		expect(await queue.epochOf("shop")).toBe(0);
		await queue.enqueue(people(1), NOW, [], "shop");
		expect(await queue.epochOf("shop")).toBe(NOW);
		expect(await queue.epochOf("blog")).toBe(0);
	});

	it("moves when an erasure is recorded, when a hiding is committed and when the batch is done", async () => {
		const id = await queue.enqueue(people(2), NOW, [], "shop");
		const recorded = await queue.epochOf("shop");
		// The route's hiding committed, seconds on; the second hiding, minutes on.
		expect(await queue.moveEpoch("shop", NOW + 4_000)).toBe(NOW + 4_000);
		expect(await queue.moveEpoch("shop", LATER + 1)).toBe(LATER + 1);
		const hidden = await queue.epochOf("shop");
		expect(hidden).toBeGreaterThan(recorded);
		// A batch that could not take it leaves the epoch where it was.
		expect(await queue.complete([id], "{}", LATER + HOUR)).toBe(0);
		expect(await queue.epochOf("shop")).toBe(hidden);
		await queue.wiped(id, people(2));
		expect(await queue.complete([id], "{}", LATER + HOUR)).toBe(1);
		expect(await queue.epochOf("shop")).toBe(LATER + HOUR);
		// Another project's answers are none of it.
		expect(await queue.epochOf("blog")).toBe(0);
	});

	it("only rises: two moves in a millisecond are two epochs, and a clock gone back is passed", async () => {
		const first = await queue.moveEpoch("shop", NOW);
		const second = await queue.moveEpoch("shop", NOW);
		const third = await queue.moveEpoch("shop", NOW - HOUR);
		expect([first, second, third]).toEqual([NOW, NOW + 1, NOW + 2]);
		expect(await queue.epochOf("shop")).toBe(NOW + 2);
	});

	it("moves every project's for a request that names none, past each one's own", async () => {
		await queue.moveEpoch("shop", NOW + 5);
		await queue.moveEpoch("blog", NOW);
		// One made before requests said whose they were: anyone's answers may hold its person.
		const id = await queue.enqueue(people(1), NOW);
		expect(await queue.epochOf("shop")).toBe(NOW + 6);
		expect(await queue.epochOf("blog")).toBe(NOW + 6);
		expect(await queue.epochOf("never-erased")).toBe(NOW + 6);
		// And a project's own move after it is past it too.
		expect(await queue.moveEpoch("blog", NOW)).toBe(NOW + 7);
		expect(await queue.epochOf("shop")).toBe(NOW + 6);
		await queue.wiped(id, people(1));
		await queue.complete([id], "{}", LATER);
		expect(await queue.epochOf("shop")).toBe(LATER);
		expect(await queue.epochOf("blog")).toBe(LATER);
	});
});
