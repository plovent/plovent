/**
 * Hiding an erased person from every query, in workerd, against an in-memory
 * REST catalog: the files and the commit are the real ones, and so is the
 * JSON that carries 64-bit snapshot ids, which this runtime has to support.
 */

import { env } from "cloudflare:workers";
import { RestCatalog, readContainer } from "@plovent/iceberg";
import { emptyTable, MemoryCatalog, MemoryStore } from "@plovent/iceberg/testing";
import { QueryError, type QueryEngine, type QueryPlan, type QueryResult } from "@plovent/query";
import { personKeyFor } from "@plovent/schema";
import { beforeEach, describe, expect, it } from "vitest";
import { handleErasure, REHIDE_AFTER_MS, rehideTick, requestErasure } from "./erase.ts";
import {
	COMMIT_CALLS,
	eraseRecordings,
	type Hidden,
	hideFromTables,
	hideHeatmaps,
	hideSession,
	MAX_HIDE_PARTITIONS,
	STATEMENT_BYTES,
	statementRuns,
} from "./hide.ts";
import { type ErasureDO, tombstoneHashes } from "./queue.ts";
import { Allowance } from "./subrequests.ts";

const ALICE = "0192f3a1-5b2c-7d3e-8f40-a1b2c3d4e5f6";
const MERGED = "932979b4-65c3-4424-8467-0b66ec27bc22";
const BUCKET = "s3://tables/__r2_data_catalog/ns";

/**
 * R2 SQL as the hide step sees it: which days of arrival hold the person, per
 * table, answered for a `UNION ALL` of several tables as for one. A query
 * naming a failing table fails whole, as R2 SQL's does.
 */
class FakeEngine implements QueryEngine {
	readonly asked: string[] = [];
	private readonly days: Record<string, Array<{ day: string; n: number }>>;
	private readonly failing: Set<string>;
	private readonly missing: Set<string>;
	constructor(
		days: Record<string, Array<{ day: string; n: number }>>,
		failing: Set<string> = new Set(),
		/** Tables the deployment never made: R2 SQL's 404, naming the first. */
		missing: Set<string> = new Set(),
	) {
		this.days = days;
		this.failing = failing;
		this.missing = missing;
	}
	async run(plan: QueryPlan): Promise<QueryResult> {
		this.asked.push(plan.sql);
		const tables = [...plan.sql.matchAll(/FROM plovent\.(\w+)/g)].map((m) => m[1] as string);
		const absent = tables.find((t) => this.missing.has(t));
		if (absent) {
			throw new QueryError(
				`R2 SQL answered 404: iceberg table not found "plovent.${absent}"`,
				plan,
				404,
			);
		}
		if (tables.some((t) => this.failing.has(t))) {
			throw new QueryError(`R2 SQL answered 400: over budget scanning for ${ALICE}`, plan, 400);
		}
		return { rows: tables.flatMap((t) => (this.days[t] ?? []).map((row) => ({ t, ...row }))) };
	}
}

const day = (date: string, n: number) => ({ day: `${date}T00:00:00.000000Z`, n });

let store: MemoryStore;
let memory: MemoryCatalog;
let catalog: RestCatalog;

beforeEach(() => {
	store = new MemoryStore();
	memory = new MemoryCatalog(
		{
			events: emptyTable(`${BUCKET}/events`, [{ id: 8, name: "person_id", type: "string" }]),
			person_event_daily: emptyTable(`${BUCKET}/rollup`, [
				{ id: 4, name: "person_key", type: "string" },
			]),
			person_overrides: emptyTable(`${BUCKET}/overrides`, [
				{ id: 4, name: "from_person_id", type: "string" },
				{ id: 5, name: "person_id", type: "string" },
			]),
			persons: emptyTable(`${BUCKET}/persons`, [{ id: 3, name: "id", type: "string" }]),
			person_distinct_ids: emptyTable(`${BUCKET}/distinct-ids`, [
				{ id: 2, name: "distinct_id", type: "string" },
				{ id: 3, name: "person_id", type: "string" },
			]),
			person_event_first: emptyTable(`${BUCKET}/firsts`, [
				{ id: 8, name: "person_id", type: "string" },
			]),
			person_event_revenue: emptyTable(`${BUCKET}/revenue`, [
				{ id: 8, name: "person_id", type: "string" },
			]),
			session_replay_events: emptyTable(`${BUCKET}/recordings`, [
				{ id: 1, name: "session_id", type: "string" },
				{ id: 4, name: "person_id", type: "string" },
				{ id: 7, name: "block_key", type: "string" },
			]),
			console_logs: emptyTable(`${BUCKET}/console`, [
				{ id: 2, name: "session_id", type: "string" },
				{ id: 4, name: "person_id", type: "string" },
				{ id: 8, name: "block_key", type: "string" },
			]),
			heatmaps: emptyTable(`${BUCKET}/heatmaps`, [
				{ id: 1, name: "project_id", type: "string" },
				{ id: 3, name: "distinct_id", type: "string" },
			]),
		},
		store,
	);
	catalog = new RestCatalog({
		endpoint: "https://catalog.example/a/b",
		warehouse: "a_b",
		token: "t",
		fetch: memory.fetch,
	});
});

/** The equality delete files a table's current snapshot added: partition day and field ids. */
async function deletesIn(
	table: string,
): Promise<Array<{ day: number; ids: number[]; path: string }>> {
	const head = memory.current(table);
	if (!head) return [];
	const list = await readContainer((await store.get(head["manifest-list"])) as Uint8Array);
	const manifest = await readContainer(
		(await store.get((list.records[0] as { manifest_path: string }).manifest_path)) as Uint8Array,
	);
	return manifest.records.map((r) => {
		const file = (
			r as {
				data_file: {
					partition: { __ingest_ts_day: number };
					equality_ids: number[];
					file_path: string;
				};
			}
		).data_file;
		return { day: file.partition.__ingest_ts_day, ids: file.equality_ids, path: file.file_path };
	});
}

