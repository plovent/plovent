/**
 * JSON read past Basin SQL's cap on JSON functions (`json.ts`): every read the
 * dialects write, over documents that cross it, in DataFusion, Basin SQL's
 * engine, made to refuse what Basin SQL refuses (`scripts/datafusion_sql.py`),
 * and in DuckDB, made to refuse it too (`JSON_CAP_MACROS`); each against what
 * the document holds.
 *
 * The cap was 2,000 bytes until 2026-12-05 and is 16 MiB since, which no
 * document here reaches, and a stored one hardly could. So these reads are tested at
 * 2,000 still (`CAP`): the dialects made at it (`dialectsAt`), and both
 * engines' refusals. One test reads the same documents at Basin SQL's own.
 *
 * Then the questions that failed live on 2026-10-15 for it, over events shaped
 * as those were, at Basin SQL's own cap as a deployment asks them: error
 * tracking's issues, an exception broken down, a flag's exposures, a trend
 * filtered and broken down by properties, and a funnel.
 */

import { storedJson } from "@plovent/schema";
import { afterAll, describe, expect, it } from "vitest";
import { exceptionProperties, pageviewProperties, pastTheCap } from "./big.fixture.ts";
import { LOCAL_CATALOG } from "./catalog.ts";
import { DIALECTS, type Dialect, dialectsAt, literal } from "./dialect.ts";
import {
	comparable,
	datafusionWith,
	duckRows,
	type FusionTable,
	hasDuckDb,
	hasUv,
} from "./engines.fixture.ts";
import { experimentExposuresQuery } from "./experiments.ts";
import { funnelQuery } from "./funnels.ts";
import { errorIssuesQuery } from "./issues.ts";
import { MEMBERS_PATTERN, memberPattern, stringLiteral, utf8Length } from "./json.ts";
import { type Made, madeEngine, madeFusionTables } from "./made.fixture.ts";
import { trendQuery } from "./trends.ts";
import type { BuildOptions, QueryPlan } from "./types.ts";

type Rows = Array<Record<string, unknown>>;

/** The cap the reads past one are tested at: Basin SQL's own until 2026-12-05. */
const CAP = 2_000;
const CAPPED = dialectsAt(CAP);
const fusionAt = (sql: string, tables: Record<string, FusionTable>) =>
	datafusionWith(sql, tables, CAP);
const duckAt = (sql: string) => duckRows(sql, CAP);

/** Nested `depth` deep: an object in an object, `{"d":{"d":…}}`. */
const deep = (depth: number): unknown => (depth === 0 ? "bottom" : { d: deep(depth - 1) });

/** A document, by name, as its text: each written in the order given, as `JSON.stringify` keeps it. */
const DOCS: Record<string, Record<string, unknown>> = {
	"an exception, its lists in the middle": exceptionProperties("fp-1", "issue-1"),
	"an exception, as ingest stores it": JSON.parse(
		storedJson(exceptionProperties("fp-1", "issue-1")),
	) as Record<string, unknown>,
	"a posthog-js page view": JSON.parse(
		storedJson(pageviewProperties({ plan: "pro", price: 12.5 })),
	),
	"a member over the cap on its own": { a: 1, huge: "y".repeat(2_500), b: [1, "two"], after: "x" },
	"keys and values to escape": pastTheCap(
		{
			'quote"key': 'a "quoted" value',
			"back\\slash": "c:\\path\\",
			ünïcødé: "日本語 😀",
			newline: "two\nlines",
			"a.b": "dots",
			"x[1]": "brackets",
			"": "an empty key",
			tab: "a\tb",
		},
		"nested first",
	),
	"more keys than fit alone": Object.fromEntries(
		Array.from({ length: 90 }, (_, i) => [`a_rather_long_key_${String(i).padStart(3, "0")}`, i]),
	),
	"within the cap": { a: 1, s: "x", t: true, f: false, n: null, arr: [1, "2"], obj: { k: "v" } },
};

const text = (name: string) => JSON.stringify(DOCS[name]);
const bytes = (value: unknown) => utf8Length(JSON.stringify(value));

/** Every key a document has, and two it has not: one nested in `$set` in some, and one nowhere. */
const keysOf = (name: string) => [...Object.keys(DOCS[name] ?? {}), "email", "absent"];
const KEYS = [...new Set(Object.keys(DOCS).flatMap(keysOf))];

