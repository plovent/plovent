/**
 * Skills (API.md §5.44), held to PostHog's tests of its skills store at
 * `019dfc5109`, `products/skills/backend/api/test/test_skills.py`:
 * `TestLLMSkillAPI`'s create, name and file, list and filter, scope, read,
 * body paging and miss, `skill-md`, publish, edit and conflict, archive,
 * duplicate, rename, file and version cases; `TestLLMSkillOwners`' one
 * that holds without owners; `TestSkillContentDigests`' stamping; and
 * `test_marketplace_endpoints.py`'s whitespace tool name. Each test is
 * named after PostHog's, a parameterized one's rows as `parameterized`
 * names them. They run over a project's real `LibraryDO` on `node:sqlite`,
 * its clock the test's.
 *
 * Asserted as PostHog asserts, but where Plovent differs by design:
 * - Routes are `/v0/skills/{name}…`: `PATCH` publishes, `DELETE` archives,
 *   `…/versions` is `resolve`'s list, `…/files/SKILL.md` is `skill-md`, a
 *   file's path one segment with `/` as `%2F`.
 * - The list holds Plovent's own skills too: where PostHog counts the
 *   project's, these ask `?source=project`. `{skills, has_more}`, not
 *   `{count, results}`.
 * - Errors are this API's: `{type, code, detail, attr, extra}`; PostHog's
 *   `edit_index`, `file_path`, `current_version`, `suggestions` and
 *   `available_versions` are under `extra`.
 * - `created_by` is a token's id, and filters as `created_by`, not
 *   `created_by_id`.
 * - `metadata` maps strings to strings and never holds `version`.
 * - A name Plovent ships stands in for one PostHog bundles.
 *
 * Left out: owners (bar the one that holds without them), categories and
 * scouts, ranked search, ETags, throttles, UUID redirects, provenance keys,
 * legacy rows' descriptions, community publishing, access control by
 * object, `spec_problems` (refused at write here), and HEAD.
 */

import { createHash } from "node:crypto";
import { type ShippedSkill, SHIPPED_SKILLS } from "@plovent/skills";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { nodeSql } from "../../destinations/src/sql.fixture.ts";
import { handleApi } from "./api.ts";
import { ADMIN, type Json, libraryProject, type Project } from "./library.fixture.ts";

const DEFAULT_BODY_PAGE_LENGTH = 8000;
const SPEC_DESCRIPTION_MAX_LENGTH = 1024;
const MAX_SKILL_FILE_COUNT = 200;

const project = () => libraryProject(nodeSql(), { at: "2026-10-04T12:00:00Z" });

/** Two names Plovent ships, as PostHog's tests name two it bundles. */
const shipped = (index: number): ShippedSkill => {
	const skill = SHIPPED_SKILLS[index];
	if (!skill) throw new Error(`Plovent ships fewer than ${index + 1} skills`);
	return skill;
};

interface Seed {
	name?: string;
	description?: string;
	body?: string;
	license?: string;
	compatibility?: string;
	allowed_tools?: string[];
	metadata?: Record<string, string>;
	files?: Array<{ path: string; content: string; content_type?: string }>;
	by?: string;
}

/**
 * PostHog's `create_skill` fixture: written straight to the object, as its
 * writes the model, at version 1. `versions` more publish over it.
 */
function seed(p: Project, options: Seed = {}, versions: string[] = []) {
	const name = options.name ?? "my-skill";
	const made = p.work.skills.create({
		name,
		description: options.description ?? "A test skill",
		body: options.body ?? "# Test\nDo the thing.",
		license: options.license ?? "",
		compatibility: options.compatibility ?? "",
		allowed_tools: options.allowed_tools ?? [],
		metadata: options.metadata ?? {},
		files: (options.files ?? []).map((file) => ({
			content_type: "text/plain",
			...file,
		})),
		by: options.by ?? "admin",
		now: p.now(),
		store_max_bytes: 1e12,
	});
	if ("refused" in made) throw new Error(JSON.stringify(made.refused));
	let version = 1;
	for (const body of versions) {
		const published = p.work.skills.publish(name, {
			base_version: version,
			body,
			by: options.by ?? "admin",
			now: p.now(),
			store_max_bytes: 1e12,
		});
		if (!published || "refused" in published) throw new Error("not published");
		version++;
	}
	return made;
}

/** A file's path as the route takes it: one segment. */
const file = (name: string, path: string) => `/v0/skills/${name}/files/${encodeURIComponent(path)}`;

/** PostHog's `parse_skill_md`: the frontmatter as stored fields, and the body after the blank line. */
function parseSkillMd(content: string): Json {
	const match = /^---[^\n]*\n([\s\S]*?)\n---[^\n]*\n?([\s\S]*)$/.exec(content);
	if (!match) throw new Error("no frontmatter");
	const frontmatter = parseYaml(match[1] as string) as Json;
	const body = (match[2] as string).startsWith("\n") ? (match[2] as string).slice(1) : match[2];
	const metadata = Object.fromEntries(
		Object.entries((frontmatter.metadata as Json | undefined) ?? {}).filter(
			([k]) => k !== "version",
		),
	);
	const tools = frontmatter["allowed-tools"];
	return {
		name: frontmatter.name,
		description: String(frontmatter.description ?? ""),
		license: String(frontmatter.license ?? ""),
		compatibility: String(frontmatter.compatibility ?? ""),
		metadata,
		allowed_tools: typeof tools === "string" ? tools.split(/\s+/).filter(Boolean) : [],
		body,
	};
}

const sha256 = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

