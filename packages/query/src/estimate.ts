/**
 * What a plan will read, from the tables' own manifests, before it runs.
 *
 * R2 SQL's `bytes_scanned`, measured against the test deployment file by file
 * and query by query on 2026-09-25 and again on 2026-10-01, is:
 *
 * - **The snapshot's manifest list, and each manifest** the list's partition
 *   summaries cannot rule out. Exactly: a query whose files are all ruled out
 *   by their bounds read 31,348 bytes, as estimated.
 * - **Each data file's footer**, for every file its bounds cannot rule out:
 *   by `__ingest_ts`, `timestamp`, any other column a predicate bounds, and
 *   `event` where a query names its events. A footer is what a file holds
 *   beyond its columns' data, less the page index, which R2 SQL reads only
 *   with the columns it reads: about 47 bytes a page of each column, measured
 *   over 29 files of four tables, and a page holds at most 20,000 rows.
 * - **The columns**, two ways. Each column a predicate reads — the window's,
 *   the arrivals', the events' names — is read alone, before the rest. The
 *   rest are read as runs: columns stored within a mebibyte of each other in a
 *   row group are fetched as one range, the columns between them too
 *   (`object_store`'s coalescing, under DataFusion). Measured, `event` and
 *   `person_key` read 336,563 bytes of a file where the two hold 85,890, all
 *   but 4,117 of the difference the five columns between them.
 * - **Of a file a window cuts through**, the row groups that hold it, and one
 *   more where it starts inside one.
 *
 * A column a scan names is one the answer uses: R2 SQL reads no column a
 * query selects and never uses, so the builders name none (`Scan.columns`).
 *
 * What it does not model — a row group skipped inside a file, a column of one
 * value in a file, a page index longer than 47 bytes a page — makes it err a
 * little over. And R2 SQL's own reads vary, with nothing changed: the same
 * SQL read 877 KB to 1,080 KB over ten runs. Through the API on 2026-10-01,
 * each of fourteen shapes run three times, it came within 0% to 4.3% over the
 * most R2 SQL read, but for a count-table question 6.6% under (5 KB: R2 SQL
 * read its two parts' files a few KB more for being joined) and a list's page,
 * priced as its whole window: within 3% of reading all of it, where a sorted
 * read with a limit read 40% to 83% of that. API.md §3.9.
 *
 * R2 SQL's own `files_scanned` counts its metadata reads as well; `files`
 * here counts data and delete files only.
 *
 * `estimateScan` in `budget.ts` is the fallback, for when the manifests cannot
 * be read. It is far rougher: a per-column model from a generated dataset, which put
 * `timestamp` at 4.8 MB per million events where a compacted table holds 44 KB.
 *
 * The file shapes are `@plovent/iceberg`'s `DataFile` and `TableFiles`,
 * written out again rather than imported: this package prices, it does not
 * read Iceberg, and it runs where that package need not be loaded.
 */

import { MIN_BILLED_BYTES, PRICE_PER_BYTE } from "./budget.ts";
import type { Scan, SyncedTable, TimeWindow } from "./types.ts";

/** Whether a scan's table is a synced one (API.md §5.27), not one of the deployment's own. */
export const isSynced = (table: Scan["table"]): table is SyncedTable =>
	table.startsWith("warehouse:");

/** One live file of a table, as its manifest describes it. */
export interface DataFile {
	/** 0 data, 1 position deletes, 2 equality deletes. */
	content: 0 | 1 | 2;
	file_size: number;
	record_count: number;
	/** When its rows arrived, epoch ms, both ends inclusive. Null: unknown. */
	ingest: { min: number; max: number } | null;
	/** When they happened: its `timestamp` bounds. Absent or null: unknown. */
	happened?: { min: number; max: number } | null;
	/** Its other time columns' bounds, epoch ms, both ends inclusive, by name. */
	bounds?: Record<string, { min: number; max: number }>;
	/** Its `event` column's bounds, where the table has one. */
	names?: { min: string; max: string } | null;
	/** Its row groups: one, where the manifest does not say. */
	row_groups?: number;
	/** Compressed bytes of each column, by name. */
	columns: Record<string, number>;
}