/**
 * `json_as_text`'s answer for a top-level key: a string as itself, any other
 * value as its JSON, null for none; and null where the document is over the
 * cap and the key's member is too.
 */
function textOf(name: string, key: string): string | null {
	const doc = DOCS[name] as Record<string, unknown>;
	if (!Object.hasOwn(doc, key)) return null;
	const value = doc[key];
	if (bytes(doc) > CAP && bytes({ [key]: value }) > CAP) return null;
	if (value === null) return null;
	return typeof value === "string" ? value : JSON.stringify(value);
}

/** The documents as a table both engines read: `docs (id, properties)`. */
const TABLE: FusionTable = {
	columns: { id: "string", properties: "string" },
	rows: Object.keys(DOCS).map((id) => ({ id, properties: text(id) })),
};
const DUCK_DOCS = `(SELECT * FROM (VALUES ${TABLE.rows
	.map((row) => `(${literal(row.id as string)}, ${literal(row.properties as string)})`)
	.join(", ")}) t(id, properties))`;

/** `SELECT` over the documents in both engines: DuckDB's rows, then DataFusion's. */
function both(select: (dialect: Dialect) => string): [Rows, Rows] {
	const duck = duckAt(`SELECT ${select(CAPPED.duckdb)} FROM ${DUCK_DOCS} docs ORDER BY id`);
	const fusion = fusionAt(`SELECT ${select(CAPPED.r2sql)} FROM docs ORDER BY id`, {
		docs: TABLE,
	});
	return [duck, fusion];
}

/** One column a key, `c0`, `c1`, …, of `read` at each key. */
const columns = (read: (dialect: Dialect, key: string) => string) => (dialect: Dialect) =>
	["id", ...KEYS.map((key, i) => `${read(dialect, literal(key))} AS c${i}`)].join(", ");

describe("the patterns", () => {
	it("documents bigger than the cap, the cases here", () => {
		const big = Object.keys(DOCS).filter((name) => bytes(DOCS[name]) > CAP);
		expect(big).toHaveLength(6);
		expect(bytes(DOCS["an exception, its lists in the middle"])).toBeGreaterThan(3_000);
		expect(bytes(DOCS["a posthog-js page view"])).toBeGreaterThan(3_000);
	});

	it("reach a top-level key past nested members, never one nested of the same name", () => {
		const doc = text("an exception, its lists in the middle");
		const found = new RegExp(memberPattern("$exception_fingerprint")).exec(doc);
		expect(found?.[1]).toBe('"fp-1"');
		// `type` is a key inside the exception list, and not one of the event's.
		expect(new RegExp(memberPattern("type")).exec(doc)).toBeNull();
		const view = text("a posthog-js page view");
		expect(new RegExp(memberPattern("email")).exec(view)).toBeNull();
		expect(new RegExp(memberPattern("$set")).exec(view)?.[1]).toBe(
			JSON.stringify((DOCS["a posthog-js page view"] as Record<string, unknown>).$set),
		);
	});

	it("name a key as JSON.stringify writes it, each character the expression reads as its own escaped", () => {
		const doc = text("keys and values to escape");
		for (const key of ['quote"key', "back\\slash", "ünïcødé", "a.b", "x[1]", ""]) {
			const value = (DOCS["keys and values to escape"] as Record<string, unknown>)[key];
			expect(new RegExp(memberPattern(key)).exec(doc)?.[1], key).toBe(JSON.stringify(value));
		}
	});

	it("step over a value nested up to ten deep, and stop at a deeper one", () => {
		const behind = (depth: number) =>
			new RegExp(memberPattern("after")).exec(JSON.stringify({ deep: deep(depth), after: 1 }));
		expect(behind(9)?.[1]).toBe("1");
		expect(behind(11)).toBeNull();
		expect(new RegExp(MEMBERS_PATTERN).test(JSON.stringify({ deep: deep(11) }))).toBe(false);
	});

	it("read a key written as a literal, and know a column's is none", () => {
		expect(stringLiteral("'it''s'")).toBe("it's");
		expect(stringLiteral(" 'k' ")).toBe("k");
		expect(stringLiteral("k")).toBeNull();
		expect(stringLiteral("'a' || 'b'")).toBeNull();
	});
});

