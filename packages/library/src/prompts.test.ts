/**
 * The project's prompts in the library object, over `node:sqlite` (API.md
 * §5.42): PostHog's own unit tests of what a prompt's text is, ported case
 * by case and named as PostHog names them — `posthog/models/test/
 * test_llm_prompt.py`'s `TestNormalizePromptToString` and
 * `TestGetPromptOutline`, and `products/ai_observability/backend/test/
 * test_prompt_references.py`'s `TestParsePromptReferences`, at `019dfc5109`
 * — and what the API's tests (`packages/api/src/prompts.node.test.ts`) do
 * not reach: the migration that makes the tables, a live name and version
 * unique in the database itself, Python's JSON as PostHog writes a prompt
 * out, and the limits of a Durable Object's SQL, which `node:sqlite` keeps
 * only as `nodeSql` tells it: 100 values bound to a query, and 2 MB a row.
 */

import { rowBytes } from "@plovent/schema";
import { describe, expect, it } from "vitest";
import { nodeSql } from "../../destinations/src/sql.fixture.ts";
import { MIGRATIONS } from "./migrations.ts";
import { Library } from "./object.ts";
import {
	MAX_PROMPT_PAYLOAD_BYTES,
	type PromptReference,
	parsePromptReferences,
	promptOutline,
	promptText,
	pythonJson,
} from "./prompts.ts";
import { isRefused, type Outcome } from "./refusals.ts";
import type { Sql } from "./sql.ts";

const NOW = Date.parse("2026-10-07T12:00:00Z");
const BY = { by: "tok_1", now: NOW };

/**
 * A Durable Object's SQL, held to its limits as `nodeSql` holds it, and the
 * most values any statement bound.
 */
function objectSql(): Sql & { db: ReturnType<typeof nodeSql>["db"]; most: () => number } {
	const sql = nodeSql();
	let most = 0;
	return {
		db: sql.db,
		most: () => most,
		exec<T extends Record<string, SqlStorageValue>>(query: string, ...bindings: unknown[]) {
			most = Math.max(most, bindings.length);
			return sql.exec<T>(query, ...bindings);
		},
	};
}

function setup() {
	const sql = objectSql();
	return { sql, library: new Library(sql, { now: NOW }) };
}

/** What a write made, or the test fails with why it was refused. */
const made = <T>(outcome: Outcome<T> | null): T => {
	if (outcome === null) throw new Error("no such prompt");
	if (isRefused(outcome)) throw new Error(JSON.stringify(outcome.refused));
	return outcome;
};

const ref = (name: string, version: number | null, label: string | null): PromptReference => ({
	name,
	version,
	label,
});

describe("TestNormalizePromptToString", () => {
	const cases: Array<[string, unknown, string]> = [
		["plain_string", "hello world", "hello world"],
		["empty_string", "", ""],
		["object", { role: "system", content: "hi" }, '{"role": "system", "content": "hi"}'],
		["array", [{ role: "user", content: "hi" }], '[{"role": "user", "content": "hi"}]'],
		["number", 42, "42"],
		["boolean", true, "true"],
		["null", null, "null"],
		["unicode", { text: "héllo 🌍" }, '{"text": "héllo 🌍"}'],
	];
	for (const [name, value, expected] of cases)
		it(`test_normalize_prompt_to_string_${name}`, () => {
			expect(promptText(value)).toBe(expected);
		});
});