export interface TableFiles {
	snapshot_id: string | null;
	/** When that snapshot was committed, epoch ms, where the catalog said. */
	committed_at?: number;
	files: DataFile[];
	/** The snapshot's manifest list, in bytes: every scan reads it. */
	list_bytes?: number;
	/** Each manifest's size, and the arrivals its partitions can hold. */
	manifests?: Array<{ bytes: number; ingest: { min: number; max: number } | null }>;
	/** The table's columns, in the order a file stores them. */
	order?: string[];
}

export interface Estimate {
	/** Compressed bytes the plan is expected to read. */
	bytes: number;
	/** Files it is expected to open, delete files included. */
	files: number;
	/** What that is billed as: never under R2 SQL's minimum per query. */
	billed_bytes: number;
	/** Dollars, once the month's included bytes are spent. */
	cost_usd: number;
}

/** Bytes of page index each page of each column holds, which a footer read leaves out. */
const PAGE_INDEX_BYTES = 47;

/** Rows a page holds at most, as the tables' files are written. */
const ROWS_PER_PAGE = 20_000;

/** Ranges of a row group this close are fetched as one. */
const COALESCE_BYTES = 1024 * 1024;

/**
 * The columns questions filter on: the project's, the window's, the
 * arrivals', the events' names, a derived table's own. A predicate reads its
 * columns alone, before the rest of the query's.
 */
const FILTERED: ReadonlySet<string> = new Set([
	"project_id",
	"__ingest_ts",
	"timestamp",
	"ingested_at",
	"event",
	"slice",
	"bucket",
	"day",
	"first_ts",
]);

/**
 * The bytes and files `scans` read, given the files of each table they name.
 * Null when a scanned table's files are not given: an estimate that left a
 * table out would be too low, and a budget trusts it not to be.
 *
 * A table scanned twice — a CTE read on both sides of a join — is counted
 * twice, as R2 SQL reads it twice.
 */
export function estimateScans(
	scans: readonly Scan[],
	tables: Partial<Record<Scan["table"], TableFiles>>,
): Estimate | null {
	let bytes = 0;
	let files = 0;
	for (const scan of scans) {
		const table = tables[scan.table];
		if (!table) return null;
		// Planning reads the list, and the manifests its partition summaries
		// cannot rule out, before any data file.
		bytes += table.list_bytes ?? 0;
		const ranges = scan.ingest ? [scan.ingest, ...(scan.late ?? [])] : [];
		const arrived = (bounds: { min: number; max: number } | null) =>
			ranges.length === 0 || ranges.some((range) => meets(bounds, range));
		for (const manifest of table.manifests ?? []) {
			if (arrived(manifest.ingest)) bytes += manifest.bytes;
		}
		for (const file of table.files) {
			if (!arrived(file.ingest) || !meets(file.happened ?? null, scan.happened)) continue;
			// A delete file is read whole wherever its partition is: its own
			// columns' bounds are not the rows'.
			if (file.content !== 0) {
				files++;
				bytes += file.file_size;
				continue;
			}
			if (!named(file, scan.names) || !within(file, scan.bounds)) continue;
			files++;
			bytes += read(file, scan, ranges, table.order);
		}
	}
	const billed = Math.max(bytes, MIN_BILLED_BYTES);
	return { bytes, files, billed_bytes: billed, cost_usd: billed * PRICE_PER_BYTE };
}

/**
 * Whether a file's rows can fall in the window a scan prunes to: the window
 * is half open, a file's bounds inclusive. Bounds unknown, or a scan that
 * prunes on nothing, and it is read.
 */
function meets(
	bounds: { min: number; max: number } | null,
	window: TimeWindow | undefined,
): boolean {
	if (!window || !bounds) return true;
	return bounds.min < window.to.getTime() && bounds.max >= window.from.getTime();
}

/** Whether a file can hold one of the events a scan names: by its `event` bounds. */
function named(file: DataFile, names: readonly string[] | undefined): boolean {
	if (!names?.length || !file.names) return true;
	const { min, max } = file.names;
	return names.some((name) => compareUtf8(name, min) >= 0 && compareUtf8(name, max) <= 0);
}

