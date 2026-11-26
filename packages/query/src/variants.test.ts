/**
 * An experiment's variants as their visitors saw them (API.md §5.18): its
 * recordings from its people's first exposure, said converted, with an
 * error or a rage click; its heatmap's points of its own sessions in its own
 * arm; and the `exposures` column alone, as the `heatmap` and `recordings`
 * questions read it. In DuckDB, and in DataFusion, Basin SQL's engine, with
 * the same answers.
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { LOCAL_CATALOG } from "./catalog.ts";
import { checkDialect } from "./dialect.ts";
import { DuckDbEngine } from "./duckdb.ts";
import {
	comparable,
	datafusionWith,
	type FusionTable,
	hasDuckDb,
	hasUv,
	projectTable,
} from "./engines.fixture.ts";
import type { ExperimentMetric, ExperimentScope } from "./experiments.ts";
import { pageHeatmapQuery, type PageHeatmapQuery } from "./heatmaps.ts";
import { type Made, type MadeHeatmap, madeFixture, madeFusionTables } from "./made.fixture.ts";
import { writeFixture } from "./questions.fixture.ts";
import { recordingsList } from "./recordings.ts";
import type { BuildOptions, QueryPlan } from "./types.ts";
import {
	exposureArmSql,
	readVariantReplays,
	type VariantReplayFilter,
	variantCtes,
	variantReplaysQuery,
	variantSessionsQuery,
} from "./variants.ts";

const SCOPE: ExperimentScope = {
	flag: "hero",
	arms: [
		{ key: "control", value: "control" },
		{ key: "test", value: "test" },
	],
	from: new Date("2020-01-10T00:00:00Z"),
	to: new Date("2020-01-15T00:00:00Z"),
	multiple_variants: "exclude",
	now: new Date("2020-01-15T12:00:00Z"),
};
const PURCHASES: ExperimentMetric = {
	kind: "mean",
	source: { event: "purchase", math: "total" },
	window_s: 0,
};
const NOW = Date.parse("2020-01-16T00:00:00Z");

const PURCHASE = { event: "purchase" } as const;
/** Each kind of metric an experiment's first primary one can be, and whose scope it is asked of. */
const KINDS: Array<[string, ExperimentMetric, ExperimentScope]> = [
	["a funnel", { kind: "funnel", steps: [PURCHASE], order: "ordered", window_s: 0 }, SCOPE],
	[
		"an unordered funnel",
		{ kind: "funnel", steps: [PURCHASE], order: "unordered", window_s: 3600 },
		SCOPE,
	],
	[
		"a funnel, cookieless held",
		{ kind: "funnel", steps: [PURCHASE], order: "ordered", window_s: 0 },
		{ ...SCOPE, cookieless: "control" },
	],
	[
		"a funnel, visits counted",
		{ kind: "funnel", steps: [PURCHASE], order: "ordered", window_s: 0 },
		{ ...SCOPE, cookieless: "visits" },
	],
	[
		"a funnel with CUPED",
		{
			kind: "funnel",
			steps: [PURCHASE],
			order: "ordered",
			window_s: 0,
			cuped: { lookback_days: 7 },
		},
		SCOPE,
	],
	[
		"a funnel from an activation",
		{ kind: "funnel", steps: [PURCHASE], order: "ordered", window_s: 0 },
		{ ...SCOPE, activation: { event: "$feature_flag_called" } },
	],
	[
		"a ratio",
		{
			kind: "ratio",
			numerator: { event: "purchase", math: "total" },
			denominator: { event: "$feature_flag_called", math: "total" },
			window_s: 0,
		},
		SCOPE,
	],
	[
		"a clamped ratio",
		{
			kind: "ratio",
			numerator: { event: "purchase", math: "total" },
			denominator: { event: "$feature_flag_called", math: "total" },
			numerator_outliers: { upper: 0.99 },
			window_s: 0,
		},
		SCOPE,
	],
	[
		"a retention",
		{
			kind: "retention",
			start: "exposure",
			completion: PURCHASE,
			retention: { start: 0, end: 1, unit: "day" },
			start_handling: "first_seen",
			window_s: 0,
			zone: "UTC",
		},
		SCOPE,
	],
	[
		"a mean past a threshold",
		{ kind: "mean", source: { event: "purchase", math: "total" }, window_s: 0, threshold: 2 },
		SCOPE,
	],
	[
		"a clamped mean",
		{
			kind: "mean",
			source: { event: "purchase", math: "total" },
			window_s: 0,
			outliers: { upper: 0.99 },
		},
		SCOPE,
	],
];

