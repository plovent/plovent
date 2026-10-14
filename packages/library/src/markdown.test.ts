/**
 * A notebook's markdown, held to PostHog's tests of how its server reads it
 * at `6e7cc9f` (MIT, Copyright (c) 2020-2026 PostHog Inc., LICENSES/posthog):
 * - `products/notebooks/backend/test/test_collab.py`: `TestUtf16Diff` and
 *   `TestBuildMarkdownUpdateDiff`, the diff a save is published as, over
 *   the markdown itself where PostHog's take its stored document;
 * - `products/notebooks/backend/test/test_sql_v2_state.py`:
 *   `TestCellExtractionAndEdges`' scanning cases, as the tags the scanner
 *   finds. Left out: what is only about cells (`test_shared_dataframe_names`,
 *   `test_dependency_edges`, `test_sql_wins_dataframe_name_collision`,
 *   `test_insight_default_dataframe_binding`) and rich text
 *   (`test_rich_text_content_yields_no_cells`);
 * - `products/notebooks/backend/test/test_sharing.py`:
 *   `TestExtractReferencedInsightShortIds` and `TestExtractInlineQueryNodes`,
 *   their markdown cases as written, and their rich-text cases where the
 *   rule they hold applies to markdown too, written as `<Query>` tags. Left
 *   out: ProseMirror's nesting and malformed documents
 *   (`walks_nested_content`, `not_a_dict`, `doc_without_content_array`,
 *   `test_iter_prosemirror_nodes_handles_malformed_children`).
 *
 * Each test is named after PostHog's, a parameterized one's rows as pytest
 * names them. The cases after them are plovent's own; their expected values
 * are what PostHog's own functions gave for the same input.
 */

import { describe, expect, it } from "vitest";
import {
	applyUtf16TextChanges,
	buildMarkdownUpdateDiff,
	inlineQueries,
	inlineQueryNodes,
	MAX_PUBLISHED_DIFF_BYTES,
	markdownComponents,
	markdownCrc,
	markdownOfNotebookContent,
	notebookNodes,
	notebookReferences,
	referencedInsightShortIds,
	utf16SingleSpanDiff,
} from "./markdown.ts";

/** PostHog's stored document for a markdown notebook. */
const markdownDoc = (markdown: string) => ({
	type: "doc",
	content: [{ type: "ph-markdown-notebook", attrs: { nodeId: "n1", markdown } }],
});

