/**
 * The rules and rendering every skill is held to (API.md §5.44), held to
 * PostHog's tests at `019dfc5109`: `test_marketplace_packaging.py`'s
 * `TestFrontmatter`; `test_marketplace_endpoints.py`'s
 * `TestSkillFilePathValidation`; and `test_skills.py`'s `TestSpecProblems`,
 * bar the rows of the Codex sidecar, which plovent does not generate, and of
 * the non-canonical path, which plovent keeps normalized. Each test is named
 * after PostHog's, a parameterized one's rows as pytest or `parameterized`
 * names them.
 *
 * Then plovent's own: the frontmatter read back by YAML 1.1 and 1.2 parsers
 * alike, whatever its text holds; names, metadata and tool names as the
 * Agent Skills spec and SEP-2640 have them; digests over bytes; a body's
 * pages and outline; and Python's near names.
 */

import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import {
	allowedToolProblem,
	bodyPage,
	closeMatches,
	digestOf,
	frontmatterDocument,
	markdownOutline,
	metadataProblem,
	normalizeSkillFilePath,
	renderFrontmatter,
	renderSkillMd,
	type SkillFields,
	SkillPathError,
	skillNameProblem,
	specProblems,
	utf8Size,
	yamlString,
} from "./format.ts";

/** PostHog's `_skill()`: what its packaging tests render, less its files and zip. */
const skill = (overrides: Partial<SkillFields> = {}): SkillFields => ({
	name: "make-fractals",
	description: "Render fractal images. Use when asked to visualize fractals.",
	license: "MIT",
	compatibility: "",
	allowed_tools: ["Bash", "Write"],
	metadata: { author: "posthog" },
	version: 3,
	...overrides,
});

/** PostHog's `yaml.safe_load(block.strip().strip("-"))`: the block's mapping. */
const loaded = (block: string, version: "1.1" | "1.2" = "1.2") =>
	parseYaml(block.trim().replace(/^-+|-+$/g, ""), { version }) as Record<string, unknown>;

const rendered = (overrides: Partial<SkillFields> = {}) =>
	renderFrontmatter(frontmatterDocument(skill(overrides)));

describe("TestFrontmatter (test_marketplace_packaging.py)", () => {
	it("test_frontmatter_is_valid_yaml_with_required_fields", () => {
		const block = rendered();
		expect(block.startsWith("---\n") && block.trimEnd().endsWith("---")).toBe(true);
		const parsed = loaded(block);
		expect(parsed.name).toBe("make-fractals");
		expect(String(parsed.description).startsWith("Render fractal images")).toBe(true);
	});

	it("test_allowed_tools_serialized_as_spec_space_string", () => {
		const parsed = loaded(rendered());
		expect(parsed["allowed-tools"]).toBe("Bash Write");
		expect(parsed).not.toHaveProperty("allowed_tools");
	});

	it("test_version_lives_under_metadata_not_top_level", () => {
		const parsed = loaded(rendered({ version: 7 }));
		expect(parsed).not.toHaveProperty("version");
		expect(parsed.metadata).toMatchObject({ version: "7", author: "posthog" });
	});

	it("test_stored_metadata_version_cannot_clobber_platform_version", () => {
		const parsed = loaded(rendered({ version: 7, metadata: { version: "hax" } }));
		expect((parsed.metadata as Record<string, unknown>).version).toBe("7");
	});

	it("test_blank_optional_fields_are_omitted", () => {
		const parsed = loaded(rendered({ license: "", compatibility: "", allowed_tools: [] }));
		expect(parsed).not.toHaveProperty("license");
		expect(parsed).not.toHaveProperty("compatibility");
		expect(parsed).not.toHaveProperty("allowed-tools");
	});

	it("test_render_skill_md_appends_body_after_frontmatter", () => {
		const out = renderSkillMd(rendered(), "# make-fractals\n\nDo the thing.\n");
		expect(out).toContain("---\n");
		expect(out.trimEnd().endsWith("Do the thing.")).toBe(true);
	});
});

describe("TestSkillFilePathValidation (test_marketplace_endpoints.py)", () => {
	const nul = String.fromCharCode(0);
	it.each([
		["", ""],
		["scripts/", "scripts/"],
		["a//b.md", "a//b.md"],
		["..", ".."],
		["../x.md", "../x.md"],
		["/abs.md", "/abs.md"],
		["SKILL.md", "SKILL.md"],
		["skill.md", "skill.md"],
		["a\\x00b.md", `a${nul}b.md`],
	])("test_rejects_unsafe_paths[%s]", (_id, bad) => {
		expect(() => normalizeSkillFilePath(bad)).toThrow(SkillPathError);
	});

	it.each(["scripts/run.py", "references/guide.md", "a/b/c.md", "scripts/skill.md"])(
		"test_accepts_safe_paths[%s]",
		(good) => {
			expect(normalizeSkillFilePath(good)).toBe(good);
		},
	);

	it("test_backslashes_are_normalized_to_slashes", () => {
		expect(normalizeSkillFilePath("references\\guide.md")).toBe("references/guide.md");
	});
});