describe("TestLLMSkillAPI", () => {
	// --- Create ---

	it("test_create_skill_succeeds", async () => {
		const p = project();
		const response = await p.call("POST", "/v0/skills", {
			name: "my-skill",
			description: "Extract PDF text and tables.",
			body: "# PDF Processing\n\nUse pdfplumber.",
		});
		expect(response.status, JSON.stringify(response.body)).toBe(201);
		expect(response.body).toMatchObject({
			name: "my-skill",
			description: "Extract PDF text and tables.",
			body: "# PDF Processing\n\nUse pdfplumber.",
			version: 1,
			is_latest: true,
			latest_version: 1,
			version_count: 1,
		});
	});

	it("test_create_skill_with_all_fields", async () => {
		const p = project();
		const response = await p.call("POST", "/v0/skills", {
			name: "full-skill",
			description: "Full featured skill.",
			body: "# Full\nEverything.",
			license: "Apache-2.0",
			compatibility: "Requires Python 3.12+",
			allowed_tools: ["Bash", "Read"],
			// PostHog's sends `version` too; here it is the skill's own (below).
			metadata: { author: "test-org" },
		});
		expect(response.status).toBe(201);
		expect(response.body).toMatchObject({
			license: "Apache-2.0",
			compatibility: "Requires Python 3.12+",
			allowed_tools: ["Bash", "Read"],
			metadata: { author: "test-org" },
		});
	});

	it("test_create_skill_with_duplicate_name_fails", async () => {
		const p = project();
		seed(p, { name: "existing-skill" });
		const response = await p.call("POST", "/v0/skills", {
			name: "existing-skill",
			description: "Duplicate.",
			body: "# Dup",
		});
		expect(response.status).toBe(400);
		expect(response.body.attr).toBe("name");
		expect(String(response.body.detail)).toContain("already exists");
	});

	for (const [label, name] of [
		["uppercase", "Invalid_Name"],
		["leading_hyphen", "-my-skill"],
		["trailing_hyphen", "my-skill-"],
		["consecutive_hyphens", "my--skill"],
		["reserved_new", "new"],
		["reserved_scouts", "scouts"],
		["reserved_review_hog", "review-hog"],
		["reserved_community", "community"],
	] as const) {
		it(`test_create_skill_validates_name_format_${label}`, async () => {
			const p = project();
			const response = await p.call("POST", "/v0/skills", {
				name,
				description: "Bad name.",
				body: "# Bad",
			});
			expect(response.status).toBe(400);
			expect(response.body.attr).toBe("name");
		});
	}

	for (const [label, index] of [
		["skill_directory", 0],
		["another_shipped_skill", 1],
	] as const) {
		it(`test_create_skill_rejects_a_bundled_skill_name_${label}`, async () => {
			const p = project();
			const { name } = shipped(index);
			const response = await p.call("POST", "/v0/skills", {
				name,
				description: "Shadows a bundled skill.",
				body: "# Shadow",
			});
			expect(response.status).toBe(400);
			expect(response.body.attr).toBe("name");
			expect(String(response.body.detail)).toContain("already ships a skill");
			expect(p.work.skills.read(name)).toBeNull();
		});
	}

	it("test_create_skill_requires_description", async () => {
		const p = project();
		const response = await p.call("POST", "/v0/skills", { name: "no-desc", body: "# No desc" });
		expect(response.status).toBe(400);
		expect(response.body.attr).toBe("description");
	});

	it("test_create_skill_caps_description_at_spec_limit", async () => {
		const p = project();
		const over = await p.call("POST", "/v0/skills", {
			name: "too-long",
			description: "x".repeat(SPEC_DESCRIPTION_MAX_LENGTH + 1),
			body: "# Body",
		});
		expect(over.status).toBe(400);
		const atLimit = await p.call("POST", "/v0/skills", {
			name: "at-limit",
			description: "x".repeat(SPEC_DESCRIPTION_MAX_LENGTH),
			body: "# Body",
		});
		expect(atLimit.status).toBe(201);
	});

	it("test_create_skill_with_files", async () => {
		const p = project();
		const response = await p.call("POST", "/v0/skills", {
			name: "skill-with-files",
			description: "Has bundled files from the start.",
			body: "# Files",
			files: [
				{
					path: "scripts/run.sh",
					content: "#!/bin/bash\necho hi",
					content_type: "text/x-shellscript",
				},
				{ path: "references/guide.md", content: "# Guide" },
			],
		});
		expect(response.status).toBe(201);
		expect(response.body.version).toBe(1);
		const paths = (response.body.files as Json[]).map((one) => one.path).sort();
		expect(paths).toEqual(["references/guide.md", "scripts/run.sh"]);
		// The bundled file body is fetchable via the file endpoint.
		const fetched = await p.call("GET", file("skill-with-files", "scripts/run.sh"));
		expect(fetched.status).toBe(200);
		expect(fetched.body.content).toBe("#!/bin/bash\necho hi");
		expect(fetched.body.content_type).toBe("text/x-shellscript");
	});

	it("test_create_skill_with_oversized_file_fails", async () => {
		const p = project();
		const response = await p.call("POST", "/v0/skills", {
			name: "big-file-skill",
			description: "Has a huge file.",
			body: "# Body",
			files: [{ path: "big.txt", content: "x".repeat(1_100_000) }],
		});
		expect(response.status).toBe(400);
		expect(response.body.attr).toBe("files[0].content");
	});

	it("test_create_skill_with_too_many_files_fails", async () => {
		const p = project();
		const response = await p.call("POST", "/v0/skills", {
			name: "many-files-skill",
			description: "Has too many files.",
			body: "# Body",
			files: Array.from({ length: 201 }, (_, i) => ({ path: `file-${i}.txt`, content: "content" })),
		});
		expect(response.status).toBe(400);
	});

	it("test_create_skill_with_duplicate_file_paths_fails", async () => {
		const p = project();
		const response = await p.call("POST", "/v0/skills", {
			name: "dup-files-skill",
			description: "Has duplicate file paths.",
			body: "# Body",
			files: [
				{ path: "scripts/run.sh", content: "echo a" },
				{ path: "scripts/run.sh", content: "echo b" },
			],
		});
		expect(response.status).toBe(400);
	});

	// --- List ---

	it("test_list_skills_returns_name_and_description_without_body", async () => {
		const p = project();
		seed(p, { name: "skill-a", description: "Does A things." });
		seed(p, { name: "skill-b", description: "Does B things." });
		const response = await p.call("GET", "/v0/skills?source=project");
		expect(response.status).toBe(200);
		const results = response.body.skills as Json[];
		expect(results).toHaveLength(2);
		expect(results.every((one) => "description" in one)).toBe(true);
		expect(results.every((one) => !("body" in one))).toBe(true);
		// Body-paging metadata is meaningless without the body — it must not leak into the list.
		expect(
			results.every((one) => !("body_total_length" in one) && !("body_next_offset" in one)),
		).toBe(true);
	});

	it("test_list_skills_search_by_name", async () => {
		const p = project();
		seed(p, { name: "pdf-processing", description: "Handles PDFs." });
		seed(p, { name: "code-review", description: "Reviews code." });
		const response = await p.call("GET", "/v0/skills?source=project&search=pdf");
		expect(response.status).toBe(200);
		expect((response.body.skills as Json[]).map((one) => one.name)).toEqual(["pdf-processing"]);
	});

	it("test_list_skills_search_by_description", async () => {
		const p = project();
		seed(p, { name: "skill-one", description: "Handles PDF documents." });
		seed(p, { name: "skill-two", description: "Reviews Python code." });
		const response = await p.call("GET", "/v0/skills?source=project&search=python");
		expect(response.status).toBe(200);
		expect((response.body.skills as Json[]).map((one) => one.name)).toEqual(["skill-two"]);
	});

	it("test_list_skills_filter_by_created_by_id", async () => {
		const p = project();
		seed(p, { name: "mine-one", description: "Mine." });
		seed(p, { name: "mine-two", description: "Mine too." });
		seed(p, { name: "theirs", description: "Theirs.", by: "tok_other" });
		const response = await p.call("GET", "/v0/skills?created_by=tok_other");
		expect(response.status).toBe(200);
		expect((response.body.skills as Json[]).map((one) => one.name)).toEqual(["theirs"]);
	});

	it("test_list_skills_without_created_by_id_returns_all", async () => {
		const p = project();
		seed(p, { name: "mine", description: "Mine." });
		seed(p, { name: "theirs", description: "Theirs.", by: "tok_other" });
		const response = await p.call("GET", "/v0/skills?source=project");
		expect(response.status).toBe(200);
		expect(response.body.skills).toHaveLength(2);
	});

	// --- Scopes, by token and by OAuth's caller ---

	for (const [via, label, scopes, status] of [
		["token", "read_scope_allowed", ["llm_skill:read"], 200],
		["token", "unrelated_scope_denied", ["dashboard:read"], 403],
		["oauth", "read_scope_allowed", ["llm_skill:read"], 200],
		["oauth", "unrelated_scope_denied", ["dashboard:read"], 403],
	] as const) {
		it(`test_skill_read_scope_end_to_end_skill_md_${via}_${label}`, async () => {
			const p = project();
			seed(p, { name: "scope-search-skill" });
			const path = file("scope-search-skill", "SKILL.md");
			if (via === "token") {
				const token = await p.issue([...scopes]);
				expect((await p.call("GET", path, undefined, token)).status).toBe(status);
				return;
			}
			const response = await handleApi(
				new Request(`https://example.com${path}`),
				{ ADMIN_TOKEN: ADMIN, PROJECT_ID: p.id },
				{
					library: p.library,
					now: p.now,
					caller: { id: "oauth:person-1", label: "OAuth", scopes: [...scopes] },
				},
			);
			expect(response?.status).toBe(status);
		});
	}

	// --- Get by name ---

	it("test_get_skill_by_name", async () => {
		const p = project();
		seed(p, { name: "fetch-me", description: "Fetchable.", body: "# Fetch me body" });
		const response = await p.call("GET", "/v0/skills/fetch-me");
		expect(response.status).toBe(200);
		expect(response.body).toMatchObject({
			name: "fetch-me",
			description: "Fetchable.",
			body: "# Fetch me body",
		});
		expect(response.body).toHaveProperty("files");
	});

	it("test_get_skill_by_name_returns_short_body_whole_without_paging", async () => {
		const p = project();
		seed(p, { name: "whole-body", body: "0123456789" });
		const { body } = await p.call("GET", "/v0/skills/whole-body");
		expect(body.body).toBe("0123456789");
		expect(body.body_total_length).toBe(10);
		// A body under the default page cap fits in the first page, so nothing is left to fetch.
		expect(body.body_next_offset).toBeNull();
	});

	it("test_get_skill_by_name_caps_first_page_and_reports_next_offset_without_paging", async () => {
		const p = project();
		const text = "x".repeat(DEFAULT_BODY_PAGE_LENGTH + 50);
		seed(p, { name: "huge-body", body: text });
		const { body } = await p.call("GET", "/v0/skills/huge-body");
		expect(body.body).toBe(text.slice(0, DEFAULT_BODY_PAGE_LENGTH));
		expect(body.body_total_length).toBe(DEFAULT_BODY_PAGE_LENGTH + 50);
		expect(body.body_next_offset).toBe(DEFAULT_BODY_PAGE_LENGTH);
	});

	for (const [label, query, expected, next] of [
		["first_page_has_more", "?body_offset=0&body_length=4", "0123", 4],
		["middle_page_has_more", "?body_offset=4&body_length=3", "456", 7],
		["last_page_exact_end", "?body_offset=8&body_length=2", "89", null],
		["length_past_end", "?body_offset=8&body_length=50", "89", null],
		["offset_only_returns_remainder", "?body_offset=7", "789", null],
	] as const) {
		it(`test_get_skill_by_name_pages_through_body_${label}`, async () => {
			const p = project();
			seed(p, { name: "paged-body", body: "0123456789" });
			const { body } = await p.call("GET", `/v0/skills/paged-body${query}`);
			expect(body.body).toBe(expected);
			// Total always reflects the full body, so a client can detect a truncated response.
			expect(body.body_total_length).toBe(10);
			expect(body.body_next_offset).toBe(next);
		});
	}

	it("test_get_skill_by_name_rejects_negative_body_offset", async () => {
		const p = project();
		seed(p, { name: "bad-offset", body: "hello" });
		const response = await p.call("GET", "/v0/skills/bad-offset?body_offset=-1");
		expect(response.status).toBe(400);
		expect(response.body.attr).toBe("body_offset");
	});

	it("test_get_skill_by_name_returns_file_manifest", async () => {
		const p = project();
		seed(p, {
			name: "with-files",
			files: [
				{ path: "scripts/setup.sh", content: "#!/bin/bash\necho hi" },
				// Multibyte on purpose: the MCP Skills extension sizes a file in bytes.
				{ path: "references/guide.md", content: "# Guía ✅" },
			],
		});
		const response = await p.call("GET", "/v0/skills/with-files");
		expect(response.status).toBe(200);
		const files = response.body.files as Json[];
		expect(files).toHaveLength(2);
		const manifest = Object.fromEntries(files.map((one) => [one.path, one]));
		expect([
			manifest["scripts/setup.sh"]?.line_count,
			manifest["scripts/setup.sh"]?.char_count,
		]).toEqual([2, "#!/bin/bash\necho hi".length]);
		const guide = manifest["references/guide.md"] as Json;
		expect([guide.line_count, guide.char_count]).toEqual([1, 8]);
		expect(guide.size).toBe(Buffer.byteLength("# Guía ✅"));
		expect(guide.size).toBe(11);
		expect(guide.sha256).toBe(sha256("# Guía ✅"));
	});

	it("test_get_skill_not_found", async () => {
		const p = project();
		const response = await p.call("GET", "/v0/skills/nonexistent");
		expect(response.status).toBe(404);
	});

	it("test_listed_skill_is_readable_by_the_name_and_version_the_list_returned", async () => {
		const p = project();
		seed(p, { name: "signals-scout-drive-session-completion" });
		const listed = (
			(await p.call("GET", "/v0/skills?source=project")).body.skills as Json[]
		)[0] as Json;
		const response = await p.call("GET", `/v0/skills/${listed.name}?version=${listed.version}`);
		expect(response.status).toBe(200);
		expect([response.body.name, response.body.version]).toEqual([listed.name, listed.version]);
	});

	it("test_get_skill_by_near_miss_name_suggests_the_listed_name", async () => {
		const p = project();
		seed(p, { name: "signals-scout-drive-session-completion" });
		const response = await p.call("GET", "/v0/skills/signals-scout-drive-session?version=1");
		expect(response.status).toBe(404);
		expect(response.body.extra).toMatchObject({
			suggestions: ["signals-scout-drive-session-completion"],
		});
		expect(String(response.body.detail)).toContain("signals-scout-drive-session-completion");
	});

	it("test_get_skill_at_absent_version_names_the_versions_the_store_holds", async () => {
		const p = project();
		seed(p, { name: "versioned-skill" }, ["# v2"]);
		const response = await p.call("GET", "/v0/skills/versioned-skill?version=7");
		expect(response.status).toBe(404);
		expect(response.body.extra).toMatchObject({ available_versions: [1, 2] });
		expect(String(response.body.detail)).toContain("has no version 7");
	});

	// --- Rendered SKILL.md ---

	it("test_skill_md_round_trips_every_stored_spec_field", async () => {
		const p = project();
		seed(p, {
			name: "rendered",
			description: "Renders a SKILL.md.",
			body: "# Rendered\nDo the thing.",
			license: "Apache-2.0",
			compatibility: "Requires Python 3.12+",
			allowed_tools: ["Read", "Bash"],
			metadata: { author: "posthog" },
		});
		const response = await p.call("GET", file("rendered", "SKILL.md"));
		expect(response.status).toBe(200);
		expect(response.body.name).toBe("rendered");
		expect(response.body.version).toBe(1);
		expect(parseSkillMd(response.body.content as string)).toEqual({
			name: "rendered",
			description: "Renders a SKILL.md.",
			license: "Apache-2.0",
			compatibility: "Requires Python 3.12+",
			metadata: { author: "posthog" },
			allowed_tools: ["Read", "Bash"],
			body: "# Rendered\nDo the thing.",
		});
	});

	it("test_skill_md_frontmatter_matches_the_block_in_the_content", async () => {
		const p = project();
		seed(p, { name: "paired", allowed_tools: ["Read"], metadata: { author: "posthog" } });
		const { body } = await p.call("GET", file("paired", "SKILL.md"));
		const block = (body.content as string).split("---\n")[1] as string;
		expect(parseYaml(block)).toEqual(body.frontmatter);
		expect((body.frontmatter as { metadata: Json }).metadata.version).toBe("1");
	});

	it("test_skill_md_pins_to_a_requested_version", async () => {
		const p = project();
		seed(p, { name: "pinned", body: "# v1" }, ["# v2"]);
		const { body } = await p.call("GET", `${file("pinned", "SKILL.md")}?version=1`);
		expect(body.version).toBe(1);
		expect(parseSkillMd(body.content as string).body).toBe("# v1");
		expect((body.frontmatter as { metadata: Json }).metadata.version).toBe("1");
	});

	for (const [label, path] of [
		["missing_skill", file("nonexistent", "SKILL.md")],
		["missing_version", `${file("rendered", "SKILL.md")}?version=9`],
	] as const) {
		it(`test_skill_md_not_found_${label}`, async () => {
			const p = project();
			seed(p, { name: "rendered" });
			expect((await p.call("GET", path)).status).toBe(404);
		});
	}

	// --- Publish new version ---

	it("test_publish_new_version", async () => {
		const p = project();
		seed(p, { name: "evolving-skill", body: "# V1" });
		const response = await p.call("PATCH", "/v0/skills/evolving-skill", {
			body: "# V2 - improved",
			base_version: 1,
		});
		expect(response.status).toBe(200);
		expect(response.body).toMatchObject({ version: 2, body: "# V2 - improved", is_latest: true });
	});

	it("test_publish_stores_version_description", async () => {
		const p = project();
		seed(p, { name: "described-skill", body: "# V1" });
		const response = await p.call("PATCH", "/v0/skills/described-skill", {
			body: "# V2",
			base_version: 1,
			version_description: "  Tightened the steps.  ",
		});
		expect(response.status).toBe(200);
		expect(response.body.version_description).toBe("Tightened the steps.");
		const versions = (await p.call("GET", "/v0/skills/described-skill/versions")).body
			.versions as Json[];
		expect(versions[0]?.version_description).toBe("Tightened the steps.");
		expect(versions[1]?.version_description).toBeNull();
	});

	it("test_publish_carries_forward_unchanged_fields", async () => {
		const p = project();
		seed(p, {
			name: "carry-forward",
			description: "Original desc.",
			body: "# V1",
			license: "MIT",
			compatibility: "Python 3.12+",
		});
		const response = await p.call("PATCH", "/v0/skills/carry-forward", {
			body: "# V2",
			base_version: 1,
		});
		expect(response.status).toBe(200);
		expect(response.body).toMatchObject({
			description: "Original desc.",
			license: "MIT",
			compatibility: "Python 3.12+",
		});
	});

	it("test_publish_can_update_description", async () => {
		const p = project();
		seed(p, { name: "update-desc", description: "Old desc.", body: "# Body" });
		const response = await p.call("PATCH", "/v0/skills/update-desc", {
			description: "New desc.",
			body: "# Body v2",
			base_version: 1,
		});
		expect(response.status).toBe(200);
		expect(response.body.description).toBe("New desc.");
	});

	it("test_publish_with_version_conflict_fails", async () => {
		const p = project();
		seed(p, { name: "conflict-skill", body: "# V1" });
		await p.call("PATCH", "/v0/skills/conflict-skill", { body: "# V2", base_version: 1 });
		const response = await p.call("PATCH", "/v0/skills/conflict-skill", {
			body: "# V2-conflict",
			base_version: 1,
		});
		expect(response.status).toBe(409);
		expect(response.body).toMatchObject({
			detail: "The skill changed since you opened it. Reload the latest version and try again.",
			extra: { current_version: 2 },
		});
	});

	it("test_publish_copies_files_forward", async () => {
		const p = project();
		seed(p, {
			name: "files-carry",
			body: "# V1",
			files: [{ path: "scripts/run.sh", content: "#!/bin/bash" }],
		});
		const response = await p.call("PATCH", "/v0/skills/files-carry", {
			body: "# V2",
			base_version: 1,
		});
		expect(response.status).toBe(200);
		const read = p.work.skills.read("files-carry", 2);
		expect(read && "skill" in read ? read.skill.files.map((one) => one.path) : null).toEqual([
			"scripts/run.sh",
		]);
	});

	// --- Publish with edits (find/replace) ---

	it("test_publish_with_edits_applies_single_replacement", async () => {
		const p = project();
		seed(p, { name: "edit-me", body: "# Title\n\nHello world.\n" });
		const response = await p.call("PATCH", "/v0/skills/edit-me", {
			edits: [{ old: "Hello world.", new: "Hello there." }],
			base_version: 1,
		});
		expect(response.status).toBe(200);
		expect(response.body.version).toBe(2);
		expect(response.body.body).toBe("# Title\n\nHello there.\n");
	});

	it("test_publish_with_edits_applies_sequential_replacements", async () => {
		const p = project();
		seed(p, { name: "seq-edits", body: "alpha\nbeta\ngamma\n" });
		const response = await p.call("PATCH", "/v0/skills/seq-edits", {
			edits: [
				{ old: "alpha", new: "ALPHA" },
				{ old: "beta", new: "BETA" },
			],
			base_version: 1,
		});
		expect(response.status).toBe(200);
		expect(response.body.body).toBe("ALPHA\nBETA\ngamma\n");
	});

	for (const [label, initial, edits, fragment] of [
		["zero_matches", "some content\n", [{ old: "missing", new: "x" }], null],
		["multi_matches", "pick pick pick\n", [{ old: "pick", new: "chose" }], "3 times"],
	] as const) {
		it(`test_publish_with_edits_apply_errors_${label}`, async () => {
			const p = project();
			const name = `edit-apply-err-${label.replaceAll("_", "-")}`;
			seed(p, { name, body: initial });
			const response = await p.call("PATCH", `/v0/skills/${name}`, { edits, base_version: 1 });
			expect(response.status).toBe(400);
			expect((response.body.extra as Json).edit_index).toBe(0);
			if (fragment !== null) expect(String(response.body.detail)).toContain(fragment);
		});
	}

	for (const [label, payload] of [
		[
			"body_and_edits_conflict",
			{ body: "new content\n", edits: [{ old: "content", new: "other" }], base_version: 1 },
		],
		["empty_edits_list", { edits: [], base_version: 1 }],
	] as const) {
		it(`test_publish_rejects_invalid_edit_requests_${label}`, async () => {
			const p = project();
			const name = `invalid-${label.replaceAll("_", "-")}`;
			seed(p, { name, body: "content\n" });
			expect((await p.call("PATCH", `/v0/skills/${name}`, payload)).status).toBe(400);
		});
	}

	it("test_publish_with_edits_exceeding_body_size_limit_fails", async () => {
		const p = project();
		// Seed a body just under the 1 MB limit, then edit to push the result over.
		seed(p, { name: "size-edit", body: `${"x".repeat(1_000_000 - "MARKER".length)}MARKER` });
		const response = await p.call("PATCH", "/v0/skills/size-edit", {
			edits: [{ old: "MARKER", new: `MARKER${"y".repeat(100)}` }],
			base_version: 1,
		});
		expect(response.status).toBe(400);
		expect((response.body.extra as Json).edit_index).toBe(0);
		expect(String(response.body.detail)).toContain("size limit");
	});

	it("test_publish_with_edits_carries_files_forward", async () => {
		const p = project();
		seed(p, {
			name: "edits-files",
			body: "original\n",
			files: [{ path: "references/a.md", content: "A" }],
		});
		const response = await p.call("PATCH", "/v0/skills/edits-files", {
			edits: [{ old: "original", new: "edited" }],
			base_version: 1,
		});
		expect(response.status).toBe(200);
		const read = p.work.skills.read("edits-files", 2);
		if (!read || !("skill" in read)) throw new Error("no version 2");
		expect(read.skill.body).toBe("edited\n");
		expect(read.skill.files.map((one) => one.path)).toEqual(["references/a.md"]);
	});

	// --- Publish with file_edits (per-file find/replace) ---

	const fileText = (p: Project, name: string, path: string, version: number) => {
		const found = p.work.skills.file(name, path, version);
		return found && "file" in found ? found.file?.content : undefined;
	};

	it("test_publish_with_file_edits_patches_single_file", async () => {
		const p = project();
		seed(p, {
			name: "file-patch",
			body: "# Body\n",
			files: [
				{ path: "references/ranking.md", content: "rank high\n" },
				{ path: "references/other.md", content: "untouched\n" },
			],
		});
		const response = await p.call("PATCH", "/v0/skills/file-patch", {
			file_edits: [
				{ path: "references/ranking.md", edits: [{ old: "rank high", new: "rank higher" }] },
			],
			base_version: 1,
		});
		expect(response.status).toBe(200);
		expect(fileText(p, "file-patch", "references/ranking.md", 2)).toBe("rank higher\n");
		expect(fileText(p, "file-patch", "references/other.md", 2)).toBe("untouched\n");
	});

	it("test_publish_with_file_edits_patches_multiple_files", async () => {
		const p = project();
		seed(p, {
			name: "multi-patch",
			body: "# Body\n",
			files: [
				{ path: "references/a.md", content: "alpha\n" },
				{ path: "references/b.md", content: "beta\n" },
			],
		});
		const response = await p.call("PATCH", "/v0/skills/multi-patch", {
			file_edits: [
				{ path: "references/a.md", edits: [{ old: "alpha", new: "ALPHA" }] },
				{ path: "references/b.md", edits: [{ old: "beta", new: "BETA" }] },
			],
			base_version: 1,
		});
		expect(response.status).toBe(200);
		expect(fileText(p, "multi-patch", "references/a.md", 2)).toBe("ALPHA\n");
		expect(fileText(p, "multi-patch", "references/b.md", 2)).toBe("BETA\n");
	});

	for (const [label, seedPath, seedContent, fileEdits, expectedPath, fragment, index] of [
		[
			"unknown_path",
			"references/exists.md",
			"hello\n",
			[{ path: "references/missing.md", edits: [{ old: "x", new: "y" }] }],
			"references/missing.md",
			null,
			null,
		],
		[
			"zero_matches",
			"references/a.md",
			"hello\n",
			[{ path: "references/a.md", edits: [{ old: "missing", new: "x" }] }],
			"references/a.md",
			null,
			0,
		],
		[
			"multi_matches",
			"references/a.md",
			"pick pick\n",
			[{ path: "references/a.md", edits: [{ old: "pick", new: "chose" }] }],
			"references/a.md",
			"2 times",
			0,
		],
	] as const) {
		it(`test_publish_with_file_edits_apply_errors_${label}`, async () => {
			const p = project();
			const name = `file-edit-apply-err-${label.replaceAll("_", "-")}`;
			seed(p, { name, body: "# Body\n", files: [{ path: seedPath, content: seedContent }] });
			const response = await p.call("PATCH", `/v0/skills/${name}`, {
				file_edits: fileEdits,
				base_version: 1,
			});
			expect(response.status).toBe(400);
			const extra = response.body.extra as Json;
			expect(extra.file_path).toBe(expectedPath);
			if (index === null) expect(extra).not.toHaveProperty("edit_index");
			else expect(extra.edit_index).toBe(index);
			if (fragment !== null) expect(String(response.body.detail)).toContain(fragment);
		});
	}

	for (const [label, payload] of [
		[
			"files_and_file_edits_conflict",
			{
				files: [{ path: "references/a.md", content: "new" }],
				file_edits: [{ path: "references/a.md", edits: [{ old: "hello", new: "bye" }] }],
				base_version: 1,
			},
		],
		[
			"duplicate_file_edit_paths",
			{
				file_edits: [
					{ path: "references/a.md", edits: [{ old: "a", new: "A" }] },
					{ path: "references/a.md", edits: [{ old: "b", new: "B" }] },
				],
				base_version: 1,
			},
		],
		["empty_file_edits_list", { file_edits: [], base_version: 1 }],
		[
			"traversal_path",
			{ file_edits: [{ path: "../escape.md", edits: [{ old: "a", new: "b" }] }], base_version: 1 },
		],
		[
			"absolute_path",
			{
				file_edits: [{ path: "/absolute/path.md", edits: [{ old: "a", new: "b" }] }],
				base_version: 1,
			},
		],
	] as const) {
		it(`test_publish_rejects_invalid_file_edit_requests_${label}`, async () => {
			const p = project();
			const name = `invalid-file-edit-${label.replaceAll("_", "-")}`;
			seed(p, { name, body: "# Body\n", files: [{ path: "references/a.md", content: "hello\n" }] });
			expect((await p.call("PATCH", `/v0/skills/${name}`, payload)).status).toBe(400);
		});
	}

	it("test_publish_combines_body_edits_and_file_edits", async () => {
		const p = project();
		seed(p, {
			name: "body-and-file",
			body: "# Title\noriginal\n",
			files: [{ path: "references/a.md", content: "old\n" }],
		});
		const response = await p.call("PATCH", "/v0/skills/body-and-file", {
			edits: [{ old: "original", new: "updated" }],
			file_edits: [{ path: "references/a.md", edits: [{ old: "old", new: "new" }] }],
			base_version: 1,
		});
		expect(response.status).toBe(200);
		const read = p.work.skills.read("body-and-file", 2);
		if (!read || !("skill" in read)) throw new Error("no version 2");
		expect(read.skill.body).toBe("# Title\nupdated\n");
		expect(fileText(p, "body-and-file", "references/a.md", 2)).toBe("new\n");
	});

	// --- Archive ---

	it("test_archive_skill", async () => {
		const p = project();
		seed(p, { name: "to-archive" });
		const response = await p.call("DELETE", "/v0/skills/to-archive");
		expect(response.status).toBe(204);
		expect(p.work.skills.read("to-archive")).toBeNull();
	});

	// --- Duplicate ---

	it("test_duplicate_skill", async () => {
		const p = project();
		seed(p, {
			name: "original",
			description: "Original skill.",
			body: "# Original",
			files: [{ path: "scripts/run.sh", content: "#!/bin/bash" }],
		});
		const response = await p.call("POST", "/v0/skills/original/duplicate", {
			new_name: "the-copy",
		});
		expect(response.status).toBe(201);
		expect(response.body).toMatchObject({
			name: "the-copy",
			description: "Original skill.",
			version: 1,
		});
		expect((response.body.files as Json[]).map((one) => one.path)).toEqual(["scripts/run.sh"]);
	});

	it("test_duplicate_to_existing_name_fails", async () => {
		const p = project();
		seed(p, { name: "source" });
		seed(p, { name: "taken" });
		const response = await p.call("POST", "/v0/skills/source/duplicate", { new_name: "taken" });
		expect(response.status).toBe(400);
		expect(response.body.attr).toBe("new_name");
	});

	// --- Rename ---

	it("test_rename_moves_every_version_with_its_files_and_owners", async () => {
		const p = project();
		seed(p, { name: "typoo" }, []);
		p.work.skills.createFile(
			"typoo",
			{ path: "scripts/run.sh", content: "#!/bin/bash", content_type: "text/plain" },
			{ by: "admin", now: p.now(), store_max_bytes: 1e12 },
		);
		const before = p.work.skills.read("typoo");
		if (!before || !("skill" in before)) throw new Error("no skill");
		p.later();
		const response = await p.call("POST", "/v0/skills/typoo/rename", { new_name: "typo-free" });
		expect(response.status, JSON.stringify(response.body)).toBe(200);
		expect(response.body.name).toBe("typo-free");
		// A rename is not an edit: the version history carries over intact rather than restarting.
		expect(response.body.version).toBe(2);
		expect(response.body.version_count).toBe(2);
		expect(p.work.skills.read("typoo")).toBeNull();
		expect((response.body.files as Json[]).map((one) => one.path)).toEqual(["scripts/run.sh"]);
		for (const version of [1, 2]) {
			const read = p.work.skills.read("typo-free", version);
			if (!read || !("skill" in read)) throw new Error(`no version ${version}`);
			expect(read.skill.updated_at).toBeGreaterThan(before.skill.updated_at);
			// The name is the first frontmatter key of the rendered SKILL.md, so a digest left behind by
			// the rename describes bytes no version serves any more.
			const served = await p.call("GET", `${file("typo-free", "SKILL.md")}?version=${version}`);
			const rendered = served.body.content as string;
			expect(rendered).toContain('name: "typo-free"');
			expect(read.skill.skill_md.sha256).toBe(sha256(rendered));
			expect(read.skill.skill_md.size).toBe(Buffer.byteLength(rendered));
		}
	});

	it("test_rename_to_an_existing_name_is_rejected", async () => {
		const p = project();
		seed(p, { name: "source" });
		seed(p, { name: "taken" });
		const response = await p.call("POST", "/v0/skills/source/rename", { new_name: "taken" });
		expect(response.status).toBe(400);
		expect(p.work.skills.read("source")).not.toBeNull();
	});

	for (const action of ["rename", "duplicate"] as const) {
		it(`test_taking_a_bundled_skill_name_is_rejected_${action}`, async () => {
			const p = project();
			seed(p, { name: "source" });
			const response = await p.call("POST", `/v0/skills/source/${action}`, {
				new_name: shipped(0).name,
			});
			expect(response.status).toBe(400);
			expect(p.work.skills.read(shipped(0).name)).toBeNull();
		});
	}

	it("test_rename_of_a_missing_skill_is_not_found", async () => {
		const p = project();
		const response = await p.call("POST", "/v0/skills/nope/rename", { new_name: "still-nope" });
		expect(response.status).toBe(404);
	});

	// --- Get file ---

	it("test_get_file_by_path", async () => {
		const p = project();
		seed(p, {
			name: "file-skill",
			files: [
				{
					path: "scripts/setup.sh",
					content: "#!/bin/bash\necho hello",
					content_type: "text/x-shellscript",
				},
			],
		});
		const response = await p.call("GET", file("file-skill", "scripts/setup.sh"));
		expect(response.status).toBe(200);
		expect(response.body).toMatchObject({
			path: "scripts/setup.sh",
			content: "#!/bin/bash\necho hello",
			content_type: "text/x-shellscript",
		});
	});

	it("test_get_nonexistent_file_returns_404", async () => {
		const p = project();
		seed(p, { name: "no-files" });
		expect((await p.call("GET", file("no-files", "missing.txt"))).status).toBe(404);
	});

	// --- File CRUD (create / delete / rename) ---

	it("test_create_file_adds_file_and_bumps_version", async () => {
		const p = project();
		seed(p, { name: "crud-create", body: "# V1" });
		const response = await p.call("POST", "/v0/skills/crud-create/files", {
			path: "scripts/setup.sh",
			content: "#!/bin/bash\necho hi",
		});
		expect(response.status).toBe(201);
		expect(response.body.version).toBe(2);
		expect((response.body.files as Json[]).map((one) => [one.path, one.content_type])).toEqual([
			["scripts/setup.sh", "text/plain"],
		]);
		expect(fileText(p, "crud-create", "scripts/setup.sh", 2)).toBe("#!/bin/bash\necho hi");
	});

	it("test_create_file_carries_existing_files_forward", async () => {
		const p = project();
		seed(p, { name: "crud-carry", files: [{ path: "references/a.md", content: "A" }] });
		const response = await p.call("POST", "/v0/skills/crud-carry/files", {
			path: "references/b.md",
			content: "B",
		});
		expect(response.status).toBe(201);
		expect(new Set((response.body.files as Json[]).map((one) => one.path))).toEqual(
			new Set(["references/a.md", "references/b.md"]),
		);
	});

	it("test_create_file_fails_when_path_exists", async () => {
		const p = project();
		seed(p, { name: "crud-dup", files: [{ path: "dup.md", content: "existing" }] });
		const response = await p.call("POST", "/v0/skills/crud-dup/files", {
			path: "dup.md",
			content: "new",
		});
		expect(response.status).toBe(409);
		expect(String(response.body.detail)).toContain("already exists");
	});

	it("test_create_file_rejects_path_traversal", async () => {
		const p = project();
		seed(p, { name: "crud-traversal" });
		const response = await p.call("POST", "/v0/skills/crud-traversal/files", {
			path: "../etc/passwd",
			content: "no",
		});
		expect(response.status).toBe(400);
	});

	it("test_create_file_enforces_max_file_count", async () => {
		const p = project();
		seed(p, {
			name: "crud-max",
			files: Array.from({ length: MAX_SKILL_FILE_COUNT }, (_, i) => ({
				path: `f${i}.md`,
				content: "x",
			})),
		});
		const response = await p.call("POST", "/v0/skills/crud-max/files", {
			path: "overflow.md",
			content: "x",
		});
		expect(response.status).toBe(400);
		expect(String(response.body.detail)).toContain(String(MAX_SKILL_FILE_COUNT));
	});

	it("test_create_file_on_unknown_skill_returns_404", async () => {
		const p = project();
		const response = await p.call("POST", "/v0/skills/missing/files", {
			path: "a.md",
			content: "A",
		});
		expect(response.status).toBe(404);
	});

	it("test_delete_file_removes_file_and_bumps_version", async () => {
		const p = project();
		seed(p, {
			name: "crud-delete",
			files: [
				{ path: "keep.md", content: "K" },
				{ path: "remove.md", content: "R" },
			],
		});
		const response = await p.call("DELETE", file("crud-delete", "remove.md"));
		expect(response.status).toBe(200);
		expect(response.body.version).toBe(2);
		expect((response.body.files as Json[]).map((one) => one.path)).toEqual(["keep.md"]);
	});

	it("test_delete_file_returns_404_when_path_missing", async () => {
		const p = project();
		seed(p, { name: "crud-delete-missing" });
		expect((await p.call("DELETE", file("crud-delete-missing", "nope.md"))).status).toBe(404);
	});

	it("test_delete_file_rejects_path_traversal", async () => {
		const p = project();
		seed(p, { name: "crud-delete-traversal" });
		const response = await p.call(
			"DELETE",
			"/v0/skills/crud-delete-traversal/files/..%2Fetc%2Fpasswd",
		);
		expect([400, 404]).toContain(response.status);
	});

	for (const [label, scopes, status] of [
		["read_scope_denied", ["llm_skill:read"], 403],
		["write_scope_allowed", ["llm_skill:write"], 200],
	] as const) {
		it(`test_delete_file_pak_scope_end_to_end_${label}`, async () => {
			const p = project();
			seed(p, { name: "pak-scope-delete", files: [{ path: "doomed.md", content: "bye" }] });
			// A person's key, as PostHog's PAK is: a limited credential's write waits for one (§5.44).
			const token = await p.issue([...scopes], true);
			const response = await p.call(
				"DELETE",
				file("pak-scope-delete", "doomed.md"),
				undefined,
				token,
			);
			expect(response.status, JSON.stringify(response.body)).toBe(status);
			// If the read-scope request was wrongly allowed through, the file would be gone.
			if (status === 403) expect(fileText(p, "pak-scope-delete", "doomed.md", 1)).toBe("bye");
		});
	}

	it("test_get_file_pak_read_scope_end_to_end_get_with_read_scope", async () => {
		const p = project();
		seed(p, { name: "pak-scope-get", files: [{ path: "readable.md", content: "hello" }] });
		const token = await p.issue(["llm_skill:read"]);
		expect(
			(await p.call("GET", file("pak-scope-get", "readable.md"), undefined, token)).status,
		).toBe(200);
	});

	it("test_rename_file_moves_file_and_bumps_version", async () => {
		const p = project();
		seed(p, {
			name: "crud-rename",
			files: [{ path: "old/name.md", content: "X", content_type: "text/markdown" }],
		});
		const response = await p.call("POST", "/v0/skills/crud-rename/files_rename", {
			old_path: "old/name.md",
			new_path: "new/name.md",
		});
		expect(response.status).toBe(200);
		expect(response.body.version).toBe(2);
		expect((response.body.files as Json[]).map((one) => [one.path, one.content_type])).toEqual([
			["new/name.md", "text/markdown"],
		]);
		expect(fileText(p, "crud-rename", "new/name.md", 2)).toBe("X");
	});

	it("test_rename_file_returns_404_when_old_path_missing", async () => {
		const p = project();
		seed(p, { name: "crud-rename-missing" });
		const response = await p.call("POST", "/v0/skills/crud-rename-missing/files_rename", {
			old_path: "missing.md",
			new_path: "new.md",
		});
		expect(response.status).toBe(404);
	});

	it("test_rename_file_returns_409_when_new_path_exists", async () => {
		const p = project();
		seed(p, {
			name: "crud-rename-conflict",
			files: [
				{ path: "a.md", content: "A" },
				{ path: "b.md", content: "B" },
			],
		});
		const response = await p.call("POST", "/v0/skills/crud-rename-conflict/files_rename", {
			old_path: "a.md",
			new_path: "b.md",
		});
		expect(response.status).toBe(409);
	});

	it("test_rename_file_rejects_same_path", async () => {
		const p = project();
		seed(p, { name: "crud-rename-noop", files: [{ path: "a.md", content: "A" }] });
		const response = await p.call("POST", "/v0/skills/crud-rename-noop/files_rename", {
			old_path: "a.md",
			new_path: "a.md",
		});
		expect(response.status).toBe(400);
	});

	for (const endpoint of ["create", "delete", "rename"] as const) {
		it(`test_file_write_respects_base_version_${endpoint}`, async () => {
			const p = project();
			const name = `crud-${endpoint}-bv`;
			seed(p, { name, body: "# V1", files: [{ path: "target.md", content: "T" }] });
			const response =
				endpoint === "create"
					? await p.call("POST", `/v0/skills/${name}/files`, {
							path: "new.md",
							content: "N",
							base_version: 99,
						})
					: endpoint === "delete"
						? await p.call("DELETE", `${file(name, "target.md")}?base_version=99`)
						: await p.call("POST", `/v0/skills/${name}/files_rename`, {
								old_path: "target.md",
								new_path: "renamed.md",
								base_version: 99,
							});
			expect(response.status).toBe(409);
			expect((response.body.extra as Json).current_version).toBe(1);
			expect(fileText(p, name, "target.md", 1)).toBe("T");
		});
	}

	it("test_file_crud_sequence_is_chainable_with_base_version", async () => {
		const p = project();
		seed(p, { name: "crud-chain", body: "# V1" });
		// v1 -> v2: create a.md with base_version 1
		const r1 = await p.call("POST", "/v0/skills/crud-chain/files", {
			path: "a.md",
			content: "A",
			base_version: 1,
		});
		expect(r1.status).toBe(201);
		expect(r1.body.version).toBe(2);
		// v2 -> v3: rename with base_version 2
		const r2 = await p.call("POST", "/v0/skills/crud-chain/files_rename", {
			old_path: "a.md",
			new_path: "b.md",
			base_version: 2,
		});
		expect(r2.status).toBe(200);
		expect(r2.body.version).toBe(3);
		// v3 -> v4: delete with base_version 3
		const r3 = await p.call("DELETE", `${file("crud-chain", "b.md")}?base_version=3`);
		expect(r3.status).toBe(200);
		expect(r3.body.version).toBe(4);
		expect(r3.body.files).toEqual([]);
	});

	// --- Resolve ---

	it("test_resolve_returns_skill_with_version_history", async () => {
		const p = project();
		seed(p, { name: "versioned", body: "# V1" }, ["# V2"]);
		expect((await p.call("GET", "/v0/skills/versioned")).body.name).toBe("versioned");
		const response = await p.call("GET", "/v0/skills/versioned/versions");
		expect(response.status).toBe(200);
		expect((response.body.versions as Json[]).map((one) => one.version)).toEqual([2, 1]);
	});
});

