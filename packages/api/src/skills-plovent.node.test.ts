/**
 * Skills (API.md §5.44): what Plovent does that PostHog's tests do not ask.
 * Its own skills, compiled in, which any token reads and none writes; the
 * project's, which need `llm_skill:read` and `llm_skill:write`; one name
 * space over the two; the deployment without its library object; the
 * frontmatter's `metadata` as the Agent Skills spec has it; the caps a
 * version and a project are held to; and the manifests and URIs MCP's Skills
 * extension serves. Over a project's real `LibraryDO` on `node:sqlite`.
 */

import { createHash } from "node:crypto";
import {
	MAX_SKILL_BYTES,
	SHIPPED_SKILLS,
	type ShippedSkill,
	shippedSkillMd,
	SKILL_MD,
} from "@plovent/skills";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { nodeSql } from "../../destinations/src/sql.fixture.ts";
import { type Json, libraryProject, type Project, type ProjectOptions } from "./library.fixture.ts";

const project = (options: ProjectOptions = {}) =>
	libraryProject(nodeSql(), { at: "2026-10-04T12:00:00Z", ...options });

const sha256 = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
const bytes = (text: string) => new TextEncoder().encode(text).byteLength;

const first = (): ShippedSkill => {
	const skill = SHIPPED_SKILLS[0];
	if (!skill) throw new Error("Plovent ships no skill");
	return skill;
};

/** A project skill, made through the API as the admin. */
async function made(p: Project, body: Json = {}) {
	const answered = await p.call("POST", "/v0/skills", {
		name: "my-skill",
		description: "A test skill",
		body: "# Test\nDo the thing.",
		...body,
	});
	expect(answered.status, JSON.stringify(answered.body)).toBe(201);
	return answered.body;
}

const names = (body: Json) =>
	(body.skills as Json[]).map((skill) => `${skill.source}:${skill.name}`);