describe("TestUtf16Diff", () => {
	for (const [name, base, next] of [
		["insert_middle", "hello world", "hello brave world"],
		["delete_middle", "hello brave world", "hello world"],
		["replace_middle", "hello world", "hello there"],
		["append", "hello", "hello world"],
		["prepend", "world", "hello world"],
		["delete_all", "hello", ""],
		["insert_into_empty", "", "hello"],
		["repeated_chars", "aaaa", "aaa"],
		["emoji_replaced", "before 🦔 after", "before 🦕 after"],
		["emoji_inserted", "before after", "before 🦔 after"],
		["emoji_deleted", "before 🦔 after", "before after"],
		["text_after_emoji", "🦔a", "🦔b"],
		["only_emoji_swap_shared_high_surrogate", "🦔", "🦕"],
		["multibyte_text", "naïve café", "naïve cafés ✨"],
	] as const) {
		it(`test_diff_round_trips_through_apply_${name}`, () => {
			const change = utf16SingleSpanDiff(base, next);
			expect(change).not.toBeNull();
			expect(applyUtf16TextChanges(base, [change])).toBe(next);
		});
	}

	it("test_diff_of_equal_strings_is_none", () => {
		expect(utf16SingleSpanDiff("same", "same")).toBeNull();
	});

	it("test_diff_offsets_are_utf16_code_units", () => {
		// "🦔" is two UTF-16 code units, so the trailing char sits at unit offset 2.
		expect(utf16SingleSpanDiff("🦔a", "🦔b")).toEqual({ start: 2, end: 3, text: "b" });
	});

	for (const [name, base, changes] of [
		["end_beyond_base", "abc", [{ start: 0, end: 4, text: "x" }]],
		["start_after_end", "abc", [{ start: 2, end: 1, text: "x" }]],
		[
			"overlapping_changes",
			"abcdef",
			[
				{ start: 0, end: 3, text: "x" },
				{ start: 2, end: 4, text: "y" },
			],
		],
		["non_numeric_offsets", "abc", [{ start: "0", end: 1, text: "x" }]],
		["missing_text", "abc", [{ start: 0, end: 1 }]],
	] as const) {
		it(`test_apply_rejects_invalid_changes_${name}`, () => {
			expect(applyUtf16TextChanges(base, changes)).toBeNull();
		});
	}

	it("test_apply_multiple_ascending_changes", () => {
		expect(
			applyUtf16TextChanges("abcdef", [
				{ start: 0, end: 1, text: "X" },
				{ start: 3, end: 5, text: "Y" },
			]),
		).toBe("XbcYf");
	});

	for (const [name, text, expected] of [
		["empty", "", 0],
		["ascii", "hello", 1427272415],
		["emoji", "# Title\n\nSome text 🦔", 2055511376],
		["multibyte", "naïve café ✨", 591606638],
	] as const) {
		it(`test_markdown_crc_vectors_${name}`, () => {
			// Shared vectors with PostHog's collaboration.test.ts: both sides hash UTF-16-LE bytes.
			expect(markdownCrc(text)).toBe(expected);
		});
	}
});

describe("TestBuildMarkdownUpdateDiff", () => {
	it("test_returns_changes_and_base_crc", () => {
		const diff = buildMarkdownUpdateDiff("hello world", "hello brave world");
		expect(diff).not.toBeNull();
		expect(applyUtf16TextChanges("hello world", diff?.changes ?? [])).toBe("hello brave world");
		expect(diff?.base_crc).toBe(markdownCrc("hello world"));
	});

	it("test_returns_none_when_not_diffable_equal_markdown", () => {
		expect(buildMarkdownUpdateDiff("same", "same")).toBeNull();
	});

	for (const [name, content] of [
		["previous_not_markdown", { type: "doc", content: [] }],
		["next_not_markdown", { type: "doc", content: [] }],
		["previous_none", null],
	] as const) {
		it(`test_returns_none_when_not_diffable_${name} (a diff is of markdown here: a document without any has none to diff)`, () => {
			expect(markdownOfNotebookContent(content)).toBeNull();
		});
	}

	it("test_returns_none_when_diff_too_large", () => {
		expect(buildMarkdownUpdateDiff("", "x".repeat(MAX_PUBLISHED_DIFF_BYTES + 1))).toBeNull();
	});

	for (const [name, content, expected] of [
		["markdown", markdownDoc("# Hi"), "# Hi"],
		["not_a_dict", "nope", null],
		["rich_doc", { type: "doc", content: [{ type: "paragraph" }] }, null],
		["two_nodes", { type: "doc", content: [0, 1].map(() => markdownDoc("a").content[0]) }, null],
		[
			"markdown_not_string",
			{ type: "doc", content: [{ type: "ph-markdown-notebook", attrs: { markdown: 5 } }] },
			null,
		],
	] as const) {
		it(`test_get_markdown_notebook_markdown_${name}`, () => {
			expect(markdownOfNotebookContent(content)).toBe(expected);
		});
	}
});

