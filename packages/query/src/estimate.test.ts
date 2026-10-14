import { describe, expect, it } from "vitest";
import { MIN_BILLED_BYTES, PRICE_PER_BYTE } from "./budget.ts";
import { type DataFile, estimateScans, type TableFiles } from "./estimate.ts";

const HOUR = 3_600_000;
const T = Date.parse("2026-09-25T00:00:00Z");

/**
 * A data file of two hours' arrivals, `properties` its heaviest column: one
 * row group, a 1,000-byte footer, and 188 bytes of page index, 47 for each of
 * its four columns' one page.
 */
function data(from: number, fields: Partial<DataFile> = {}): DataFile {
	return {
		content: 0,
		file_size: 16_188,
		record_count: 1_000,
		ingest: { min: from, max: from + 2 * HOUR - 1 },
		columns: { __ingest_ts: 500, event: 1_500, timestamp: 1_000, properties: 12_000 },
		...fields,
	};
}

const events: TableFiles = {
	snapshot_id: "1",
	files: [data(T), data(T + 2 * HOUR), data(T + 4 * HOUR)],
};

const window = (from: number, to: number) => ({ from: new Date(from), to: new Date(to) });

describe("an estimate from the manifests", () => {
	it("reads the named columns of the files a window reaches, and each one's footer", () => {
		const estimate = estimateScans(
			[{ table: "events", columns: ["event", "__ingest_ts"], ingest: window(T, T + 4 * HOUR) }],
			{ events },
		);
		// Two files: (1,500 + 500) of columns and 1,000 of footer apiece.
		expect(estimate).toEqual({
			bytes: 6_000,
			files: 2,
			billed_bytes: MIN_BILLED_BYTES,
			cost_usd: MIN_BILLED_BYTES * PRICE_PER_BYTE,
		});
	});

	it("keeps a file whose last arrival is the window's first instant, and not one starting at its end", () => {
		const last = events.files[0]?.ingest?.max as number;
		const touching = estimateScans(
			[{ table: "events", columns: ["event"], ingest: window(last, last + 1) }],
			{ events },
		);
		expect(touching?.files).toBe(1);
		const before = estimateScans(
			[{ table: "events", columns: ["event"], ingest: window(T - HOUR, T) }],
			{ events },
		);
		expect(before?.files).toBe(0);
	});

	it("reads every file when the scan prunes on nothing, or a file's arrivals are unknown", () => {
		const all = estimateScans([{ table: "events", columns: ["properties"] }], { events });
		expect(all?.files).toBe(3);
		expect(all?.bytes).toBe(3 * 13_000);
		const unknown: TableFiles = { snapshot_id: "1", files: [data(T, { ingest: null })] };
		const pruned = estimateScans(
			[{ table: "events", columns: ["event"], ingest: window(T + 10 * HOUR, T + 11 * HOUR) }],
			{ events: unknown },
		);
		expect(pruned?.files).toBe(1);
	});

	it("reads delete files whole, and a table scanned twice twice", () => {
		const deletes: TableFiles = {
			snapshot_id: "2",
			files: [
				data(T),
				{
					content: 2,
					file_size: 700,
					record_count: 3,
					ingest: { min: T, max: T + 24 * HOUR - 1 },
					columns: {},
				},
			],
		};
		const scan = { table: "events" as const, columns: ["event"], ingest: window(T, T + HOUR) };
		expect(estimateScans([scan], { events: deletes })?.bytes).toBe(1_500 + 1_000 + 700);
		expect(estimateScans([scan, scan], { events: deletes })).toMatchObject({
			bytes: 2 * (1_500 + 1_000 + 700),
			files: 4,
		});
	});

	it("bills above the minimum at R2 SQL's price", () => {
		const big: TableFiles = {
			snapshot_id: "1",
			files: [data(T, { file_size: 40_001_047, columns: { properties: 40_000_000 } })],
		};
		const estimate = estimateScans([{ table: "events", columns: ["properties"] }], { events: big });
		expect(estimate).toMatchObject({ bytes: 40_001_000, billed_bytes: 40_001_000 });
		expect(estimate?.cost_usd).toBeCloseTo(40_001_000 * PRICE_PER_BYTE, 12);
	});

	it("reads the manifest list for every scan, and the manifests whose partitions the window meets", () => {
		const day = 24 * HOUR;
		const listed: TableFiles = {
			...events,
			list_bytes: 2_345,
			manifests: [
				{ bytes: 6_000, ingest: { min: T, max: T + day - 1 } },
				{ bytes: 7_000, ingest: { min: T - day, max: T - 1 } },
				{ bytes: 8_000, ingest: null },
			],
		};
		const today = estimateScans(
			[{ table: "events", columns: ["event"], ingest: window(T, T + HOUR) }],
			{ events: listed },
		);
		// One data file (1,500 + 1,000), the list, today's manifest, and the one it cannot rule out.
		expect(today?.bytes).toBe(2_500 + 2_345 + 6_000 + 8_000);
		const yesterday = estimateScans(
			[{ table: "events", columns: ["event"], ingest: window(T - HOUR, T) }],
			{ events: listed },
		);
		expect(yesterday).toMatchObject({ bytes: 2_345 + 7_000 + 8_000, files: 0 });
	});

	it("reads the files and manifests of a window's late ranges too", () => {
		const day = 24 * HOUR;
		const later = data(T + 3 * day);
		const listed: TableFiles = {
			...events,
			files: [...events.files, later],
			manifests: [
				{ bytes: 6_000, ingest: { min: T, max: T + day - 1 } },
				{ bytes: 7_000, ingest: { min: T + 3 * day, max: T + 4 * day - 1 } },
			],
		};
		const scan = { table: "events" as const, columns: ["event"], ingest: window(T, T + HOUR) };
		const within = estimateScans([scan], { events: listed });
		// One data file (1,500 + 1,000) and today's manifest.
		expect(within).toMatchObject({ bytes: 2_500 + 6_000, files: 1 });
		const late = estimateScans([{ ...scan, late: [window(T + 3 * day, T + 3 * day + HOUR)] }], {
			events: listed,
		});
		// And the late file (1,500 + 1,000), and its day's manifest.
		expect(late).toMatchObject({ bytes: 2_500 + 6_000 + 2_500 + 7_000, files: 2 });
	});

	it("skips a file whose rows happened outside the window, where a scan prunes on that", () => {
		// The first-seen table: rows arrive long after they happen, so only
		// `timestamp` says which files a window reaches.
		const firsts: TableFiles = {
			snapshot_id: "1",
			files: [
				data(T, { ingest: null, happened: { min: T - 48 * HOUR, max: T - 24 * HOUR } }),
				data(T, { ingest: null, happened: { min: T, max: T + HOUR } }),
				data(T, { ingest: null }),
			],
		};
		const scan = {
			table: "firsts" as const,
			columns: ["properties"],
			happened: window(T, T + 24 * HOUR),
		};
		// The second, and the third, whose bounds are unknown.
		expect(estimateScans([scan], { firsts })?.files).toBe(2);
		expect(estimateScans([{ ...scan, happened: undefined }], { firsts })?.files).toBe(3);
	});

	it("reads a file whole where its manifest gives no column sizes, as a synced table's", () => {
		const charges: TableFiles = {
			snapshot_id: "1",
			files: [data(T, { file_size: 9_000, columns: {}, ingest: null })],
		};
		const scan = { table: "warehouse:warehouse.stripe_charge" as const, columns: ["id", "amount"] };
		expect(estimateScans([scan], { [scan.table]: charges })).toMatchObject({
			bytes: 9_000,
			files: 1,
		});
	});

	it("does not guess at a table whose files it was not given", () => {
		expect(
			estimateScans(
				[
					{ table: "events", columns: ["event"] },
					{ table: "person_overrides", columns: ["from_person_key", "person_key"] },
				],
				{ events },
			),
		).toBeNull();
	});

	it("reads a footer without its page index: 47 bytes a page of each column, a page to 20,000 rows of a row group", () => {
		// Two row groups of 25,000 rows: two pages each, of each of four columns.
		const file = data(T, {
			record_count: 50_000,
			row_groups: 2,
			file_size: 15_000 + 1_000 + 47 * 4 * 2 * 2,
		});
		const estimate = estimateScans([{ table: "events", columns: ["event"] }], {
			events: { snapshot_id: "1", files: [file] },
		});
		expect(estimate?.bytes).toBe(1_500 + 1_000);
	});

	describe("the columns", () => {
		// Stored in this order; `event_id` and `person_id` between the rest.
		const order = [
			"__ingest_ts",
			"event_id",
			"event",
			"timestamp",
			"person_id",
			"person_key",
			"properties",
		];
		const sizes = {
			__ingest_ts: 500,
			event_id: 30_000,
			event: 1_500,
			timestamp: 1_000,
			person_id: 8_000,
			person_key: 4_000,
			properties: 12_000,
		};
		const all = Object.values(sizes).reduce((a, b) => a + b, 0);
		const file = (fields: Partial<DataFile> = {}) =>
			data(T, { columns: sizes, file_size: all + 1_000 + 47 * 7, ...fields });
		const read = (columns: string[], files: DataFile[] = [file()], known = order) =>
			estimateScans([{ table: "events", columns, ingest: window(T, T + 2 * HOUR) }], {
				events: { snapshot_id: "1", files, order: known },
			})?.bytes;

		it("of a predicate are read each alone", () => {
			// The window's, the arrivals' and the names' columns: no run between them.
			expect(read(["__ingest_ts", "timestamp", "event"])).toBe(500 + 1_000 + 1_500 + 1_000);
		});

		it("others are read as a run, with what is stored between them", () => {
			// `event_id` to `person_key`: everything from the one to the other.
			expect(read(["event_id", "person_key"])).toBe(30_000 + 1_500 + 1_000 + 8_000 + 4_000 + 1_000);
			// Beside a predicate's, which are read alone as well.
			expect(read(["timestamp", "person_key", "properties"])).toBe(1_000 + 4_000 + 12_000 + 1_000);
		});

		it("are read apart where what lies between holds a mebibyte or more of a row group", () => {
			const wide = { ...sizes, person_id: 2 * 1024 * 1024 - 10_000 };
			const total = Object.values(wide).reduce((a, b) => a + b, 0);
			const one = data(T, { columns: wide, file_size: total + 1_000 + 47 * 7 });
			expect(read(["event_id", "person_key"], [one])).toBe(30_000 + 4_000 + 1_000);
			// Over two row groups, a mebibyte of each: read together again.
			const halved = { ...one, row_groups: 2, file_size: total + 1_000 + 47 * 7 * 2 };
			expect(read(["event_id", "person_key"], [halved])).toBe(
				30_000 + 1_500 + 1_000 + (2 * 1024 * 1024 - 10_000) + 4_000 + 1_000,
			);
		});

		it("are read alone where the table's order is not known", () => {
			expect(read(["event_id", "person_key"], [file()], [])).toBe(30_000 + 4_000 + 1_000);
		});
	});

	it("skips a file whose events' names hold none of those a scan names, by their bytes", () => {
		const named = data(T, { names: { min: "$autocapture", max: "form_submitted" } });
		const scan = (names?: string[]) =>
			estimateScans(
				[
					{
						table: "events",
						columns: ["event"],
						ingest: window(T, T + HOUR),
						...(names ? { names } : {}),
					},
				],
				{ events: { snapshot_id: "1", files: [named] } },
			)?.files;
		expect(scan(["$pageview"])).toBe(1);
		expect(scan(["late check", "zzz"])).toBe(0);
		expect(scan(["late check", "$identify"])).toBe(1);
		expect(scan()).toBe(1);
		// An emoji is past U+FFFD in UTF-8, as Iceberg orders bounds, and before it in UTF-16.
		const wide = data(T, { names: { min: "a", max: "\uFFFD" } });
		expect(
			estimateScans([{ table: "events", columns: ["event"], names: ["\u{1F600}"] }], {
				events: { snapshot_id: "1", files: [wide] },
			})?.files,
		).toBe(0);
	});

	it("skips a file by a derived table's own bounds", () => {
		const rows = (slice: number) =>
			data(T, { ingest: null, bounds: { slice: { min: slice, max: slice + HOUR - 1 } } });
		const counts: TableFiles = { snapshot_id: "1", files: [rows(T), rows(T + 5 * HOUR)] };
		const estimate = estimateScans(
			[{ table: "counts", columns: ["event"], bounds: { slice: window(T, T + 2 * HOUR) } }],
			{ counts },
		);
		expect(estimate?.files).toBe(1);
	});

	it("reads the row groups of a file a window cuts through, and one more", () => {
		// Ten row groups over ten hours of arrivals; a window of three of them.
		const long = data(T, {
			ingest: { min: T, max: T + 10 * HOUR - 1 },
			row_groups: 10,
			file_size: 15_000 + 1_000 + 47 * 4 * 10,
		});
		const estimate = estimateScans(
			[{ table: "events", columns: ["properties"], ingest: window(T + 2 * HOUR, T + 5 * HOUR) }],
			{ events: { snapshot_id: "1", files: [long] } },
		);
		expect(estimate?.bytes).toBe(1_000 + 12_000 * 0.4);
	});

	it("counts a column named twice once, and one the table lacks as nothing", () => {
		const estimate = estimateScans(
			[{ table: "events", columns: ["event", "event", "nothing"], ingest: window(T, T + HOUR) }],
			{ events },
		);
		expect(estimate?.bytes).toBe(1_500 + 1_000);
	});
});