describe.skipIf(!hasDuckDb() || !hasUv())("each read, in both engines, past the cap", () => {
	const ids = Object.keys(DOCS).sort();

	it("text: every key's value, exactly, null where its member is over the cap", () => {
		const want = ids.map((id) =>
			Object.fromEntries([["id", id], ...KEYS.map((key, i) => [`c${i}`, textOf(id, key)])]),
		);
		const [duck, fusion] = both(columns((dialect, key) => dialect.jsonText("properties", key)));
		expect(duck).toEqual(want);
		expect(fusion).toEqual(want);
	});

	it("text, at Basin SQL's own cap: every key's value, a member over 2,000 bytes among them", () => {
		const whole = (id: string, key: string) => {
			const doc = DOCS[id] as Record<string, unknown>;
			const value = Object.hasOwn(doc, key) ? doc[key] : null;
			if (value === null) return null;
			return typeof value === "string" ? value : JSON.stringify(value);
		};
		const want = ids.map((id) =>
			Object.fromEntries([["id", id], ...KEYS.map((key, i) => [`c${i}`, whole(id, key)])]),
		);
		const select = columns((dialect, key) => dialect.jsonText("properties", key));
		expect(
			duckRows(`SELECT ${select(DIALECTS.duckdb)} FROM ${DUCK_DOCS} docs ORDER BY id`),
		).toEqual(want);
		expect(
			datafusionWith(`SELECT ${select(DIALECTS.r2sql)} FROM docs ORDER BY id`, { docs: TABLE }),
		).toEqual(want);
		expect(whole("a member over the cap on its own", "huge")).toHaveLength(2_500);
	});

	it("raw: every key's JSON, at any size, a JSON null as `null`", () => {
		const want = ids.map((id) => {
			const doc = DOCS[id] as Record<string, unknown>;
			return Object.fromEntries([
				["id", id],
				...KEYS.map((key, i) => [
					`c${i}`,
					Object.hasOwn(doc, key) ? JSON.stringify(doc[key]) : null,
				]),
			]);
		});
		const [duck, fusion] = both(columns((dialect, key) => dialect.jsonRaw("properties", key)));
		expect(duck).toEqual(want);
		expect(fusion).toEqual(want);
	});

	it("numbers and booleans: told apart from text that reads as them", () => {
		const [duck, fusion] = both(
			(dialect) =>
				`id, ${dialect.jsonNumber("properties", "'$timezone_offset'")} IS NOT NULL AS offset_number, ${dialect.jsonNumber("properties", "'price'")} IS NOT NULL AS price_number, ${dialect.jsonBoolean("properties", "'$exception_handled'")} IS NOT NULL AS handled_boolean, ${dialect.jsonBoolean("properties", "'s'")} IS NOT NULL AS s_boolean`,
		);
		expect(fusion).toEqual(duck);
		const by = (rows: Rows, id: string) => rows.find((row) => row.id === id);
		expect(by(fusion, "an exception, its lists in the middle")).toEqual({
			id: "an exception, its lists in the middle",
			offset_number: true,
			price_number: false,
			handled_boolean: true,
			s_boolean: false,
		});
		expect(by(fusion, "a posthog-js page view")?.price_number).toBe(true);
	});

	it("a path: into a member's object, past the cap", () => {
		const [duck, fusion] = both(
			(dialect) =>
				`id, ${dialect.jsonPath("properties", ["$exception_release", "metadata", "git", "branch"])} AS branch, ${dialect.jsonPath("properties", ["$set", "email"])} AS email`,
		);
		expect(fusion).toEqual(duck);
		const values = Object.fromEntries(fusion.map((row) => [row.id, [row.branch, row.email]]));
		expect(values["an exception, its lists in the middle"]).toEqual(["main", null]);
		expect(values["an exception, as ingest stores it"]).toEqual(["main", null]);
		expect(values["a posthog-js page view"]).toEqual([null, "nested@example.com"]);
	});

	it("parts: every key, a member at a time, and each value within the cap", () => {
		const select = (dialect: Dialect) => `id, k, ${dialect.jsonText("part", "k")} AS v
			FROM (SELECT id, part, unnest(${dialect.jsonPartKeys("part")}) AS k
			FROM (SELECT id, unnest(${dialect.jsonParts("properties")}) AS part`;
		const duck = duckAt(`SELECT ${select(CAPPED.duckdb)} FROM ${DUCK_DOCS} docs) p) q`);
		const fusion = fusionAt(`SELECT ${select(CAPPED.r2sql)} FROM docs) p) q`, {
			docs: TABLE,
		});
		const want = ids.flatMap((id) =>
			Object.keys(DOCS[id] as Record<string, unknown>).map((k) => ({ id, k, v: textOf(id, k) })),
		);
		expect(comparable(duck)).toEqual(comparable(want));
		expect(comparable(fusion)).toEqual(comparable(want));
	});

	it("keys: every key where the keys alone fit; past that, none in Basin SQL", () => {
		const select = (dialect: Dialect) => `id, unnest(${dialect.jsonKeys("properties")}) AS k FROM`;
		const fusion = fusionAt(`SELECT ${select(CAPPED.r2sql)} docs`, { docs: TABLE });
		const duck = duckAt(`SELECT ${select(CAPPED.duckdb)} ${DUCK_DOCS} docs`);
		const all = ids.flatMap((id) =>
			Object.keys(DOCS[id] as Record<string, unknown>).map((k) => ({ id, k })),
		);
		const fit = (id: string) =>
			bytes(Object.fromEntries(Object.keys(DOCS[id] ?? {}).map((k) => [k, 0]))) <= CAP;
		expect(comparable(duck)).toEqual(comparable(all));
		expect(comparable(fusion)).toEqual(comparable(all.filter(({ id }) => fit(id))));
		expect(fit("a posthog-js page view")).toBe(true);
		expect(fit("more keys than fit alone")).toBe(false);
	});
});