describe("hideFromTables", () => {
	it("writes a delete where each table holds the person, and nowhere else", async () => {
		const engine = new FakeEngine({
			events: [day("2026-09-21", 40), day("2026-09-23", 2)],
			person_event_daily: [day("2026-09-21", 9)],
			person_overrides: [day("2026-09-22", 1)],
			persons: [day("2026-09-21", 3)],
			person_event_first: [day("2026-09-22", 4)],
			person_event_revenue: [day("2026-09-23", 2)],
			person_distinct_ids: [day("2026-09-21", 2), day("2026-09-22", 1)],
		});
		const hidden = await hideFromTables([ALICE, MERGED], { engine, catalog, store });

		expect(hidden).toEqual({
			events: { rows: 42, partitions: 2, delete_files: 2 },
			person_event_daily: { rows: 9, partitions: 1, delete_files: 1 },
			// Their first events, by whose they are; and their revenue events.
			person_event_first: { rows: 4, partitions: 1, delete_files: 1 },
			person_event_revenue: { rows: 2, partitions: 1, delete_files: 1 },
			// Two columns hold a person here: whose override it is, and who was merged.
			person_overrides: { rows: 1, partitions: 1, delete_files: 2 },
			// Each of their distinct ids, by whose it was.
			person_distinct_ids: { rows: 3, partitions: 2, delete_files: 2 },
			persons: { rows: 3, partitions: 1, delete_files: 1 },
		});
		expect(await deletesIn("events")).toEqual([
			{
				day: 20717,
				ids: [8],
				path: expect.stringContaining("/events/data/__ingest_ts_day=2026-09-21/"),
			},
			{
				day: 20719,
				ids: [8],
				path: expect.stringContaining("/events/data/__ingest_ts_day=2026-09-23/"),
			},
		]);
		expect((await deletesIn("person_overrides")).map((d) => d.ids)).toEqual([[5], [4]]);
		expect((await deletesIn("person_event_daily")).map((d) => d.ids)).toEqual([[4]]);
		expect((await deletesIn("person_event_first")).map((d) => d.ids)).toEqual([[8]]);
		expect((await deletesIn("person_event_revenue")).map((d) => d.ids)).toEqual([[8]]);
		expect((await deletesIn("person_distinct_ids")).map((d) => d.ids)).toEqual([[3], [3]]);
	});

	it("leaves whole to the batch a day holding what arrived after the erasure reaches: the same visitor's, back", async () => {
		const reaches = Date.parse("2026-09-23T12:10:00.000Z");
		const at = (date: string, n: number, latest: string) => ({ ...day(date, n), latest });
		const engine = new FakeEngine({
			// The day before, theirs alone; the day of the erasure, with what they sent once back.
			events: [
				at("2026-09-22", 40, "2026-09-22T23:59:59.000000Z"),
				at("2026-09-23", 9, "2026-09-23T15:30:00.250000Z"),
			],
			// Reached to the millisecond: arrived by it, and hidden.
			persons: [at("2026-09-23", 1, "2026-09-23T12:10:00.000999Z")],
			// The same day's rollup, its latest hour begun after: left.
			person_event_daily: [at("2026-09-23", 4, "2026-09-23T15:00:00.000000Z")],
		});
		const hidden = await hideFromTables(
			[ALICE],
			{ engine, catalog, store },
			undefined,
			undefined,
			reaches,
		);
		expect(hidden.events).toEqual({
			rows: 40,
			partitions: 1,
			delete_files: 1,
			newer_partitions: 1,
		});
		expect((await deletesIn("events")).map((d) => d.day)).toEqual([20718]);
		expect(hidden.persons).toEqual({ rows: 1, partitions: 1, delete_files: 1 });
		expect(hidden.person_event_daily).toEqual({
			rows: 0,
			partitions: 0,
			delete_files: 0,
			newer_partitions: 1,
		});
		expect(await deletesIn("person_event_daily")).toEqual([]);
		// Each table asked when its rows' data arrived: its events' own arrival for what is made of them.
		const [sql] = engine.asked;
		expect(sql).toContain("max(__ingest_ts) AS latest FROM plovent.events");
		expect(sql).toContain("max(slice) AS latest FROM plovent.person_event_daily");
		expect(sql).toContain("max(ingested_at) AS latest FROM plovent.person_event_first");
		expect(sql).toContain("max(ingested_at) AS latest FROM plovent.person_event_revenue");
		// Without it, the first hiding's: every day, as nothing can have arrived after yet.
		const first = await hideFromTables([ALICE], { engine, catalog, store });
		expect(first.events).toEqual({ rows: 49, partitions: 2, delete_files: 2 });
	});

	it("asks every table in one query, each by the id it keeps", async () => {
		const engine = new FakeEngine({});
		await hideFromTables([ALICE, MERGED], { engine, catalog, store });
		expect(engine.asked).toHaveLength(1);
		const parts = (engine.asked[0] as string).split(" UNION ALL ");
		expect(parts).toHaveLength(7);
		const events = parts.find((sql) => sql.includes("plovent.events"));
		const rollup = parts.find((sql) => sql.includes("plovent.person_event_daily"));
		expect(events).toContain(`person_id IN ('${ALICE}', '${MERGED}')`);
		const keys = [personKeyFor(ALICE), personKeyFor(MERGED)].sort();
		expect(rollup).toContain(`person_key IN ('${keys[0]}', '${keys[1]}')`);
		expect(engine.asked.find((sql) => sql.includes("person_overrides"))).toContain(
			"OR from_person_id IN",
		);
	});

	it("commits nothing to a table that does not hold them", async () => {
		const hidden = await hideFromTables([ALICE], { engine: new FakeEngine({}), catalog, store });
		expect(Object.values(hidden)).toEqual(
			Array(7).fill({ rows: 0, partitions: 0, delete_files: 0 }),
		);
		expect(memory.commits.size).toBe(0);
		expect(store.objects.size).toBe(0);
	});

	it("hides the other tables when one fails, and says which, naming nobody", async () => {
		const engine = new FakeEngine(
			{ events: [day("2026-09-21", 1)], persons: [day("2026-09-21", 1)] },
			new Set(["person_event_daily"]),
		);
		memory.failing.set("persons", 503);
		const hidden = await hideFromTables([ALICE], { engine, catalog, store });
		expect(hidden.events).toEqual({ rows: 1, partitions: 1, delete_files: 1 });
		// The one query failed with it, so each table was asked on its own.
		expect(engine.asked).toHaveLength(8);
		expect(hidden.person_event_daily).toEqual({ error: expect.stringContaining("over budget") });
		expect(hidden.persons).toEqual({ error: expect.stringContaining("503") });
		expect(JSON.stringify(hidden)).not.toContain(ALICE);
	});

	it("leaves out a parked product's tables, and any R2 SQL says is not there, as no error", async () => {
		// The test deployment: revenue analytics and batch exports parked, their tables never made.
		const parked = new Set(["person_event_revenue", "person_distinct_ids"]);
		const engine = new FakeEngine(
			{ events: [day("2026-09-21", 2)], persons: [day("2026-09-21", 1)] },
			new Set(),
			parked,
		);
		const hidden = await hideFromTables([ALICE], { engine, catalog, store, absent: parked });
		expect(Object.keys(hidden).sort()).toEqual([
			"events",
			"person_event_daily",
			"person_event_first",
			"person_overrides",
			"persons",
		]);
		expect(hidden.events).toEqual({ rows: 2, partitions: 1, delete_files: 1 });
		// The one query, which leaves them out, answers for the rest.
		expect(engine.asked).toHaveLength(1);
		expect(engine.asked[0]).not.toContain("person_event_revenue");
		expect(engine.asked[0]).not.toContain("person_distinct_ids");

		// Not known to be parked, and not there: the one query fails, each table is
		// asked on its own, and those R2 SQL says are not there are left out.
		const unmade = new FakeEngine(
			{ events: [day("2026-09-22", 1)] },
			new Set(),
			new Set(["person_event_revenue", "person_event_first"]),
		);
		const found = await hideFromTables([ALICE], { engine: unmade, catalog, store });
		expect(Object.keys(found).sort()).toEqual([
			"events",
			"person_distinct_ids",
			"person_event_daily",
			"person_overrides",
			"persons",
		]);
		expect(JSON.stringify(found)).not.toContain("error");
		expect(unmade.asked).toHaveLength(1 + 7);
		// A refusal that is not about the table being there is still said.
		const refused = new FakeEngine({}, new Set(["persons"]));
		expect((await hideFromTables([ALICE], { engine: refused, catalog, store })).persons).toEqual({
			error: expect.stringContaining("over budget"),
		});
	});

	it("leaves a table spread over too many partitions to the batch", async () => {
		const days = Array.from({ length: MAX_HIDE_PARTITIONS + 1 }, (_, i) =>
			day(new Date(Date.UTC(2023, 0, 1) + i * 86_400_000).toISOString().slice(0, 10), 1),
		);
		const hidden = await hideFromTables([ALICE], {
			engine: new FakeEngine({ events: days }),
			catalog,
			store,
		});
		expect(hidden.events).toMatchObject({
			partitions: MAX_HIDE_PARTITIONS + 1,
			skipped: expect.stringContaining("batch"),
		});
		expect(memory.commits.get("events")).toBeUndefined();
	});

	it("will not write anything but a person id into its query", async () => {
		await expect(
			hideFromTables(["x' OR 1=1 --"], { engine: new FakeEngine({}), catalog, store }),
		).rejects.toThrow(/UUIDs/);
	});
});