describe("TestGetPromptOutline", () => {
	const cases: Array<[string, unknown, Array<{ level: number; text: string }>]> = [
		["empty_string", "", []],
		["no_headings", "just some text\nwith two lines", []],
		[
			"flat_h1s",
			"# First\ncontent\n# Second",
			[
				{ level: 1, text: "First" },
				{ level: 1, text: "Second" },
			],
		],
		[
			"nested_levels",
			"# Role\n## Tools\n### Search\n## Output",
			[
				{ level: 1, text: "Role" },
				{ level: 2, text: "Tools" },
				{ level: 3, text: "Search" },
				{ level: 2, text: "Output" },
			],
		],
		[
			"preserves_markdown_in_text",
			"# Heading with [link](https://example.com)",
			[{ level: 1, text: "Heading with [link](https://example.com)" }],
		],
		["strips_atx_close_preceded_by_whitespace", "# Heading ###", [{ level: 1, text: "Heading" }]],
		[
			"preserves_literal_hash_suffix_in_text",
			"## C#\n# F#\n# Heading#",
			[
				{ level: 2, text: "C#" },
				{ level: 1, text: "F#" },
				{ level: 1, text: "Heading#" },
			],
		],
		[
			"preserves_inline_hashes",
			"# Heading has # inline",
			[{ level: 1, text: "Heading has # inline" }],
		],
		["ignores_inline_hashes", "not a heading # inline", []],
		["ignores_deeper_than_h6", "####### too deep\n# real", [{ level: 1, text: "real" }]],
		[
			"handles_adversarial_whitespace_runs_without_hanging",
			`# x${" ".repeat(5000)}!`,
			[{ level: 1, text: `x${" ".repeat(5000)}!` }],
		],
		["json_array_payload", [{ role: "user", content: "hi" }], []],
		["none_payload", null, []],
	];
	for (const [name, value, expected] of cases)
		it(`test_get_prompt_outline_${name}`, () => {
			expect(promptOutline(value)).toEqual(expected);
		});
});

describe("TestParsePromptReferences", () => {
	const cases: Array<[string, string, PromptReference[]]> = [
		[
			"version_pin",
			"Intro @@@prompt:name=guardrails|version=3@@@ outro",
			[ref("guardrails", 3, null)],
		],
		[
			"label_follow",
			"@@@prompt:name=guardrails|label=production@@@",
			[ref("guardrails", null, "production")],
		],
		[
			"multiple_in_order_with_duplicates",
			"@@@prompt:name=a|version=1@@@ x @@@prompt:name=b|label=prod@@@ y @@@prompt:name=a|version=1@@@",
			[ref("a", 1, null), ref("b", null, "prod"), ref("a", 1, null)],
		],
		["no_tags", "Just {{variables}} and plain text", []],
		["bare_name_not_a_reference", "@@@prompt:name=guardrails@@@", []],
		["missing_value_not_a_reference", "@@@prompt:name=guardrails|version=@@@", []],
		["uppercase_label_not_a_reference", "@@@prompt:name=guardrails|label=Production@@@", []],
		["name_with_invalid_chars_not_a_reference", "@@@prompt:name=guard.rails|version=1@@@", []],
		["unterminated_not_a_reference", "@@@prompt:name=guardrails|version=1", []],
		[
			"name_at_column_limit",
			`@@@prompt:name=${"a".repeat(255)}|version=1@@@`,
			[ref("a".repeat(255), 1, null)],
		],
		[
			"name_over_column_limit_not_a_reference",
			`@@@prompt:name=${"a".repeat(256)}|version=1@@@`,
			[],
		],
		[
			"label_at_column_limit",
			`@@@prompt:name=guardrails|label=${"b".repeat(128)}@@@`,
			[ref("guardrails", null, "b".repeat(128))],
		],
		[
			"label_over_column_limit_not_a_reference",
			`@@@prompt:name=guardrails|label=${"b".repeat(129)}@@@`,
			[],
		],
		[
			"version_at_digit_limit",
			"@@@prompt:name=guardrails|version=999999999@@@",
			[ref("guardrails", 999_999_999, null)],
		],
		[
			"version_over_digit_limit_not_a_reference",
			"@@@prompt:name=guardrails|version=9999999999@@@",
			[],
		],
		["version_zero_not_a_reference", "@@@prompt:name=guardrails|version=0@@@", []],
		["version_with_leading_zero_not_a_reference", "@@@prompt:name=guardrails|version=03@@@", []],
	];
	for (const [name, text, expected] of cases)
		it(`test_parse_${name}`, () => {
			expect(parsePromptReferences(text)).toEqual(expected);
		});
});