describe.skipIf(!hasUv())("Basin SQL's own limits, as DataFusion has them", () => {
	const deeper = {
		docs: {
			columns: { id: "string", properties: "string" } as FusionTable["columns"],
			rows: [
				{
					id: "nested first",
					properties: JSON.stringify(pastTheCap({ deep: deep(12), after: "x" }, "nested first")),
				},
				{
					id: "stored",
					properties: JSON.stringify(pastTheCap({ deep: deep(12), after: "x" }, "stored")),
				},
			],
		},
	};

	it("a key behind a member nested deeper than ten reads as null, never as another's; stored first, exactly", () => {
		const rows = fusionAt(
			`SELECT id, ${CAPPED.r2sql.jsonText("properties", "'after'")} AS after,
				cardinality(${CAPPED.r2sql.jsonParts("properties")}) AS parts
			FROM docs ORDER BY id`,
			deeper,
		);
		expect(rows).toEqual([
			{ id: "nested first", after: null, parts: null },
			{ id: "stored", after: "x", parts: null },
		]);
	});

	it("answers json_contains as there, past the cap: there, not there, or null where it cannot tell", () => {
		const contains = (key: string) =>
			CAPPED.r2sql.jsonCall("json_contains", ["properties", literal(key)]);
		const rows = fusionAt(
			`SELECT id, ${contains("after")} AS after, ${contains("huge")} AS huge, ${contains("absent")} AS absent
			FROM docs ORDER BY id`,
			{
				docs: {
					columns: deeper.docs.columns,
					rows: [
						...deeper.docs.rows,
						{ id: "small", properties: JSON.stringify({ after: 1 }) },
						{ id: "huge", properties: text("a member over the cap on its own") },
					],
				},
			},
		);
		expect(rows).toEqual([
			{ id: "huge", after: true, huge: true, absent: false },
			{ id: "nested first", after: null, huge: null, absent: null },
			{ id: "small", after: true, huge: false, absent: false },
			// Not there, as far as the patterns read: past a member nested twelve deep, unknown.
			{ id: "stored", after: true, huge: null, absent: null },
		]);
	});

	it("refuses a JSON function's document over the cap, as Basin SQL does", () => {
		expect(() =>
			fusionAt("SELECT json_as_text(properties, 'a') AS a FROM docs", { docs: TABLE }),
		).toThrow(/exceeds the maximum byte length of 2000/);
	});

	it("plans each read as a window's key and a sort's, where a bare comparison of a function is refused", () => {
		const reads = [
			CAPPED.r2sql.jsonText("properties", "'$exception_fingerprint'"),
			CAPPED.r2sql.jsonRaw("properties", "'$exception_release'"),
			CAPPED.r2sql.jsonPath("properties", ["$exception_release", "version"]),
			`${CAPPED.r2sql.jsonNumber("properties", "'price'")}`,
		];
		for (const read of reads) {
			const rows = fusionAt(
				`SELECT max(rn) AS n FROM (
					SELECT row_number() OVER (PARTITION BY ${read} ORDER BY ${read}, id) AS rn FROM docs
				) x`,
				{ docs: TABLE },
			);
			expect(rows).toHaveLength(1);
			expect(fusionAt(`SELECT id FROM docs ORDER BY ${read}, id`, { docs: TABLE })).toHaveLength(
				TABLE.rows.length,
			);
		}
		// Why each compares a difference (`atMost` in `dialect.ts`): the same planner
		// refuses a window keyed by a `CASE` on `octet_length(…) <= 2000`.
		expect(() =>
			fusionAt(
				`SELECT max(rn) AS n FROM (
					SELECT row_number() OVER (PARTITION BY CASE WHEN octet_length(properties) <= 2000 THEN properties ELSE 'x' END) AS rn FROM docs
				) x`,
				{ docs: TABLE },
			),
		).toThrow(/SanityCheckPlan|does not satisfy order requirements/);
	});
});