describe("heatmaps' points, hidden", () => {
	/** Basin SQL as the heatmaps' step sees it: the project's days, and the ids another project shares. */
	const heatmapsEngine = (
		days: Array<{ day: string; n: number; latest?: string }>,
		shared: string[] = [],
	) => {
		const asked: string[] = [];
		const engine: QueryEngine = {
			run: async (plan) => {
				asked.push(plan.sql);
				return plan.sql.includes("project_id <> ")
					? { rows: shared.map((distinct_id) => ({ distinct_id, n: 1 })) }
					: { rows: days };
			},
		};
		return { asked, engine };
	};
	const text = async (path: string) =>
		new TextDecoder("latin1").decode((await store.get(path)) as Uint8Array);

	it("hides a visitor's points by their distinct ids, in the days their project holds them", async () => {
		const { asked, engine } = heatmapsEngine([day("2026-09-21", 30), day("2026-09-23", 5)]);
		const hidden = await hideHeatmaps(
			{ projectId: "shop", distinctIds: ["o'brien@example.com", "anon-1", "anon-1"] },
			{ engine, catalog, store },
		);
		expect(hidden).toEqual({ rows: 35, partitions: 2, delete_files: 2 });
		// Asked of their project alone, each id a literal, a quote doubled.
		expect(asked[0]).toContain(
			"FROM plovent.heatmaps WHERE project_id = 'shop' AND distinct_id IN ('anon-1', 'o''brien@example.com')",
		);
		const deletes = await deletesIn("heatmaps");
		expect(deletes.map((d) => [d.day, d.ids])).toEqual([
			[20717, [3]],
			[20719, [3]],
		]);
		const file = await text((deletes[0] as { path: string }).path);
		expect(file).toContain("anon-1");
		expect(file).toContain("o'brien@example.com");
	});

	it("leaves the points of a day they were back on, at the second hiding", async () => {
		const reaches = Date.parse("2026-09-21T12:10:00.000Z");
		const { engine } = heatmapsEngine([
			{ ...day("2026-09-20", 6), latest: "2026-09-20T18:00:00.000000Z" },
			{ ...day("2026-09-21", 3), latest: "2026-09-21T16:00:00.000000Z" },
		]);
		expect(
			await hideHeatmaps(
				{ projectId: "shop", distinctIds: ["anon-1"] },
				{ engine, catalog, store },
				undefined,
				reaches,
			),
		).toEqual({ rows: 6, partitions: 1, delete_files: 1, newer_partitions: 1 });
		expect((await deletesIn("heatmaps")).map((d) => d.day)).toEqual([20716]);
	});

	it("leaves an id another project's points share to the batch, which deletes by project", async () => {
		const { engine } = heatmapsEngine([day("2026-09-21", 4)], ["42"]);
		const hidden = await hideHeatmaps(
			{ projectId: "shop", distinctIds: ["42", "anon-1"] },
			{ engine, catalog, store },
		);
		expect(hidden).toEqual({ rows: 4, partitions: 1, delete_files: 1, shared_ids: 1 });
		const [only] = await deletesIn("heatmaps");
		const file = await text((only as { path: string }).path);
		expect(file).toContain("anon-1");
		expect(file).not.toContain("42");

		// Every id shared: nothing is hidden here, and it says who will.
		const all = heatmapsEngine([day("2026-09-21", 4)], ["42"]);
		expect(
			await hideHeatmaps(
				{ projectId: "shop", distinctIds: ["42"] },
				{ engine: all.engine, catalog, store },
			),
		).toEqual({ rows: 4, partitions: 1, skipped: expect.stringContaining("batch") });
	});

	it("is hidden with the person's tables where the erasure says whose it is, and only then", async () => {
		const tables = new FakeEngine({ events: [day("2026-09-21", 2)] });
		const points = heatmapsEngine([day("2026-09-22", 7)]);
		const engine: QueryEngine = {
			run: (plan) =>
				plan.sql.includes("plovent.heatmaps") ? points.engine.run(plan) : tables.run(plan),
		};
		const visitor = { projectId: "shop", distinctIds: ["anon-1"] };
		const hidden = await hideFromTables([ALICE], { engine, catalog, store }, undefined, visitor);
		expect(hidden.events).toEqual({ rows: 2, partitions: 1, delete_files: 1 });
		expect(hidden.heatmaps).toEqual({ rows: 7, partitions: 1, delete_files: 1 });

		points.asked.length = 0;
		expect(await hideFromTables([ALICE], { engine, catalog, store })).not.toHaveProperty(
			"heatmaps",
		);
		expect(points.asked).toEqual([]);
	});

	it("says nothing of a deployment with no heatmaps table, and names nobody where it fails", async () => {
		const missing: QueryEngine = {
			run: async (plan) => {
				throw new QueryError(
					'R2 SQL answered 404: iceberg table not found "plovent.heatmaps"',
					plan,
					404,
				);
			},
		};
		const visitor = { projectId: "shop", distinctIds: ["ana@example.com"] };
		expect(await hideHeatmaps(visitor, { engine: missing, catalog, store })).toBeNull();

		const failing: QueryEngine = {
			run: async (plan) => {
				throw new QueryError("R2 SQL answered 400: near 'ana@example.com'", plan, 400);
			},
		};
		const hidden = await hideHeatmaps(visitor, { engine: failing, catalog, store });
		expect(hidden).toEqual({ error: expect.stringContaining("Basin SQL answered 400") });
		expect(JSON.stringify(hidden)).not.toContain("ana@example.com");
		// A project id is written into the statement: nothing but one.
		expect(
			await hideHeatmaps(
				{ projectId: "x' OR '1'='1", distinctIds: ["a"] },
				{ engine: failing, catalog, store },
			),
		).toEqual({ error: expect.stringContaining("not hidden") });
	});
});

