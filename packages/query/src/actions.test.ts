/**
 * Actions, held to PostHog's cases: its selector's parts and the regular
 * expression it makes of one (`posthog/models/test/test_event_model.py` at
 * 6e7cc9f), run through DuckDB's regular expressions as well as JavaScript's.
 */

import { describe, expect, it } from "vitest";
import { type ActionSpec, parseSelector, selectorRegex } from "./actions.ts";
import { checkDialect, DIALECTS, literal } from "./dialect.ts";
import { datafusion, duckJson, hasDuckDb, hasUv } from "./engines.fixture.ts";
import { filterSql, type RowContext } from "./filters.ts";

interface Element {
	tag_name?: string;
	attr_class?: string[];
	text?: string;
	href?: string;
	attr_id?: string;
	nth_child?: number;
	nth_of_type?: number;
	attributes?: Record<string, string>;
}

/** PostHog's `elements_to_string` (`posthog/models/element/element.py`). */
function elementsToString(elements: Element[]): string {
	const escape = (text: string) => text.replaceAll('"', '\\"');
	return elements
		.map((element) => {
			let out = element.tag_name ?? "";
			for (const name of [...(element.attr_class ?? [])].sort())
				out += `.${name.replaceAll('"', "")}`;
			const attributes: Record<string, string> = {
				...(element.text ? { text: element.text } : {}),
				"nth-child": String(element.nth_child ?? 0),
				"nth-of-type": String(element.nth_of_type ?? 0),
				...(element.href ? { href: element.href } : {}),
				...(element.attr_id ? { attr_id: element.attr_id } : {}),
				...element.attributes,
			};
			const sorted = Object.entries(attributes).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
			return `${out}:${sorted.map(([k, v]) => `${escape(k)}="${escape(v)}"`).join("")}`;
		})
		.join(";");
}

describe("PostHog's selector", () => {
	const parts = (selector: string) =>
		parseSelector(selector).map((part) => ({
			data: part.data,
			direct: part.direct_descendant,
			order: part.unique_order,
		}));

	it("splits on spaces and `>`: test_selector_splitting", () => {
		for (const selector of ["div > span > a", "div span > a", "div span a", "div > span a"])
			expect(parseSelector(selector)).toHaveLength(3);
	});

	it("reads the innermost first: test_selector_child, test_selector_child_direct_descendant", () => {
		expect(parts("div span")).toEqual([
			{ data: { tag_name: "span" }, direct: false, order: 0 },
			{ data: { tag_name: "div" }, direct: false, order: 0 },
		]);
		expect(parts("div > span")).toEqual([
			{ data: { tag_name: "span" }, direct: false, order: 0 },
			{ data: { tag_name: "div" }, direct: true, order: 0 },
		]);
	});

	it("reads attributes and ids: test_selector_attribute, test_selector_id", () => {
		expect(parts('div[data-id="5"] > span')[1]).toEqual({
			data: { tag_name: "div", "attributes__attr__data-id": "5" },
			direct: true,
			order: 0,
		});
		expect(parts('[id="5"] > span')[1]).toEqual({ data: { attr_id: "5" }, direct: true, order: 0 });
	});

	it("keeps spaces in a quoted value, and trims: test_selector_attribute_with_spaces, test_selector_with_spaces", () => {
		expect(parts('  [data-id="foo bar]"]  ')).toEqual([
			{ data: { "attributes__attr__data-id": "foo bar]" }, direct: false, order: 0 },
		]);
		expect(parts("span    ")).toEqual([{ data: { tag_name: "span" }, direct: false, order: 0 }]);
	});

	it("reads classes and nth-child: test_class, test_nth_child", () => {
		expect(parts("div.classone.classtwo > span")[1]?.data).toEqual({
			tag_name: "div",
			attr_class__contains: ["classone", "classtwo"],
		});
		expect(parts("div > span:nth-child(3)")[0]?.data).toEqual({ tag_name: "span", nth_child: "3" });
		expect(parts("div.foo-nth-child(2)").map((p) => p.data)).toEqual([
			{ tag_name: "div", attr_class__contains: ["foo-nth-child(2)"] },
		]);
		expect(parts("nth-child(2)").map((p) => p.data)).toEqual([{ tag_name: "nth-child(2)" }]);
	});

	it("orders repeated parts, drops `*`, unescapes `\\:`: test_unique_order, test_asterisk_in_query, test_slash_colon", () => {
		expect(parts("div > div").map((p) => p.order)).toEqual([0, 1]);
		expect(parts("div > *")).toEqual([{ data: { tag_name: "div" }, direct: false, order: 0 }]);
		expect(parts("div > * > div").map((p) => [p.direct, p.order])).toEqual([
			[false, 0],
			[false, 1],
		]);
		expect(parts("div#root\\:id")[0]?.data).toEqual({ tag_name: "div", attr_id: "root:id" });
	});
});