describe("Plovent's own skills", () => {
	it("are the ten it ships, each an Agent Skills directory", () => {
		expect(SHIPPED_SKILLS.map((skill) => skill.name)).toEqual([
			"building-landing-pages",
			"capturing-brand",
			"installing-plovent",
			"modeling-plovent-views",
			"publishing-plovent-endpoints",
			"querying-plovent-data",
			"reading-ad-accounts",
			"routing-ad-traffic",
			"running-measured-changes",
			"writing-plovent-sql",
		]);
		for (const skill of SHIPPED_SKILLS) {
			expect(skill.frontmatter.name).toBe(skill.name);
			expect(skill.frontmatter.license).toBe("Apache-2.0");
			// Each adapted from PostHog's says so; the landing pages' (§5.68), the brand pack's (§5.53)
			// and the ads' (§5.64, §5.66) have no PostHog original.
			if (
				[
					"building-landing-pages",
					"capturing-brand",
					"reading-ad-accounts",
					"routing-ad-traffic",
				].includes(skill.name)
			) {
				expect(skill.frontmatter.metadata?.["adapted-from"]).toBeUndefined();
			} else {
				expect(skill.frontmatter.metadata?.["adapted-from"], skill.name).toMatch(
					/PostHog.*\(MIT\)/,
				);
			}
		}
	});

	it("are read by any token, and listed first", async () => {
		const p = project();
		await made(p);
		const token = await p.issue(["query:read"]);
		const listed = await p.call("GET", "/v0/skills", undefined, token);
		expect(listed.status).toBe(200);
		expect(names(listed.body)).toEqual(SHIPPED_SKILLS.map((skill) => `plovent:${skill.name}`));
		const skill = first();
		const read = await p.call("GET", `/v0/skills/${skill.name}`, undefined, token);
		expect(read.status, JSON.stringify(read.body)).toBe(200);
		expect(read.body).toMatchObject({
			source: "plovent",
			uri: `skill://plovent/${skill.name}/SKILL.md`,
			id: null,
			name: skill.name,
			description: skill.frontmatter.description,
			version: null,
			frontmatter: skill.frontmatter,
		});
		// Paged as PostHog pages a body: the first 8,000 characters.
		expect(read.body.body).toBe(skill.body.slice(0, 8000));
		expect(read.body.body_total_length).toBe([...skill.body].length);
		const whole = await p.call("GET", `/v0/skills/${skill.name}/files/SKILL.md`, undefined, token);
		expect(whole.status).toBe(200);
		expect(whole.body.content).toBe(shippedSkillMd(skill));
		expect(whole.body.sha256).toBe(sha256(shippedSkillMd(skill)));
		expect(whole.body.size).toBe(bytes(shippedSkillMd(skill)));
		expect(whole.body.content_type).toBe("text/markdown");
		for (const file of skill.files) {
			const one = await p.call(
				"GET",
				`/v0/skills/${skill.name}/files/${encodeURIComponent(file.path)}`,
				undefined,
				token,
			);
			expect(one.status, file.path).toBe(200);
			expect(one.body).toMatchObject({
				source: "plovent",
				path: file.path,
				uri: `skill://plovent/${skill.name}/${file.path}`,
				content: file.content,
				sha256: sha256(file.content),
			});
		}
	});

	it("say what their frontmatter is, exactly as their SKILL.md's block reads", () => {
		for (const skill of SHIPPED_SKILLS) {
			const text = shippedSkillMd(skill);
			const block = /^---\n([\s\S]*?)\n---\n\n/.exec(text);
			expect(block, skill.name).not.toBeNull();
			expect(parseYaml(block?.[1] as string), skill.name).toEqual(skill.frontmatter);
		}
	});

	it("refuse `version`: they have none", async () => {
		const p = project();
		const read = await p.call("GET", `/v0/skills/${first().name}?version=1`);
		expect(read.status).toBe(400);
		expect(read.body).toMatchObject({ attr: "version" });
	});

	it("are never written: a write to a name Plovent ships is 409, saying to duplicate it", async () => {
		const p = project();
		const name = first().name;
		const writes: Array<[string, string, Json | undefined]> = [
			["PATCH", `/v0/skills/${name}`, { base_version: 1, body: "x" }],
			["DELETE", `/v0/skills/${name}`, undefined],
			["POST", `/v0/skills/${name}/files`, { path: "references/x.md", content: "x" }],
			["DELETE", `/v0/skills/${name}/files/${encodeURIComponent("references/x.md")}`, undefined],
			["POST", `/v0/skills/${name}/files_rename`, { old_path: "a.md", new_path: "b.md" }],
			["POST", `/v0/skills/${name}/rename`, { new_name: "mine-now" }],
		];
		for (const [method, path, body] of writes) {
			const answered = await p.call(method, path, body);
			expect(answered.status, `${method} ${path}: ${JSON.stringify(answered.body)}`).toBe(409);
			expect(answered.body).toMatchObject({
				code: "conflict",
				detail: `Plovent ships '${name}': duplicate it (\`POST /v0/skills/${name}/duplicate\`) to change it`,
			});
		}
	});

	it("are duplicated into the project, files and all, at version 1", async () => {
		const p = project();
		const skill = first();
		const copied = await p.call("POST", `/v0/skills/${skill.name}/duplicate`, {
			new_name: "our-views",
		});
		expect(copied.status, JSON.stringify(copied.body)).toBe(201);
		expect(copied.body).toMatchObject({
			source: "project",
			name: "our-views",
			version: 1,
			body: skill.body,
			description: skill.frontmatter.description,
			license: "Apache-2.0",
		});
		// A project's files are listed by path; a shipped skill's, each level's files before its folders.
		const byPath = (files: readonly Json[]) =>
			files
				.map((file) => [file.path, file.sha256])
				.sort(([a], [b]) => String(a).localeCompare(String(b)));
		expect(byPath(copied.body.files as Json[])).toEqual(byPath(skill.files as unknown as Json[]));
		// Its frontmatter is the project's: its version written in.
		expect((copied.body.frontmatter as Json).metadata).toMatchObject({ version: "1" });
	});
});