describe("the erasure route, hiding", () => {
	const SECRET = "erasure_secret_token";
	let project = "";
	let queueName = "";
	let clock = 0;
	let hides: string[][] = [];
	const hide = async (ids: string[]): Promise<Record<string, Hidden>> => {
		hides.push(ids);
		return { events: { rows: 3, partitions: 1, delete_files: 1 } };
	};
	const queueEnv = () => ({
		PERSON: env.PERSON,
		PROJECT_ID: project,
		ERASURE_TOKEN: SECRET,
		ERASURE_QUEUE: {
			idFromName: () => env.ERASURE_QUEUE.idFromName(queueName),
			get: (id: DurableObjectId) => env.ERASURE_QUEUE.get(id),
		} as unknown as DurableObjectNamespace<ErasureDO>,
	});
	const call = async (
		path: string,
		body: unknown,
		options: Parameters<typeof handleErasure>[2] = {},
	) => {
		const response = await handleErasure(
			new Request(`https://example.com/_plovent/erase${path}`, {
				method: "POST",
				headers: { authorization: `Bearer ${SECRET}`, "content-type": "application/json" },
				body: JSON.stringify(body),
			}),
			queueEnv(),
			{ now: () => clock, ...options },
		);
		return (await response?.json()) as Record<string, unknown>;
	};
	const erase = (distinctId: string, options: Parameters<typeof requestErasure>[2] = {}) =>
		requestErasure(queueEnv(), distinctId, { now: () => clock, ...options });

	beforeEach(() => {
		project = `hide${Math.floor(Math.random() * 1e9)}`;
		queueName = `queue-${project}`;
		clock = Date.parse("2026-09-23T12:00:00.000Z");
		hides = [];
	});

	it("hides the erased person at once, and says where", async () => {
		const body = await erase("someone", { hide });
		expect(hides).toEqual([body.person_ids]);
		expect(body.hidden).toEqual({ events: { rows: 3, partitions: 1, delete_files: 1 } });
		expect(String(body.next)).toContain("answer no query with them");
	});

	it("still erases when hiding throws, and says the batch will do it", async () => {
		const body = await erase("someone", {
			hide: async () => {
				throw new Error(`catalog down while hiding ${ALICE}`);
			},
		});
		expect(body.hidden).toEqual({ tables: { error: expect.stringContaining("batch") } });
		expect(JSON.stringify(body.hidden)).not.toContain(ALICE);
		expect(body.request_id).toEqual(expect.any(String));
	});

	it("says whose the erasure is, for their heatmap points: at once, and at the second hiding", async () => {
		const visitors: unknown[] = [];
		const reaches: unknown[] = [];
		const seeing: NonNullable<Parameters<typeof requestErasure>[2]>["hide"] = async (
			ids,
			_allowance,
			visitor,
			arrivedBy,
		) => {
			visitors.push(visitor);
			reaches.push(arrivedBy);
			return hide(ids);
		};
		const body = await erase("someone", { hide: seeing });
		const whose = { projectId: project, distinctIds: ["someone"] };
		expect(visitors).toEqual([whose]);
		// Kept by the queue until the tables are done, for the second hiding.
		expect(await rehideTick(queueEnv(), seeing, clock + 5 * REHIDE_AFTER_MS)).toBe(1);
		expect(visitors).toEqual([whose, whose]);
		// The first hiding reaches whatever is there; the second, however late it runs, only what
		// arrived by the in-flight window after the request: the same visitor may be back by then.
		expect(reaches).toEqual([undefined, clock + REHIDE_AFTER_MS]);

		const queue = env.ERASURE_QUEUE.get(env.ERASURE_QUEUE.idFromName(queueName));
		const request = body.request_id as string;
		expect((await queue.distinctIdsOf([request])).values).toEqual(["someone"]);
		const { requests } = (await call("/claim", {}, { now: () => clock + 7 * 3_600_000 })) as {
			requests: Array<{ id: string }>;
		};
		await call("/done", { ids: requests.map((r) => r.id), report: { people: 1 } });
		// Done, the queue forgets them with the rest.
		expect((await queue.distinctIdsOf([request])).values).toEqual([]);
	});

	it("leaves tombstones once the batch reports it done, hashes for the job to re-apply after a restore", async () => {
		const DAY = 86_400_000;
		const page = () =>
			call("/tombstones", {}) as Promise<{
				salt: string | null;
				tombstones: Array<{ hash: string; at: number }>;
				next: unknown;
			}>;
		const body = await erase("someone", { hide });
		const ids = body.person_ids as string[];
		// Asked for, hidden, claimed by a batch that failed and gave it back: nothing is kept yet.
		const failed = (await call("/claim", {}, { now: () => clock + 3_600_000 })) as {
			batch: string;
		};
		await call("/release", { batch: failed.batch });
		expect(await page()).toEqual({ salt: null, tombstones: [], next: null });

		// Done now, by the real clock: the queue's alarm deletes what has had its days.
		const done = Date.now();
		const { requests } = (await call("/claim", {}, { now: () => done })) as {
			requests: Array<{ id: string }>;
		};
		await call(
			"/done",
			{ ids: requests.map((r) => r.id), report: { people: 1 } },
			// A deployment with the daily backup: kept its copies' days past the snapshots' week.
			{ now: () => done, tombstoneFor: 30 * DAY },
		);
		const kept = await page();
		expect(kept.salt).toMatch(/^[0-9a-f]{64}$/);
		expect(kept.tombstones.map((one) => one.hash).sort()).toEqual(
			ids.flatMap((id) => tombstoneHashes(kept.salt as string, id)).sort(),
		);
		// Each with what the erasure reached: what arrived by ten minutes after it was asked for.
		expect(kept.tombstones.every((one) => one.at === clock + REHIDE_AFTER_MS)).toBe(true);
		// Nothing that names them: no person id, and not the distinct id they were erased by.
		const text = JSON.stringify(kept);
		for (const id of [...ids, "someone"]) expect(text).not.toContain(id);
		// The job's alone, as its other calls are; and gone once they have had their days.
		const open = await handleErasure(
			new Request("https://example.com/_plovent/erase/tombstones", { method: "POST" }),
			queueEnv(),
		);
		expect(open?.status).toBe(401);
		const lapsed = (await call("/tombstones", {}, { now: () => done + 30 * DAY })) as {
			tombstones: unknown[];
		};
		expect(lapsed.tombstones).toEqual([]);
	});

	it("hides each request once more, after in-flight events have landed", async () => {
		const body = await erase("someone", { hide });
		hides = [];
		// Too soon: Pipelines may still be holding events from before the erasure.
		expect(await rehideTick(queueEnv(), hide, clock + REHIDE_AFTER_MS - 1)).toBe(0);
		expect(await rehideTick(queueEnv(), hide, clock + REHIDE_AFTER_MS)).toBe(1);
		expect(hides).toEqual([body.person_ids]);
		// Once only: the batch erases whatever lands later.
		expect(await rehideTick(queueEnv(), hide, clock + 2 * REHIDE_AFTER_MS)).toBe(0);
	});

	it("does not hide under a batch that holds the request, nor after it is done", async () => {
		await erase("held", { hide });
		await call("/claim", {}, { now: () => clock + REHIDE_AFTER_MS });
		expect(await rehideTick(queueEnv(), hide, clock + REHIDE_AFTER_MS)).toBe(0);

		const { requests } = (await call("/claim", {}, { now: () => clock + 7 * 3_600_000 })) as {
			requests: Array<{ id: string }>;
		};
		await call("/done", { ids: requests.map((r) => r.id), report: { people: 1 } });
		expect(await rehideTick(queueEnv(), hide, clock + 8 * 3_600_000)).toBe(0);
	});
});