describe.skipIf(!hasDuckDb())("DuckDB, made to refuse what Basin SQL refuses", () => {
	it("refuses a JSON function's document over the cap", () => {
		expect(() =>
			duckAt(`SELECT json_extract_string(properties, '$.a') AS a FROM ${DUCK_DOCS} docs`),
		).toThrow(/exceeds the maximum byte length of 2000/);
	});
});

// ---------------------------------------------------------------------------
// The questions that failed live for it.

const DAY = "2026-10-15";
const at = (time: string) => `${DAY} ${time}`;

/** Exceptions as error tracking stores them, every one over the cap, in two issues. */
function exceptions(order: "nested first" | "stored"): Made[] {
	const stored = (properties: Record<string, unknown>) =>
		order === "stored"
			? (JSON.parse(storedJson(properties)) as Record<string, unknown>)
			: properties;
	const raised = (person: string, time: string, fp: string, issue: string, type: string): Made => ({
		person,
		event: "$exception",
		at: at(time),
		session: `s-${person}`,
		properties: stored(exceptionProperties(fp, issue, type, `${type}: it broke`)),
	});
	return [
		raised("u1", "09:00:00", "fp-1", "issue-1", "TypeError"),
		raised("u2", "09:05:00", "fp-1", "issue-1", "TypeError"),
		raised("u2", "09:06:00", "fp-1", "issue-1", "TypeError"),
		raised("u3", "10:00:00", "fp-2", "issue-2", "RangeError"),
		raised("u1", "11:00:00", "fp-2", "issue-2", "RangeError"),
	];
}

const FLAG = "new-checkout";

/** A posthog-js visit: its page view, its flag asked, and a sign-up for some; every event over the cap. */
function visits(): Made[] {
	const page = (custom: Record<string, unknown>) =>
		JSON.parse(storedJson(pageviewProperties(custom))) as Record<string, unknown>;
	const person = { email: "someone@example.com", ...pastTheCap({ plan: "pro" }, "stored") };
	return ["u1", "u2", "u3", "u4", "u5", "u6"].flatMap((who, i): Made[] => {
		const variant = i % 2 === 0 ? "test" : "control";
		const plan = i < 4 ? "pro" : "free";
		return [
			{
				person: who,
				event: "$pageview",
				at: at(`0${i}:00:00`),
				properties: page({ plan, "$feature/new-checkout": variant }),
				person_properties: person,
			},
			{
				person: who,
				event: "$feature_flag_called",
				at: at(`0${i}:00:01`),
				properties: page({
					$feature_flag: FLAG,
					$feature_flag_response: variant,
					"$feature/new-checkout": variant,
				}),
				person_properties: person,
			},
			...(i % 3 === 0
				? [
						{
							person: who,
							event: "signup",
							at: at(`0${i}:05:00`),
							properties: page({ plan }),
							person_properties: person,
						},
					]
				: []),
		];
	});
}