/** `test_selector_matches_elements_chain`'s cases. */
const MATCHING: Array<[string, string, Element[], boolean]> = [
	[
		"a sibling class the selector does not name can carry any character",
		".flex",
		[{ tag_name: "div", attr_class: ["flex", "w-1/2", "!mt-0", "hover:bg-blue-500/75"] }],
		true,
	],
	[
		"a target class can carry slashes and bangs",
		".bg-yellow/50",
		[{ tag_name: "div", attr_class: ["bg-yellow/50"] }],
		true,
	],
	[
		"a tailwind arbitrary-value target class",
		".max-w-[1045px]",
		[{ tag_name: "div", attr_class: ["max-w-[1045px]"] }],
		true,
	],
	[
		"an attribute value with a pre-escaped quote",
		'div[title="say \\"hi\\""]',
		[{ tag_name: "div", attributes: { attr__title: 'say "hi"' } }],
		true,
	],
	[
		"a single-quoted attribute value containing double quotes",
		"div[title='say \"hi\"']",
		[{ tag_name: "div", attributes: { attr__title: 'say "hi"' } }],
		true,
	],
	[
		"a neighboring attribute value containing a quote",
		'div[title="hi"]',
		[{ tag_name: "div", attributes: { "attr__data-x": 'a"b', attr__title: "hi" } }],
		true,
	],
	[
		"a semicolon inside an attribute value stays inside the element",
		'input[type="text"]',
		[
			{
				tag_name: "input",
				attributes: { attr__style: "display: flex; gap: 4px", attr__type: "text" },
			},
		],
		true,
	],
	[
		"two attributes with others between them, in any order",
		'[type="button"][ng-click="continue()"]',
		[
			{
				tag_name: "button",
				attributes: {
					attr__type: "button",
					"attr__ng-disabled": "busy",
					"attr__ng-click": "continue()",
				},
			},
		],
		true,
	],
	[
		"two attributes in single quotes after a tag",
		"button[type='button'][data-x='a']",
		[{ tag_name: "button", attributes: { "attr__data-x": "a", attr__type: "button" } }],
		true,
	],
	[
		"two attributes on different elements",
		'[type="button"][ng-click="continue()"]',
		[
			{ tag_name: "button", attributes: { attr__type: "button" } },
			{ tag_name: "div", attributes: { "attr__ng-click": "continue()" } },
		],
		false,
	],
	[
		"a tag and its two attributes on different elements",
		"button[type='button'][data-x='a']",
		[
			{ tag_name: "button" },
			{ tag_name: "div", attributes: { "attr__data-x": "a", attr__type: "button" } },
		],
		false,
	],
	[
		"two attributes followed by a class the element does not have",
		'button[type="button"][data-x="a"].active',
		[{ tag_name: "button", attributes: { "attr__data-x": "a", attr__type: "button" } }],
		false,
	],
	[
		"the same attribute with two different values",
		'[data-x="a"][data-x="b"]',
		[{ tag_name: "div", attributes: { "attr__data-x": "b" } }],
		false,
	],
	[
		"two attributes with an escaped quote in a value",
		"[title='it\\'s'][data-x='a']",
		[{ tag_name: "div", attributes: { "attr__data-x": "a", attr__title: "it's" } }],
		true,
	],
	[
		"two attribute names that only match the end of longer names",
		'button[foo="1"][bar="2"]',
		[{ tag_name: "button", attributes: { "attr__data-bar": "2", "attr__data-foo": "1" } }],
		false,
	],
	[
		"two attributes after a tag and a position the element does not have",
		'button:nth-child(2)[type="button"][data-x="a"]',
		[{ tag_name: "div", nth_child: 1, attributes: { "attr__data-x": "a", attr__type: "button" } }],
		false,
	],
	[
		"an attribute value with nested quotes and an equals sign",
		"[ng-class=\"{'selected': data.raising_for=='myself'}\"]",
		[
			{
				tag_name: "div",
				attributes: { "attr__ng-class": "{'selected': data.raising_for=='myself'}" },
			},
		],
		true,
	],
	[
		"attribute value mismatch",
		'div[title="hi"]',
		[{ tag_name: "div", attributes: { attr__title: "bye" } }],
		false,
	],
	["class not on the element", ".flex", [{ tag_name: "div", attr_class: ["lex"] }], false],
	[
		"direct child combinator still matches parent and child",
		"a > b",
		[{ tag_name: "b" }, { tag_name: "a" }],
		true,
	],
	[
		"descendant combinator still matches parent and child",
		"a b",
		[{ tag_name: "b" }, { tag_name: "a" }],
		true,
	],
	[
		"direct child combinator does not match the reversed order",
		"a > b",
		[{ tag_name: "a" }, { tag_name: "b" }],
		false,
	],
];