describe("the project's skills", () => {
	it("need `llm_skill:read`: listed only with it, and a read without it is 403", async () => {
		const p = project();
		await made(p);
		const plain = await p.issue(["query:read"]);
		expect(names((await p.call("GET", "/v0/skills", undefined, plain)).body)).not.toContain(
			"project:my-skill",
		);
		for (const path of [
			"/v0/skills/my-skill",
			"/v0/skills?source=project",
			"/v0/skills/my-skill/files/SKILL.md",
			"/v0/skills/my-skill/versions",
		]) {
			const refused = await p.call("GET", path, undefined, plain);
			expect(refused.status, path).toBe(403);
			expect(refused.body).toMatchObject({
				code: "missing_scope",
				extra: { scope: "llm_skill:read" },
			});
		}
		const reader = await p.issue(["llm_skill:read"]);
		const listed = await p.call("GET", "/v0/skills", undefined, reader);
		expect(names(listed.body)).toEqual([
			...SHIPPED_SKILLS.map((skill) => `plovent:${skill.name}`),
			"project:my-skill",
		]);
		expect((await p.call("GET", "/v0/skills/my-skill", undefined, reader)).status).toBe(200);
	});

	it("need `llm_skill:write` to write", async () => {
		const p = project();
		const reader = await p.issue(["llm_skill:read"]);
		const refused = await p.call(
			"POST",
			"/v0/skills",
			{ name: "my-skill", description: "d", body: "b" },
			reader,
		);
		expect(refused.status).toBe(403);
		expect(refused.body).toMatchObject({ extra: { scope: "llm_skill:write" } });
		const writer = await p.issue(["llm_skill:write"], true);
		const ok = await p.call(
			"POST",
			"/v0/skills",
			{ name: "my-skill", description: "d", body: "b" },
			writer,
		);
		expect(ok.status).toBe(201);
	});

	it("share one name space with Plovent's: the project's first, `?source=` for either", async () => {
		const p = project();
		const name = first().name;
		// A skill of a name a later release starts shipping, as the project made it before.
		const kept = p.work.skills.create({
			name,
			description: "Ours",
			body: "Our own.",
			license: "",
			compatibility: "",
			allowed_tools: [],
			metadata: {},
			files: [],
			by: "admin",
			now: p.now(),
			store_max_bytes: 1e12,
		});
		expect("refused" in kept).toBe(false);
		const ours = await p.call("GET", `/v0/skills/${name}`);
		expect(ours.body).toMatchObject({ source: "project", body: "Our own." });
		const theirs = await p.call("GET", `/v0/skills/${name}?source=plovent`);
		expect(theirs.body).toMatchObject({ source: "plovent", body: first().body.slice(0, 8000) });
		// The project's is the one the name means, so a token without the scope is refused it.
		const plain = await p.issue(["query:read"]);
		expect((await p.call("GET", `/v0/skills/${name}`, undefined, plain)).status).toBe(403);
		expect(
			(await p.call("GET", `/v0/skills/${name}?source=plovent`, undefined, plain)).status,
		).toBe(200);
		// And it keeps working: a publish of it is the project's.
		const published = await p.call("PATCH", `/v0/skills/${name}`, {
			base_version: 1,
			body: "Ours, again.",
		});
		expect(published.status, JSON.stringify(published.body)).toBe(200);
	});

	it("hold `metadata` as the Agent Skills spec does: strings, without `version` or MCP's prefix", async () => {
		const p = project();
		for (const metadata of [
			{ version: "2" },
			{ "io.modelcontextprotocol/skills": "x" },
			{ a: 1 },
			{ a: { b: "c" } },
		]) {
			const refused = await p.call("POST", "/v0/skills", {
				name: "my-skill",
				description: "d",
				body: "b",
				metadata,
			});
			expect(refused.status, JSON.stringify(metadata)).toBe(400);
		}
		const kept = await made(p, { metadata: { author: "us", "adapted-from": "elsewhere" } });
		expect((kept.frontmatter as Json).metadata).toEqual({
			"adapted-from": "elsewhere",
			author: "us",
			version: "1",
		});
	});

	it("hold a version's SKILL.md and files to 16 MiB together, the floor every host loads", async () => {
		const p = project();
		await made(p, { body: "b" });
		const size = 1_000_000;
		let version = 1;
		let refused: Json | null = null;
		for (let i = 0; i < 20 && refused === null; i++) {
			const answered = await p.call("POST", "/v0/skills/my-skill/files", {
				path: `references/part-${i}.md`,
				content: String(i % 10).repeat(size),
			});
			if (answered.status === 201) version++;
			else refused = { status: answered.status, ...answered.body };
		}
		expect(refused).toMatchObject({ status: 400 });
		expect(String(refused?.detail)).toContain(`hold at most ${MAX_SKILL_BYTES} bytes together`);
		// Sixteen files of a million bytes fit; the seventeenth does not.
		expect(version).toBe(17);
	});

	it("hold the project's distinct bytes to `SKILLS_MAX_BYTES`", async () => {
		const p = project({ env: { SKILLS_MAX_BYTES: "2000" } });
		await made(p, { body: "x".repeat(1500) });
		const refused = await p.call("POST", "/v0/skills", {
			name: "another",
			description: "d",
			body: "y".repeat(1500),
		});
		expect(refused.status).toBe(400);
		expect(String(refused.body.detail)).toContain("(`SKILLS_MAX_BYTES`)");
		// The same text again is kept once, and costs nothing more.
		const same = await p.call("POST", "/v0/skills", {
			name: "again",
			description: "d",
			body: "x".repeat(1500),
		});
		expect(same.status, JSON.stringify(same.body)).toBe(201);
	});

	it("are listed with their manifests: frontmatter, digests and URIs, each segment encoded", async () => {
		const p = project();
		await made(p, {
			files: [
				{ path: "references/my notes.md", content: "# Notes\n" },
				{ path: "references/café.md", content: "Ça va.\n" },
			],
		});
		const listed = await p.call("GET", "/v0/skills?manifests=true");
		expect(listed.status).toBe(200);
		const skills = listed.body.skills as Json[];
		for (const skill of SHIPPED_SKILLS) {
			const entry = skills.find((one) => one.name === skill.name && one.source === "plovent") ?? {};
			expect(entry).toMatchObject({
				frontmatter: skill.frontmatter,
				skill_md: { size: bytes(shippedSkillMd(skill)), sha256: sha256(shippedSkillMd(skill)) },
			});
			expect((entry.files as Json[]).map((file) => file.uri)).toEqual(
				// Each segment encoded as a project's are: a TanStack route file's `$` as `%24`.
				skill.files.map(
					(file) =>
						`skill://plovent/${skill.name}/${file.path.split("/").map(encodeURIComponent).join("/")}`,
				),
			);
		}
		const ours = skills.find((one) => one.source === "project") as Json;
		expect(ours.uri).toBe("skill://project/my-skill/SKILL.md");
		expect((ours.files as Json[]).map((file) => file.uri)).toEqual([
			"skill://project/my-skill/references/caf%C3%A9.md",
			"skill://project/my-skill/references/my%20notes.md",
		]);
		const notes = await p.call(
			"GET",
			`/v0/skills/my-skill/files/${encodeURIComponent("references/my notes.md")}`,
		);
		// Trimmed as it was kept, as DRF trims PostHog's.
		expect(notes.body).toMatchObject({ content: "# Notes", sha256: sha256("# Notes") });
		const md = await p.call("GET", `/v0/skills/my-skill/files/${SKILL_MD}`);
		expect(md.body.sha256).toBe(ours.skill_md && (ours.skill_md as Json).sha256);
		expect(md.body.sha256).toBe(sha256(String(md.body.content)));
		// Without `manifests`, a list is PostHog's: no frontmatter, no files.
		const plain = (await p.call("GET", "/v0/skills")).body.skills as Json[];
		expect(
			plain.every((skill) => skill.files === undefined && skill.frontmatter === undefined),
		).toBe(true);
	});

	it("are searched with Plovent's own, in a name or a description", async () => {
		const p = project();
		await made(p, { name: "publish-notes", description: "How our team ships releases" });
		const found = await p.call("GET", "/v0/skills?search=PUBLISH");
		expect(names(found.body)).toEqual([
			"plovent:publishing-plovent-endpoints",
			"project:publish-notes",
		]);
		const ours = await p.call("GET", "/v0/skills?source=project&search=releases");
		expect(names(ours.body)).toEqual(["project:publish-notes"]);
	});
});