describe("TestCellExtractionAndEdges (the tags the scanner finds)", () => {
	it("test_extracts_runnable_cells_and_skips_unknown_or_idless_tags (every tag found, the unknown and id-less ones too, for a caller to skip)", () => {
		const components = markdownComponents(
			"# Doc\n\n" +
				'<SQLV2 nodeId="s1" code="select 1" returnVariable="df" />\n\n' +
				'<PythonV2 nodeId="p1" code="out = df.head()" returnVariable="out" />\n\n' +
				'<PythonV2 nodeId="p2" code="import pandas as pd\n\nout = pd.DataFrame()" returnVariable="multiline" />\n\n' +
				'\\<PythonV2 nodeId="p3" code="\\# Build the frame\n\nout = df.head()" returnVariable="recovered" />\n\n' +
				'<Query nodeId="q1" query={{"kind":"SavedInsightNode","shortId":"abc"}} />\n\n' +
				'<Insight nodeId="i1" id="example" returnVariable="insight_df" dataframeQuery="SELECT 1" />\n\n' +
				'<SQLV2 code="select 2" returnVariable="anon" />\n\n' +
				'<RevenueCard metric="arr" />\n',
		);
		expect(
			components.map(({ tag, props }) => [tag, props.nodeId ?? null, props.returnVariable ?? null]),
		).toEqual([
			["SQLV2", "s1", "df"],
			["PythonV2", "p1", "out"],
			["PythonV2", "p2", "multiline"],
			["PythonV2", "p3", "recovered"],
			["Query", "q1", null],
			["Insight", "i1", "insight_df"],
			["SQLV2", null, "anon"],
			["RevenueCard", null, null],
		]);
		expect(components[2]?.props.code).toBe("import pandas as pd\n\nout = pd.DataFrame()");
		expect(components[3]?.props.code).toBe("# Build the frame\n\nout = df.head()");
		expect(components[4]?.props.query).toEqual({ kind: "SavedInsightNode", shortId: "abc" });
		expect(components[5]?.props.dataframeQuery).toBe("SELECT 1");
		expect(components.map((component) => component.line)).toEqual([2, 4, 6, 10, 14, 16, 18, 20]);
	});

	for (const [name, markdown] of [
		["unquoted_prop", "<PythonV2 nodeId=p\n\ncode=print(1) />"],
		["unterminated_quoted_prop", '<PythonV2 nodeId="p\n\nFollowing paragraph'],
	] as const) {
		it(`test_malformed_component_does_not_cross_a_blank_line_${name}`, () => {
			expect(markdownComponents(markdown)).toEqual([]);
		});
	}

	it("test_malformed_single_line_component_keeps_parsed_props", () => {
		const raw = '<PythonV2 nodeId="p" code="print(1)" returnVariable="out" broken="unterminated />';
		expect(markdownComponents(raw)).toEqual([
			{
				tag: "PythonV2",
				props: { nodeId: "p", code: "print(1)", returnVariable: "out", broken: null },
				raw,
				line: 0,
			},
		]);
	});

	it("test_component_scan_is_bounded", () => {
		const markdown = [
			'<PythonV2 nodeId="p" code="',
			...Array<string>(1_001).fill("x"),
			'" />',
		].join("\n");
		expect(markdownComponents(markdown)).toEqual([]);
	});
});

describe("TestExtractReferencedInsightShortIds", () => {
	const query = (shortId: unknown) =>
		`<Query query={${JSON.stringify({ kind: "SavedInsightNode", shortId })}} />`;

	for (const [name, markdown, expected] of [
		["none (an empty notebook)", "", []],
		["single_saved_insight", query("abc123"), ["abc123"]],
		[
			"ad_hoc_query_ignored",
			'<Query nodeId="node-1" query={{"kind":"DataTableNode","source":{"kind":"EventsQuery","select":["*"]}}} />',
			[],
		],
		["deduplicates_repeated_short_ids", `${query("abc")}\n\n${query("abc")}`, ["abc"]],
		["ignores_non_query_nodes", `hello\n\n${query("xyz")}\n\n<Image src="x" />`, ["xyz"]],
		["missing_attrs_skipped (a `<Query>` with no query)", "<Query />", []],
		["empty_short_id_skipped", query(""), []],
		["non_string_short_id_skipped", query(123), []],
		[
			"markdown_saved_insight",
			'<Query hideFilters query={{"kind":"SavedInsightNode","shortId":"abc123"}} />',
			["abc123"],
		],
		[
			"markdown_saved_insight_with_string_query",
			'<Query query="{\\"kind\\":\\"SavedInsightNode\\",\\"shortId\\":\\"abc123\\"}" />',
			["abc123"],
		],
		[
			"markdown_saved_insight_with_even_backslashes_before_quote",
			String.raw`<Query query={{"kind":"SavedInsightNode","shortId":"abc123","path":"C:\\\\"}} />`,
			["abc123"],
		],
		[
			"markdown_query_inside_code_block_ignored",
			'```md\n<Query query={{"kind":"SavedInsightNode","shortId":"abc123"}} />\n```',
			[],
		],
	] as const) {
		it(`test_extract_${name}`, () => {
			expect(referencedInsightShortIds(markdown)).toEqual(expected);
		});
	}
});