const WINDOW = { from: new Date(`${DAY}T00:00:00Z`), to: new Date("2026-10-16T00:00:00Z") };

/** The questions, as each dialect writes them, over the events they are asked of. */
function questions(given: BuildOptions): Array<[string, Made[], QueryPlan]> {
	const day = { window: WINDOW, interval: "day", zone: "UTC", week_start: "sunday" } as const;
	return [
		...(["nested first", "stored"] as const).flatMap(
			(order): Array<[string, Made[], QueryPlan]> => [
				[
					`error tracking's issues, ${order}`,
					exceptions(order),
					errorIssuesQuery({ window: WINDOW, moved: [] }, given),
				],
				[
					`exceptions by type, ${order}`,
					exceptions(order),
					trendQuery(
						{
							...day,
							series: [{ event: "$exception", math: "total" }],
							breakdown: {
								parts: [{ property: { type: "event", key: "$exception_types" } }],
								limit: 10,
								hide_other: false,
							},
						},
						given,
					),
				],
			],
		),
		[
			"a flag's exposures, by day",
			visits(),
			experimentExposuresQuery(
				{
					flag: FLAG,
					arms: [
						{ key: "control", value: "control" },
						{ key: "test", value: "test" },
					],
					from: WINDOW.from,
					to: WINDOW.to,
					multiple_variants: "exclude",
					now: WINDOW.to,
				},
				"UTC",
				given,
			),
		],
		[
			"page views of one plan, by the flag's variant",
			visits(),
			trendQuery(
				{
					...day,
					series: [{ event: "$pageview", math: "dau" }],
					filters: {
						all: [
							{ type: "event", key: "plan", operator: "exact", value: ["pro"] },
							{ type: "person", key: "email", operator: "icontains", value: ["@example.com"] },
						],
					},
					breakdown: {
						parts: [{ property: { type: "event", key: "$feature/new-checkout" } }],
						limit: 10,
						hide_other: false,
					},
				},
				given,
			),
		],
		[
			"a funnel from a page view to a sign-up, by plan",
			visits(),
			funnelQuery(
				{
					window: WINDOW,
					steps: [{ event: "$pageview" }, { event: "signup" }],
					conversion_window_s: 86_400,
					breakdown: {
						property: { type: "event", key: "plan" },
						limit: 5,
						attribution: { type: "first_touch" },
					},
				},
				given,
			),
		],
	];
}

describe.skipIf(!hasDuckDb() || !hasUv())(
	"the questions that crossed the cap, in both engines",
	() => {
		const local = { project: "test", catalog: LOCAL_CATALOG } as const;
		const duckPlans = questions({ ...local, dialect: "duckdb" });
		const fusionPlans = questions({ ...local, dialect: "r2sql" });
		const engines = new Map<Made[], ReturnType<typeof madeEngine>>();
		afterAll(() => {
			for (const { done } of engines.values()) done();
		});
		const answers = new Map<string, Rows>();
		for (const [i, [name, events, plan]] of duckPlans.entries()) {
			it(name, async () => {
				const made = engines.get(events) ?? madeEngine(events);
				engines.set(events, made);
				const duck = comparable((await made.engine.run(plan)).rows);
				const fusion = comparable(
					datafusionWith(
						(fusionPlans[i] as [string, Made[], QueryPlan])[2].sql,
						madeFusionTables(events),
					),
				);
				expect(duck.length, "rows").toBeGreaterThan(0);
				expect(fusion).toEqual(duck);
				answers.set(name, fusion);
			});
		}

		it("counts each issue's occurrences, and each type, over every exception", () => {
			for (const order of ["nested first", "stored"]) {
				const issues = answers.get(`error tracking's issues, ${order}`) ?? [];
				expect(
					Object.fromEntries(issues.map((row) => [row.issue_id, row.occurrences])),
					order,
				).toEqual({ "issue-1": 3, "issue-2": 2 });
				const types = answers.get(`exceptions by type, ${order}`) ?? [];
				expect(JSON.stringify(types), order).toContain('[\\"TypeError\\"]');
				expect(JSON.stringify(types), order).toContain('[\\"RangeError\\"]');
			}
		});
	},
);
