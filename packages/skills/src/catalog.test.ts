/**
 * Plovent's own skills, built (API.md §5.44): `scripts/build.ts` held to
 * PostHog's tests of its skill build at `019dfc5109`,
 * `products/posthog_ai/scripts/test/test_build_skills.py` — frontmatter
 * parsed and validated, the files and the entry point, the catalog's names,
 * lint, links and binary files — each over a temporary directory, as
 * PostHog's use `tmp_path`, and named after PostHog's. Where Plovent's build
 * differs by design, the case says so: no Jinja, no products, a skill's name
 * its directory's, and its frontmatter in the one form Plovent writes.
 *
 * Then the catalog that ships: the module checked in is what a build makes
 * now; every skill within SEP-2640's limits; every digest its bytes'; every
 * frontmatter what its block reads as, to YAML 1.1 and 1.2 alike.
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import {
	buildCatalog,
	buildSkill,
	envLike,
	LINKED,
	MODULE_PATH,
	parseFrontmatter,
	renderModule,
	SKILLS_DIR,
	validateFrontmatter,
} from "../scripts/build.ts";
import { SHIPPED_SKILLS, shippedSkillMd } from "./catalog.ts";
import { MAX_SKILL_BYTES, MAX_SKILL_RESOURCES, renderFrontmatter } from "./format.ts";

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A temporary skills root, PostHog's `tmp_path`, its files written as given. */
function root(files: Record<string, string | Uint8Array>): string {
	const dir = mkdtempSync(join(tmpdir(), "skills-"));
	dirs.push(dir);
	for (const [path, content] of Object.entries(files)) {
		mkdirSync(dirname(join(dir, path)), { recursive: true });
		writeFileSync(join(dir, path), content);
	}
	return dir;
}

/** Makes the directory a git repository tracking these of its files, and no others. */
function tracked(dir: string, paths: string[]): void {
	for (const args of [
		["init", "-q"],
		["add", "-f", "--", ...paths],
	]) {
		const done = spawnSync("git", args, { cwd: dir, encoding: "utf8" });
		if (done.status !== 0) throw new Error(`git ${args[0]}: ${done.stderr}`);
	}
}

/** A `SKILL.md` in the one form Plovent's build takes: canonical frontmatter, a blank line, the body. */
const skillMd = (name: string, description: string, body = "# Body\n") =>
	`${renderFrontmatter({ name, description })}\n${body}`;

const sha256 = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