describe("a prompt's JSON, written out as PostHog's Python writes it", () => {
	// Each `json.dumps(value, ensure_ascii=False)`, with `separators=(",", ":")`,
	// and with `indent=2`, as CPython 3.12 printed them.
	const nested = {
		text: "héllo 🌍",
		n: [1, 2.5, -0.001, 1e-5, 0.0001, 1.5e16, 123456789.123, 1e300, -2.5e-7],
		nested: { a: [], b: {}, c: null, d: true },
	};
	const cases: Array<[unknown, string, string, string]> = [
		[
			{ role: "system", content: "hi" },
			'{"role": "system", "content": "hi"}',
			'{"role":"system","content":"hi"}',
			'{\n  "role": "system",\n  "content": "hi"\n}',
		],
		[
			[{ role: "user", content: "hi" }],
			'[{"role": "user", "content": "hi"}]',
			'[{"role":"user","content":"hi"}]',
			'[\n  {\n    "role": "user",\n    "content": "hi"\n  }\n]',
		],
		[
			nested,
			'{"text": "héllo 🌍", "n": [1, 2.5, -0.001, 1e-05, 0.0001, 1.5e+16, 123456789.123, 1e+300, -2.5e-07], "nested": {"a": [], "b": {}, "c": null, "d": true}}',
			'{"text":"héllo 🌍","n":[1,2.5,-0.001,1e-05,0.0001,1.5e+16,123456789.123,1e+300,-2.5e-07],"nested":{"a":[],"b":{},"c":null,"d":true}}',
			'{\n  "text": "héllo 🌍",\n  "n": [\n    1,\n    2.5,\n    -0.001,\n    1e-05,\n    0.0001,\n    1.5e+16,\n    123456789.123,\n    1e+300,\n    -2.5e-07\n  ],\n  "nested": {\n    "a": [],\n    "b": {},\n    "c": null,\n    "d": true\n  }\n}',
		],
		[
			'line\nbreak "q" \\ \t\u0001',
			'"line\\nbreak \\"q\\" \\\\ \\t\\u0001"',
			'"line\\nbreak \\"q\\" \\\\ \\t\\u0001"',
			'"line\\nbreak \\"q\\" \\\\ \\t\\u0001"',
		],
		[0.1, "0.1", "0.1", "0.1"],
		[-7, "-7", "-7", "-7"],
	];
	for (const [index, [value, spaced, compact, indented]] of cases.entries())
		it(`writes value ${index} as json.dumps does, in each of PostHog's three forms`, () => {
			expect(pythonJson(value)).toBe(spaced);
			expect(pythonJson(value, "compact")).toBe(compact);
			expect(pythonJson(value, "indent")).toBe(indented);
		});
});