describe("TestExtractInlineQueryNodes", () => {
	const DATA_TABLE = { kind: "DataTableNode", source: { kind: "EventsQuery", select: ["*"] } };

	for (const [name, markdown, expected] of [
		["none (an empty notebook)", "", []],
		[
			"saved_insight_excluded",
			'<Query nodeId="node-1" query={{"kind":"SavedInsightNode","shortId":"abc123"}} />',
			[],
		],
		[
			"single_inline_query",
			`<Query nodeId="node-1" query={${JSON.stringify(DATA_TABLE)}} />`,
			[{ nodeId: "node-1", query: DATA_TABLE }],
		],
		[
			"saved_insight_and_inline_mixed",
			'<Query query={{"kind":"SavedInsightNode","shortId":"abc123"}} />\n\n' +
				'<Query nodeId="node-2" query={{"kind":"HogQLQuery","source":{"kind":"EventsQuery","select":["*"]}}} />',
			[
				{
					nodeId: "node-2",
					query: { kind: "HogQLQuery", source: { kind: "EventsQuery", select: ["*"] } },
				},
			],
		],
		[
			"markdown_inline_query_with_explicit_node_id",
			'<Query nodeId="inline-node-1" query={{"kind":"DataTableNode","source":{"kind":"EventsQuery","select":["event"]}}} />',
			[
				{
					nodeId: "inline-node-1",
					query: { kind: "DataTableNode", source: { kind: "EventsQuery", select: ["event"] } },
				},
			],
		],
		[
			"markdown_inline_query_with_derived_node_id",
			'<Query query={{"kind":"DataTableNode","source":{"kind":"EventsQuery","select":["event"],"after":"-24h","limit":1}}} />',
			[
				{
					nodeId: "mdn-197jp5a-0",
					query: {
						kind: "DataTableNode",
						source: { kind: "EventsQuery", select: ["event"], after: "-24h", limit: 1 },
					},
				},
			],
		],
		[
			"markdown_inline_query_with_even_backslashes_before_quote",
			String.raw`<Query nodeId="inline-node-1" query={{"kind":"DataTableNode","source":{"kind":"EventsQuery","select":["event"],"path":"C:\\\\"}}} />`,
			[
				{
					nodeId: "inline-node-1",
					query: {
						kind: "DataTableNode",
						source: { kind: "EventsQuery", select: ["event"], path: "C:\\\\" },
					},
				},
			],
		],
	] as const) {
		it(`test_extract_${name}`, () => {
			expect(inlineQueryNodes(markdown)).toEqual(expected);
		});
	}

	it("test_extract_empty_node_id_skipped (in markdown, PostHog derives one instead)", () => {
		const [node] = inlineQueryNodes(`<Query nodeId="" query={${JSON.stringify(DATA_TABLE)}} />`);
		expect(node?.nodeId).toMatch(/^mdn-[0-9a-z]+-0$/);
	});

	it("test_extract_handles_stringified_query_attr", () => {
		const text = JSON.stringify(JSON.stringify(DATA_TABLE));
		expect(inlineQueryNodes(`<Query nodeId="node-1" query=${text} />`)).toEqual([
			{ nodeId: "node-1", query: DATA_TABLE },
		]);
	});
});