describe("TestSpecProblems (test_skills.py)", () => {
	it.each([
		["clean", "my-skill", "Does things.", ["references/guide.md"], []],
		["malformed_name", "Bad/Name", "Does things.", [], ["name_malformed"]],
		["empty_description", "my-skill", "   ", [], ["description_empty"]],
		["overlong_description", "my-skill", "x".repeat(1025), [], ["description_too_long"]],
		["invalid_path", "my-skill", "Does things.", ["../escape.md"], ["file_path_invalid"]],
		["case_collision", "my-skill", "Does things.", ["a.md", "A.md"], ["file_path_collides"]],
		[
			"file_where_a_directory_is_needed",
			"my-skill",
			"Does things.",
			["assets", "assets/logo.png"],
			["file_path_shadows_directory"],
		],
	])("test_reports_a_stable_code_per_problem_%s", (_label, name, description, paths, codes) => {
		expect(specProblems(name, description, paths).map((problem) => problem.code)).toEqual(codes);
	});

	it.each([
		["case_variant", ["a.md", "A.md"], "Rename this file."],
		["exact_duplicate", ["a.md", "a.md"], "Remove this duplicate."],
	])("test_collision_problem_tells_the_author_what_to_change_%s", (_label, paths, instruction) => {
		const problems = specProblems("my-skill", "Does things.", paths);
		expect(problems.map((problem) => problem.code)).toEqual(["file_path_collides"]);
		expect(problems[0]?.message.startsWith(instruction)).toBe(true);
	});

	it.each([
		["bundled_pair", ["assets", "assets/logo.png"], "assets", "Rename 'assets'."],
		[
			"generated_parent",
			["SKILL.md/notes.txt"],
			"SKILL.md/notes.txt",
			"Move this file out of 'SKILL.md/'.",
		],
	])(
		"test_shadow_problem_reports_a_file_the_author_can_change_%s",
		(_label, paths, file, instruction) => {
			const problems = specProblems("my-skill", "Does things.", paths);
			expect(problems.map((problem) => problem.file_path)).toEqual([file]);
			expect(problems[0]?.message.startsWith(instruction)).toBe(true);
		},
	);
});

describe("the frontmatter, as plovent writes it", () => {
	const ch = (code: number) => String.fromCharCode(code);
	/** Text a YAML parser could take for something else, or for a line break, or refuse. */
	const awkward = [
		"yes",
		"no",
		"on",
		"Off",
		"~",
		"null",
		"1e3",
		"0x1F",
		"0o17",
		"012",
		"2026-10-04",
		"12:30:00",
		"- a list?",
		": colon",
		"# not a comment",
		"'single'",
		'"double"',
		"back\\slash",
		"tab\there",
		"new\nline",
		`next line${ch(0x85)}here`,
		`line${ch(0x2028)}separator`,
		`paragraph${ch(0x2029)}separator`,
		`${ch(0xfeff)}byte order mark`,
		`delete${ch(0x7f)}`,
		`bell${ch(7)}`,
		`c1${ch(0x9b)}control`,
		"emoji 😀 and accents: café, Ünïcödé",
		"  leading and trailing  ",
		"",
	];

	it.each(awkward.map((text) => [JSON.stringify(text), text]))(
		"reads back exactly by YAML 1.1 and 1.2: %s",
		(_label, text) => {
			const document = frontmatterDocument(
				skill({
					description: text || "d",
					license: text,
					compatibility: text,
					metadata: { [`k ${text}`.trim() || "k"]: text },
					allowed_tools: ["Bash"],
				}),
			);
			const block = renderFrontmatter(document);
			const inner = block.slice("---\n".length, -"---\n".length);
			for (const version of ["1.1", "1.2"] as const)
				expect(parseYaml(inner, { version }), version).toEqual(document);
		},
	);

	it("writes each scalar as a JSON string, with what YAML would read as a break escaped too", () => {
		expect(yamlString("plain")).toBe('"plain"');
		expect(yamlString(`a${String.fromCharCode(0x2028)}b`)).toBe('"a\\u2028b"');
		expect(yamlString(`${String.fromCharCode(0xfeff)}x`)).toBe('"\\ufeffx"');
		expect(yamlString(`x${String.fromCharCode(0x85)}`)).toBe('"x\\u0085"');
	});

	it("puts metadata's keys in order, its version last, and leaves out an empty field", () => {
		expect(
			rendered({
				metadata: { zeta: "z", Alpha: "a", "adapted-from": "x" },
				license: "",
				version: 2,
			}),
		).toBe(
			[
				"---",
				'name: "make-fractals"',
				'description: "Render fractal images. Use when asked to visualize fractals."',
				"metadata:",
				'  "Alpha": "a"',
				'  "adapted-from": "x"',
				'  "zeta": "z"',
				'  "version": "2"',
				'allowed-tools: "Bash Write"',
				"---",
				"",
			].join("\n"),
		);
	});
});