describe("recordings, hidden", () => {
	const SESSION = "0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b";

	/** R2 SQL as the recordings' steps see it: whatever rows the test gives it. */
	const answering = (pages: Array<Array<Record<string, unknown>>>) => {
		const asked: string[] = [];
		const engine: QueryEngine = {
			run: async (plan) => {
				asked.push(plan.sql);
				return { rows: pages.shift() ?? [] };
			},
		};
		return { asked, engine };
	};

	/** A session's blocks as R2 lists them under a project's own prefix. */
	const blocksOf = (project: string, session = SESSION) => [
		`recordings/30d/${project}/${session}/0001790000000000-0001790000060000-${"a".repeat(32)}`,
		`recordings/90d/${project}/${session}/0001790000060000-0001790000120000-${"b".repeat(32)}`,
	];

	it("hides one session where its rows and its console lines arrived, by its project's blocks", async () => {
		const { asked, engine } = answering([
			[day("2026-09-21", 3), day("2026-09-22", 1)],
			[day("2026-09-21", 7)],
		]);
		const from = Date.parse("2026-09-21T10:00:00Z");
		const blocks = blocksOf("site");
		const hidden = await hideSession(
			{ projectId: "site", sessionId: SESSION, blockKeys: blocks },
			{ from, to: from + 86_400_000 },
			{ engine, catalog, store },
		);
		expect(hidden).toEqual({
			session_replay_events: { rows: 4, partitions: 2, delete_files: 2 },
			console_logs: { rows: 7, partitions: 1, delete_files: 1 },
		});
		// The days asked of the project's own rows, of a block: not a deletion's.
		expect(asked[0]).toContain(
			`FROM plovent.session_replay_events WHERE project_id = 'site' AND session_id = '${SESSION}' AND block_key IS NOT NULL`,
		);
		expect(asked[0]).toContain("__ingest_ts >= TIMESTAMP '2026-09-21 10:00:00.000'");
		expect(asked[0]).toContain("__ingest_ts < TIMESTAMP '2026-09-22 10:00:00.000'");
		expect(asked[1]).toContain(
			`FROM plovent.console_logs WHERE project_id = 'site' AND session_id = '${SESSION}'`,
		);
		// Deleted by `block_key`, whose every value names the project: no other site's rows match.
		const rows = await deletesIn("session_replay_events");
		expect(rows.map((d) => [d.day, d.ids])).toEqual([
			[20717, [7]],
			[20718, [7]],
		]);
		expect((await deletesIn("console_logs")).map((d) => [d.day, d.ids])).toEqual([[20717, [8]]]);
		const file = new TextDecoder().decode((await store.get(rows[0]?.path ?? "")) as Uint8Array);
		for (const block of blocks) expect(file).toContain(block);
		expect(file).not.toContain("recordings/30d/other/");
	});

	it("will not hide another project's block, nor write anything but ids into its query", async () => {
		const { asked, engine } = answering([]);
		const from = Date.parse("2026-09-21T10:00:00Z");
		const deps = { engine, catalog, store };
		const span = { from, to: from + 1 };
		await expect(
			hideSession({ projectId: "site", sessionId: "x' OR 1=1 --", blockKeys: [] }, span, deps),
		).rejects.toThrow(/session id/);
		await expect(
			hideSession({ projectId: "it's", sessionId: SESSION, blockKeys: [] }, span, deps),
		).rejects.toThrow(/project id/);
		// A key under another project's prefix, or another session's, is a fault.
		for (const stray of [blocksOf("other"), blocksOf("site", "another-session")]) {
			await expect(
				hideSession({ projectId: "site", sessionId: SESSION, blockKeys: stray }, span, deps),
			).rejects.toThrow(/not this project's session's/);
		}
		expect(asked).toEqual([]);
		expect(memory.commits.size).toBe(0);
	});

	it("still hides a session's rows where its console lines cannot be, and says why", async () => {
		const asked: string[] = [];
		const engine: QueryEngine = {
			run: async (plan) => {
				asked.push(plan.sql);
				if (plan.sql.includes("console_logs")) {
					throw new QueryError(`R2 SQL answered 400: over budget, for ${SESSION}`, plan, 400);
				}
				return { rows: [day("2026-09-21", 1)] };
			},
		};
		const from = Date.parse("2026-09-21T10:00:00Z");
		const session = { projectId: "site", sessionId: SESSION, blockKeys: blocksOf("site") };
		const hidden = await hideSession(session, { from, to: from + 1 }, { engine, catalog, store });
		expect(hidden.session_replay_events).toEqual({ rows: 1, partitions: 1, delete_files: 1 });
		expect(hidden.console_logs).toEqual({ error: expect.stringContaining("over budget") });
		expect(JSON.stringify(hidden)).not.toContain(SESSION);
	});

	it("leaves console lines out where the deployment keeps none, as no error", async () => {
		const engine: QueryEngine = {
			run: async (plan) => {
				if (plan.sql.includes("console_logs")) {
					throw new QueryError(
						'R2 SQL answered 404: iceberg table not found "plovent.console_logs"',
						plan,
						404,
					);
				}
				return { rows: [day("2026-09-21", 1)] };
			},
		};
		const from = Date.parse("2026-09-21T10:00:00Z");
		const session = { projectId: "site", sessionId: SESSION, blockKeys: blocksOf("site") };
		expect(await hideSession(session, { from, to: from + 1 }, { engine, catalog, store })).toEqual({
			session_replay_events: { rows: 1, partitions: 1, delete_files: 1 },
		});
	});

	it("erases a person's recordings: blocks deleted first, then their rows hidden by person", async () => {
		const { asked, engine } = answering([
			[
				{
					block_key: "recordings/30d/p/s1/a",
					first: "2026-09-21T23:59:00.000000Z",
					last: "2026-09-22T00:01:00.000000Z",
					n: 2,
				},
				{
					block_key: "recordings/30d/p/s2/b",
					first: "2026-09-25T08:00:00.000000Z",
					last: "2026-09-25T08:00:00.000000Z",
					n: 1,
				},
			],
			// Their console lines, where R2 SQL still sees them.
			[{ t: "console_logs", ...day("2026-09-22", 5) }],
		]);
		const order: string[] = [];
		const erased = await eraseRecordings([MERGED, ALICE], {
			engine,
			catalog,
			store,
			deleteBlocks: async (keys) => {
				order.push(`delete ${keys.join(" ")}`);
				expect(memory.commits.size).toBe(0);
			},
		});
		order.push("hidden");
		expect(order).toEqual(["delete recordings/30d/p/s1/a recordings/30d/p/s2/b", "hidden"]);
		expect(erased).toEqual({
			blocks_deleted: 2,
			hidden: { rows: 3, partitions: 3, delete_files: 3 },
			console_logs: { rows: 5, partitions: 1, delete_files: 1 },
		});
		expect(asked[0]).toContain(`WHERE person_id IN ('${ALICE}', '${MERGED}')`);
		expect(asked[1]).toContain(
			`FROM plovent.console_logs WHERE person_id IN ('${ALICE}', '${MERGED}')`,
		);
		// By person, so a session's other people keep their own.
		expect((await deletesIn("session_replay_events")).map((d) => [d.day, d.ids])).toEqual([
			[20717, [4]],
			[20718, [4]],
			[20721, [4]],
		]);
		expect((await deletesIn("console_logs")).map((d) => [d.day, d.ids])).toEqual([[20718, [4]]]);
	});

	it("erases only the recordings that arrived by what the erasure reaches, their rows by block", async () => {
		const reaches = Date.parse("2026-09-22T12:10:00.000Z");
		const { asked, engine } = answering([
			// The one block that arrived by it: what they recorded once back is not asked for.
			[
				{
					block_key: "recordings/30d/p/s1/a",
					first: "2026-09-22T11:59:00.000000Z",
					last: "2026-09-22T11:59:00.000000Z",
					n: 1,
				},
			],
			[day("2026-09-22", 5)],
		]);
		const deleted: string[][] = [];
		const erased = await eraseRecordings(
			[ALICE],
			{ engine, catalog, store, deleteBlocks: async (keys) => void deleted.push(keys) },
			undefined,
			reaches,
		);
		expect(deleted).toEqual([["recordings/30d/p/s1/a"]]);
		expect(erased).toEqual({
			blocks_deleted: 1,
			hidden: { rows: 1, partitions: 1, delete_files: 1 },
			console_logs: { rows: 5, partitions: 1, delete_files: 1 },
		});
		expect(asked[0]).toContain(
			`WHERE person_id IN ('${ALICE}') AND block_key IS NOT NULL AND __ingest_ts <= TIMESTAMP '2026-09-22 12:10:00.000'`,
		);
		expect(asked[1]).toContain(
			"FROM plovent.console_logs WHERE block_key IN ('recordings/30d/p/s1/a')",
		);
		// By the block, in both tables: a delete by their id would hide the same day's
		// recording of the visitor who came back, a new person under it.
		expect((await deletesIn("session_replay_events")).map((d) => [d.day, d.ids])).toEqual([
			[20718, [7]],
		]);
		expect((await deletesIn("console_logs")).map((d) => [d.day, d.ids])).toEqual([[20718, [8]]]);

		// Nothing that arrived by it: nothing deleted, nothing hidden, no line looked for.
		const none = answering([[]]);
		expect(
			await eraseRecordings(
				[ALICE],
				{ engine: none.engine, catalog, store, deleteBlocks: async () => {} },
				undefined,
				reaches,
			),
		).toEqual({
			blocks_deleted: 0,
			hidden: { rows: 0, partitions: 0, delete_files: 0 },
			console_logs: { rows: 0, partitions: 0, delete_files: 0 },
		});
		expect(none.asked).toHaveLength(1);
	});

	it("hides nothing while the blocks are still there, so the next try finds them", async () => {
		const { engine } = answering([
			[{ block_key: "k", first: "2026-09-21T00:00:00Z", last: "2026-09-21T00:00:00Z", n: 1 }],
		]);
		await expect(
			eraseRecordings([ALICE], {
				engine,
				catalog,
				store,
				deleteBlocks: async () => {
					throw new Error("R2 unavailable");
				},
			}),
		).rejects.toThrow(/R2/);
		expect(memory.commits.size).toBe(0);
	});

	it("pages through a person's blocks", async () => {
		const page = Array.from({ length: 10_000 }, (_, i) => ({
			block_key: `k${String(i).padStart(5, "0")}`,
			first: "2026-09-21T00:00:00Z",
			last: "2026-09-21T00:00:00Z",
			n: 1,
		}));
		const { asked, engine } = answering([page, [{ ...page[0], block_key: "k99999" }]]);
		let deleted = 0;
		const erased = await eraseRecordings([ALICE], {
			engine,
			catalog,
			store,
			deleteBlocks: async (keys) => {
				deleted += keys.length;
			},
		});
		expect([erased.blocks_deleted, deleted]).toEqual([10_001, 10_001]);
		expect(asked[1]).toContain("AND block_key > 'k09999'");
	});
});

