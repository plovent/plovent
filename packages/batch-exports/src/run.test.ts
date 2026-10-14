/**
 * A run against stand-ins (`fakes.fixture.ts`), held to what PostHog's S3
 * workflow tests hold its runs to (`products/batch_exports/backend/tests/
 * temporal/destinations/s3/` at `6e7cc9f`): the rows of the window, each
 * once, as JSON lines with JSON columns as objects; gzip and brotli; one
 * file and no manifest without a maximum size, numbered files and a manifest
 * listing them in order with one; an empty run completing with nothing
 * written; an S3 refusal failing the run with its type and message, the
 * upload aborted.
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import { afterAll, describe, expect, it } from "vitest";
import { fakeS3, memoryBucket, runObject, S3_CREDENTIALS, S3_NOW, steps } from "./fakes.fixture.ts";
import { runBatchExport, slicesOf } from "./run.ts";
import { MAX_KEPT_TEXT } from "./store.ts";
import type { BatchExport, Run } from "./types.ts";

const at = (iso: string) => Date.parse(iso);
const START = at("2024-01-01T10:00:00Z");
const END = at("2024-01-01T11:00:00Z");

function exported(config: Partial<BatchExport["destination"]["config"]> = {}): BatchExport {
	return {
		id: "export-1",
		name: "my export",
		model: "events",
		destination: {
			type: "S3Compatible",
			config: {
				bucket_name: "bucket",
				region: "auto",
				prefix: "posthog/{table}/{year}/{month}/{day}",
				compression: null,
				file_format: "JSONLines",
				max_file_size_mb: null,
				...config,
			},
			integration: 1,
		},
		interval: "hour",
		paused: false,
		deleted: false,
		created_at: 0,
		last_updated_at: 0,
		last_paused_at: null,
		start_at: null,
		end_at: null,
		filters: null,
		timezone: "UTC",
		interval_offset: null,
		created_by: null,
	};
}

const RUN: Run = {
	id: "run-1",
	batch_export_id: "export-1",
	status: "Starting",
	records_completed: null,
	records_failed: null,
	bytes_exported: null,
	latest_error: null,
	data_interval_start: START,
	data_interval_end: END,
	records_total_count: null,
	backfill_id: null,
	created_at: 0,
	finished_at: null,
	last_updated_at: 0,
};

/** Rows as Basin SQL answers the export query, by slice, or by a page of distinct ids. */
function rowsBy(rows: Record<string, unknown>[]) {
	return async (
		_exported: BatchExport,
		start: number | null,
		end: number,
		page?: { after: string | null; last: string },
	) =>
		(async function* () {
			for (const row of rows) {
				const arrived = Date.parse(String(row._inserted_at));
				const id = String(row.distinct_id);
				if (page && ((page.after !== null && id <= page.after) || id > page.last)) continue;
				if ((start === null || arrived >= start) && arrived < end) yield JSON.stringify(row);
			}
		})();
}

/** Where each page of everyone ends, as the page query answers it: by the rows' distinct ids, in order. */
function pagesBy(rows: Record<string, unknown>[], asked: Array<string | null> = []) {
	const ids = [...new Set(rows.map((row) => String(row.distinct_id)))].sort();
	return async (_exported: BatchExport, after: string | null, size: number) => {
		asked.push(after);
		const next = ids.filter((id) => after === null || id > after).slice(0, size);
		return { last: next.at(-1) ?? null, ids: next.length };
	};
}

function row(
	n: number,
	minute: number,
	extra: Record<string, unknown> = {},
): Record<string, unknown> {
	return {
		uuid: `uuid-${n}`,
		timestamp: `2024-01-01T10:${String(minute).padStart(2, "0")}:00.000Z`,
		_inserted_at: `2024-01-01T10:${String(minute).padStart(2, "0")}:01.000Z`,
		created_at: `2024-01-01T10:${String(minute).padStart(2, "0")}:01.000Z`,
		event: "$pageview",
		properties: JSON.stringify({ $browser: "Chrome", n }),
		distinct_id: `d-${n}`,
		person_properties: JSON.stringify({ email: `p${n}@example.com` }),
		elements_chain: null,
		person_id: `person-${n}`,
		...extra,
	};
}