describe("prompts in the library object", () => {
	it("are the eleventh migration, their tables made", () => {
		expect(MIGRATIONS[10]).toMatchObject({ version: 11, name: "prompts" });
		expect(MIGRATIONS[10]?.statements.length).toBeGreaterThan(0);
		const { sql } = setup();
		const tables = sql.db
			.prepare(
				"SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'prompt%' ORDER BY name",
			)
			.all()
			.map((row) => (row as { name: string }).name);
		expect(tables).toEqual(["prompt_configs", "prompt_labels", "prompt_references", "prompts"]);
	});

	it("keep a live name's versions unique, and one latest, in the database itself", () => {
		const { sql, library } = setup();
		made(
			library.prompts.create({
				name: "p",
				prompt: "v1",
				config: null,
				version_description: null,
				...BY,
			}),
		);
		const insert = (version: number, latest: number) => () =>
			sql.db
				.prepare(
					`INSERT INTO prompts (id, name, version, is_latest, deleted, prompt, is_text, size_bytes, created_by, created_at, updated_at)
					 VALUES (?, 'p', ?, ?, 0, '"x"', 1, 3, 't', 0, 0)`,
				)
				.run(`id-${version}-${latest}`, version, latest);
		expect(insert(1, 0)).toThrow(/UNIQUE/);
		expect(insert(2, 1)).toThrow(/UNIQUE/);
		expect(insert(2, 0)).not.toThrow();
	});

	it("keep a version's content and its config in rows a Durable Object holds, each a megabyte", () => {
		const { sql, library } = setup();
		const content = "x".repeat(MAX_PROMPT_PAYLOAD_BYTES - 2);
		const config = { blob: "y".repeat(MAX_PROMPT_PAYLOAD_BYTES - 11) };
		const prompt = made(
			library.prompts.create({
				name: "big",
				prompt: content,
				config,
				version_description: null,
				...BY,
			}),
		);
		expect(prompt.config).toEqual(config);
		const rows = sql.db
			.prepare(
				`SELECT length(CAST(prompt AS BLOB)) AS n FROM prompts
				 UNION ALL SELECT length(CAST(config AS BLOB)) FROM prompt_configs`,
			)
			.all() as Array<{ n: number }>;
		for (const row of rows) expect(row.n).toBeLessThanOrEqual(1_000_000);
		const fetched = library.prompts.fetch("big", {}, true);
		expect("prompt" in fetched && fetched.prompt.prompt.length).toBe(content.length);
	});

	it("refuse a version whose row would pass what one row holds, as the JSON kept weighs it", () => {
		const { sql, library } = setup();
		// 90,000 of `1e20`: 540,000 bytes as PostHog weighs a payload, 1,980,000 as JSON keeps them.
		const content = (filler: number) => ["f".repeat(filler), ...Array<number>(90_000).fill(1e20)];
		// One name throughout: a refused write keeps nothing, and the row's size is the content's.
		const create = (filler: number) =>
			library.prompts.create({
				name: "edge",
				prompt: content(filler),
				config: null,
				version_description: null,
				...BY,
			});
		const past = create(100_000);
		if (!isRefused(past)) throw new Error("not refused");
		expect(past.refused).toMatchObject({ status: 400, code: "limit_exceeded", attr: "prompt" });
		// The edge, where the refusal's own count says: kept there, refused a byte past it.
		const held = Number(/this one would hold (\d+),/.exec(past.refused.detail)?.[1]);
		const edge = 100_000 - (held - 2_000_000);
		const over = create(edge + 1);
		expect(isRefused(over) && over.refused.detail).toMatch(
			/^A prompt's version holds at most 2000000 bytes, what one row of its Durable Object holds; this one would hold 2000001, \d+ of them in `prompt`\.$/,
		);
		const kept = made(create(edge));
		expect(kept.version).toBe(1);
		// Weighed as kept, every column of it, the row is the limit to the byte.
		const row = sql.db.prepare("SELECT * FROM prompts WHERE name = 'edge'").get() as Record<
			string,
			string | number | null
		>;
		expect(rowBytes(...Object.values(row))).toBe(2_000_000);
		// A publish past it is refused whole: the latest stays the latest.
		const refused = library.prompts.publish("edge", {
			base_version: 1,
			prompt: content(edge + 1),
			version_description: null,
			...BY,
		});
		expect(refused !== null && isRefused(refused) && refused.refused.code).toBe("limit_exceeded");
		const rows = sql.db
			.prepare("SELECT name, version, is_latest FROM prompts ORDER BY seq")
			.all() as Array<{ name: string; version: number; is_latest: number }>;
		expect(rows).toEqual([{ name: "edge", version: 1, is_latest: 1 }]);
	});

	it("refuse a version whose config's row would pass what one row holds", () => {
		const { library } = setup();
		const config = Object.fromEntries(Array.from({ length: 90_000 }, (_, i) => [`k${i}`, 1e20]));
		const refused = library.prompts.create({
			name: "configured",
			prompt: "hi",
			config,
			version_description: null,
			...BY,
		});
		expect(isRefused(refused) && refused.refused).toMatchObject({
			status: 400,
			code: "limit_exceeded",
			attr: "config",
		});
		expect(library.prompts.fetch("configured", {}, true)).not.toHaveProperty("prompt");
	});

	it("never bind more than a Durable Object's 100 values to a query, however many prompts a page holds", () => {
		const { sql, library } = setup();
		for (let i = 0; i < 140; i++) {
			made(
				library.prompts.create({
					name: `p-${i}`,
					prompt: `text ${i}`,
					config: { i },
					version_description: null,
					...BY,
				}),
			);
			made(library.prompts.setLabel(`p-${i}`, "production", 1, BY));
		}
		for (let v = 2; v <= 120; v++)
			made(
				library.prompts.publish("p-0", {
					base_version: v - 1,
					prompt: `text 0 v${v}`,
					version_description: null,
					...BY,
				}),
			);
		const listed = library.prompts.list({
			content: "full",
			resolve: true,
			label: "production",
			order_by: "name",
			limit: 1000,
			offset: 0,
			max_bytes: 8_000_000,
			search: "text",
		});
		expect("prompts" in listed && listed.prompts.length).toBe(140);
		expect("prompts" in listed && listed.prompts.every((row) => row.all_labels.length === 1)).toBe(
			true,
		);
		const versions = library.prompts.versions("p-0", { limit: 100 });
		expect(versions?.versions.length).toBe(100);
		expect(sql.most()).toBeLessThanOrEqual(100);
	});

	it("keep nothing of a refused write", () => {
		const { sql, library } = setup();
		made(
			library.prompts.create({
				name: "p",
				prompt: "one",
				config: null,
				version_description: null,
				...BY,
			}),
		);
		const count = (table: string) =>
			(sql.db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n;
		const before = [count("prompts"), count("prompt_references"), count("prompt_configs")];
		const edited = library.prompts.publish("p", {
			base_version: 1,
			edits: [{ old: "nowhere", new: "x" }],
			config: { kept: false },
			version_description: null,
			...BY,
		});
		expect(edited !== null && isRefused(edited)).toBe(true);
		expect(
			isRefused(
				library.prompts.create({
					name: "q",
					prompt: "@@@prompt:name=missing|version=1@@@",
					config: { kept: false },
					version_description: null,
					...BY,
				}),
			),
		).toBe(true);
		expect([count("prompts"), count("prompt_references"), count("prompt_configs")]).toEqual(before);
	});

	it("free an archived name, its versions and references kept, its labels gone", () => {
		const { sql, library } = setup();
		made(
			library.prompts.create({
				name: "base",
				prompt: "b",
				config: null,
				version_description: null,
				...BY,
			}),
		);
		made(
			library.prompts.create({
				name: "p",
				prompt: "@@@prompt:name=base|version=1@@@",
				config: null,
				version_description: null,
				...BY,
			}),
		);
		made(library.prompts.setLabel("p", "production", 1, BY));
		expect(made(library.prompts.archive("p", NOW))).toEqual([1]);
		const rows = sql.db.prepare("SELECT deleted, is_latest FROM prompts WHERE name = 'p'").all();
		expect(rows).toEqual([{ deleted: 1, is_latest: 0 }]);
		expect(
			(sql.db.prepare("SELECT count(*) AS n FROM prompt_labels").get() as { n: number }).n,
		).toBe(0);
		expect(
			(sql.db.prepare("SELECT count(*) AS n FROM prompt_references").get() as { n: number }).n,
		).toBe(1);
		expect(library.prompts.referencesTo("base")).toEqual([]);
		const again = made(
			library.prompts.create({
				name: "p",
				prompt: "fresh",
				config: null,
				version_description: null,
				...BY,
			}),
		);
		expect(again.version).toBe(1);
	});
});