describe("PostHog's selector, as a regular expression over the chain", () => {
	it.each(MATCHING)("%s", (_, selector, elements, expected) => {
		const regex = selectorRegex(parseSelector(selector, false));
		expect(new RegExp(regex).test(elementsToString(elements))).toBe(expected);
	});

	it.skipIf(!hasDuckDb())("matches the same in DuckDB's regular expressions", () => {
		const select = MATCHING.map(([, selector, elements], i) => {
			const regex = selectorRegex(parseSelector(selector, false));
			return `regexp_matches(${literal(elementsToString(elements))}, ${literal(regex)}) AS m${i}`;
		}).join(", ");
		const [row] = JSON.parse(duckJson(`SELECT ${select};`));
		expect(MATCHING.map((_, i) => row[`m${i}`])).toEqual(
			MATCHING.map(([, , , expected]) => expected),
		);
	});
});

describe.skipIf(!hasDuckDb())("an action's steps, as SQL", () => {
	const row: RowContext = { dialect: DIALECTS.duckdb, events: "" };
	const events: Array<{ event: string; url: string | null; chain: string | null }> = [
		{ event: "$pageview", url: "https://ex.com/pricing", chain: null },
		{ event: "$pageview", url: "https://ex.com/docs", chain: null },
		{
			event: "$autocapture",
			url: "https://ex.com/pricing",
			chain: elementsToString([
				{ tag_name: "button", attr_class: ["btn", "primary"], text: "Sign up", attr_id: "signup" },
				{ tag_name: "form" },
			]),
		},
		{
			event: "$autocapture",
			url: "https://ex.com/",
			chain: elementsToString([
				{ tag_name: "a", href: "/pricing", text: "Pricing plans" },
				{ tag_name: "nav" },
			]),
		},
	];
	function matching(action: ActionSpec): boolean[] {
		const rows = events
			.map(
				(e, i) =>
					`SELECT ${i} AS i, ${literal(e.event)} AS event, ${e.url === null ? "NULL" : literal(e.url)} AS url, ${e.chain === null ? "CAST(NULL AS VARCHAR)" : literal(e.chain)} AS elements_chain`,
			)
			.join(" UNION ALL ");
		const sql = `SELECT i, ${filterSql({ type: "action", action }, row)} AS m FROM (${rows}) ORDER BY i;`;
		return (
			JSON.parse(duckJson(sql)) as Array<{
				m: boolean;
			}>
		).map((r) => r.m);
	}

	it("matches an event by its URL, containing it by default", () => {
		expect(matching({ id: 1, steps: [{ event: "$pageview", url: "/pricing" }] })).toEqual([
			true,
			false,
			false,
			false,
		]);
		expect(
			matching({
				id: 1,
				steps: [{ event: "$pageview", url: "https://ex.com/docs", url_matching: "exact" }],
			}),
		).toEqual([false, true, false, false]);
		expect(
			matching({ id: 1, steps: [{ url: "ex\\.com/(pricing|docs)$", url_matching: "regex" }] }),
		).toEqual([true, true, true, false]);
	});

	it("matches a click by its selector, tag, text and link", () => {
		expect(
			matching({ id: 1, steps: [{ event: "$autocapture", selector: "form > button.primary" }] }),
		).toEqual([false, false, true, false]);
		expect(matching({ id: 1, steps: [{ event: "$autocapture", selector: "#signup" }] })).toEqual([
			false,
			false,
			true,
			false,
		]);
		expect(matching({ id: 1, steps: [{ event: "$autocapture", tag_name: "a" }] })).toEqual([
			false,
			false,
			false,
			true,
		]);
		expect(matching({ id: 1, steps: [{ event: "$autocapture", text: "Sign up" }] })).toEqual([
			false,
			false,
			true,
			false,
		]);
		expect(
			matching({
				id: 1,
				steps: [{ event: "$autocapture", text: "plans", text_matching: "contains" }],
			}),
		).toEqual([false, false, false, true]);
		expect(matching({ id: 1, steps: [{ event: "$autocapture", href: "/pricing" }] })).toEqual([
			false,
			false,
			false,
			true,
		]);
		expect(
			matching({
				id: 1,
				steps: [{ event: "$autocapture", href: "PRIC", href_matching: "contains" }],
			}),
		).toEqual([false, false, false, true]);
	});

	/**
	 * Whether each event is the action: events of a name, a URL and an
	 * elements chain. A missing URL fails as NULL, as a missing property fails
	 * every positive filter, and as PostHog's does.
	 */
	function each(
		action: ActionSpec,
		events: Array<{ event: string; url?: string; chain?: string }>,
	): boolean[] {
		const rows = events
			.map(
				(e, i) =>
					`SELECT ${i} AS i, ${literal(e.event)} AS event, ${e.url === undefined ? "CAST(NULL AS VARCHAR)" : literal(e.url)} AS url, ${e.chain === undefined ? "CAST(NULL AS VARCHAR)" : literal(e.chain)} AS elements_chain`,
			)
			.join(" UNION ALL ");
		const sql = `SELECT i, ${filterSql({ type: "action", action }, row)} AS m FROM (${rows}) ORDER BY i;`;
		return (
			JSON.parse(duckJson(sql)) as Array<{
				m: boolean;
			}>
		).map((r) => r.m === true);
	}
	const one = (steps: ActionSpec["steps"]): ActionSpec => ({ id: 1, steps });

	// `posthog/hogql/test/test_action_to_expr.py` at 6e7cc9f, each case as the events it matches.
	it("matches as PostHog's test_action_to_expr.py has it", () => {
		// test_action_to_expr_autocapture_with_selector: its one event counts.
		expect(
			each(one([{ event: "$autocapture", selector: "a.nav-link.active" }]), [
				{ event: "$autocapture", chain: 'a.active.nav-link:text="text"' },
				{ event: "$autocapture", chain: 'a.nav-link:text="text"' },
				{ event: "$pageview", chain: 'a.active.nav-link:text="text"' },
			]),
		).toEqual([true, false, false]);
		// test_action_to_expr_pageview_url_contains: `like '%https://example.com%'`.
		expect(
			each(one([{ event: "$pageview", url: "https://example.com", url_matching: "contains" }]), [
				{ event: "$pageview", url: "https://example.com/pricing" },
				{ event: "$pageview", url: "http://example.com/" },
				{ event: "$pageview" },
				{ event: "custom", url: "https://example.com" },
			]),
		).toEqual([true, false, false, false]);
		// test_action_to_expr_multiple_steps_or: a regex for one, `=` for the other.
		expect(
			each(
				one([
					{ event: "$pageview", url: "https://example2.com", url_matching: "regex" },
					{ event: "custom", url: "https://example3.com", url_matching: "exact" },
				]),
				[
					{ event: "$pageview", url: "x https://example2Xcom y" },
					{ event: "custom", url: "https://example3.com" },
					{ event: "custom", url: "https://example3.com/" },
					{ event: "$pageview", url: "https://example3.com" },
				],
			),
		).toEqual([true, true, false, false]);
		// test_action_to_expr_null_event_resolves_to_true: `event = '$pageview' OR true`.
		expect(
			each(one([{ event: "$pageview" }, { event: null }]), [
				{ event: "a" },
				{ event: "$pageview" },
			]),
		).toEqual([true, true]);
		// test_action_to_expr_autocapture_href_regex: `elements_chain_href =~ …`.
		expect(
			each(one([{ event: "$autocapture", href: "https://example4.com", href_matching: "regex" }]), [
				{ event: "$autocapture", chain: 'a:href="https://example4.com/x"' },
				{ event: "$autocapture", chain: 'a:href="https://example5.com"' },
				{ event: "$autocapture" },
			]),
		).toEqual([true, false, false]);
		// test_action_to_expr_autocapture_text_regex: `arrayExists(x -> x =~ 'blabla', …)`.
		expect(
			each(one([{ event: "$autocapture", text: "blabla", text_matching: "regex" }]), [
				{ event: "$autocapture", chain: 'span:text="x";button:text="blablab"' },
				{ event: "$autocapture", chain: 'button:text="bla bla"' },
			]),
		).toEqual([true, false]);
		// test_action_to_expr_autocapture_text_contains: `x ilike '%blabla%'` of each text.
		expect(
			each(one([{ event: "$autocapture", text: "blabla", text_matching: "contains" }]), [
				{ event: "$autocapture", chain: 'button:text="Say BlaBlah"' },
				{ event: "$autocapture", chain: 'button:text="bla";span:text="bla"' },
			]),
		).toEqual([true, false]);
		// test_action_to_expr_autocapture_text_exact: `x = 'blabla'` of each text.
		expect(
			each(one([{ event: "$autocapture", text: "blabla", text_matching: "exact" }]), [
				{ event: "$autocapture", chain: 'span:text="x";button:text="blabla"' },
				{ event: "$autocapture", chain: 'button:text="blablab"' },
				{ event: "$autocapture", chain: 'button:text="Blabla"' },
			]),
		).toEqual([true, false, false]);
		// test_steps_to_expr_empty_steps: `true`.
		expect(each(one([]), [{ event: "a" }])).toEqual([true]);
	});

	it("is any of its steps", () => {
		expect(
			matching({
				id: 1,
				steps: [
					{ event: "$pageview", url: "/docs" },
					{ event: "$autocapture", text: "Sign up" },
				],
			}),
		).toEqual([false, true, true, false]);
		expect(matching({ id: 1, steps: [] })).toEqual([true, true, true, true]);
	});
});