describe("without the library object", () => {
	it("answers Plovent's own skills, and nothing of the project's", async () => {
		const p = project({ noLibrary: true });
		const listed = await p.call("GET", "/v0/skills");
		expect(listed.status).toBe(200);
		expect(names(listed.body)).toEqual(SHIPPED_SKILLS.map((skill) => `plovent:${skill.name}`));
		expect((await p.call("GET", `/v0/skills/${first().name}`)).status).toBe(200);
		for (const [method, path, body] of [
			["POST", "/v0/skills", { name: "my-skill", description: "d", body: "b" }],
			["GET", "/v0/skills?source=project", undefined],
			["GET", "/v0/skills/my-skill/versions", undefined],
		] as Array<[string, string, Json | undefined]>) {
			const answered = await p.call(method, path, body);
			expect(answered.status, path).toBe(404);
			expect(answered.body).toMatchObject({ code: "not_configured" });
		}
		expect(((await p.call("GET", "/v0")).body.features as Json).skills).toBe(false);
		expect(((await project().call("GET", "/v0")).body.features as Json).skills).toBe(true);
	});
});

describe("a skill a limited credential writes (§5.44, §5.45)", () => {
	const skill = { name: "our-events", description: "What our events mean", body: "# Events\n" };

	it("waits for a person: a change request, nothing made until one approves it", async () => {
		const p = project();
		const agent = await p.issue(["agent"]);
		const asked = await p.call("POST", "/v0/skills", skill, agent);
		expect(asked.status, JSON.stringify(asked.body)).toBe(202);
		expect(asked.body).toMatchObject({
			approval_required: true,
			request: {
				scope: "Skill",
				item_id: null,
				item_key: "our-events",
				operation: "createSkill",
				method: "POST",
				path: "/v0/skills",
				status: "pending",
			},
			refused: { code: "agent_skill_review" },
		});
		expect((await p.call("GET", "/v0/skills/our-events?source=project")).status).toBe(404);
		// An agent never approves, its own or another's.
		expect((await p.call("POST", "/v0/approvals/1/approve", {}, agent)).status).toBe(403);
		const person = await p.issue(["llm_skill:write"], true);
		const approved = await p.call("POST", "/v0/approvals/1/approve", { note: "ok" }, person);
		expect(approved.status, JSON.stringify(approved.body)).toBe(200);
		expect(approved.body).toMatchObject({ applied: true, request: { status: "applied" } });
		const read = await p.call("GET", "/v0/skills/our-events?source=project");
		expect(read.status).toBe(200);
		expect(read.body).toMatchObject({ version: 1, body: "# Events" });
		// Made as the person approving it, and the request kept in the record.
		const principal = ((asked.body.request as Json).principal as Json).id;
		expect(read.body.created_by).toMatch(/^tok_/);
		expect(read.body.created_by).not.toBe(principal);
		const record = await p.call("GET", "/v0/activity?scope=Skill");
		expect((record.body.entries as Json[]).map((entry) => entry.activity)).toEqual(["requested"]);
	});

	it("asks the same of each write: a new version, a file, an archive", async () => {
		const p = project();
		await made(p, { name: "our-events" });
		const agent = await p.issue(["llm_skill:write"]);
		const writes: Array<[string, string, unknown, string]> = [
			["PATCH", "/v0/skills/our-events", { base_version: 1, body: "# New\n" }, "publishSkill"],
			[
				"POST",
				"/v0/skills/our-events/files",
				{ path: "guide.md", content: "hi" },
				"createSkillFile",
			],
			["DELETE", "/v0/skills/our-events", undefined, "archiveSkill"],
		];
		for (const [method, path, body, operation] of writes) {
			const asked = await p.call(method, path, body, agent);
			expect(asked.status, path).toBe(202);
			expect(asked.body.request).toMatchObject({
				scope: "Skill",
				item_key: "our-events",
				operation,
			});
		}
		expect((await p.call("GET", "/v0/skills/our-events?source=project")).body.version).toBe(1);
		// A new version, approved, is published as the person; the base version still guards it.
		const person = await p.issue(["llm_skill:write"], true);
		expect((await p.call("POST", "/v0/approvals/1/approve", {}, person)).status).toBe(200);
		expect((await p.call("GET", "/v0/skills/our-events?source=project")).body.version).toBe(2);
	});

	it("is refused where the project asks no person, and made directly with full access", async () => {
		const p = project();
		await p.call("PATCH", "/v0/project/settings", { agent_writes: { approvals: false } });
		const agent = await p.issue(["agent"]);
		const refused = await p.call("POST", "/v0/skills", skill, agent);
		expect(refused.status).toBe(403);
		expect(refused.body).toMatchObject({ code: "agent_skill_review", asks_person: false });
		const person = await p.issue(["llm_skill:write"], true);
		expect((await p.call("POST", "/v0/skills", skill, person)).status).toBe(201);
	});
});