describe("TestLLMSkillOwners", () => {
	it("test_publish_without_base_version_is_rejected", async () => {
		const p = project();
		seed(p, { name: "anchored", description: "d", body: "# v1" });
		const response = await p.call("PATCH", "/v0/skills/anchored", { body: "# v2" });
		expect(response.status).toBe(400);
		expect(JSON.stringify(response.body)).toContain("base_version");
	});
});

describe("TestSkillContentDigests", () => {
	it("test_create_and_publish_stamp_digests_on_the_skill_and_its_files", async () => {
		const p = project();
		const created = await p.call("POST", "/v0/skills", {
			name: "digested",
			description: "A skill",
			body: "# Guía ✅",
			// Written in neither alphabetical order nor any other: the digest must not depend on it.
			metadata: { seeded_by: "review_hog", source: "products/skills", a: "2" },
			files: [{ path: "references/guide.md", content: "# Guía ✅" }],
		});
		expect(created.status).toBe(201);
		const rendered = (await p.call("GET", file("digested", "SKILL.md"))).body.content as string;
		expect(created.body.skill_md).toEqual({
			size: Buffer.byteLength(rendered),
			sha256: sha256(rendered),
		});
		const guide = (created.body.files as Json[])[0] as Json;
		expect(guide).toMatchObject({ sha256: sha256("# Guía ✅"), size: 11 });
		const published = await p.call("PATCH", "/v0/skills/digested", {
			body: "# Changed ✅",
			base_version: 1,
		});
		const renderedAgain = (await p.call("GET", file("digested", "SKILL.md"))).body
			.content as string;
		expect(published.body.skill_md).toEqual({
			size: Buffer.byteLength(renderedAgain),
			sha256: sha256(renderedAgain),
		});
		expect((published.body.skill_md as Json).sha256).not.toBe(
			(created.body.skill_md as Json).sha256,
		);
		expect((published.body.files as Json[])[0]).toMatchObject({
			sha256: sha256("# Guía ✅"),
			size: 11,
		});
	});
});

describe("TestImportAndCreateValidation (test_marketplace_endpoints.py)", () => {
	it("test_create_rejects_whitespace_allowed_tool", async () => {
		const p = project();
		// A tool name with a space would fracture the spec's space-delimited allowed-tools string.
		const response = await p.call("POST", "/v0/skills", {
			name: "ws-tool-skill",
			description: "d",
			body: "b",
			allowed_tools: ["Bash Write"],
		});
		expect(response.status).toBe(400);
		expect(response.body.attr).toBe("allowed_tools[0]");
	});
});