/** Whether the temporary directory's disk reads `A` as `a`. */
function caseInsensitive(): boolean {
	const dir = mkdtempSync(join(tmpdir(), "case-"));
	try {
		writeFileSync(join(dir, "a"), "");
		return existsSync(join(dir, "A"));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

describe("frontmatter (test_build_skills.py)", () => {
	it.each([
		[
			"with-frontmatter",
			"---\nname: my-skill\ndescription: A skill\n---\n# Body\n",
			{ name: "my-skill", description: "A skill" },
			"# Body",
		],
		["no-frontmatter", "No frontmatter here\n# Just body\n", {}, "No frontmatter here"],
		[
			"quoted-values",
			"---\nname: 'quoted-name'\ndescription: \"double-quoted\"\n---\nBody\n",
			{ name: "quoted-name", description: "double-quoted" },
			"Body",
		],
	])("test_parse_frontmatter[%s]", (_id, text, meta, bodyStart) => {
		const parsed = parseFrontmatter(text);
		expect(parsed.metadata).toEqual(meta);
		expect(parsed.body.startsWith(bodyStart)).toBe(true);
	});

	it("test_validate_frontmatter_valid", () => {
		const fields = validateFrontmatter(
			"---\nname: my-skill\ndescription: A good skill\n---\n# Body\n",
			"test.md",
		);
		expect(fields.name).toBe("my-skill");
		expect(fields.description).toBe("A good skill");
	});

	it.each([
		["no-frontmatter", "No frontmatter\n", "Missing YAML frontmatter"],
		["missing-description", "---\nname: only-name\n---\nBody\n", "description"],
		["missing-name", "---\ndescription: only-desc\n---\nBody\n", "name"],
	])("test_validate_frontmatter_invalid[%s]", (_id, text, fragment) => {
		expect(() => validateFrontmatter(text, "test.md")).toThrow(fragment);
	});

	it("test_lint_all_catches_overlong_project_skill_description", () => {
		const dir = root({
			"bad-skill/SKILL.md": `---\nname: bad-skill\ndescription: ${"x".repeat(1025)}\n---\n# Body\n`,
		});
		expect(buildCatalog(dir).errors.join("\n")).toContain("at most 1024 characters");
	});

	// Plovent's own: one form, so that every YAML parser reads the block alike.
	it("refuses frontmatter in any form but Plovent's, saying the form", () => {
		const dir = root({
			"my-skill/SKILL.md": "---\nname: my-skill\ndescription: A skill\n---\n\n# Body\n",
		});
		const { errors } = buildCatalog(dir);
		expect(errors).toHaveLength(1);
		expect(errors[0]).toContain("write the frontmatter as Plovent renders it");
		expect(errors[0]).toContain('name: "my-skill"');
	});

	it("refuses a field the Agent Skills spec does not define, and a value of the wrong kind", () => {
		const extra = root({
			"my-skill/SKILL.md": '---\nname: "my-skill"\ndescription: "d"\nauthor: "me"\n---\n\nBody\n',
		});
		expect(buildCatalog(extra).errors[0]).toContain("`author` is not an Agent Skills field");
		const metadata = root({
			"my-skill/SKILL.md":
				'---\nname: "my-skill"\ndescription: "d"\nmetadata:\n  "n": 1\n---\n\nBody\n',
		});
		expect(buildCatalog(metadata).errors[0]).toContain("metadata `n`");
	});
});

describe("files and the entry point (test_build_skills.py)", () => {
	it("test_build_skill_extracts_frontmatter", () => {
		const dir = root({ "bar/SKILL.md": skillMd("bar", "Bar skill", "# Skill body\n") });
		const skill = buildSkill(join(dir, "bar"), dir);
		expect(skill.name).toBe("bar");
		expect(skill.frontmatter.description).toBe("Bar skill");
		expect(shippedSkillMd(skill)).toContain("# Skill body");
		expect(shippedSkillMd(skill)).toContain('name: "bar"');
	});

	it("test_build_skill_collects_all_files", () => {
		const dir = root({
			"multi-file/SKILL.md": skillMd("multi-file", "Multi"),
			"multi-file/references/example.md": "# Example reference\n",
		});
		const skill = buildSkill(join(dir, "multi-file"), dir);
		expect(skill.files.map((file) => file.path)).toEqual(["references/example.md"]);
	});

	it("test_build_skill_ignores_non_allowed_subdirs", () => {
		const files: Record<string, string> = { "with-extras/SKILL.md": skillMd("with-extras", "T") };
		for (const subdir of ["test", "tests", "utils", "lib"])
			files[`with-extras/${subdir}/something.py`] = "x = 1";
		const dir = root(files);
		expect(buildSkill(join(dir, "with-extras"), dir).files).toEqual([]);
	});

	it("test_build_skill_ignores_root_files", () => {
		const dir = root({
			"root-files/SKILL.md": skillMd("root-files", "RF"),
			"root-files/helper.py": "x = 1",
			"root-files/notes.txt": "some notes",
		});
		expect(buildSkill(join(dir, "root-files"), dir).files).toEqual([]);
	});

	it("test_build_skill_validates_entry_point", () => {
		const dir = root({ "no-entry/README.md": "not an entry point" });
		expect(() => buildSkill(join(dir, "no-entry"), dir)).toThrow("Missing SKILL.md entry point");
	});

	it("test_build_skill_entry_point_first", () => {
		const dir = root({
			"ordered/SKILL.md": skillMd("ordered", "Ord"),
			"ordered/references/zzz.md": "last alphabetically",
			"ordered/references/aaa.md": "first alphabetically",
		});
		// `SKILL.md` is the skill's head and body; its other files follow, sorted.
		const skill = buildSkill(join(dir, "ordered"), dir);
		expect(skill.files.map((file) => file.path)).toEqual([
			"references/aaa.md",
			"references/zzz.md",
		]);
	});

	it("test_build_skill_collects_scripts", () => {
		const dir = root({
			"with-scripts/SKILL.md": skillMd("with-scripts", "WS"),
			"with-scripts/scripts/setup.sh": "#!/bin/bash\necho hello\n",
			"with-scripts/scripts/run.py": "print('hi')\n",
		});
		const skill = buildSkill(join(dir, "with-scripts"), dir);
		expect(skill.files.map((file) => [file.path, file.content_type])).toEqual([
			["scripts/run.py", "text/x-python"],
			["scripts/setup.sh", "text/x-shellscript"],
		]);
	});

	// Plovent's own: the example sites ship from where they are built and tested.
	it("ships a linked directory under its path, after its own files, leaving out installs and builds", () => {
		const dir = root({
			"linking/SKILL.md": skillMd("linking", "L", "See [it](references/site/vite.config.ts).\n"),
			"linking/references/guide.md": "g",
			"site/vite.config.ts": "export default {};\n",
			"site/src/main.tsx": "main\n",
			"site/node_modules/vite/index.js": "no",
			"site/dist/client/main.js": "no",
			"site/src/routeTree.gen.ts": "no",
			"site/.env.local": "PLOVENT_API_TOKEN=no",
		});
		tracked(dir, ["site"]);
		const skill = buildSkill(join(dir, "linking"), dir, {
			"references/site": join(dir, "site"),
		});
		expect(skill.files.map((file) => [file.path, file.content_type])).toEqual([
			["references/guide.md", "text/markdown"],
			["references/site/vite.config.ts", "text/plain"],
			["references/site/src/main.tsx", "text/plain"],
		]);
		expect(LINKED["installing-plovent"]).toBeDefined();
	});

	// What a person left beside a site while trying it, a Worker's local secrets among it, is not the site.
	it("ships of a linked directory only what git tracks", () => {
		const dir = root({
			"linking/SKILL.md": skillMd("linking", "L"),
			"site/wrangler.jsonc": "{}\n",
			"site/src/server.ts": "server\n",
			"site/.dev.vars": "PLOVENT_PROXY_SECRET=no",
			"site/notes.md": "no",
			"site/src/scratch.ts": "no",
		});
		tracked(dir, ["site/wrangler.jsonc", "site/src/server.ts"]);
		const skill = buildSkill(join(dir, "linking"), dir, { "references/site": join(dir, "site") });
		expect(skill.files.map((file) => file.path)).toEqual([
			"references/site/wrangler.jsonc",
			"references/site/src/server.ts",
		]);
		// And a directory git does not know is refused, never walked whole.
		const loose = root({
			"linking/SKILL.md": skillMd("linking", "L"),
			"site/wrangler.jsonc": "{}\n",
		});
		expect(() =>
			buildSkill(join(loose, "linking"), loose, { "references/site": join(loose, "site") }),
		).toThrow("ships only what git tracks");
	});

	// An env file is left out by its name, tracked or not, linked or the skill's own: its values may be secrets.
	it("never ships an env file, even a tracked one, but `.env.example`", () => {
		const dir = root({
			"linking/SKILL.md": skillMd("linking", "L"),
			"linking/references/.env": "A=no",
			"linking/references/.dev.vars": "A=no",
			"linking/scripts/.env.production": "A=no",
			"linking/references/.env.example": "A=placeholder\n",
			"site/.env": "A=no",
			"site/.env.production": "A=no",
			"site/.env.local": "A=no",
			"site/.dev.vars": "A=no",
			"site/.dev.vars.staging": "A=no",
			"site/.dev.vars.example": "A=no",
			"site/nested/.env": "A=no",
			"site/.env.example": "A=placeholder\n",
			"site/src/env.d.ts": "types\n",
		});
		tracked(dir, ["site"]);
		const skill = buildSkill(join(dir, "linking"), dir, { "references/site": join(dir, "site") });
		expect(skill.files.map((file) => file.path)).toEqual([
			"references/.env.example",
			"references/site/.env.example",
			"references/site/src/env.d.ts",
		]);
		expect(JSON.stringify(skill)).not.toContain("A=no");
		expect(
			[".env", ".env.local", ".env.production", ".dev.vars", ".dev.vars.example", ".ENV"].map(
				envLike,
			),
		).toEqual([true, true, true, true, true, true]);
		expect([".env.example", "env.d.ts", ".environment", "dev.vars.md"].map(envLike)).toEqual([
			false,
			false,
			false,
			false,
		]);
	});

	// Plovent's own: the name a host lists a skill under is its directory's, as the spec has it.
	it("refuses a skill named otherwise than its directory", () => {
		const dir = root({ "on-disk/SKILL.md": skillMd("in-frontmatter", "D") });
		expect(() => buildSkill(join(dir, "on-disk"), dir)).toThrow(
			"its name, 'in-frontmatter', is not its directory's, 'on-disk'",
		);
	});

	// Only a disk that tells the two apart can hold them: not macOS's, nor Windows'.
	it.skipIf(caseInsensitive())("refuses files a case-insensitive disk would make one", () => {
		const dir = root({
			"cased/SKILL.md": skillMd("cased", "D"),
			"cased/references/Guide.md": "a",
			"cased/references/guide.md": "b",
		});
		expect(() => buildSkill(join(dir, "cased"), dir)).toThrow("only in letter case");
	});
});

describe("the catalog's names, lint, links and files (test_build_skills.py)", () => {
	it("test_build_manifest_produces_valid_structure", () => {
		const dir = root({
			"skill-b/SKILL.md": skillMd("skill-b", "desc"),
			"skill-a/SKILL.md": skillMd("skill-a", "desc"),
		});
		const { skills, errors } = buildCatalog(dir);
		expect(errors).toEqual([]);
		expect(skills.map((skill) => skill.name)).toEqual(["skill-a", "skill-b"]);
		expect(skills[0]?.frontmatter.description).toBe("desc");
	});

	it("test_lint_all_catches_duplicate_skill_names", () => {
		// Two directories, one name: here a name is its directory's, so the second is refused for it.
		const dir = root({
			"same-name/SKILL.md": skillMd("same-name", "Duplicate"),
			"same-name-2/SKILL.md": skillMd("same-name", "Duplicate"),
		});
		const { skills, errors } = buildCatalog(dir);
		expect(skills.map((skill) => skill.name)).toEqual(["same-name"]);
		expect(errors).toHaveLength(1);
		expect(errors[0]).toContain("'same-name', is not its directory's, 'same-name-2'");
	});

	it("test_lint_all_passes_for_valid_skills", () => {
		const dir = root({ "good-skill/SKILL.md": skillMd("good-skill", "A good skill") });
		expect(buildCatalog(dir).errors).toEqual([]);
	});

	it("test_lint_all_passes_with_subdirectories", () => {
		const dir = root({
			"with-refs/SKILL.md": skillMd("with-refs", "Has refs"),
			"with-refs/references/example.md": "# Example\n",
		});
		expect(buildCatalog(dir).errors).toEqual([]);
	});

	it("test_lint_all_catches_missing_frontmatter", () => {
		const dir = root({ "bad-skill/SKILL.md": "# No frontmatter at all\n" });
		expect(buildCatalog(dir).errors).toEqual(["Missing YAML frontmatter in bad-skill/SKILL.md"]);
	});

	it.each([
		["references/payload.md.j2", false],
		["references/payload.md", true],
		["references/missing.md", false],
	])("test_lint_all_checks_reference_links_against_the_bundle[%s]", (target, expected) => {
		const dir = root({
			"linker/SKILL.md": skillMd("linker", "D", `See [payload](${target}).\n`),
			"linker/references/payload.md": "# rendered\n",
		});
		const { errors } = buildCatalog(dir);
		expect(errors.length === 0).toBe(expected);
		if (!expected)
			expect(errors[0]).toContain(`Broken reference link in linker/SKILL.md:6: '${target}'`);
		if (target.endsWith(".j2")) expect(errors[0]).toContain("Link to the built '.md' path");
	});

	it("test_build_skill_rejects_binary_file", () => {
		const dir = root({
			"has-binary/SKILL.md": skillMd("has-binary", "HB"),
			"has-binary/references/image.png": new Uint8Array([
				0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0,
			]),
		});
		expect(() => buildSkill(join(dir, "has-binary"), dir)).toThrow("Binary file not supported");
	});

	it("test_lint_catches_binary_file", () => {
		const dir = root({
			"has-binary/SKILL.md": skillMd("has-binary", "HB"),
			"has-binary/references/image.png": new Uint8Array([
				0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0,
			]),
		});
		expect(buildCatalog(dir).errors).toHaveLength(1);
	});

	// Plovent's own: a reserved name, and text that is not UTF-8.
	it("refuses a reserved name, and a file that is not UTF-8 text", () => {
		const reserved = root({ "new/SKILL.md": skillMd("new", "D") });
		expect(buildCatalog(reserved).errors[0]).toContain(
			"'new' is a reserved name and cannot be used.",
		);
		const latin = root({
			"latin/SKILL.md": skillMd("latin", "D"),
			"latin/references/old.md": new Uint8Array([0x63, 0x61, 0x66, 0xe9]),
		});
		expect(buildCatalog(latin).errors[0]).toContain("is not UTF-8 text");
	});
});

describe("the catalog that ships", () => {
	it("is what a build of `skills/` makes now: run `pnpm --filter @plovent/skills build` if not", () => {
		const { skills, errors } = buildCatalog(SKILLS_DIR, LINKED);
		expect(errors).toEqual([]);
		expect(readFileSync(MODULE_PATH, "utf8")).toBe(renderModule(skills));
	});

	it("holds no env file, whatever git tracks: an example's variables are named in its `.env.example`", () => {
		for (const skill of SHIPPED_SKILLS)
			expect(
				skill.files.map((file) => file.path).filter((path) => envLike(basename(path))),
				skill.name,
			).toEqual([]);
		const installing = SHIPPED_SKILLS.find((skill) => skill.name === "installing-plovent");
		for (const example of ["astro", "tanstack-start"]) {
			const file = installing?.files.find(
				(each) => each.path === `references/examples/${example}/.env.example`,
			);
			expect(file?.content, example).toMatch(/^PLOVENT_HOST=https:\/\/plovent\.example\.com$/m);
			expect(file?.content, example).toMatch(/^PLOVENT_PROJECT_TOKEN=phc_/m);
		}
	});

	it("keeps each skill within SEP-2640's limits, every digest its bytes'", () => {
		expect(SHIPPED_SKILLS.length).toBeGreaterThan(0);
		for (const skill of SHIPPED_SKILLS) {
			const text = shippedSkillMd(skill);
			expect(skill.skill_md, skill.name).toEqual({
				sha256: sha256(text),
				size: Buffer.byteLength(text, "utf8"),
			});
			for (const file of skill.files)
				expect({ sha256: file.sha256, size: file.size }, file.path).toEqual({
					sha256: sha256(file.content),
					size: Buffer.byteLength(file.content, "utf8"),
				});
			expect(skill.files.length + 1).toBeLessThanOrEqual(MAX_SKILL_RESOURCES);
			const total = skill.files.reduce((sum, file) => sum + file.size, skill.skill_md.size);
			expect(total).toBeLessThanOrEqual(MAX_SKILL_BYTES);
		}
	});

	it("says each skill's frontmatter as its block reads, to YAML 1.1 and 1.2 alike", () => {
		for (const skill of SHIPPED_SKILLS) {
			const inner = skill.head.slice("---\n".length, -"---\n".length);
			for (const version of ["1.1", "1.2"] as const)
				expect(parseYaml(inner, { version }), `${skill.name} ${version}`).toEqual(
					skill.frontmatter,
				);
			expect(skill.frontmatter.name).toBe(skill.name);
		}
	});
});