describe("what a notebook refers to (plovent's own)", () => {
	it("names each tag by its node type and identity: its id, a replay timestamp's recording, a group's type", () => {
		const markdown = [
			'<Recording id="0192f3a1-0000-7000-8000-000000000001" />',
			"<FeatureFlag id={1} />",
			'<FeatureFlag id="new-checkout" />',
			'<Person id="0192f3a1-5b2c-7d3e-8f40-a1b2c3d4e5f6" />',
			'<Group id="acme" groupTypeIndex={0} />',
			'<ReplayTimestamp sessionRecordingId="0192f3a1-0000-7000-8000-000000000002" playbackTime={5000} />',
			'<RecordingPlaylist id="aBc12345" />',
			"<Cohort id={5} />",
			"<Dashboard id={3} />",
			'<Insight id="xYz98765" />',
			'<Query query={{"kind":"SavedInsightNode","shortId":"abc123"}} />',
			'<Query query={{"kind":"trend","series":[{"event":"$pageview"}]}} />',
		].join("\n\n");
		expect(notebookReferences(markdown)).toEqual([
			{ tag: "Recording", type: "recording", id: "0192f3a1-0000-7000-8000-000000000001" },
			{ tag: "FeatureFlag", type: "feature-flag", id: "1" },
			{ tag: "FeatureFlag", type: "feature-flag", id: "new-checkout" },
			{ tag: "Person", type: "person", id: "0192f3a1-5b2c-7d3e-8f40-a1b2c3d4e5f6" },
			{ tag: "Group", type: "group", id: "acme", group_type_index: 0 },
			{
				tag: "ReplayTimestamp",
				type: "replay-timestamp",
				id: "0192f3a1-0000-7000-8000-000000000002",
			},
			{ tag: "RecordingPlaylist", type: "recording-playlist", id: "aBc12345" },
			{ tag: "Cohort", type: "cohort", id: "5" },
			{ tag: "Dashboard", type: "dashboard-widget", id: "3" },
			{ tag: "Insight", type: "insight", id: "xYz98765" },
			{ tag: "Query", type: "query", id: "abc123" },
			{ tag: "Query", type: "query", id: null },
		]);
	});

	it("names each once, in the order first written", () => {
		const markdown =
			'<Recording id="b" />\n\n<Recording id="a" />\n\n<Recording id="b" />\n\n' +
			'<Group id="acme" groupTypeIndex={1} />\n\n<Group id="acme" groupTypeIndex="0" />\n\n' +
			'<Group id="acme" groupTypeIndex={0} />';
		expect(notebookReferences(markdown)).toEqual([
			{ tag: "Recording", type: "recording", id: "b" },
			{ tag: "Recording", type: "recording", id: "a" },
			{ tag: "Group", type: "group", id: "acme", group_type_index: 1 },
			{ tag: "Group", type: "group", id: "acme", group_type_index: 0 },
		]);
	});

	it("reads no tag inside fenced code", () => {
		const markdown = '```md\n<Recording id="in-code" />\n```\n\n<Recording id="outside" />';
		expect(notebookReferences(markdown)).toEqual([
			{ tag: "Recording", type: "recording", id: "outside" },
		]);
	});

	it("names nothing for content and unknown tags; a referring tag without its identity is its type alone", () => {
		const markdown = [
			'<Image src="https://example.com/a.png" />',
			'<Embed src="https://example.com" />',
			'<SQLV2 nodeId="s" code="select 1" />',
			'<PythonV2 nodeId="p" code="1" />',
			'<Latex content="x" />',
			"<Map />",
			"<Widget />",
			'<Comment text="hi" />',
			"<Divider />",
			"<Prompt />",
			'<RevenueCard metric="arr" />',
			"<Recording />",
			'<Survey id="" />',
		].join("\n\n");
		expect(notebookReferences(markdown)).toEqual([
			{ tag: "Recording", type: "recording", id: null },
			{ tag: "Survey", type: "survey", id: null },
		]);
		// What `contains` finds a notebook by takes the content tags too.
		expect(notebookNodes(markdown).map((node) => node.type)).toEqual([
			"image",
			"embed",
			"sql-v2",
			"python-v2",
			"latex",
			"map",
			"generated-widget",
			"recording",
			"survey",
		]);
	});

	it("lists every `<Query>` for a save to check, one it cannot read as an object as written", () => {
		const markdown =
			'<Query nodeId="q1" query={{"kind":"trend","series":[{"event":"$pageview"}]}} />\n\n' +
			'<Query query="not json" />\n\n' +
			"<Query />\n\n" +
			'<Query query={{"kind":"SavedInsightNode","shortId":"abc"}} />';
		expect(inlineQueries(markdown)).toEqual([
			{ nodeId: "q1", query: { kind: "trend", series: [{ event: "$pageview" }] }, line: 0 },
			{ nodeId: expect.stringMatching(/^mdn-/), query: "not json", line: 2 },
			{ nodeId: expect.stringMatching(/^mdn-/), query: null, line: 4 },
			{
				nodeId: expect.stringMatching(/^mdn-/),
				query: { kind: "SavedInsightNode", shortId: "abc" },
				line: 6,
			},
		]);
	});
});