async function runWith(
	exportedOne: BatchExport,
	rows: Record<string, unknown>[],
	options: Parameters<typeof fakeS3>[0] = {},
	extra: { run?: Run; pageIds?: number; pagesAsked?: Array<string | null> } = {},
) {
	const s3 = fakeS3(options);
	const stage = memoryBucket();
	const object = runObject(extra.run ?? RUN, exportedOne);
	const kept = steps();
	await runBatchExport(
		kept,
		{
			object: object.object,
			read: rowsBy(rows),
			pageEnd: pagesBy(rows, extra.pagesAsked),
			...(extra.pageIds === undefined ? {} : { pageIds: extra.pageIds }),
			stage: stage.bucket,
			credentials: async () => ({
				...S3_CREDENTIALS,
				endpointUrl: "https://acct.r2.cloudflarestorage.com",
			}),
			fetch: s3.fetch,
			now: () => S3_NOW,
		},
		{ project: "p", exportId: "export-1", runId: "run-1" },
	);
	return { s3, stage, object, kept };
}

const KEY = "bucket/posthog/events/2024/01/01/2024-01-01T10:00:00+00:00-2024-01-01T11:00:00+00:00";

describe("a run", () => {
	it("writes the window's rows once each, as JSON lines, and completes", async () => {
		const rows = [row(1, 5), row(2, 20), row(2, 20), row(3, 50)];
		const { s3, stage, object, kept } = await runWith(exported(), rows);
		const lines = new TextDecoder()
			.decode(s3.objects.get(`${KEY}.jsonl`))
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line));
		expect(lines.map((line) => line.uuid)).toEqual(["uuid-1", "uuid-2", "uuid-3"]);
		expect(lines[0]).toEqual({
			uuid: "uuid-1",
			timestamp: "2024-01-01T10:05:00+00:00",
			_inserted_at: "2024-01-01T10:05:01+00:00",
			created_at: "2024-01-01T10:05:01+00:00",
			event: "$pageview",
			properties: { $browser: "Chrome", n: 1 },
			distinct_id: "d-1",
			person_properties: { email: "p1@example.com" },
			elements_chain: null,
			person_id: "person-1",
		});
		expect(object.finished).toEqual([
			{
				status: "Completed",
				records_completed: 3,
				bytes_exported: s3.objects.get(`${KEY}.jsonl`)?.length,
			},
		]);
		// No manifest without a maximum size, and the stage cleared.
		expect([...s3.objects.keys()]).toEqual([`${KEY}.jsonl`]);
		expect(stage.objects.size).toBe(0);
		expect(kept.names).toEqual([
			"start",
			"stage 0",
			"stage 1",
			"stage 2",
			"stage 3",
			"log staged",
			"upload",
			"finish",
		]);
	});

	it.each([
		["gzip", ".jsonl.gz", gunzipSync],
		["brotli", ".jsonl.br", brotliDecompressSync],
	] as const)("compresses with %s", async (compression, extension, decompress) => {
		const { s3 } = await runWith(exported({ compression }), [row(1, 5), row(2, 6)]);
		const bytes = s3.objects.get(`${KEY}${extension}`) as Uint8Array;
		const lines = new TextDecoder().decode(decompress(bytes)).trim().split("\n");
		expect(lines.map((line) => JSON.parse(line).uuid)).toEqual(["uuid-1", "uuid-2"]);
	});

	it("splits files just past the maximum size, numbers them, and lists them in a manifest", async () => {
		// Rows a little over 128 KiB, a maximum of 1 MB: a file ends after its eighth row, just past it.
		const big = (n: number) =>
			row(n, n % 60, { properties: JSON.stringify({ pad: "x".repeat(128 * 1024), n }) });
		const rows = Array.from({ length: 25 }, (_, n) => big(n));
		const { s3, object } = await runWith(exported({ max_file_size_mb: 1 }), rows);
		const files = [...s3.objects.keys()].filter((key) => key.endsWith(".jsonl")).sort();
		expect(files.map((key) => key.slice(KEY.length))).toEqual([
			"-0.jsonl",
			"-1.jsonl",
			"-2.jsonl",
			"-3.jsonl",
		]);
		for (const key of files.slice(0, -1))
			expect(s3.objects.get(key)?.length).toBeGreaterThanOrEqual(1024 * 1024);
		const manifest = JSON.parse(new TextDecoder().decode(s3.objects.get(`${KEY}_manifest.json`)));
		expect(manifest).toEqual({ files: files.map((key) => key.slice("bucket/".length)) });
		const total = files.reduce(
			(n, key) => n + new TextDecoder().decode(s3.objects.get(key)).trim().split("\n").length,
			0,
		);
		expect(total).toBe(25);
		expect(object.finished[0]).toMatchObject({ status: "Completed", records_completed: 25 });
	});

	it("writes the persons model's rows as PostHog's persons query answers them, its window read whole", async () => {
		const persons = { ...exported(), model: "persons" as const };
		const person = (n: number, minute: number) => ({
			team_id: "p",
			distinct_id: `d-${n}`,
			person_id: `person-${n}`,
			properties: JSON.stringify({ email: `p${n}@example.com` }),
			person_distinct_id_version: "1",
			person_version: 2,
			created_at: "2023-12-01T00:00:00.000Z",
			_inserted_at: `2024-01-01T10:${String(minute).padStart(2, "0")}:00.000Z`,
			is_deleted: false,
		});
		const { s3, kept } = await runWith(persons, [person(1, 5), person(2, 40)]);
		const lines = new TextDecoder()
			.decode(s3.objects.get(`${KEY.replace("/events/", "/persons/")}.jsonl`))
			.trim()
			.split("\n");
		expect(lines.map((line) => JSON.parse(line).distinct_id)).toEqual(["d-1", "d-2"]);
		// Its columns in its query's order, its counts numbers, its times Python's.
		expect(lines[0]).toBe(
			JSON.stringify({
				team_id: "p",
				distinct_id: "d-1",
				person_id: "person-1",
				properties: { email: "p1@example.com" },
				person_distinct_id_version: 1,
				person_version: 2,
				created_at: "2023-12-01T00:00:00+00:00",
				_inserted_at: "2024-01-01T10:05:00+00:00",
				is_deleted: false,
			}),
		);
		expect(kept.names).toEqual(["start", "stage 0", "log staged", "upload", "finish"]);
	});

	describe("from the beginning of time, everyone", () => {
		const persons = (config: Partial<BatchExport["destination"]["config"]> = {}) => ({
			...exported(config),
			model: "persons" as const,
		});
		const EVERYONE: Run = { ...RUN, data_interval_start: null };
		const END_KEY = "2024-01-01T11:00:00+00:00";
		const fileKey = (n: number, extension: string) =>
			`bucket/posthog/persons/2024/01/01/None-${END_KEY}-${n}.${extension}`;
		/** Ten people, the latest arrived an hour before the end, the earliest three days before it. */
		const people = Array.from({ length: 10 }, (_, n) => ({
			team_id: "p",
			distinct_id: `d-${String(n).padStart(2, "0")}`,
			person_id: `person-${n}`,
			properties: JSON.stringify({ email: `p${n}@example.com` }),
			person_distinct_id_version: "0",
			person_version: 1,
			created_at: "2023-12-01T00:00:00.000Z",
			_inserted_at: new Date(END - (1 + n * 7) * 3_600_000).toISOString(),
			is_deleted: false,
		}));
		const manifestOf = (s3: ReturnType<typeof fakeS3>) =>
			JSON.parse(
				new TextDecoder().decode(
					s3.objects.get(`bucket/posthog/persons/2024/01/01/None-${END_KEY}_manifest.json`),
				),
			) as { files: string[] };

		for (const compression of [null, "gzip", "brotli"] as const) {
			it(`test_s3_export_workflow_backfill_earliest_persons_with_local_object_storage[${compression}]`, async () => {
				// Persons who changed long before the end are backfilled too, every one of them.
				expect(people.some((one) => END - Date.parse(one._inserted_at) > 12 * 3_600_000)).toBe(
					true,
				);
				const { s3, object } = await runWith(
					persons({ compression }),
					people,
					{},
					{ run: EVERYONE, pageIds: 4 },
				);
				const decode = (bytes: Uint8Array) =>
					compression === "gzip"
						? gunzipSync(bytes)
						: compression === "brotli"
							? brotliDecompressSync(bytes)
							: bytes;
				const ids = manifestOf(s3).files.flatMap((key) =>
					new TextDecoder()
						.decode(decode(s3.objects.get(`bucket/${key}`) as Uint8Array))
						.trim()
						.split("\n")
						.map((line) => JSON.parse(line).distinct_id as string),
				);
				expect(ids.sort()).toEqual(people.map((one) => one.distinct_id));
				expect(object.finished).toEqual([
					expect.objectContaining({ status: "Completed", records_completed: 10 }),
				]);
			});
		}

		it("goes a page of distinct ids a step, a file a page, numbered, listed in a manifest, and clears its stage", async () => {
			const asked: Array<string | null> = [];
			const { s3, stage, kept } = await runWith(
				persons(),
				people,
				{},
				{
					run: EVERYONE,
					pageIds: 4,
					pagesAsked: asked,
				},
			);
			expect(kept.names).toEqual([
				"start",
				"stage 0",
				"upload 0",
				"stage 1",
				"upload 1",
				"stage 2",
				"upload 2",
				"log staged",
				"manifest",
				"finish",
			]);
			// Four ids a page, each after the last: the third page, of two, is the last.
			expect(asked).toEqual([null, "d-03", "d-07"]);
			expect(manifestOf(s3).files).toEqual(
				[0, 1, 2].map((n) => fileKey(n, "jsonl").slice("bucket/".length)),
			);
			expect([...s3.objects.keys()].filter((key) => key.endsWith(".jsonl"))).toEqual(
				[0, 1, 2].map((n) => fileKey(n, "jsonl")),
			);
			expect(stage.objects.size).toBe(0);
		});

		it("asks once more where the last page is full, and finds no one", async () => {
			const asked: Array<string | null> = [];
			const { kept } = await runWith(
				persons(),
				people.slice(0, 8),
				{},
				{
					run: EVERYONE,
					pageIds: 4,
					pagesAsked: asked,
				},
			);
			expect(asked).toEqual([null, "d-03", "d-07"]);
			expect(kept.names.filter((name) => name.startsWith("upload"))).toEqual([
				"upload 0",
				"upload 1",
			]);
		});

		it("tries a page whose upload failed again alone, never reading its page again", async () => {
			let parts = 0;
			const failPart = () =>
				++parts === 2
					? new Response("<Error><Code>InternalError</Code><Message>try again</Message></Error>", {
							status: 500,
						})
					: null;
			const reads: string[] = [];
			const s3 = fakeS3({ failPart });
			const stage = memoryBucket();
			const object = runObject(EVERYONE, persons());
			const kept = steps();
			const read = rowsBy(people);
			await runBatchExport(
				kept,
				{
					object: object.object,
					read: async (exportedOne, start, end, page) => {
						reads.push(page?.last ?? "window");
						return read(exportedOne, start, end, page);
					},
					pageEnd: pagesBy(people),
					pageIds: 4,
					stage: stage.bucket,
					credentials: async () => ({
						...S3_CREDENTIALS,
						endpointUrl: "https://acct.r2.cloudflarestorage.com",
					}),
					fetch: s3.fetch,
					now: () => S3_NOW,
				},
				{ project: "p", exportId: "export-1", runId: "run-1" },
			);
			// Each page read once, though the second page's upload was tried twice.
			expect(reads).toEqual(["d-03", "d-07", "d-09"]);
			expect(object.finished).toEqual([
				expect.objectContaining({ status: "Completed", records_completed: 10 }),
			]);
			expect(s3.objects.has(fileKey(1, "jsonl"))).toBe(true);
		});

		it("of no one writes nothing, no manifest either, and completes", async () => {
			const { s3, object, kept } = await runWith(persons(), [], {}, { run: EVERYONE, pageIds: 4 });
			expect(kept.names).toEqual(["start", "stage 0", "log staged", "finish"]);
			expect(s3.objects.size).toBe(0);
			expect(object.finished).toEqual([
				{ status: "Completed", records_completed: 0, bytes_exported: 0 },
			]);
		});
	});

	it("an empty run writes nothing and completes with 0 records and 0 bytes", async () => {
		const { s3, object } = await runWith(exported(), []);
		expect(s3.objects.size).toBe(0);
		expect(object.finished).toEqual([
			{ status: "Completed", records_completed: 0, bytes_exported: 0 },
		]);
	});

	it("fails the run with S3's refusal, the upload aborted", async () => {
		const failPart = () =>
			new Response("<Error><Code>AccessDenied</Code><Message>Access Denied</Message></Error>", {
				status: 403,
			});
		const { s3, object, stage } = await runWith(exported(), [row(1, 5)], { failPart });
		expect(object.finished).toEqual([
			{
				status: "Failed",
				latest_error:
					"ClientError: An error occurred (AccessDenied) when calling the UploadPart operation: Access Denied",
			},
		]);
		expect(s3.aborted.length).toBeGreaterThan(0);
		expect(stage.objects.size).toBe(0);
	});

	it("keeps 10,000 characters of a refusal whose message is any length an S3 server sends", async () => {
		const failPart = () =>
			new Response(
				`<Error><Code>AccessDenied</Code><Message>${"no ".repeat(1_000_000)}</Message></Error>`,
				{ status: 403 },
			);
		const { object } = await runWith(exported(), [row(1, 5)], { failPart });
		const latest = (object.finished[0] as { latest_error: string }).latest_error;
		expect(latest).toHaveLength(MAX_KEPT_TEXT);
		expect(latest.startsWith("ClientError: An error occurred (AccessDenied) when calling")).toBe(
			true,
		);
		expect(latest.endsWith("... (truncated)")).toBe(true);
	});

	it("leaves S3 failing to be retried, the run FailedRetryable where the retries ran out", async () => {
		const failPart = () =>
			new Response(
				"<Error><Code>SlowDown</Code><Message>Please reduce your request rate.</Message></Error>",
				{ status: 503 },
			);
		const { object } = await runWith(exported(), [row(1, 5)], { failPart });
		expect(object.finished).toEqual([
			{
				status: "FailedRetryable",
				latest_error:
					"ClientError: An error occurred (SlowDown) when calling the UploadPart operation: Please reduce your request rate.",
			},
		]);
	});
});

