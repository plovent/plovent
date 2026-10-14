/**
 * A sync from a stand-in source into an Iceberg table of the Worker's own,
 * over an in-memory catalog, each table read back by DuckDB's `iceberg_scan`
 * from the files written: a full refresh replacing the table whole, an
 * append adding to it batch by batch and moving the cursor, a merge
 * replacing rows of the same key, a first sync of nothing making no table,
 * and a failure retrying cannot mend turning the schema off and leaving no
 * files behind. PostHog's own sync semantics are its end-to-end tests'
 * (`test_append_only_table`, `test_delta_no_merging_on_first_sync`), held
 * here as far as they do not need its services.
 */

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { RestCatalog, stringifyJson, type TableMetadata } from "@plovent/iceberg";
import { afterAll, describe, expect, it } from "vitest";
import { nodeSql } from "../../destinations/src/sql.fixture.ts";
import { MemoryCatalog, MemoryStore } from "../../iceberg/src/testing.ts";
import { type SyncParams, Warehouse } from "./object.ts";
import { schema, source } from "./records.fixture.ts";
import type { WarehouseSchema } from "./records.ts";
import {
	type ReadRequest,
	type ReadResult,
	runSync,
	type SyncDeps,
	type SyncSteps,
} from "./sync.ts";

const hasIceberg = (() => {
	try {
		execFileSync("duckdb", ["-c", "LOAD iceberg"], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
})();

const work = mkdtempSync(join(tmpdir(), "warehouse-sync-"));
afterAll(() => rmSync(work, { recursive: true, force: true }));

/** Pages of rows a source answers, newest first, each page a call. */
type Pages = Array<Array<Record<string, unknown>>>;

function project(start = "2026-10-01T00:30:00Z") {
	const now = Date.parse(start);
	const store = new MemoryStore();
	const memory = new MemoryCatalog({}, store);
	const catalog = new RestCatalog({
		endpoint: "https://catalog.example/a/b",
		warehouse: "a_b",
		token: "t",
		fetch: memory.fetch,
	});
	const started: SyncParams[] = [];
	let n = 0;
	const warehouse = new Warehouse(
		nodeSql(),
		"p",
		{ start: async (params) => void started.push(params), stop: async () => {} },
		() => now,
		() => `id-${++n}`,
	);
	warehouse.state.putSource(source());
	const reads: ReadRequest[] = [];
	let pages: Pages = [];
	let failure: { page: number; error: Error } | null = null;
	// The object failing to hear of a commit: the step that made it fails after it.
	let unanswered = false;
	const reader = async (request: ReadRequest): Promise<ReadResult> => {
		reads.push(structuredClone(request));
		const at = (request.state as number | null) ?? 0;
		if (failure && failure.page === at) throw failure.error;
		const rows = pages[at] ?? [];
		const created = rows
			.map((row) => row.created as number)
			.filter((value) => typeof value === "number");
		return {
			rows,
			state: at + 1 < pages.length ? at + 1 : null,
			seen: {
				min: created.length ? Math.min(...created) : null,
				max: created.length ? Math.max(...created) : null,
			},
		};
	};
	const deps: SyncDeps = {
		object: {
			startJob: async (jobId) => warehouse.startJob(jobId),
			committed: async (jobId, batch) => {
				if (unanswered) throw new Error("the imports object did not answer");
				return warehouse.committed(jobId, batch);
			},
			finishJob: async (jobId, outcome) => warehouse.finishJob(jobId, outcome),
			logJob: async () => {},
		},
		credentials: async () => ({ stripe_secret_key: "sk_test" }),
		reader: () => reader,
		classify: (_source, error) =>
			String(error).includes("Invalid API Key")
				? {
						retryable: false,
						userMessage: "Your API key does not have permissions to access endpoint",
					}
				: { retryable: true, userMessage: null },
		target: () => ({ catalog, store, namespace: "warehouse" }),
	};
	const steps: SyncSteps = { do: (_name, run) => run() };
	const sync = async (fields: Partial<WarehouseSchema> = {}, schemaId = "sch-1") => {
		const current = warehouse.state.schema(schemaId) ?? schema({ id: schemaId });
		warehouse.state.putSchema({ ...current, ...fields });
		const job = await warehouse.startSync(schemaId, { by: null });
		await runSync(steps, deps, {
			project: "p",
			sourceId: current.source_id,
			schemaId,
			jobId: job?.id as string,
		});
		return warehouse.state.job(job?.id as string);
	};
	return {
		warehouse,
		memory,
		store,
		reads,
		sync,
		setPages: (next: Pages) => (pages = next),
		failAt: (page: number, error: Error) => (failure = { page, error }),
		unanswered: (fails: boolean) => (unanswered = fails),
	};
}

/** The schema's Iceberg table: its SQL name and the schema's id. */
const ICEBERG = "stripe_charge_sch_1";

/** The table as an Iceberg reader sees it, from the files written. */
function readBack(p: ReturnType<typeof project>, table = ICEBERG): Array<Record<string, unknown>> {
	const metadata = p.memory.tables.get(table) as TableMetadata;
	const root = join(work, crypto.randomUUID());
	for (const [location, bytes] of p.store.objects) {
		const local = join(root, location.replace(/^s3:\/\/bucket\//, ""));
		mkdirSync(dirname(local), { recursive: true });
		writeFileSync(local, bytes);
	}
	const tableRoot = join(root, metadata.location.replace(/^s3:\/\/bucket\//, ""));
	mkdirSync(join(tableRoot, "metadata"), { recursive: true });
	writeFileSync(
		join(tableRoot, "metadata", "v9.metadata.json"),
		stringifyJson({
			...metadata,
			"last-updated-ms": 0,
			"snapshot-log": [],
			"metadata-log": [],
			"current-snapshot-id": metadata["current-snapshot-id"] ?? -1,
		}),
	);
	writeFileSync(join(tableRoot, "metadata", "version-hint.text"), "9");
	return JSON.parse(
		execFileSync(
			"duckdb",
			[
				"-json",
				"-c",
				`LOAD iceberg; SELECT id, amount, metadata FROM iceberg_scan('${tableRoot}', allow_moved_paths := true) ORDER BY id`,
			],
			{ encoding: "utf8" },
		) || "[]",
	);
}

const charge = (
	id: string,
	amount: number,
	created: number,
	extra: Record<string, unknown> = {},
) => ({
	id,
	object: "charge",
	amount,
	created,
	metadata: { order: id },
	...extra,
});

describe("a full refresh", () => {
	it("replaces the table whole at the end, each run", async () => {
		const p = project();
		p.setPages([[charge("ch_2", 200, 20), charge("ch_1", 100, 10)], [charge("ch_0", 50, 5)]]);
		const job = await p.sync({ sync_type: "full_refresh", sync_type_config: {} });
		expect(job).toMatchObject({ status: "Completed", rows_synced: 3 });
		// One commit, at the end.
		expect(p.memory.commits.get(ICEBERG)).toBe(1);
		p.setPages([[charge("ch_9", 900, 90)]]);
		await p.sync();
		expect(p.memory.current(ICEBERG)?.summary).toMatchObject({
			operation: "overwrite",
			"total-records": "1",
		});
		const table = p.warehouse.state.table(p.warehouse.state.schema("sch-1")?.table_id as string);
		expect(table).toMatchObject({
			name: "stripe_charge",
			namespace: "warehouse",
			table: ICEBERG,
			row_count: 1,
		});
		expect(table?.column_order).toEqual(["id", "object", "amount", "created", "metadata"]);
		if (!hasIceberg) return;
		expect(readBack(p)).toEqual([{ id: "ch_9", amount: 900, metadata: '{"order":"ch_9"}' }]);
	});

	it("makes no table of a first sync with no rows", async () => {
		const p = project();
		p.setPages([[]]);
		const job = await p.sync({ sync_type: "full_refresh", sync_type_config: {} });
		expect(job?.status).toBe("Completed");
		expect(p.memory.tables.size).toBe(0);
		expect(p.warehouse.state.schema("sch-1")?.table_id).toBeNull();
	});
});

describe("an append sync", () => {
	it("commits batch by batch, moves the cursor, and appends again what is read again (test_append_only_table)", async () => {
		const p = project();
		p.setPages([[charge("ch_2", 200, 20)], [charge("ch_1", 100, 10)]]);
		await p.sync();
		expect(p.memory.commits.get(ICEBERG)).toBe(2);
		expect(p.warehouse.state.schema("sch-1")?.sync_type_config).toMatchObject({
			incremental_field_last_value: 20,
			incremental_field_earliest_value: 10,
		});
		// The next run reads from where the cursor stopped.
		p.setPages([[charge("ch_2", 200, 20)]]);
		await p.sync();
		expect(p.reads.at(-1)?.cursor).toEqual({ last: 20, earliest: 10 });
		if (!hasIceberg) return;
		expect(readBack(p).map((row) => row.id)).toEqual(["ch_1", "ch_2", "ch_2"]);
	});
});

describe("a schema's table", () => {
	it("is its own, so rows a deleted source left under the same name are never appended to", async () => {
		const p = project();
		p.setPages([[charge("ch_1", 100, 10)]]);
		await p.sync();
		// The source deleted, its files left behind; another made with its prefix syncs the same table.
		p.warehouse.state.putSource(source({ id: "src-1", deleted: true }));
		p.warehouse.state.putSource(source({ id: "src-2" }));
		p.setPages([[charge("ch_7", 700, 70)]]);
		const job = await p.sync({ source_id: "src-2" }, "sch-2");
		expect(job?.status).toBe("Completed");
		expect(p.memory.commits.get("stripe_charge_sch_2")).toBe(1);
		expect(p.memory.commits.get(ICEBERG)).toBe(1);
		const table = p.warehouse.state.table(p.warehouse.state.schema("sch-2")?.table_id as string);
		expect(table).toMatchObject({ name: "stripe_charge", table: "stripe_charge_sch_2" });
		if (!hasIceberg) return;
		expect(readBack(p, "stripe_charge_sch_2").map((row) => row.id)).toEqual(["ch_7"]);
	});
});

describe("an incremental sync", () => {
	it("replaces on its first sync, then merges on the key, the last row of a key kept", async () => {
		const p = project();
		const incremental = {
			sync_type: "incremental" as const,
			sync_type_config: {
				incremental_field: "created",
				incremental_field_type: "integer" as const,
				primary_key_columns: ["id"],
			},
		};
		p.setPages([[charge("ch_1", 100, 10), charge("ch_2", 200, 20)]]);
		await p.sync(incremental);
		expect(p.memory.current(ICEBERG)?.summary.operation).toBe("overwrite");
		p.setPages([[charge("ch_2", 250, 30), charge("ch_3", 300, 31), charge("ch_2", 260, 32)]]);
		const job = await p.sync();
		// Two rows of ch_2 in the batch: the last kept.
		expect(job?.rows_synced).toBe(2);
		if (!hasIceberg) return;
		expect(readBack(p)).toEqual([
			{ id: "ch_1", amount: 100, metadata: '{"order":"ch_1"}' },
			{ id: "ch_2", amount: 260, metadata: '{"order":"ch_2"}' },
			{ id: "ch_3", amount: 300, metadata: '{"order":"ch_3"}' },
		]);
	});
});

describe("a failure", () => {
	it("that retrying cannot mend ends the job, turns the schema off, and leaves no staged files", async () => {
		const p = project();
		p.setPages([[charge("ch_1", 100, 10)], [charge("ch_0", 50, 5)]]);
		await p.sync({ sync_type: "full_refresh", sync_type_config: {} });
		const before = [...p.store.objects.keys()].filter((key) => key.includes("/data/")).sort();
		// The second run fails on its second page, after its first was staged.
		p.failAt(1, new Error("Invalid API Key provided: sk_test_***"));
		const failed = await p.sync();
		expect(failed).toMatchObject({
			status: "Failed",
			latest_error: "Your API key does not have permissions to access endpoint",
		});
		expect(p.warehouse.state.schema("sch-1")).toMatchObject({
			status: "Failed",
			should_sync: false,
		});
		expect([...p.store.objects.keys()].filter((key) => key.includes("/data/")).sort()).toEqual(
			before,
		);
		// The table is as the first run left it.
		expect(p.memory.commits.get(ICEBERG)).toBe(1);
	});

	it("after a full refresh's overwrite committed keeps the files the table's snapshot names", async () => {
		const p = project();
		p.setPages([[charge("ch_1", 100, 10)]]);
		await p.sync({ sync_type: "full_refresh", sync_type_config: {} });
		// The overwrite goes through; the object then never hears of it, and the sync fails.
		p.unanswered(true);
		p.setPages([[charge("ch_2", 200, 20)], [charge("ch_3", 300, 30)]]);
		const failed = await p.sync();
		expect(failed?.status).toBe("Failed");
		expect(p.memory.commits.get(ICEBERG)).toBe(2);
		expect(p.memory.current(ICEBERG)?.summary).toMatchObject({
			operation: "overwrite",
			"total-records": "2",
		});
		// Its two batches' files are the table's now: removing them would leave it unreadable.
		const staged = [...p.store.objects.keys()].filter((key) =>
			key.includes(`/data/${failed?.id}-`),
		);
		expect(staged).toHaveLength(2);
		if (!hasIceberg) return;
		expect(readBack(p).map((row) => row.id)).toEqual(["ch_2", "ch_3"]);
	});
});