describe("read as PostHog's Python reads it (plovent's own)", () => {
	const props = (raw: string) => markdownComponents(raw)[0]?.props;

	it("unescapes a quoted prop as `html.unescape` does: numeric references by the standard's rules, named ones longest first", () => {
		expect(
			props('<A t="&amp;&#65;&#x80;&#0;&#xD800;&notit;&copy;&copy x&#1114112;&#11;&hellip;" />'),
		).toEqual({ t: "&A€\ufffd\ufffd¬it;©© x\ufffd…" });
		expect(props("<A t='Tom &amp; Jerry' />")).toEqual({ t: "Tom & Jerry" });
		// A name HTML5 added is not known here: PostHog's reads `&NewLine;` as a newline.
		expect(props('<A t="&NewLine;" />')).toEqual({ t: "&NewLine;" });
	});

	it("reads any script's decimal digits as a number, as Python's `\\d` and `int` do", () => {
		expect(props("<A n={١٢} f={١.٥} />")).toEqual({ n: 12, f: 1.5 });
	});

	it("strips and splits on Python's whitespace: U+0085 and U+001C are spaces, U+FEFF is not", () => {
		expect(markdownComponents('\u0085<A id="1" />\u0085').map((c) => c.raw)).toEqual([
			'<A id="1" />',
		]);
		expect(markdownComponents('\ufeff<A id="1" />')).toEqual([]);
		expect(props('<A t="x" \u001c/>')).toEqual({ t: "x" });
	});

	it("takes a tag's name as PostHog's regex does, backtracking to the name it closes with", () => {
		expect(markdownComponents("<AB>x</A>")).toEqual([
			{ tag: "AB", props: { B: true }, raw: "<AB>x</A>", line: 0 },
		]);
	});

	it("keeps a prop named `__proto__` as a prop", () => {
		const read = props('<A __proto__="x" />') ?? {};
		expect(Object.hasOwn(read, "__proto__")).toBe(true);
		expect(Object.getPrototypeOf(read)).toBe(Object.prototype);
	});

	it("reads a tag of many `>` in one pass, where PostHog's regex backtracks for minutes", () => {
		const started = performance.now();
		expect(markdownComponents(`<A ${">".repeat(250_000)} x`)).toEqual([]);
		expect(performance.now() - started).toBeLessThan(5_000);
	});
});