const called = (variant: string, extra: Record<string, unknown> = {}) => ({
	$feature_flag: "hero",
	$feature_flag_response: variant,
	...extra,
});

/**
 * a: test, a session before the experiment reached them and one after, a
 * purchase; b: test, a rage click, no purchase; c: control, an exception and
 * a purchase; d: test, its first exposure a bot's; f: both variants, out;
 * g: test, exposed and never recorded.
 */
const EVENTS: Made[] = [
	{ person: "a", event: "$pageview", at: "2020-01-11 09:00:00", session: "a0" },
	{
		person: "a",
		event: "$feature_flag_called",
		at: "2020-01-11 10:00:00",
		session: "a1",
		properties: called("test"),
	},
	{ person: "a", event: "purchase", at: "2020-01-11 10:05:00", session: "a1" },
	{
		person: "b",
		event: "$feature_flag_called",
		at: "2020-01-12 10:00:00",
		session: "b1",
		properties: called("test"),
	},
	{ person: "b", event: "$rageclick", at: "2020-01-12 10:01:00", session: "b1" },
	{
		person: "c",
		event: "$feature_flag_called",
		at: "2020-01-12 11:00:00",
		session: "c1",
		properties: called("control"),
	},
	{ person: "c", event: "$exception", at: "2020-01-12 11:01:00", session: "c1" },
	{ person: "c", event: "purchase", at: "2020-01-12 11:02:00", session: "c1" },
	{
		person: "d",
		event: "$feature_flag_called",
		at: "2020-01-12 12:00:00",
		session: "d1",
		properties: called("test", { $browser_type: "bot" }),
	},
	{
		person: "f",
		event: "$feature_flag_called",
		at: "2020-01-12 13:00:00",
		session: "f1",
		properties: called("test"),
	},
	{
		person: "f",
		event: "$feature_flag_called",
		at: "2020-01-12 13:01:00",
		session: "f1",
		properties: called("control"),
	},
	{
		person: "g",
		event: "$feature_flag_called",
		at: "2020-01-13 10:00:00",
		session: "g1",
		properties: called("test"),
	},
	// h: test, exposed late in a session whose recording had stopped before it.
	{ person: "h", event: "$pageview", at: "2020-01-13 09:00:00", session: "h1" },
	{
		person: "h",
		event: "$feature_flag_called",
		at: "2020-01-13 11:00:00",
		session: "h1",
		properties: called("test"),
	},
];

const TEST = '{"hero":"test"}';
const CONTROL = '{"hero":"control"}';
const point = (session: string, at: string, x: number, exposures: string | null): MadeHeatmap => ({
	session_id: session,
	distinct_id: `d-${session.slice(0, 1)}`,
	at,
	x,
	y: 10,
	scale_factor: 16,
	viewport_width: 80,
	viewport_height: 50,
	pointer_target_fixed: false,
	current_url: "https://example.com/",
	type: "click",
	exposures,
});
const HEATMAPS: MadeHeatmap[] = [
	point("a1", "2020-01-11 10:01:00", 40, TEST),
	point("a1", "2020-01-11 10:02:00", 40, TEST),
	// Before the visitor's flags had loaded: in no arm, left out.
	point("a1", "2020-01-11 10:00:00", 20, null),
	point("b1", "2020-01-12 10:01:00", 40, TEST),
	point("b1", "2020-01-12 10:02:00", 60, TEST),
	point("c1", "2020-01-12 11:01:00", 40, CONTROL),
	// A bot's, whose exposure counts for no variant, though its row says one.
	point("d1", "2020-01-12 12:01:00", 40, TEST),
	// A cookieless visitor's, held in the control: in no view of it.
	point("a0", "2020-01-11 09:01:00", 40, '{"$cookieless":true,"hero":"control"}'),
];

interface Block {
	session: string;
	block: string;
	first: string;
	last: string;
	errors?: number;
	deleted?: 0 | 1;
	exposures?: string | null;
}
const BLOCKS: Block[] = [
	// Before a's exposure, and ended before it: no recording of the variant.
	{ session: "a0", block: "x0", first: "2020-01-11 09:00:00", last: "2020-01-11 09:30:00" },
	{
		session: "a1",
		block: "x1",
		first: "2020-01-11 09:59:00",
		last: "2020-01-11 10:03:00",
		exposures: TEST,
	},
	{
		session: "a1",
		block: "x2",
		first: "2020-01-11 10:03:00",
		last: "2020-01-11 10:06:00",
		errors: 2,
		exposures: TEST,
	},
	// The same block's row again, as a request sent twice writes it.
	{
		session: "a1",
		block: "x2",
		first: "2020-01-11 10:03:00",
		last: "2020-01-11 10:06:00",
		errors: 2,
		exposures: TEST,
	},
	{ session: "b1", block: "x3", first: "2020-01-12 10:00:00", last: "2020-01-12 10:04:00" },
	{
		session: "c1",
		block: "x4",
		first: "2020-01-12 11:00:00",
		last: "2020-01-12 11:05:00",
		exposures: CONTROL,
	},
	{
		session: "d1",
		block: "x5",
		first: "2020-01-12 12:00:00",
		last: "2020-01-12 12:05:00",
		exposures: TEST,
	},
	{ session: "f1", block: "x6", first: "2020-01-12 13:00:00", last: "2020-01-12 13:05:00" },
	{ session: "h1", block: "x7", first: "2020-01-13 08:59:00", last: "2020-01-13 09:30:00" },
];