describe("names, metadata and tools", () => {
	it.each([
		["new", "'new' is a reserved name and cannot be used."],
		["Scouts", "'Scouts' is a reserved name and cannot be used."],
		["a".repeat(65), "Skill name must be 64 characters or fewer."],
		[
			"My-Skill",
			"Only lowercase letters, numbers, and hyphens are allowed. Must not start or end with a hyphen or contain consecutive hyphens.",
		],
		[
			"-lead",
			"Only lowercase letters, numbers, and hyphens are allowed. Must not start or end with a hyphen or contain consecutive hyphens.",
		],
		["double--hyphen", "Consecutive hyphens are not allowed."],
	])("refuses the name %s, in PostHog's words", (name, problem) => {
		expect(skillNameProblem(name)).toBe(problem);
	});

	it("takes a name of the Agent Skills spec's form", () => {
		for (const name of ["a", "querying-plovent-data", "x9", "a".repeat(64)])
			expect(skillNameProblem(name), name).toBeNull();
	});

	it("holds metadata to strings, and keeps `version` and MCP's prefix for their owners", () => {
		expect(metadataProblem("author", "us")).toBeNull();
		expect(metadataProblem("version", "1")).toContain("`version`");
		expect(metadataProblem("io.modelcontextprotocol/skills", "x")).toContain("SEP-2640");
		expect(metadataProblem("", "x")).toContain("1 to 256");
		expect(metadataProblem("k".repeat(257), "x")).toContain("1 to 256");
		expect(metadataProblem(`a${String.fromCharCode(0x2028)}b`, "x")).toContain("line break");
		expect(metadataProblem(`a${String.fromCharCode(10)}b`, "x")).toContain("control character");
		expect(metadataProblem("n", 1)).toContain("strings");
		expect(metadataProblem("n", { a: "b" })).toContain("strings");
	});

	it("refuses a tool name with any whitespace Python sees, which would split it", () => {
		expect(allowedToolProblem("Bash")).toBeNull();
		for (const space of [" ", "\t", String.fromCharCode(0xa0), String.fromCharCode(0x2003)])
			expect(allowedToolProblem(`Bash${space}Write`), JSON.stringify(space)).toBe(
				"Tool names cannot contain whitespace.",
			);
	});
});

describe("digests, pages, outlines and near names", () => {
	it("digests a file's UTF-8 bytes, and counts them", () => {
		const text = "café 😀";
		const bytes = Buffer.from(text, "utf8");
		expect(digestOf(text)).toEqual({
			sha256: createHash("sha256").update(bytes).digest("hex"),
			size: bytes.byteLength,
		});
		expect(utf8Size(text)).toBe(bytes.byteLength);
	});

	it("pages a body by code points, as Python slices it, and says where the next page starts", () => {
		const body = `${"😀".repeat(5)}abc`;
		expect(bodyPage(body, 0, 3)).toEqual({
			body: "😀😀😀",
			body_total_length: 8,
			body_next_offset: 3,
		});
		expect(bodyPage(body, 3, 10)).toEqual({
			body: "😀😀abc",
			body_total_length: 8,
			body_next_offset: null,
		});
		expect(bodyPage(body)).toEqual({ body, body_total_length: 8, body_next_offset: null });
		expect(bodyPage(body, 20, 5).body).toBe("");
	});

	it("outlines a body by its headings, closing `#`s dropped", () => {
		expect(markdownOutline("# One\ntext\n  ## Two ##\n####### seven\n#none\n### Three")).toEqual([
			{ level: 1, text: "One" },
			{ level: 2, text: "Two" },
			{ level: 3, text: "Three" },
		]);
	});

	it("suggests near names as Python's difflib.get_close_matches does", () => {
		const keywords = [
			"False",
			"None",
			"True",
			"and",
			"as",
			"assert",
			"async",
			"await",
			"break",
			"class",
			"continue",
			"def",
			"del",
			"elif",
			"else",
			"except",
			"finally",
			"for",
			"from",
			"global",
			"if",
			"import",
			"in",
			"is",
			"lambda",
			"nonlocal",
			"not",
			"or",
			"pass",
			"raise",
			"return",
			"try",
			"while",
			"with",
			"yield",
		];
		expect(closeMatches("appel", ["ape", "apple", "peach", "puppy"])).toEqual(["apple", "ape"]);
		expect(closeMatches("wheel", keywords)).toEqual(["while"]);
		expect(closeMatches("pineapple", keywords)).toEqual([]);
		expect(closeMatches("accept", keywords)).toEqual(["except"]);
	});
});