describe("the erasure route, recordings", () => {
	const SECRET = "erasure_secret_token";
	let project = "";
	let queueName = "";
	const clock = Date.parse("2026-09-23T12:00:00.000Z");
	const queueEnv = () => ({
		PERSON: env.PERSON,
		PROJECT_ID: project,
		ERASURE_TOKEN: SECRET,
		ERASURE_QUEUE: {
			idFromName: () => env.ERASURE_QUEUE.idFromName(queueName),
			get: (id: DurableObjectId) => env.ERASURE_QUEUE.get(id),
		} as unknown as DurableObjectNamespace<ErasureDO>,
	});

	beforeEach(() => {
		project = `rec${Math.floor(Math.random() * 1e9)}`;
		queueName = `queue-${project}`;
	});

	function steps() {
		const order: string[] = [];
		/** What each look for recordings was told its erasure reaches. */
		const reaches: Array<number | undefined> = [];
		return {
			order,
			reaches,
			hide: async (ids: string[]): Promise<Record<string, Hidden>> => {
				order.push(`hide ${ids.length}`);
				return {};
			},
			recordings: async (ids: string[], _allowance?: Allowance, arrivedBy?: number) => {
				order.push(`recordings ${ids.length}`);
				reaches.push(arrivedBy);
				return {
					blocks_deleted: 4,
					hidden: { rows: 4, partitions: 1, delete_files: 1 },
					console_logs: { rows: 9, partitions: 1, delete_files: 1 },
				};
			},
		};
	}

	it("erases recordings before hiding the rest, at the erasure and once more after", async () => {
		const { order, hide, recordings } = steps();
		const body = await requestErasure(queueEnv(), "someone", {
			now: () => clock,
			hide,
			recordings,
		});
		expect(body.recordings).toEqual({
			blocks_deleted: 4,
			hidden: { rows: 4, partitions: 1, delete_files: 1 },
			console_logs: { rows: 9, partitions: 1, delete_files: 1 },
		});
		expect(await rehideTick(queueEnv(), hide, clock + REHIDE_AFTER_MS, { recordings })).toBe(1);
		const ids = (body.person_ids as string[]).length;
		expect(order).toEqual([`recordings ${ids}`, `hide ${ids}`, `recordings ${ids}`, `hide ${ids}`]);
	});

	it("still erases when recordings fail, saying the second hiding tries again", async () => {
		const { hide } = steps();
		const body = await requestErasure(queueEnv(), "someone", {
			now: () => clock,
			hide,
			recordings: async () => {
				throw new Error(`R2 SQL down for ${ALICE}`);
			},
		});
		expect(body.recordings).toEqual({ error: expect.stringContaining("second hiding") });
		expect(JSON.stringify(body)).not.toContain("R2 SQL down");
	});

	it("looks for recordings once more when the batch reports, before forgetting who it was", async () => {
		const { order, hide, recordings } = steps();
		const body = await requestErasure(queueEnv(), "someone", { now: () => clock, hide });
		const post = (path: string, payload: unknown) =>
			handleErasure(
				new Request(`https://example.com/_plovent/erase${path}`, {
					method: "POST",
					headers: { authorization: `Bearer ${SECRET}` },
					body: JSON.stringify(payload),
				}),
				queueEnv(),
				{ now: () => clock + 7 * 3_600_000, recordings },
			);
		const claimed = (await (await post("/claim", {}))?.json()) as {
			requests: Array<{ id: string }>;
		};
		await post("/done", { ids: claimed.requests.map((r) => r.id), report: { people: 1 } });
		expect(order).toEqual([
			`hide ${(body.person_ids as string[]).length}`,
			`recordings ${(body.person_ids as string[]).length}`,
		]);
	});
	it("looks once for a whole batch's recordings as it reports, however many requests it holds", async () => {
		const { order, hide, recordings } = steps();
		const erased: string[] = [];
		for (const who of ["ana", "ben", "cy", "dee"]) {
			const body = await requestErasure(queueEnv(), who, { now: () => clock, hide });
			erased.push(...(body.person_ids as string[]));
		}
		order.length = 0;
		const post = (path: string, payload: unknown) =>
			handleErasure(
				new Request(`https://example.com/_plovent/erase${path}`, {
					method: "POST",
					headers: { authorization: `Bearer ${SECRET}` },
					body: JSON.stringify(payload),
				}),
				queueEnv(),
				{ now: () => clock + 7 * 3_600_000, recordings },
			);
		const claimed = (await (await post("/claim", {}))?.json()) as {
			requests: Array<{ id: string }>;
		};
		expect(claimed.requests).toHaveLength(4);
		const done = (await (
			await post("/done", { ids: claimed.requests.map((r) => r.id), report: { people: 4 } })
		)?.json()) as { completed: number };
		// One look for the four of them, not one each: a look a request never ended for a purge.
		expect(order).toEqual([`recordings ${erased.length}`]);
		expect(done.completed).toBe(4);
	});

	it("looks, at the second hiding and as the batch reports, only for what each erasure reaches", async () => {
		const WINDOW = REHIDE_AFTER_MS;
		const { order, reaches, hide, recordings } = steps();
		// Two asked for in one in-flight window, and one an hour and some minutes later.
		const asked = [0, 60_000, 67 * 60_000];
		const requests: string[] = [];
		for (const [n, after] of asked.entries()) {
			const body = await requestErasure(queueEnv(), `person-${n}`, {
				now: () => clock + after,
				hide,
			});
			requests.push(body.request_id as string);
		}
		// The second hiding, a day on: each by what its own request reaches.
		await rehideTick(queueEnv(), hide, clock + 86_400_000, { recordings });
		expect(reaches).toEqual(asked.map((after) => clock + after + WINDOW));
		order.length = 0;
		reaches.length = 0;
		const post = (path: string, payload: unknown) =>
			handleErasure(
				new Request(`https://example.com/_plovent/erase${path}`, {
					method: "POST",
					headers: { authorization: `Bearer ${SECRET}` },
					body: JSON.stringify(payload),
				}),
				queueEnv(),
				{ now: () => clock + 2 * 86_400_000, recordings },
			);
		await post("/claim", {});
		await post("/done", { ids: requests, report: { people: 3 } });
		// The batch's last look: one for those asked for in the same window, at its start, which
		// is after each was asked for and no later than either reaches; and one for the third.
		expect(order).toHaveLength(2);
		expect(reaches).toEqual([clock + WINDOW, clock + 70 * 60_000]);
		for (const [n, after] of asked.entries()) {
			const by = reaches[n === 2 ? 1 : 0] as number;
			expect(by).toBeGreaterThan(clock + after);
			expect(by).toBeLessThanOrEqual(clock + after + WINDOW);
		}
	});
});