const iso = (at: string) => at;
const plus = (at: string, ms: number) =>
	new Date(Date.parse(`${at.replace(" ", "T")}Z`) + ms)
		.toISOString()
		.replace("T", " ")
		.replace("Z", "");

function recordingRows() {
	return BLOCKS.map((b) => ({
		session_id: b.session,
		distinct_id: `d-${b.session.slice(0, 1)}`,
		block_key: b.block,
		first_timestamp: iso(b.first),
		last_timestamp: iso(b.last),
		first_url: "https://example.com/",
		urls: '["https://example.com/"]',
		click_count: 1,
		keypress_count: 0,
		mouse_activity_count: 1,
		active_milliseconds: 1000,
		console_log_count: 0,
		console_warn_count: 0,
		console_error_count: b.errors ?? 0,
		size: 10,
		event_count: 3,
		message_count: 1,
		snapshot_source: "web",
		snapshot_library: "web",
		retention_period_days: 30,
		is_deleted: b.deleted ?? 0,
		exposures: b.exposures ?? null,
		__ingest_ts: plus(b.last, 2000),
	}));
}

const RECORDING_TYPES: FusionTable["columns"] = {
	session_id: "string",
	distinct_id: "string",
	block_key: "string",
	first_timestamp: "timestamp",
	last_timestamp: "timestamp",
	first_url: "string",
	urls: "string",
	click_count: "int",
	keypress_count: "int",
	mouse_activity_count: "int",
	active_milliseconds: "int",
	console_log_count: "int",
	console_warn_count: "int",
	console_error_count: "int",
	size: "int",
	event_count: "int",
	message_count: "int",
	snapshot_source: "string",
	snapshot_library: "string",
	retention_period_days: "int",
	is_deleted: "int",
	exposures: "string",
	__ingest_ts: "timestamp",
};

function duckEngine(): { engine: DuckDbEngine; done: () => void } {
	const dir = mkdtempSync(join(tmpdir(), "variants-"));
	const tables = writeFixture(madeFixture(EVENTS, [], [], HEATMAPS), dir);
	const rows = recordingRows().flatMap((row) => [
		{ ...row, project_id: "test" },
		{ ...row, project_id: "other", first_url: "https://leak.example/" },
	]);
	writeFileSync(join(dir, "recordings.jsonl"), rows.map((row) => JSON.stringify(row)).join("\n"));
	const path = join(dir, "recordings.parquet");
	execFileSync("duckdb", [
		"-c",
		`COPY (SELECT * REPLACE (CAST(first_timestamp AS TIMESTAMP) AS first_timestamp,
		                         CAST(last_timestamp AS TIMESTAMP) AS last_timestamp,
		                         CAST(__ingest_ts AS TIMESTAMP) AS __ingest_ts)
		       FROM read_json('${join(dir, "recordings.jsonl")}', format = 'newline_delimited',
		            columns = {${Object.entries(RECORDING_TYPES)
									.map(([name, type]) => `${name}: '${type === "int" ? "BIGINT" : "VARCHAR"}'`)
									.join(", ")}, project_id: 'VARCHAR'}))
		 TO '${path}' (FORMAT PARQUET);`,
	]);
	const engine = new DuckDbEngine({ tables: { ...tables, session_replay_events: path } });
	return { engine, done: () => rmSync(dir, { recursive: true, force: true }) };
}

function fusionTables(): Record<string, FusionTable> {
	return {
		...madeFusionTables(EVENTS),
		heatmaps: projectTable({
			columns: {
				session_id: "string",
				distinct_id: "string",
				timestamp: "timestamp",
				x: "int",
				y: "int",
				scale_factor: "int",
				viewport_width: "int",
				viewport_height: "int",
				pointer_target_fixed: "bool",
				current_url: "string",
				type: "string",
				sample_interval: "int",
				exposures: "string",
				__ingest_ts: "timestamp",
			},
			rows: HEATMAPS.map(({ at, ...row }) => ({
				...row,
				timestamp: at,
				__ingest_ts: plus(at, 1000),
				sample_interval: null,
			})),
		}),
		session_replay_events: projectTable({ columns: RECORDING_TYPES, rows: recordingRows() }),
	};
}

