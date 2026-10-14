/**
 * Skills (API.md §5.44): what plovent does that PostHog's tests do not ask.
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
	if (!skill) throw new Error("plovent ships no skill");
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

describe("plovent's own skills", () => {
	it("are the six it ships, each an Agent Skills directory", () => {
		expect(SHIPPED_SKILLS.map((skill) => skill.name)).toEqual([
			"installing-plovent",
			"modeling-plovent-views",
			"publishing-plovent-endpoints",
			"querying-plovent-data",
			"running-measured-changes",
			"writing-plovent-sql",
		]);
		for (const skill of SHIPPED_SKILLS) {
			expect(skill.frontmatter.name).toBe(skill.name);
			expect(skill.frontmatter.license).toBe("Apache-2.0");
			expect(skill.frontmatter.metadata?.["adapted-from"], skill.name).toMatch(/PostHog.*\(MIT\)/);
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

	it("are never written: a write to a name plovent ships is 409, saying to duplicate it", async () => {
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
				detail: `plovent ships '${name}': duplicate it (\`POST /v0/skills/${name}/duplicate\`) to change it`,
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
		expect((copied.body.files as Json[]).map((file) => [file.path, file.sha256])).toEqual(
			skill.files.map((file) => [file.path, file.sha256]),
		);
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
		const writer = await p.issue(["llm_skill:write"]);
		const ok = await p.call(
			"POST",
			"/v0/skills",
			{ name: "my-skill", description: "d", body: "b" },
			writer,
		);
		expect(ok.status).toBe(201);
	});

	it("share one name space with plovent's: the project's first, `?source=` for either", async () => {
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
				skill.files.map((file) => `skill://plovent/${skill.name}/${file.path}`),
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

	it("are searched with plovent's own, in a name or a description", async () => {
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
	it("answers plovent's own skills, and nothing of the project's", async () => {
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