/** Whether a file's other columns' bounds meet the windows a scan prunes them to. */
function within(file: DataFile, bounds: Scan["bounds"]): boolean {
	if (!bounds) return true;
	for (const [column, window] of Object.entries(bounds)) {
		if (window && !meets(file.bounds?.[column] ?? null, window)) return false;
	}
	return true;
}

/** Strings as Iceberg orders its bounds: by their UTF-8 bytes. */
function compareUtf8(a: string, b: string): number {
	const x = UTF8.encode(a);
	const y = UTF8.encode(b);
	for (let i = 0; i < Math.min(x.length, y.length); i++) {
		if (x[i] !== y[i]) return (x[i] as number) - (y[i] as number);
	}
	return x.length - y.length;
}

const UTF8 = new TextEncoder();

/**
 * What a data file costs a scan: its footer, the columns its predicates read
 * each alone, and the rest read as runs; of a file a window cuts through,
 * only the row groups that hold it.
 */
function read(
	file: DataFile,
	scan: Scan,
	ranges: readonly TimeWindow[],
	order: readonly string[] | undefined,
): number {
	let all = 0;
	for (const size of Object.values(file.columns)) all += size;
	const groups = Math.max(1, file.row_groups ?? 1);
	const pages = Math.max(1, Math.ceil(file.record_count / groups / ROWS_PER_PAGE));
	const rest = Math.max(0, file.file_size - all);
	const pageIndex = PAGE_INDEX_BYTES * Object.keys(file.columns).length * groups * pages;
	const footer = Math.max(rest / 5, rest - pageIndex);
	const share = Math.min(
		ranges.length ? covered(file.ingest, ranges) : 1,
		scan.happened ? covered(file.happened ?? null, [scan.happened]) : 1,
	);
	const fraction = share >= 1 ? 1 : Math.min(1, (share * groups + 1) / groups);
	const wanted = [...new Set(scan.columns)].filter((column) => file.columns[column] !== undefined);
	let columns = 0;
	for (const column of wanted) if (FILTERED.has(column)) columns += file.columns[column] as number;
	columns += runs(
		file,
		wanted.filter((column) => !FILTERED.has(column)),
		order,
		groups,
	);
	return footer + columns * fraction;
}

/** How much of a file's span of bounds the ranges cover, 0 to 1: unknown, all of it. */
function covered(
	bounds: { min: number; max: number } | null,
	ranges: readonly TimeWindow[],
): number {
	if (!bounds) return 1;
	const length = bounds.max - bounds.min + 1;
	let inside = 0;
	for (const range of ranges) {
		inside += Math.max(
			0,
			Math.min(bounds.max + 1, range.to.getTime()) - Math.max(bounds.min, range.from.getTime()),
		);
	}
	return Math.min(1, inside / length);
}

/**
 * Columns read together, as runs: in the order the file stores them, each
 * gap under a mebibyte a row group read with them. Without the order, each
 * alone.
 */
function runs(
	file: DataFile,
	wanted: readonly string[],
	order: readonly string[] | undefined,
	groups: number,
): number {
	const size = (column: string) => file.columns[column] ?? 0;
	const placed = order ? wanted.filter((column) => order.includes(column)) : [];
	let bytes = wanted.filter((column) => !placed.includes(column)).reduce((s, c) => s + size(c), 0);
	if (!order || placed.length === 0) return bytes;
	const index = (column: string) => order.indexOf(column);
	placed.sort((a, b) => index(a) - index(b));
	let i = 0;
	while (i < placed.length) {
		let span = size(placed[i] as string);
		let j = i;
		while (j + 1 < placed.length) {
			const between = order
				.slice(index(placed[j] as string) + 1, index(placed[j + 1] as string))
				.reduce((s, c) => s + size(c), 0);
			if (between / groups >= COALESCE_BYTES) break;
			span += between + size(placed[j + 1] as string);
			j++;
		}
		bytes += span;
		i = j + 1;
	}
	return bytes;
}