const HEATMAP: Omit<PageHeatmapQuery, "within" | "exposure"> = {
	from: SCOPE.from,
	through: SCOPE.to,
	type: "click",
	aggregation: "total_count",
	hide_zero: true,
	limit: 100,
	offset: 0,
};

function plans(given: BuildOptions): Array<[string, QueryPlan]> {
	const replays = (variant: string, filter?: VariantReplayFilter) =>
		variantReplaysQuery(
			{
				scope: SCOPE,
				metric: PURCHASES,
				variant,
				limit: 10,
				now: NOW,
				...(filter ? { filter } : {}),
			},
			given,
		);
	const heatmap = (variant: string) =>
		pageHeatmapQuery(
			{
				...HEATMAP,
				exposure: { flag: "hero", variant },
				within: variantCtes({ scope: SCOPE, variant }, given),
			},
			given,
		);
	return [
		...KINDS.map(([name, metric, scope]): [string, QueryPlan] => [
			`test's recordings by ${name}`,
			variantReplaysQuery({ scope, metric, variant: "test", limit: 10, now: NOW }, given),
		]),
		[
			"test's converted by a funnel",
			variantReplaysQuery(
				{
					scope: SCOPE,
					metric: (KINDS[0] as (typeof KINDS)[number])[1],
					variant: "test",
					limit: 10,
					now: NOW,
					filter: "converted",
				},
				given,
			),
		],
		["test's recordings", replays("test")],
		["test's converted", replays("test", "converted")],
		["test's not converted", replays("test", "not_converted")],
		["test's rage clicks", replays("test", "rageclick")],
		["test's errors", replays("test", "error")],
		["control's recordings", replays("control")],
		["test's sessions", variantSessionsQuery({ scope: SCOPE, variant: "test" }, given)],
		["control's sessions", variantSessionsQuery({ scope: SCOPE, variant: "control" }, given)],
		["test's heatmap", heatmap("test")],
		["control's heatmap", heatmap("control")],
		[
			"the column's heatmap",
			pageHeatmapQuery({ ...HEATMAP, exposure: { flag: "hero", variant: "test" } }, given),
		],
		[
			"the column's recordings",
			recordingsList(
				{
					window: { from: SCOPE.from, to: SCOPE.to },
					now: NOW,
					exposure: { flag: "hero", variant: "test" },
					order: "start_time",
					direction: "desc",
					limit: 10,
				},
				given,
			),
		],
	];
}

const local = { project: "test", catalog: LOCAL_CATALOG } as const;

describe("the `exposures` column", () => {
	it("is read by its flag, a cookieless visitor's left out unless asked", () => {
		const sql = exposureArmSql(
			"h.exposures",
			{ flag: "hero", variant: "test" },
			{ dialect: { jsonText: (c: string, k: string) => `J(${c}, ${k})` } as never },
		);
		expect(sql).toBe("(J(h.exposures, 'hero') = 'test' AND J(h.exposures, '$cookieless') IS NULL)");
		expect(
			exposureArmSql(
				"h.exposures",
				{ flag: "hero", variant: "test", cookieless: true },
				{ dialect: { jsonText: (c: string, k: string) => `J(${c}, ${k})` } as never },
			),
		).toBe("J(h.exposures, 'hero') = 'test'");
	});

	it("is SQL Basin SQL takes", () => {
		for (const [name, plan] of plans({ ...local, dialect: "r2sql" })) {
			expect(checkDialect(plan.sql), name).toEqual([]);
		}
	});

	it("refuses a group experiment, whose units have no sessions", () => {
		expect(() =>
			variantCtes({ scope: { ...SCOPE, group: "company" }, variant: "test" }, local),
		).toThrow(/groups/);
	});
});