describe.skipIf(!hasDuckDb() || !hasUv())(
	"a text matched by a regular expression, in both engines",
	() => {
		// Each a chain, a pattern, and whether PostHog's `arrayExists` finds it in a text.
		const CASES: Array<[string, string, boolean]> = [
			['span:text="x";button:text="blablab"', "blabla", true],
			['button:text="nope"', "blabla", false],
			// `^` and `$` are each text's own.
			['span:text="x";button:text="Sign up"', "^Sign up$", true],
			['button:text="Sign up now"', "^Sign up$", false],
			['span:text="xa";button:text="by"', "a.b", false],
			['span:text="xa";button:text="by"', "a\\sb|a[^c]b|a\\Wb", false],
			['span:text="xa";button:text="by"', "(?s)a.b", false],
			// No text, and an empty one.
			['button:nth-child="1"', "x*", false],
			['button:text="";a:text="b"', "^$", true],
			// Flags for the rest of the pattern, as Rust and RE2 take them.
			['button:text="sign in"', "(?i)^SIGN", true],
			['button:text="sign in"', "^SIGN", false],
			// A text's own line break: not a text's end, and `.` takes it only with `s`.
			['a:text="a\nb"', "^b", false],
			['a:text="a\nb"', "(?s)a.b", true],
			// ClickHouse's `.` takes a line break unless told `(?-s)`.
			['a:text="a\nb"', "a.b", true],
			// Unicode, classes and their escapes.
			['a:text="Ünïcödé"', "^\\p{L}+$", true],
			['a:text="x 1";b:text="2"', "\\d\\s\\d", false],
			['a:text="x 1 2"', "\\d\\s\\d", true],
		];

		function sql(dialect: "duckdb" | "r2sql"): string {
			const row: RowContext = { dialect: DIALECTS[dialect], events: "" };
			const rows = CASES.map(
				([chain, pattern], i) =>
					`SELECT ${i} AS i, ${filterSql({ type: "action", action: { id: 1, steps: [{ event: "$autocapture", text: pattern, text_matching: "regex" }] } }, row)} AS m FROM (SELECT '$autocapture' AS event, ${literal(chain.replaceAll("\\n", "\n"))} AS elements_chain) e`,
			);
			return `${rows.join(" UNION ALL ")} ORDER BY i`;
		}

		it("finds each as PostHog's arrayExists does, in DuckDB and in DataFusion", () => {
			const want = CASES.map(([, , found]) => found);
			const duck = (JSON.parse(duckJson(`${sql("duckdb")};`)) as Array<{ m: boolean }>).map(
				(r) => r.m === true,
			);
			expect(duck).toEqual(want);
			expect(checkDialect(sql("r2sql"))).toEqual([]);
			const basin = datafusion(sql("r2sql")).map((r) => r.m === true);
			expect(basin).toEqual(want);
		});
	},
);