const hasDuckDb = (() => {
	try {
		execFileSync("duckdb", ["--version"], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
})();

describe.skipIf(!hasDuckDb)("a run writing Parquet, as DuckDB reads it", () => {
	const dir = mkdtempSync(join(tmpdir(), "batch-parquet-"));
	afterAll(() => rmSync(dir, { recursive: true, force: true }));
	let n = 0;
	/** A file as DuckDB reads it: its rows, and its column chunks' codecs. */
	const read = (bytes: Uint8Array | undefined, select: string) => {
		const path = join(dir, `f${++n}.parquet`);
		writeFileSync(path, bytes as Uint8Array);
		const query = (sql: string) =>
			JSON.parse(
				// A UTC timestamp's text in UTC, wherever the test runs.
				execFileSync("duckdb", ["-json", "-c", `SET TimeZone = 'UTC'; ${sql}`], {
					encoding: "utf8",
				}) || "[]",
			) as Array<Record<string, unknown>>;
		return {
			rows: query(`SELECT ${select} FROM read_parquet('${path}')`),
			codecs: [
				...new Set(
					query(`SELECT compression FROM parquet_metadata('${path}')`).map((r) => r.compression),
				),
			],
			types: query(
				`SELECT name, type, logical_type FROM parquet_schema('${path}') WHERE name <> 'schema'`,
			),
		};
	};

	it("writes the window's rows once each, typed as PostHog's, compressed inside, named without the codec", async () => {
		const { s3, object } = await runWith(
			exported({ file_format: "Parquet", compression: "zstd" }),
			[row(1, 5), row(2, 20), row(2, 20), row(3, 50)],
		);
		expect([...s3.objects.keys()]).toEqual([`${KEY}.parquet`]);
		const file = read(
			s3.objects.get(`${KEY}.parquet`),
			"uuid, strftime(timestamp, '%Y-%m-%dT%H:%M:%S') AS timestamp, event, properties, person_id",
		);
		expect(file.rows).toEqual([
			{
				uuid: "uuid-1",
				timestamp: "2024-01-01T10:05:00",
				event: "$pageview",
				properties: '{"$browser":"Chrome","n":1}',
				person_id: "person-1",
			},
			{
				uuid: "uuid-2",
				timestamp: "2024-01-01T10:20:00",
				event: "$pageview",
				properties: '{"$browser":"Chrome","n":2}',
				person_id: "person-2",
			},
			{
				uuid: "uuid-3",
				timestamp: "2024-01-01T10:50:00",
				event: "$pageview",
				properties: '{"$browser":"Chrome","n":3}',
				person_id: "person-3",
			},
		]);
		expect(file.codecs).toEqual(["ZSTD"]);
		expect(file.types.find((t) => t.name === "timestamp")?.type).toBe("INT64");
		expect(object.finished[0]).toMatchObject({ status: "Completed", records_completed: 3 });
	});

	it("splits at the row group that takes a file past the maximum size, and lists the files in a manifest", async () => {
		const big = (i: number) =>
			row(i, i % 60, { properties: JSON.stringify({ pad: "x".repeat(400 * 1024), i }) });
		const rows = Array.from({ length: 6 }, (_, i) => big(i));
		const { s3, object } = await runWith(
			exported({ file_format: "Parquet", max_file_size_mb: 1 }),
			rows,
		);
		const files = [...s3.objects.keys()].filter((key) => key.endsWith(".parquet")).sort();
		expect(files.length).toBeGreaterThan(1);
		for (const key of files.slice(0, -1))
			expect(s3.objects.get(key)?.length).toBeGreaterThanOrEqual(1024 * 1024);
		const manifest = JSON.parse(new TextDecoder().decode(s3.objects.get(`${KEY}_manifest.json`)));
		expect(manifest).toEqual({ files: files.map((key) => key.slice("bucket/".length)) });
		const ids = files.flatMap((key) =>
			read(s3.objects.get(key), "uuid").rows.map((r) => r.uuid as string),
		);
		expect(ids.sort()).toEqual(rows.map((r) => r.uuid as string).sort());
		expect(object.finished[0]).toMatchObject({ status: "Completed", records_completed: 6 });
	});

	it("writes the persons model typed: versions 64-bit, deletion a boolean", async () => {
		const persons = {
			...exported({ file_format: "Parquet", compression: "snappy" }),
			model: "persons" as const,
		};
		const { s3 } = await runWith(persons, [
			{
				team_id: "p",
				distinct_id: "d-1",
				person_id: "person-1",
				properties: JSON.stringify({ email: "p1@example.com" }),
				person_distinct_id_version: "1",
				person_version: 2,
				created_at: "2023-12-01T00:00:00.000Z",
				_inserted_at: "2024-01-01T10:05:00.000Z",
				is_deleted: false,
			},
		]);
		const file = read(
			s3.objects.get(`${KEY.replace("/events/", "/persons/")}.parquet`),
			"distinct_id, person_distinct_id_version, person_version, is_deleted, properties",
		);
		expect(file.rows).toEqual([
			{
				distinct_id: "d-1",
				person_distinct_id_version: 1,
				person_version: 2,
				is_deleted: false,
				properties: '{"email":"p1@example.com"}',
			},
		]);
		expect(file.codecs).toEqual(["SNAPPY"]);
	});
});

describe("slices", () => {
	it("cuts an hour in quarters, a day in hours, and a backfill from the beginning not at all", () => {
		expect(slicesOf("hour", START, END)).toHaveLength(4);
		expect(slicesOf("every 5 minutes", START, START + 300_000)).toEqual([[START, START + 300_000]]);
		expect(slicesOf("day", START, START + 86_400_000)).toHaveLength(24);
		expect(slicesOf("day", null, END)).toEqual([[null, END]]);
		// The persons model's window is read whole, as PostHog's query reads it.
		expect(slicesOf("hour", START, END, "persons")).toEqual([[START, END]]);
	});
});