describe.skipIf(!hasDuckDb())("a variant's recordings and heatmap, in DuckDB", () => {
	const { engine, done } = duckEngine();
	afterAll(done);
	const duck = plans({ ...local, dialect: "duckdb" });
	const run = async (name: string) =>
		(await engine.run((duck.find(([n]) => n === name) as [string, QueryPlan])[1])).rows;

	it("lists each variant's recorded sessions from its people's first exposure, said converted, errors and rage clicks", async () => {
		const test = readVariantReplays({ limit: 10 }, await run("test's recordings"));
		expect(test.has_more).toBe(false);
		expect(
			test.rows.map((row) => [
				row.session_id,
				row.converted,
				row.error,
				row.rageclick,
				row.duration,
			]),
		).toEqual([
			// Newest first. Not a0, ended before a's exposure, nor h1, its recording stopped before
			// h's; not d1, a bot's; not f1, in both.
			["b1", false, false, true, 240],
			["a1", true, true, false, 420],
		]);
		expect(test.rows[1]?.exposures).toEqual({ hero: "test" });
		expect(test.rows[0]?.exposures).toBeNull();
		expect(test.rows[1]?.first_exposure_time.startsWith("2020-01-11T10:00:00")).toBe(true);
		const ids = async (name: string) =>
			readVariantReplays({ limit: 10 }, await run(name)).rows.map((row) => row.session_id);
		expect(await ids("test's converted")).toEqual(["a1"]);
		expect(await ids("test's not converted")).toEqual(["b1"]);
		expect(await ids("test's rage clicks")).toEqual(["b1"]);
		// a1's recording logged errors.
		expect(await ids("test's errors")).toEqual(["a1"]);
		const control = readVariantReplays({ limit: 10 }, await run("control's recordings"));
		expect(control.rows.map((row) => [row.session_id, row.converted, row.error])).toEqual([
			["c1", true, true],
		]);
	});

	it("says who converted by every kind of metric: a funnel's last step, a ratio's numerator, a retention, a mean's threshold", async () => {
		const said = async (name: string) =>
			readVariantReplays({ limit: 10 }, await run(name)).rows.map((row) => [
				row.session_id,
				row.converted,
			]);
		// a bought once after their exposure; b never did.
		const bought = [
			["b1", false],
			["a1", true],
		];
		for (const [name] of KINDS) {
			expect(await said(`test's recordings by ${name}`), name).toEqual(
				// One purchase is under a threshold of two.
				name === "a mean past a threshold"
					? [
							["b1", false],
							["a1", false],
						]
					: bought,
			);
		}
		expect(await said("test's converted by a funnel")).toEqual([["a1", true]]);
	});

	it("counts each variant's exposed sessions: a heatmap's per 1,000 is of these", async () => {
		// a1, b1, g1 and h1 for test (a0 came before a's exposure, d1 is a bot's); c1 for control.
		expect((await run("test's sessions")).map((row) => Number(row.sessions))).toEqual([4]);
		expect((await run("control's sessions")).map((row) => Number(row.sessions))).toEqual([1]);
	});

	it("counts a variant's points of its own sessions in its own arm alone", async () => {
		const cells = (rows: Array<Record<string, unknown>>) =>
			rows.map((row) => [Number(row.pointer_relative_x), Number(row.cnt)]);
		// a1's two and b1's one at 0.5, b1's at 0.75; not a1's before its flags, nor d1's.
		expect(cells(await run("test's heatmap"))).toEqual([
			[0.5, 3],
			[0.75, 1],
		]);
		// c1's; not the cookieless visitor's, held in the control.
		expect(cells(await run("control's heatmap"))).toEqual([[0.5, 1]]);
		// The column alone: d1's too, as it reads no events.
		expect(cells(await run("the column's heatmap"))).toEqual([
			[0.5, 4],
			[0.75, 1],
		]);
		expect((await run("the column's recordings")).map((row) => row.session_id)).toEqual([
			"d1",
			"a1",
		]);
	});
});

describe.skipIf(!hasDuckDb() || !hasUv())(
	"a variant's recordings and heatmap, in both engines",
	() => {
		const { engine, done } = duckEngine();
		afterAll(done);
		it("answers alike", async () => {
			const tables = fusionTables();
			const duck = plans({ ...local, dialect: "duckdb" });
			const fusion = plans({ ...local, dialect: "r2sql" });
			const normal = (rows: Array<Record<string, unknown>>) =>
				comparable(
					rows.map((row) =>
						Object.fromEntries(
							Object.entries(row).map(([key, value]) => [
								key,
								value instanceof Date
									? value.toISOString().slice(0, 19)
									: typeof value === "string" && /^\d{4}-\d\d-\d\d[ T]/.test(value)
										? value.replace(" ", "T").slice(0, 19)
										: value,
							]),
						),
					),
				);
			for (const [i, [name, plan]] of duck.entries()) {
				const rows = normal((await engine.run(plan)).rows);
				const other = normal(datafusionWith((fusion[i] as [string, QueryPlan])[1].sql, tables));
				expect(other, name).toEqual(rows);
			}
		});
	},
);
