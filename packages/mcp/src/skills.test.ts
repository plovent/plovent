/**
 * Skills over MCP (API.md §9, §5.44): the Skills extension
 * (`io.modelcontextprotocol/skills`, SEP-2640) and the resources it rides
 * on, in both of the protocol's eras, over a project's real library object
 * with Plovent's own skills and one of the project's.
 *
 * First the conformance suite's SEP-2640 server checks
 * (`@modelcontextprotocol/conformance` 0.2.0-alpha.12, MIT, its scenarios
 * `sep-2640-skills-enumeration` and `sep-2640-skills-manifest`), ported: each
 * named by its check's id and asserting what the check asserts, run in each
 * era, the cache attributes' checks only from 2026-07-28, as the suite skips
 * them before. Its `sep-2640-skills-directory` checks SKIP while
 * `directoryRead` is undeclared, as it is here.
 *
 * Then Plovent's own: every digest the bytes `resources/read` serves, every
 * frontmatter the file's; pages and cursors; scopes; errors in each era's
 * code; `Mcp-Name`; the rate limit; the official client's resources; the
 * three tools; and every tool a shipped skill names, one the server has.
 */

import { createHash } from "node:crypto";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { type ApiEnv, type ApiOptions, handleApi, MemoryTokenStore } from "@plovent/api";
import { SHIPPED_SKILLS, shippedSkillMd, toolProblems } from "@plovent/skills";
import { beforeAll, describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { nodeSql } from "../../destinations/src/sql.fixture.ts";
import { LibraryDO, objectLibrary, savepoints } from "../../library/src/index.ts";
import { handleMcp, LEGACY, type McpOptions, MODERN, tools } from "./index.ts";
import { PAGE, SKILLS_EXTENSION } from "./skills.ts";

const ADMIN = "admin-secret-for-tests";
const NOW = Date.parse("2026-10-04T12:00:00Z");
const ENV: ApiEnv = { ADMIN_TOKEN: ADMIN, PROJECT_ID: "test" };
const URL_ = "https://example.com/v0/mcp";

type Json = Record<string, unknown>;
type Era = "2026-07-28" | "2025";

const META = {
	"io.modelcontextprotocol/protocolVersion": MODERN,
	"io.modelcontextprotocol/clientCapabilities": {},
	"io.modelcontextprotocol/clientInfo": { name: "skills", version: "1" },
};

/** A deployment: the API over a real library object, and the MCP server over the API. */
function setup(extra: Partial<McpOptions> = {}) {
	const sql = nodeSql();
	const object = new LibraryDO(
		{ storage: { sql, transactionSync: savepoints(sql) } } as never,
		{} as never,
	);
	const options: ApiOptions = {
		tokens: new MemoryTokenStore(),
		now: () => NOW,
		library: objectLibrary({ getByName: () => object } as never, "test"),
	};
	const api = async (request: Request) =>
		(await handleApi(request, ENV, options)) ?? new Response(null, { status: 404 });
	const mcp = (request: Request) => handleMcp(request, { api, ...extra });
	const rest = async (method: string, path: string, body?: unknown) => {
		const response = await api(
			new Request(`https://example.com${path}`, {
				method,
				headers: { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" },
				...(body === undefined ? {} : { body: JSON.stringify(body) }),
			}),
		);
		return { status: response.status, body: (await response.json()) as Json };
	};
	const issue = async (scopes: string[]) =>
		(await rest("POST", "/v0/tokens", { label: "mcp", scopes })).body.token as string;
	return { mcp, rest, issue };
}

/** A request in an era: 2026-07-28's headers and `_meta`, or the 2025 era's version header alone. */
function rpc(
	era: Era,
	method: string,
	params: Json = {},
	token = ADMIN,
	headers: Record<string, string> = {},
) {
	const modern = era === "2026-07-28";
	const name = method === "resources/read" ? params.uri : params.name;
	return new Request(URL_, {
		method: "POST",
		headers: {
			authorization: `Bearer ${token}`,
			"content-type": "application/json",
			accept: "application/json, text/event-stream",
			"mcp-protocol-version": modern ? MODERN : (LEGACY[0] as string),
			...(modern ? { "mcp-method": method } : {}),
			...(modern && typeof name === "string" ? { "mcp-name": name } : {}),
			...headers,
		},
		body: JSON.stringify({
			jsonrpc: "2.0",
			id: 1,
			method,
			params: modern ? { _meta: META, ...params } : params,
		}),
	});
}

interface Answer {
	status: number;
	result?: Json;
	error?: { code: number; message: string; data?: Json };
}

async function call(
	mcp: (request: Request) => Promise<Response>,
	era: Era,
	method: string,
	params: Json = {},
	token = ADMIN,
	headers: Record<string, string> = {},
): Promise<Answer> {
	const response = await mcp(rpc(era, method, params, token, headers));
	const body = (await response.json()) as Json;
	return {
		status: response.status,
		...(body.result ? { result: body.result as Json } : {}),
		...(body.error ? { error: body.error as Answer["error"] } : {}),
	} as Answer;
}

const sha256 = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

/** What an answer's result holds under a key; a failure, saying what came, where it holds none. */
function part<T>(answer: Answer, key: string): T {
	const value = answer.result?.[key];
	if (value === undefined) throw new Error(`no \`${key}\` in ${JSON.stringify(answer)}`);
	return value as T;
}

/** The text a `resources/read` answered. */
const textOf = (answer: Answer): string => String(part<Json[]>(answer, "contents")[0]?.text);

/** The conformance suite's `Ur`: a SKILL.md's frontmatter, its BOM dropped, as YAML reads it. */
function frontmatterOf(text: string): Json | undefined {
	const match = (text.charCodeAt(0) === 0xfeff ? text.slice(1) : text).match(
		/^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/,
	);
	if (!match) return undefined;
	const parsed = parseYaml(match[1] as string) as unknown;
	return parsed && typeof parsed === "object" ? (parsed as Json) : undefined;
}

/** The conformance suite's `Vr`: a URI's skill name, the segment before its final `SKILL.md`. */
function nameOf(uri: string): string | undefined {
	const at = uri.indexOf("://");
	if (at < 0) return undefined;
	const parts = uri
		.slice(at + 3)
		.split("/")
		.filter((part) => part.length > 0);
	return parts.length >= 2 && parts[parts.length - 1] === "SKILL.md"
		? parts[parts.length - 2]
		: undefined;
}

/** The suite's naming rule, its `ui`, and its reg-name, `di`. */
const NAMING = /^(?!.*--)[a-z0-9]([a-z0-9-]{0,62}[a-z0-9])?$/;
const REG_NAME = /^(?:[A-Za-z0-9\-._~!$&'()*+,;=]|%[0-9A-Fa-f]{2})*$/;
const DIGEST = /^sha256:[0-9a-f]{64}$/;
const UNSERVED = "skill://mcp-conformance-nonexistent-skill-9f3a2b/SKILL.md";

interface Entry {
	uri: string;
	frontmatter: Json;
	resources: Array<{ uri: string; digest: string; size: number }>;
}

/** A project skill of the API's, with a file whose path needs encoding. */
async function ourSkill(rest: ReturnType<typeof setup>["rest"]) {
	const made = await rest("POST", "/v0/skills", {
		name: "our-habits",
		description: "How this team writes queries and names events",
		body: "# Our habits\n\nName events in snake case.",
		license: "Apache-2.0",
		allowed_tools: ["sql"],
		metadata: { team: "growth" },
		files: [
			{
				path: "references/naming guide.md",
				content: "# Naming\n\nsnake_case.",
				content_type: "text/markdown",
			},
		],
	});
	expect(made.status, JSON.stringify(made.body)).toBe(201);
}

for (const era of ["2026-07-28", "2025"] as const) {
	const modern = era === "2026-07-28";

	describe(`SEP-2640, ${era}: the conformance suite's server checks`, () => {
		let deployment: ReturnType<typeof setup>;
		let capabilities: Json;
		let pages: Json[];
		let entries: Entry[];
		beforeAll(async () => {
			deployment = setup();
			await ourSkill(deployment.rest);
			const { mcp } = deployment;
			if (modern) {
				capabilities = (await call(mcp, era, "server/discover")).result?.capabilities as Json;
			} else {
				const initialized = await call(mcp, era, "initialize", {
					protocolVersion: LEGACY[0],
					capabilities: {},
					clientInfo: { name: "c", version: "1" },
				});
				capabilities = initialized.result?.capabilities as Json;
			}
			pages = [];
			let cursor: string | undefined;
			do {
				const page = await call(mcp, era, "skills/list", cursor ? { cursor } : {});
				if (page.error) throw new Error(JSON.stringify(page.error));
				pages.push(page.result as Json);
				cursor = page.result?.nextCursor as string | undefined;
			} while (cursor && pages.length < 50);
			entries = pages.flatMap((page) => page.skills as Entry[]);
		});

		const declared = () =>
			(capabilities.extensions as Json | undefined)?.[SKILLS_EXTENSION] as Json | undefined;

		// --- The capability.

		it("sep-2640-capability-empty-object", () => {
			expect(declared()).toEqual({});
		});

		it("sep-2640-capability-declaration-inline", () => {
			const settings = declared() as Json;
			expect(["config", "specVersion", "stability", "id"].filter((key) => key in settings)).toEqual(
				[],
			);
		});

		it("sep-2640-capability-requires-resources", () => {
			expect(typeof capabilities.resources).toBe("object");
			expect(capabilities.resources).not.toBeNull();
		});

		it("sep-2640-capability-commits-to-methods", async () => {
			expect(entries.length).toBeGreaterThan(0);
			const got = await call(deployment.mcp, era, "skills/get", { uri: entries[0]?.uri });
			expect(got.error).toBeUndefined();
		});

		// --- skills/list.

		it("sep-2640-skills-list-implemented", () => {
			for (const page of pages) expect(Array.isArray(page.skills)).toBe(true);
		});

		it("sep-2640-skills-list-pagination", () => {
			expect(pages.length).toBeLessThan(50);
			const cursors = pages.map((page) => page.nextCursor).filter((cursor) => cursor !== undefined);
			expect(new Set(cursors).size).toBe(cursors.length);
		});

		it("sep-2640-skills-list-entry-atomic", () => {
			const seen = entries.map((entry) => entry.uri);
			expect(new Set(seen).size).toBe(seen.length);
		});

		it.skipIf(!modern)("sep-2640-skills-list-cache-attributes", () => {
			for (const page of pages) {
				expect(page.ttlMs).toBe(60_000);
				expect(page.cacheScope).toBe("private");
			}
		});

		// --- Each entry.

		it("sep-2640-entry-uri-required", () => {
			for (const entry of entries)
				expect(typeof entry.uri === "string" && entry.uri.length > 0).toBe(true);
		});

		it("sep-2640-entry-frontmatter-required", () => {
			for (const entry of entries) {
				expect(entry.frontmatter && typeof entry.frontmatter === "object").toBe(true);
				expect(String(entry.frontmatter.name).length, entry.uri).toBeGreaterThan(0);
				expect(String(entry.frontmatter.description).length, entry.uri).toBeGreaterThan(0);
			}
		});

		it("sep-2640-entry-uri-matches-frontmatter-name", () => {
			for (const entry of entries)
				expect(nameOf(entry.uri), entry.uri).toBe(entry.frontmatter.name);
		});

		it("sep-2640-skill-uri-scheme", () => {
			for (const entry of entries) expect(entry.uri.startsWith("skill://"), entry.uri).toBe(true);
		});

		it("sep-2640-entry-resources-required", () => {
			for (const entry of entries) expect(Array.isArray(entry.resources), entry.uri).toBe(true);
		});

		it("sep-2640-resources-complete", () => {
			for (const entry of entries) {
				expect(
					entry.resources.some((resource) => resource.uri === entry.uri),
					entry.uri,
				).toBe(true);
				const uris = entry.resources.map((resource) => resource.uri);
				expect(new Set(uris).size, entry.uri).toBe(uris.length);
			}
		});

		it("sep-2640-resources-uri-within-skill", () => {
			for (const entry of entries) {
				const dir = entry.uri.slice(0, -"/SKILL.md".length);
				for (const resource of entry.resources)
					expect(
						resource.uri === entry.uri || resource.uri.startsWith(`${dir}/`),
						resource.uri,
					).toBe(true);
			}
		});

		it("sep-2640-resources-digest-format", () => {
			for (const entry of entries)
				for (const resource of entry.resources)
					expect(resource.digest, resource.uri).toMatch(DIGEST);
		});

		it("sep-2640-resources-size-required", () => {
			for (const entry of entries)
				for (const resource of entry.resources)
					expect(Number.isInteger(resource.size) && resource.size >= 0, resource.uri).toBe(true);
		});

		it("sep-2640-limit-resources-per-skill", () => {
			for (const entry of entries)
				expect(entry.resources.length, entry.uri).toBeLessThanOrEqual(512);
		});

		it("sep-2640-limit-total-size", () => {
			for (const entry of entries) {
				const total = entry.resources.reduce((sum, resource) => sum + resource.size, 0);
				expect(total, entry.uri).toBeLessThanOrEqual(16 * 1024 * 1024);
			}
		});

		it("sep-2640-metadata-reserved-prefix", () => {
			for (const entry of entries)
				for (const key of Object.keys((entry.frontmatter.metadata as Json | undefined) ?? {}))
					expect(key.startsWith("io.modelcontextprotocol/"), `${entry.uri}: ${key}`).toBe(false);
		});

		it("sep-2640-name-naming-rules", () => {
			for (const entry of entries) expect(nameOf(entry.uri), entry.uri).toMatch(NAMING);
		});

		it("sep-2640-authority-reg-name", () => {
			for (const entry of entries) {
				const authority = entry.uri.slice(entry.uri.indexOf("://") + 3).split("/")[0] as string;
				expect(authority, entry.uri).toMatch(REG_NAME);
			}
		});

		it("sep-2640-names-should-be-unique", () => {
			const names = entries.map((entry) => nameOf(entry.uri));
			expect(new Set(names).size).toBe(names.length);
		});

		// --- skills/get.

		it("sep-2640-skills-get-implemented", async () => {
			for (const entry of entries) {
				const got = await call(deployment.mcp, era, "skills/get", { uri: entry.uri });
				expect(got.error, entry.uri).toBeUndefined();
			}
		});

		it("sep-2640-skills-get-entry-shape", async () => {
			for (const entry of entries) {
				const got = await call(deployment.mcp, era, "skills/get", { uri: entry.uri });
				expect(got.result?.skill, entry.uri).toEqual(entry);
			}
		});

		it.skipIf(!modern)("sep-2640-skills-get-cache-attributes", async () => {
			for (const entry of entries) {
				const got = await call(deployment.mcp, era, "skills/get", { uri: entry.uri });
				const shipped = entry.uri.startsWith("skill://plovent/");
				expect(got.result, entry.uri).toMatchObject(
					shipped
						? { ttlMs: 3_600_000, cacheScope: "public" }
						: { ttlMs: 60_000, cacheScope: "private" },
				);
			}
		});

		it("sep-2640-skills-get-no-cursor", async () => {
			const got = await call(deployment.mcp, era, "skills/get", { uri: entries[0]?.uri });
			expect(got.result).not.toHaveProperty("nextCursor");
		});

		it("sep-2640-skills-get-unknown-uri-invalid-params", async () => {
			const got = await call(deployment.mcp, era, "skills/get", { uri: UNSERVED });
			expect(got.error).toMatchObject({ code: -32602, data: { uri: UNSERVED } });
		});

		// --- SKILL.md, read back: every entry's, where the suite reads the first.

		it("sep-2640-skillmd-required", async () => {
			for (const entry of entries) {
				const read = await call(deployment.mcp, era, "resources/read", { uri: entry.uri });
				const text = (read.result?.contents as Json[] | undefined)?.find(
					(one) => typeof one.text === "string",
				);
				expect(text, entry.uri).toBeDefined();
			}
		});

		it("sep-2640-skillmd-frontmatter", async () => {
			for (const entry of entries) {
				const read = await call(deployment.mcp, era, "resources/read", { uri: entry.uri });
				const frontmatter = frontmatterOf(textOf(read));
				expect(String(frontmatter?.name).length, entry.uri).toBeGreaterThan(0);
				expect(String(frontmatter?.description).length, entry.uri).toBeGreaterThan(0);
			}
		});

		it("sep-2640-entry-frontmatter-identical", async () => {
			for (const entry of entries) {
				const read = await call(deployment.mcp, era, "resources/read", { uri: entry.uri });
				expect(frontmatterOf(textOf(read)), entry.uri).toEqual(entry.frontmatter);
			}
		});

		// --- The SKILL.md resource (sep-2640-skills-manifest).

		it("sep-2640-skillmd-mimetype, -skillmd-metadata-name, -skillmd-metadata-description, -final-segment-equals-name, -meta-prefix", async () => {
			const listed = await call(deployment.mcp, era, "resources/list");
			const resources = part<Json[]>(listed, "resources");
			expect(resources.map((resource) => resource.uri)).toEqual(entries.map((entry) => entry.uri));
			for (const resource of resources) {
				const uri = String(resource.uri);
				const read = await call(deployment.mcp, era, "resources/read", { uri });
				const content = part<Json[]>(read, "contents")[0] as Json;
				const frontmatter = frontmatterOf(String(content.text)) as Json;
				// sep-2640-skillmd-mimetype
				expect(content.mimeType ?? resource.mimeType, uri).toBe("text/markdown");
				// sep-2640-skillmd-metadata-name, -description
				expect(resource.name, uri).toBe(frontmatter.name);
				expect(resource.description, uri).toBe(frontmatter.description);
				// sep-2640-final-segment-equals-name
				expect(nameOf(uri), uri).toBe(frontmatter.name);
				// sep-2640-meta-prefix: no `_meta` keys, which is conformant.
				expect(content._meta ?? resource._meta, uri).toBeUndefined();
			}
		});
	});

	describe(`skills over MCP, ${era}: Plovent's own checks`, () => {
		it("serves every file's bytes as its entry's digest and size say", async () => {
			const { mcp, rest } = setup();
			await ourSkill(rest);
			const listed = await call(mcp, era, "skills/list");
			const entries = part<Entry[]>(listed, "skills");
			expect(entries.map((entry) => entry.uri)).toEqual([
				...SHIPPED_SKILLS.map((skill) => `skill://plovent/${skill.name}/SKILL.md`),
				"skill://project/our-habits/SKILL.md",
			]);
			for (const entry of entries) {
				expect(entry.resources[0]?.uri).toBe(entry.uri);
				for (const resource of entry.resources) {
					const read = await call(mcp, era, "resources/read", { uri: resource.uri });
					expect(read.error, resource.uri).toBeUndefined();
					const text = textOf(read);
					expect(resource.digest, resource.uri).toBe(`sha256:${sha256(text)}`);
					expect(resource.size, resource.uri).toBe(Buffer.byteLength(text, "utf8"));
				}
			}
			// A shipped SKILL.md is exactly the catalog's; a path is served encoded, a segment at a time.
			const skill = SHIPPED_SKILLS[0];
			const shipped = await call(mcp, era, "resources/read", {
				uri: `skill://plovent/${skill?.name}/SKILL.md`,
			});
			expect(part<Json[]>(shipped, "contents")[0]).toMatchObject({
				mimeType: "text/markdown",
				text: shippedSkillMd(skill as (typeof SHIPPED_SKILLS)[number]),
			});
			const ours = entries.at(-1) as Entry;
			expect(ours.resources.map((resource) => resource.uri)).toEqual([
				"skill://project/our-habits/SKILL.md",
				"skill://project/our-habits/references/naming%20guide.md",
			]);
			expect(ours.frontmatter).toEqual({
				name: "our-habits",
				description: "How this team writes queries and names events",
				license: "Apache-2.0",
				metadata: { team: "growth", version: "1" },
				"allowed-tools": "sql",
			});
		});

		it("pages whole entries, and refuses a cursor it did not give", async () => {
			const { mcp, rest } = setup();
			for (let i = 0; i < PAGE; i++) {
				const made = await rest("POST", "/v0/skills", {
					name: `skill-${String(i).padStart(2, "0")}`,
					description: "d",
					body: "b",
				});
				expect(made.status).toBe(201);
			}
			const first = await call(mcp, era, "skills/list");
			expect(part<Entry[]>(first, "skills").length).toBe(PAGE);
			expect(first.result?.nextCursor).toBe(String(PAGE));
			const second = await call(mcp, era, "skills/list", { cursor: first.result?.nextCursor });
			expect(part<Entry[]>(second, "skills").length).toBe(SHIPPED_SKILLS.length);
			expect(second.result).not.toHaveProperty("nextCursor");
			const resources = await call(mcp, era, "resources/list", { cursor: String(PAGE) });
			expect(part<Json[]>(resources, "resources").length).toBe(SHIPPED_SKILLS.length);
			for (const method of ["skills/list", "resources/list"])
				for (const cursor of ["abc", "-1", 5])
					expect(
						(await call(mcp, era, method, { cursor })).error,
						`${method} ${cursor}`,
					).toMatchObject({
						code: -32602,
					});
		});

		it("lists the project's skills only to a token holding `llm_skill:read`, and reads them only so", async () => {
			const { mcp, rest, issue } = setup();
			await ourSkill(rest);
			const plain = await issue(["query:read"]);
			const listed = await call(mcp, era, "skills/list", {}, plain);
			expect(part<Entry[]>(listed, "skills").map((entry) => entry.uri)).toEqual(
				SHIPPED_SKILLS.map((skill) => `skill://plovent/${skill.name}/SKILL.md`),
			);
			const refused = await call(
				mcp,
				era,
				"resources/read",
				{ uri: "skill://project/our-habits/SKILL.md" },
				plain,
			);
			expect(refused.error).toMatchObject({
				code: modern ? -32602 : -32002,
				data: { uri: "skill://project/our-habits/SKILL.md" },
			});
			expect(refused.error?.message).toContain("llm_skill:read");
			const got = await call(
				mcp,
				era,
				"skills/get",
				{ uri: "skill://project/our-habits/SKILL.md" },
				plain,
			);
			expect(got.error).toMatchObject({ code: -32602 });
			const reader = await issue(["llm_skill:read"]);
			const read = await call(
				mcp,
				era,
				"resources/read",
				{ uri: "skill://project/our-habits/SKILL.md" },
				reader,
			);
			expect(read.error).toBeUndefined();
			if (modern) expect(read.result).toMatchObject({ ttlMs: 60_000, cacheScope: "private" });
		});

		it("answers a resource it does not serve with this era's code, and the URI", async () => {
			const { mcp } = setup();
			for (const uri of [
				"skill://plovent/no-such-skill/SKILL.md",
				`skill://plovent/${SHIPPED_SKILLS[0]?.name}/references/missing.md`,
				"https://example.com/elsewhere",
				"skill://elsewhere/x/SKILL.md",
			]) {
				const read = await call(mcp, era, "resources/read", { uri });
				expect(read.error, uri).toMatchObject({ code: modern ? -32602 : -32002, data: { uri } });
			}
			// skills/get serves a skill by its SKILL.md alone, in either era.
			const file = await call(mcp, era, "skills/get", {
				uri: `skill://plovent/${SHIPPED_SKILLS[0]?.name}/${SHIPPED_SKILLS[0]?.files[0]?.path}`,
			});
			expect(file.error).toMatchObject({ code: -32602 });
		});

		it("lists no resource templates", async () => {
			const { mcp } = setup();
			const listed = await call(mcp, era, "resources/templates/list");
			expect(listed.result).toMatchObject({ resourceTemplates: [] });
			if (modern) expect(listed.result).toMatchObject({ ttlMs: 3_600_000, cacheScope: "public" });
			else expect(listed.result).not.toHaveProperty("ttlMs");
		});

		it("counts a read of skills against the token's rate, as a tool call", async () => {
			const { mcp } = setup({ allowCall: async () => false });
			for (const [method, params] of [
				["skills/list", {}],
				["skills/get", { uri: `skill://plovent/${SHIPPED_SKILLS[0]?.name}/SKILL.md` }],
				["resources/read", { uri: `skill://plovent/${SHIPPED_SKILLS[0]?.name}/SKILL.md` }],
			] as const) {
				const answered = await call(mcp, era, method, params);
				expect(answered.status, method).toBe(200);
				expect(answered.error, method).toMatchObject({ code: -32000 });
			}
			// Listing resources is not a read of one.
			expect((await call(mcp, era, "resources/list")).error).toBeUndefined();
		});

		it(`answers with ${modern ? "2026-07-28's result type and cache attributes" : "no result type or cache attributes"}`, async () => {
			const { mcp } = setup();
			const listed = await call(mcp, era, "skills/list");
			if (modern)
				expect(listed.result).toMatchObject({
					resultType: "complete",
					ttlMs: 60_000,
					cacheScope: "private",
				});
			else {
				expect(listed.result).not.toHaveProperty("resultType");
				expect(listed.result).not.toHaveProperty("cacheScope");
			}
		});
	});
}

describe("skills over MCP: the 2026-07-28 revision's headers and instructions", () => {
	it("holds `Mcp-Name` to the URI a read names", async () => {
		const { mcp } = setup();
		const uri = `skill://plovent/${SHIPPED_SKILLS[0]?.name}/SKILL.md`;
		const mismatched = await call(mcp, "2026-07-28", "resources/read", { uri }, ADMIN, {
			"mcp-name": "skill://plovent/other/SKILL.md",
		});
		expect(mismatched.status).toBe(400);
		expect(mismatched.error).toMatchObject({ code: -32020 });
		const encoded = await call(mcp, "2026-07-28", "resources/read", { uri }, ADMIN, {
			"mcp-name": `=?base64?${Buffer.from(uri, "utf8").toString("base64")}?=`,
		});
		expect(encoded.error).toBeUndefined();
	});

	it("points the model at the first skill to read, which it serves", async () => {
		const { mcp } = setup();
		const discovered = await call(mcp, "2026-07-28", "server/discover");
		const instructions = String(discovered.result?.instructions);
		expect(instructions).toContain("skill://plovent/querying-plovent-data/SKILL.md");
		const read = await call(mcp, "2026-07-28", "resources/read", {
			uri: "skill://plovent/querying-plovent-data/SKILL.md",
		});
		expect(read.error).toBeUndefined();
	});
});

describe("skills over MCP: the official client", () => {
	/** The client's minimal Standard Schema: what an extension's result is, taken as it comes. */
	const anything = {
		"~standard": { version: 1, vendor: "test", validate: (value: unknown) => ({ value }) },
	} as const;

	for (const [label, mode] of [
		["2026-07-28, pinned", { pin: MODERN }],
		["the 2025 era's initialize", "legacy"],
	] as const) {
		it(`lists and reads the skills' resources, and asks the extension's methods: ${label}`, async () => {
			const { mcp, rest } = setup();
			await ourSkill(rest);
			const transport = new StreamableHTTPClientTransport(new URL(URL_), {
				fetch: (url, init) => mcp(new Request(url, init)),
				requestInit: { headers: { authorization: `Bearer ${ADMIN}` } },
			});
			const client = new Client(
				{ name: "plovent-tests", version: "1.0.0" },
				{ versionNegotiation: { mode } },
			);
			await client.connect(transport);
			const { resources } = await client.listResources();
			expect(resources.map((resource) => resource.uri)).toEqual([
				...SHIPPED_SKILLS.map((skill) => `skill://plovent/${skill.name}/SKILL.md`),
				"skill://project/our-habits/SKILL.md",
			]);
			const read = await client.readResource({
				uri: "skill://project/our-habits/references/naming%20guide.md",
			});
			expect(read.contents[0]).toMatchObject({
				text: "# Naming\n\nsnake_case.",
				mimeType: "text/markdown",
			});
			const listed = (await client.request(
				{ method: "skills/list", params: {} } as never,
				anything,
			)) as Json;
			expect((listed.skills as Entry[]).length).toBe(SHIPPED_SKILLS.length + 1);
			const got = (await client.request(
				{ method: "skills/get", params: { uri: "skill://project/our-habits/SKILL.md" } } as never,
				anything,
			)) as Json;
			expect((got.skill as Entry).frontmatter.name).toBe("our-habits");
			await client.close();
		});
	}
});

describe("the skills tool, and the tools the skills name", () => {
	it("reads skills through tools, for a client that cannot load the extension", async () => {
		const { mcp, rest } = setup();
		await ourSkill(rest);
		const tool = async (name: string, args: Json) =>
			(await call(mcp, "2026-07-28", "tools/call", { name, arguments: args })).result as Json;
		const listed = await tool("skill", { source: "plovent" });
		expect(listed.isError).toBe(false);
		expect(
			((listed.structuredContent as Json).skills as Json[]).map((skill) => skill.name),
		).toEqual(SHIPPED_SKILLS.map((skill) => skill.name));
		const one = await tool("skill", { name: "our-habits" });
		expect(one.structuredContent).toMatchObject({
			source: "project",
			body: "# Our habits\n\nName events in snake case.",
		});
		// Plovent's longest whole, in one call, where the API pages at PostHog's 8,000 characters.
		const longest = await tool("skill", { name: "installing-plovent" });
		const whole = longest.structuredContent as Json;
		expect(String(whole.body).length).toBeGreaterThan(8000);
		expect(whole.body_next_offset ?? null).toBeNull();
		// Paged on where asked.
		const paged = (await tool("skill", { name: "installing-plovent", body_length: 1000 }))
			.structuredContent as Json;
		expect(String(paged.body).length).toBe(1000);
		expect(paged.body_next_offset).toBe(1000);
		const file = await tool("skill", {
			name: "our-habits",
			path: "references/naming guide.md",
		});
		expect(file.structuredContent).toMatchObject({ content: "# Naming\n\nsnake_case." });
		const missing = await tool("skill", { name: "our-habits", path: "" });
		expect(missing.isError).toBe(true);
		// The tools they were, `skills` and `skill_file`, still answer by their names.
		expect((await tool("skills", { source: "plovent" })).structuredContent).toEqual(
			listed.structuredContent,
		);
		expect(
			(await tool("skill_file", { name: "our-habits", path: "references/naming guide.md" }))
				.structuredContent,
		).toEqual(file.structuredContent);
	});

	it("are offered to any token, the project's skills inside them only with `llm_skill:read`", async () => {
		const { mcp, rest, issue } = setup();
		await ourSkill(rest);
		const plain = await issue(["query:read"]);
		const tools = (await call(mcp, "2026-07-28", "tools/list", {}, plain)).result?.tools as Json[];
		expect(tools.map((tool) => tool.name)).toEqual(expect.arrayContaining(["skill"]));
		const listed = (
			await call(mcp, "2026-07-28", "tools/call", { name: "skill", arguments: {} }, plain)
		).result as Json;
		expect(
			((listed.structuredContent as Json).skills as Json[]).every(
				(skill) => skill.source === "plovent",
			),
		).toBe(true);
	});

	it("are named in Plovent's skills only where the server has them", () => {
		const names = new Set(tools().map((tool) => tool.name));
		const problems = SHIPPED_SKILLS.flatMap((skill) => [
			...toolProblems(shippedSkillMd(skill), `${skill.name}/SKILL.md`, names),
			...skill.files.flatMap((file) =>
				toolProblems(file.content, `${skill.name}/${file.path}`, names),
			),
		]);
		expect(problems.map((problem) => problem.message)).toEqual([]);
	});
});