describe("hiding however many ids", () => {
	/** Person ids as erasure finds them: UUIDs, here in the order they sort in. */
	const people = (n: number) =>
		Array.from(
			{ length: n },
			(_, i) => `00000000-0000-4000-8000-${i.toString(16).padStart(12, "0")}`,
		);
	const quoted = (run: readonly string[]) => `x IN (${run.map((id) => `'${id}'`).join(", ")})`;

	it("cuts a list into runs whose statements fill a budget and none pass it", () => {
		const ids = people(1_000);
		// Each id is 40 bytes of the list, the first 38: a budget of exactly 25 ids.
		const budget = quoted(people(25)).length;
		const runs = statementRuns(ids, quoted, budget);
		expect(runs.map((run) => run.length)).toEqual(Array(40).fill(25));
		expect(runs.flat()).toEqual(ids);
		// Full: one id more would not fit.
		expect(quoted(people(26)).length).toBeGreaterThan(budget);
		expect(statementRuns(ids, quoted, budget - 1).map((run) => run.length)[0]).toBe(24);
		expect(statementRuns([], quoted, budget)).toEqual([]);
		expect(() => statementRuns(ids, quoted, 30)).toThrow(/past 30/);
	});

	it("asks a statement of at most STATEMENT_BYTES at a time, and hides with every id at once", async () => {
		const ids = people(80_000);
		const engine = new FakeEngine({
			events: [day("2026-09-21", 3), day("2026-09-22", 1)],
			person_overrides: [day("2026-09-21", 1)],
		});
		const hidden = await hideFromTables(ids, { engine, catalog, store });
		// Seven statements, as 13,000 ids fill one.
		expect(engine.asked).toHaveLength(7);
		const sizes = engine.asked.map((sql) => new TextEncoder().encode(sql).length);
		expect(Math.max(...sizes)).toBeLessThanOrEqual(STATEMENT_BYTES);
		expect(sizes[0]).toBeGreaterThan(STATEMENT_BYTES - 1_000);
		// Found in every run, joined: a partition each, one file a partition, every id in it.
		expect(hidden.events).toMatchObject({ partitions: 2, delete_files: 2 });
		expect(hidden.person_overrides).toMatchObject({ partitions: 1, delete_files: 2 });
		expect(memory.commits.get("events")).toBe(1);
		const head = memory.current("events");
		const list = await readContainer(
			(await store.get(head?.["manifest-list"] ?? "")) as Uint8Array,
		);
		const manifest = await readContainer(
			(await store.get((list.records[0] as { manifest_path: string }).manifest_path)) as Uint8Array,
		);
		const counts = manifest.records.map((r) =>
			Number((r as { data_file: { record_count: bigint } }).data_file.record_count),
		);
		expect(counts).toEqual([80_000, 80_000]);
	});

	it("asks no more of a table R2 SQL said was not there", async () => {
		const ids = people(80_000);
		const engine = new FakeEngine(
			{ events: [day("2026-09-21", 1)] },
			new Set(),
			new Set(["person_event_revenue"]),
		);
		const hidden = await hideFromTables(ids, { engine, catalog, store });
		expect(hidden).not.toHaveProperty("person_event_revenue");
		expect(hidden.events).toMatchObject({ partitions: 1, delete_files: 1 });
		// The first run's one query, then each table on its own; each run after, one query without it.
		expect(engine.asked).toHaveLength(1 + 7 + 6);
		expect(engine.asked.slice(8).some((sql) => sql.includes("person_event_revenue"))).toBe(false);
	});

	it("leaves to the batch a table whose commit would pass what the invocation spends", async () => {
		const engine = new FakeEngine({
			events: [day("2026-09-21", 3), day("2026-09-22", 1)],
			persons: [day("2026-09-21", 1)],
		});
		// The one statement, and a commit of two files: no more.
		const allowance = new Allowance(1 + 2 + COMMIT_CALLS);
		const hidden = await hideFromTables([ALICE], { engine, catalog, store }, allowance);
		expect(hidden.events).toEqual({ rows: 4, partitions: 2, delete_files: 2 });
		expect(hidden.persons).toEqual({
			rows: 1,
			partitions: 1,
			skipped: "past what this invocation spends hiding: the batch erases them",
		});
		expect(memory.commits.get("persons")).toBeUndefined();
		expect(allowance.left).toBe(0);
		// Nothing left even to ask: every table says so.
		const none = await hideFromTables([ALICE], { engine, catalog, store }, new Allowance(0));
		expect(Object.values(none)).toEqual(
			Array(7).fill({ error: "not looked for: past what this invocation spends hiding" }),
		);
	});

	it("does nothing to recordings whose blocks were not all found, and the next look does it", async () => {
		const ids = people(120_000);
		const asked: string[] = [];
		const engine: QueryEngine = {
			run: async (plan) => {
				asked.push(plan.sql);
				const first = plan.sql.includes(`'${ids[0]}'`) && plan.sql.includes("block_key");
				return {
					rows: first
						? [
								{
									block_key: "k1",
									first: "2026-09-21T00:00:00Z",
									last: "2026-09-21T00:00:00Z",
									n: 1,
								},
							]
						: [],
				};
			},
		};
		const deleted: string[] = [];
		const deps = {
			engine,
			catalog,
			store,
			deleteBlocks: async (keys: string[]) => {
				deleted.push(...keys);
			},
		};
		// 120,000 ids are two statements; the allowance reads the first, and no more.
		const short = await eraseRecordings(ids, deps, new Allowance(1));
		expect(short).toEqual({
			blocks_deleted: 0,
			hidden: { error: expect.stringContaining("not all found") },
			console_logs: { error: expect.stringContaining("not all found") },
		});
		expect([deleted, asked.length]).toEqual([[], 1]);
		const whole = await eraseRecordings(ids, deps);
		expect(whole).toMatchObject({ blocks_deleted: 1, hidden: { partitions: 1, delete_files: 1 } });
		expect(deleted).toEqual(["k1"]);
		const blocks = asked.filter((sql) => sql.includes("block_key"));
		expect(blocks).toHaveLength(3);
		expect(Math.max(...blocks.map((sql) => sql.length))).toBeLessThanOrEqual(STATEMENT_BYTES);
	});
});