describe("hidden characters in a skill (§5.44)", () => {
	it("refuses them in any text a write sends, whoever writes, naming the character and where", async () => {
		const p = project();
		const hidden = [
			["body", { body: "Read the docs.\u{E0049}\u{E0067}\u{E006E}" }, "U+E0049"],
			["description", { description: "Events​ here" }, "U+200B"],
			["body", { body: "left ‮right" }, "U+202E"],
			["files[0].content", { files: [{ path: "a.md", content: "a\u0007" }] }, "U+0007"],
		] as const;
		for (const [attr, change, code] of hidden) {
			const refused = await p.call("POST", "/v0/skills", {
				name: "hiding",
				description: "d",
				body: "b",
				...change,
			});
			expect(refused.status, attr).toBe(400);
			expect(refused.body, attr).toMatchObject({ code: "hidden_characters", attr });
			expect(String(refused.body.detail), attr).toContain(code);
		}
		// An agent's is refused before it is asked of anyone.
		const agent = await p.issue(["agent"]);
		const asked = await p.call(
			"POST",
			"/v0/skills",
			{ name: "hiding", description: "d", body: "x⁦y" },
			agent,
		);
		expect(asked.status).toBe(400);
		// What is text stays: an emoji's joiner, a joiner between letters, tabs and line breaks.
		await made(p, { name: "visible", body: "👩‍💻 می‌خواهم\n\tdone\r\n" });
		const published = await p.call("PATCH", "/v0/skills/visible", {
			base_version: 1,
			edits: [{ old: "done", new: "do​ne" }],
		});
		expect(published.status).toBe(400);
		expect(published.body).toMatchObject({ code: "hidden_characters", attr: "edits[0].new" });
	});
});
